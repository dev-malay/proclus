import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import type { ToolCall, ToolDefinition, ToolResult } from "./types";
import {
  isIgnoredWorkspaceEntry,
  WorkspaceError,
  WorkspaceManager,
  workspaces
} from "./workspace";

// The file tools are the agent's only way to inspect and change a project.
// Every path goes through the workspace manager first, and every failure comes
// back as a tool result so the model can correct itself on the next turn.

const MAX_READ_BYTES = 64 * 1024;
const MAX_WRITE_BYTES = 1024 * 1024;
const MAX_READ_LINES = 1000;
const DEFAULT_READ_LINES = 300;
const MAX_LIST_ENTRIES = 200;
const MAX_TOOL_RESULT_CHARS = 16_000;
const MAX_BATCH_WRITES = 8;
const MAX_BATCH_EDITS = 12;

export const FILE_TOOLS: ToolDefinition[] = [
  {
    name: "list_files",
    description:
      "List files in the project workspace. Paths are relative to the listed directory and directories end with a slash. Generated folders such as node_modules and dist are omitted.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "directory relative to the project root. Omit to list the root."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "read_file",
    description:
      "Read a utf-8 text file from the project workspace. Use offset and limit to page through a large file.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "file path relative to the project root."
        },
        offset: {
          type: "integer",
          minimum: 1,
          description: "First line to return, starting at 1. Defaults to 1."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_READ_LINES,
          description: `Maximum number of lines to return. Defaults to ${DEFAULT_READ_LINES}.`
        }
      },
      required: ["path"],
      additionalProperties: false
    }
  },
  {
    name: "write_file",
    description:
      "Create or overwrite a text file in the project workspace. Parent folders are created automatically. Provide the full file content, not a diff. Use edit_file for focused changes.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "File path relative to the project root."
        },
        content: {
          type: "string",
          description: "Complete content to write to the file."
        }
      },
      required: ["path", "content"],
      additionalProperties: false
    }
  },
  {
    name: "write_files",
    description:
      "Create or overwrite several text files in one call. Use this for a new app or for several related files. Parent folders are created automatically. Provide the complete content of every file, not a diff. Prefer this over write_file when more than one file changes.",
    parameters: {
      type: "object",
      properties: {
        files: {
          type: "array",
          minItems: 1,
          maxItems: MAX_BATCH_WRITES,
          description: `Files to write. At most ${MAX_BATCH_WRITES} files per call.`,
          items: {
            type: "object",
            properties: {
              path: {
                type: "string",
                description: "File path relative to the project root."
              },
              content: {
                type: "string",
                description: "Complete content to write to the file."
              }
            },
            required: ["path", "content"],
            additionalProperties: false
          }
        }
      },
      required: ["files"],
      additionalProperties: false
    }
  },
  {
    name: "edit_file",
    description:
      "Replace exact text in an existing project file. By default oldText must appear exactly once. Set replaceAll to true to replace every occurrence. This is safer than rewriting the whole file for a small change.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "File path relative to the project root."
        },
        oldText: {
          type: "string",
          description: "Exact text to replace. Must not be empty."
        },
        newText: {
          type: "string",
          description: "Replacement text. May be empty."
        },
        replaceAll: {
          type: "boolean",
          description:
            "Replace every occurrence instead of requiring a unique match. Defaults to false."
        }
      },
      required: ["path", "oldText", "newText"],
      additionalProperties: false
    }
  },
  {
    name: "edit_files",
    description:
      "Apply several exact text replacements across project files in one call. Each edit must match once unless replaceAll is true. Use this for multiple small patches instead of one edit_file call per file.",
    parameters: {
      type: "object",
      properties: {
        edits: {
          type: "array",
          minItems: 1,
          maxItems: MAX_BATCH_EDITS,
          description: `Edits to apply in order. At most ${MAX_BATCH_EDITS} edits per call.`,
          items: {
            type: "object",
            properties: {
              path: {
                type: "string",
                description: "File path relative to the project root."
              },
              oldText: {
                type: "string",
                description: "Exact text to replace. Must not be empty."
              },
              newText: {
                type: "string",
                description: "Replacement text. May be empty."
              },
              replaceAll: {
                type: "boolean",
                description:
                  "Replace every occurrence instead of requiring a unique match. Defaults to false."
              }
            },
            required: ["path", "oldText", "newText"],
            additionalProperties: false
          }
        }
      },
      required: ["edits"],
      additionalProperties: false
    }
  },
  {
    name: "delete_file",
    description:
      "Delete one file from the project workspace. Directories are not removed.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "File path relative to the project root."
        }
      },
      required: ["path"],
      additionalProperties: false
    }
  }
];

