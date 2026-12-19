import { afterAll, describe, expect, test } from "bun:test"
import {
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile
} from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { CodeAccess, CodeError } from "./code"
import { WorkspaceManager } from "./agent/workspace"

const roots: string[] = []
const PROJECT_ID = "abcdef12-0000-0000-0000-000000000000"

async function setup() {
  const base = await mkdtemp(path.join(tmpdir(), "proclus-code-"))
  roots.push(base)
  const template = path.join(base, "template")
  await mkdir(path.join(template, "src"), { recursive: true })
  await mkdir(path.join(template, "node_modules", "react"), { recursive: true })
  await mkdir(path.join(template, "dist"), { recursive: true })
  await writeFile(path.join(template, "package.json"), '{"name":"demo"}\n')
  await writeFile(
    path.join(template, "src", "App.tsx"),
    "export default function App() { return <p>hello</p> }\n"
  )
  await writeFile(path.join(template, "src", "index.css"), "p { color: red; }\n")
  await writeFile(
    path.join(template, "node_modules", "react", "index.js"),
    "module.exports = {}\n"
  )
  await writeFile(path.join(template, "dist", "index.html"), "<html></html>\n")
  await writeFile(path.join(template, "bun.lock"), "{}\n")
  await writeFile(path.join(template, ".env"), "SECRET=template\n")

  const manager = new WorkspaceManager({
    rootDir: path.join(base, "workspaces"),
    templateDir: template
  })
  const dir = await manager.ensure(PROJECT_ID)
  await writeFile(path.join(dir, ".env"), "SECRET=workspace\n")
  const code = new CodeAccess({ workspaces: manager })

  return { base, manager, dir, code }
}

async function trySymlink(target: string, link: string): Promise<boolean> {
  try {
    if (process.platform === "win32") {
      await symlink(target, link, "file")
    } else {
      await symlink(target, link)
    }
    return true
  } catch {
    return false
  }
}

function parseZip(bytes: Uint8Array): Array<{
  path: string
  content: string
  method: number
}> {
  const buffer = Buffer.from(bytes)
  const entries: Array<{ path: string; content: string; method: number }> = []
  let offset = 0

  while (
    offset + 30 <= buffer.byteLength &&
    buffer.readUInt32LE(offset) === 0x04034b50
  ) {
    const method = buffer.readUInt16LE(offset + 8)
    const size = buffer.readUInt32LE(offset + 18)
    const nameLength = buffer.readUInt16LE(offset + 26)
    const extraLength = buffer.readUInt16LE(offset + 28)
    const nameStart = offset + 30
    const name = buffer
      .subarray(nameStart, nameStart + nameLength)
      .toString("utf8")
    const dataStart = nameStart + nameLength + extraLength
    const content = buffer
      .subarray(dataStart, dataStart + size)
      .toString("utf8")
    entries.push({ path: name, content, method })
    offset = dataStart + size
  }

  if (offset + 22 > buffer.byteLength) {
    throw new Error("zip is missing its end record")
  }

  if (buffer.readUInt32LE(buffer.byteLength - 22) !== 0x06054b50) {
    throw new Error("zip end record is invalid")
  }

  return entries
}

afterAll(async () => {
  await Promise.all(
    roots.map((root) => rm(root, { recursive: true, force: true }))
  )
})

describe("CodeAccess", () => {
  test("lists current workspace files and omits ignored entries", async () => {
    const { code } = await setup()

    const files = await code.listFiles(PROJECT_ID)

    expect(files.map((file) => file.path)).toEqual([
      "package.json",
      "src/App.tsx",
      "src/index.css"
    ])
    expect(files[0]?.size).toBe(16)
  })

  test("reads a utf-8 file and normalizes its path", async () => {
    const { code } = await setup()

    const file = await code.readFile(PROJECT_ID, "./src\\App.tsx")

    expect(file).toEqual({
      path: "src/App.tsx",
      size: 54,
      content: "export default function App() { return <p>hello</p> }\n"
    })
  })

  test("rejects traversal, absolute paths, ignored files, and directories", async () => {
    const { code } = await setup()

    for (const requested of [
      "../secret.txt",
      "src/../../secret.txt",
      "/etc/passwd",
      "C:\\secret.txt",
      ".env",
      "src/./../.env",
      "node_modules/react/index.js",
      "src"
    ]) {
      await expect(code.readFile(PROJECT_ID, requested)).rejects.toMatchObject({
        code: "invalid_path",
        status: 400
      })
    }

    await expect(
      code.readFile(PROJECT_ID, "src/Missing.tsx")
    ).rejects.toMatchObject({ code: "file_not_found", status: 404 })
  })

  test("rejects binary and oversized files", async () => {
    const { code, dir } = await setup()
    await writeFile(
      path.join(dir, "src", "binary.bin"),
      Buffer.from([0x61, 0x00, 0x62])
    )
    await writeFile(
      path.join(dir, "src", "invalid-utf8.txt"),
      Buffer.from([0xc3, 0x28])
    )
    await writeFile(
      path.join(dir, "src", "large.txt"),
      Buffer.alloc(256 * 1024 + 1, 0x61)
    )

    await expect(
      code.readFile(PROJECT_ID, "src/binary.bin")
    ).rejects.toMatchObject({ code: "binary_file", status: 415 })
    await expect(
      code.readFile(PROJECT_ID, "src/invalid-utf8.txt")
    ).rejects.toMatchObject({ code: "binary_file", status: 415 })
    await expect(
      code.readFile(PROJECT_ID, "src/large.txt")
    ).rejects.toMatchObject({ code: "file_too_large", status: 413 })
  })

  test("skips and rejects symbolic links", async () => {
    const { base, code, dir } = await setup()
    const outside = path.join(base, "outside.txt")
    await writeFile(outside, "outside secret\n")
    const linked = await trySymlink(outside, path.join(dir, "src", "link.txt"))
    if (!linked) return

    const files = await code.listFiles(PROJECT_ID)
    expect(files.some((file) => file.path === "src/link.txt")).toBe(false)

    await expect(code.readFile(PROJECT_ID, "src/link.txt")).rejects.toMatchObject({
      code: "unsafe_path",
      status: 400
    })
  })

  test("builds a source zip with the current workspace files", async () => {
    const { code } = await setup()

    const archive = await code.archive(PROJECT_ID)
    const entries = parseZip(archive.bytes)

    expect(archive.filename).toBe("proclus-abcdef12.zip")
    expect(archive.fileCount).toBe(3)
    expect(entries.map((entry) => entry.path)).toEqual([
      "package.json",
      "src/App.tsx",
      "src/index.css"
    ])
    expect(entries.every((entry) => entry.method === 0)).toBe(true)
    expect(entries[1]?.content).toBe(
      "export default function App() { return <p>hello</p> }\n"
    )
  })

  test("rejects a blank path with a code error", async () => {
    const { code } = await setup()

    await expect(
      code.readFile(PROJECT_ID, "   ")
    ).rejects.toBeInstanceOf(CodeError)
  })
})
