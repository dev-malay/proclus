import { afterAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  AgentBudgetError,
  AgentBusyError,
  AgentError,
  AgentRunner,
  compactMessages,
  runAgent
} from "./agent"
import { FILE_TOOLS } from "./fileTools"
import type {
  ChatMessage,
  ProviderClient,
  ProviderEvent,
  StreamOptions,
  ToolDefinition,
  Usage
} from "./types"
import type { WorkspaceValidator } from "./validation"
import { WorkspaceManager } from "./workspace"

const roots: string[] = []

async function setup() {
  const base = await mkdtemp(path.join(tmpdir(), "proclus-agent-"))
  roots.push(base)

  const template = path.join(base, "template")
  await mkdir(path.join(template, "src"), { recursive: true })
  await writeFile(path.join(template, "package.json"), '{"name":"demo"}\n')
  await writeFile(path.join(template, "src", "App.tsx"), "export default function App() { return null }\n")

  const manager = new WorkspaceManager({
    rootDir: path.join(base, "workspaces"),
    templateDir: template
  })
  const projectId = "project-1"
  const dir = await manager.ensure(projectId)

  return { manager, projectId, dir }
}

type Script = {
  turns: ProviderEvent[][]
  calls: ChatMessage[][]
  tools: ToolDefinition[][]
  options: StreamOptions[]
}

// A tiny stand-in for a real model. Each call consumes one scripted turn and
// records what the loop sent, which is enough to test the wiring without a key.
function scriptedProvider(script: Script): ProviderClient {
  return {
    async *stream(messages, tools, options) {
      script.calls.push(structuredClone(messages))
      script.tools.push(structuredClone(tools))
      script.options.push({ ...options })

      const turn = script.turns.shift()
      if (!turn) throw new Error("script ran out of turns")

      for (const event of turn) yield event
    }
  }
}

function newScript(turns: ProviderEvent[][]): Script {
  return { turns, calls: [], tools: [], options: [] }
}

afterAll(async () => {
  await Promise.all(
    roots.map((root) => rm(root, { recursive: true, force: true }))
  )
})

