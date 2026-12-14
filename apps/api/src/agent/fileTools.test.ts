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
import { executeFileTools, FILE_TOOLS } from "./fileTools";
import type { ToolCall } from "./types";
import { WorkspaceManager } from "./workspace";

const roots: string[] = [];

async function setup() {
  const base = await mkdtemp(path.join(tmpdir(), "proclus-file-tools-"));
  roots.push(base);

  const template = path.join(base, "template");
  await mkdir(path.join(template, "src"), { recursive: true });
  await writeFile(path.join(template, "package.json"), '{"name":"demo"}\n');
  await writeFile(
    path.join(template, "src", "App.tsx"),
    "export default function App() { return null }\n"
  );

  const manager = new WorkspaceManager({
    rootDir: path.join(base, "workspaces"),
    templateDir: template
  });
  const projectId = "project-1";
  const dir = await manager.ensure(projectId);

  return { manager, projectId, dir };
}

function call(
  name: string,
  args: Record<string, unknown>,
  id = "call_1"
): ToolCall {
  return { id, name, arguments: args };
}

function run(
  manager: WorkspaceManager,
  projectId: string,
  calls: ToolCall[]
) {
  return executeFileTools(calls, { projectId, manager });
}

afterAll(async () => {
  await Promise.all(
    roots.map((root) => rm(root, { recursive: true, force: true }))
  );
});

describe("file tool definitions", () => {
  test("defines the workspace file tools", () => {
    expect(FILE_TOOLS.map((tool) => tool.name)).toEqual([
      "list_files",
      "read_file",
      "write_file",
      "write_files",
      "edit_file",
      "edit_files",
      "delete_file"
    ]);

    for (const tool of FILE_TOOLS) {
      expect(tool.description.length).toBeGreaterThan(0);
      expect(tool.parameters.type).toBe("object");
      expect(tool.parameters.additionalProperties).toBe(false);
    }
  });
});

describe("list_files", () => {
  test("lists files and directories while hiding generated folders", async () => {
    const { manager, projectId, dir } = await setup();

    await mkdir(path.join(dir, "src", "components"), { recursive: true });
    await writeFile(
      path.join(dir, "src", "components", "Button.tsx"),
      "export const Button = 1;\n"
    );
    await writeFile(path.join(dir, "README.md"), "# demo\n");
    await writeFile(path.join(dir, ".env"), "SECRET=1\n");

    await mkdir(path.join(dir, "node_modules"), { recursive: true });
    await writeFile(path.join(dir, "node_modules", "skip.js"), "skip\n");
    await mkdir(path.join(dir, "dist"), { recursive: true });
    await writeFile(path.join(dir, "dist", "skip.js"), "skip\n");

    const [result] = await run(manager, projectId, [call("list_files", {})]);
    const content = result?.content ?? "";

    expect(result?.ok).toBe(true);
    expect(content).toContain("package.json");
    expect(content).toContain("src/");
    expect(content).toContain("src/App.tsx");
    expect(content).toContain("src/components/");
    expect(content).toContain("src/components/Button.tsx");
    expect(content).toContain("README.md");
    expect(content).not.toContain("node_modules");
    expect(content).not.toContain("dist/");
    expect(content).not.toContain(".env");
  });

  test("lists a subdirectory relative to itself", async () => {
    const { manager, projectId, dir } = await setup();
    await mkdir(path.join(dir, "src", "components"), { recursive: true });
    await writeFile(
      path.join(dir, "src", "components", "Button.tsx"),
      "export const Button = 1;\n"
    );

    const [result] = await run(manager, projectId, [
      call("list_files", { path: "src" })
    ]);
    const content = result?.content ?? "";

    expect(result?.ok).toBe(true);
    expect(content).toContain("App.tsx");
    expect(content).toContain("components/Button.tsx");
    expect(content).not.toContain("src/App.tsx");
  });

  test("caps the listing at 200 entries", async () => {
    const { manager, projectId, dir } = await setup()
    const many = path.join(dir, "many")
    await mkdir(many, { recursive: true })
    await Promise.all(
      Array.from({ length: 205 }, (_, index) =>
        writeFile(
          path.join(many, `file-${String(index).padStart(3, "0")}.txt`),
          "x"
        )
      )
    )

    const [result] = await run(manager, projectId, [
      call("list_files", { path: "many" })
    ])

    expect(result?.ok).toBe(true)
    expect(result?.content).toContain("truncated at 200 entries")
    expect(result?.content.split("\n")).toHaveLength(201)
  })

  test("reports a file path and a missing directory", async () => {
    const { manager, projectId } = await setup();

    const [file] = await run(manager, projectId, [
      call("list_files", { path: "package.json" })
    ]);
    expect(file?.ok).toBe(false);
    expect(file?.content).toContain("not a directory");

    const [missing] = await run(manager, projectId, [
      call("list_files", { path: "missing" })
    ]);
    expect(missing?.ok).toBe(false);
    expect(missing?.content).toContain("directory not found");
  });
});

