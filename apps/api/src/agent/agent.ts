import { createProviderClient } from "./client";
import { executeFileTools, FILE_TOOLS } from "./fileTools";
import { resolveAgentConfig } from "./providers";
import type {
  ChatMessage,
  FinishReason,
  ProviderClient,
  ToolCall,
  ToolDefinition,
  ToolResult,
  Usage
} from "./types";
import { workspaces, WorkspaceManager } from "./workspace";

// The loop that turns a prompt into app edits. It talks to one provider, runs
// the file tools between model turns, and hands every step back through events
// so a transport can stream it without knowing how the loop works.

const DEFAULT_MAX_INPUT_TOKENS = 50_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 12_000;
const NEW_BUILD_STEPS = 8;
const EDIT_BUILD_STEPS = 6;
const MAX_OUTPUT_TOKENS_PER_STEP = 6_000;
const MAX_TOOL_RESULT_CHARS = 16_000;

const SYSTEM_PROMPT = `You build web apps in a Vite + React + TypeScript workspace.

The app starts at index.html, loads src/main.tsx, and renders src/App.tsx. Work on that real app, not a separate demo page. All file paths are relative to the project root.

You can use these tools:
- list_files to see the workspace
- read_file to read a file
- write_file to create or replace a file
- edit_file to replace an exact piece of a file
- delete_file to remove a file

How to work:
- Read a file before changing it.
- Keep the app compiling and the UI visible.
- Write complete React and TypeScript, not placeholders.
- Use src/index.css or inline styles. Do not add dependencies because there is no install tool.
- Make the layout work on a phone and on a desktop.
- Effects run twice in development, so clean up anything they start.
- Never hide the main content by default. Animations must sit on top of content that is already visible.

When you are done, reply with a short summary of what you built. Do not paste the whole code.`;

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

export type AgentRunOptions = {
  onEvent?: (event: AgentEvent) => void;
  signal?: AbortSignal;
  manager?: WorkspaceManager;
  // Prior turns loaded from the transcript, oldest first.
  history?: ChatMessage[];
  // Runs after a complete turn is assembled, so it can be saved in one piece.
  onTurn?: (messages: ChatMessage[]) => void | Promise<void>;
  // Reports the running total so a caller can persist usage after every step.
  onUsage?: (usage: Usage) => void | Promise<void>;
  // Tests pass a scripted provider here. Production builds resolve the real one.
  provider?: ProviderClient;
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

  const provider =
    options.provider ??
    createProviderClient(resolveAgentConfig(process.env));
  const defaultSteps =
    (options.history?.length ?? 0) > 0 ? EDIT_BUILD_STEPS : NEW_BUILD_STEPS;
  const budget: AgentBudget = {
    maxInputTokens:
      options.budget?.maxInputTokens ?? DEFAULT_MAX_INPUT_TOKENS,
    maxOutputTokens:
      options.budget?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    maxSteps: options.maxSteps ?? options.budget?.maxSteps ?? defaultSteps
  };

  const messages: ChatMessage[] = [
    { role: "system", content: SYSTEM_PROMPT },
    ...(options.history ?? []),
    { role: "user", content: prompt }
  ];

  let steps = 0;
  let finished = false;
  let finalText = "";
  let finishReason: FinishReason = "stop";
  let usage: Usage | undefined;

  while (!finished && steps < budget.maxSteps) {
    checkAborted(options.signal);
    steps += 1;

    const usedInput = usage?.promptTokens ?? 0;
    const remainingInput = budget.maxInputTokens - usedInput;
    const estimatedInput = estimateTokens(messages, FILE_TOOLS);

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

    for await (const event of provider.stream(messages, FILE_TOOLS, {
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
          toolCalls,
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

      // Save the call and its results together. A half written tool turn would
      // poison the history on the next request.
      await options.onTurn?.([assistantMessage, toolMessage]);
      continue;
    }

    if (stepFinish === "tool_calls") {
      throw new AgentError("the model asked for tools but did not send any");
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

function toolTarget(call: ToolCall): string | undefined {
  const value = call.arguments["path"];
  return typeof value === "string" ? value : undefined;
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