export type FileToolContext = {
  projectId: string;
  // Test seam and a way to scope tools to a custom root.
  manager?: WorkspaceManager;
};

export async function executeFileTools(
  calls: ToolCall[],
  context: FileToolContext
): Promise<ToolResult[]> {
  if (calls.length === 0) return [];

  const manager = context.manager ?? workspaces;
  // A project created before workspaces existed gets scaffolded on first use.
  await manager.ensure(context.projectId);

  const results: ToolResult[] = [];

  for (const call of calls) {
    results.push(capResult(await executeFileTool(call, manager, context.projectId)));
  }

  return results;
}

function capResult(result: ToolResult): ToolResult {
  if (result.content.length <= MAX_TOOL_RESULT_CHARS) return result;

  const omitted = result.content.length - MAX_TOOL_RESULT_CHARS;
  const suffix = `\n\n[truncated: ${omitted} characters omitted]`;
  const keep = MAX_TOOL_RESULT_CHARS - suffix.length;

  return { ...result,
    content: result.content.slice(0, keep) + suffix
  };
}

async function executeFileTool(
  call: ToolCall,
  manager: WorkspaceManager,
  projectId: string
): Promise<ToolResult> {
  try {
    switch (call.name) {
      case "list_files":
        return success(call, await runListFiles(call, manager, projectId));
      case "read_file":
        return success(call, await runReadFile(call, manager, projectId));
      case "write_file":
        return success(call, await runWriteFile(call, manager, projectId));
      case "write_files":
        return await runWriteFiles(call, manager, projectId);
      case "edit_file":
        return success(call, await runEditFile(call, manager, projectId));
      case "edit_files":
        return await runEditFiles(call, manager, projectId);
      case "delete_file":
        return success(call, await runDeleteFile(call, manager, projectId));
      default:
        return failure(call, `unknown tool "${call.name}"`);
    }
  } catch (error) {
    return failure(call, errorMessage(error));
  }
}

async function runListFiles(
  call: ToolCall,
  manager: WorkspaceManager,
  projectId: string
): Promise<string> {
  const requested = optionalString(call, "path") ?? "";
  const { target, relative } = await safeTarget(
    manager,
    projectId,
    requested
  );

  const info = await lstat(target).catch(() => null);

  if (!info) throw new ToolError(`directory not found: ${relative}`);
  if (!info.isDirectory()) {
    throw new ToolError(`"${relative}" is not a directory`);
  }

  const entries: string[] = [];
  await collectEntries(target, "", MAX_LIST_ENTRIES + 1, entries);

  if (entries.length === 0) return `(no files in ${relative})`;

  const truncated = entries.length > MAX_LIST_ENTRIES;
  const lines = entries.slice(0, MAX_LIST_ENTRIES);

  if (truncated) {
    lines.push(`[truncated at ${MAX_LIST_ENTRIES} entries]`);
  }

  return lines.join("\n");
}

async function collectEntries(
  dir: string,
  prefix: string,
  max: number,
  out: string[]
): Promise<void> {
  if (out.length >= max) return;

  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (out.length >= max) return;
    if (isIgnoredWorkspaceEntry(entry.name)) continue;

    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;

    if (entry.isDirectory()) {
      out.push(`${relative}/`);
      await collectEntries(path.join(dir, entry.name), relative, max, out);
    } else if (entry.isFile()) {
      out.push(relative);
    }
    // Symbolic links are skipped so a listing can never lead outside the
    // workspace.
  }
}

