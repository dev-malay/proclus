import { createHash } from "node:crypto";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { and, asc, eq } from "drizzle-orm";
import { db, projectSnapshot, projectSnapshotFile } from "@repo/db";
import { isIgnoredWorkspaceEntry } from "../agent/workspace";

// frozen copy of a project's files
// manifest : stored file list used by restore

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(MODULE_DIR, "../../../..");
const DEFAULT_ROOT_DIR = path.join(REPO_ROOT, ".proclus", "snapshots");
const MANIFEST_FILE = "manifest.json";
const FILES_DIR = "files";
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export type SnapshotFile = {
  path: string;
  size: number;
  sha256: string;
};

export type SnapshotManifest = {
  version: 1;
  projectId: string;
  snapshotId: string;
  createdAt: string;
  files: SnapshotFile[];
};

export type SnapshotCapture = {
  manifest: SnapshotManifest;
  manifestHash: string;
  fileCount: number;
  sizeBytes: number;
};

export type SnapshotFileContents = {
  path: string;
  contents: Uint8Array;
};

export type CaptureSnapshotInput = {
  projectId: string;
  snapshotId: string;
  sourceDir: string;
  createdAt?: Date;
};

export type SnapshotStorageOptions = {
  rootDir?: string;
};

export interface SnapshotStorage {
  capture(input: CaptureSnapshotInput): Promise<SnapshotCapture>;
  readManifest(projectId: string, snapshotId: string): Promise<SnapshotManifest>;
  readFiles(
    projectId: string,
    snapshotId: string,
    manifest: SnapshotManifest
  ): Promise<SnapshotFileContents[]>;
  remove(projectId: string, snapshotId: string): Promise<boolean>;
}

export class SnapshotError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SnapshotError";
  }
}

export class LocalSnapshotStorage implements SnapshotStorage {
  private readonly rootDir: string;

  constructor(options: SnapshotStorageOptions = {}) {
    this.rootDir = path.resolve(
      options.rootDir ?? envPath("SNAPSHOTS_DIR", DEFAULT_ROOT_DIR)
    );
  }

  // validate snapshot ids as safe path segments
  dirFor(projectId: string, snapshotId: string): string {
    assertSegment("project id", projectId);
    assertSegment("snapshot id", snapshotId);
    return path.join(this.rootDir, projectId, snapshotId);
  }

  filesDirFor(projectId: string, snapshotId: string): string {
    return path.join(this.dirFor(projectId, snapshotId), FILES_DIR);
  }

  // stage the copy first
  // never leave a complete-looking folder after a failed copy
  async capture(input: CaptureSnapshotInput): Promise<SnapshotCapture> {
    const { projectId, snapshotId } = input;
    const target = this.dirFor(projectId, snapshotId);
    const scanned = await scanSnapshotSource(input.sourceDir);
    const existing = await stat(target).catch(() => null);

    if (existing) {
      throw new SnapshotError(`snapshot "${snapshotId}" already exists`);
    }

    await mkdir(path.dirname(target), { recursive: true });

    const staging = path.join(
      this.rootDir,
      `.tmp-${projectId}-${snapshotId}-${crypto.randomUUID()}`
    );

    try {
      const filesDir = path.join(staging, FILES_DIR);
      await mkdir(filesDir, { recursive: true });

      for (const file of scanned.files) {
        const targetPath = path.join(filesDir, ...file.path.split("/"));
        await mkdir(path.dirname(targetPath), { recursive: true });
        await writeFile(targetPath, file.contents);
      }

      const manifest = createManifest(
        projectId,
        snapshotId,
        input.createdAt,
        scanned.files
      );
      const bytes = serializeManifest(manifest);

      await writeFile(path.join(staging, MANIFEST_FILE), bytes);
      await rename(staging, target);

      return captureResult(manifest, bytes);
    } catch (error) {
      await rm(staging, { recursive: true, force: true });

      if (error instanceof SnapshotError) throw error;

      throw new SnapshotError(`could not store snapshot "${snapshotId}"`, {
        cause: error
      });
    }
  }

