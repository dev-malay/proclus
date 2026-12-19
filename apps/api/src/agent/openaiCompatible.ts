import OpenAI from "openai";
import type {
  ChatCompletionAssistantMessageParam,
  ChatCompletionMessageParam,
  CompletionUsage,
} from "openai/resources";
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

// One adapter for every OpenAI-compatible Chat Completions endpoint. DeepSeek,
// OpenAI, Gemini's compatibility API, the OpenCode gateway, and Groq differ by
// base URL, model name, and a couple of optional fields, so the translation
// lives here once. Claude speaks a different protocol and has its own adapter.

// DeepSeek returns its reasoning trace and cache counters as extra fields on
// the standard shapes.
type ReplayableToolCall = {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
  // Gemini's compatibility API requires the thought signature from the
  // original call to be sent back on later turns.
  extra_content?: unknown;
};
type ReasoningAssistantMessage = Omit<
  ChatCompletionAssistantMessageParam,
  "tool_calls"
> & {
  reasoning_content?: string;
  tool_calls?: ReplayableToolCall[];
};
type CompatMessage = ChatCompletionMessageParam | ReasoningAssistantMessage;
type CompatUsage = CompletionUsage & {
  prompt_cache_hit_tokens?: number;
  prompt_cache_miss_tokens?: number;
};

// Gemini documents this placeholder for function-call history produced by
// another model that could not include a thought signature.
const SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

export type OpenAICompatibleConfig = {
  baseURL: string;
  apiKey: string;
  model: string;
  // DeepSeek rejects a follow-up tool turn unless the assistant's prior
  // reasoning is echoed back. Other providers reject the unknown field.
  echoReasoning?: boolean;
  // Gemini requires the thought signature from the original tool call. Other
  // providers drop it when a fallback switches protocols.
  echoToolExtra?: boolean;
  // Stable prefix cache routing for providers that accept a cache key.
  promptCacheKey?: string;
  // Providers with reasoning controls accept an effort level. Gemini uses
  // this to keep thinking at its lowest supported setting for code edits.
  reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high";
  // OpenAI reasoning models reject the classic field. Other compatible
  // endpoints still expect max_tokens.
  maxTokensField?: "max_tokens" | "max_completion_tokens";
  // Test seam: replace the transport to assert the request without a live call.
  fetch?: typeof fetch;
};

type PartialToolCall = {
  id: string;
  name: string;
  arguments: string;
  extraContent?: unknown;
};

export class OpenAICompatibleProvider implements ProviderClient {
  private client: OpenAI;