async function runReadFile(
  call: ToolCall,
  manager: WorkspaceManager,
  projectId: string
): Promise<string> {
  const requested = stringArg(call, "path");
  const offset = integerArg(call, "offset") ?? 1;
  const limit = integerArg(call, "limit") ?? DEFAULT_READ_LINES;

  if (offset < 1) throw new ToolError('"offset" must be at least 1');
  if (limit < 1) throw new ToolError('"limit" must be at least 1');

  const { target, relative } = await safeTarget(
    manager,
    projectId,
    requested
  );
  const text = await readText(target, relative);
  const lines = text.split("\n");

  if (offset > lines.length) {
    throw new ToolError(
      `offset ${offset} is past the end of ${relative} (${lines.length} lines)`
    );
  }

  const start = offset - 1;
  const selected = lines.slice(start, start + Math.min(limit, MAX_READ_LINES));
  const remaining = lines.length - start - selected.length;
  const chunk = selected.join("\n");

  if (remaining > 0) {
    return `${chunk}\n\n[truncated: ${remaining} more line(s); use offset ${
      start + selected.length + 1
    }]`;
  }

  return chunk.length > 0 ? chunk : "(empty file)";
}

async function runWriteFile(
  call: ToolCall,
  manager: WorkspaceManager,
  projectId: string
): Promise<string> {
  const requested = stringArg(call, "path");
  const content = stringArg(call, "content");

  if (requested.trim().length === 0) {
    throw new ToolError('"path" must name a file');
  }

  assertTextContent(content, "content");

  const { target, relative } = await safeTarget(
    manager,
    projectId,
    requested
  );

  const existing = await lstat(target).catch(() => null);
  if (existing?.isDirectory()) {
    throw new ToolError(`"${relative}" is a directory`);
  }

  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content, "utf8");

  return `wrote ${Buffer.byteLength(content, "utf8")} bytes to ${relative}`;
}

type FileWrite = {
  path: string;
  content: string;
};

async function runWriteFiles(
  call: ToolCall,
  manager: WorkspaceManager,
  projectId: string
): Promise<ToolResult> {
  const files = readFileWrites(call);
  const lines: string[] = [];
  let failed = 0;

  for (const file of files) {
    try {
      lines.push(
        await runWriteFile(
          { ...call, arguments: { path: file.path, content: file.content } },
          manager,
          projectId
        )
      );
    } catch (error) {
      failed += 1;
      lines.push(`failed ${file.path}: ${errorMessage(error)}`);
    }
  }

  return {
    id: call.id,
    content: lines.join("\n"),
    ok: failed === 0
  };
}

function readFileWrites(call: ToolCall): FileWrite[] {
  const value = call.arguments["files"];

  if (!Array.isArray(value)) {
    throw new ToolError('"files" must be an array');
  }

  if (value.length === 0) {
    throw new ToolError('"files" must contain at least one file');
  }

  if (value.length > MAX_BATCH_WRITES) {
    throw new ToolError(
      `"files" must contain at most ${MAX_BATCH_WRITES} files`
    );
  }

  const seen = new Set<string>();
  const files: FileWrite[] = [];

  for (let index = 0; index < value.length; index += 1) {
    const item = value[index];
    const label = `files[${index}]`;

    if (!isRecord(item)) {
      throw new ToolError(`${label} must be an object`);
    }

    const pathValue = item["path"];
    const content = item["content"];

    if (typeof pathValue !== "string" || pathValue.trim().length === 0) {
      throw new ToolError(`${label}.path must name a file`);
    }

    if (typeof content !== "string") {
      throw new ToolError(`${label}.content must be a string`);
    }

    assertTextContent(content, `${label}.content`);

    const key = displayPath(pathValue);

    if (seen.has(key)) {
      throw new ToolError(`"files" contains duplicate path: ${key}`);
    }

    seen.add(key);
    files.push({ path: pathValue, content });
  }

  return files;
}