describe("read_file", () => {
  test("reads text and pages through lines", async () => {
    const { manager, projectId, dir } = await setup();
    await writeFile(path.join(dir, "notes.txt"), "one\ntwo\nthree\n");

    const [all] = await run(manager, projectId, [
      call("read_file", { path: "notes.txt" })
    ]);
    expect(all?.ok).toBe(true);
    expect(all?.content).toBe("one\ntwo\nthree\n");

    const [page] = await run(manager, projectId, [
      call("read_file", { path: "notes.txt", offset: 2, limit: 1 })
    ]);
    expect(page?.ok).toBe(true);
    expect(page?.content).toContain("two");
    expect(page?.content).toContain("use offset 3");

    const [pastEnd] = await run(manager, projectId, [
      call("read_file", { path: "notes.txt", offset: 10 })
    ]);
    expect(pastEnd?.ok).toBe(false);
    expect(pastEnd?.content).toContain("past the end");
  });

  test("defaults to 300 lines per read", async () => {
    const { manager, projectId, dir } = await setup()
    const lines = Array.from(
      { length: 350 },
      (_, index) => `line ${index + 1}`
    )
    await writeFile(path.join(dir, "long.txt"), lines.join("\n"))

    const [result] = await run(manager, projectId, [
      call("read_file", { path: "long.txt" })
    ])

    expect(result?.ok).toBe(true)
    expect(result?.content).toContain("line 300")
    expect(result?.content).toContain("use offset 301")
  })

  test("caps a single tool result at 16,000 characters", async () => {
    const { manager, projectId, dir } = await setup()
    await writeFile(path.join(dir, "wide.txt"), "y".repeat(20_000))

    const [result] = await run(manager, projectId, [
      call("read_file", { path: "wide.txt" })
    ])

    expect(result?.ok).toBe(true)
    expect(result?.content.length).toBe(16_000)
    expect(result?.content).toContain("characters omitted")
  })

  test("rejects missing files, directories, and binary files", async () => {
    const { manager, projectId, dir } = await setup();
    await writeFile(path.join(dir, "image.bin"), Buffer.from([0x89, 0, 0x50]));

    const [missing] = await run(manager, projectId, [
      call("read_file", { path: "missing.txt" })
    ]);
    expect(missing?.ok).toBe(false);
    expect(missing?.content).toContain("file not found");

    const [directory] = await run(manager, projectId, [
      call("read_file", { path: "src" })
    ]);
    expect(directory?.ok).toBe(false);
    expect(directory?.content).toContain("is a directory");

    const [binary] = await run(manager, projectId, [
      call("read_file", { path: "image.bin" })
    ]);
    expect(binary?.ok).toBe(false);
    expect(binary?.content).toContain("appears to be binary");
  });

  test("rejects parent traversal", async () => {
    const { manager, projectId } = await setup();

    const [result] = await run(manager, projectId, [
      call("read_file", { path: "../secret.txt" })
    ]);
    expect(result?.ok).toBe(false);
    expect(result?.content).toContain("must stay inside the workspace");
  });
});

