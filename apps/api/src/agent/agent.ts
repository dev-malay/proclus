import { createReliableProvider } from "./providerRunner";
import { executeFileTools, FILE_TOOLS } from "./fileTools";
import type {
  ChatMessage,
  FinishReason,
  ProviderClient,
  ToolCall,
  ToolDefinition,
  ToolResult,
  Usage
} from "./types";
import {
  formatValidationErrors,
  type WorkspaceValidator} from "./validation";
import { workspaces, WorkspaceManager } from "./workspace";

// The loop that turns a prompt into app edits. It talks to one provider, runs
// the file tools between model turns, and hands every step back through events
// so a transport can stream it without knowing how the loop works.

const DEFAULT_MAX_INPUT_TOKENS = 50_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 12_000;
const NEW_BUILD_STEPS = 8;
const EDIT_BUILD_STEPS = 10;
const MAX_OUTPUT_TOKENS_PER_STEP = 6_000;
const MAX_TOOL_RESULT_CHARS = 16_000;
const MAX_COMPACT_RESULT_CHARS = 2_000;

const MUTATION_TOOLS = new Set([
  "write_file",
  "write_files",
  "edit_file",
  "edit_files",
  "delete_file"
]);

function isMutationTool(name: string): boolean {
  return MUTATION_TOOLS.has(name);
}

const SYSTEM_PROMPT = `You build web apps in a Vite + React + TypeScript workspace.

The app starts at index.html, loads src/main.tsx, and renders src/App.tsx. Work on that real app, not a separate demo page. All file paths are relative to the project root.

The workspace starts with these template files: index.html, src/main.tsx, src/index.css, and src/App.tsx. Their current contents are in the project context when they fit the budget. Do not list or read a template file again unless it is missing from the context or marked as truncated.

You can use these tools:
- list_files to see the workspace
- read_file to read a file
- write_file to create or replace one file
- write_files to create or replace several files in one call
- edit_file to replace an exact piece of one file
- edit_files to apply several small patches in one call
- delete_file to remove a file

How to work:
- Use the file contents in the project context before reading a file.
- Prefer batch tools. Use write_files when more than one file changes and edit_files for several small patches. Do not make one tool call per file when one batch call can do the same work.
- Keep the app compiling and the UI visible.
- Write complete React and TypeScript, not placeholders.
- Use className and src/index.css for layout and styling. Avoid large inline style objects. Small dynamic style values are fine, but use valid React CSS properties such as letterSpacing and fontStyle. Never invent properties such as tracking or italic.
- Do not add dependencies because there is no install tool.
- Make the layout work on a phone and on a desktop.
- Effects run twice in development, so clean up anything they start.
- Never hide the main content by default. Animations must sit on top of content that is already visible.

When you are done, reply with this exact layout:
App: one line that describes the app
Completed:
- one short item per line for the app's main features, including earlier ones
Issues:
- one short item per line, or - None

Do not paste the whole code.`;

const NEW_PROJECT_RULES = `This is a new app. Work in this order:
1. In your first reply, write a one-line plan and call write_files with the complete files in the same turn. Plan at most 6 files, never more than 8.
2. Then reply with the summary layout above.

For a minimal app, strongly prefer src/App.tsx, src/index.css, and src/types.ts. Split into components only when the app genuinely needs it.`;

const EDIT_PROJECT_RULES = `This is an existing app. Reuse the files already shown in the project context. Use edit_files for several small patches or write_files for several full files. Do not make one tool call per file when a batch call can do the same work.

For a small change, make all edits in one edit_files call. Do not read a file again after a successful edit. Read only when the file is missing from the context, an edit fails, or validation names the file. If validation reports errors, fix every named error in the next tool call, then reply with the summary.`;

function buildSystemPrompt(mode: BuildMode, context?: string): string {
  const rules = mode === "new" ? NEW_PROJECT_RULES : EDIT_PROJECT_RULES;
  const base = `${SYSTEM_PROMPT}\n\n${rules}`;

  return context ? `${base}\n\n${context}` : base;
}

export type AgentEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  | { type: "tool_start"; id: string; name: string; target?: string }
  | { type: "tool_result"; id: string; name: string; ok: boolean }
  | {
      type: "done";
      text: string;
      finishReason: FinishReason;
      steps: number;
      usage?: Usage;
    };

export type AgentRunResult = {
  messages: ChatMessage[];
  text: string;
  finishReason: FinishReason;
  steps: number;
  usage?: Usage;
};

