import { readFile, readdir, stat } from "node:fs/promises"
import path from "node:path"
import type { ProjectContext } from "./transcript"
import { isIgnoredWorkspaceEntry, type WorkspaceManager } from "./workspace"

// The agent starts each build with a compact picture of the project instead of
// a full transcript replay. The summary, recent requests, current file tree,
// and the most important file contents stay inside a small character budget.

export const CONTEXT_CHAR_BUDGET = 24_000

const MAX_SUMMARY_CHARS = 1_200
const MAX_PROMPT_CHARS = 200
const MAX_ERROR_CHARS = 800
const MAX_TREE_CHARS = 2_500
const MAX_FILE_CHARS = 3_500
const MIN_FILE_CHARS = 400
const MAX_FILE_BYTES = 64 * 1024
const MAX_FILES = 200

const KEY_FILES = ["src/App.tsx", "src/index.css", "src/main.tsx", "index.html"]

const TEXT_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".css",
  ".html",
  ".js",
  ".jsx"
])

export async function loadAgentContext(
  projectId: string,
  manager: WorkspaceManager,
  context: ProjectContext
): Promise<string> {
  const root = await manager.ensure(projectId)
  const files = await listProjectFiles(root)
  const sections: string[] = []

  if (context.summary) {
    const summary: string[] = []

    if (context.summary.description) {
      summary.push(context.summary.description)
    }

    if (context.summary.features.length > 0) {
      summary.push(
        `Completed features:\n${context.summary.features
          .map((item) => `- ${item}`)
          .join("\n")}`
      )
    }

    if (context.summary.issues.length > 0) {
      summary.push(
        `Known issues:\n${context.summary.issues
          .map((item) => `- ${item}`)
          .join("\n")}`
      )
    }

    if (summary.length > 0) {
      sections.push(
        `## Project summary\n${cap(summary.join("\n"), MAX_SUMMARY_CHARS)}`
      )
    }
  }

  if (context.recentPrompts.length > 0) {
    const prompts = context.recentPrompts
      .map((prompt) => `- ${cap(oneLine(prompt), MAX_PROMPT_CHARS)}`)
      .join("\n")

    sections.push(`## Recent requests\n${prompts}`)
  }

  if (context.latestError) {
    sections.push(
      `## Latest build error\n${cap(context.latestError.trim(), MAX_ERROR_CHARS)}`
    )
  }

  const listed =
    files.length > 0 ? files : (context.summary?.files ?? [])
  const tree = buildTree(listed)
  if (tree.length > 0) sections.push(`## Files\n${tree}`)

  const tail =
    "These files are the current state. Read one again only when details are missing."
  const blocks: string[] = []
  let used = sections.join("\n\n").length
  // Reserve the heading, the separators, and the closing note so the last
  // file block is never cut by the final budget check.
  used += `\n\n## File contents\n\n\n${tail}`.length

  for (const candidate of await fileCandidates(root, files)) {
    const available = CONTEXT_CHAR_BUDGET - used - 40
    if (available < MIN_FILE_CHARS) break

    const content = await readTextFile(path.join(root, candidate))
    if (content === null) continue

    const limit = Math.min(MAX_FILE_CHARS, available)
    const block = `### ${candidate}\n${cap(content, limit)}`
    blocks.push(block)
    used += block.length + 2
  }

  if (blocks.length > 0) {
    sections.push(
      `## File contents\n${blocks.join("\n\n")}\n\n${tail}`
    )
  }

  if (sections.length === 0) return ""

  const text = sections.join("\n\n")
  if (text.length <= CONTEXT_CHAR_BUDGET) return text

  const marker = "\n[truncated]"
  return text.slice(0, CONTEXT_CHAR_BUDGET - marker.length) + marker
}

async function listProjectFiles(root: string): Promise<string[]> {
  const files: string[] = []
  await walk(root, "", files)
  return files
}

// The current file list for a project. Builds save it into the summary so a
// later context still has a file list if the workspace cannot be walked.
export async function listWorkspaceFiles(
  projectId: string,
  manager: WorkspaceManager
): Promise<string[]> {
  const root = await manager.ensure(projectId)
  return listProjectFiles(root)
}

async function walk(
  dir: string,
  prefix: string,
  out: string[]
): Promise<void> {
  if (out.length >= MAX_FILES) return

  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  entries.sort((first, second) => first.name.localeCompare(second.name))

  for (const entry of entries) {
    if (out.length >= MAX_FILES) return
    if (isIgnoredWorkspaceEntry(entry.name)) continue

    const relative = prefix ? `${prefix}/${entry.name}` : entry.name

    if (entry.isDirectory()) {
      await walk(path.join(dir, entry.name), relative, out)
    } else if (entry.isFile()) {
      out.push(relative)
    }
    // Symbolic links are skipped so the context never follows a path outside
    // the workspace.
  }
}

function buildTree(files: string[]): string {
  if (files.length === 0) return ""

  const lines: string[] = []
  let used = 0
  let hidden = 0

  for (const file of files) {
    if (used + file.length + 1 > MAX_TREE_CHARS) {
      hidden += 1
      continue
    }

    lines.push(file)
    used += file.length + 1
  }

  if (hidden > 0) lines.push(`[${hidden} more files not shown]`)
  return lines.join("\n")
}

async function fileCandidates(
  root: string,
  files: string[]
): Promise<string[]> {
  const present = new Set(files)
  const ordered: string[] = []
  const seen = new Set<string>()

  for (const key of KEY_FILES) {
    if (!present.has(key)) continue
    ordered.push(key)
    seen.add(key)
  }

  const rest: Array<{ file: string; mtime: number }> = []

  for (const file of files) {
    if (seen.has(file)) continue
    if (!file.startsWith("src/")) continue
    if (!TEXT_EXTENSIONS.has(path.posix.extname(file))) continue

    const info = await stat(path.join(root, file)).catch(() => null)
    rest.push({ file, mtime: info?.mtimeMs ?? 0 })
  }

  // A file the agent edited most recently is the most likely place to look
  // first. Name order keeps the result stable when times match.
  rest.sort(
    (first, second) =>
      second.mtime - first.mtime || first.file.localeCompare(second.file)
  )

  return [...ordered, ...rest.map((item) => item.file)]
}

async function readTextFile(target: string): Promise<string | null> {
  const info = await stat(target).catch(() => null)
  if (!info?.isFile()) return null
  if (info.size > MAX_FILE_BYTES) return null

  const buffer = await readFile(target).catch(() => null)
  if (!buffer) return null
  if (buffer.includes(0)) return null

  return buffer.toString("utf8")
}

function cap(text: string, max: number): string {
  if (text.length <= max) return text

  const marker = "\n[truncated]"
  return text.slice(0, max - marker.length) + marker
}

function oneLine(text: string): string {
  return text.trim().replace(/\s+/g, " ")
}
