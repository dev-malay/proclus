import { describe, expect, test } from "bun:test"
import { createEventQueue, type StreamEvent } from "./liveSessions"
import { encodeSse, sseResponse } from "./sse"

describe("encodeSse", () => {
  test("includes the sequence id when there is one", () => {
    const text = encodeSse({ type: "text", delta: "hi", seq: 3 })

    expect(text).toBe('id: 3\ndata: {"type":"text","delta":"hi","seq":3}\n\n')
  })

  test("writes events without a sequence as data only", () => {
    const text = encodeSse({
      type: "attached",
      buildId: "build_1",
      status: "running",
      resumed: false
    })

    expect(text).toBe(
      'data: {"type":"attached","buildId":"build_1","status":"running","resumed":false}\n\n'
    )
  })
})

describe("sseResponse", () => {
  test("stops right away when the request is already gone", async () => {
    const queue = createEventQueue<StreamEvent>()
    const controller = new AbortController()
    controller.abort()
    let closed = false

    const response = sseResponse(queue, controller.signal, () => {
      closed = true
    })

    const body = await response.text()

    expect(body).toContain("retry: 3000")
    expect(closed).toBe(true)
  })

  test("sets stream headers and writes queued events", async () => {
    const queue = createEventQueue<StreamEvent>()
    const controller = new AbortController()
    let closed = false

    const response = sseResponse(queue, controller.signal, () => {
      closed = true
    })

    expect(response.headers.get("content-type")).toContain("text/event-stream")
    expect(response.headers.get("cache-control")).toContain("no-cache")

    queue.push({ type: "text", delta: "hello", seq: 1 })
    queue.finish()

    const body = await response.text()

    expect(body).toContain("retry: 3000")
    expect(body).toContain('id: 1\ndata: {"type":"text","delta":"hello","seq":1}')
    expect(closed).toBe(true)
  })
})
