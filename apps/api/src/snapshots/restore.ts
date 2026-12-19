import {
  mkdir,
  readdir,
  rmdir,
  rm,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import {
  isIgnoredWorkspaceEntry,
  type WorkspaceManager,
  workspaces as defaultWorkspaces
} from "../agent/workspace";
import { previews as defaultPreviews } from "../preview/preview";
import {
  snapshotManager as defaultSnapshots,
  type SnapshotManager,
  type SnapshotRecord
} from "./manager";
import {
  SnapshotError,
  snapshotStorage as defaultStorage,
  type SnapshotStorage
} from "./storage";

// restore a snapshot without touching generated or secret files

const SAFETY_LABEL_MAX = 120;

export type PreviewStopper = {
  stop(projectId: string): Promise<boolean>;
};

export type SnapshotRestoreOptions = {
  snapshots?: SnapshotManager;
  storage?: SnapshotStorage;
  workspaces?: WorkspaceManager;
  previews?: PreviewStopper;
  now?: () => Date;
};

export type RestoreResult = {
  snapshot: SnapshotRecord;
  safetySnapshot: SnapshotRecord;
};

export class SnapshotNotFoundError extends SnapshotError {
  constructor(snapshotId: string) {
    super(`snapshot "${snapshotId}" not found`);
    this.name = "SnapshotNotFoundError";
  }
}

export class SnapshotRestoreService {
  private readonly snapshots: SnapshotManager;
  private readonly storage: SnapshotStorage;
  private readonly workspaces: WorkspaceManager;
  private readonly previews: PreviewStopper;
  private readonly now: () => Date;

  constructor(options: SnapshotRestoreOptions = {}) {
    this.snapshots = options.snapshots ?? defaultSnapshots;
    this.storage = options.storage ?? defaultStorage;
    this.workspaces = options.workspaces ?? defaultWorkspaces;
    this.previews = options.previews ?? defaultPreviews;
    this.now = options.now ?? (() => new Date());
  }

  async restore(projectId: string, snapshotId: string): Promise<RestoreResult> {
    const target = await this.snapshots.get(projectId, snapshotId);

    if (!target) throw new SnapshotNotFoundError(snapshotId);

    await this.workspaces.ensure(projectId);
    const manifest = await this.storage.readManifest(projectId, snapshotId);

    for (const file of manifest.files) {
      assertRestorablePath(file.path);
    }

    const files = await this.storage.readFiles(
      projectId,
      snapshotId,
      manifest
    );

    // safety snapshot before any file change
    // keep the restore target so retention cannot remove it
    const safetySnapshot = await this.snapshots.create(projectId, {
      label: safetyLabel(target.label),
      keep: [snapshotId]
    });

    await this.previews.stop(projectId);
    await clearWorkspace(this.workspaces.dirFor(projectId));

    for (const file of files) {
      const targetPath = this.workspaces.resolve(projectId, file.path);
      await mkdir(path.dirname(targetPath), { recursive: true });
      await writeFile(targetPath, file.contents);
    }

    const snapshot = await this.snapshots.markRestored(
      projectId,
      snapshotId,
      this.now()
    );

    return { snapshot, safetySnapshot };
  }
}

async function clearWorkspace(dir: string): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });

  for (const entry of entries) {
    if (isIgnoredWorkspaceEntry(entry.name)) continue;

    const target = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      await clearWorkspace(target);
      // ignored entries can keep a folder non-empty
      await rmdir(target).catch(() => {});
    } else {
      await rm(target, { recursive: true, force: true });
    }
  }
}

function assertRestorablePath(relative: string): void {
  if (relative.split("/").some(isIgnoredWorkspaceEntry)) {
    throw new SnapshotError(`snapshot path "${relative}" is ignored`);
  }
}

function safetyLabel(label: string): string {
  const text = `Before restore: ${label}`;
  if (text.length <= SAFETY_LABEL_MAX) return text;
  return `${text.slice(0, SAFETY_LABEL_MAX - 3)}...`;
}

// shared instance
export const snapshotRestore = new SnapshotRestoreService();
