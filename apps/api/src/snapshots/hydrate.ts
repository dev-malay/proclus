import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  isIgnoredWorkspaceEntry,
  type WorkspaceHydrator
} from "../agent/workspace";
import {
  snapshotManager as defaultSnapshots
} from "./manager";
import {
  SnapshotError,
  snapshotStorage as defaultStorage,
  type SnapshotStorage
} from "./storage";

// Restore the latest snapshot into a fresh workspace after an ephemeral restart.

export type SnapshotLister = {
  list(projectId: string): Promise<Array<{ id: string }>>;
};

export type HydrateWorkspaceOptions = {
  snapshots?: SnapshotLister;
  storage?: SnapshotStorage;
};

export function createWorkspaceHydrator(
  options: HydrateWorkspaceOptions = {}
): WorkspaceHydrator {
  const snapshots = options.snapshots ?? defaultSnapshots;
  const storage = options.storage ?? defaultStorage;

  return async ({ projectId, workspaceDir }) => {
    const rows = await snapshots.list(projectId);
    const latest = rows[0];

    if (!latest) return false;

    const manifest = await storage.readManifest(projectId, latest.id);

    for (const file of manifest.files) {
      if (file.path.split("/").some(isIgnoredWorkspaceEntry)) {
        throw new SnapshotError(`snapshot path "${file.path}" is ignored`);
      }
    }

    const files = await storage.readFiles(projectId, latest.id, manifest);
    const root = path.resolve(workspaceDir);

    for (const file of files) {
      const target = path.resolve(root, ...file.path.split("/"));

      if (!target.startsWith(root + path.sep)) {
        throw new SnapshotError(`snapshot path "${file.path}" is unsafe`);
      }

      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, file.contents);
    }

    return true;
  };
}
