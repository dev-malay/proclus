import { spawn } from "node:child_process"
import { readFile, stat } from "node:fs/promises"
import path from "node:path"
import { listWorkspaceFiles } from "./context"
import { linkTemplateModules, type WorkspaceManager } from "./workspace"

// A build is only complete when the workspace compiles. The validator runs the
// template's own TypeScript compiler and returns a short, grouped error list
// that the model can repair without replaying the whole project.

export const MAX_VALIDATION_ERRORS = 10

const MAX_VALIDATION_OUTPUT_CHARS = 16_000
const MAX_COMPILER_OUTPUT_CHARS = 64_000
const VALIDATION_TIMEOUT_MS = 90_000
const MAX_REPAIR_CONTEXT_CHARS = 14_000
const MAX_REPAIR_TREE_CHARS = 2_500
const MAX_REPAIR_FILE_CHARS = 3_500
const MAX_REPAIR_MESSAGE_CHARS = 500

const LOCATION_ERROR =
  /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.+)$/
const PLAIN_ERROR = /^error (TS\d+): (.+)$/
const ANSI = /\u001b\[[0-9;]*m/g

export type ValidationIssue = {
  file: string
  line: number
  column: number
  code: string
  message: string
}

export type ValidationResult = {
  ok: boolean
  errors: ValidationIssue[]
  output: string
}

export type ValidationOptions = {
  signal?: AbortSignal
}

export type WorkspaceValidator = (
  projectId: string,
  manager: WorkspaceManager,
  options?: ValidationOptions
) => Promise<ValidationResult>

export class ValidationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "ValidationError"
  }
}

// Run the same compiler the template uses. The command runs in the workspace
// so the workspace tsconfig and linked packages are the only configuration.
export async function validateWorkspace(
  projectId: string,
  manager: WorkspaceManager,
  options: ValidationOptions = {}
): Promise<ValidationResult> {
  if (options.signal?.aborted) {
    throw new ValidationError("the build was stopped")
  }

  const workspaceDir = await manager.ensure(projectId)
  const templateDir = manager.templateRoot()

  await linkTemplateModules(workspaceDir, templateDir)

  const compiler = path.join(
    templateDir,
    "node_modules",
    "typescript",
    "bin",
    "tsc"
  )
  const compilerInfo = await stat(compiler).catch(() => null)

  if (!compilerInfo?.isFile()) {
    throw new ValidationError(
      "TypeScript is not installed in the template; install the template first"
    )
  }

  const configInfo = await stat(
    path.join(workspaceDir, "tsconfig.json")
  ).catch(() => null)

  if (!configInfo?.isFile()) {
    throw new ValidationError("tsconfig.json is missing from the workspace")
  }

  const run = await runCompiler(compiler, workspaceDir, options.signal)

  if (run.timedOut) {
    throw new ValidationError(
      `TypeScript did not finish within ${VALIDATION_TIMEOUT_MS / 1000} seconds`
    )
  }

  if (options.signal?.aborted) {
    throw new ValidationError("the build was stopped")
  }

  if (run.spawnError) {
    throw new ValidationError("could not start the TypeScript compiler", {
      cause: run.spawnError
    })
  }

  const output = [run.stdout, run.stderr].filter(Boolean).join("\n").trim()
  const errors = parseTypeScriptErrors(output)

  if (run.code !== 0 && errors.length === 0) {
    errors.push({
      file: "tsconfig.json",
      line: 0,
      column: 0,
      code: "BUILD",
      message: capText(
        firstLine(output) || `TypeScript exited with code ${run.code}`,
        MAX_REPAIR_MESSAGE_CHARS
      )
    })
  }

  return {
    ok: run.code === 0 && errors.length === 0,
    errors,
    output: capText(output, MAX_VALIDATION_OUTPUT_CHARS)
  }
}

export function parseTypeScriptErrors(output: string): ValidationIssue[] {
  const errors: ValidationIssue[] = []

  for (const raw of output.split(/\r?\n/)) {
    if (errors.length >= MAX_VALIDATION_ERRORS) break

    const line = raw.replace(ANSI, "").trim()
    if (line.length === 0) continue

    const located = LOCATION_ERROR.exec(line)

    if (located) {
      const file = located[1] ?? ""
      const lineNumber = Number(located[2])
      const column = Number(located[3])
      const code = located[4] ?? "TS"
      const message = located[5] ?? ""

      errors.push({
        file: normalizeFile(file),
        line: Number.isFinite(lineNumber) ? lineNumber : 0,
        column: Number.isFinite(column) ? column : 0,
        code,
        message: capText(message.trim(), MAX_REPAIR_MESSAGE_CHARS)
      })
      continue
    }

    const plain = PLAIN_ERROR.exec(line)

    if (plain) {
      errors.push({
        file: "tsconfig.json",
        line: 0,
        column: 0,
        code: plain[1] ?? "TS",
        message: capText(
          (plain[2] ?? "").trim(),
          MAX_REPAIR_MESSAGE_CHARS
        )
      })
    }
  }

  return errors
}