// hard limits for one build. Tests can lower them, and the defaults keep a
// single run from replaying a large history or generating without end.
export type AgentBudget = {
  maxInputTokens: number;
  maxOutputTokens: number;
  maxSteps: number;
};

export type BuildMode = "new" | "edit";

export type AgentRunOptions = {
  onEvent?: (event: AgentEvent) => void;
  signal?: AbortSignal;
  manager?: WorkspaceManager;
  // Prior turns loaded from the transcript, oldest first.
  history?: ChatMessage[];
  // New builds plan first and keep the file count small. Edits can reuse the
  // existing app and usually need fewer steps.
  mode?: BuildMode;
  // Compact project context folded into the system prompt, so it survives
  // every step and is never mistaken for the user's request.
  context?: string;
  // Runs after a complete turn is assembled, so it can be saved in one piece.
  onTurn?: (messages: ChatMessage[]) => void | Promise<void>;
  // Reports the running total so a caller can persist usage after every step.
  onUsage?: (usage: Usage) => void | Promise<void>;
  // Tests pass a scripted provider here. Production builds resolve the real one.
  provider?: ProviderClient;

  validate?: WorkspaceValidator;
  budget?: Partial<AgentBudget>;
  // Kept for callers that only need to lower the step count.
  maxSteps?: number;
};

export class AgentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentError";
  }
}

export class AgentBudgetError extends AgentError {
  constructor(message: string) {
    super(message);
    this.name = "AgentBudgetError";
  }
}

export class AgentBusyError extends Error {
  constructor(projectId: string) {
    super(`a build is already running for project "${projectId}"`);
    this.name = "AgentBusyError";
  }
}