async function runEditFile(
  call: ToolCall,
  manager: WorkspaceManager,
  projectId: string
): Promise<string> {
  const requested = stringArg(call, "path");
  const oldText = stringArg(call, "oldText");
  const newText = stringArg(call, "newText");
  const replaceAll = booleanArg(call, "replaceAll") ?? false;

  if (oldText.length === 0) {
    throw new ToolError('"oldText" must not be empty');
  }

  if (newText.includes("\0")) {
    throw new ToolError('"newText" cannot contain null bytes');
  }

  const { target, relative } = await safeTarget(
    manager,
    projectId,
    requested
  );
  const text = await readText(target, relative);
  const count = countOccurrences(text, oldText);

  if (count === 0) {
    throw new ToolError(`oldText was not found in ${relative}`);
  }

  if (count > 1 && !replaceAll) {
    throw new ToolError(
      `oldText appears ${count} times in ${relative}; add more context or set replaceAll to true`
    );
  }

  const updated = replaceAll
    ? text.split(oldText).join(newText)
    : text.replace(oldText, () => newText);
  const bytes = Buffer.byteLength(updated, "utf8");

  if (bytes > MAX_WRITE_BYTES) {
    throw new ToolError(
      `edited file would be ${bytes} bytes, over the ${MAX_WRITE_BYTES} byte limit`
    );
  }

  await writeFile(target, updated, "utf8");

  return `replaced ${count} occurrence${count === 1 ? "" : "s"} in ${relative}`;
}

type FileEdit = {
  path: string;
  oldText: string;
  newText: string;
  replaceAll: boolean;
};

async function runEditFiles(
  call: ToolCall,
  manager: WorkspaceManager,
  projectId: string
): Promise<ToolResult> {
  const edits = readFileEdits(call);
  const lines: string[] = [];
  let failed = 0;

  for (const edit of edits) {
    try {
      lines.push(
        await runEditFile(
          {
            ...call,
            arguments: {
              path: edit.path,
              oldText: edit.oldText,
              newText: edit.newText,
              replaceAll: edit.replaceAll
            }
          },
          manager,
          projectId
        )
      );
    } catch (error) {
      failed += 1;
      lines.push(`failed ${edit.path}: ${errorMessage(error)}`);
    }
  }

  return {
    id: call.id,
    content: lines.join("\n"),
    ok: failed === 0
  };
}

function readFileEdits(call: ToolCall): FileEdit[] {
  const value = call.arguments["edits"];

  if (!Array.isArray(value)) {
    throw new ToolError('"edits" must be an array');
  }

  if (value.length === 0) {
    throw new ToolError('"edits" must contain at least one edit');
  }

  if (value.length > MAX_BATCH_EDITS) {
    throw new ToolError(
      `"edits" must contain at most ${MAX_BATCH_EDITS} edits`
    );
  }

  const edits: FileEdit[] = [];

  for (let index = 0; index < value.length; index += 1) {
    const item = value[index];
    const label = `edits[${index}]`;

    if (!isRecord(item)) {
      throw new ToolError(`${label} must be an object`);
    }

    const pathValue = item["path"];
    const oldText = item["oldText"];
    const newText = item["newText"];
    const replaceAll = item["replaceAll"];

    if (typeof pathValue !== "string" || pathValue.trim().length === 0) {
      throw new ToolError(`${label}.path must name a file`);
    }

    if (typeof oldText !== "string" || oldText.length === 0) {
      throw new ToolError(`${label}.oldText must not be empty`);
    }

    if (typeof newText !== "string") {
      throw new ToolError(`${label}.newText must be a string`);
    }

    if (replaceAll !== undefined && typeof replaceAll !== "boolean") {
      throw new ToolError(`${label}.replaceAll must be a boolean`);
    }

    assertTextContent(newText, `${label}.newText`);
    edits.push({
      path: pathValue,
      oldText,
      newText,
      replaceAll: replaceAll === true
    });
  }

  return edits;
}

async function runDeleteFile(
  call: ToolCall,
  manager: WorkspaceManager,
  projectId: string
): Promise<string> {
  const requested = stringArg(call, "path");
  const { target, relative } = await safeTarget(
    manager,
    projectId,
    requested
  );

  const info = await lstat(target).catch(() => null);

  if (!info) throw new ToolError(`file not found: ${relative}`);
  if (info.isDirectory()) {
    throw new ToolError(`"${relative}" is a directory; delete its files individually`);
  }
  if (!info.isFile()) {
    throw new ToolError(`"${relative}" is not a regular file`);
  }

  await rm(target);

  return `deleted ${relative}`;
}

type SafeTarget = {
  target: string;
  relative: string;
};

