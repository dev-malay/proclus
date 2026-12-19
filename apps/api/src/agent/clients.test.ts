import { describe, expect, test } from "bun:test";
import {
  ClaudeProvider,
  translateMessages as translateClaudeMessages,
  translateTools as translateClaudeTools,
} from "./claude";
import { createProviderClient } from "./client";
import {
  OpenAICompatibleProvider,
  translateMessages as translateChatMessages,
  translateTools as translateChatTools,
} from "./openaiCompatible";
import { PROVIDER_IDS } from "./providers";
import type { ChatMessage, ProviderEvent, ToolDefinition } from "./types";

const READ_TOOL: ToolDefinition = {
  name: "read_file",
  description: "Read a file from the project.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Project-relative path" },
    },
    required: ["path"],
    additionalProperties: false,
  },
};

const CONTEXT: ChatMessage[] = [
  { role: "system", content: "You build apps." },
  { role: "user", content: "Read src/App.tsx" },
  {
    role: "assistant",
    content: {
      text: "Reading the file.",
      reasoning: "The user asked for the file.",
      toolCalls: [
        { id: "call_1", name: "read_file", arguments: { path: "src/App.tsx" } },
      ],
    },
  },
  {
    role: "tool",
    content: [{ id: "call_1", content: "export default 1;", ok: true }],
  },
];

type CapturedRequest = {
  url: string;
  body: any;
};

// A fake SSE transport that writes the payload in small, awkward chunks so the
// SDK parsers have to reassemble events split across reads.
function sseFetch(events: string[], chunkSize = 17) {
  const calls: CapturedRequest[] = [];
  const bytes = new TextEncoder().encode(events.join(""));
  const chunks: Uint8Array[] = [];

  for (let start = 0; start < bytes.length; start += chunkSize) {
    chunks.push(bytes.slice(start, start + chunkSize));
  }

  const fetchStub = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    calls.push({
      url: String(input),
      body:
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });

    return new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }) as unknown as typeof fetch;

  return { calls, fetch: fetchStub };
}