describe("write_file", () => {
  test("creates nested files and overwrites existing ones", async () => {
    const { manager, projectId, dir } = await setup();

    const [created] = await run(manager, projectId, [
      call("write_file", {
        path: "src/components/Card.tsx",
        content: "export const Card = 1;\n"
      })
    ]);
    expect(created?.ok).toBe(true);
    expect(created?.content).toContain("wrote");
    expect(
      await readFile(path.join(dir, "src", "components", "Card.tsx"), "utf8")
    ).toBe("export const Card = 1;\n");

    const [overwritten] = await run(manager, projectId, [
      call("write_file", { path: "src/App.tsx", content: "replaced\n" })
    ]);
    expect(overwritten?.ok).toBe(true);
    expect(await readFile(path.join(dir, "src", "App.tsx"), "utf8")).toBe(
      "replaced\n"
    );

    const [empty] = await run(manager, projectId, [
      call("write_file", { path: "empty.txt", content: "" })
    ]);
    expect(empty?.ok).toBe(true);
    expect(await readFile(path.join(dir, "empty.txt"), "utf8")).toBe("");
  });

  test("rejects directories, null bytes, and traversal", async () => {
    const { manager, projectId } = await setup();

    const [directory] = await run(manager, projectId, [
      call("write_file", { path: "src", content: "x" })
    ]);
    expect(directory?.ok).toBe(false);
    expect(directory?.content).toContain("is a directory");

    const [nullByte] = await run(manager, projectId, [
      call("write_file", { path: "bad.txt", content: "a\0b" })
    ]);
    expect(nullByte?.ok).toBe(false);
    expect(nullByte?.content).toContain("null bytes");

    const [traversal] = await run(manager, projectId, [
      call("write_file", { path: "../outside.txt", content: "x" })
    ]);
    expect(traversal?.ok).toBe(false);
    expect(traversal?.content).toContain("must stay inside the workspace");
  });
});

describe("write_files", () => {
  test("writes several files in one call", async () => {
    const { manager, projectId, dir } = await setup();

    const [result] = await run(manager, projectId, [
      call("write_files", {
        files: [
          {
            path: "src/App.tsx",
            content: "export default function App() { return <main /> }\n"
          },
          {
            path: "src/types.ts",
            content: "export type Task = { id: string };\n"
          },
          {
            path: "src/styles/theme.css",
            content: "main { display: grid; }\n"
          }
        ]
      })
    ]);

    expect(result?.ok).toBe(true);
    expect(result?.content).toContain("src/App.tsx");
    expect(result?.content).toContain("src/types.ts");
    expect(result?.content).toContain("src/styles/theme.css");
    expect(await readFile(path.join(dir, "src", "App.tsx"), "utf8")).toBe(
      "export default function App() { return <main /> }\n"
    );
    expect(await readFile(path.join(dir, "src", "types.ts"), "utf8")).toBe(
      "export type Task = { id: string };\n"
    );
    expect(
      await readFile(path.join(dir, "src", "styles", "theme.css"), "utf8")
    ).toBe("main { display: grid; }\n");
  });

  test("rejects more than eight files before writing any", async () => {
    const { manager, projectId, dir } = await setup();
    const files = Array.from({ length: 9 }, (_, index) => ({
      path: `many/file-${index}.txt`,
      content: "x"
    }));

    const [result] = await run(manager, projectId, [
      call("write_files", { files })
    ]);

    expect(result?.ok).toBe(false);
    expect(result?.content).toContain("at most 8 files");
    expect(await stat(path.join(dir, "many")).catch(() => null)).toBeNull();
  });

  test("validates every file before writing any", async () => {
    const { manager, projectId, dir } = await setup();

    const [result] = await run(manager, projectId, [
      call("write_files", {
        files: [
          { path: "src/valid.ts", content: "export const valid = 1;\n" },
          { path: "src/missing.ts" }
        ]
      })
    ]);

    expect(result?.ok).toBe(false);
    expect(result?.content).toContain("files[1].content");
    expect(await stat(path.join(dir, "src", "valid.ts")).catch(() => null)).toBeNull();
  });

  test("reports a failed file and writes the rest", async () => {
    const { manager, projectId, dir } = await setup();

    const [result] = await run(manager, projectId, [
      call("write_files", {
        files: [
          { path: "src/good.ts", content: "export const good = 1;\n" },
          { path: "../outside.ts", content: "bad\n" }
        ]
      })
    ]);

    expect(result?.ok).toBe(false);
    expect(result?.content).toContain("src/good.ts");
    expect(result?.content).toContain("failed ../outside.ts");
    expect(await readFile(path.join(dir, "src", "good.ts"), "utf8")).toBe(
      "export const good = 1;\n"
    );
  });

  test("rejects duplicate paths in one call", async () => {
    const { manager, projectId } = await setup();

    const [result] = await run(manager, projectId, [
      call("write_files", {
        files: [
          { path: "src/App.tsx", content: "one\n" },
          { path: "./src/App.tsx", content: "two\n" }
        ]
      })
    ]);

    expect(result?.ok).toBe(false);
    expect(result?.content).toContain("duplicate path");
  });
});