// Errors are grouped by file and then by line so one broken property does not
// become ten unrelated lines of compiler text.
export function formatValidationErrors(
  errors: ValidationIssue[]
): string {
  if (errors.length === 0) return "TypeScript did not report a file error."

  const groups = new Map<string, ValidationIssue[]>()

  for (const error of errors.slice(0, MAX_VALIDATION_ERRORS)) {
    const group = groups.get(error.file)

    if (group) {
      group.push(error)
    } else {
      groups.set(error.file, [error])
    }
  }

  const lines: string[] = []

  for (const [file, group] of groups) {
    lines.push(file)
    group.sort(
      (first, second) =>
        first.line - second.line || first.column - second.column
    )

    for (const error of group) {
      const location =
        error.line > 0 ? `line ${error.line}, column ${error.column}: ` : ""
      lines.push(`  ${location}${error.code} ${error.message}`)
    }
  }

  return lines.join("\n")
}

// A repair run gets a fresh context with only the errors, the file tree, and
// the files named by the errors. The earlier conversation is not replayed.
export async function buildRepairContext(
  projectId: string,
  manager: WorkspaceManager,
  errors: ValidationIssue[]
): Promise<string> {
  const files = await listWorkspaceFiles(projectId, manager).catch(() => [])
  const sections: string[] = []

  sections.push(`## TypeScript errors\n${formatValidationErrors(errors)}`)

  if (files.length > 0) {
    const tree = capText(files.join("\n"), MAX_REPAIR_TREE_CHARS)
    sections.push(`## Files\n${tree}`)
  }

  const failing = uniqueFiles(errors)
  const blocks: string[] = []
  let used = sections.join("\n\n").length

  for (const file of failing) {
    const available = MAX_REPAIR_CONTEXT_CHARS - used - 40
    if (available < 200) break

    const content = await readWorkspaceText(projectId, manager, file)

    if (content === null) {
      blocks.push(`### ${file}\n[missing or unreadable]`)
      continue
    }

    const limit = Math.min(MAX_REPAIR_FILE_CHARS, available)
    const block = `### ${file}\n${capText(content, limit)}`
    blocks.push(block)
    used += block.length + 2
  }

  if (blocks.length > 0) {
    sections.push(`## Failing file contents\n${blocks.join("\n\n")}`)
  }

  return capText(sections.join("\n\n"), MAX_REPAIR_CONTEXT_CHARS)
}

type CompilerRun = {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  spawnError?: Error
}

function runCompiler(
  compiler: string,
  cwd: string,
  signal?: AbortSignal
): Promise<CompilerRun> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [compiler, "--noEmit", "--pretty", "false", "-p", "tsconfig.json"],
      {
        cwd,
        env: { ...process.env, NO_COLOR: "1" },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      }
    )

    let stdout = ""
    let stderr = ""
    let timedOut = false
    let settled = false

    const finish = (run: CompilerRun) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
      resolve(run)
    }

    const abort = () => {
      child.kill()
    }

    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, VALIDATION_TIMEOUT_MS)

    signal?.addEventListener("abort", abort, { once: true })

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_COMPILER_OUTPUT_CHARS) {
        stdout += chunk.toString("utf8")
      }
    })

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_COMPILER_OUTPUT_CHARS) {
        stderr += chunk.toString("utf8")
      }
    })

    child.on("error", (error) => {
      finish({
        code: null,
        stdout: capText(stdout, MAX_COMPILER_OUTPUT_CHARS),
        stderr: capText(stderr, MAX_COMPILER_OUTPUT_CHARS),
        timedOut,
        spawnError: error
      })
    })

    child.on("close", (code) => {
      finish({
        code,
        stdout: capText(stdout, MAX_COMPILER_OUTPUT_CHARS),
        stderr: capText(stderr, MAX_COMPILER_OUTPUT_CHARS),
        timedOut
      })
    })
  })
}

function uniqueFiles(errors: ValidationIssue[]): string[] {
  const files = new Set<string>()

  for (const error of errors) {
    const file = error.file.trim()
    if (file.length === 0) continue
    if (path.posix.isAbsolute(file) || path.win32.isAbsolute(file)) continue
    if (file.split("/").includes("..")) continue
    files.add(file)
  }

  return [...files]
}

async function readWorkspaceText(
  projectId: string,
  manager: WorkspaceManager,
  file: string
): Promise<string | null> {
  let target: string

  try {
    target = manager.resolve(projectId, file)
  } catch {
    return null
  }

  const info = await stat(target).catch(() => null)
  if (!info?.isFile()) return null
  if (info.size > 64 * 1024) return null

  const buffer = await readFile(target).catch(() => null)
  if (!buffer) return null
  if (buffer.includes(0)) return null

  return buffer.toString("utf8")
}

function normalizeFile(file: string): string {
  return file.trim().replaceAll("\\", "/").replace(/^\.\//, "")
}

function firstLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .find((line) => line.trim().length > 0)
      ?.trim() ?? ""
  )
}

function capText(text: string, max: number): string {
  if (text.length <= max) return text

  const marker = "\n[truncated]"
  return text.slice(0, max - marker.length) + marker
}