describe("runAgent", () => {
  test("returns a plain answer and records the turn", async () => {
    const { manager, projectId } = await setup()
    const script = newScript([
      [
        { type: "text", delta: "Hello" },
        { type: "text", delta: " there" },
        { type: "done", finishReason: "stop", reasoning: "" }
      ]
    ])
    const events: string[] = []

    const result = await runAgent(projectId, "say hi", {
      manager,
      provider: scriptedProvider(script),
      onEvent: (event) => {
        events.push(event.type)
      }
    })

    expect(result.text).toBe("Hello there")
    expect(result.finishReason).toBe("stop")
    expect(result.steps).toBe(1)
    expect(result.messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant"
    ])
    expect(result.messages[1]).toEqual({ role: "user", content: "say hi" })
    expect(result.messages[2]).toEqual({
      role: "assistant",
      content: "Hello there"
    })
    expect(events).toEqual(["text", "text", "done"])
    expect(script.tools[0]?.map((tool) => tool.name)).toEqual(
      FILE_TOOLS.map((tool) => tool.name)
    )
  })

  test("runs a tool then finishes with a second model turn", async () => {
    const { manager, projectId, dir } = await setup()
    const script = newScript([
      [
        { type: "text", delta: "Writing the app" },
        {
          type: "tool_call",
          call: {
            id: "call_1",
            name: "write_file",
            arguments: {
              path: "src/App.tsx",
              content: "export default function App() { return <p>hi</p> }\n"
            }
          }
        },
        {
          type: "done",
          finishReason: "tool_calls",
          reasoning: "plan the files",
          usage: {
            promptTokens: 10,
            completionTokens: 5,
            totalTokens: 15
          }
        }
      ],
      [
        { type: "text", delta: "Done" },
        {
          type: "done",
          finishReason: "stop",
          reasoning: "",
          usage: {
            promptTokens: 20,
            completionTokens: 2,
            totalTokens: 22
          }
        }
      ]
    ])
    const events: string[] = []

    const result = await runAgent(projectId, "build it", {
      manager,
      provider: scriptedProvider(script),
      onEvent: (event) => {
        events.push(
          event.type === "tool_start"
            ? `${event.type}:${event.name}:${event.target ?? ""}`
            : event.type
        )
      }
    })

    expect(result.text).toBe("Done")
    expect(result.steps).toBe(2)
    expect(result.usage).toEqual({
      promptTokens: 30,
      completionTokens: 7,
      totalTokens: 37
    })
    expect(await readFile(path.join(dir, "src", "App.tsx"), "utf8")).toBe(
      "export default function App() { return <p>hi</p> }\n"
    )
    expect(events).toEqual([
      "text",
      "tool_start:write_file:src/App.tsx",
      "tool_result",
      "text",
      "done"
    ])

    const assistant = script.calls[1]?.[2]
    expect(assistant?.role).toBe("assistant")
    if (assistant?.role !== "assistant" || typeof assistant.content === "string") {
      throw new Error("expected a structured assistant turn")
    }
    expect(assistant.content.text).toBe("Writing the app")
    expect(assistant.content.reasoning).toBe("plan the files")
    expect(assistant.content.toolCalls[0]?.name).toBe("write_file")

    const toolTurn = script.calls[1]?.[3]
    expect(toolTurn?.role).toBe("tool")
    if (toolTurn?.role !== "tool") throw new Error("expected a tool turn")
    expect(toolTurn.content[0]?.ok).toBe(true)
  })

  test("plans first on a new build and continues with batch writes", async () => {
    const { manager, projectId, dir } = await setup()
    const plan = "Plan:\n- src/App.tsx\n- src/index.css"
    const script = newScript([
      [
        { type: "text", delta: plan },
        { type: "done", finishReason: "stop", reasoning: "plan" }
      ],
      [
        {
          type: "tool_call",
          call: {
            id: "call_1",
            name: "write_files",
            arguments: {
              files: [
                {
                  path: "src/App.tsx",
                  content: "export default function App() { return <main /> }\n"
                },
                {
                  path: "src/index.css",
                  content: "main { min-height: 100vh; }\n"
                }
              ]
            }
          }
        },
        { type: "done", finishReason: "tool_calls", reasoning: "" }
      ],
      [
        {
          type: "text",
          delta: "App: A minimal app.\nCompleted:\n- Built the app\nIssues:\n- None"
        },
        { type: "done", finishReason: "stop", reasoning: "" }
      ]
    ])

    const result = await runAgent(projectId, "build a minimal app", {
      manager,
      provider: scriptedProvider(script),
      mode: "new"
    })

    expect(result.steps).toBe(3)
    expect(script.calls).toHaveLength(3)

    const system = script.calls[0]?.[0]
    if (system?.role !== "system") throw new Error("expected a system turn")
    expect(system.content).toContain("new app")
    expect(system.content).toContain("write_files")
    expect(system.content).toContain("src/types.ts")
    expect(system.content).toContain("className")
    expect(system.content).toContain("tracking")
    expect(system.content).toContain("src/main.tsx")

    const secondCall = script.calls[1]
    expect(secondCall?.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user"
    ])
    expect(secondCall?.[2]).toEqual({ role: "assistant", content: plan })
    expect(secondCall?.[3]).toMatchObject({
      role: "user",
      content: expect.stringContaining("Implement the plan now")
    })

    expect(await readFile(path.join(dir, "src", "App.tsx"), "utf8")).toBe(
      "export default function App() { return <main /> }\n"
    )
    expect(await readFile(path.join(dir, "src", "index.css"), "utf8")).toBe(
      "main { min-height: 100vh; }\n"
    )
  })

  test("validates after a write batch and feeds errors back", async () => {
    const { manager, projectId } = await setup()
    const summary = "App: A small app.\nCompleted:\n- Wrote a file\nIssues:\n- None"
    const script = newScript([
      [
        {
          type: "tool_call",
          call: {
            id: "call_1",
            name: "write_file",
            arguments: {
              path: "src/App.tsx",
              content:
                "export default function App() { return <main style={{ tracking: 1 }} /> }\n"
            }
          }
        },
        { type: "done", finishReason: "tool_calls", reasoning: "" }
      ],
      [
        { type: "text", delta: summary },
        { type: "done", finishReason: "stop", reasoning: "" }
      ]
    ])
    let calls = 0
    const validate: WorkspaceValidator = async () => {
      calls += 1
      return {
        ok: false,
        errors: [
          {
            file: "src/App.tsx",
            line: 1,
            column: 42,
            code: "TS2339",
            message: "Property 'tracking' does not exist."
          }
        ],
        output: "src/App.tsx(1,42): error TS2339"
      }
    }

    const result = await runAgent(projectId, "build it", {
      manager,
      provider: scriptedProvider(script),
      validate
    })

    expect(calls).toBe(1)
    expect(result.text).toBe(summary)

    const secondCall = script.calls[1]
    expect(secondCall?.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "user"
    ])

    const correction = secondCall?.[4]
    if (correction?.role !== "user") {
      throw new Error("expected a validation message")
    }

    expect(correction.content).toContain("TypeScript build failed")
    expect(correction.content).toContain("TS2339")
    expect(correction.content).toContain("tracking")
  })

  test("keeps going after a failed tool call", async () => {
    const { manager, projectId } = await setup()
    const script = newScript([
      [
        {
          type: "tool_call",
          call: {
            id: "call_1",
            name: "read_file",
            arguments: { path: "missing.txt" }
          }
        },
        { type: "done", finishReason: "tool_calls", reasoning: "" }
      ],
      [
        { type: "text", delta: "That file is missing" },
        { type: "done", finishReason: "stop", reasoning: "" }
      ]
    ])

    const result = await runAgent(projectId, "read it", {
      manager,
      provider: scriptedProvider(script)
    })

    expect(result.text).toBe("That file is missing")
    expect(result.steps).toBe(2)

    const toolTurn = script.calls[1]?.[3]
    if (toolTurn?.role !== "tool") throw new Error("expected a tool turn")
    expect(toolTurn.content[0]?.ok).toBe(false)
    expect(toolTurn.content[0]?.content).toContain("file not found")
  })

  test("prepends stored history before the new prompt", async () => {
    const { manager, projectId } = await setup()
    const history: ChatMessage[] = [
      { role: "user", content: "old prompt" },
      { role: "assistant", content: "old answer" }
    ]
    const script = newScript([
      [
        { type: "text", delta: "new answer" },
        { type: "done", finishReason: "stop", reasoning: "" }
      ]
    ])

    const result = await runAgent(projectId, "new prompt", {
      manager,
      provider: scriptedProvider(script),
      history
    })

    expect(script.calls[0]?.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user"
    ])
    expect(script.calls[0]?.[3]).toEqual({
      role: "user",
      content: "new prompt"
    })
    expect(result.messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
      "assistant"
    ])
  })

  test("hands each complete turn to the save callback", async () => {
    const { manager, projectId } = await setup()
    const script = newScript([
      [
        {
          type: "tool_call",
          call: {
            id: "call_1",
            name: "write_file",
            arguments: { path: "note.txt", content: "x" }
          }
        },
        { type: "done", finishReason: "tool_calls", reasoning: "" }
      ],
      [
        { type: "text", delta: "saved" },
        { type: "done", finishReason: "stop", reasoning: "" }
      ]
    ])
    const turns: ChatMessage[][] = []

    await runAgent(projectId, "save it", {
      manager,
      provider: scriptedProvider(script),
      onTurn: (messages) => {
        turns.push(structuredClone(messages))
      }
    })

    expect(turns.map((turn) => turn.map((message) => message.role))).toEqual([
      ["assistant", "tool"],
      ["assistant"]
    ])
  })

  test("fails when the stream ends without a finish reason", async () => {
    const { manager, projectId } = await setup()
    const script = newScript([[{ type: "text", delta: "cut off" }]])

    await expect(
      runAgent(projectId, "go", {
        manager,
        provider: scriptedProvider(script)
      })
    ).rejects.toThrow("without a finish reason")
  })

  test("fails when tool_calls arrives with no calls", async () => {
    const { manager, projectId } = await setup()
    const script = newScript([
      [{ type: "done", finishReason: "tool_calls", reasoning: "" }]
    ])

    await expect(
      runAgent(projectId, "go", {
        manager,
        provider: scriptedProvider(script)
      })
    ).rejects.toBeInstanceOf(AgentError)
  })

  test("stops at the step limit with a follow-up message", async () => {
    const { manager, projectId, dir } = await setup()
    const script = newScript([
      [
        {
          type: "tool_call",
          call: {
            id: "call_1",
            name: "write_file",
            arguments: { path: "note.txt", content: "x" }
          }
        },
        { type: "done", finishReason: "tool_calls", reasoning: "" }
      ]
    ])
    const turns: ChatMessage[][] = []

    const result = await runAgent(projectId, "keep going", {
      manager,
      provider: scriptedProvider(script),
      maxSteps: 1,
      onTurn: (messages) => {
        turns.push(structuredClone(messages))
      }
    })

    expect(result.finishReason).toBe("length")
    expect(result.text).toContain("1-step limit")
    expect(await readFile(path.join(dir, "note.txt"), "utf8")).toBe("x")
    expect(result.messages.at(-1)).toEqual({
      role: "assistant",
      content: result.text
    })
    expect(turns.map((turn) => turn.map((message) => message.role))).toEqual([
      ["assistant", "tool"],
      ["assistant"]
    ])
  })

  test("stops before a request that would exceed the input budget", async () => {
    const { manager, projectId } = await setup()
    const script = newScript([])

    await expect(
      runAgent(projectId, "go", {
        manager,
        provider: scriptedProvider(script),
        budget: { maxInputTokens: 10, maxOutputTokens: 1000, maxSteps: 2 }
      })
    ).rejects.toBeInstanceOf(AgentBudgetError)

    expect(script.calls).toHaveLength(0)
  })

  test("caps output per step and reports usage after every step", async () => {
    const { manager, projectId } = await setup()
    const script = newScript([
      [
        {
          type: "tool_call",
          call: {
            id: "call_1",
            name: "write_file",
            arguments: { path: "note.txt", content: "x" }
          }
        },
        {
          type: "done",
          finishReason: "tool_calls",
          reasoning: "",
          usage: {
            promptTokens: 10,
            completionTokens: 5,
            totalTokens: 15
          }
        }
      ],
      [
        { type: "text", delta: "done" },
        {
          type: "done",
          finishReason: "stop",
          reasoning: "",
          usage: {
            promptTokens: 20,
            completionTokens: 6,
            totalTokens: 26
          }
        }
      ]
    ])
    const usageEvents: Usage[] = []

    const result = await runAgent(projectId, "go", {
      manager,
      provider: scriptedProvider(script),
      budget: { maxInputTokens: 50_000, maxOutputTokens: 11, maxSteps: 3 },
      onUsage: (usage) => {
        usageEvents.push(usage)
      }
    })

    expect(script.options.map((options) => options.maxTokens)).toEqual([11, 6])
    expect(usageEvents).toHaveLength(2)
    expect(usageEvents[0]).toMatchObject({
      promptTokens: 10,
      completionTokens: 5
    })
    expect(usageEvents[1]).toMatchObject({
      promptTokens: 30,
      completionTokens: 11
    })
    expect(result.usage).toMatchObject({
      promptTokens: 30,
      completionTokens: 11,
      totalTokens: 41
    })
  })

  test("caps a single tool result", async () => {
    const { manager, projectId, dir } = await setup()
    await writeFile(path.join(dir, "large.txt"), "x".repeat(20_000))
    const script = newScript([
      [
        {
          type: "tool_call",
          call: {
            id: "call_1",
            name: "read_file",
            arguments: { path: "large.txt" }
          }
        },
        { type: "done", finishReason: "tool_calls", reasoning: "" }
      ],
      [
        { type: "text", delta: "done" },
        { type: "done", finishReason: "stop", reasoning: "" }
      ]
    ])

    await runAgent(projectId, "go", {
      manager,
      provider: scriptedProvider(script)
    })

    const toolTurn = script.calls[1]?.[3]
    if (toolTurn?.role !== "tool") throw new Error("expected a tool turn")

    const content = toolTurn.content[0]?.content ?? ""
    expect(content.length).toBeLessThanOrEqual(16_000)
    expect(content).toContain("truncated")
  })

  test("folds compact context into the system prompt", async () => {
    const { manager, projectId } = await setup()
    const script = newScript([
      [
        { type: "text", delta: "ok" },
        { type: "done", finishReason: "stop", reasoning: "" }
      ]
    ])

    await runAgent(projectId, "add a button", {
      manager,
      provider: scriptedProvider(script),
      context: "## Project summary\nA todo app with filters"
    })

    const firstCall = script.calls[0]
    const system = firstCall?.[0]
    if (system?.role !== "system") throw new Error("expected a system turn")

    expect(system.content).toContain("A todo app with filters")
    expect(firstCall?.[1]).toEqual({ role: "user", content: "add a button" })
    expect(firstCall).toHaveLength(2)
  })

  test("compacts older turns when the next request is too large", async () => {
    const { manager, projectId } = await setup()
    const script = newScript([
      [
        {
          type: "tool_call",
          call: {
            id: "call_1",
            name: "write_file",
            arguments: { path: "a.txt", content: "a" }
          }
        },
        {
          type: "done",
          finishReason: "tool_calls",
          reasoning: "first ".repeat(1300),
          usage: {
            promptTokens: 1500,
            completionTokens: 10,
            totalTokens: 1510
          }
        }
      ],
      [
        {
          type: "tool_call",
          call: {
            id: "call_2",
            name: "write_file",
            arguments: { path: "b.txt", content: "b" }
          }
        },
        {
          type: "done",
          finishReason: "tool_calls",
          reasoning: "second ".repeat(1300),
          usage: {
            promptTokens: 1500,
            completionTokens: 10,
            totalTokens: 1510
          }
        }
      ],
      [
        { type: "text", delta: "done" },
        {
          type: "done",
          finishReason: "stop",
          reasoning: "",
          usage: {
            promptTokens: 1500,
            completionTokens: 10,
            totalTokens: 1510
          }
        }
      ]
    ])

    await runAgent(projectId, "go", {
      manager,
      provider: scriptedProvider(script),
      budget: { maxInputTokens: 7000, maxOutputTokens: 1000, maxSteps: 3 }
    })

    const second = script.calls[1] ?? []
    expect(
      second.some(
        (message) =>
          message.role === "user" &&
          message.content.includes("Earlier build activity")
      )
    ).toBe(false)

    const third = script.calls[2] ?? []
    const activity = third.find(
      (message) =>
        message.role === "user" &&
        message.content.includes("Earlier build activity")
    )
    if (activity?.role !== "user") throw new Error("expected activity summary")

    expect(activity.content).toContain("a.txt")
    expect(third.filter((message) => message.role === "assistant")).toHaveLength(
      1
    )
    expect(third.at(-1)).toMatchObject({
      role: "tool",
      content: [{ id: "call_2", content: "wrote 1 bytes to b.txt", ok: true }]
    })
  })

  test("refuses to start when already aborted", async () => {
    const { manager, projectId } = await setup()
    const script = newScript([])
    const controller = new AbortController()
    controller.abort()

    await expect(
      runAgent(projectId, "go", {
        manager,
        provider: scriptedProvider(script),
        signal: controller.signal
      })
    ).rejects.toThrow("stopped")

    expect(script.calls).toHaveLength(0)
  })

  test("stops after a stream when the signal aborts", async () => {
    const { manager, projectId } = await setup()
    const script = newScript([
      [
        { type: "text", delta: "partial" },
        { type: "done", finishReason: "stop", reasoning: "" }
      ]
    ])
    const controller = new AbortController()

    await expect(
      runAgent(projectId, "go", {
        manager,
        provider: scriptedProvider(script),
        signal: controller.signal,
        onEvent: (event) => {
          if (event.type === "text") controller.abort()
        }
      })
    ).rejects.toThrow("stopped")
  })
})