  async readManifest(
    projectId: string,
    snapshotId: string
  ): Promise<SnapshotManifest> {
    const manifestPath = path.join(
      this.dirFor(projectId, snapshotId),
      MANIFEST_FILE
    );
    let bytes: string;

    try {
      bytes = await readFile(manifestPath, "utf8");
    } catch (error) {
      throw new SnapshotError(
        `snapshot "${snapshotId}" is missing its manifest`,
        { cause: error }
      );
    }

    let data: unknown;

    try {
      data = JSON.parse(bytes);
    } catch (error) {
      throw new SnapshotError(
        `snapshot "${snapshotId}" has an unreadable manifest`,
        { cause: error }
      );
    }

    return parseManifest(data, projectId, snapshotId);
  }

  async readFiles(
    projectId: string,
    snapshotId: string,
    manifest: SnapshotManifest
  ): Promise<SnapshotFileContents[]> {
    const filesDir = this.filesDirFor(projectId, snapshotId);
    const files: SnapshotFileContents[] = [];

    for (const file of manifest.files) {
      const source = path.join(filesDir, ...file.path.split("/"));
      let contents: Buffer;

      try {
        contents = await readFile(source);
      } catch (error) {
        throw new SnapshotError(`snapshot file "${file.path}" is missing`, {
          cause: error
        });
      }

      verifySnapshotFile(file, contents);
      files.push({ path: file.path, contents });
    }

    return files;
  }

  // false if folder already gone
  async remove(projectId: string, snapshotId: string): Promise<boolean> {
    const target = this.dirFor(projectId, snapshotId);
    const existing = await stat(target).catch(() => null);

    if (!existing) return false;

    await rm(target, { recursive: true, force: true, maxRetries: 3 });
    return true;
  }
}

export class PostgresSnapshotStorage implements SnapshotStorage {
  async capture(input: CaptureSnapshotInput): Promise<SnapshotCapture> {
    const { projectId, snapshotId } = input;
    assertSegment("project id", projectId);
    assertSegment("snapshot id", snapshotId);

    const scanned = await scanSnapshotSource(input.sourceDir);
    const existing = await db
      .select({ path: projectSnapshotFile.path })
      .from(projectSnapshotFile)
      .where(
        and(
          eq(projectSnapshotFile.projectId, projectId),
          eq(projectSnapshotFile.snapshotId, snapshotId)
        )
      )
      .limit(1);

    if (existing.length > 0) {
      throw new SnapshotError(`snapshot "${snapshotId}" already exists`);
    }

    const manifest = createManifest(
      projectId,
      snapshotId,
      input.createdAt,
      scanned.files
    );
    const bytes = serializeManifest(manifest);

    if (scanned.files.length > 0) {
      try {
        await db.insert(projectSnapshotFile).values(
          scanned.files.map((file) => ({
            snapshotId,
            projectId,
            path: file.path,
            size: file.size,
            sha256: file.sha256,
            content: Buffer.from(file.contents).toString("base64")
          }))
        );
      } catch (error) {
        throw new SnapshotError(`could not store snapshot "${snapshotId}"`, {
          cause: error
        });
      }
    }

    return captureResult(manifest, bytes);
  }

