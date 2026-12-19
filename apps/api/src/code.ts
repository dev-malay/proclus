import {
  lstat,
  readFile,
  readdir,
  realpath,
  stat
} from "node:fs/promises"
import path from "node:path"
import {
  isIgnoredWorkspaceEntry,
  WorkspaceError,
  type WorkspaceManager,
  workspaces as defaultWorkspaces
} from "./agent/workspace"

// Read-only access to the current project workspace for the code viewer and
// source downloads. Every path stays inside the project folder, and generated,
// secret, binary, and oversized files are kept out of the API.

const MAX_LIST_FILES = 2_000
const MAX_READ_BYTES = 256 * 1024
const MAX_ARCHIVE_FILES = 1_000
const MAX_ARCHIVE_BYTES = 10 * 1024 * 1024

const ZIP_FLAG_UTF8 = 0x0800
const ZIP_METHOD_STORE = 0
const ZIP_VERSION = 20
const ZIP_DOS_TIME = 0
// 1980-01-01, the earliest date a zip header can represent.
const ZIP_DOS_DATE = 0x0021

export class CodeError extends Error {
  readonly status: number
  readonly code: string

  constructor(message: string, status: number, code: string) {
    super(message)
    this.name = "CodeError"
    this.status = status
    this.code = code
  }
}

export type CodeFileEntry = {
  path: string
  size: number
}

export type CodeFileContent = {
  path: string
  size: number
  content: string
}

export type CodeArchive = {
  filename: string
  bytes: Uint8Array
  fileCount: number
}

export type CodeAccessOptions = {
  workspaces?: WorkspaceManager
}

export class CodeAccess {
  private readonly workspaces: WorkspaceManager

  constructor(options: CodeAccessOptions = {}) {
    this.workspaces = options.workspaces ?? defaultWorkspaces
  }

  async listFiles(projectId: string): Promise<CodeFileEntry[]> {
    const root = await this.ensureWorkspace(projectId)
    const files = await scanWorkspace(root, MAX_LIST_FILES)
    return files.map((file) => ({ path: file.path, size: file.size }))
  }

  async readFile(
    projectId: string,
    requestedPath: string
  ): Promise<CodeFileContent> {
    const root = await this.ensureWorkspace(projectId)
    const target = await resolveReadTarget(this.workspaces, projectId, root, requestedPath)
    const info = await lstat(target.absolute).catch(() => null)

    if (!info || !info.isFile()) {
      throw new CodeError(`file not found: ${target.relative}`, 404, "file_not_found")
    }

    if (info.size > MAX_READ_BYTES) {
      throw new CodeError(
        `"${target.relative}" is ${info.size} bytes, over the ${MAX_READ_BYTES} byte read limit`,
        413,
        "file_too_large"
      )
    }

    const buffer = await readFile(target.absolute)

    if (buffer.byteLength > MAX_READ_BYTES) {
      throw new CodeError(
        `"${target.relative}" is over the ${MAX_READ_BYTES} byte read limit`,
        413,
        "file_too_large"
      )
    }

    const content = decodeText(buffer, target.relative)
    return {
      path: target.relative,
      size: buffer.byteLength,
      content
    }
  }

  async archive(projectId: string): Promise<CodeArchive> {
    const root = await this.ensureWorkspace(projectId)
    const files = await scanWorkspace(root, MAX_ARCHIVE_FILES)
    const entries: ZipEntry[] = []
    let totalBytes = 0

    for (const file of files) {
      if (file.size > MAX_ARCHIVE_BYTES) {
        throw new CodeError(
          `"${file.path}" is over the archive size limit`,
          413,
          "archive_too_large"
        )
      }

      totalBytes += file.size

      if (totalBytes > MAX_ARCHIVE_BYTES) {
        throw new CodeError(
          "the project is over the archive size limit",
          413,
          "archive_too_large"
        )
      }

      const data = await readFile(file.absolute)

      if (data.byteLength > MAX_ARCHIVE_BYTES) {
        throw new CodeError(
          `"${file.path}" is over the archive size limit`,
          413,
          "archive_too_large"
        )
      }

      entries.push({ path: file.path, data })
    }

    return {
      filename: `proclus-${projectId.slice(0, 8)}.zip`,
      bytes: createZip(entries),
      fileCount: entries.length
    }
  }