async function safeTarget(
  manager: WorkspaceManager,
  projectId: string,
  requested: string
): Promise<SafeTarget> {
  // The workspace manager owns lexical checks: no absolute paths, no parent
  // traversal, and no drive-relative segments.
  const target = manager.resolve(projectId, requested);
  const relative = displayPath(requested);
  const root = manager.dirFor(projectId);
  const rootReal = await realpath(root).catch(() => null);

  if (!rootReal) {
    throw new ToolError(`workspace not found for project "${projectId}"`);
  }

  const info = await lstat(target).catch(() => null);

  if (info?.isSymbolicLink()) {
    throw new ToolError(`refusing to follow a symbolic link: ${relative}`);
  }

  if (info) {
    assertInside(rootReal, await realpath(target), relative);
    return { target, relative };
  }

  // A new file may have several missing parent folders. Check the nearest
  // existing one so a symlinked parent cannot redirect the write.
  const parent = await nearestExistingDirectory(path.dirname(target));
  assertInside(rootReal, await realpath(parent), relative);

  return { target, relative };
}

function assertInside(
  rootReal: string,
  candidateReal: string,
  relative: string
): void {
  const root = process.platform === "win32" ? rootReal.toLowerCase() : rootReal;
  const candidate =
    process.platform === "win32" ? candidateReal.toLowerCase() : candidateReal;

  if (candidate !== root && !candidate.startsWith(root + path.sep)) {
    throw new ToolError(`"${relative}" escapes the workspace`);
  }
}

async function nearestExistingDirectory(start: string): Promise<string> {
  let current = start;

  while (true) {
    const info = await lstat(current).catch(() => null);

    if (info) {
      if (!info.isDirectory()) {
        throw new ToolError("a parent path is not a directory");
      }

      return current;
    }

    const parent = path.dirname(current);
    if (parent === current) {
      throw new ToolError("could not resolve the file path");
    }

    current = parent;
  }
}

async function readText(target: string, relative: string): Promise<string> {
  const info = await lstat(target).catch(() => null);

  if (!info) throw new ToolError(`file not found: ${relative}`);
  if (info.isDirectory()) {
    throw new ToolError(`"${relative}" is a directory; use list_files`);
  }
  if (!info.isFile()) {
    throw new ToolError(`"${relative}" is not a regular file`);
  }
  if (info.size > MAX_READ_BYTES) {
    throw new ToolError(
      `"${relative}" is ${info.size} bytes, over the ${MAX_READ_BYTES} byte read limit`
    );
  }

  const buffer = await readFile(target);

  if (buffer.includes(0)) {
    throw new ToolError(`"${relative}" appears to be binary`);
  }

  return buffer.toString("utf8");
}

function assertTextContent(value: string, name: string): void {
  if (value.includes("\0")) {
    throw new ToolError(`"${name}" cannot contain null bytes`);
  }

  const bytes = Buffer.byteLength(value, "utf8");

  if (bytes > MAX_WRITE_BYTES) {
    throw new ToolError(
      `"${name}" is ${bytes} bytes, over the ${MAX_WRITE_BYTES} byte write limit`
    );
  }
}

function countOccurrences(text: string, value: string): number {
  let count = 0;
  let index = text.indexOf(value);

  while (index !== -1) {
    count += 1;
    index = text.indexOf(value, index + value.length);
  }

  return count;
}

function displayPath(requested: string): string {
  const cleaned = requested
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");

  return cleaned.length > 0 ? cleaned : ".";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringArg(call: ToolCall, key: string): string {
  const value = call.arguments[key];

  if (typeof value !== "string") {
    throw new ToolError(`"${key}" must be a string`);
  }

  return value;
}

function optionalString(call: ToolCall, key: string): string | undefined {
  const value = call.arguments[key];

  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new ToolError(`"${key}" must be a string`);
  }

  return value;
}

function integerArg(call: ToolCall, key: string): number | undefined {
  const value = call.arguments[key];

  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new ToolError(`"${key}" must be an integer`);
  }

  return value;
}

function booleanArg(call: ToolCall, key: string): boolean | undefined {
  const value = call.arguments[key];

  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") {
    throw new ToolError(`"${key}" must be a boolean`);
  }

  return value;
}

function success(call: ToolCall, content: string): ToolResult {
  return { id: call.id, content, ok: true };
}

function failure(call: ToolCall, content: string): ToolResult {
  return { id: call.id, content, ok: false };
}

function errorMessage(error: unknown): string {
  if (error instanceof ToolError || error instanceof WorkspaceError) {
    return error.message;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}
