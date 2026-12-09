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
import { WorkspaceError, WorkspaceManager } from "./workspace";

const roots: string[] = [];

async function setup() {
  const base = await mkdtemp(path.join(tmpdir(), "proclus-workspace-"));
  roots.push(base);

  const template = path.join(base, "template");
  await mkdir(path.join(template, "src"), { recursive: true });
  await writeFile(
    path.join(template, "package.json"),
    '{"name":"demo","private":true}\n'
  );
  await writeFile(path.join(template, "src", "App.tsx"), "export default 1;\n");

  // Generated folders and lockfiles must never enter a workspace.
  await mkdir(path.join(template, "node_modules", "left-pad"), {
    recursive: true
  });
  await writeFile(
    path.join(template, "node_modules", "left-pad", "index.js"),
    "module.exports = 1;\n"
  );
  await mkdir(path.join(template, ".turbo"), { recursive: true });
  await writeFile(path.join(template, ".turbo", "cache"), "cache\n");
  await writeFile(path.join(template, "tsconfig.tsbuildinfo"), "build info\n");
  await writeFile(path.join(template, "bun.lock"), "lock\n");

  const manager = new WorkspaceManager({
    rootDir: path.join(base, "workspaces"),
    templateDir: template
  });

  return { base, template, manager };
}

afterAll(async () => {
  await Promise.all(
    roots.map((root) => rm(root, { recursive: true, force: true }))
  );
});

describe("WorkspaceManager", () => {
  test("scaffolds a project and skips generated files", async () => {
    const { manager } = await setup();

    const dir = await manager.ensure("project-1");

    expect(dir).toBe(manager.dirFor("project-1"));
    expect(await readFile(path.join(dir, "package.json"), "utf8")).toContain(
      '"demo"'
    );
    expect(await readFile(path.join(dir, "src", "App.tsx"), "utf8")).toBe(
      "export default 1;\n"
    );

    expect(
      await stat(path.join(dir, "node_modules")).catch(() => null)
    ).toBeNull();
    expect(await stat(path.join(dir, ".turbo")).catch(() => null)).toBeNull();
    expect(
      await stat(path.join(dir, "tsconfig.tsbuildinfo")).catch(() => null)
    ).toBeNull();
    expect(await stat(path.join(dir, "bun.lock")).catch(() => null)).toBeNull();
  });

  test("keeps generated edits when the workspace already exists", async () => {
    const { manager } = await setup();
    const dir = await manager.ensure("project-1");

    await writeFile(path.join(dir, "src", "App.tsx"), "export default 2;\n");

    expect(await manager.ensure("project-1")).toBe(dir);
    expect(await readFile(path.join(dir, "src", "App.tsx"), "utf8")).toBe(
      "export default 2;\n"
    );
  });

  test("shares one scaffold between concurrent calls", async () => {
    const { manager } = await setup();

    const [first, second] = await Promise.all([
      manager.ensure("project-1"),
      manager.ensure("project-1")
    ]);

    expect(first).toBe(second);
    expect(await manager.exists("project-1")).toBe(true);
  });

  test("resolves nested and empty project-relative paths", async () => {
    const { manager } = await setup();
    const dir = manager.dirFor("project-1");

    expect(manager.resolve("project-1", "src/App.tsx")).toBe(
      path.join(dir, "src", "App.tsx")
    );
    expect(manager.resolve("project-1", "src\\App.tsx")).toBe(
      path.join(dir, "src", "App.tsx")
    );
    expect(manager.resolve("project-1", "")).toBe(dir);
  });

  test("refuses absolute paths and parent traversal", async () => {
    const { manager } = await setup();
    const unsafe = [
      "../secret",
      "src/../../secret",
      "src\\..\\..\\secret",
      "/etc/passwd",
      "C:\\Windows\\win.ini",
      "\\\\server\\share\\file",
      "src/C:secret",
      "src/\0bad"
    ];

    for (const value of unsafe) {
      expect(() => manager.resolve("project-1", value)).toThrow(WorkspaceError);
    }
  });

  test("refuses project ids that are not safe path segments", async () => {
    const { manager } = await setup();
    const unsafe = ["", ".", "..", "../x", "a/b", "a\\b", ".hidden"];

    for (const value of unsafe) {
      expect(() => manager.dirFor(value)).toThrow(WorkspaceError);
    }

    expect(() => manager.dirFor("0f6c9f7a-8a1f-4f0e-9e4f-2a6f0d2a1b3c")).not.toThrow();
  });

  test("removes a workspace and reports a second removal", async () => {
    const { manager } = await setup();
    await manager.ensure("project-1");

    expect(await manager.remove("project-1")).toBe(true);
    expect(await manager.exists("project-1")).toBe(false);
    expect(await manager.remove("project-1")).toBe(false);
  });

  test("reports a missing template without leaving a partial workspace", async () => {
    const { base } = await setup();
    const manager = new WorkspaceManager({
      rootDir: path.join(base, "workspaces"),
      templateDir: path.join(base, "missing-template")
    });

    await expect(manager.ensure("project-1")).rejects.toBeInstanceOf(
      WorkspaceError
    );
    expect(await manager.exists("project-1")).toBe(false);
  });
});
