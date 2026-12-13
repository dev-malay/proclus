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
import { LocalSnapshotStorage, SnapshotError } from "./storage";

const roots: string[] = [];

function createStore() {
  const rows: SnapshotRecord[] = [];
  const store: SnapshotStore & {
    rows: SnapshotRecord[];
    failInsert: boolean;
    failRemove: boolean;
  } = {
    rows,
    failInsert: false,
    failRemove: false,

    async insert(input) {
      if (store.failInsert) throw new Error("insert failed");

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
      if (store.failRemove) throw new Error("remove failed");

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
  const base = await mkdtemp(path.join(tmpdir(), "proclus-snapshot-manager-"));
  roots.push(base);

  const template = path.join(base, "template");
  await mkdir(path.join(template, "src"), { recursive: true });
  await writeFile(path.join(template, "package.json"), '{"name":"demo"}\n');
  await writeFile(path.join(template, "src", "App.tsx"), "export default 1;\n");

  // generated folders must stay out of snapshots
  await mkdir(path.join(template, "node_modules", "react"), {
    recursive: true
  });
  await writeFile(
    path.join(template, "node_modules", "react", "package.json"),
    '{"name":"react"}\n'
  );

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

  return { base, workspaces, storage, store, manager };
}

afterAll(async () => {
  await Promise.all(
    roots.map((root) => rm(root, { recursive: true, force: true }))
  );
});

describe("SnapshotManager", () => {
  test("creates a snapshot and stores its metadata", async () => {
    const { manager, workspaces, storage, store } = await setup();
    const projectId = "project-1";
    await workspaces.ensure(projectId);
    await writeFile(
      path.join(workspaces.dirFor(projectId), "src", "App.tsx"),
      "export default 2;\n"
    );

    const row = await manager.create(projectId, {
      label: "  First build  ",
      buildId: "build-1"
    });

    expect(row).toMatchObject({
      id: "snapshot-1",
      projectId,
      buildId: "build-1",
      label: "First build",
      fileCount: 2,
      restoredAt: null
    });
    expect(row.sizeBytes).toBeGreaterThan(0);
    expect(row.manifestHash).toMatch(/^[a-f0-9]{64}$/);
    expect(store.rows).toEqual([row]);

    const manifest = await storage.readManifest(projectId, row.id);
    expect(manifest.createdAt).toBe(row.createdAt.toISOString());
    expect(manifest.files.map((file) => file.path)).toEqual([
      "package.json",
      "src/App.tsx"
    ]);
    expect(
      await readFile(
        path.join(storage.filesDirFor(projectId, row.id), "src", "App.tsx"),
        "utf8"
      )
    ).toBe("export default 2;\n");
    expect(
      await stat(
        path.join(storage.filesDirFor(projectId, row.id), "node_modules")
      ).catch(() => null)
    ).toBeNull();
  });

  test("lists newest snapshots first and finds one by project", async () => {
    const { manager, workspaces } = await setup();
    const projectId = "project-1";
    await workspaces.ensure(projectId);

    const first = await manager.create(projectId, { label: "first" });
    const second = await manager.create(projectId, { label: "second" });

    expect(first.buildId).toBeNull();
    expect((await manager.list(projectId)).map((row) => row.id)).toEqual([
      second.id,
      first.id
    ]);
    expect(await manager.list("other")).toEqual([]);
    expect(await manager.get(projectId, first.id)).toEqual(first);
    expect(await manager.get("other", first.id)).toBeNull();
  });

  test("rejects a missing workspace before creating a folder", async () => {
    const { manager, storage, store } = await setup();

    await expect(
      manager.create("missing", { label: "first" })
    ).rejects.toBeInstanceOf(SnapshotError);

    expect(store.rows).toEqual([]);
    expect(
      await stat(storage.dirFor("missing", "snapshot-1")).catch(() => null)
    ).toBeNull();
  });

  test("rejects a blank label", async () => {
    const { manager, workspaces, storage, store } = await setup();
    const projectId = "project-1";
    await workspaces.ensure(projectId);

    await expect(
      manager.create(projectId, { label: "   " })
    ).rejects.toBeInstanceOf(SnapshotError);

    expect(store.rows).toEqual([]);
    expect(
      await stat(storage.dirFor(projectId, "snapshot-1")).catch(() => null)
    ).toBeNull();
  });

  test("removes the captured folder when the row fails", async () => {
    const { manager, workspaces, storage, store } = await setup();
    const projectId = "project-1";
    await workspaces.ensure(projectId);
    store.failInsert = true;

    await expect(
      manager.create(projectId, { label: "first" })
    ).rejects.toThrow("insert failed");

    expect(store.rows).toEqual([]);
    expect(
      await stat(storage.dirFor(projectId, "snapshot-1")).catch(() => null)
    ).toBeNull();
  });

  test("keeps only the newest snapshots", async () => {
    const { manager, workspaces, storage, store } = await setup({
      retentionLimit: 2
    });
    const projectId = "project-1";
    await workspaces.ensure(projectId);

    const first = await manager.create(projectId, { label: "first" });
    const second = await manager.create(projectId, { label: "second" });
    const third = await manager.create(projectId, { label: "third" });

    expect(store.rows.map((row) => row.id)).toEqual([second.id, third.id]);
    expect((await manager.list(projectId)).map((row) => row.id)).toEqual([
      third.id,
      second.id
    ]);
    expect(await manager.get(projectId, first.id)).toBeNull();
    expect(
      await stat(storage.dirFor(projectId, first.id)).catch(() => null)
    ).toBeNull();
    expect(
      await stat(storage.dirFor(projectId, second.id)).catch(() => null)
    ).not.toBeNull();
    expect(
      await stat(storage.dirFor(projectId, third.id)).catch(() => null)
    ).not.toBeNull();
  });

  test("keeps the new snapshot when retention cleanup fails", async () => {
    const { manager, workspaces, store } = await setup({ retentionLimit: 1 });
    const projectId = "project-1";
    await workspaces.ensure(projectId);
    await manager.create(projectId, { label: "first" });
    store.failRemove = true;
    const original = console.error;
    let errors = 0;
    console.error = () => {
      errors += 1;
    };

    try {
      const second = await manager.create(projectId, { label: "second" });

      expect(second.label).toBe("second");
    } finally {
      console.error = original;
    }

    expect(errors).toBe(1);
    expect(store.rows).toHaveLength(2);
  });

  test("marks a snapshot restored", async () => {
    const { manager, workspaces } = await setup();
    const projectId = "project-1";
    await workspaces.ensure(projectId);
    const row = await manager.create(projectId, { label: "first" });
    const at = new Date("2026-02-01T00:00:00.000Z");

    const restored = await manager.markRestored(projectId, row.id, at);

    expect(restored.restoredAt).toEqual(at);
    expect(await manager.get(projectId, row.id)).toEqual(restored);
  });
});