export async function runAgent(
  projectId: string,
  prompt: string,
  options: AgentRunOptions = {}
): Promise<AgentRunResult> {
  checkAborted(options.signal);

  const manager = options.manager ?? workspaces;
  await manager.ensure(projectId);

  const provider = options.provider ?? createReliableProvider(process.env);
  const mode = options.mode ?? "edit";
  const defaultSteps = mode === "new" ? NEW_BUILD_STEPS : EDIT_BUILD_STEPS;
  const budget: AgentBudget = {
    maxInputTokens:
      options.budget?.maxInputTokens ?? DEFAULT_MAX_INPUT_TOKENS,
    maxOutputTokens:
      options.budget?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    maxSteps: options.maxSteps ?? options.budget?.maxSteps ?? defaultSteps
  };

  const systemPrompt = buildSystemPrompt(mode, options.context);

  const messages: ChatMessage[] = [
    { role: "system", content: systemPrompt },
    ...(options.history ?? []),
    { role: "user", content: prompt }
  ];

  let steps = 0;
  let finished = false;
  let planHandled = false;
  let finalText = "";
  let finishReason: FinishReason = "stop";
  let usage: Usage | undefined;

  while (!finished && steps < budget.maxSteps) {
    checkAborted(options.signal);
    steps += 1;

    const usedInput = usage?.promptTokens ?? 0;
    const remainingInput = budget.maxInputTokens - usedInput;
    const outbound = compactMessages(messages, FILE_TOOLS, remainingInput);
    const estimatedInput = estimateTokens(outbound, FILE_TOOLS);

    if (estimatedInput > remainingInput) {
      throw new AgentBudgetError(
        `input token budget reached: ${usedInput + estimatedInput} estimated tokens over ${budget.maxInputTokens}`
      )
      // throw new AgentError("input token budget reached");
    }

    const usedOutput = usage?.completionTokens ?? 0;
    const remainingOutput = budget.maxOutputTokens - usedOutput;

    if (remainingOutput <= 0) {
      throw new AgentBudgetError(
        `output token budget reached: ${usedOutput} tokens over ${budget.maxOutputTokens}`
      );
    }


    const maxTokens = Math.min(MAX_OUTPUT_TOKENS_PER_STEP, remainingOutput);

    let text = "";
    let replayReasoning = "";
    let stepFinish: FinishReason | undefined;
    let stepUsage: Usage | undefined;
    const toolCalls: ToolCall[] = [];

    for await (const event of provider.stream(outbound, FILE_TOOLS, {
      signal: options.signal,
      maxTokens
    })) {
      switch (event.type) {
        case "text":
          text += event.delta;
          options.onEvent?.({ type: "text", delta: event.delta });
          break;

        case "reasoning":
          options.onEvent?.({ type: "reasoning", delta: event.delta });
          break;

        case "tool_call":
          toolCalls.push(event.call);
          break;

        case "done":
          stepFinish = event.finishReason;
          stepUsage = event.usage;
          replayReasoning = event.reasoning;
          break;
      }
    }

    if (!stepFinish) {
      throw new AgentError("the provider stream ended without a finish reason");
    }

    finishReason = stepFinish;
    usage = mergeUsage(usage, stepUsage);
    if (usage) await options.onUsage?.(usage);
    checkAborted(options.signal);

    const canRunTools = stepFinish === "tool_calls" || stepFinish === "stop";

    if (toolCalls.length > 0 && canRunTools) {
      const assistantMessage: ChatMessage = {
        role: "assistant",
        content: {
          text,
          reasoning: replayReasoning,
          toolCalls
        }
      };
      messages.push(assistantMessage);

      for (const call of toolCalls) {
        options.onEvent?.({
          type: "tool_start",
          id: call.id,
          name: call.name,
          target: toolTarget(call)
        });
      }

      const results = truncateToolResults(
        await executeFileTools(toolCalls, { projectId, manager })
      );

      for (let index = 0; index < results.length; index += 1) {
        const result = results[index];
        const call = toolCalls[index];
        if (!result || !call) continue;

        options.onEvent?.({
          type: "tool_result",
          id: result.id,
          name: call.name,
          ok: result.ok
        });
      }

      const toolMessage: ChatMessage = { role: "tool", content: results };
      messages.push(toolMessage);



      if (options.validate && mutatedWorkspace(toolCalls, results)) {
        const validation = await options.validate(projectId, manager, {
          signal: options.signal
        });

        if (!validation.ok) {
          messages.push({
            role: "user",
            content: `TypeScript build failed after the last file change. Fix these errors before finishing:\n\n${formatValidationErrors(validation.errors)}`
          });
        }
      }

      // Save the call and its results together. A half written tool turn would
      // poison the history on the next request.
      await options.onTurn?.([assistantMessage, toolMessage]);
      continue;
    }

    if (stepFinish === "tool_calls") {
      throw new AgentError("the model asked for tools but did not send any");
    }

    // A new build starts with a plan. If the model returns only that plan, keep
    // going instead of treating it as the final answer.
    if (mode === "new" && !planHandled && steps === 1 && stepFinish === "stop") {
      planHandled = true;
      const plan =
        text.trim().length > 0
          ? text.trim()
          : "Plan: build the app with the fewest files possible.";

      messages.push({ role: "assistant", content: plan });
      messages.push({
        role: "user",
        content:
          "Implement the plan now. Use one write_files call for the planned files, then reply with the summary."
      });
      continue;
    }

    const assistantMessage: ChatMessage = { role: "assistant", content: text };
    messages.push(assistantMessage);
    await options.onTurn?.([assistantMessage]);
    finalText = text;
    finished = true;
  }

  if (!finished) {
    const limitText = `I hit the ${budget.maxSteps}-step limit before finishing. Send another message and I will keep going.`;
    const assistantMessage: ChatMessage = {
      role: "assistant",
      content: limitText
    };
    finalText = limitText;
    finishReason = "length";
    messages.push(assistantMessage);
    await options.onTurn?.([assistantMessage]);
  }

  options.onEvent?.({
    type: "done",
    text: finalText,
    finishReason,
    steps,
    usage
  });

  return { messages, text: finalText, finishReason, steps, usage };
}

// One build per project in this process. A second request gets a clear busy
// error instead of two loops editing the same files.
export class AgentRunner {
  private readonly active = new Set<string>();

  isRunning(projectId: string): boolean {
    return this.active.has(projectId);
  }

  async run(
    projectId: string,
    prompt: string,
    options: AgentRunOptions = {}
  ): Promise<AgentRunResult> {
    if (this.active.has(projectId)) {
      throw new AgentBusyError(projectId);
    }

    this.active.add(projectId);

    try {
      return await runAgent(projectId, prompt, options);
    } finally {
      this.active.delete(projectId);
    }
  }
}

export const agentRunner = new AgentRunner();

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new AgentError("the build was stopped");
  }
}

function mutatedWorkspace(
  calls: ToolCall[],
  results: ToolResult[]
): boolean {
  return calls.some((call, index) => {
    const result = results[index];

    if (!result || !isMutationTool(call.name)) return false;
    if (result.ok) return true;

    // A batch can write some files while another item fails.
    return /^(wrote|replaced|deleted)\b/m.test(result.content);
  });
}

