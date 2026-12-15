import Anthropic from "@anthropic-ai/sdk";
import type {
  ChatMessage,
  FinishReason,
  ProviderClient,
  ProviderEvent,
  StreamOptions,
  ToolCall,
  ToolDefinition,
  Usage,
} from "./types";
import { parseToolArguments, ProviderError } from "./types";

// Claude speaks the Messages API, not Chat Completions. The system prompt is a
// top-level field, tool calls are tool_use blocks, tool results are tool_result
// blocks inside a user turn, and thinking blocks must be replayed unchanged on
// the turn after a tool call.

const MAX_TOKENS = 16_000;

export type ClaudeConfig = {
  apiKey: string;
  model: string;
  // Test seam: replace the transport to assert the request without a live call.
  fetch?: typeof fetch;
};

type ThinkingBlockValue =
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "redacted_thinking"; data: string };

type PartialToolCall = {
  id: string;
  name: string;
  json: string;
  input: Record<string, unknown>;
};

export class ClaudeProvider implements ProviderClient {
  private client: Anthropic;

  constructor(private config: ClaudeConfig) {
    this.client = new Anthropic({
      apiKey: config.apiKey,
      // Retry and fallback live in the provider runner, so every attempt can
      // honor Retry-After and per-key cooldowns.
      maxRetries: 0,
      fetch: config.fetch,
    });
  }

  async *stream(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    options?: StreamOptions,
  ): AsyncGenerator<ProviderEvent> {
    const { system, messages: turns } = translateMessages(messages);
    // The system prompt and tools form a stable prefix. Anthropic uses an
    // explicit cache breakpoint; other providers cache prefixes themselves.
    const systemBlocks = system
      ? [
          {
            type: "text" as const,
            text: system,
            cache_control: { type: "ephemeral" as const }
          }
        ]
      : undefined;
    const requestTools = tools.length > 0 ? cacheTools(tools) : [];

    const response = await this.client.messages.create(
      {
        model: this.config.model,
        max_tokens: options?.maxTokens ?? MAX_TOKENS,
        ...(systemBlocks ? { system: systemBlocks } : {}),
        ...(requestTools.length > 0 ? { tools: requestTools } : {}),
        messages: turns,
        stream: true
      },
      { signal: options?.signal },
    );

    let finishReason: FinishReason | undefined;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheHitTokens: number | undefined;
    let cacheMissTokens: number | undefined;
    let toolCallsEmitted = 0;

    const thinkingBlocks = new Map<number, ThinkingBlockValue>();
    const partialCalls = new Map<number, PartialToolCall>();

    for await (const event of response) {
      switch (event.type) {
        case "message_start": {
          const usage = event.message.usage;
          inputTokens = usage.input_tokens;
          outputTokens = usage.output_tokens;
          cacheHitTokens = usage.cache_read_input_tokens || undefined;
          cacheMissTokens = usage.cache_creation_input_tokens || undefined;
          break;
        }

        case "content_block_start": {
          const block = event.content_block;

          if (block.type === "thinking") {
            thinkingBlocks.set(event.index, {
              type: "thinking",
              thinking: block.thinking,
              signature: block.signature,
            });
          } else if (block.type === "redacted_thinking") {
            thinkingBlocks.set(event.index, {
              type: "redacted_thinking",
              data: block.data,
            });
          } else if (block.type === "tool_use") {
            partialCalls.set(event.index, {
              id: block.id,
              name: block.name,
              json: "",
              input: asRecord(block.input),
            });
          }
          break;
        }

        case "content_block_delta": {
          const delta = event.delta;

          if (delta.type === "text_delta") {
            if (delta.text) yield { type: "text", delta: delta.text };
          } else if (delta.type === "thinking_delta") {
            const block = thinkingBlocks.get(event.index);
            if (block?.type === "thinking") {
              block.thinking += delta.thinking;
            }
            if (delta.thinking) {
              yield { type: "reasoning", delta: delta.thinking };
            }
          } else if (delta.type === "signature_delta") {
            const block = thinkingBlocks.get(event.index);
            if (block?.type === "thinking") {
              block.signature += delta.signature;
            }
          } else if (delta.type === "input_json_delta") {
            const call = partialCalls.get(event.index);
            if (call) call.json += delta.partial_json;
          }
          break;
        }

        case "content_block_stop":
          break;

        case "message_delta": {
          if (event.delta.stop_reason) {
            finishReason = translateStopReason(event.delta.stop_reason);
          }

          // The final usage object repeats cumulative counts. Keep the
          // message_start values when a final field is null or zero.
          if (event.usage.input_tokens !== null && event.usage.input_tokens > 0) {
            inputTokens = event.usage.input_tokens;
          }
          if (event.usage.output_tokens > 0) {
            outputTokens = event.usage.output_tokens;
          }
          if (
            event.usage.cache_read_input_tokens !== null &&
            event.usage.cache_read_input_tokens > 0
          ) {
            cacheHitTokens = event.usage.cache_read_input_tokens;
          }
          if (
            event.usage.cache_creation_input_tokens !== null &&
            event.usage.cache_creation_input_tokens > 0
          ) {
            cacheMissTokens = event.usage.cache_creation_input_tokens;
          }
          break;
        }

        case "message_stop":
          break;
      }
    }

    // Flush calls once the stream ends, so a truncated turn does not try to
    // parse an incomplete argument string.
    if (!finishReason) {
      throw new ProviderError("the model stream ended without a finish reason");
    }

    const calls = [...partialCalls.entries()].sort(([a], [b]) => a - b);

    if (finishReason === "tool_calls" || finishReason === "stop") {
      for (const [index, call] of calls) {
        yield { type: "tool_call", call: completeToolCall(call, index) };
        toolCallsEmitted += 1;
      }
    }

    if (finishReason === "tool_calls" && toolCallsEmitted === 0) {
      throw new ProviderError(
        "the model reported tool calls but did not send any",
      );
    }

    // Replay only complete thinking blocks. An unsigned block cannot be sent
    // back to the API.
    const reasoning = [...thinkingBlocks.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, block]) => block)
      .filter(
        (block) =>
          block.type === "redacted_thinking" || block.signature.length > 0,
      );

    const usage: Usage | undefined =
      inputTokens > 0 || outputTokens > 0
        ? {
            promptTokens: inputTokens,
            completionTokens: outputTokens,
            totalTokens: inputTokens + outputTokens,
            cacheHitTokens,
            cacheMissTokens,
          }
        : undefined;

    yield {
      type: "done",
      finishReason,
      usage,
      reasoning: reasoning.length > 0 ? JSON.stringify(reasoning) : "",
    };
  }
}