describe("compactMessages", () => {
  const messages: ChatMessage[] = [
    { role: "system", content: "rules" },
    { role: "user", content: "build it" },
    {
      role: "assistant",
      content: {
        text: "",
        reasoning: "old reasoning",
        toolCalls: [
          {
            id: "call_1",
            name: "write_file",
            arguments: { path: "src/a.ts", content: "x" }
          }
        ]
      }
    },
    {
      role: "tool",
      content: [{ id: "call_1", content: "wrote 1 bytes", ok: true }]
    },
    {
      role: "assistant",
      content: {
        text: "",
        reasoning: "latest reasoning",
        toolCalls: [
          {
            id: "call_2",
            name: "edit_file",
            arguments: { path: "src/b.ts" },
            providerData: { thought_signature: "sig" }
          }
        ]
      }
    },
    {
      role: "tool",
      content: [{ id: "call_2", content: "replaced 1 occurrence", ok: true }]
    }
  ]

  test("collapses older turns and keeps the latest tool pair", () => {
    const compacted = compactMessages(messages, FILE_TOOLS, 1)

    expect(compacted[0]).toEqual(messages[0])
    expect(compacted[1]).toEqual(messages[1])

    const activity = compacted[2]
    if (activity?.role !== "user") throw new Error("expected activity summary")
    expect(activity.content).toContain("Earlier build activity")
    expect(activity.content).toContain("Wrote src/a.ts (1 B)")

    expect(compacted.at(-2)).toEqual(messages[4])
    expect(compacted.at(-1)).toEqual(messages[5])
  })

  test("keeps the messages untouched when the budget fits", () => {
    expect(compactMessages(messages, FILE_TOOLS, 50_000)).toBe(messages)
  })

  test("shortens only older tool results when history is present", () => {
    const long = "x".repeat(3_000)
    const withHistory: ChatMessage[] = [
      { role: "system", content: "rules" },
      { role: "user", content: "build it" },
      {
        role: "assistant",
        content: {
          text: "",
          reasoning: "",
          toolCalls: [{ id: "old", name: "read_file", arguments: { path: "a" } }]
        }
      },
      { role: "tool", content: [{ id: "old", content: long, ok: true }] },
      { role: "user", content: "add a footer" },
      {
        role: "assistant",
        content: {
          text: "",
          reasoning: "",
          toolCalls: [{ id: "new", name: "read_file", arguments: { path: "b" } }]
        }
      },
      { role: "tool", content: [{ id: "new", content: long, ok: true }] }
    ]

    const compacted = compactMessages(withHistory, FILE_TOOLS, 1)
    const older = compacted.find(
      (message) => message.role === "tool" && message.content[0]?.id === "old"
    )
    const latest = compacted.at(-1)

    expect(older?.role === "tool" && older.content[0]?.content).toContain(
      "[truncated]"
    )
    expect(latest).toEqual(withHistory.at(-1))
  })
})