function toolTarget(call: ToolCall): string | undefined {
  const value = call.arguments["path"];
  if (typeof value === "string") return value;

  const count = batchItemCount(call);
  if (count === 0) return undefined;
  if (call.name === "write_files") {
    return count === 1 ? "1 file" : `${count} files`;
  }
  if (call.name === "edit_files") {
    return count === 1 ? "1 edit" : `${count} edits`;
  }

  return undefined;
}

function batchItemCount(call: ToolCall): number {
  const key = call.name === "write_files" ? "files" : "edits";
  const value = call.arguments[key];
  return Array.isArray(value) ? value.length : 0;
}


export function estimateTokens(
  messages: ChatMessage[],
  tools: ToolDefinition[]
): number {
  let chars = JSON.stringify(tools).length;

  for (const message of messages) {
    chars += 8;

    if (message.role === "tool") {
      for (const result of message.content) {
        chars += result.id.length + result.content.length;
      }
      continue;
    }

    if (message.role === "assistant") {
      if (typeof message.content === "string") {
        chars += message.content.length;
      } else {
        chars += message.content.text.length;
        chars += message.content.reasoning.length;
        chars += JSON.stringify(message.content.toolCalls).length;
      }
      continue;
    }

    chars += message.content.length;
  }

  return Math.ceil(chars / 4);
}

// Older turns are replaced with a one-line activity log when the next request
// would be too large. The latest assistant tool turn stays intact because
// providers require its calls and results to be replayed together.
export function compactMessages(
  messages: ChatMessage[],
  tools: ToolDefinition[],
  maxTokens: number
): ChatMessage[] {
  if (estimateTokens(messages, tools) <= maxTokens) return messages;

  const firstAssistant = messages.findIndex(
    (message) => message.role === "assistant"
  );
  if (firstAssistant === -1) return messages;

  const lastToolTurn = findLastToolTurn(messages);
  const cutEnd = lastToolTurn === -1 ? messages.length : lastToolTurn;
  const promptEnd = findLastUser(messages, cutEnd);
  const cutStart = promptEnd === -1 ? firstAssistant : promptEnd + 1;

  if (cutStart >= cutEnd) return trimToolResults(messages);

  const activity = collectActivity(messages.slice(cutStart, cutEnd));
  const compacted: ChatMessage[] = [
    ...messages.slice(0, cutStart),
    ...(activity.length > 0
      ? [
          {
            role: "user" as const,
            content: `Earlier build activity (already completed):\n${activity}`
          }
        ]
      : []),
    ...messages.slice(cutEnd)
  ];

  if (estimateTokens(compacted, tools) <= maxTokens) return compacted;

  return trimToolResults(compacted);
}

function findLastToolTurn(messages: ChatMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];

    if (
      message?.role === "assistant" &&
      typeof message.content !== "string" &&
      message.content.toolCalls.length > 0
    ) {
      return index;
    }
  }

  return -1;
}

function findLastUser(messages: ChatMessage[], before: number): number {
  for (let index = before - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "user") return index;
  }

  return -1;
}

function collectActivity(messages: ChatMessage[]): string {
  const lines: string[] = [];

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message?.role !== "assistant") continue;
    if (typeof message.content === "string") continue;
    if (message.content.toolCalls.length === 0) continue;

    const next = messages[index + 1];
    const results = next?.role === "tool" ? next.content : [];

    for (const call of message.content.toolCalls) {
      const result = results.find((item) => item.id === call.id);
      lines.push(`- ${summarizeCall(call, result)}`);
    }
  }

  return lines.join("\n");
}

function summarizeCall(
  call: ToolCall,
  result: ToolResult | undefined
): string {
  const target = toolTarget(call) ?? "";
  const failure =
    result && !result.ok ? ` failed: ${failureLine(result.content)}` : "";
  const missing = result ? "" : " (no result)";
  const suffix = `${failure}${missing}`;

  switch (call.name) {
    case "write_file": {
      const content = call.arguments["content"];
      const size =
        typeof content === "string"
          ? formatBytes(Buffer.byteLength(content, "utf8"))
          : "unknown size";

      return `Wrote ${target} (${size})${suffix}`;
    }

    case "write_files": {
      const files = batchPaths(call, "files");
      return `Wrote ${files.length} files (${batchBytes(files, call)}): ${summarizePaths(files)}${suffix}`;
    }

    case "edit_file":
      return `Edited ${target}${suffix}`;

    case "edit_files": {
      const files = uniquePaths(batchPaths(call, "edits"));
      return `Edited ${files.length} files: ${summarizePaths(files)}${suffix}`;
    }

    case "delete_file":
      return `Deleted ${target}${suffix}`;

    case "read_file":
      return `Read ${target}${suffix}`;

    case "list_files":
      return `Listed ${target || "."}${suffix}`;

    default:
      return `${call.name} ${target}${suffix}`.trim();
  }
}