describe("edit_file", () => {
  test("replaces a unique string", async () => {
    const { manager, projectId, dir } = await setup();
    await writeFile(
      path.join(dir, "src", "App.tsx"),
      "const a = 1;\nconst b = 2;\n"
    );

    const [result] = await run(manager, projectId, [
      call("edit_file", {
        path: "src/App.tsx",
        oldText: "const a = 1;",
        newText: "const a = 10;"
      })
    ]);

    expect(result?.ok).toBe(true);
    expect(result?.content).toContain("replaced 1 occurrence");
    expect(await readFile(path.join(dir, "src", "App.tsx"), "utf8")).toBe(
      "const a = 10;\nconst b = 2;\n"
    );
  });

  test("requires replaceAll when the match is not unique", async () => {
    const { manager, projectId, dir } = await setup();
    await writeFile(path.join(dir, "dupes.txt"), "same\nsame\n");

    const [refused] = await run(manager, projectId, [
      call("edit_file", {
        path: "dupes.txt",
        oldText: "same",
        newText: "next"
      })
    ]);
    expect(refused?.ok).toBe(false);
    expect(refused?.content).toContain("appears 2 times");

    const [replaced] = await run(manager, projectId, [
      call("edit_file", {
        path: "dupes.txt",
        oldText: "same",
        newText: "next",
        replaceAll: true
      })
    ]);
    expect(replaced?.ok).toBe(true);
    expect(replaced?.content).toContain("replaced 2 occurrences");
    expect(await readFile(path.join(dir, "dupes.txt"), "utf8")).toBe(
      "next\nnext\n"
    );
  });

  test("reports missing text and empty search text", async () => {
    const { manager, projectId, dir } = await setup();
    await writeFile(path.join(dir, "src", "App.tsx"), "const a = 1;\n");

    const [missing] = await run(manager, projectId, [
      call("edit_file", {
        path: "src/App.tsx",
        oldText: "not there",
        newText: "x"
      })
    ]);
    expect(missing?.ok).toBe(false);
    expect(missing?.content).toContain("not found");

    const [empty] = await run(manager, projectId, [
      call("edit_file", {
        path: "src/App.tsx",
        oldText: "",
        newText: "x"
      })
    ]);
    expect(empty?.ok).toBe(false);
    expect(empty?.content).toContain("must not be empty");

    const [nullByte] = await run(manager, projectId, [
      call("edit_file", {
        path: "src/App.tsx",
        oldText: "const a = 1;",
        newText: "a\0b"
      })
    ]);
    expect(nullByte?.ok).toBe(false);
    expect(nullByte?.content).toContain("null bytes");
  });

  test("treats replacement text literally", async () => {
    const { manager, projectId, dir } = await setup();
    await writeFile(path.join(dir, "dollar.txt"), "VALUE\n");

    const [result] = await run(manager, projectId, [
      call("edit_file", {
        path: "dollar.txt",
        oldText: "VALUE",
        newText: "$& $&"
      })
    ]);

    expect(result?.ok).toBe(true);
    expect(await readFile(path.join(dir, "dollar.txt"), "utf8")).toBe(
      "$& $&\n"
    );
  });
});