describe("AgentRunner", () => {
  test("rejects a second build for the same project and clears after finish", async () => {
    const { manager, projectId } = await setup()
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let started: () => void = () => {}
    const running = new Promise<void>((resolve) => {
      started = resolve
    })
    let calls = 0

    const provider: ProviderClient = {
      async *stream() {
        calls += 1
        started()
        await gate
        yield { type: "text", delta: "done" }
        yield { type: "done", finishReason: "stop", reasoning: "" }
      }
    }

    const runner = new AgentRunner()
    const first = runner.run(projectId, "first", { manager, provider })

    await running
    expect(runner.isRunning(projectId)).toBe(true)
    await expect(
      runner.run(projectId, "second", { manager, provider })
    ).rejects.toBeInstanceOf(AgentBusyError)

    release()
    const result = await first

    expect(result.text).toBe("done")
    expect(calls).toBe(1)
    expect(runner.isRunning(projectId)).toBe(false)

    const again = await runner.run(projectId, "third", { manager, provider })
    expect(again.text).toBe("done")
    expect(runner.isRunning(projectId)).toBe(false)
  })

  test("clears the busy flag when a run fails", async () => {
    const { manager, projectId } = await setup()
    const provider: ProviderClient = {
      async *stream() {
        throw new Error("provider exploded")
      }
    }
    const runner = new AgentRunner()

    await expect(
      runner.run(projectId, "go", { manager, provider })
    ).rejects.toThrow("provider exploded")
    expect(runner.isRunning(projectId)).toBe(false)
  })
})
