import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { WorkspaceManager } from "../agent/workspace";
import {
  SnapshotManager,
  type SnapshotRecord,
  type SnapshotStore
} from "./manager";
import { SnapshotNotFoundError, SnapshotRestoreService } from "./restore";
import { LocalSnapshotStorage, SnapshotError } from "./storage";

const roots: string[] = [];

function createStore() {
  const rows: SnapshotRecord[] = [];
  const store: SnapshotStore & { rows: SnapshotRecord[] } = {
    rows,

    async insert(input) {
      const row: SnapshotRecord = { ...input, restoredAt: null };
      rows.push(row);
      return row;
    },

    async list(projectId) {
      return rows
        .filter((row) => row.projectId === projectId)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    },

    async find(projectId, snapshotId) {
      return (
        rows.find(
          (row) => row.projectId === projectId && row.id === snapshotId
        ) ?? null
      );
    },

    async remove(projectId, snapshotId) {
      const index = rows.findIndex(
        (row) => row.projectId === projectId && row.id === snapshotId
      );
      if (index === -1) return false;

      rows.splice(index, 1);
      return true;
    },

    async markRestored(projectId, snapshotId, restoredAt) {
      const row = rows.find(
        (item) => item.projectId === projectId && item.id === snapshotId
      );
      if (!row) throw new Error("missing snapshot");

      row.restoredAt = restoredAt;
      return row;
    }
  };

  return store;
}

async function setup(options: { retentionLimit?: number } = {}) {
  const base = await mkdtemp(path.join(tmpdir(), "proclus-snapshot-restore-"));
  roots.push(base);

  const template = path.join(base, "template");
  await mkdir(path.join(template, "src"), { recursive: true });
  await writeFile(path.join(template, "package.json"), '{"name":"demo"}\n');
  await writeFile(path.join(template, "src", "App.tsx"), "export default 1;\n");

  const workspaces = new WorkspaceManager({
    rootDir: path.join(base, "workspaces"),
    templateDir: template
  });
  const storage = new LocalSnapshotStorage({
    rootDir: path.join(base, "snapshots")
  });
  const store = createStore();
  let sequence = 0;
  let tick = 0;

  const manager = new SnapshotManager({
    store,
    storage,
    workspaces,
    retentionLimit: options.retentionLimit,
    now: () => new Date(Date.parse("2026-01-01T00:00:00.000Z") + tick++ * 1000),
    newId: () => `snapshot-${++sequence}`
  });

  const stops: Array<{ projectId: string; labels: string[] }> = [];
  const stoppedFiles: Array<string | null> = [];
  const previews = {
    async stop(projectId: string) {
      stops.push({ projectId, labels: store.rows.map((row) => row.label) });
      stoppedFiles.push(
        await readFile(
          workspaces.resolve(projectId, "src/App.tsx"),
          "utf8"
        ).catch(() => null)
      );
      return true;
    }
  };

  const restoredAt = new Date("2026-03-01T00:00:00.000Z");
  const service = new SnapshotRestoreService({
    snapshots: manager,
    storage,
    workspaces,
    previews,
    now: () => restoredAt
  });

  return {
    base,
    workspaces,
    storage,
    store,
    manager,
    previews,
    stops,
    stoppedFiles,
    service,
    restoredAt
  };
}

async function writeWorkspace(
  workspaces: WorkspaceManager,
  projectId: string,
  relative: string,
  contents: string
): Promise<void> {
  const target = workspaces.resolve(projectId, relative);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, contents);
}

async function readWorkspace(
  workspaces: WorkspaceManager,
  projectId: string,
  relative: string
): Promise<string> {
  return readFile(workspaces.resolve(projectId, relative), "utf8");
}

afterAll(async () => {
  await Promise.all(
    roots.map((root) => rm(root, { recursive: true, force: true }))
  );
});