describe("edit_files", () => {
  test("applies several patches in one call", async () => {
    const { manager, projectId, dir } = await setup();
    await writeFile(
      path.join(dir, "src", "App.tsx"),
      "export const name = 'old';\n"
    );
    await writeFile(path.join(dir, "src", "types.ts"), "export type Task = {};\n");

    const [result] = await run(manager, projectId, [
      call("edit_files", {
        edits: [
          {
            path: "src/App.tsx",
            oldText: "'old'",
            newText: "'new'"
          },
          {
            path: "src/types.ts",
            oldText: "Task = {}",
            newText: "Task = { id: string }"
          }
        ]
      })
    ]);

    expect(result?.ok).toBe(true);
    expect(result?.content).toContain("src/App.tsx");
    expect(result?.content).toContain("src/types.ts");
    expect(await readFile(path.join(dir, "src", "App.tsx"), "utf8")).toBe(
      "export const name = 'new';\n"
    );
    expect(await readFile(path.join(dir, "src", "types.ts"), "utf8")).toBe(
      "export type Task = { id: string };\n"
    );
  });

  test("applies edits to the same file in order", async () => {
    const { manager, projectId, dir } = await setup();
    await writeFile(path.join(dir, "order.txt"), "a b c\n");

    const [result] = await run(manager, projectId, [
      call("edit_files", {
        edits: [
          { path: "order.txt", oldText: "b", newText: "B" },
          { path: "order.txt", oldText: "B", newText: "BB" }
        ]
      })
    ]);

    expect(result?.ok).toBe(true);
    expect(await readFile(path.join(dir, "order.txt"), "utf8")).toBe("a BB c\n");
  });

  test("validates every edit before changing files", async () => {
    const { manager, projectId, dir } = await setup();
    await writeFile(path.join(dir, "src", "App.tsx"), "const value = 1;\n");

    const [result] = await run(manager, projectId, [
      call("edit_files", {
        edits: [
          {
            path: "src/App.tsx",
            oldText: "const value = 1;",
            newText: "const value = 2;"
          },
          {
            path: "src/App.tsx",
            oldText: "",
            newText: "x"
          }
        ]
      })
    ]);

    expect(result?.ok).toBe(false);
    expect(result?.content).toContain("edits[1].oldText");
    expect(await readFile(path.join(dir, "src", "App.tsx"), "utf8")).toBe(
      "const value = 1;\n"
    );
  });

  test("reports a failed edit and applies the rest", async () => {
    const { manager, projectId, dir } = await setup();
    await writeFile(path.join(dir, "a.txt"), "old\n");
    await writeFile(path.join(dir, "b.txt"), "keep\n");

    const [result] = await run(manager, projectId, [
      call("edit_files", {
        edits: [
          { path: "a.txt", oldText: "old", newText: "new" },
          { path: "b.txt", oldText: "missing", newText: "new" }
        ]
      })
    ]);

    expect(result?.ok).toBe(false);
    expect(result?.content).toContain("a.txt");
    expect(result?.content).toContain("failed b.txt");
    expect(await readFile(path.join(dir, "a.txt"), "utf8")).toBe("new\n");
    expect(await readFile(path.join(dir, "b.txt"), "utf8")).toBe("keep\n");
  });

  test("rejects more than twelve edits", async () => {
    const { manager, projectId } = await setup();
    const edits = Array.from({ length: 13 }, () => ({
      path: "src/App.tsx",
      oldText: "x",
      newText: "y"
    }));

    const [result] = await run(manager, projectId, [
      call("edit_files", { edits })
    ]);

    expect(result?.ok).toBe(false);
    expect(result?.content).toContain("at most 12 edits");
  });
});

describe("delete_file", () => {
  test("deletes a file but not a directory", async () => {
    const { manager, projectId, dir } = await setup();
    await writeFile(path.join(dir, "tmp.txt"), "x");

    const [deleted] = await run(manager, projectId, [
      call("delete_file", { path: "tmp.txt" })
    ]);
    expect(deleted?.ok).toBe(true);
    expect(await stat(path.join(dir, "tmp.txt")).catch(() => null)).toBeNull();

    const [again] = await run(manager, projectId, [
      call("delete_file", { path: "tmp.txt" })
    ]);
    expect(again?.ok).toBe(false);
    expect(again?.content).toContain("file not found");

    const [directory] = await run(manager, projectId, [
      call("delete_file", { path: "src" })
    ]);
    expect(directory?.ok).toBe(false);
    expect(directory?.content).toContain("is a directory");
    expect((await stat(path.join(dir, "src"))).isDirectory()).toBe(true);
  });
});

describe("executeFileTools", () => {
  test("returns one result per call in order", async () => {
    const { manager, projectId } = await setup();

    const results = await run(manager, projectId, [
      call("unknown_tool", {}, "a"),
      call("write_file", { path: "x.txt", content: "x" }, "b"),
      call("read_file", { path: "missing.txt" }, "c")
    ]);

    expect(results.map((result) => result.id)).toEqual(["a", "b", "c"]);
    expect(results.map((result) => result.ok)).toEqual([false, true, false]);
    expect(results[0]?.content).toContain('unknown tool "unknown_tool"');
  });

  test("scaffolds a missing workspace before running a tool", async () => {
    const { manager, projectId } = await setup();
    await manager.remove(projectId);
    expect(await manager.exists(projectId)).toBe(false);

    const [result] = await run(manager, projectId, [call("list_files", {})]);

    expect(result?.ok).toBe(true);
    expect(result?.content).toContain("src/App.tsx");
    expect(await manager.exists(projectId)).toBe(true);
  });
});
