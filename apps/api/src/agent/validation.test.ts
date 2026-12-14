import { afterAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  buildRepairContext,
  formatValidationErrors,
  MAX_VALIDATION_ERRORS,
  parseTypeScriptErrors,
  validateWorkspace
} from "./validation"
import { WorkspaceManager } from "./workspace"

const roots: string[] = []

const FAKE_TSC = `const fs = require("node:fs")
const source = fs.readFileSync("src/main.tsx", "utf8")

if (source.includes("BROKEN")) {
  console.error("src/main.tsx(2,3): error TS2322: Type 'string' is not assignable to type 'number'.")
  console.error("src/main.tsx(5,7): error TS2339: Property 'tracking' does not exist on type 'CSSProperties'.")
  process.exit(2)
}

process.exit(0)
`

async function setup(main: string = "console.log('ok')\n") {
  const base = await mkdtemp(path.join(tmpdir(), "proclus-validation-"))
  roots.push(base)

  const template = path.join(base, "template")
  await mkdir(path.join(template, "src"), { recursive: true })
  await mkdir(path.join(template, "node_modules", "typescript", "bin"), {
    recursive: true
  })
  await writeFile(path.join(template, "package.json"), '{"name":"demo"}\n')
  await writeFile(path.join(template, "tsconfig.json"), "{}\n")
  await writeFile(path.join(template, "src", "main.tsx"), main)
  await writeFile(
    path.join(template, "node_modules", "typescript", "bin", "tsc"),
    FAKE_TSC
  )

  const manager = new WorkspaceManager({
    rootDir: path.join(base, "workspaces"),
    templateDir: template
  })
  const projectId = "project-1"
  const dir = await manager.ensure(projectId)

  return { manager, projectId, dir }
}

afterAll(async () => {
  await Promise.all(
    roots.map((root) => rm(root, { recursive: true, force: true }))
  )
})

describe("validateWorkspace", () => {
  test("runs the workspace compiler and reports a clean build", async () => {
    const { manager, projectId } = await setup()

    const result = await validateWorkspace(projectId, manager)

    expect(result.ok).toBe(true)
    expect(result.errors).toEqual([])
  })

  test("returns the first compiler errors from a failed build", async () => {
    const { manager, projectId, dir } = await setup()
    await writeFile(
      path.join(dir, "src", "main.tsx"),
      "const value = 'BROKEN'\n"
    )

    const result = await validateWorkspace(projectId, manager)

    expect(result.ok).toBe(false)
    expect(result.errors).toHaveLength(2)
    expect(result.errors[0]).toMatchObject({
      file: "src/main.tsx",
      line: 2,
      column: 3,
      code: "TS2322"
    })
    expect(formatValidationErrors(result.errors)).toContain(
      "Property 'tracking' does not exist"
    )
  })

  test("stops a build when the signal is already aborted", async () => {
    const { manager, projectId } = await setup()
    const controller = new AbortController()
    controller.abort()

    await expect(
      validateWorkspace(projectId, manager, { signal: controller.signal })
    ).rejects.toThrow("stopped")
  })
})

describe("parseTypeScriptErrors", () => {
  test("keeps only the first ten errors", () => {
    const output = Array.from(
      { length: 12 },
      (_, index) =>
        `src/file${index % 3}.tsx(${index + 1},2): error TS1000: Problem ${index}`
    ).join("\n")

    const errors = parseTypeScriptErrors(output)

    expect(errors).toHaveLength(MAX_VALIDATION_ERRORS)
    expect(errors[9]?.message).toBe("Problem 9")
    expect(formatValidationErrors(errors)).not.toContain("Problem 10")
  })

  test("groups errors by file and line", () => {
    const errors = parseTypeScriptErrors(
      [
        "src/App.tsx(12,4): error TS2339: Missing property.",
        "src/types.ts(3,8): error TS2304: Missing name.",
        "src/App.tsx(2,1): error TS2322: Wrong type."
      ].join("\n")
    )

    const text = formatValidationErrors(errors)
    const app = text.indexOf("src/App.tsx")
    const types = text.indexOf("src/types.ts")

    expect(app).toBeGreaterThanOrEqual(0)
    expect(types).toBeGreaterThan(app)
    expect(text).toContain("line 2, column 1: TS2322 Wrong type.")
    expect(text).toContain("line 12, column 4: TS2339 Missing property.")
  })

  test("keeps a plain compiler error without a location", () => {
    const errors = parseTypeScriptErrors(
      "error TS18003: No inputs were found in the config file."
    )

    expect(errors).toEqual([
      {
        file: "tsconfig.json",
        line: 0,
        column: 0,
        code: "TS18003",
        message: "No inputs were found in the config file."
      }
    ])
    expect(formatValidationErrors(errors)).toContain(
      "TS18003 No inputs were found"
    )
  })
})

describe("buildRepairContext", () => {
  test("includes errors, failing file contents, and the file tree", async () => {
    const { manager, projectId, dir } = await setup(
      "export const broken = 'x'\n"
    )
    await writeFile(
      path.join(dir, "src", "unrelated.tsx"),
      "export const UNRELATED_MARKER = true\n"
    )

    const context = await buildRepairContext(projectId, manager, [
      {
        file: "src/main.tsx",
        line: 1,
        column: 14,
        code: "TS2322",
        message: "Type 'string' is not assignable to type 'number'."
      },
      {
        file: "src/missing.tsx",
        line: 2,
        column: 1,
        code: "TS2307",
        message: "Cannot find module."
      }
    ])

    expect(context).toContain("## TypeScript errors")
    expect(context).toContain("TS2322")
    expect(context).toContain("## Files")
    expect(context).toContain("src/unrelated.tsx")
    expect(context).toContain("## Failing file contents")
    expect(context).toContain("export const broken = 'x'")
    expect(context).toContain("[missing or unreadable]")
    expect(context).not.toContain("UNRELATED_MARKER")
  })

  test("caps each failing file inside the repair budget", async () => {
    const { manager, projectId } = await setup("x".repeat(20_000))

    const context = await buildRepairContext(projectId, manager, [
      {
        file: "src/main.tsx",
        line: 1,
        column: 1,
        code: "TS2322",
        message: "Broken value."
      }
    ])

    expect(context).toContain("[truncated]")
    expect(context.length).toBeLessThanOrEqual(14_000)
  })
})
