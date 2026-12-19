import { afterAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { WorkspaceManager } from "../agent/workspace"
import {
  PreviewError,
  PreviewManager,
  type PreviewFactory,
  type PreviewInput
} from "./preview"
import { stripViteClientScript } from "./vite"

describe("vite preview html", () => {
  test("removes the injected vite client script", () => {
    const html = [
      "<!doctype html>",
      "<html>",
      "  <head>",
      '    <script type="module" src="/projects/p1/preview/@vite/client"></script>',
      '    <script type="module" src="/projects/p1/preview/src/main.tsx"></script>',
      "  </head>",
      "</html>"
    ].join("\n")

    const cleaned = stripViteClientScript(html)

    expect(cleaned).not.toContain("@vite/client")
    expect(cleaned).toContain(
      '<script type="module" src="/projects/p1/preview/src/main.tsx"></script>'
    )
  })

  test("keeps unrelated scripts", () => {
    const html =
      '<script type="module" src="/projects/p1/preview/src/client.ts"></script>'

    expect(stripViteClientScript(html)).toBe(html)
  })
})

const roots: string[] = []

async function setup() {
  const base = await mkdtemp(path.join(tmpdir(), "proclus-preview-"))
  roots.push(base)

  const template = path.join(base, "template")
  await mkdir(path.join(template, "node_modules", "react"), { recursive: true })
  await mkdir(path.join(template, "src"), { recursive: true })
  await writeFile(path.join(template, "package.json"), '{"name":"demo"}\n')
  await writeFile(path.join(template, "index.html"), '<div id="root"></div>\n')
  await writeFile(
    path.join(template, "src", "App.tsx"),
    "export default 1;\n"
  )
  await writeFile(
    path.join(template, "node_modules", "react", "package.json"),
    '{"name":"react"}\n'
  )

  const workspaces = new WorkspaceManager({
    rootDir: path.join(base, "workspaces"),
    templateDir: template
  })

  return { base, template, workspaces }
}

function fakeFactory() {
  const starts: PreviewInput[] = []
  let closes = 0

  const create: PreviewFactory = async (input) => {
    starts.push(input)

    return {
      url: `http://127.0.0.1:${5000 + starts.length}/`,
      close: async () => {
        closes += 1
      }
    }
  }

  return { starts, create, closeCount: () => closes }
}

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000

  while (!check() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }

  if (!check()) throw new Error("timed out waiting for the preview to stop")
}

afterAll(async () => {
  await Promise.all(
    roots.map((root) => rm(root, { recursive: true, force: true }))
  )
})

describe("PreviewManager", () => {
  test("starts one preview and reuses it until stopped", async () => {
    const { workspaces } = await setup()
    const fake = fakeFactory()
    const manager = new PreviewManager({
      workspaces,
      create: fake.create,
      idleTtlMs: 60_000
    })

    const first = await manager.start("project-1")
    const second = await manager.start("project-1")

    expect(first.url).toBe("http://127.0.0.1:5001/")
    expect(second).toEqual(first)
    expect(fake.starts).toHaveLength(1)
    expect(fake.starts[0]?.workspaceDir).toBe(workspaces.dirFor("project-1"))
    expect(fake.starts[0]?.cacheDir).toBe(
      path.join(workspaces.dirFor("project-1"), ".vite-preview")
    )
    expect(fake.starts[0]?.base).toBe("/projects/project-1/preview/")

    const linked = await readFile(
      path.join(
        workspaces.dirFor("project-1"),
        "node_modules",
        "react",
        "package.json"
      ),
      "utf8"
    )
    expect(linked).toContain("react")

    await manager.closeAll()
    expect(fake.closeCount()).toBe(1)
  })

  test("shares one start between concurrent requests", async () => {
    const { workspaces } = await setup()
    const fake = fakeFactory()
    const manager = new PreviewManager({
      workspaces,
      create: fake.create,
      idleTtlMs: 60_000
    })

    const [first, second] = await Promise.all([
      manager.start("project-1"),
      manager.start("project-1")
    ])

    expect(first).toEqual(second)
    expect(fake.starts).toHaveLength(1)

    await manager.closeAll()
  })

  test("closes an idle preview and starts fresh on the next request", async () => {
    const { workspaces } = await setup()
    const fake = fakeFactory()
    const manager = new PreviewManager({
      workspaces,
      create: fake.create,
      idleTtlMs: 20
    })

    await manager.start("project-1")
    await until(() => fake.closeCount() === 1)

    expect(fake.closeCount()).toBe(1)

    const second = await manager.start("project-1")

    expect(second.url).toBe("http://127.0.0.1:5002/")
    expect(fake.starts).toHaveLength(2)

    await manager.closeAll()
  })

  test("lets a failed start be retried", async () => {
    const { workspaces } = await setup()
    const fake = fakeFactory()
    let attempts = 0

    const create: PreviewFactory = async (input) => {
      attempts += 1
      if (attempts === 1) throw new Error("boom")
      return fake.create(input)
    }

    const manager = new PreviewManager({
      workspaces,
      create,
      idleTtlMs: 60_000
    })

    await expect(manager.start("project-1")).rejects.toBeInstanceOf(
      PreviewError
    )

    const preview = await manager.start("project-1")

    expect(preview.url).toBe("http://127.0.0.1:5001/")
    expect(fake.starts).toHaveLength(1)

    await manager.closeAll()
  })

  test("stops a preview on request and reports a second stop", async () => {
    const { workspaces } = await setup()
    const fake = fakeFactory()
    const manager = new PreviewManager({
      workspaces,
      create: fake.create,
      idleTtlMs: 60_000
    })

    await manager.start("project-1")

    expect(await manager.stop("project-1")).toBe(true)
    expect(await manager.stop("project-1")).toBe(false)
    expect(fake.closeCount()).toBe(1)
  })

  test("reports missing template packages before starting a server", async () => {
    const { template, workspaces } = await setup()
    await rm(path.join(template, "node_modules"), {
      recursive: true,
      force: true
    })
    const fake = fakeFactory()
    const manager = new PreviewManager({
      workspaces,
      create: fake.create,
      idleTtlMs: 60_000
    })

    await expect(manager.start("project-1")).rejects.toBeInstanceOf(
      PreviewError
    )
    expect(fake.starts).toHaveLength(0)
  })
})
