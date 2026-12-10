import type { EventQueue, StreamEvent } from "./liveSessions"

// Small helpers for the event stream. Keeping the wire format here makes it
// easy to test without opening a socket.

const HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no"
}

export function encodeSse(event: StreamEvent): string {
  const lines: string[] = []

  if (event.seq !== undefined) lines.push(`id: ${event.seq}`)
  lines.push(`data: ${JSON.stringify(event)}`)

  return `${lines.join("\n")}\n\n`
}

export function sseResponse(
  queue: EventQueue<StreamEvent>,
  signal: AbortSignal,
  onClose: () => void
): Response {
  const encoder = new TextEncoder()
  let closed = false

  const close = () => {
    if (closed) return
    closed = true
    signal.removeEventListener("abort", close)
    queue.finish()
    onClose()
  }

  if (signal.aborted) close()
  else signal.addEventListener("abort", close, { once: true })

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      void (async () => {
        try {
          controller.enqueue(encoder.encode("retry: 3000\n\n"))

          for await (const event of queue.drain()) {
            controller.enqueue(encoder.encode(encodeSse(event)))
          }
        } catch {
          // The browser went away. There is nothing useful to do here.
        } finally {
          try {
            controller.close()
          } catch {
            // The stream may already be closed by the runtime.
          }
          close()
        }
      })()
    },

    cancel() {
      close()
    }
  })

  return new Response(stream, { headers: HEADERS })
}