export function translateMessages(messages: ChatMessage[]): {
  system?: string;
  messages: Anthropic.MessageParam[];
} {
  let system: string | undefined;
  const turns: Anthropic.MessageParam[] = [];

  for (const message of messages) {
    switch (message.role) {
      case "system":
        // The system prompt is a request field, not a conversational turn.
        system = system ? `${system}\n\n${message.content}` : message.content;
        break;

      case "user":
        turns.push({ role: "user", content: message.content });
        break;

      case "assistant": {
        if (typeof message.content === "string") {
          turns.push({ role: "assistant", content: message.content });
          break;
        }

        const blocks: Anthropic.ContentBlockParam[] = [
          ...parseThinking(message.content.reasoning),
        ];

        if (message.content.text) {
          blocks.push({ type: "text", text: message.content.text });
        }

        for (const call of message.content.toolCalls) {
          blocks.push({
            type: "tool_use",
            id: call.id,
            name: call.name,
            input: call.arguments,
          });
        }

        // An empty assistant turn is not valid input.
        if (blocks.length > 0) {
          turns.push({ role: "assistant", content: blocks });
        }
        break;
      }

      case "tool":
        // All results for one assistant turn go in a single user message.
        turns.push({
          role: "user",
          content: message.content.map((result) => ({
            type: "tool_result" as const,
            tool_use_id: result.id,
            content: result.content,
            ...(result.ok ? {} : { is_error: true }),
          })),
        });
        break;
    }
  }

  return system === undefined ? { messages: turns } : { system, messages: turns };
}

export function translateTools(tools: ToolDefinition[]): Anthropic.Tool[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.parameters,
  }));
}

// A breakpoint on the last tool caches the system prompt and every tool
// definition in one prefix.
function cacheTools(tools: ToolDefinition[]): Anthropic.Tool[] {
  const translated = translateTools(tools);

  return translated.map((tool, index) =>
    index === translated.length - 1
      ? { ...tool, cache_control: { type: "ephemeral" as const } }
      : tool
  );
}

// `reasoning` holds Claude thinking blocks as JSON. A trace from another
// provider, or malformed data, is dropped rather than sent back.
function parseThinking(raw: string): Anthropic.ContentBlockParam[] {
  if (!raw.trimStart().startsWith("[")) return [];

  try {
    const blocks: unknown = JSON.parse(raw);
    if (!Array.isArray(blocks)) return [];

    return blocks
      .filter(isThinkingBlock)
      .map((block) => block as Anthropic.ContentBlockParam);
  } catch {
    return [];
  }
}

function isThinkingBlock(value: unknown): value is ThinkingBlockValue {
  if (typeof value !== "object" || value === null) return false;

  const block = value as {
    type?: unknown;
    thinking?: unknown;
    signature?: unknown;
    data?: unknown;
  };

  if (block.type === "thinking") {
    return (
      typeof block.thinking === "string" &&
      typeof block.signature === "string"
    );
  }

  if (block.type === "redacted_thinking") {
    return typeof block.data === "string";
  }

  return false;
}

function translateStopReason(reason: string): FinishReason {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
    case "pause_turn":
      return "stop";
    case "tool_use":
      return "tool_calls";
    case "max_tokens":
    case "model_context_window_exceeded":
      return "length";
    case "refusal":
      return "refusal";
    default:
      throw new ProviderError(`unexpected stop reason "${reason}"`);
  }
}

function completeToolCall(
  partial: PartialToolCall,
  index: number,
): ToolCall {
  if (!partial.name) {
    throw new ProviderError(`tool call ${index} is missing a name`);
  }

  return {
    id: partial.id || `call_${index}`,
    name: partial.name,
    arguments: partial.json.trim()
      ? parseToolArguments(partial.name, partial.json)
      : partial.input,
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
