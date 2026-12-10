import { afterAll, describe, expect, test } from "bun:test"
import { AgentBusyError } from "./agent"
import {
  closeLive,
  createEventQueue,
  finishLive,
  getLive,
  publish,
  startLive,
  subscribe,
  unsubscribe,
  type StreamEvent,
  type Subscriber
} from "./liveSessions"

const projects: string[] = []

function project(name: string): string {
  const id = `live-${name}-${crypto.randomUUID()}`
  projects.push(id)
  return id
}

function reader() {
  const events: StreamEvent[] = []
  let ended = false
  const subscriber: Subscriber = {
    push: (event) => {
      events.push(event)
    },
    end: () => {
      ended = true
    }
  }

  return {
    subscriber,
    events,
    isEnded: () => ended
  }
}

afterAll(() => {
  for (const id of projects) {
    const live = getLive(id)
    if (live) closeLive(live)
  }
})

describe("createEventQueue", () => {
  test("drains buffered values and then finishes", async () => {
    const queue = createEventQueue<number>()
    queue.push(1)
    queue.push(2)
    queue.finish()

    const values: number[] = []
    for await (const value of queue.drain()) values.push(value)

    expect(values).toEqual([1, 2])
  })

  test("wakes a waiting reader", async () => {
    const queue = createEventQueue<string>()
    const values: string[] = []
    const reading = (async () => {
      for await (const value of queue.drain()) values.push(value)
    })()

    queue.push("late")
    queue.finish()
    await reading

    expect(values).toEqual(["late"])
  })

  test("ignores values pushed after finish", async () => {
    const queue = createEventQueue<number>()
    queue.push(1)
    queue.finish()
    queue.push(2)

    const values: number[] = []
    for await (const value of queue.drain()) values.push(value)

    expect(values).toEqual([1])
  })
})

describe("live builds", () => {
  test("numbers events and replays the ones a reader missed", () => {
    const id = project("replay")
    const live = startLive(id)
    live.buildId = "build-1"
    const first = reader()

    const initial = subscribe(live, first.subscriber)
    expect(initial.attached).toEqual({
      type: "attached",
      buildId: "build-1",
      status: "running",
      resumed: false
    })
    expect(initial.replay).toEqual([])

    publish(live, { type: "text", delta: "a" })
    publish(live, { type: "text", delta: "b" })

    expect(first.events.map((event) => event.seq)).toEqual([1, 2])

    const second = reader()
    const resumed = subscribe(live, second.subscriber, 1)

    expect(resumed.attached).toMatchObject({ resumed: true })
    expect(resumed.replay.map((event) => event.seq)).toEqual([2])

    unsubscribe(live, first.subscriber)
    unsubscribe(live, second.subscriber)
    closeLive(live)
  })

  test("does not replay an event id that has left the buffer", () => {
    const id = project("old")
    const live = startLive(id)

    for (let index = 0; index < 1001; index += 1) {
      publish(live, { type: "text", delta: String(index) })
    }

    const sub = reader()
    const result = subscribe(live, sub.subscriber, 0)

    expect(result.attached).toMatchObject({ resumed: false })
    expect(result.replay).toEqual([])

    unsubscribe(live, sub.subscriber)
    closeLive(live)
  })

  test("rejects a second running build and replaces a finished one", () => {
    const id = project("busy")
    const live = startLive(id)

    expect(() => startLive(id)).toThrow(AgentBusyError)

    const sub = reader()
    subscribe(live, sub.subscriber)
    finishLive(live, "done")

    expect(live.status).toBe("done")
    expect(sub.isEnded()).toBe(true)
    expect(getLive(id)).toBe(live)

    const next = startLive(id)
    expect(next).not.toBe(live)
    expect(getLive(id)).toBe(next)

    closeLive(next)
  })

  test("stops publishing after the build finishes", () => {
    const id = project("frozen")
    const live = startLive(id)
    finishLive(live, "error")

    publish(live, { type: "text", delta: "too late" })

    expect(live.buffer).toEqual([])
    closeLive(live)
  })
})
