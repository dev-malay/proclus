import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  rename,
  rm,
  stat,
  symlink
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url"

// A workspace is the local folder where a project's generated app lives. The
// manager owns the folder layout, scaffolding, path safety, and cleanup so the
// agent tools and the preview server never build paths themselves.

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(MODULE_DIR, "../../../..");
const DEFAULT_ROOT_DIR = path.join(REPO_ROOT, ".proclus", "workspaces");
const DEFAULT_TEMPLATE_DIR = path.join(REPO_ROOT, "apps", "react-template");

// Project ids come from the database as UUIDs. The stricter pattern keeps a
// crafted id from becoming a path segment or escaping the workspace root.
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const IGNORED_NAMES = new Set([
  "node_modules",
  "dist",
  "coverage",
  ".turbo",
  ".git",
  ".build",
  ".vite-preview",
  ".DS_Store",
  "Thumbs.db",
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock"
]);

export type WorkspaceHydrator = (input: {
  projectId: string;
  workspaceDir: string;
}) => Promise<boolean>;

export type WorkspaceManagerOptions = {
  rootDir?: string;
  templateDir?: string;
  hydrator?: WorkspaceHydrator;
};

export class WorkspaceError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WorkspaceError";
  }
}

export class WorkspaceManager {
  private readonly rootDir: string;
  private readonly templateDir: string;
  private hydrator: WorkspaceHydrator | null;
  // Ensures that two concurrent requests for the same new project do not copy
  // the template into the same folder twice.
  private readonly pending = new Map<string, Promise<string>>();

  constructor(options: WorkspaceManagerOptions = {}) {
    this.rootDir = path.resolve(
      options.rootDir ?? envPath("WORKSPACES_DIR", DEFAULT_ROOT_DIR)
    );
    this.templateDir = path.resolve(
      options.templateDir ??
        envPath("WORKSPACE_TEMPLATE_DIR", DEFAULT_TEMPLATE_DIR)
    );
    this.hydrator = options.hydrator ?? null;
  }

  // Configure snapshot hydration for missing workspaces.
  setHydrator(hydrator: WorkspaceHydrator | null): void {
    this.hydrator = hydrator;
  }

  // The folder that holds one project's files.
  dirFor(projectId: string): string {
    assertProjectId(projectId);
    return path.join(this.rootDir, projectId);
  }

  // The source folder for new workspaces. The preview server links the
  // template's installed packages into a workspace.
  templateRoot(): string {
    return this.templateDir;
  }

  // Resolve a project-relative path for the file tools. Absolute paths and
  // parent traversal are rejected here, before any filesystem call.
  resolve(projectId: string, relativePath: string): string {
    const root = this.dirFor(projectId);

    if (relativePath.includes("\0")) {
      throw new WorkspaceError("workspace paths cannot contain null bytes");
    }

    const portable = relativePath.replaceAll("\\", "/");

    if (
      path.posix.isAbsolute(portable) ||
      path.win32.isAbsolute(relativePath) ||
      /^[A-Za-z]:/.test(relativePath)
    ) {
      throw new WorkspaceError(
        `"${relativePath}" must be relative to the workspace`
      );
    }

    const segments = portable
      .split("/")
      .filter((segment) => segment.length > 0 && segment !== ".");

    if (segments.includes("..")) {
      throw new WorkspaceError(
        `"${relativePath}" must stay inside the workspace`
      );
    }

    // A drive-relative segment such as "C:foo" is not absolute on Windows but
    // can still leave the workspace root.
    if (segments.some((segment) => segment.includes(":"))) {
      throw new WorkspaceError(
        `"${relativePath}" must stay inside the workspace`
      );
    }

    const resolved = path.resolve(root, ...segments);

    if (resolved !== root && !resolved.startsWith(root + path.sep)) {
      throw new WorkspaceError(
        `"${relativePath}" must stay inside the workspace`
      );
    }

    return resolved;
  }

  async exists(projectId: string): Promise<boolean> {
    const info = await stat(this.dirFor(projectId)).catch(() => null);
    return info?.isDirectory() ?? false;
  }

  // Create the workspace from the template if it is missing. An existing
  // workspace is returned untouched so generated edits survive a restart.
  async ensure(projectId: string): Promise<string> {
    const target = this.dirFor(projectId);
    const pending = this.pending.get(target);

    if (pending) return pending;

    const task = this.ensureOnce(projectId, target);
    this.pending.set(target, task);

    try {
      return await task;
    } finally {
      this.pending.delete(target);
    }
  }