  private async ensureWorkspace(projectId: string): Promise<string> {
    try {
      return await this.workspaces.ensure(projectId)
    } catch (error) {
      if (error instanceof WorkspaceError) {
        throw new CodeError(error.message, 400, "invalid_workspace")
      }

      throw error
    }
  }
}

type ScannedFile = {
  path: string
  absolute: string
  size: number
}

async function scanWorkspace(
  root: string,
  maxFiles: number
): Promise<ScannedFile[]> {
  const info = await stat(root).catch(() => null)

  if (!info?.isDirectory()) {
    throw new CodeError("workspace not found", 404, "workspace_not_found")
  }

  const files: ScannedFile[] = []
  await walkWorkspace(root, "", maxFiles, files)
  files.sort((first, second) =>
    first.path < second.path ? -1 : first.path > second.path ? 1 : 0
  )
  return files
}

async function walkWorkspace(
  dir: string,
  prefix: string,
  maxFiles: number,
  files: ScannedFile[]
): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true })
  entries.sort((first, second) =>
    first.name < second.name ? -1 : first.name > second.name ? 1 : 0
  )

  for (const entry of entries) {
    if (isIgnoredWorkspaceEntry(entry.name)) continue
    if (entry.isSymbolicLink()) continue

    const absolute = path.join(dir, entry.name)
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name

    if (entry.isDirectory()) {
      await walkWorkspace(absolute, relative, maxFiles, files)
      continue
    }

    if (!entry.isFile()) continue

    const info = await lstat(absolute).catch(() => null)
    if (!info || info.isSymbolicLink() || !info.isFile()) continue

    if (files.length >= maxFiles) {
      throw new CodeError(
        `the workspace has more than ${maxFiles} files`,
        413,
        "too_many_files"
      )
    }

    files.push({ path: relative, absolute, size: info.size })
  }
}

type ReadTarget = {
  absolute: string
  relative: string
}

async function resolveReadTarget(
  manager: WorkspaceManager,
  projectId: string,
  root: string,
  requested: string
): Promise<ReadTarget> {
  if (typeof requested !== "string" || requested.trim().length === 0) {
    throw new CodeError("path is required", 400, "invalid_path")
  }

  let absolute: string

  try {
    absolute = manager.resolve(projectId, requested)
  } catch (error) {
    if (error instanceof WorkspaceError) {
      throw new CodeError(error.message, 400, "invalid_path")
    }

    throw error
  }

  const relative = normalizeRelativePath(requested)

  const rootReal = await realpath(root).catch(() => null)

  if (!rootReal) {
    throw new CodeError("workspace not found", 404, "workspace_not_found")
  }

  const segments = relative.split("/")
  let current = root

  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] ?? ""
    current = path.join(current, segment)
    const info = await lstat(current).catch(() => null)

    if (!info) {
      throw new CodeError(`file not found: ${relative}`, 404, "file_not_found")
    }

    if (info.isSymbolicLink()) {
      throw new CodeError(
        `symbolic links are not accessible: ${relative}`,
        400,
        "unsafe_path"
      )
    }

    if (index < segments.length - 1) {
      if (!info.isDirectory()) {
        throw new CodeError(
          `file not found: ${relative}`,
          404,
          "file_not_found"
        )
      }
      continue
    }

    if (info.isDirectory()) {
      throw new CodeError(`"${relative}" is a directory`, 400, "invalid_path")
    }

    if (!info.isFile()) {
      throw new CodeError(
        `"${relative}" is not a regular file`,
        400,
        "invalid_path"
      )
    }
  }

  assertInside(rootReal, await realpath(absolute), relative)
  return { absolute, relative }
}

