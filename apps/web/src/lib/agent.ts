// Shapes for the builder conversation. The api keeps provider messages, so
// this turns them into the small feed the chat renders: prompts, text, and
// tool activity.

import type { BuildSummary } from './api'

export type StoredToolCall = {
  id: string
  name: string
  arguments: Record<string, unknown>
}

export type StoredToolResult = {
  id: string
  content: string
  ok: boolean
}

export type StoredAssistant = {
  text: string
  reasoning?: string
  toolCalls: StoredToolCall[]
}

export type StoredMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | StoredAssistant }
  | { role: 'tool'; content: StoredToolResult[] }

export type BuildStatus = 'running' | 'done' | 'error' | 'stopped'

export type BuildEvent =
  | { type: 'text'; delta: string; seq?: number }
  | { type: 'reasoning'; delta: string; seq?: number }
  | { type: 'tool_start'; id: string; name: string; target?: string; seq?: number }
  | { type: 'tool_result'; id: string; name: string; ok: boolean; seq?: number }
  | {
      type: 'done'
      text: string
      finishReason: string
      steps: number
      usage?: BuildUsage
      seq?: number
    }
  | { type: 'attached'; buildId: string | null; status: BuildStatus; resumed: boolean; seq?: number }
  | { type: 'build_failed'; message: string; seq?: number }
  | { type: 'ping'; seq?: number }

export type TextPart = {
  kind: 'text'
  text: string
}

export type ToolPart = {
  kind: 'tool'
  id: string
  name: string
  target?: string
  ok?: boolean
}

export type FeedPart = TextPart | ToolPart

export type AssistantFeed = FeedPart[]

export type BuildUsage = {
  promptTokens: number
  completionTokens: number
}

export type FeedItem = {
  key: string
  prompt: string
  assistant: AssistantFeed
  error?: string
  usage?: BuildUsage
}

// Text and tools already saved for the build that is still running. A reconnect
// replays those events, so the chat skips them instead of printing duplicates.

export type ResumeWindow = {
  textLength: number
  toolIds: string[]
}

export function historyToFeed(messages: StoredMessage[]): FeedItem[] {
  const items: FeedItem[] = []
  let current: FeedItem | undefined
  let tools = new Map<string, ToolPart>()

  messages.forEach((message, index) => {
    if (message.role === 'system') return

    if (message.role === 'user') {
      current = {
        key: `prompt-${index}`,
        prompt: message.content,
        assistant: []
      }
      items.push(current)
      tools = new Map()
      return
    }

    const item = current
    if (!item) return

    if (message.role === 'assistant') {
      if (typeof message.content === 'string') {
        pushText(item.assistant, message.content)
        return
      }

      pushText(item.assistant, message.content.text)

      for (const call of message.content.toolCalls ?? []) {
        const part: ToolPart = {
          kind: 'tool',
          id: call.id,
          name: call.name,
          target: toolTarget(call)
        }
        item.assistant.push(part)
        tools.set(call.id, part)
      }
      return
    }

    if (message.role === 'tool') {
      for (const result of message.content) {
        const part = tools.get(result.id)
        if (part) part.ok = result.ok
      }
    }
  })

  return items
}

// Build rows store the prompt, the token totals, and the failure. Matching by
// prompt keeps duplicated prompts in order and leaves legacy messages without
// usage alone.
export function attachBuildUsage(
  items: FeedItem[],
  builds: BuildSummary[]
): FeedItem[] {
  let cursor = 0

  return items.map((item) => {
    const index = builds.findIndex(
      (build, position) => position >= cursor && build.prompt === item.prompt
    )
    if (index === -1) return item

    cursor = index + 1
    const build = builds[index]
    if (!build) return item

    const failed = build.status === 'error' || build.status === 'stopped'

    return {
      ...item,
      usage: {
        promptTokens: build.promptTokens,
        completionTokens: build.completionTokens
      },
      ...(failed
        ? {
            error:
              build.error ?? 'The build failed. Send another message to retry.'
          }
        : {})
    }
  })
}

export function setBuildUsage(items: FeedItem[], usage: BuildUsage): FeedItem[] {
  const last = items[items.length - 1]
  if (!last) return items

  return [...items.slice(0, -1), { ...last, usage }]
}

export function resumeWindow(messages: StoredMessage[]): ResumeWindow {
  const last = historyToFeed(messages).at(-1)
  if (!last) return { textLength: 0, toolIds: [] }

  let textLength = 0
  const toolIds: string[] = []

  for (const part of last.assistant) {
    if (part.kind === 'text') textLength += part.text.length
    else toolIds.push(part.id)
  }

  return { textLength, toolIds }
}

export function toolTarget(call: { arguments?: Record<string, unknown> }): string | undefined {
  const target = call.arguments?.['path']
  return typeof target === 'string' ? target : undefined
}

// Live events always land on the newest prompt. The helpers below keep the
// updates immutable so React sees a new feed without rebuilding every block.

export function appendText(items: FeedItem[], delta: string): FeedItem[] {
  if (!delta) return items

  const last = items[items.length - 1]
  if (!last) return items

  const assistant = [...last.assistant]
  const tail = assistant[assistant.length - 1]

  if (tail?.kind === 'text') {
    assistant[assistant.length - 1] = { kind: 'text', text: tail.text + delta }
  } else {
    assistant.push({ kind: 'text', text: delta })
  }

  return [...items.slice(0, -1), { ...last, assistant }]
}

export function addTool(
  items: FeedItem[],
  tool: { id: string; name: string; target?: string }
): FeedItem[] {
  const last = items[items.length - 1]
  if (!last) return items

  const exists = last.assistant.some(
    (part) => part.kind === 'tool' && part.id === tool.id
  )
  if (exists) return items

  const assistant: AssistantFeed = [
    ...last.assistant,
    { kind: 'tool', id: tool.id, name: tool.name, target: tool.target }
  ]
  return [...items.slice(0, -1), { ...last, assistant }]
}

export function setToolResult(items: FeedItem[], id: string, ok: boolean): FeedItem[] {
  const index = items.findIndex((item) =>
    item.assistant.some((part) => part.kind === 'tool' && part.id === id)
  )
  const item = items[index]
  if (!item) return items

  const assistant = item.assistant.map((part) =>
    part.kind === 'tool' && part.id === id ? { ...part, ok } : part
  )
  const next = [...items]
  next[index] = { ...item, assistant }

  return next
}

export function setBuildError(items: FeedItem[], message: string): FeedItem[] {
  const last = items[items.length - 1]
  if (!last) return items

  return [...items.slice(0, -1), { ...last, error: message }]
}

function pushText(parts: AssistantFeed, text: string) {
  if (!text) return
  parts.push({ kind: 'text', text })
}