function batchPaths(call: ToolCall, key: string): string[] {
  const value = call.arguments[key];
  if (!Array.isArray(value)) return [];

  return value.flatMap((item) => {
    if (typeof item !== "object" || item === null) return [];
    const pathValue = (item as Record<string, unknown>)["path"];
    return typeof pathValue === "string" ? [pathValue] : [];
  });
}

function batchBytes(paths: string[], call: ToolCall): string {
  const files = call.arguments["files"];
  if (!Array.isArray(files)) return "0 B";

  let bytes = 0;

  for (const item of files) {
    if (typeof item !== "object" || item === null) continue;
    const content = (item as Record<string, unknown>)["content"];
    if (typeof content === "string") {
      bytes += Buffer.byteLength(content, "utf8");
    }
  }

  return formatBytes(bytes);
}

function uniquePaths(paths: string[]): string[] {
  return [...new Set(paths)];
}

function summarizePaths(paths: string[]): string {
  if (paths.length === 0) return "(none)";
  const shown = paths.slice(0, 3).join(", ");
  if (paths.length <= 3) return shown;
  return `${shown} and ${paths.length - 3} more`;
}

function failureLine(content: string): string {
  const line = content
    .split("\n")
    .find((part) => /^failed\b/i.test(part.trim()));
  return firstLine(line ?? content);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function trimToolResults(messages: ChatMessage[]): ChatMessage[] {
  const latestTool = findLastTool(messages);

  return messages.map((message, index) => {
    if (message.role !== "tool") return message;
    // The next step needs the exact latest output, so only older results are
    // shortened.
    if (index === latestTool) return message;

    return {
      ...message,
      content: message.content.map((result) =>
        result.content.length > MAX_COMPACT_RESULT_CHARS
          ? {
              ...result,
              content: `${result.content.slice(0, MAX_COMPACT_RESULT_CHARS)}\n[truncated]`
            }
          : result
      )
    };
  });
}

function findLastTool(messages: ChatMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "tool") return index;
  }

  return -1;
}

function firstLine(text: string): string {
  const line =
    text.split("\n").find((part) => part.trim().length > 0) ?? "failed";
  const clean = line.trim();
  return clean.length > 160 ? `${clean.slice(0, 157)}...` : clean;
}

// One oversized tool result can erase a whole step's budget. Keep the start of
// the result and state how much was removed.
function truncateToolResults(results: ToolResult[]): ToolResult[] {
  return results.map((result) => {
    if (result.content.length <= MAX_TOOL_RESULT_CHARS) return result;

    const omitted = result.content.length - MAX_TOOL_RESULT_CHARS;
    const suffix = `\n\n[truncated: ${omitted} characters omitted]`;
    const keep = MAX_TOOL_RESULT_CHARS - suffix.length;

    return {
      ...result,
      content: result.content.slice(0, keep) + suffix
    };
  });
}

function mergeUsage(
  total: Usage | undefined,
  next: Usage | undefined
): Usage | undefined {
  if (!next) return total;

  if (!total) {
    return {
      promptTokens: next.promptTokens,
      completionTokens: next.completionTokens,
      totalTokens: next.totalTokens,
      cacheHitTokens: next.cacheHitTokens,
      cacheMissTokens: next.cacheMissTokens
    };
  }

  return {
    promptTokens: total.promptTokens + next.promptTokens,
    completionTokens: total.completionTokens + next.completionTokens,
    totalTokens: total.totalTokens + next.totalTokens,
    cacheHitTokens: sumOptional(total.cacheHitTokens, next.cacheHitTokens),
    cacheMissTokens: sumOptional(total.cacheMissTokens, next.cacheMissTokens)
  }
}

function sumOptional(
  first: number | undefined,
  second: number | undefined
): number | undefined {
  if (first === undefined) return second;
  if (second === undefined) return first;
  return first + second;
}