function chatChunk(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify({
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 0,
    model: "test-model",
    ...payload,
  })}\n\n`;
}

function claudeEvent(event: string, payload: Record<string, unknown>): string {
  return `event: ${event}\ndata: ${JSON.stringify({
    type: event,
    ...payload,
  })}\n\n`;
}

function claudeMessage(overrides: Record<string, unknown> = {}) {
  return {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-haiku-4-5",
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: {
      input_tokens: 12,
      output_tokens: 1,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
    ...overrides,
  };
}

function claudeDelta(
  stopReason: string,
  outputTokens = 5,
  overrides: Record<string, unknown> = {},
) {
  return claudeEvent("message_delta", {
    delta: {
      stop_reason: stopReason,
      stop_sequence: null,
      stop_details: null,
      container: null,
    },
    usage: {
      input_tokens: 12,
      output_tokens: outputTokens,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
    ...overrides,
  });
}

async function collect(
  events: AsyncIterable<ProviderEvent>,
): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

async function expectRejects(promise: Promise<unknown>, message: string) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(message);
    return;
  }

  throw new Error("expected the stream to reject");
}

describe("OpenAI-compatible provider", () => {
  test("sends translated messages, tools, and streaming options", async () => {
    const { calls, fetch } = sseFetch([
      chatChunk({
        choices: [
          { index: 0, delta: { content: "ok" }, finish_reason: "stop" },
        ],
      }),
      "data: [DONE]\n\n",
    ]);

    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.deepseek.com",
      apiKey: "sk-test",
      model: "deepseek-flash",
      echoReasoning: true,
      fetch,
    });

    await collect(provider.stream(CONTEXT, [READ_TOOL]));

    const call = calls[0];
    expect(call).toBeDefined();
    if (!call) return;

    expect(call.url).toBe("https://api.deepseek.com/chat/completions");
    expect(call.body).toMatchObject({
      model: "deepseek-flash",
      stream: true,
      stream_options: { include_usage: true },
    });
    expect(
      call.body.messages.map((message: { role: string }) => message.role),
    ).toEqual(["system", "user", "assistant", "tool"]);
    expect(call.body.messages[2]).toMatchObject({
      role: "assistant",
      content: "Reading the file.",
      reasoning_content: "The user asked for the file.",
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: {
            name: "read_file",
            arguments: '{"path":"src/App.tsx"}',
          },
        },
      ],
    });
    expect(call.body.messages[3]).toMatchObject({
      role: "tool",
      tool_call_id: "call_1",
      content: "export default 1;",
    });
    expect(call.body.tools).toEqual([
      {
        type: "function",
        function: {
          name: "read_file",
          description: "Read a file from the project.",
          parameters: READ_TOOL.parameters,
        },
      },
    ]);
  });

  test("sends an output cap and a reasoning effort when configured", async () => {
    const { calls, fetch } = sseFetch([
      chatChunk({
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
      }),
      "data: [DONE]\n\n"
    ]);

    const provider = new OpenAICompatibleProvider({
      baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
      apiKey: "test-key",
      model: "test-model",
      reasoningEffort: "minimal",
      fetch
    });

    await collect(provider.stream(CONTEXT, [], { maxTokens: 4096 }));

    expect(calls[0]?.body).toMatchObject({
      max_tokens: 4096,
      reasoning_effort: "minimal"
    });
  });

  test("uses max_completion_tokens when the provider needs it", async () => {
    const { calls, fetch } = sseFetch([
      chatChunk({
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
      }),
      "data: [DONE]\n\n"
    ]);

    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.openai.com/v1",
      apiKey: "sk-test",
      model: "gpt-test",
      maxTokensField: "max_completion_tokens",
      fetch
    });

    await collect(provider.stream(CONTEXT, [], { maxTokens: 2048 }));

    expect(calls[0]?.body).toMatchObject({ max_completion_tokens: 2048 });
    expect(calls[0]?.body).not.toHaveProperty("max_tokens");
  });

  test("sends a prompt cache key when configured", async () => {
    const { calls, fetch } = sseFetch([
      chatChunk({
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
      }),
      "data: [DONE]\n\n"
    ]);

    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.openai.com/v1",
      apiKey: "sk-test",
      model: "gpt-test",
      promptCacheKey: "proclus-builder",
      fetch
    });

    await collect(provider.stream(CONTEXT, []));

    expect(calls[0]?.body.prompt_cache_key).toBe("proclus-builder");
  });

  test("echoes reasoning only when the provider asks for it", () => {
    expect(translateChatMessages(CONTEXT, true)[2]).toHaveProperty(
      "reasoning_content",
      "The user asked for the file.",
    );
    expect(translateChatMessages(CONTEXT, false)[2]).not.toHaveProperty(
      "reasoning_content",
    );
  });

  test("keeps one tool result per message and omits empty tool lists", () => {
    const messages = translateChatMessages(CONTEXT, false);
    expect(messages).toHaveLength(4);

    const assistant = translateChatMessages(
      [
        {
          role: "assistant",
          content: { text: "Done.", reasoning: "", toolCalls: [] },
        },
      ],
      false,
    )[0];

    expect(assistant).toEqual({ role: "assistant", content: "Done." });
  });

  test("streams text, reasoning, usage, and the finish reason", async () => {
    const { calls, fetch } = sseFetch([
      chatChunk({
        choices: [
          {
            index: 0,
            delta: { role: "assistant", reasoning_content: "plan " },
            finish_reason: null,
          },
        ],
      }),
      chatChunk({
        choices: [
          {
            index: 0,
            delta: { reasoning_content: "the work" },
            finish_reason: null,
          },
        ],
      }),
      chatChunk({
        choices: [
          { index: 0, delta: { content: "Hello" }, finish_reason: null },
        ],
      }),
      chatChunk({
        choices: [
          { index: 0, delta: { content: " world" }, finish_reason: null },
        ],
      }),
      chatChunk({
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      }),
      chatChunk({
        choices: [],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 4,
          total_tokens: 14,
          prompt_cache_hit_tokens: 6,
        },
      }),
      "data: [DONE]\n\n",
    ]);

    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.openai.com/v1",
      apiKey: "sk-test",
      model: "test-model",
      fetch,
    });

    const events = await collect(provider.stream(CONTEXT, []));

    expect(calls[0]?.body.tools).toBeUndefined();
    expect(events.slice(0, 4)).toEqual([
      { type: "reasoning", delta: "plan " },
      { type: "reasoning", delta: "the work" },
      { type: "text", delta: "Hello" },
      { type: "text", delta: " world" },
    ]);

    const done = events[4];
    expect(done).toMatchObject({
      type: "done",
      finishReason: "stop",
      reasoning: "plan the work",
    });
    if (done?.type === "done") {
      expect(done.usage).toMatchObject({
        promptTokens: 10,
        completionTokens: 4,
        totalTokens: 14,
        cacheHitTokens: 6,
      });
    }
  });

  test("routes Gemini thought summaries to reasoning", async () => {
    const { fetch } = sseFetch([
      chatChunk({
        choices: [
          {
            index: 0,
            delta: {
              content: "<thought>checking the rules</thought>",
              extra_content: { google: { thought: true } },
            },
            finish_reason: null,
          },
        ],
      }),
      chatChunk({
        choices: [
          {
            index: 0,
            delta: { content: "</thought>App: done" },
            finish_reason: null,
          },
        ],
      }),
      chatChunk({
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      }),
      "data: [DONE]\n\n",
    ]);

    const provider = new OpenAICompatibleProvider({
      baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
      apiKey: "test-key",
      model: "test-model",
      fetch,
    });

    const events = await collect(provider.stream(CONTEXT, []));

    expect(events[0]).toEqual({
      type: "reasoning",
      delta: "<thought>checking the rules</thought>",
    });
    expect(events[1]).toEqual({ type: "text", delta: "App: done" });
    expect(events[2]).toMatchObject({
      type: "done",
      finishReason: "stop",
      reasoning: "<thought>checking the rules</thought>",
    });
  });

  test("assembles fragmented tool calls by index", async () => {
    const { fetch } = sseFetch([
      chatChunk({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_a",
                  type: "function",
                  function: { name: "read_file", arguments: '{"path":"a' },
                },
                {
                  index: 1,
                  id: "call_b",
                  type: "function",
                  function: { name: "read_file", arguments: "" },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      }),
      chatChunk({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, function: { arguments: '.tsx"}' } },
                { index: 1, function: { arguments: '{"path":"b.ts"}' } },
              ],
            },
            finish_reason: null,
          },
        ],
      }),
      chatChunk({
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      }),
      "data: [DONE]\n\n",
    ]);

    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.groq.com/openai/v1",
      apiKey: "gsk-test",
      model: "test-model",
      fetch,
    });

    const events = await collect(provider.stream(CONTEXT, [READ_TOOL]));

    expect(events.slice(0, 2)).toEqual([
      {
        type: "tool_call",
        call: { id: "call_a", name: "read_file", arguments: { path: "a.tsx" } },
      },
      {
        type: "tool_call",
        call: { id: "call_b", name: "read_file", arguments: { path: "b.ts" } },
      },
    ]);

    expect(events[2]).toMatchObject({
      type: "done",
      finishReason: "tool_calls",
      reasoning: "",
    });
  });

  test("captures a Gemini thought signature from a tool-call fragment", async () => {
    const providerData = {
      google: { thought_signature: "sig-abc" },
    };
    const { fetch } = sseFetch([
      chatChunk({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  type: "function",
                  extra_content: providerData,
                  function: { name: "read_file", arguments: '{"path":"a.ts"}' },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      }),
      chatChunk({
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      }),
      "data: [DONE]\n\n",
    ]);

    const provider = new OpenAICompatibleProvider({
      baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
      apiKey: "test-key",
      model: "test-model",
      fetch,
    });

    const events = await collect(provider.stream(CONTEXT, [READ_TOOL]));

    expect(events[0]).toEqual({
      type: "tool_call",
      call: {
        id: "call_1",
        name: "read_file",
        arguments: { path: "a.ts" },
        providerData,
      },
    });
  });

  test("captures every Gemini call when the index is omitted", async () => {
    const first = { google: { thought_signature: "sig-a" } };
    const second = { google: { thought_signature: "sig-b" } };
    const { fetch } = sseFetch([
      chatChunk({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  id: "call_a",
                  type: "function",
                  extra_content: first,
                  function: { name: "read_file", arguments: '{"path":"a.ts"}' }
                },
                {
                  id: "call_b",
                  type: "function",
                  extra_content: second,
                  function: { name: "read_file", arguments: '{"path":"b.ts"}' }
                }
              ]
            },
            finish_reason: null
          }
        ]
      }),
      chatChunk({
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
      }),
      "data: [DONE]\n\n"
    ]);

    const provider = new OpenAICompatibleProvider({
      baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
      apiKey: "test-key",
      model: "test-model",
      fetch
    });

    const events = await collect(provider.stream(CONTEXT, [READ_TOOL]));

    expect(events.slice(0, 2)).toEqual([
      {
        type: "tool_call",
        call: {
          id: "call_a",
          name: "read_file",
          arguments: { path: "a.ts" },
          providerData: first
        }
      },
      {
        type: "tool_call",
        call: {
          id: "call_b",
          name: "read_file",
          arguments: { path: "b.ts" },
          providerData: second
        }
      }
    ]);
  });

  test("replays provider data only on the calls that carry it", () => {
    const providerData = {
      google: { thought_signature: "sig-abc" },
    };

    const [turn] = translateChatMessages(
      [
        {
          role: "assistant",
          content: {
            text: "",
            reasoning: "",
            toolCalls: [
              {
                id: "call_1",
                name: "read_file",
                arguments: { path: "a.ts" },
                providerData,
              },
              {
                id: "call_2",
                name: "read_file",
                arguments: { path: "b.ts" },
              },
            ],
          },
        },
      ],
      false,
      true
    );

    expect(turn).toMatchObject({
      role: "assistant",
      tool_calls: [
        { id: "call_1", extra_content: providerData },
        { id: "call_2" },
      ],
    });
    expect(
      (turn as { tool_calls: Record<string, unknown>[] }).tool_calls[1],
    ).not.toHaveProperty("extra_content");
  });

  test("adds a placeholder signature when Gemini replays a call without one", () => {
    const [turn] = translateChatMessages(
      [
        {
          role: "assistant",
          content: {
            text: "",
            reasoning: "",
            toolCalls: [
              { id: "call_1", name: "read_file", arguments: { path: "a.ts" } },
              { id: "call_2", name: "read_file", arguments: { path: "b.ts" } }
            ]
          }
        }
      ],
      false,
      true
    );

    expect(turn).toMatchObject({
      role: "assistant",
      tool_calls: [
        {
          id: "call_1",
          extra_content: {
            google: { thought_signature: "skip_thought_signature_validator" }
          }
        },
        { id: "call_2" }
      ]
    });
    expect(
      (turn as { tool_calls: Record<string, unknown>[] }).tool_calls[1]
    ).not.toHaveProperty("extra_content");
  });

  test("drops provider data for providers that do not need it", () => {
    const providerData = {
      google: { thought_signature: "sig-abc" }
    };

    const [turn] = translateChatMessages(
      [
        {
          role: "assistant",
          content: {
            text: "",
            reasoning: "",
            toolCalls: [
              {
                id: "call_1",
                name: "read_file",
                arguments: { path: "a.ts" },
                providerData
              }
            ]
          }
        }
      ],
      false
    );

    expect(turn).toMatchObject({ role: "assistant" });
    expect(
      (turn as { tool_calls: Record<string, unknown>[] }).tool_calls[0]
    ).not.toHaveProperty("extra_content");
  });

  test("treats an empty argument string as no arguments", async () => {
    const { fetch } = sseFetch([
      chatChunk({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  type: "function",
                  function: { name: "list_files", arguments: "" },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      }),
      chatChunk({
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      }),
      "data: [DONE]\n\n",
    ]);

    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.deepseek.com",
      apiKey: "sk-test",
      model: "test-model",
      fetch,
    });

    const events = await collect(provider.stream(CONTEXT, []));
    expect(events[0]).toEqual({
      type: "tool_call",
      call: { id: "call_1", name: "list_files", arguments: {} },
    });
  });

  test("rejects malformed tool arguments", async () => {
    const { fetch } = sseFetch([
      chatChunk({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  type: "function",
                  function: { name: "read_file", arguments: "{bad" },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      }),
      chatChunk({
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      }),
      "data: [DONE]\n\n",
    ]);

    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.deepseek.com",
      apiKey: "sk-test",
      model: "test-model",
      fetch,
    });

    await expectRejects(
      collect(provider.stream(CONTEXT, [READ_TOOL])),
      'tool call "read_file" returned invalid JSON arguments',
    );
  });

  test("does not parse tool arguments when the output is truncated", async () => {
    const { fetch } = sseFetch([
      chatChunk({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  type: "function",
                  function: { name: "read_file", arguments: '{"path":"src/App' },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      }),
      chatChunk({
        choices: [{ index: 0, delta: {}, finish_reason: "length" }],
      }),
      "data: [DONE]\n\n",
    ]);

    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.deepseek.com",
      apiKey: "sk-test",
      model: "test-model",
      fetch,
    });

    const events = await collect(provider.stream(CONTEXT, [READ_TOOL]));
    expect(events).toEqual([
      {
        type: "done",
        finishReason: "length",
        usage: undefined,
        reasoning: "",
      },
    ]);
  });

  test("maps length and content filter endings", async () => {
    for (const [raw, expected] of [
      ["length", "length"],
      ["content_filter", "refusal"],
    ] as const) {
      const { fetch } = sseFetch([
        chatChunk({
          choices: [{ index: 0, delta: {}, finish_reason: raw }],
        }),
        "data: [DONE]\n\n",
      ]);

      const provider = new OpenAICompatibleProvider({
        baseURL: "https://api.deepseek.com",
        apiKey: "sk-test",
        model: "test-model",
        fetch,
      });

      const events = await collect(provider.stream(CONTEXT, []));
      expect(events[events.length - 1]).toMatchObject({
        type: "done",
        finishReason: expected,
      });
    }
  });
});

describe("Claude provider", () => {
  test("sends a top-level system prompt and input_schema tools", async () => {
    const { calls, fetch } = sseFetch([
      claudeEvent("message_start", { message: claudeMessage() }),
      claudeDelta("end_turn"),
      claudeEvent("message_stop", {}),
    ]);

    const provider = new ClaudeProvider({
      apiKey: "sk-ant-test",
      model: "claude-haiku-4-5",
      fetch,
    });

    await collect(provider.stream(CONTEXT, [READ_TOOL]));

    const call = calls[0];
    expect(call).toBeDefined();
    if (!call) return;

    expect(call.url).toContain("/v1/messages");
    expect(call.body).toMatchObject({
      model: "claude-haiku-4-5",
      max_tokens: 16_000,
      stream: true
    });
    expect(call.body.system).toEqual([
      {
        type: "text",
        text: "You build apps.",
        cache_control: { type: "ephemeral" }
      }
    ]);
    expect(call.body.messages).toHaveLength(3);
    expect(call.body.messages[0]).toEqual({
      role: "user",
      content: "Read src/App.tsx",
    });
    expect(call.body.messages[1].content).toEqual([
      { type: "text", text: "Reading the file." },
      {
        type: "tool_use",
        id: "call_1",
        name: "read_file",
        input: { path: "src/App.tsx" },
      },
    ]);
    expect(call.body.messages[2].content).toEqual([
      {
        type: "tool_result",
        tool_use_id: "call_1",
        content: "export default 1;",
      },
    ]);
    expect(call.body.tools).toEqual([
      {
        name: "read_file",
        description: "Read a file from the project.",
        input_schema: READ_TOOL.parameters,
        cache_control: { type: "ephemeral" }
      }
    ]);
  });

  test("accepts a lower output cap", async () => {
    const { calls, fetch } = sseFetch([
      claudeEvent("message_start", { message: claudeMessage() }),
      claudeDelta("end_turn"),
      claudeEvent("message_stop", {})
    ]);

    const provider = new ClaudeProvider({
      apiKey: "sk-ant-test",
      model: "claude-haiku-4-5",
      fetch
    });

    await collect(provider.stream(CONTEXT, [], { maxTokens: 4096 }));

    expect(calls[0]?.body).toMatchObject({ max_tokens: 4096 });
  });

  test("streams text, thinking, tool calls, usage, and replayable reasoning", async () => {
    const { fetch } = sseFetch([
      claudeEvent("message_start", { message: claudeMessage() }),
      claudeEvent("content_block_start", {
        index: 0,
        content_block: { type: "thinking", thinking: "", signature: "" },
      }),
      claudeEvent("content_block_delta", {
        index: 0,
        delta: { type: "thinking_delta", thinking: "look " },
      }),
      claudeEvent("content_block_delta", {
        index: 0,
        delta: { type: "thinking_delta", thinking: "first" },
      }),
      claudeEvent("content_block_delta", {
        index: 0,
        delta: { type: "signature_delta", signature: "sig-1" },
      }),
      claudeEvent("content_block_stop", { index: 0 }),
      claudeEvent("content_block_start", {
        index: 1,
        content_block: { type: "text", text: "" },
      }),
      claudeEvent("content_block_delta", {
        index: 1,
        delta: { type: "text_delta", text: "Reading." },
      }),
      claudeEvent("content_block_stop", { index: 1 }),
      claudeEvent("content_block_start", {
        index: 2,
        content_block: {
          type: "tool_use",
          id: "toolu_1",
          name: "read_file",
          input: {},
        },
      }),
      claudeEvent("content_block_delta", {
        index: 2,
        delta: { type: "input_json_delta", partial_json: '{"path":' },
      }),
      claudeEvent("content_block_delta", {
        index: 2,
        delta: { type: "input_json_delta", partial_json: '"src/App.tsx"}' },
      }),
      claudeEvent("content_block_stop", { index: 2 }),
      claudeDelta("tool_use", 9, {
        usage: {
          input_tokens: 12,
          output_tokens: 9,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 4,
        },
      }),
      claudeEvent("message_stop", {}),
    ]);

    const provider = new ClaudeProvider({
      apiKey: "sk-ant-test",
      model: "claude-haiku-4-5",
      fetch,
    });

    const events = await collect(provider.stream(CONTEXT, [READ_TOOL]));

    expect(events.slice(0, 4)).toEqual([
      { type: "reasoning", delta: "look " },
      { type: "reasoning", delta: "first" },
      { type: "text", delta: "Reading." },
      {
        type: "tool_call",
        call: {
          id: "toolu_1",
          name: "read_file",
          arguments: { path: "src/App.tsx" },
        },
      },
    ]);

    const done = events[4];
    expect(done).toMatchObject({
      type: "done",
      finishReason: "tool_calls",
      reasoning: JSON.stringify([
        { type: "thinking", thinking: "look first", signature: "sig-1" },
      ]),
    });
    if (done?.type === "done") {
      expect(done.usage).toMatchObject({
        promptTokens: 12,
        completionTokens: 9,
        totalTokens: 21,
        cacheHitTokens: 4,
      });
    }
  });

  test("round-trips thinking blocks and drops foreign reasoning", () => {
    const thinking = [
      { type: "thinking", thinking: "hmm", signature: "sig-abc" },
      {
        type: "redacted_thinking",
        data: "opaque",
      },
    ];

    const context: ChatMessage[] = [
      {
        role: "assistant",
        content: { text: "ok", reasoning: JSON.stringify(thinking), toolCalls: [] },
      },
      {
        role: "assistant",
        content: {
          text: "ok",
          reasoning: "a reasoning trace from another provider",
          toolCalls: [],
        },
      },
    ];

    const { messages } = translateClaudeMessages(context);
    expect(messages[0]?.content as unknown[]).toEqual([
      ...thinking,
      { type: "text", text: "ok" },
    ]);
    expect(
      (messages[1]?.content as { type: string }[]).some(
        (block) => block.type === "thinking",
      ),
    ).toBe(false);
  });

  test("marks failed tool results as errors", () => {
    const { messages } = translateClaudeMessages([
      {
        role: "tool",
        content: [{ id: "call_1", content: "boom", ok: false }],
      },
    ]);

    expect(messages[0]?.content).toEqual([
      {
        type: "tool_result",
        tool_use_id: "call_1",
        content: "boom",
        is_error: true,
      },
    ]);
  });

  test("does not parse tool arguments when the output is truncated", async () => {
    const { fetch } = sseFetch([
      claudeEvent("message_start", { message: claudeMessage() }),
      claudeEvent("content_block_start", {
        index: 0,
        content_block: {
          type: "tool_use",
          id: "toolu_1",
          name: "read_file",
          input: {},
        },
      }),
      claudeEvent("content_block_delta", {
        index: 0,
        delta: { type: "input_json_delta", partial_json: '{"path":"src/App' },
      }),
      claudeEvent("content_block_stop", { index: 0 }),
      claudeDelta("max_tokens"),
      claudeEvent("message_stop", {}),
    ]);

    const provider = new ClaudeProvider({
      apiKey: "sk-ant-test",
      model: "claude-haiku-4-5",
      fetch,
    });

    const events = await collect(provider.stream(CONTEXT, [READ_TOOL]));
    expect(events).toEqual([
      {
        type: "done",
        finishReason: "length",
        usage: {
          promptTokens: 12,
          completionTokens: 5,
          totalTokens: 17,
          cacheHitTokens: undefined,
          cacheMissTokens: undefined,
        },
        reasoning: "",
      },
    ]);
  });

  test("maps stop reasons to the shared finish reasons", async () => {
    for (const [raw, expected] of [
      ["max_tokens", "length"],
      ["refusal", "refusal"],
      ["end_turn", "stop"],
    ] as const) {
      const { fetch } = sseFetch([
        claudeEvent("message_start", { message: claudeMessage() }),
        claudeDelta(raw),
        claudeEvent("message_stop", {}),
      ]);

      const provider = new ClaudeProvider({
        apiKey: "sk-ant-test",
        model: "claude-haiku-4-5",
        fetch,
      });

      const events = await collect(provider.stream(CONTEXT, []));
      expect(events[events.length - 1]).toMatchObject({
        type: "done",
        finishReason: expected,
      });
    }
  });

  test("rejects malformed tool arguments", async () => {
    const { fetch } = sseFetch([
      claudeEvent("message_start", { message: claudeMessage() }),
      claudeEvent("content_block_start", {
        index: 0,
        content_block: {
          type: "tool_use",
          id: "toolu_1",
          name: "read_file",
          input: {},
        },
      }),
      claudeEvent("content_block_delta", {
        index: 0,
        delta: { type: "input_json_delta", partial_json: "{bad" },
      }),
      claudeEvent("content_block_stop", { index: 0 }),
      claudeDelta("tool_use"),
      claudeEvent("message_stop", {}),
    ]);

    const provider = new ClaudeProvider({
      apiKey: "sk-ant-test",
      model: "claude-haiku-4-5",
      fetch,
    });

    await expectRejects(
      collect(provider.stream(CONTEXT, [READ_TOOL])),
      'tool call "read_file" returned invalid JSON arguments',
    );
  });
});

describe("provider factory", () => {
  test("builds the client that matches each catalog protocol", () => {
    for (const id of PROVIDER_IDS) {
      const client = createProviderClient({
        provider: id,
        model: "test-model",
        apiKey: "test-key",
      });

      if (id === "claude") {
        expect(client).toBeInstanceOf(ClaudeProvider);
      } else {
        expect(client).toBeInstanceOf(OpenAICompatibleProvider);
      }
    }
  });
});
