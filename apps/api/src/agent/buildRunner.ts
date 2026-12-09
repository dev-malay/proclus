import {
  agentRunner,
  AgentBusyError,
  type AgentRunner,
  type AgentRunOptions,
  type AgentRunResult
} from "./agent"
import {
  postgresTranscripts,
  type TranscriptStore
} from "./transcript"
import type { ChatMessage } from "./types"

// Wraps a normal agent run with a build row and a saved transcript. The loop
// stays unaware of Postgres, and the store can be swapped in tests.

export type TrackedBuildResult = {
  buildId: string
  result: AgentRunResult
}

export type TrackedBuildOptions = Omit<AgentRunOptions, "history" | "onTurn"> & {
  runner?: AgentRunner
  store?: TranscriptStore
}

export async function runTrackedBuild(
  projectId: string,
  prompt: string,
  options: TrackedBuildOptions = {}
): Promise<TrackedBuildResult> {
  const {
    runner = agentRunner,
    store = postgresTranscripts,
    ...runOptions
  } = options

  // Check before touching the database, otherwise a duplicate request leaves
  // behind a build row that never had a chance to run

  if (runner.isRunning(projectId)) {
    throw new AgentBusyError(projectId)
  }

  const history = await store.loadHistory(projectId)
  const build = await store.createBuild({ projectId, prompt })
  const userMessage: ChatMessage = { role: "user", content: prompt }

  try {
    await store.appendMessages({
      buildId: build.id,
      projectId,
      messages: [userMessage]
    })

    const result = await runner.run(projectId, prompt, {
      ...runOptions,
      history,
      onTurn: (messages) =>
        store.appendMessages({ buildId: build.id, projectId, messages })
    })

    await store.finishBuild({
      buildId: build.id,
      status: "done",
      finishReason: result.finishReason

    })

    return { buildId: build.id, result }
  } catch (error) {
    const status = runOptions.signal?.aborted ? "stopped" : "error"

    // The original failure matters more than a cleanup failure.
    await store
      .finishBuild({
        buildId: build.id,
        status,
        error: errorMessage(error)
      })
      .catch(() => {})

    throw error
  }
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.slice(0, 2000)
}