  // Remove a project's files. Returns false when no workspace existed.
  async remove(projectId: string): Promise<boolean> {
    const target = this.dirFor(projectId);
    const existing = await stat(target).catch(() => null);

    if (!existing) return false;

    await rm(target, { recursive: true, force: true, maxRetries: 3 });
    return true;
  }

  private async ensureOnce(
    projectId: string,
    target: string
  ): Promise<string> {
    const existing = await stat(target).catch(() => null);

    if (existing) {
      if (!existing.isDirectory()) {
        throw new WorkspaceError(
          `workspace path for project "${projectId}" is not a directory`
        );
      }

      return target;
    }

    await mkdir(this.rootDir, { recursive: true });

    // Copy into a temporary folder first so a failed copy never leaves a
    // half-written project that later looks complete.
    const staging = path.join(
      this.rootDir,
      `.tmp-${projectId}-${crypto.randomUUID()}`
    );

    try {
      await mkdir(staging, { recursive: true });
      const hydrated = this.hydrator
        ? await this.hydrator({ projectId, workspaceDir: staging })
        : false;

      if (!hydrated) {
        const template = await stat(this.templateDir).catch(() => null);

        if (!template?.isDirectory()) {
          throw new WorkspaceError(
            `workspace template is missing at ${this.templateDir}`
          );
        }

        await copyTree(this.templateDir, staging);
      }

      await rename(staging, target);
    } catch (error) {
      await rm(staging, { recursive: true, force: true });

      // Another process may have finished the same project between the
      // existence check and the rename.
      const raced = await stat(target).catch(() => null);
      if (raced?.isDirectory()) return target;

      if (error instanceof WorkspaceError) throw error;

      throw new WorkspaceError(
        `could not create the workspace for project "${projectId}"`,
        { cause: error }
      );
    }

    return target;
  }
}

async function copyTree(source: string, target: string): Promise<void> {
  await mkdir(target, { recursive: true });

  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (isIgnoredWorkspaceEntry(entry.name)) continue;

    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);

    if (entry.isDirectory()) {
      await copyTree(from, to);
    } else if (entry.isFile()) {
      await copyFile(from, to)
    }
  }
}

// link the template modules into the workspace

export async function linkTemplateModules(
  workspaceDir: string,
  templateDir: string
): Promise<void> {
  const source = path.join(templateDir, "node_modules");
  const sourceInfo = await stat(source).catch(() => null);

  if (!sourceInfo?.isDirectory()) {
    throw new WorkspaceError(
      "template dependencies are missing; install the template first"
    );
  }

  const target = path.join(workspaceDir, "node_modules");
  const targetInfo = await stat(target).catch(() => null);
  if (targetInfo?.isDirectory()) return;

  const targetEntry = await lstat(target).catch(() => null);

  if (targetEntry) {
    if (!targetEntry.isSymbolicLink()) {
      throw new WorkspaceError(
        "the workspace node_modules entry is not a folder"
      );
    }

    await rm(target, { recursive: true, force: true });
  }

  try {
    await symlink(
      source,
      target,
      process.platform === "win32" ? "junction" : "dir"
    );
  } catch (error) {
    // Another request may have linked the same workspace in the meantime.
    const raced = await stat(target).catch(() => null);
    if (raced?.isDirectory()) return;

    throw new WorkspaceError("could not link the template dependencies", {
      cause: error
    });
  }
}

// Generated folders and local secrets are neither copied into a workspace nor
// listed by the file tools.
export function isIgnoredWorkspaceEntry(name: string): boolean {
  return (
    IGNORED_NAMES.has(name) ||
    name.endsWith(".tsbuildinfo") ||
    name === ".env" ||
    name.startsWith(".env.")
  );
}

function assertProjectId(projectId: string): void {
  if (!PROJECT_ID.test(projectId)) {
    throw new WorkspaceError(`invalid project id "${projectId}"`);
  }
}

function envPath(name: string, fallback: string): string {
  const value = process.env[name]?.trim();
  return value ? path.resolve(REPO_ROOT, value) : fallback;
}

// Shared instance for the API. Tests construct their own manager with a
// temporary root and template.
export const workspaces = new WorkspaceManager();