function normalizeRelativePath(requested: string): string {
  const portable = requested.replaceAll("\\", "/")
  const segments = portable
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".")

  if (segments.length === 0) {
    throw new CodeError("path must name a file", 400, "invalid_path")
  }

  if (segments.some(isIgnoredWorkspaceEntry)) {
    throw new CodeError(
      `"${requested}" is not available in the code viewer`,
      400,
      "invalid_path"
    )
  }

  return segments.join("/")
}

function assertInside(rootReal: string, candidateReal: string, relative: string): void {
  const root = process.platform === "win32" ? rootReal.toLowerCase() : rootReal
  const candidate =
    process.platform === "win32" ? candidateReal.toLowerCase() : candidateReal

  if (candidate !== root && !candidate.startsWith(root + path.sep)) {
    throw new CodeError(
      `"${relative}" escapes the workspace`,
      400,
      "unsafe_path"
    )
  }
}

function decodeText(buffer: Buffer, relative: string): string {
  if (buffer.includes(0)) {
    throw new CodeError(
      `"${relative}" appears to be binary`,
      415,
      "binary_file"
    )
  }

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer)
  } catch {
    throw new CodeError(
      `"${relative}" is not valid UTF-8 text`,
      415,
      "binary_file"
    )
  }
}

export type ZipEntry = {
  path: string
  data: Uint8Array
}

const CRC_TABLE = createCrcTable()

function createCrcTable(): Uint32Array {
  const table = new Uint32Array(256)

  for (let index = 0; index < 256; index += 1) {
    let value = index

    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }

    table[index] = value >>> 0
  }

  return table
}

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff

  for (let index = 0; index < data.length; index += 1) {
    const byte = data[index] ?? 0
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8)
  }

  return (crc ^ 0xffffffff) >>> 0
}

export function createZip(entries: ZipEntry[]): Uint8Array {
  if (entries.length > 0xffff) {
    throw new CodeError("archive has too many files", 413, "archive_too_large")
  }

  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const name = Buffer.from(entry.path, "utf8")
    const data = Buffer.from(entry.data)
    const checksum = crc32(data)

    if (offset > 0xffffffff) {
      throw new CodeError("archive is too large", 413, "archive_too_large")
    }

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(ZIP_VERSION, 4)
    local.writeUInt16LE(ZIP_FLAG_UTF8, 6)
    local.writeUInt16LE(ZIP_METHOD_STORE, 8)
    local.writeUInt16LE(ZIP_DOS_TIME, 10)
    local.writeUInt16LE(ZIP_DOS_DATE, 12)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(data.byteLength, 18)
    local.writeUInt32LE(data.byteLength, 22)
    local.writeUInt16LE(name.byteLength, 26)
    local.writeUInt16LE(0, 28)

    localParts.push(local, name, data)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(ZIP_VERSION, 4)
    central.writeUInt16LE(ZIP_VERSION, 6)
    central.writeUInt16LE(ZIP_FLAG_UTF8, 8)
    central.writeUInt16LE(ZIP_METHOD_STORE, 10)
    central.writeUInt16LE(ZIP_DOS_TIME, 12)
    central.writeUInt16LE(ZIP_DOS_DATE, 14)
    central.writeUInt32LE(checksum, 16)
    central.writeUInt32LE(data.byteLength, 20)
    central.writeUInt32LE(data.byteLength, 24)
    central.writeUInt16LE(name.byteLength, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)

    centralParts.push(central, name)
    offset += local.byteLength + name.byteLength + data.byteLength
  }

  const centralSize = centralParts.reduce(
    (total, part) => total + part.byteLength,
    0
  )
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)

  return new Uint8Array(Buffer.concat(localParts.concat(centralParts, end)))
}

export const projectCode = new CodeAccess()