  async readManifest(
    projectId: string,
    snapshotId: string
  ): Promise<SnapshotManifest> {
    assertSegment("project id", projectId);
    assertSegment("snapshot id", snapshotId);

    const [row] = await db
      .select({ createdAt: projectSnapshot.createdAt })
      .from(projectSnapshot)
      .where(
        and(
          eq(projectSnapshot.projectId, projectId),
          eq(projectSnapshot.id, snapshotId)
        )
      )
      .limit(1);

    if (!row) {
      throw new SnapshotError(
        `snapshot "${snapshotId}" is missing its manifest`
      );
    }

    const files = await db
      .select({
        path: projectSnapshotFile.path,
        size: projectSnapshotFile.size,
        sha256: projectSnapshotFile.sha256
      })
      .from(projectSnapshotFile)
      .where(
        and(
          eq(projectSnapshotFile.projectId, projectId),
          eq(projectSnapshotFile.snapshotId, snapshotId)
        )
      )
      .orderBy(asc(projectSnapshotFile.path));

    const value: unknown = {
      version: 1,
      projectId,
      snapshotId,
      createdAt: row.createdAt.toISOString(),
      files
    };

    return parseManifest(value, projectId, snapshotId);
  }

  async readFiles(
    projectId: string,
    snapshotId: string,
    manifest: SnapshotManifest
  ): Promise<SnapshotFileContents[]> {
    assertSegment("project id", projectId);
    assertSegment("snapshot id", snapshotId);

    const rows = await db
      .select({
        path: projectSnapshotFile.path,
        content: projectSnapshotFile.content
      })
      .from(projectSnapshotFile)
      .where(
        and(
          eq(projectSnapshotFile.projectId, projectId),
          eq(projectSnapshotFile.snapshotId, snapshotId)
        )
      );
    const stored = new Map(rows.map((row) => [row.path, row.content]));
    const files: SnapshotFileContents[] = [];

    for (const file of manifest.files) {
      const content = stored.get(file.path);

      if (content === undefined) {
        throw new SnapshotError(`snapshot file "${file.path}" is missing`);
      }

      const contents = Buffer.from(content, "base64");
      verifySnapshotFile(file, contents);
      files.push({ path: file.path, contents });
    }

    return files;
  }

  async remove(projectId: string, snapshotId: string): Promise<boolean> {
    assertSegment("project id", projectId);
    assertSegment("snapshot id", snapshotId);

    const rows = await db
      .delete(projectSnapshotFile)
      .where(
        and(
          eq(projectSnapshotFile.projectId, projectId),
          eq(projectSnapshotFile.snapshotId, snapshotId)
        )
      )
      .returning({ path: projectSnapshotFile.path });

    return rows.length > 0;
  }
}

type ScannedSnapshotFile = SnapshotFile & {
  contents: Uint8Array;
};

async function scanSnapshotSource(
  sourceDir: string
): Promise<{ files: ScannedSnapshotFile[] }> {
  const source = path.resolve(sourceDir);
  const sourceInfo = await stat(source).catch(() => null);

  if (!sourceInfo?.isDirectory()) {
    throw new SnapshotError(`snapshot source is missing at ${source}`);
  }

  const files: ScannedSnapshotFile[] = [];
  await scanTree(source, "", files);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files };
}

async function scanTree(
  source: string,
  prefix: string,
  files: ScannedSnapshotFile[]
): Promise<void> {
  const entries = await readdir(source, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const entry of entries) {
    if (isIgnoredWorkspaceEntry(entry.name)) continue;
    if (entry.isSymbolicLink()) continue;

    const from = path.join(source, entry.name);
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;

    if (entry.isDirectory()) {
      await scanTree(from, relative, files);
    } else if (entry.isFile()) {
      assertManifestPath(relative);
      const contents = await readFile(from);
      files.push({
        path: relative,
        size: contents.byteLength,
        sha256: sha256(contents),
        contents
      });
    }
  }
}

function createManifest(
  projectId: string,
  snapshotId: string,
  createdAt: Date | undefined,
  files: SnapshotFile[]
): SnapshotManifest {
  return {
    version: 1,
    projectId,
    snapshotId,
    createdAt: (createdAt ?? new Date()).toISOString(),
    files: files.map((file) => ({
      path: file.path,
      size: file.size,
      sha256: file.sha256
    }))
  };
}

function captureResult(
  manifest: SnapshotManifest,
  bytes: string
): SnapshotCapture {
  return {
    manifest,
    manifestHash: sha256(bytes),
    fileCount: manifest.files.length,
    sizeBytes: manifest.files.reduce((total, file) => total + file.size, 0)
  };
}

