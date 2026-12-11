import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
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
import { LocalSnapshotStorage, SnapshotError } from "./storage";

const roots: string[] = [];

async function setup() {
  const base = await mkdtemp(path.join(tmpdir(), "proclus-snapshots-"));
  roots.push(base);

  const source = path.join(base, "workspace");
  await mkdir(path.join(source, "src"), { recursive: true });
  await writeFile(
    path.join(source, "package.json"),
    '{"name":"demo","private":true}\n'
  );
  await writeFile(
    path.join(source, "src", "App.tsx"),
    "export default 1;\n"
  );

  // skip generated and secret files like a workspace scaffold
  await mkdir(path.join(source, "node_modules", "left-pad"), {
    recursive: true
  });
  await writeFile(
    path.join(source, "node_modules", "left-pad", "index.js"),
    "module.exports = 1;\n"
  );
  await mkdir(path.join(source, "dist"), { recursive: true });
  await writeFile(path.join(source, "dist", "app.js"), "built\n");
  await mkdir(path.join(source, ".turbo"), { recursive: true });
  await writeFile(path.join(source, ".turbo", "cache"), "cache\n");
  await writeFile(path.join(source, "bun.lock"), "lock\n");
  await writeFile(path.join(source, "tsconfig.tsbuildinfo"), "build info\n");
  await writeFile(path.join(source, ".env"), "SECRET=1\n");
  await writeFile(path.join(source, ".env.local"), "SECRET=2\n");

  const store = new LocalSnapshotStorage({
    rootDir: path.join(base, "snapshots")
  });

  return { base, source, store };
}

afterAll(async () => {
  await Promise.all(
    roots.map((root) => rm(root, { recursive: true, force: true }))
  );
});

describe("LocalSnapshotStorage", () => {
  test("copies files and skips ignored entries", async () => {
    const { store, source } = await setup();

    const result = await store.capture({
      projectId: "project-1",
      snapshotId: "snapshot-1",
      sourceDir: source,
      createdAt: new Date("2026-01-01T00:00:00.000Z")
    });

    expect(result.manifest.files.map((file) => file.path)).toEqual([
      "package.json",
      "src/App.tsx"
    ]);
    expect(result.fileCount).toBe(2);
    expect(result.sizeBytes).toBe(
      Buffer.byteLength('{"name":"demo","private":true}\n') +
        Buffer.byteLength("export default 1;\n")
    );
    expect(result.manifestHash).toMatch(/^[a-f0-9]{64}$/);
    expect(result.manifest.createdAt).toBe("2026-01-01T00:00:00.000Z");

    const dir = store.dirFor("project-1", "snapshot-1");
    expect(
      await readFile(path.join(dir, "files", "src", "App.tsx"), "utf8")
    ).toBe("export default 1;\n");
    expect(
      await readFile(path.join(dir, "files", "package.json"), "utf8")
    ).toContain('"demo"');

    for (const ignored of [
      "node_modules",
      "dist",
      ".turbo",
      "bun.lock",
      "tsconfig.tsbuildinfo",
      ".env",
      ".env.local"
    ]) {
      expect(
        await stat(path.join(dir, "files", ignored)).catch(() => null)
      ).toBeNull();
    }
  });

  test("round trips the manifest and hashes the stored bytes", async () => {
    const { store, source } = await setup();

    const result = await store.capture({
      projectId: "project-1",
      snapshotId: "snapshot-1",
      sourceDir: source
    });
    const manifest = await store.readManifest("project-1", "snapshot-1");
    const bytes = await readFile(
      path.join(store.dirFor("project-1", "snapshot-1"), "manifest.json")
    );

    expect(manifest).toEqual(result.manifest);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(
      result.manifestHash
    );
  });

  test("rejects duplicate paths in a manifest", async () => {
    const { store } = await setup();
    const snapshotId = "duplicate-1";
    const dir = store.dirFor("project-1", snapshotId);
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "manifest.json"),
      JSON.stringify({
        version: 1,
        projectId: "project-1",
        snapshotId,
        createdAt: new Date().toISOString(),
        files: [
          { path: "src/App.tsx", size: 1, sha256: "0".repeat(64) },
          { path: "src/App.tsx", size: 1, sha256: "0".repeat(64) }
        ]
      })
    );

    await expect(
      store.readManifest("project-1", snapshotId)
    ).rejects.toBeInstanceOf(SnapshotError);
  });

  test("rejects unsafe manifest paths", async () => {
    const { store } = await setup();
    const unsafe = [
      "../secret",
      "a/../../secret",
      "/etc/passwd",
      "C:/Windows/win.ini",
      "src\\App.tsx",
      "src//App.tsx",
      "src/./App.tsx",
      "src/\0bad"
    ];

    for (const [index, filePath] of unsafe.entries()) {
      const snapshotId = `unsafe-${index}`;
      const dir = store.dirFor("project-1", snapshotId);
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, "manifest.json"),
        JSON.stringify({
          version: 1,
          projectId: "project-1",
          snapshotId,
          createdAt: new Date().toISOString(),
          files: [{ path: filePath, size: 1, sha256: "0".repeat(64) }]
        })
      );

      await expect(
        store.readManifest("project-1", snapshotId)
      ).rejects.toBeInstanceOf(SnapshotError);
    }
  });

  test("refuses ids that are not safe path segments", async () => {
    const { store } = await setup();
    const unsafe = ["", ".", "..", "../x", "a/b", "a\\b", ".hidden"];

    for (const value of unsafe) {
      expect(() => store.dirFor(value, "snapshot-1")).toThrow(SnapshotError);
      expect(() => store.dirFor("project-1", value)).toThrow(SnapshotError);
    }
  });

  test("removes a snapshot and reports a second removal", async () => {
    const { store, source } = await setup();
    await store.capture({
      projectId: "project-1",
      snapshotId: "snapshot-1",
      sourceDir: source
    });

    expect(await store.remove("project-1", "snapshot-1")).toBe(true);
    expect(await store.remove("project-1", "snapshot-1")).toBe(false);
    expect(
      await stat(store.dirFor("project-1", "snapshot-1")).catch(() => null)
    ).toBeNull();
  });

  test("refuses to overwrite an existing snapshot", async () => {
    const { store, source } = await setup();
    const input = {
      projectId: "project-1",
      snapshotId: "snapshot-1",
      sourceDir: source
    };

    await store.capture(input);
    await expect(store.capture(input)).rejects.toBeInstanceOf(SnapshotError);
  });

  test("does not leave a folder behind when the source is missing", async () => {
    const { base, store } = await setup();

    await expect(
      store.capture({
        projectId: "project-1",
        snapshotId: "snapshot-1",
        sourceDir: path.join(base, "missing")
      })
    ).rejects.toBeInstanceOf(SnapshotError);

    expect(
      await stat(store.dirFor("project-1", "snapshot-1")).catch(() => null)
    ).toBeNull();
  });
});
