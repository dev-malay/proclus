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
import { WorkspaceError, WorkspaceManager } from "../agent/workspace";
import { createWorkspaceHydrator } from "./hydrate";
import { LocalSnapshotStorage, SnapshotError } from "./storage";

const roots: string[] = [];

async function setup() {
  const base = await mkdtemp(path.join(tmpdir(), "proclus-hydrate-"));
  roots.push(base);

  const template = path.join(base, "template");
  await mkdir(path.join(template, "src"), { recursive: true });
  await writeFile(path.join(template, "package.json"), '{"name":"demo"}\n');
  await writeFile(path.join(template, "src", "App.tsx"), "template app\n");
  await writeFile(path.join(template, "template-only.txt"), "template\n");

  const storage = new LocalSnapshotStorage({
    rootDir: path.join(base, "snapshots")
  });

  return { base, template, storage };
}

async function captureSnapshot(
  base: string,
  storage: LocalSnapshotStorage,
  projectId: string,
  snapshotId: string,
  app: string
) {
  const source = path.join(base, `source-${snapshotId}`);
  await mkdir(path.join(source, "src"), { recursive: true });
  await writeFile(path.join(source, "package.json"), '{"name":"demo"}\n');
  await writeFile(path.join(source, "src", "App.tsx"), app);
  await storage.capture({ projectId, snapshotId, sourceDir: source });
}

afterAll(async () => {
  await Promise.all(
    roots.map((root) => rm(root, { recursive: true, force: true }))
  );
});

describe("workspace hydration", () => {
  test("restores the latest snapshot instead of the template", async () => {
    const { base, template, storage } = await setup();
    const projectId = "project-1";
    await captureSnapshot(base, storage, projectId, "snapshot-1", "first\n");
    await captureSnapshot(base, storage, projectId, "snapshot-2", "second\n");

    const workspaces = new WorkspaceManager({
      rootDir: path.join(base, "workspaces"),
      templateDir: template,
      hydrator: createWorkspaceHydrator({
        storage,
        snapshots: {
          async list(projectId) {
            if (projectId !== "project-1") return [];
            return [{ id: "snapshot-2" }, { id: "snapshot-1" }];
          }
        }
      })
    });

    const dir = await workspaces.ensure(projectId);

    expect(await readFile(path.join(dir, "src", "App.tsx"), "utf8")).toBe(
      "second\n"
    );
    expect(
      await stat(path.join(dir, "template-only.txt")).catch(() => null)
    ).toBeNull();
  });

  test("falls back to the template when no snapshot exists", async () => {
    const { base, template, storage } = await setup();
    const workspaces = new WorkspaceManager({
      rootDir: path.join(base, "workspaces"),
      templateDir: template,
      hydrator: createWorkspaceHydrator({
        storage,
        snapshots: {
          async list() {
            return [];
          }
        }
      })
    });

    const dir = await workspaces.ensure("project-1");

    expect(await readFile(path.join(dir, "src", "App.tsx"), "utf8")).toBe(
      "template app\n"
    );
  });

  test("keeps an existing workspace without reading snapshots", async () => {
    const { base, template, storage } = await setup();
    const rootDir = path.join(base, "workspaces");
    const existing = path.join(rootDir, "project-1");
    await mkdir(path.join(existing, "src"), { recursive: true });
    await writeFile(path.join(existing, "src", "App.tsx"), "existing\n");
    let calls = 0;
    const workspaces = new WorkspaceManager({
      rootDir,
      templateDir: template,
      hydrator: createWorkspaceHydrator({
        storage,
        snapshots: {
          async list() {
            calls += 1;
            return [];
          }
        }
      })
    });

    const dir = await workspaces.ensure("project-1");

    expect(dir).toBe(existing);
    expect(calls).toBe(0);
    expect(await readFile(path.join(dir, "src", "App.tsx"), "utf8")).toBe(
      "existing\n"
    );
  });

  test("rejects a snapshot that names an ignored path", async () => {
    const { base, template, storage } = await setup();
    const projectId = "project-1";
    const snapshotId = "snapshot-1";
    const source = path.join(base, "source-manual");
    await mkdir(path.join(source, "src"), { recursive: true });
    await writeFile(path.join(source, "src", "App.tsx"), "snapshot\n");
    await storage.capture({ projectId, snapshotId, sourceDir: source });

    const manifestPath = path.join(
      storage.dirFor(projectId, snapshotId),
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

    const workspaces = new WorkspaceManager({
      rootDir: path.join(base, "workspaces"),
      templateDir: template,
      hydrator: createWorkspaceHydrator({
        storage,
        snapshots: {
          async list() {
            return [{ id: snapshotId }];
          }
        }
      })
    });

    const error = await workspaces.ensure(projectId).catch(
      (value: unknown) => value
    );

    expect(error).toBeInstanceOf(WorkspaceError);
    expect((error as Error).cause).toBeInstanceOf(SnapshotError);
    expect(((error as Error).cause as Error).message).toContain("ignored");
  });
});