function verifySnapshotFile(file: SnapshotFile, contents: Uint8Array): void {
  if (contents.byteLength !== file.size) {
    throw new SnapshotError(`snapshot file "${file.path}" has the wrong size`);
  }

  if (sha256(contents) !== file.sha256) {
    throw new SnapshotError(`snapshot file "${file.path}" has the wrong hash`);
  }
}

function parseManifest(
  value: unknown,
  projectId: string,
  snapshotId: string
): SnapshotManifest {
  if (!isRecord(value)) {
    throw new SnapshotError("snapshot manifest must be an object");
  }

  if (value["version"] !== 1) {
    throw new SnapshotError("unsupported snapshot manifest version");
  }

  if (
    value["projectId"] !== projectId ||
    value["snapshotId"] !== snapshotId
  ) {
    throw new SnapshotError("snapshot manifest does not match its folder");
  }

  const createdAt = value["createdAt"];

  if (
    typeof createdAt !== "string" ||
    Number.isNaN(Date.parse(createdAt))
  ) {
    throw new SnapshotError("snapshot manifest has an invalid created time");
  }

  const rawFiles = value["files"];

  if (!Array.isArray(rawFiles)) {
    throw new SnapshotError("snapshot manifest is missing its files");
  }
  const seen = new Set<string>();
  const files: SnapshotFile[] = [];

  for (const item of rawFiles) {
    if (!isRecord(item)) {
      throw new SnapshotError("snapshot manifest contains an invalid file");
    }

    const filePath = item["path"];
    assertManifestPath(filePath);

    if (seen.has(filePath)) {
      throw new SnapshotError(
        `snapshot manifest contains duplicate path "${filePath}"`
      );
    }

    seen.add(filePath);

    const size = item["size"];

    if (
      typeof size !== "number" ||
      !Number.isSafeInteger(size) ||
      size < 0
    ) {
      throw new SnapshotError(
        `snapshot manifest has an invalid size for "${filePath}"`
      );
    }

    const hash = item["sha256"];

    if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) {
      throw new SnapshotError(
        `snapshot manifest has an invalid hash for "${filePath}"`
      );
    }

    files.push({
      path: filePath,
      size,
      sha256: hash
    });
  }

  return {
    version: 1,
    projectId,
    snapshotId,
    createdAt,
    files
  };
}

function assertManifestPath(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new SnapshotError("snapshot paths must be non-empty strings");
  }

  if (value !== value.trim()) {
    throw new SnapshotError(`"${value}" is not a normalized snapshot path`);
  }

  if (value.includes("\0") || value.includes("\\") || value.includes(":")) {
    throw new SnapshotError(`"${value}" is not a safe snapshot path`);
  }

  if (value.startsWith("/")) {
    throw new SnapshotError(`"${value}" must be relative to the snapshot`);
  }

  const segments = value.split("/");

  if (
    segments.some(
      (segment) =>
        segment.length === 0 || segment === "." || segment === ".."
    )
  ) {
    throw new SnapshotError(`"${value}" must stay inside the snapshot`);
  }
}

function assertSegment(label: string, value: string): void {
  if (!SEGMENT.test(value)) {
    throw new SnapshotError(`invalid ${label} "${value}"`);
  }
}

function serializeManifest(manifest: SnapshotManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function envPath(name: string, fallback: string): string {
  const value = process.env[name]?.trim();
  return value ? path.resolve(REPO_ROOT, value) : fallback;
}

export function createSnapshotStorage(): SnapshotStorage {
  const mode = process.env["SNAPSHOT_STORAGE"]?.trim().toLowerCase();
  return mode === "postgres"
    ? new PostgresSnapshotStorage()
    : new LocalSnapshotStorage();
}

// shared instance
export const snapshotStorage: SnapshotStorage = createSnapshotStorage();
