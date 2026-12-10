import { AgentBusyError, type AgentEvent } from "./agent"
import type { BuildStatus } from "./transcript"

// One live build per project. A connection is only a reader here, so closing
// the tab does not stop the build. Events stay in a small buffer long enough
// for a reconnect to replay what it missed.

const BUFFER_MAX = 1000

const completedTtl = () => Number(process.env["LIVE_BUILD_TTL_MS"] ?? 60_000)

export type LiveEvent =
  | AgentEvent
  | { type: "attached"; buildId: string | null; status: BuildStatus; resumed: boolean }
  | { type: "build_failed"; message: string }
  | { type: "ping" }

export type StreamEvent = LiveEvent & { seq?: number }

export type Subscriber = {
  push: (event: StreamEvent) => void
  end: () => void
}

type Live = {
  projectId: string
  buildId: string | null
  status: BuildStatus
  subscribers: Set<Subscriber>
  buffer: StreamEvent[]
  nextId: number
  cleanup: ReturnType<typeof setTimeout> | null
}

const lives = new Map<string, Live>()

export function getLive(projectId: string): Live | undefined {
  return lives.get(projectId)
}

// Start a fresh channel for a project. A finished channel is replaced, but a
// build that is still running keeps the project busy.
export function startLive(projectId: string): Live {
  const existing = lives.get(projectId)

  if (existing?.status === "running") {
    throw new AgentBusyError(projectId)
  }

  if (existing) closeLive(existing)

  const live: Live = {
    projectId,
    buildId: null,
    status: "running",
    subscribers: new Set(),
    buffer: [],
    nextId: 1,
    cleanup: null
  }

  lives.set(projectId, live)
  return live
}

export function publish(live: Live, event: LiveEvent): void {
  if (live.status !== "running") return

  const streamed: StreamEvent = { ...event, seq: live.nextId }
  live.nextId += 1
  live.buffer.push(streamed)
  if (live.buffer.length > BUFFER_MAX) live.buffer.shift()

  for (const subscriber of live.subscribers) subscriber.push(streamed)
}

export function finishLive(live: Live, status: BuildStatus): void {
  if (live.status !== "running") return

  live.status = status

  for (const subscriber of live.subscribers) subscriber.end()
  live.subscribers.clear()

  if (live.cleanup) clearTimeout(live.cleanup)
  live.cleanup = setTimeout(() => {
    if (lives.get(live.projectId) === live) lives.delete(live.projectId)
  }, completedTtl())
}

export function closeLive(live: Live): void {
  if (live.cleanup) clearTimeout(live.cleanup)
  for (const subscriber of live.subscribers) subscriber.end()
  live.subscribers.clear()

  if (lives.get(live.projectId) === live) lives.delete(live.projectId)
}

export type Subscription = {
  attached: LiveEvent
  replay: StreamEvent[]
}

// `after` comes from the SSE resume id. If it is too old for the buffer, the
// caller gets no replay and should reload the saved transcript instead.
export function subscribe(
  live: Live,
  subscriber: Subscriber,
  after?: number
): Subscription {
  live.subscribers.add(subscriber)

  const oldest = live.buffer[0]?.seq ?? live.nextId

  if (after !== undefined && after + 1 >= oldest) {
    return {
      attached: attachedEvent(live, true),
      replay: live.buffer.filter((event) => (event.seq ?? 0) > after)
    }
  }

  return {
    attached: attachedEvent(live, false),
    replay: after === undefined ? [...live.buffer] : []
  }
}

export function unsubscribe(live: Live, subscriber: Subscriber): void {
  live.subscribers.delete(subscriber)
}

function attachedEvent(live: Live, resumed: boolean): LiveEvent {
  return {
    type: "attached",
    buildId: live.buildId,
    status: live.status,
    resumed
  }

}

// Small async queue for SSE writes. One consumer drains it, and finish lets
// the stream close on its own terms.
export type EventQueue<T> = {
  push(value: T): void
  finish(): void
  drain(): AsyncGenerator<T>
}

export function createEventQueue<T>(): EventQueue<T> {
  const values: T[] = []
  let done = false
  let wake: (() => void) | null = null

  const notify = () => {
    if (!wake) return
    wake()
    wake = null
  }

  return {
    push(value) {
      if (done) return
      values.push(value)
      notify()
    },

    finish() {
      done = true
      notify()
    },

    async *drain() {
      while (true) {
        if (values.length > 0) {
          yield values.shift()!
          continue
        }

        if (done) return

        await new Promise<void>((resolve) => {
          wake = resolve
        })
      }
    }
  }
}

































