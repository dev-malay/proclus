import { afterAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { CONTEXT_CHAR_BUDGET, loadAgentContext } from "./context"
import type { ProjectContext } from "./transcript"
import { WorkspaceManager } from "./workspace"

const roots: string[] = []

async function setup() {
  const base = await mkdtemp(path.join(tmpdir(), "proclus-context-"))
  roots.push(base)

  const template = path.join(base, "template")
  await mkdir(path.join(template, "src", "components"), { recursive: true })
  await writeFile(path.join(template, "package.json"), '{"name":"demo"}\n')
  await writeFile(
    path.join(template, "index.html"),
    '<div id="root"></div>\n'
  )
  await writeFile(
    path.join(template, "src", "App.tsx"),
    "export default function App() { return <main>Todo</main> }\n"
  )
  await writeFile(
    path.join(template, "src", "components", "TodoList.tsx"),
    "export function TodoList() { return <ul /> }\n"
  )
  await writeFile(
    path.join(template, "src", "index.css"),
    "body { margin: 0 }\n"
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

const context: ProjectContext = {
  summary: {
    description: "A todo app with filters",
    features: ["Create tasks", "Filter by project"],
    issues: ["Sidebar overflows on small screens"],
    files: ["src/App.tsx"]
  },
  recentPrompts: ["build a todo app", "add filters"],
  latestError: "Sidebar.tsx has an invalid style property"
}

describe("loadAgentContext", () => {
  test("includes the summary, prompts, error, tree, and key files", async () => {
    const { manager, projectId } = await setup()

    const text = await loadAgentContext(projectId, manager, context)

    expect(text).toContain("## Project summary")
    expect(text).toContain("A todo app with filters")
    expect(text).toContain("Completed features:")
    expect(text).toContain("Create tasks")
    expect(text).toContain("Known issues:")
    expect(text).toContain("Sidebar overflows on small screens")
    expect(text).toContain("## Recent requests")
    expect(text).toContain("build a todo app")
    expect(text).toContain("## Latest build error")
    expect(text).toContain("Sidebar.tsx has an invalid style property")
    expect(text).toContain("## Files")
    expect(text).toContain("src/App.tsx")
    expect(text).toContain("src/components/TodoList.tsx")
    expect(text).toContain("## File contents")
    expect(text).toContain("export default function App()")
    expect(text).toContain("export function TodoList()")
  })

  test("skips generated folders and local secrets", async () => {
    const { manager, projectId, dir } = await setup()
    await mkdir(path.join(dir, "node_modules", "pkg"), { recursive: true })
    await writeFile(path.join(dir, "node_modules", "pkg", "index.js"), "no\n")
    await writeFile(path.join(dir, ".env"), "SECRET=1\n")
    await mkdir(path.join(dir, "dist"), { recursive: true })
    await writeFile(path.join(dir, "dist", "app.js"), "built\n")

    const text = await loadAgentContext(projectId, manager, {
      summary: null,
      recentPrompts: [],
      latestError: null
    })

    expect(text).not.toContain("node_modules")
    expect(text).not.toContain(".env")
    expect(text).not.toContain("dist/")
    expect(text).not.toContain("SECRET=1")
    expect(text).not.toContain("built")
  })

  test("stays inside the character budget", async () => {
    const { manager, projectId, dir } = await setup()
    await writeFile(
      path.join(dir, "src", "App.tsx"),
      `// ${"x".repeat(40_000)}\n`
    )

    const text = await loadAgentContext(projectId, manager, context)

    expect(text.length).toBeLessThanOrEqual(CONTEXT_CHAR_BUDGET)
    expect(text).toContain("[truncated]")
  })

  test("returns only files when there is no saved history", async () => {
    const { manager, projectId } = await setup()

    const text = await loadAgentContext(projectId, manager, {
      summary: null,
      recentPrompts: [],
      latestError: null
    })

    expect(text).not.toContain("## Project summary")
    expect(text).not.toContain("## Recent requests")
    expect(text).not.toContain("## Latest build error")
    expect(text).toContain("## File contents")
  })
})
