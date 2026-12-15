import { describe, expect, test } from "bun:test"
import {
  ProviderCooldowns,
  ProviderRunner,
  abortableSleep,
  estimateRequestTokens,
  parseMessageDelay,
  parseRetryAfter,
  type SleepFunction
} from "./providerRunner"
import type { AgentCandidate, AgentConfig } from "./providers"
import type {
  ChatMessage,
  ProviderClient,
  ProviderEvent,
  StreamOptions,
  ToolDefinition
} from "./types"

const MESSAGES: ChatMessage[] = [{ role: "user", content: "build a todo app" }]
const TOOLS: ToolDefinition[] = []

type FakeAttempt = {
  error?: unknown
  events?: ProviderEvent[]
}

function fakeClient(attempts: FakeAttempt[]): {
  client: ProviderClient
  calls: () => number
} {
  let index = 0

  return {
    calls: () => index,
    client: {
      stream: async function* () {
        const attempt = attempts[index] ?? attempts.at(-1)
        index += 1

        if (!attempt) return
        if (attempt.error) throw attempt.error

        for (const event of attempt.events ?? []) yield event
      }
    }
  }
}

function httpError(status: number, retryAfter?: string): Error {
  const headers = new Headers()

  if (retryAfter !== undefined) headers.set("retry-after", retryAfter)

  return Object.assign(new Error(`HTTP ${status}`), { status, headers })
}

function done(text = "ok"): ProviderEvent[] {
  return [
    { type: "text", delta: text },
    {
      type: "done",
      finishReason: "stop",
      reasoning: "",
      usage: {
        promptTokens: 10,
        completionTokens: 2,
        totalTokens: 12
      }
    }
  ]
}

async function collect(
  events: AsyncIterable<ProviderEvent>
): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = []
  for await (const event of events) out.push(event)
  return out
}

function candidate(
  provider: AgentCandidate["provider"],
  apiKey: string,
  model = "test-model",
  maxRequestTokens?: number
): AgentCandidate {
  const value: AgentCandidate = { provider, model, apiKey }

  if (maxRequestTokens !== undefined) {
    value.maxRequestTokens = maxRequestTokens
  }

  return value
}

function factory(clients: Record<string, ProviderClient>) {
  return (config: AgentConfig): ProviderClient => {
    const client = clients[config.apiKey]

    if (!client) throw new Error(`no client for ${config.apiKey}`)
    return client
  }
}

function recordingSleep(): { sleep: SleepFunction; delays: number[] } {
  const delays: number[] = []

  return {
    delays,
    sleep: async (ms) => {
      delays.push(ms)
    }
  }
}

