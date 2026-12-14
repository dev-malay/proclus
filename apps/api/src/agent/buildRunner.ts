import {
  agentRunner,
  AgentBusyError,
  type AgentRunner,
  type AgentRunOptions,
  type AgentRunResult
} from "./agent"
import { listWorkspaceFiles, loadAgentContext } from "./context"
import { mergeSummaries, parseProjectSummary } from "./summary"
import {
  postgresTranscripts,
  type BuildStatus,
  type TranscriptStore
} from "./transcript"
import type { ChatMessage } from "./types"
import { workspaces } from "./workspace"
import { snapshotManager } from "../snapshots/manager"

// Wraps a normal agent run with a build row and a saved transcript. The loop
// stays unaware of Postgres, and the store can be swapped in tests.

export type TrackedBuildResult = {
  buildId: string
  result: AgentRunResult
}

export type StartedBuild = {
  buildId: string
  completion: Promise<AgentRunResult>
}

export type SnapshotWriter = {
  create(
    projectId: string,
    input: { label: string; buildId?: string | null }
  ): Promise<unknown>
}

export type TrackedBuildOptions = Omit<
  AgentRunOptions,
  "history" | "onTurn" | "context"
> & {
  runner?: AgentRunner
  store?: TranscriptStore
  snapshots?: SnapshotWriter
}

const SNAPSHOT_LABEL_MAX = 120
const SUMMARY_FILES_MAX = 100

export async function runTrackedBuild(
  projectId: string,
  prompt: string,
  options: TrackedBuildOptions = {}
): Promise<TrackedBuildResult> {
  const started = await startTrackedBuild(projectId, prompt, options)
  const result = await started.completion
  return { buildId: started.buildId, result }
}

// Creates the build and starts the run without waiting for the model. the
// caller can return the id to the browser and let the stream carry progress.
export async function startTrackedBuild(
  projectId: string,
  prompt: string,
  options: TrackedBuildOptions = {}
): Promise<StartedBuild> {
  const {
    runner = agentRunner,
    store = postgresTranscripts,
    snapshots = snapshotManager,
    ...runOptions
  } = options
  const manager = runOptions.manager ?? workspaces

  // Check before touching the database, otherwise a duplicate request leaves
  // behind a build row that never had a chance to run.
  if (runner.isRunning(projectId)) {
    throw new AgentBusyError(projectId)
  }

  // The model gets a compact picture instead of every stored message. Failed
  // builds contribute only their error, never their full transcript.
  const projectContext = await store.loadProjectContext(projectId)
  const agentContext = await loadAgentContext(
    projectId,
    manager,
    projectContext
  )
  // A project with earlier builds already has files, even when its summary is
  // missing. Only a project with no history counts as new.
  const isNewProject =
    projectContext.summary === null &&
    projectContext.recentPrompts.length === 0

  const build = await store.createBuild({ projectId, prompt })
  const userMessage: ChatMessage = { role: "user", content: prompt }

  try {
    await store.appendMessages({
      buildId: build.id,
      projectId,
      messages: [userMessage]
    })
  } catch (error) {
    await store
      .finishBuild({
        buildId: build.id,
        status: failureStatus(runOptions.signal),
        error: errorMessage(error)
      }).catch(() => {})
    throw error
  }

  const completion = (async () => {
    try {
      const result = await runner.run(projectId, prompt, {
        ...runOptions,
        mode: runOptions.mode ?? (isNewProject ? "new" : "edit"),
        context: agentContext,
        onTurn: (messages) =>
          store.appendMessages({ buildId: build.id, projectId, messages }),
        onUsage: async (usage) => {
          try {
            await runOptions.onUsage?.(usage)
          } catch (error) {
            console.error("usage observer failed", error)
          }

          await store.updateUsage(build.id, usage).catch((error) => {
            // Usage is bookkeeping, so a failed write must not stop the build.
            console.error("usage update failed", error)
          })
        }
      })

      await store.finishBuild({
        buildId: build.id,
        status: "done",
        finishReason: result.finishReason,
        usage: result.usage
      })

      if (result.finishReason === "stop" && result.text.trim().length > 0) {
        const parsed = parseProjectSummary(result.text)
        const files = await listWorkspaceFiles(projectId, manager).catch(
          () => []
        )
        parsed.files = files.slice(0, SUMMARY_FILES_MAX)
        const summary = mergeSummaries(projectContext.summary, parsed)

        await store
          .saveProjectSummary(projectId, summary)
          .catch((error) => {
            // The next build benefits from the summary, but this one is
            // already complete.
            console.error("project summary save failed", error)
          })
      }

      try {
        await snapshots.create(projectId, {
          buildId: build.id,
          label: snapshotLabel(prompt)
        })
      } catch (error) {
        // snapshot failure must not fail the build
        console.error("snapshot creation failed", error)
      }

      return result
    } catch (error) {
      // The original failure matters more than a cleanup failure.
      await store
        .finishBuild({
          buildId: build.id,
          status: failureStatus(runOptions.signal),
          error: errorMessage(error)
        })
        .catch(() => {})

      throw error
    }
  })()

  return { buildId: build.id, completion }
}

function failureStatus(signal?: AbortSignal): BuildStatus {
  return signal?.aborted ? "stopped" : "error"
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.slice(0, 2000)
}

export function snapshotLabel(prompt: string): string {
  const text = prompt.trim().replace(/\s+/g, " ")
  if (text.length <= SNAPSHOT_LABEL_MAX) return text
  return `${text.slice(0, SNAPSHOT_LABEL_MAX - 3)}...`
}
