import {
  agentRunner,
  AgentBusyError,
  AgentError,
  type AgentEvent,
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
import type { ChatMessage, Usage } from "./types"
import {
  buildRepairContext,
  formatValidationErrors,
  validateWorkspace
} from "./validation"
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
const MAX_REPAIR_ATTEMPTS = 2
const REPAIR_MAX_STEPS = 4

const activeBuilds = new Set<string>()

const REPAIR_PROMPT = `The app failed TypeScript validation. Fix the reported errors in the existing app.

- Change only the files named by the errors unless one small shared fix is clearly required.
- Keep the current features and layout.
- Use write_files for full file rewrites or edit_files for small patches.
- Reply with the summary layout when the app compiles.`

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
    validate = validateWorkspace,
    onEvent,
    onUsage,
    ...runOptions
  } = options
  const manager = runOptions.manager ?? workspaces

  // Check before touching the database, otherwise a duplicate request leaves
  // behind a build row that never had a chance to run.
  if (runner.isRunning(projectId) || activeBuilds.has(projectId)) {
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

  activeBuilds.add(projectId)

  const completion = (async () => {
    try {
      const saveTurn = (messages: ChatMessage[]) =>
        store.appendMessages({ buildId: build.id, projectId, messages })

      const reportUsage = async (usage: Usage) => {
        try {
          await onUsage?.(usage)
        } catch (error) {
          console.error("usage observer failed", error)
        }

        await store.updateUsage(build.id, usage).catch((error) => {
          // Usage is bookkeeping, so a failed write must not stop the build.
          console.error("usage update failed", error)
        })
      }

      // The final done event waits until validation, repair, and the snapshot
      // are complete. Text and tool events still stream during repair.
      const forwardEvent = (event: AgentEvent) => {
        if (event.type === "done") return
        onEvent?.(event)
      }

      const result = await runner.run(projectId, prompt, {
        ...runOptions,
        mode: runOptions.mode ?? (isNewProject ? "new" : "edit"),
        context: agentContext,
        validate,
        onEvent: forwardEvent,
        onTurn: saveTurn,
        onUsage: reportUsage
      })

      let finalText = result.text
      let finishReason = result.finishReason
      let steps = result.steps
      let usage = result.usage
      let validation = await validate(projectId, manager, {
        signal: runOptions.signal
      })

      // A failed build gets a fresh context with the errors, the file tree,
      // and only the failing files. Earlier turns are not replayed.
      for (
        let attempt = 0;
        !validation.ok && attempt < MAX_REPAIR_ATTEMPTS;
        attempt += 1
      ) {
        const baseUsage = usage
        const repairContext = await buildRepairContext(
          projectId,
          manager,
          validation.errors
        )
        const repair = await runner.run(projectId, REPAIR_PROMPT, {
          ...runOptions,
          mode: "edit",
          context: repairContext,
          maxSteps: Math.min(
            runOptions.maxSteps ?? REPAIR_MAX_STEPS,
            REPAIR_MAX_STEPS
          ),
          validate,
          onEvent: forwardEvent,
          onTurn: saveTurn,
          onUsage: async (current) => {
            const combined = addUsage(baseUsage, current)
            if (combined) await reportUsage(combined)
          }
        })

        steps += repair.steps
        usage = addUsage(baseUsage, repair.usage)
        finishReason = repair.finishReason

        if (hasSummaryLayout(repair.text)) {
          finalText = repair.text
        }

        validation = await validate(projectId, manager, {
          signal: runOptions.signal
        })
      }

      if (!validation.ok) {
        throw new AgentError(
          `TypeScript validation failed:\n${formatValidationErrors(validation.errors)}`
        )
      }

      await store.finishBuild({
        buildId: build.id,
        status: "done",
        finishReason,
        usage
      })

      if (finishReason === "stop" && finalText.trim().length > 0) {
        const parsed = parseProjectSummary(finalText)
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

      onEvent?.({
        type: "done",
        text: finalText,
        finishReason,
        steps,
        usage
      })

      return {
        ...result,
        text: finalText,
        finishReason,
        steps,
        usage
      }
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
    } finally {
      activeBuilds.delete(projectId)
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

function hasSummaryLayout(text: string): boolean {
  return /^\s*(?:App\s*:|Completed\s*:)/im.test(text)
}

function addUsage(
  first: Usage | undefined,
  second: Usage | undefined
): Usage | undefined {
  if (!second) return first
  if (!first) return second

  return {
    promptTokens: first.promptTokens + second.promptTokens,
    completionTokens: first.completionTokens + second.completionTokens,
    totalTokens: first.totalTokens + second.totalTokens,
    cacheHitTokens: sumOptional(first.cacheHitTokens, second.cacheHitTokens),
    cacheMissTokens: sumOptional(
      first.cacheMissTokens,second.cacheMissTokens
      
    )
  }
}

function sumOptional(
  first: number | undefined,
  second: number | undefined
): number | undefined {
  if (first === undefined) return second
  if (second === undefined) return first
  return first + second
}