describe("ProviderRunner", () => {
  test("retries a 429 with backoff and keeps the same request", async () => {
    const first = fakeClient([
      { error: httpError(429) },
      { events: done("recovered") }
    ])
    const { sleep, delays } = recordingSleep()
    const runner = new ProviderRunner({
      candidates: [candidate("gemini", "key-1")],
      createClient: () => first.client,
      cooldowns: new ProviderCooldowns(() => 0),
      sleep,
      log: () => {}
    })

    const events = await collect(runner.stream(MESSAGES, TOOLS))

    expect(first.calls()).toBe(2)
    expect(delays).toEqual([1_000])
    expect(events.at(-1)).toMatchObject({ type: "done" })
  })

  test("honors a Retry-After header before the next attempt", async () => {
    const first = fakeClient([
      { error: httpError(429, "3") },
      { events: done("recovered") }
    ])
    const { sleep, delays } = recordingSleep()
    const runner = new ProviderRunner({
      candidates: [candidate("gemini", "key-1")],
      createClient: () => first.client,
      cooldowns: new ProviderCooldowns(() => 0),
      sleep,
      log: () => {}
    })

    await collect(runner.stream(MESSAGES, TOOLS))

    expect(delays).toEqual([3_000])
  })

  test("backs off exponentially for repeated 503 responses", async () => {
    const first = fakeClient([
      { error: httpError(503) },
      { error: httpError(503) },
      { events: done("recovered") }
    ])
    const { sleep, delays } = recordingSleep()
    const runner = new ProviderRunner({
      candidates: [candidate("gemini", "key-1")],
      createClient: () => first.client,
      cooldowns: new ProviderCooldowns(() => 0),
      sleep,
      log: () => {}
    })

    await collect(runner.stream(MESSAGES, TOOLS))

    expect(first.calls()).toBe(3)
    expect(delays).toEqual([1_000, 2_000])
  })

  test("does not retry or fall back on a client error", async () => {
    const first = fakeClient([{ error: httpError(400) }])
    const second = fakeClient([{ events: done("second") }])
    const runner = new ProviderRunner({
      candidates: [candidate("gemini", "key-1"), candidate("groq", "key-2")],
      createClient: factory({
        "key-1": first.client,
        "key-2": second.client
      }),
      cooldowns: new ProviderCooldowns(() => 0),
      sleep: async () => {},
      log: () => {}
    })

    await expect(collect(runner.stream(MESSAGES, TOOLS))).rejects.toThrow(
      "HTTP 400"
    )
    expect(first.calls()).toBe(1)
    expect(second.calls()).toBe(0)
  })

  test("falls back to the next key after retries run out", async () => {
    const first = fakeClient([{ error: httpError(429) }])
    const second = fakeClient([{ events: done("second") }])
    const { sleep, delays } = recordingSleep()
    const runner = new ProviderRunner({
      candidates: [
        candidate("gemini", "key-1"),
        candidate("gemini", "key-2")
      ],
      createClient: factory({
        "key-1": first.client,
        "key-2": second.client
      }),
      cooldowns: new ProviderCooldowns(() => 0),
      sleep,
      log: () => {}
    })

    const events = await collect(runner.stream(MESSAGES, TOOLS))

    expect(first.calls()).toBe(3)
    expect(second.calls()).toBe(1)
    expect(delays).toEqual([1_000, 2_000])
    expect(events.at(-1)).toMatchObject({ type: "done" })
  })

  test("passes the compact request to a fallback", async () => {
    const first = fakeClient([{ error: httpError(429) }])
    let received: ChatMessage[] | undefined
    let receivedOptions: StreamOptions | undefined
    const second: ProviderClient = {
      stream: async function* (messages, _tools, options) {
        received = messages
        receivedOptions = options
        for (const event of done("second")) yield event
      }
    }
    const runner = new ProviderRunner({
      candidates: [
        candidate("gemini", "key-1"),
        candidate("gemini", "key-2")
      ],
      createClient: factory({
        "key-1": first.client,
        "key-2": second
      }),
      cooldowns: new ProviderCooldowns(() => 0),
      sleep: async () => {},
      log: () => {}
    })
    const compact: ChatMessage[] = [
      { role: "system", content: "compact project context" },
      { role: "user", content: "add a button" }
    ]
    const options: StreamOptions = { maxTokens: 1_234 }

    await collect(runner.stream(compact, TOOLS, options))

    expect(received).toBe(compact)
    expect(receivedOptions?.maxTokens).toBe(1_234)
  })

  test("skips a cooled key on later requests", async () => {
    const first = fakeClient([{ error: httpError(429) }])
    const second = fakeClient([{ events: done("second") }])
    const cooldowns = new ProviderCooldowns(() => 0)
    const runner = new ProviderRunner({
      candidates: [
        candidate("gemini", "key-1"),
        candidate("gemini", "key-2")
      ],
      createClient: factory({
        "key-1": first.client,
        "key-2": second.client
      }),
      cooldowns,
      sleep: async () => {},
      log: () => {}
    })

    await collect(runner.stream(MESSAGES, TOOLS))
    await collect(runner.stream(MESSAGES, TOOLS))

    expect(first.calls()).toBe(3)
    expect(second.calls()).toBe(2)
  })

  test("cools a rejected key without retrying it", async () => {
    const first = fakeClient([{ error: httpError(401) }])
    const second = fakeClient([{ events: done("second") }])
    const runner = new ProviderRunner({
      candidates: [
        candidate("gemini", "key-1"),
        candidate("gemini", "key-2")
      ],
      createClient: factory({
        "key-1": first.client,
        "key-2": second.client
      }),
      cooldowns: new ProviderCooldowns(() => 0),
      sleep: async () => {},
      log: () => {}
    })

    await collect(runner.stream(MESSAGES, TOOLS))

    expect(first.calls()).toBe(1)
    expect(second.calls()).toBe(1)
  })

  test("falls back when a model is unavailable", async () => {
    const first = fakeClient([{ error: httpError(404) }])
    const second = fakeClient([{ events: done("second") }])
    const runner = new ProviderRunner({
      candidates: [
        candidate("gemini", "key-1", "retired-model"),
        candidate("groq", "key-2")
      ],
      createClient: factory({
        "key-1": first.client,
        "key-2": second.client
      }),
      cooldowns: new ProviderCooldowns(() => 0),
      sleep: async () => {},
      log: () => {}
    })

    await collect(runner.stream(MESSAGES, TOOLS))

    expect(first.calls()).toBe(1)
    expect(second.calls()).toBe(1)
  })

  test("skips a capped provider when the request does not fit", async () => {
    const groq = fakeClient([{ events: done("groq") }])
    const gemini = fakeClient([{ events: done("gemini") }])
    const huge: ChatMessage[] = [{ role: "user", content: "x".repeat(40_000) }]
    const runner = new ProviderRunner({
      candidates: [
        candidate("groq", "groq-key", "openai/gpt-oss-120b", 8_000),
        candidate("gemini", "gemini-key")
      ],
      createClient: factory({
        "groq-key": groq.client,
        "gemini-key": gemini.client
      }),
      cooldowns: new ProviderCooldowns(() => 0),
      sleep: async () => {},
      log: () => {}
    })

    await collect(runner.stream(huge, TOOLS, { maxTokens: 4_000 }))

    expect(groq.calls()).toBe(0)
    expect(gemini.calls()).toBe(1)
  })

  test("uses a capped provider when the request fits", async () => {
    const groq = fakeClient([{ events: done("groq") }])
    const gemini = fakeClient([{ events: done("gemini") }])
    const runner = new ProviderRunner({
      candidates: [
        candidate("groq", "groq-key", "openai/gpt-oss-120b", 8_000),
        candidate("gemini", "gemini-key")
      ],
      createClient: factory({
        "groq-key": groq.client,
        "gemini-key": gemini.client
      }),
      cooldowns: new ProviderCooldowns(() => 0),
      sleep: async () => {},
      log: () => {}
    })

    await collect(runner.stream(MESSAGES, TOOLS, { maxTokens: 1_000 }))

    expect(groq.calls()).toBe(1)
    expect(gemini.calls()).toBe(0)
  })

  test("reduces the output budget so a capped provider still fits", async () => {
    const gemini = fakeClient([{ error: httpError(503) }])
    let received: StreamOptions | undefined
    const groq: ProviderClient = {
      stream: async function* (_messages, _tools, options) {
        received = options
        for (const event of done("groq")) yield event
      }
    }
    const large: ChatMessage[] = [{ role: "user", content: "x".repeat(20_000) }]
    const input = estimateRequestTokens(large, TOOLS)
    const runner = new ProviderRunner({
      candidates: [
        candidate("gemini", "gemini-key"),
        candidate("groq", "groq-key", "openai/gpt-oss-120b", 8_000)
      ],
      createClient: factory({
        "gemini-key": gemini.client,
        "groq-key": groq
      }),
      cooldowns: new ProviderCooldowns(() => 0),
      maxAttempts: 1,
      sleep: async () => {},
      log: () => {}
    })

    const events = await collect(
      runner.stream(large, TOOLS, { maxTokens: 6_000 })
    )

    expect(received?.maxTokens).toBe(8_000 - input)
    expect(received?.maxTokens).toBeLessThan(6_000)
    expect(events.at(-1)).toMatchObject({ type: "done" })
  })

  test("times out a silent provider and falls back", async () => {
    let silentCalls = 0
    const silent: ProviderClient = {
      stream: async function* (_messages, _tools, options) {
        silentCalls += 1
        await new Promise<void>((_resolve, reject) => {
          options?.signal?.addEventListener(
            "abort",
            () => reject(new Error("aborted")),
            { once: true }
          )
        })
      }
    }
    const second = fakeClient([{ events: done("fallback") }])
    const runner = new ProviderRunner({
      candidates: [
        candidate("gemini", "key-1"),
        candidate("groq", "key-2")
      ],
      createClient: factory({
        "key-1": silent,
        "key-2": second.client
      }),
      cooldowns: new ProviderCooldowns(() => 0),
      streamIdleTimeoutMs: 10,
      sleep: async () => {},
      log: () => {}
    })

    const events = await collect(runner.stream(MESSAGES, TOOLS))

    expect(silentCalls).toBe(1)
    expect(second.calls()).toBe(1)
    expect(events.at(-1)).toMatchObject({ type: "done" })
  })

  test("does not fall back after a stream stalls mid-reply", async () => {
    const stalling: ProviderClient = {
      stream: async function* (_messages, _tools, options) {
        yield { type: "text", delta: "partial" }
        await new Promise<void>((_resolve, reject) => {
          options?.signal?.addEventListener(
            "abort",
            () => reject(new Error("aborted")),
            { once: true }
          )
        })
      }
    }
    const second = fakeClient([{ events: done("fallback") }])
    const runner = new ProviderRunner({
      candidates: [
        candidate("gemini", "key-1"),
        candidate("groq", "key-2")
      ],
      createClient: factory({
        "key-1": stalling,
        "key-2": second.client
      }),
      cooldowns: new ProviderCooldowns(() => 0),
      streamIdleTimeoutMs: 10,
      sleep: async () => {},
      log: () => {}
    })

    const events: ProviderEvent[] = []

    await expect(
      (async () => {
        for await (const event of runner.stream(MESSAGES, TOOLS)) {
          events.push(event)
        }
      })()
    ).rejects.toThrow("stalled after streaming started")

    expect(events).toEqual([{ type: "text", delta: "partial" }])
    expect(second.calls()).toBe(0)
  })

  test("waits out a short cooldown instead of failing the request", async () => {
    const first = fakeClient([
      { error: httpError(429, "60") },
      { events: done("recovered") }
    ])
    let now = 0
    const delays: number[] = []
    const cooldowns = new ProviderCooldowns(() => now)
    const runner = new ProviderRunner({
      candidates: [candidate("gemini", "key-1")],
      createClient: () => first.client,
      cooldowns,
      now: () => now,
      sleep: async (ms) => {
        delays.push(ms)
        now += ms
      },
      log: () => {}
    })

    const events = await collect(runner.stream(MESSAGES, TOOLS))

    expect(first.calls()).toBe(2)
    expect(delays).toEqual([60_000])
    expect(events.at(-1)).toMatchObject({ type: "done" })
  })

  test("does not wait when the cooldown is longer than its budget", async () => {
    const first = fakeClient([{ error: httpError(429, "60") }])
    const runner = new ProviderRunner({
      candidates: [candidate("gemini", "key-1")],
      createClient: () => first.client,
      cooldowns: new ProviderCooldowns(() => 0),
      maxCooldownWaitMs: 1_000,
      sleep: async () => {},
      log: () => {}
    })

    await expect(collect(runner.stream(MESSAGES, TOOLS))).rejects.toThrow(
      "all providers failed"
    )
    expect(first.calls()).toBe(1)
  })

  test("reports a partial stream without replaying it", async () => {
    let firstCalls = 0
    const first: ProviderClient = {
      stream: async function* () {
        firstCalls += 1
        yield { type: "text", delta: "partial" }
        throw httpError(503)
      }
    }
    const second = fakeClient([{ events: done("second") }])
    const runner = new ProviderRunner({
      candidates: [
        candidate("gemini", "key-1"),
        candidate("gemini", "key-2")
      ],
      createClient: factory({
        "key-1": first,
        "key-2": second.client
      }),
      cooldowns: new ProviderCooldowns(() => 0),
      sleep: async () => {},
      log: () => {}
    })

    const events: ProviderEvent[] = []

    await expect(
      (async () => {
        for await (const event of runner.stream(MESSAGES, TOOLS)) {
          events.push(event)
        }
      })()
    ).rejects.toThrow("failed after streaming started")

    expect(events).toEqual([{ type: "text", delta: "partial" }])
    expect(firstCalls).toBe(1)
    expect(second.calls()).toBe(0)
  })
})

describe("Retry-After parsing", () => {
  test("accepts seconds and HTTP dates", () => {
    expect(parseRetryAfter("2", 0)).toBe(2_000)
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4_000)).toBe(6_000)
    expect(parseRetryAfter("not a date", 0)).toBeUndefined()
    expect(parseRetryAfter(null, 0)).toBeUndefined()
  })

  test("reads a retry delay from the error message", () => {
    expect(
      parseMessageDelay("Please try again in 2.52s. Need more tokens?")
    ).toBe(2_520)
    expect(parseMessageDelay("please try again in 750ms")).toBe(750)
    expect(parseMessageDelay("please try again later")).toBeUndefined()
  })
})

describe("abortableSleep", () => {
  test("stops a backoff wait when the build is aborted", async () => {
    const controller = new AbortController()
    const pending = abortableSleep(60_000, controller.signal)

    controller.abort()

    await expect(pending).rejects.toThrow()
  })
})
