import { afterAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { AgentBusyError, AgentRunner, type AgentEvent } from "./agent"
import {
  partialSnapshotLabel,
  runTrackedBuild,
  snapshotLabel,
  startTrackedBuild
} from "./buildRunner"
import type { ProjectSummary } from "./summary"
import type {
  BuildFinish,
  BuildStatus,
  MessageBatch,
  ProjectContext,
  TranscriptStore
} from "./transcript"
import { ProviderError } from "./types"
import type {
  ChatMessage,
  FinishReason,
  ProviderClient,
  ProviderEvent,
  Usage
} from "./types"
import type { ValidationResult, WorkspaceValidator } from "./validation"
import { WorkspaceManager } from "./workspace"

const roots: string[] = []

async function setup() {
  const base = await mkdtemp(path.join(tmpdir(), "proclus-build-runner-"))
  roots.push(base)

  const template = path.join(base, "template")
  await mkdir(path.join(template, "src"), { recursive: true })
  await mkdir(path.join(template, "node_modules", "typescript", "bin"), {
    recursive: true
  })
  await writeFile(path.join(template, "package.json"), '{"name":"demo"}\n')
  await writeFile(path.join(template, "tsconfig.json"), "{}\n")
  await writeFile(
    path.join(template, "node_modules", "typescript", "bin", "tsc"),
    "process.exit(0)\n"
  )
  await writeFile(
    path.join(template, "src", "App.tsx"),
    "export default function App() { return null }\n"
  )

  const manager = new WorkspaceManager({
    rootDir: path.join(base, "workspaces"),
    templateDir: template
  })
  const projectId = "project-1"
  const dir = await manager.ensure(projectId)

  return { manager, projectId, dir }
}

type StoredBuild = {
  id: string
  projectId: string
  prompt: string
  status: BuildStatus
  finishReason?: FinishReason
  error?: string
  promptTokens: number
  completionTokens: number
  messages: ChatMessage[]
}

// Enough of a transcript store to follow the wrapper without Postgres.
class MemoryStore implements TranscriptStore {
  builds = new Map<string, StoredBuild>()
  batches: MessageBatch[] = []
  usageUpdates: Array<{ buildId: string; usage: Usage }> = []
  history: ChatMessage[] = []
  historyLoads = 0
  context: ProjectContext = {
    summary: null,
    recentPrompts: [],
    latestError: null
  }
  contextLoads = 0
  summaries: ProjectSummary[] = []
  failNextAppend = false
  private nextId = 1

  async loadHistory(_projectId: string): Promise<ChatMessage[]> {
    this.historyLoads += 1
    return this.history
  }

  async loadProjectContext(_projectId: string): Promise<ProjectContext> {
    this.contextLoads += 1
    return this.context
  }

  async saveProjectSummary(
    _projectId: string,
    summary: ProjectSummary
  ): Promise<void> {
    this.summaries.push(summary)
  }

  async createBuild(input: { projectId: string; prompt: string }) {
    const build: StoredBuild = {
      id: `build_${this.nextId}`,
      projectId: input.projectId,
      prompt: input.prompt,
      status: "running",
      promptTokens: 0,
      completionTokens: 0,
      messages: []
    }
    this.nextId += 1
    this.builds.set(build.id, build)
    return { id: build.id }
  }

  async appendMessages(input: MessageBatch) {
    if (this.failNextAppend) {
      this.failNextAppend = false
      throw new Error("write failed")
    }

    const build = this.builds.get(input.buildId)
    if (!build) throw new Error("missing build")

    this.batches.push(input)
    build.messages.push(...input.messages)
  }

  async updateUsage(buildId: string, usage: Usage) {
    const build = this.builds.get(buildId)
    if (!build) throw new Error("missing build")

    this.usageUpdates.push({ buildId, usage })
    build.promptTokens = usage.promptTokens
    build.completionTokens = usage.completionTokens
  }

  async finishBuild(input: BuildFinish) {
    const build = this.builds.get(input.buildId)
    if (!build) throw new Error("missing build")

    build.status = input.status
    build.finishReason = input.finishReason
    build.error = input.error

    if (input.usage) {
      build.promptTokens = input.usage.promptTokens
      build.completionTokens = input.usage.completionTokens
    }
  }

  onlyBuild(): StoredBuild {
    const builds = [...this.builds.values()]
    if (builds.length !== 1) {
      throw new Error(`expected one build, got ${builds.length}`)
    }
    return builds[0]!
  }
}

type SnapshotCall = {
  projectId: string
  label: string
  buildId?: string | null
}

class MemorySnapshots {
  calls: SnapshotCall[] = []
  fail = false
  statusAtCreate: Array<BuildStatus | undefined> = []

  constructor(
    private readonly status: () => BuildStatus | undefined = () => undefined
  ) {}

  async create(
    projectId: string,
    input: { label: string; buildId?: string | null }
  ) {
    if (this.fail) throw new Error("snapshot failed")

    this.calls.push({ projectId, ...input })
    this.statusAtCreate.push(this.status())
    return null
  }
}

type Script = {
  turns: ProviderEvent[][]
  calls: ChatMessage[][]
}

function scriptedProvider(script: Script): ProviderClient {
  return {
    async *stream(messages) {
      script.calls.push(structuredClone(messages))

      const turn = script.turns.shift()
      if (!turn) throw new Error("script ran out of turns")

      for (const event of turn) yield event
    }
  }
}

const PASSING_VALIDATION: ValidationResult = {
  ok: true,
  errors: [],
  output: ""
}

function failedValidation(message = "Property 'tracking' does not exist.") {
  return {
    ok: false,
    errors: [
      {
        file: "src/App.tsx",
        line: 8,
        column: 12,
        code: "TS2339",
        message
      }
    ],
    output: `src/App.tsx(8,12): error TS2339: ${message}`
  }
}

function queuedValidator(results: ValidationResult[]) {
  let calls = 0

  const validate: WorkspaceValidator = async () => {
    calls += 1
    return results.shift() ?? PASSING_VALIDATION
  }

  return { validate, calls: () => calls }
}

afterAll(async () => {
  await Promise.all(
    roots.map((root) => rm(root, { recursive: true, force: true }))
  )
})

describe("runTrackedBuild", () => {
  test("returns the build id before the run finishes", async () => {
    const { manager, projectId } = await setup()
    const store = new MemoryStore()
    const snapshots = new MemorySnapshots()
    const runner = new AgentRunner()
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let started: () => void = () => {}
    const running = new Promise<void>((resolve) => {
      started = resolve
    })
    const provider: ProviderClient = {
      async *stream() {
        started()
        await gate
        yield { type: "text", delta: "done" }
        yield { type: "done", finishReason: "stop", reasoning: "" }
      }
    }

    const build = await startTrackedBuild(projectId, "go", {
      manager,
      provider,
      store,
      runner,
      snapshots,
      mode: "edit"
    })

    expect(build.buildId).toBe("build_1")
    await running

    const current = store.onlyBuild()
    expect(current.status).toBe("running")
    expect(current.messages).toEqual([{ role: "user", content: "go" }])

    release()
    const result = await build.completion

    expect(result.text).toBe("done")
    expect(store.onlyBuild().status).toBe("done")
  })

  test("loads compact context, saves each turn, and marks the build done", async () => {
    const { manager, projectId, dir } = await setup()
    const store = new MemoryStore()
    const snapshots = new MemorySnapshots()
    store.context = {
      summary: {
        description: "A timer app with a start button",
        features: ["Start and stop the timer"],
        issues: ["No pause button"],
        files: ["src/App.tsx"]
      },
      recentPrompts: ["build a timer"],
      latestError: "the old provider failed"
    }
    const finalText = [
      "App: A timer app with a start button.",
      "Completed:",
      "- Added a countdown timer",
      "Issues:",
      "- None"
    ].join("\n")
    const script: Script = {
      turns: [
        [
          { type: "text", delta: "working" },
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
            reasoning: "plan"
          }
        ],
        [
          { type: "text", delta: finalText },
          { type: "done", finishReason: "stop", reasoning: "" }
        ]
      ],
      calls: []
    }
    const runner = new AgentRunner()

    const result = await runTrackedBuild(projectId, "add a timer", {
      manager,
      provider: scriptedProvider(script),
      store,
      runner,
      snapshots
    })

    expect(result.buildId).toBe("build_1")
    expect(result.result.text).toBe(finalText)
    expect(store.historyLoads).toBe(0)
    expect(store.contextLoads).toBe(1)
    expect(store.summaries).toHaveLength(1)
    expect(store.summaries[0]).toMatchObject({
      description: "A timer app with a start button.",
      features: ["Start and stop the timer", "Added a countdown timer"],
      issues: [],
      files: ["package.json", "src/App.tsx", "tsconfig.json"]
    })

    const build = store.onlyBuild()
    expect(build.prompt).toBe("add a timer")
    expect(build.status).toBe("done")
    expect(build.finishReason).toBe("stop")
    expect(build.error).toBeUndefined()
    expect(build.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant"
    ])

    expect(store.batches.map((batch) => batch.messages.length)).toEqual([
      1,
      2,
      1
    ])

    const assistant = build.messages[1]
    if (assistant?.role !== "assistant" || typeof assistant.content === "string") {
      throw new Error("expected a structured assistant turn")
    }
    expect(assistant.content.text).toBe("working")
    expect(assistant.content.reasoning).toBe("plan")
    expect(assistant.content.toolCalls[0]?.name).toBe("write_file")

    const tool = build.messages[2]
    if (tool?.role !== "tool") throw new Error("expected a tool turn")
    expect(tool.content[0]?.ok).toBe(true)

    expect(await readFile(path.join(dir, "src", "App.tsx"), "utf8")).toBe(
      "export default function App() { return <p>hi</p> }\n"
    )

    const firstCall = script.calls[0]
    expect(firstCall?.map((message) => message.role)).toEqual([
      "system",
      "user"
    ])

    const system = firstCall?.[0]
    if (system?.role !== "system") throw new Error("expected a system turn")
    expect(system.content).toContain("A timer app with a start button")
    expect(system.content).toContain("Start and stop the timer")
    expect(system.content).toContain("No pause button")
    expect(system.content).toContain("build a timer")
    expect(system.content).toContain("the old provider failed")
    expect(system.content).toContain("src/App.tsx")

    expect(firstCall?.[1]).toEqual({ role: "user", content: "add a timer" })
  })

  test("plans first for a new project and writes files in one batch", async () => {
    const { manager, projectId, dir } = await setup()
    const store = new MemoryStore()
    const snapshots = new MemorySnapshots()
    const runner = new AgentRunner()
    const plan = "Plan:\n- src/App.tsx\n- src/index.css"
    const finalText = [
      "App: A minimal notes app.",
      "Completed:",
      "- Add and delete notes",
      "Issues:",
      "- None"
    ].join("\n")
    const script: Script = {
      turns: [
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
          { type: "text", delta: finalText },
          { type: "done", finishReason: "stop", reasoning: "" }
        ]
      ],
      calls: []
    }

    const result = await runTrackedBuild(projectId, "build a notes app", {
      manager,
      provider: scriptedProvider(script),
      store,
      runner,
      snapshots
    })

    expect(result.result.steps).toBe(3)
    expect(script.calls).toHaveLength(3)

    const system = script.calls[0]?.[0]
    if (system?.role !== "system") throw new Error("expected a system turn")
    expect(system.content).toContain("new app")
    expect(system.content).toContain("write_files")

    expect(script.calls[1]?.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user"
    ])
    expect(script.calls[1]?.[2]).toEqual({ role: "assistant", content: plan })

    expect(store.onlyBuild().messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant"
    ])
    expect(store.summaries).toHaveLength(1)
    expect(store.summaries[0]).toMatchObject({
      description: "A minimal notes app.",
      features: ["Add and delete notes"],
      issues: [],
      files: [
        "package.json",
        "src/App.tsx",
        "src/index.css",
        "tsconfig.json"
      ]
    })

    expect(await readFile(path.join(dir, "src", "App.tsx"), "utf8")).toBe(
      "export default function App() { return <main /> }\n"
    )
    expect(await readFile(path.join(dir, "src", "index.css"), "utf8")).toBe(
      "main { min-height: 100vh; }\n"
    )
  })

  test("keeps edit mode when a project has earlier builds but no summary", async () => {
    const { manager, projectId } = await setup()
    const store = new MemoryStore()
    const snapshots = new MemorySnapshots()
    const runner = new AgentRunner()
    store.context.recentPrompts = ["an earlier request"]
    const script: Script = {
      turns: [
        [
          { type: "text", delta: "App: An existing app.\nCompleted:\n- None\nIssues:\n- None" },
          { type: "done", finishReason: "stop", reasoning: "" }
        ]
      ],
      calls: []
    }

    const result = await runTrackedBuild(projectId, "make a small change", {
      manager,
      provider: scriptedProvider(script),
      store,
      runner,
      snapshots
    })

    expect(result.result.steps).toBe(1)

    const system = script.calls[0]?.[0]
    if (system?.role !== "system") throw new Error("expected a system turn")
    expect(system.content).toContain("existing app")
    expect(system.content).not.toContain("This is a new app")
  })

  test("repairs a failed validation with a fresh focused context", async () => {
    const { manager, projectId } = await setup()
    const store = new MemoryStore()
    const snapshots = new MemorySnapshots(() => store.onlyBuild().status)
    const runner = new AgentRunner()
    const validation = queuedValidator([
      failedValidation(),
      PASSING_VALIDATION
    ])
    const summary = [
      "App: A repaired app.",
      "Completed:",
      "- Fixed the type error",
      "Issues:",
      "- None"
    ].join("\n")
    const script: Script = {
      turns: [
        [
          {
            type: "text",
            delta: "App: A broken app.\nCompleted:\n- Tried\nIssues:\n- Type error"
          },
          { type: "done", finishReason: "stop", reasoning: "" }
        ],
        [
          { type: "text", delta: summary },
          { type: "done", finishReason: "stop", reasoning: "" }
        ]
      ],
      calls: []
    }
    const events: AgentEvent[] = []

    const result = await runTrackedBuild(projectId, "fix it", {
      manager,
      provider: scriptedProvider(script),
      store,
      runner,
      snapshots,
      validate: validation.validate,
      onEvent: (event) => {
        events.push(event)
      },
      mode: "edit"
    })

    expect(validation.calls()).toBe(2)
    expect(script.calls).toHaveLength(2)

    const repairCall = script.calls[1]
    expect(repairCall?.map((message) => message.role)).toEqual([
      "system",
      "user"
    ])

    const repairSystem = repairCall?.[0]
    if (repairSystem?.role !== "system") {
      throw new Error("expected a repair system turn")
    }

    expect(repairSystem.content).toContain("## TypeScript errors")
    expect(repairSystem.content).toContain("src/App.tsx")
    expect(repairSystem.content).toContain("tracking")
    expect(repairSystem.content).toContain("## Failing file contents")

    const repairPrompt = repairCall?.[1]
    if (repairPrompt?.role !== "user") {
      throw new Error("expected a repair prompt")
    }

    expect(repairPrompt.content).toContain("failed TypeScript validation")

    expect(store.onlyBuild().status).toBe("done")
    expect(store.summaries[0]?.description).toBe("A repaired app.")
    expect(snapshots.calls).toHaveLength(1)
    expect(snapshots.statusAtCreate).toEqual(["done"])
    expect(result.result.text).toBe(summary)
    expect(events.filter((event) => event.type === "done")).toHaveLength(1)
    expect(events.at(-1)?.type).toBe("done")
  })

  test("fails after two repair attempts without a snapshot or done event", async () => {
    const { manager, projectId } = await setup()
    const store = new MemoryStore()
    const snapshots = new MemorySnapshots()
    const runner = new AgentRunner()
    const validation = queuedValidator([
      failedValidation(),
      failedValidation(),
      failedValidation()
    ])
    const summary = "App: Broken.\nCompleted:\n- None\nIssues:\n- Type error"
    const script: Script = {
      turns: [
        [
          { type: "text", delta: summary },
          { type: "done", finishReason: "stop", reasoning: "" }
        ],
        [
          { type: "text", delta: "Still broken." },
          { type: "done", finishReason: "stop", reasoning: "" }
        ],
        [
          { type: "text", delta: "Still broken again." },
          { type: "done", finishReason: "stop", reasoning: "" }
        ]
      ],
      calls: []
    }
    const events: AgentEvent[] = []

    await expect(
      runTrackedBuild(projectId, "fix it", {
        manager,
        provider: scriptedProvider(script),
        store,
        runner,
        snapshots,
        validate: validation.validate,
        onEvent: (event) => {
          events.push(event)
        },
        mode: "edit"
      })
    ).rejects.toThrow("TypeScript validation failed")

    expect(validation.calls()).toBe(3)
    expect(script.calls).toHaveLength(3)
    expect(store.onlyBuild().status).toBe("error")
    expect(store.onlyBuild().error).toContain("TS2339")
    expect(store.summaries).toEqual([])
    expect(snapshots.calls).toHaveLength(0)
    expect(events.some((event) => event.type === "done")).toBe(false)
  })

  test("records token usage for the build", async () => {
    const { manager, projectId } = await setup()
    const store = new MemoryStore()
    const snapshots = new MemorySnapshots()
    const runner = new AgentRunner()
    const script: Script = {
      turns: [
        [
          { type: "text", delta: "done" },
          {
            type: "done",
            finishReason: "stop",
            reasoning: "",
            usage: {
              promptTokens: 120,
              completionTokens: 40,
              totalTokens: 160
            }
          }
        ]
      ],
      calls: []
    }

    await runTrackedBuild(projectId, "go", {
      manager,
      provider: scriptedProvider(script),
      store,
      runner,
      snapshots,
      mode: "edit"
    })

    const build = store.onlyBuild()
    expect(build.promptTokens).toBe(120)
    expect(build.completionTokens).toBe(40)
    expect(store.usageUpdates).toEqual([
      {
        buildId: "build_1",
        usage: {
          promptTokens: 120,
          completionTokens: 40,
          totalTokens: 160
        }
      }
    ])
  })

  test("does not save a summary when the build hits the step limit", async () => {
    const { manager, projectId } = await setup()
    const store = new MemoryStore()
    const snapshots = new MemorySnapshots()
    const runner = new AgentRunner()
    const script: Script = {
      turns: [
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
      ],
      calls: []
    }

    const result = await runTrackedBuild(projectId, "go", {
      manager,
      provider: scriptedProvider(script),
      store,
      runner,
      snapshots,
      maxSteps: 1
    })

    expect(result.result.finishReason).toBe("length")
    expect(store.summaries).toEqual([])
  })

  test("creates one snapshot after a successful build", async () => {
    const { manager, projectId } = await setup()
    const store = new MemoryStore()
    const snapshots = new MemorySnapshots(() => store.onlyBuild().status)
    const runner = new AgentRunner()
    const script: Script = {
      turns: [
        [
          { type: "text", delta: "done" },
          { type: "done", finishReason: "stop", reasoning: "" }
        ]
      ],
      calls: []
    }

    await runTrackedBuild(projectId, "  add   a timer  ", {
      manager,
      provider: scriptedProvider(script),
      store,
      runner,
      snapshots,
      mode: "edit"
    })

    expect(snapshots.calls).toEqual([
      {
        projectId,
        label: "add a timer",
        buildId: "build_1"
      }
    ])
    expect(snapshots.statusAtCreate).toEqual(["done"])
  })

  test("keeps the build done when snapshot creation fails", async () => {
    const { manager, projectId } = await setup()
    const store = new MemoryStore()
    const snapshots = new MemorySnapshots()
    snapshots.fail = true
    const runner = new AgentRunner()
    const script: Script = {
      turns: [
        [
          { type: "text", delta: "done" },
          { type: "done", finishReason: "stop", reasoning: "" }
        ]
      ],
      calls: []
    }
    const original = console.error
    let errors = 0
    console.error = () => {
      errors += 1
    }

    try {
      const result = await runTrackedBuild(projectId, "go", {
        manager,
        provider: scriptedProvider(script),
        store,
        runner,
        snapshots,
        mode: "edit"
      })

      expect(result.result.text).toBe("done")
    } finally {
      console.error = original
    }

    expect(store.onlyBuild().status).toBe("done")
    expect(snapshots.calls).toHaveLength(0)
    expect(errors).toBe(1)
  })

  test("keeps a validated workspace when the provider fails after a write", async () => {
    const { manager, projectId, dir } = await setup()
    const store = new MemoryStore()
    const snapshots = new MemorySnapshots()
    const runner = new AgentRunner()
    const events: AgentEvent[] = []
    let calls = 0
    const provider: ProviderClient = {
      async *stream() {
        calls += 1

        if (calls === 1) {
          yield { type: "text", delta: "Plan: src/App.tsx" }
          yield {
            type: "tool_call",
            call: {
              id: "call_1",
              name: "write_file",
              arguments: {
                path: "src/App.tsx",
                content:
                  "export default function App() { return <p>hello</p> }\n"
              }
            }
          }
          yield {
            type: "done",
            finishReason: "tool_calls",
            reasoning: "",
            usage: {
              promptTokens: 10,
              completionTokens: 5,
              totalTokens: 15
            }
          }
          return
        }

        throw new ProviderError("provider down")
      }
    }
    const original = console.error
    console.error = () => {}

    try {
      const result = await runTrackedBuild(projectId, "build a hello page", {
        manager,
        provider,
        store,
        runner,
        snapshots,
        mode: "new",
        validate: async () => PASSING_VALIDATION,
        onEvent: (event) => {
          events.push(event)
        }
      })

      expect(result.result.text).toContain("App: build a hello page")
      expect(result.result.text).toContain("Issues:")
    } finally {
      console.error = original
    }

    const build = store.onlyBuild()
    expect(build.status).toBe("done")
    expect(build.error).toBeUndefined()
    expect(build.promptTokens).toBe(10)
    expect(build.completionTokens).toBe(5)
    expect(store.summaries).toHaveLength(1)
    expect(store.summaries[0]?.description).toBe("build a hello page")
    expect(store.summaries[0]?.issues[0]).toContain("provider stopped")
    expect(snapshots.calls).toHaveLength(1)
    expect(events.at(-1)?.type).toBe("done")
    expect(await readFile(path.join(dir, "src", "App.tsx"), "utf8")).toContain(
      "hello"
    )
  })

  test("fails the build when a tool turn cannot be saved after a write", async () => {
    const { manager, projectId } = await setup()
    const store = new MemoryStore()
    const snapshots = new MemorySnapshots(() => store.onlyBuild().status)
    const runner = new AgentRunner()
    const provider: ProviderClient = {
      async *stream() {
        yield {
          type: "tool_call",
          call: {
            id: "call_1",
            name: "write_file",
            arguments: {
              path: "src/App.tsx",
              content:
                "export default function App() { return <p>hello</p> }\n"
            }
          }
        }
        yield { type: "done", finishReason: "tool_calls", reasoning: "" }
      }
    }

    await expect(
      runTrackedBuild(projectId, "build it", {
        manager,
        provider,
        store,
        runner,
        snapshots,
        mode: "new",
        validate: async () => PASSING_VALIDATION,
        onEvent: (event) => {
          if (event.type === "tool_result") store.failNextAppend = true
        }
      })
    ).rejects.toThrow("write failed")

    expect(store.onlyBuild().status).toBe("error")
    expect(store.onlyBuild().error).toBe("write failed")
    expect(store.summaries).toEqual([])
    expect(snapshots.calls).toEqual([
      {
        projectId,
        label: "Incomplete build: build it",
        buildId: "build_1"
      }
    ])
    expect(snapshots.statusAtCreate).toEqual(["error"])
  })

  test("saves a partial snapshot when validation fails after edits", async () => {
    const { manager, projectId, dir } = await setup()
    const store = new MemoryStore()
    const snapshots = new MemorySnapshots(() => store.onlyBuild().status)
    const runner = new AgentRunner()
    const script: Script = {
      turns: [
        [
          {
            type: "tool_call",
            call: {
              id: "call_1",
              name: "write_file",
              arguments: {
                path: "src/App.tsx",
                content:
                  "export default function App() { return <p>partial</p> }\n"
              }
            }
          },
          { type: "done", finishReason: "tool_calls", reasoning: "" }
        ],
        [
          { type: "text", delta: "App: Broken.\nCompleted:\n- Tried\nIssues:\n- Type error" },
          { type: "done", finishReason: "stop", reasoning: "" }
        ],
        [
          { type: "text", delta: "Still broken." },
          { type: "done", finishReason: "stop", reasoning: "" }
        ],
        [
          { type: "text", delta: "Still broken again." },
          { type: "done", finishReason: "stop", reasoning: "" }
        ]
      ],
      calls: []
    }

    await expect(
      runTrackedBuild(projectId, "add a timer", {
        manager,
        provider: scriptedProvider(script),
        store,
        runner,
        snapshots,
        validate: async () => failedValidation(),
        mode: "edit"
      })
    ).rejects.toThrow("TypeScript validation failed")

    expect(store.onlyBuild().status).toBe("error")
    expect(snapshots.calls).toEqual([
      {
        projectId,
        label: "Incomplete build: add a timer",
        buildId: "build_1"
      }
    ])
    expect(snapshots.statusAtCreate).toEqual(["error"])
    expect(await readFile(path.join(dir, "src", "App.tsx"), "utf8")).toContain(
      "partial"
    )
  })

  test("saves a partial snapshot when a build is stopped after edits", async () => {
    const { manager, projectId } = await setup()
    const store = new MemoryStore()
    const snapshots = new MemorySnapshots(() => store.onlyBuild().status)
    const runner = new AgentRunner()
    const controller = new AbortController()
    const script: Script = {
      turns: [
        [
          {
            type: "tool_call",
            call: {
              id: "call_1",
              name: "write_file",
              arguments: {
                path: "src/App.tsx",
                content:
                  "export default function App() { return <p>stopped</p> }\n"
              }
            }
          },
          { type: "done", finishReason: "tool_calls", reasoning: "" }
        ]
      ],
      calls: []
    }

    await expect(
      runTrackedBuild(projectId, "add a timer", {
        manager,
        provider: scriptedProvider(script),
        store,
        runner,
        snapshots,
        mode: "edit",
        validate: async () => PASSING_VALIDATION,
        signal: controller.signal,
        onEvent: (event) => {
          if (event.type === "tool_result") controller.abort()
        }
      })
    ).rejects.toThrow("stopped")

    expect(store.onlyBuild().status).toBe("stopped")
    expect(snapshots.calls).toEqual([
      {
        projectId,
        label: "Stopped build: add a timer",
        buildId: "build_1"
      }
    ])
    expect(snapshots.statusAtCreate).toEqual(["stopped"])
  })

  test("marks the build failed when the provider throws", async () => {
    const { manager, projectId } = await setup()
    const store = new MemoryStore()
    const snapshots = new MemorySnapshots()
    const runner = new AgentRunner()
    const provider: ProviderClient = {
      async *stream() {
        throw new Error("provider down")
      }
    }

    await expect(
      runTrackedBuild(projectId, "go", {
        manager,
        provider,
        store,
        runner,
        snapshots
      })
    ).rejects.toThrow("provider down")

    const build = store.onlyBuild()
    expect(build.status).toBe("error")
    expect(build.error).toBe("provider down")
    expect(build.messages).toHaveLength(1)
    expect(build.messages[0]).toEqual({ role: "user", content: "go" })
    expect(store.summaries).toEqual([])
    expect(snapshots.calls).toHaveLength(0)
  })

  test("marks the build stopped when the signal is aborted", async () => {
    const { manager, projectId } = await setup()
    const store = new MemoryStore()
    const snapshots = new MemorySnapshots()
    const runner = new AgentRunner()
    const controller = new AbortController()
    controller.abort()
    const script: Script = { turns: [], calls: [] }

    await expect(
      runTrackedBuild(projectId, "stop", {
        manager,
        provider: scriptedProvider(script),
        store,
        runner,
        snapshots,
        signal: controller.signal
      })
    ).rejects.toThrow("stopped")

    expect(store.onlyBuild().status).toBe("stopped")
    expect(script.calls).toHaveLength(0)
    expect(snapshots.calls).toHaveLength(0)
  })

  test("does not create a second build while one is running", async () => {
    const { manager, projectId } = await setup()
    const store = new MemoryStore()
    const snapshots = new MemorySnapshots()
    const runner = new AgentRunner()
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let started: () => void = () => {}
    const running = new Promise<void>((resolve) => {
      started = resolve
    })
    const provider: ProviderClient = {
      async *stream() {
        started()
        await gate
        yield { type: "text", delta: "ok" }
        yield { type: "done", finishReason: "stop", reasoning: "" }
      }
    }

    const first = runTrackedBuild(projectId, "first", {
      manager,
      provider,
      store,
      runner,
      snapshots,
      mode: "edit"
    })

    await running
    await expect(
      runTrackedBuild(projectId, "second", {
        manager,
        provider,
        store,
        runner,
        snapshots
      })
    ).rejects.toBeInstanceOf(AgentBusyError)

    expect(store.builds.size).toBe(1)

    release()
    const result = await first

    expect(result.result.text).toBe("ok")
    expect(store.onlyBuild().status).toBe("done")
    expect(snapshots.calls).toHaveLength(1)
  })

  test("marks the build failed when a message cannot be saved", async () => {
    const { manager, projectId } = await setup()
    const store = new MemoryStore()
    const snapshots = new MemorySnapshots()
    store.failNextAppend = true
    const runner = new AgentRunner()
    const script: Script = { turns: [], calls: [] }

    await expect(
      runTrackedBuild(projectId, "go", {
        manager,
        provider: scriptedProvider(script),
        store,
        runner,
        snapshots
      })
    ).rejects.toThrow("write failed")

    const build = store.onlyBuild()
    expect(build.status).toBe("error")
    expect(build.error).toBe("write failed")
    expect(build.messages).toHaveLength(0)
    expect(script.calls).toHaveLength(0)
    expect(snapshots.calls).toHaveLength(0)
  })
})

describe("snapshotLabel", () => {
  test("collapses whitespace and caps the label", () => {
    expect(snapshotLabel("  add\n a  timer ")).toBe("add a timer")

    const label = snapshotLabel("x".repeat(140))
    expect(label.length).toBe(120)
    expect(label.endsWith("...")).toBe(true)
  })

  test("prefixes partial snapshot labels and keeps the cap", () => {
    expect(partialSnapshotLabel("  add\n a  timer ", "error")).toBe(
      "Incomplete build: add a timer"
    )
    expect(partialSnapshotLabel("stop this", "stopped")).toBe(
      "Stopped build: stop this"
    )

    const label = partialSnapshotLabel("x".repeat(140), "error")
    expect(label.length).toBe(120)
    expect(label.startsWith("Incomplete build: ")).toBe(true)
    expect(label.endsWith("...")).toBe(true)
  })
})