describe("SnapshotRestoreService", () => {
  test("restores snapshot files and marks the target restored", async () => {
    const { service, manager, workspaces, store, restoredAt } = await setup();
    const projectId = "project-1";
    await workspaces.ensure(projectId);
    await writeWorkspace(
      workspaces,
      projectId,
      "src/App.tsx",
      "snapshot version\n"
    );
    await writeWorkspace(workspaces, projectId, "src/Old.tsx", "old\n");
    const target = await manager.create(projectId, { label: "first" });

    await writeWorkspace(
      workspaces,
      projectId,
      "src/App.tsx",
      "current version\n"
    );
    await writeWorkspace(workspaces, projectId, "src/New.tsx", "new\n");

    const result = await service.restore(projectId, target.id);

    expect(
      await readWorkspace(workspaces, projectId, "src/App.tsx")
    ).toBe("snapshot version\n");
    expect(
      await readWorkspace(workspaces, projectId, "src/Old.tsx")
    ).toBe("old\n");
    expect(
      await stat(workspaces.resolve(projectId, "src/New.tsx")).catch(
        () => null
      )
    ).toBeNull();
    expect(result.snapshot.id).toBe(target.id);
    expect(result.snapshot.restoredAt).toEqual(restoredAt);
    expect(result.safetySnapshot.label).toBe("Before restore: first");
    expect(store.rows).toHaveLength(2);
  });

  test("keeps the restore target when retention runs", async () => {
    const { service, manager, workspaces, storage, store, restoredAt } =
      await setup({ retentionLimit: 2 });
    const projectId = "project-1";
    await workspaces.ensure(projectId);

    await writeWorkspace(
      workspaces,
      projectId,
      "src/App.tsx",
      "target version\n"
    );
    const target = await manager.create(projectId, { label: "first" });
    await writeWorkspace(
      workspaces,
      projectId,
      "src/App.tsx",
      "second version\n"
    );
    const second = await manager.create(projectId, { label: "second" });
    await writeWorkspace(
      workspaces,
      projectId,
      "src/App.tsx",
      "current version\n"
    );

    const result = await service.restore(projectId, target.id);

    expect(
      await readWorkspace(workspaces, projectId, "src/App.tsx")
    ).toBe("target version\n");
    expect(store.rows.map((row) => row.id)).toEqual([
      target.id,
      second.id,
      result.safetySnapshot.id
    ]);
    expect(await manager.get(projectId, target.id)).toMatchObject({
      restoredAt
    });
    expect(
      await stat(storage.dirFor(projectId, target.id)).catch(() => null)
    ).not.toBeNull();
  });

  test("keeps ignored entries when clearing the workspace", async () => {
    const { service, manager, workspaces } = await setup();
    const projectId = "project-1";
    await workspaces.ensure(projectId);
    await writeWorkspace(
      workspaces,
      projectId,
      "src/App.tsx",
      "snapshot version\n"
    );
    const target = await manager.create(projectId, { label: "first" });

    await writeWorkspace(
      workspaces,
      projectId,
      "src/App.tsx",
      "current version\n"
    );
    await writeWorkspace(workspaces, projectId, "src/Extra.tsx", "extra\n");
    await writeWorkspace(workspaces, projectId, ".env", "SECRET=current\n");
    await writeWorkspace(
      workspaces,
      projectId,
      "node_modules/pkg/index.js",
      "module\n"
    );
    await writeWorkspace(workspaces, projectId, "dist/bundle.js", "bundle\n");
    await writeWorkspace(
      workspaces,
      projectId,
      ".vite-preview/cache.txt",
      "cache\n"
    );
    await writeWorkspace(workspaces, projectId, "bun.lock", "lock\n");

    await service.restore(projectId, target.id);

    expect(
      await readWorkspace(workspaces, projectId, "src/App.tsx")
    ).toBe("snapshot version\n");
    expect(
      await stat(workspaces.resolve(projectId, "src/Extra.tsx")).catch(
        () => null
      )
    ).toBeNull();
    expect(await readWorkspace(workspaces, projectId, ".env")).toBe(
      "SECRET=current\n"
    );
    expect(
      await readWorkspace(workspaces, projectId, "node_modules/pkg/index.js")
    ).toBe("module\n");
    expect(
      await readWorkspace(workspaces, projectId, "dist/bundle.js")
    ).toBe("bundle\n");
    expect(
      await readWorkspace(workspaces, projectId, ".vite-preview/cache.txt")
    ).toBe("cache\n");
    expect(await readWorkspace(workspaces, projectId, "bun.lock")).toBe(
      "lock\n"
    );
  });

  test("captures the safety snapshot and stops the preview before changes", async () => {
    const { service, manager, workspaces, storage, stops, stoppedFiles } =
      await setup();
    const projectId = "project-1";
    await workspaces.ensure(projectId);
    await writeWorkspace(
      workspaces,
      projectId,
      "src/App.tsx",
      "snapshot version\n"
    );
    const target = await manager.create(projectId, { label: "first" });
    await writeWorkspace(
      workspaces,
      projectId,
      "src/App.tsx",
      "current version\n"
    );

    const result = await service.restore(projectId, target.id);

    expect(stops).toEqual([
      { projectId, labels: ["first", "Before restore: first"] }
    ]);
    expect(stoppedFiles).toEqual(["current version\n"]);
    expect(
      await readFile(
        path.join(
          storage.filesDirFor(projectId, result.safetySnapshot.id),
          "src",
          "App.tsx"
        ),
        "utf8"
      )
    ).toBe("current version\n");
    expect(
      await readWorkspace(workspaces, projectId, "src/App.tsx")
    ).toBe("snapshot version\n");
  });

  test("rejects a missing snapshot without changing files", async () => {
    const { service, workspaces, store, stops } = await setup();
    const projectId = "project-1";
    await workspaces.ensure(projectId);
    await writeWorkspace(
      workspaces,
      projectId,
      "src/App.tsx",
      "current version\n"
    );

    await expect(
      service.restore(projectId, "snapshot-404")
    ).rejects.toBeInstanceOf(SnapshotNotFoundError);

    expect(
      await readWorkspace(workspaces, projectId, "src/App.tsx")
    ).toBe("current version\n");
    expect(stops).toHaveLength(0);
    expect(store.rows).toEqual([]);
  });

  test("rejects a corrupted snapshot file before changing files", async () => {
    const { service, manager, workspaces, storage, store, stops } =
      await setup();
    const projectId = "project-1";
    await workspaces.ensure(projectId);
    await writeWorkspace(
      workspaces,
      projectId,
      "src/App.tsx",
      "snapshot version\n"
    );
    const target = await manager.create(projectId, { label: "first" });
    await writeWorkspace(
      workspaces,
      projectId,
      "src/App.tsx",
      "current version\n"
    );
    await writeFile(
      path.join(storage.filesDirFor(projectId, target.id), "src", "App.tsx"),
      "snapshot versioN\n"
    );

    await expect(service.restore(projectId, target.id)).rejects.toThrow(
      "wrong hash"
    );

    expect(
      await readWorkspace(workspaces, projectId, "src/App.tsx")
    ).toBe("current version\n");
    expect(stops).toHaveLength(0);
    expect(store.rows).toHaveLength(1);
  });

  test("rejects a manifest path inside an ignored entry", async () => {
    const { service, manager, workspaces, storage, store, stops } =
      await setup();
    const projectId = "project-1";
    await workspaces.ensure(projectId);
    const target = await manager.create(projectId, { label: "first" });
    const manifestPath = path.join(
      storage.dirFor(projectId, target.id),
      "manifest.json"
    );
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
      files: Array<{ path: string; size: number; sha256: string }>;
    };
    manifest.files.push({
      path: "node_modules/pkg/index.js",
      size: 0,
      sha256: "a".repeat(64)
    });
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const error = await service
      .restore(projectId, target.id)
      .catch((value: unknown) => value);

    expect(error).toBeInstanceOf(SnapshotError);
    expect((error as Error).message).toContain("is ignored");
    expect(stops).toHaveLength(0);
    expect(store.rows).toHaveLength(1);
  });

  test("caps the safety snapshot label", async () => {
    const { service, manager, workspaces } = await setup();
    const projectId = "project-1";
    await workspaces.ensure(projectId);
    const target = await manager.create(projectId, {
      label: "x".repeat(120)
    });

    const result = await service.restore(projectId, target.id);

    expect(result.safetySnapshot.label.length).toBe(120);
    expect(result.safetySnapshot.label.startsWith("Before restore: ")).toBe(
      true
    );
    expect(result.safetySnapshot.label.endsWith("...")).toBe(true);
  });
});