  constructor(private config: OpenAICompatibleConfig) {
    this.client = new OpenAI({
      baseURL: config.baseURL,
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
    const response = await this.client.chat.completions.create(
      {
        model: this.config.model,
        messages: translateMessages(
          messages,
          this.config.echoReasoning ?? false,
          this.config.echoToolExtra ?? false
        ) as ChatCompletionMessageParam[],
        ...(tools.length > 0 ? { tools: translateTools(tools) } : {}),
        ...(this.config.promptCacheKey
          ? { prompt_cache_key: this.config.promptCacheKey }
          : {}),
        ...(options?.maxTokens !== undefined
          ? {
              [this.config.maxTokensField ?? "max_tokens"]: options.maxTokens
            }
          : {}),
        ...(this.config.reasoningEffort
          ? { reasoning_effort: this.config.reasoningEffort }
          : {}),
        stream: true,
        // Ask for a usage-only final chunk. Providers that ignore this still
        // produce a valid stream, just without token counts.
        stream_options: { include_usage: true }
      },
      { signal: options?.signal },
    );

    let finishReason: FinishReason | undefined;
    let usage: Usage | undefined;
    let reasoning = "";
    const partialCalls = new Map<number, PartialToolCall>();
    const indexById = new Map<string, number>();
    let nextIndex = 0;
    let lastIndex: number | undefined;

    for await (const chunk of response) {
      if (chunk.usage) usage = translateUsage(chunk.usage as CompatUsage);

      const choice = chunk.choices[0];
      if (!choice) continue;

      const delta = choice.delta;

      if (delta.content) {
        // Gemini streams thought summaries as ordinary content deltas. The
        // marker is the only signal, so those deltas become reasoning instead
        // of answer text.
        if (isThoughtSummary(delta)) {
          reasoning += delta.content;
          yield { type: "reasoning", delta: delta.content };
        } else {
          // The closing tag can arrive on an unmarked delta after the thought
          // summary ends.
          const visible = stripThoughtTags(delta.content);

          if (visible.length > 0) {
            yield { type: "text", delta: visible };
          }
        }
      }

      // Not part of the OpenAI schema, so it is read through a narrow cast.
      const reasoningDelta = (
        delta as { reasoning_content?: string | null }
      ).reasoning_content;
      if (reasoningDelta) {
        reasoning += reasoningDelta;
        yield { type: "reasoning", delta: reasoningDelta };
      }

      // Tool call arguments arrive as fragments across chunks and are grouped
      // by their index. Names and ids can be fragmented too. Gemini omits the
      // OpenAI index field, so fall back to the call id, then to the previous
      // call for an argument-only continuation.
      for (const fragment of delta.tool_calls ?? []) {
        let index: number;

        if (typeof fragment.index === "number") {
          index = fragment.index;
          nextIndex = Math.max(nextIndex, index + 1);
        } else if (fragment.id && indexById.has(fragment.id)) {
          index = indexById.get(fragment.id) ?? nextIndex;
        } else if (fragment.id) {
          index = nextIndex;
          nextIndex += 1;
        } else if (lastIndex !== undefined) {
          index = lastIndex;
        } else {
          index = nextIndex;
          nextIndex += 1;
        }

        if (fragment.id) indexById.set(fragment.id, index);
        lastIndex = index;

        const partial = partialCalls.get(index) ?? {
          id: "",
          name: "",
          arguments: "",
        };

        if (fragment.id) partial.id = fragment.id;
        if (fragment.function?.name) partial.name += fragment.function.name;
        if (fragment.function?.arguments) {
          partial.arguments += fragment.function.arguments;
        }

        // Not part of the OpenAI schema, so it is read through a narrow cast.
        const extraContent = (
          fragment as { extra_content?: unknown }
        ).extra_content;
        if (extraContent !== undefined) {
          partial.extraContent = extraContent;
        }

        partialCalls.set(index, partial);
      }

      if (choice.finish_reason) {
        finishReason = translateFinishReason(choice.finish_reason);
      }
    }

    const calls = [...partialCalls.entries()].sort(([a], [b]) => a - b);

    if (!finishReason) {
      throw new ProviderError("the model stream ended without a finish reason");
    }

    // A truncated or filtered turn can leave an incomplete call behind. Do not
    // parse it as if it were a complete tool request.
    if (finishReason === "tool_calls" || finishReason === "stop") {
      for (const [index, partial] of calls) {
        yield { type: "tool_call", call: completeToolCall(partial, index) };
      }
    }

    if (finishReason === "tool_calls" && calls.length === 0) {
      throw new ProviderError(
        "the model reported tool calls but did not send any",
      );
    }

    yield { type: "done", finishReason, usage, reasoning };
  }
}

// Gemini sets extra_content.google.thought on content deltas that carry a
// thought summary. Some gateways use the flat thought field instead.
function isThoughtSummary(delta: unknown): boolean {
  if (typeof delta !== "object" || delta === null) return false;

  const extra = (delta as { extra_content?: unknown }).extra_content;

  if (typeof extra !== "object" || extra === null) return false;

  const record = extra as { google?: { thought?: unknown }; thought?: unknown };

  return record.google?.thought === true || record.thought === true;
}

// Gemini wraps thought summaries in <thought> tags. Marked deltas are routed
// to reasoning, but the closing tag can arrive without the marker.
function stripThoughtTags(text: string): string {
  return text.replaceAll("<thought>", "").replaceAll("</thought>", "");
}

function hasThoughtSignature(providerData: unknown): boolean {
  if (typeof providerData !== "object" || providerData === null) return false;

  const record = providerData as {
    google?: { thought_signature?: unknown };
    thought_signature?: unknown;
  };
  const signature =
    record.google?.thought_signature ?? record.thought_signature;

  return typeof signature === "string" && signature.length > 0;
}

function translateUsage(raw: CompatUsage | null | undefined): Usage | undefined {
  if (!raw) return undefined;

  return {
    promptTokens: raw.prompt_tokens,
    completionTokens: raw.completion_tokens,
    totalTokens: raw.total_tokens,
    cacheHitTokens:
      raw.prompt_cache_hit_tokens ??
      raw.prompt_tokens_details?.cached_tokens ??
      undefined,
    cacheMissTokens: raw.prompt_cache_miss_tokens,
  };
}

export function translateMessages(
  messages: ChatMessage[],
  echoReasoning: boolean,
  echoToolExtra = false
): CompatMessage[] {
  return messages.flatMap((message): CompatMessage | CompatMessage[] => {
    switch (message.role) {
      case "system":
      case "user":
        return { role: message.role, content: message.content };

      case "assistant": {
        if (typeof message.content === "string") {
          return { role: "assistant", content: message.content };
        }

        const turn: ReasoningAssistantMessage = {
          role: "assistant",
          content: message.content.text,
        };

        if (message.content.toolCalls.length > 0) {
          turn.tool_calls = message.content.toolCalls.map((call, index) => {
            let extraContent = call.providerData;

            // Gemini validates the first function call in each step. A turn
            // produced by a fallback provider has no signature, so replay the
            // placeholder Gemini documents for cross-model history.
            if (
              echoToolExtra &&
              index === 0 &&
              !hasThoughtSignature(extraContent)
            ) {
              extraContent = {
                google: { thought_signature: SKIP_THOUGHT_SIGNATURE }
              };
            }

            return {
              id: call.id,
              type: "function" as const,
              function: {
                name: call.name,
                arguments: JSON.stringify(call.arguments)
              },
              ...(echoToolExtra && extraContent !== undefined
                ? { extra_content: extraContent }
                : {})
            };
          });
        }

        if (echoReasoning && message.content.reasoning) {
          turn.reasoning_content = message.content.reasoning;
        }

        return turn;
      }

      case "tool":
        // One message per result. Every id from an assistant tool call must be
        // answered before the next request.
        return message.content.map((result) => ({
          role: "tool" as const,
          tool_call_id: result.id,
          content: result.content,
        }));
    }
  });
}

export function translateTools(tools: ToolDefinition[]) {
  return tools.map((tool) => ({
    type: "function" as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

function translateFinishReason(reason: string): FinishReason {
  switch (reason) {
    case "stop":
      return "stop";
    case "tool_calls":
      return "tool_calls";
    case "length":
      return "length";
    case "content_filter":
      return "refusal";
    default:
      throw new ProviderError(`unexpected finish reason "${reason}"`);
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
    // Some endpoints omit ids. A stable local id keeps the call and its result
    // correlated when the turn is replayed.
    id: partial.id || `call_${index}`,
    name: partial.name,
    arguments: parseToolArguments(partial.name, partial.arguments),
    ...(partial.extraContent !== undefined
      ? { providerData: partial.extraContent }
      : {}),
  };
}
