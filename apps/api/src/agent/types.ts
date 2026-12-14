// Shared types for the builder agent's model layer. Providers translate their
// own wire formats into these shapes, so the agent loop never depends on a
// specific SDK or protocol.

// A provider-neutral JSON schema for a tool's arguments.
export type ToolParameters = {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
};

export type ToolDefinition = {
  name: string;
  description: string;
  parameters: ToolParameters;
};

export type ToolCall = {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  // Opaque provider metadata that must be echoed back with this call. Gemini
  // attaches a thought signature here; other providers leave it unset.
  providerData?: unknown;
};

export type ToolResult = {
  id: string;
  content: string;
  ok: boolean;
};

// A completed assistant turn. `reasoning` is opaque: each provider stores
// whatever it needs to replay the trace on the next request.
export type AssistantContent = {
  text: string;
  reasoning: string;
  toolCalls: ToolCall[];
};

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | AssistantContent }
  | { role: "tool"; content: ToolResult[] };

export type Usage = {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheHitTokens?: number;
  cacheMissTokens?: number;
};

// Canonical reasons a model turn ended, with provider differences removed.
// `refusal` covers a Claude refusal and an OpenAI content filter.
export type FinishReason = "stop" | "tool_calls" | "length" | "refusal";

export type ProviderEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  | { type: "tool_call"; call: ToolCall }
  | {
      type: "done";
      finishReason: FinishReason;
      usage?: Usage;
      // The trace to store on the assistant turn for the next request.
      reasoning: string;
    };

export type StreamOptions = {
  signal?: AbortSignal;
  // Per-request output cap. Providers that support a token limit receive it.
  maxTokens?: number;
};

export type ProviderClient = {
  stream(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    options?: StreamOptions,
  ): AsyncIterable<ProviderEvent>;
};

export class ProviderError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ProviderError";
  }
}

// Tool arguments arrive as a JSON string. A malformed string is an error for
// this turn, not a reason to end the session.
export function parseToolArguments(
  name: string,
  raw: string,
): Record<string, unknown> {
  const text = raw.trim();

  // A tool with no parameters commonly streams an empty argument string.
  if (!text) return {};

  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ProviderError(
      `tool call "${name}" returned invalid JSON arguments`,
      { cause: error },
    );
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ProviderError(
      `tool call "${name}" arguments must be a JSON object`,
    );
  }

  return parsed as Record<string, unknown>;
}
