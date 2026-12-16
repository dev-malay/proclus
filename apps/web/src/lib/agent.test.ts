import { describe, expect, test } from 'bun:test'
import {
  addTool,
  appendText,
  attachBuildUsage,
  historyToFeed,
  resumeWindow,
  setBuildError,
  setToolResult,
  toolTarget,
  type FeedItem,
  type StoredMessage
} from './agent'
import type { BuildSummary } from './api'

describe('historyToFeed', () => {
  test('turns saved turns into prompts, text, and tools', () => {
    const messages: StoredMessage[] = [
      { role: 'system', content: 'the system prompt is not chat' },
      { role: 'user', content: 'Build a timer' },
      {
        role: 'assistant',
        content: {
          text: 'Reading the app.',
          reasoning: 'opaque',
          toolCalls: [
            {
              id: 'call-1',
              name: 'read_file',
              arguments: { path: 'src/App.tsx' }
            }
          ]
        }
      },
      {
        role: 'tool',
        content: [{ id: 'call-1', content: 'file text', ok: true }]
      },
      { role: 'assistant', content: 'Done.' }
    ]

    const feed = historyToFeed(messages)

    expect(feed).toHaveLength(1)
    expect(feed[0]?.prompt).toBe('Build a timer')
    expect(feed[0]?.assistant).toEqual([
      { kind: 'text', text: 'Reading the app.' },
      {
        kind: 'tool',
        id: 'call-1',
        name: 'read_file',
        target: 'src/App.tsx',
        ok: true
      },
      { kind: 'text', text: 'Done.' }
    ])
  })

  test('starts a new block for each user prompt', () => {
    const messages: StoredMessage[] = [
      { role: 'user', content: 'First' },
      { role: 'assistant', content: 'One' },
      { role: 'user', content: 'Second' },
      { role: 'assistant', content: 'Two' }
    ]

    const feed = historyToFeed(messages)

    expect(feed.map((item) => item.prompt)).toEqual(['First', 'Second'])
    expect(feed.map((item) => item.assistant)).toEqual([
      [{ kind: 'text', text: 'One' }],
      [{ kind: 'text', text: 'Two' }]
    ])
  })

  test('attaches every result and ignores a result with no call', () => {
    const messages: StoredMessage[] = [
      { role: 'user', content: 'Touch two files' },
      {
        role: 'assistant',
        content: {
          text: '',
          toolCalls: [
            { id: 'call-a', name: 'write_file', arguments: { path: 'a.ts' } },
            { id: 'call-b', name: 'edit_file', arguments: { path: 'b.ts' } }
          ]
        }
      },
      {
        role: 'tool',
        content: [
          { id: 'call-a', content: 'ok', ok: true },
          { id: 'call-b', content: 'no match', ok: false },
          { id: 'missing', content: 'stray', ok: true }
        ]
      }
    ]

    const assistant = historyToFeed(messages)[0]?.assistant

    expect(assistant).toEqual([
      {
        kind: 'tool',
        id: 'call-a',
        name: 'write_file',
        target: 'a.ts',
        ok: true
      },
      {
        kind: 'tool',
        id: 'call-b',
        name: 'edit_file',
        target: 'b.ts',
        ok: false
      }
    ])
  })

  test('drops assistant text that has no user prompt before it', () => {
    const messages: StoredMessage[] = [
      { role: 'assistant', content: 'orphan' },
      {
        role: 'tool',
        content: [{ id: 'call-1', content: 'orphan', ok: true }]
      }
    ]

    expect(historyToFeed(messages)).toEqual([])
  })
})

describe('attachBuildUsage', () => {
  const build: BuildSummary = {
    id: 'build-1',
    prompt: 'Build it',
    status: 'error',
    finishReason: null,
    error: 'provider down',
    promptTokens: 10,
    completionTokens: 5,
    createdAt: '2026-12-15T00:00:00.000Z'
  }

  test('attaches usage and a saved failure to the matching prompt', () => {
    const items: FeedItem[] = [
      { key: 'prompt-0', prompt: 'Build it', assistant: [] }
    ]

    expect(attachBuildUsage(items, [build])[0]).toMatchObject({
      usage: { promptTokens: 10, completionTokens: 5 },
      error: 'provider down'
    })
  })

  test('does not mark a successful build as failed', () => {
    const items: FeedItem[] = [
      { key: 'prompt-0', prompt: 'Build it', assistant: [] }
    ]

    expect(
      attachBuildUsage(items, [{ ...build, status: 'done', error: null }])[0]
    ).not.toHaveProperty('error')
  })
})

describe('resumeWindow', () => {
  test('covers only the newest prompt', () => {
    const messages: StoredMessage[] = [
      { role: 'user', content: 'First' },
      { role: 'assistant', content: 'old text' },
      { role: 'user', content: 'Second' },
      {
        role: 'assistant',
        content: {
          text: 'new text',
          toolCalls: [
            {
              id: 'call-9',
              name: 'write_file',
              arguments: { path: 'src/App.tsx' }
            }
          ]
        }
      },
      {
        role: 'tool',
        content: [{ id: 'call-9', content: 'ok', ok: true }]
      },
      { role: 'assistant', content: 'tail' }
    ]

    expect(resumeWindow(messages)).toEqual({
      textLength: 'new text'.length + 'tail'.length,
      toolIds: ['call-9']
    })
  })

  test('is empty when there is no prompt to resume', () => {
    expect(resumeWindow([])).toEqual({ textLength: 0, toolIds: [] })
    expect(resumeWindow([{ role: 'assistant', content: 'orphan' }])).toEqual({
      textLength: 0,
      toolIds: []
    })
  })
})

describe('live helpers', () => {
  const base: FeedItem[] = [{ key: 'prompt-0', prompt: 'Build it', assistant: [] }]

  test('append, add, and finish a tool on the newest prompt', () => {
    const text = appendText(base, 'Hello')
    const withTool = addTool(text, {
      id: 'call-1',
      name: 'read_file',
      target: 'src/App.tsx'
    })
    const done = setToolResult(withTool, 'call-1', true)

    expect(done).toEqual([
      {
        key: 'prompt-0',
        prompt: 'Build it',
        assistant: [
          { kind: 'text', text: 'Hello' },
          {
            kind: 'tool',
            id: 'call-1',
            name: 'read_file',
            target: 'src/App.tsx',
            ok: true
          }
        ]
      }
    ])
  })

  test('does not add the same tool twice', () => {
    const once = addTool(base, { id: 'call-1', name: 'read_file' })
    const twice = addTool(once, { id: 'call-1', name: 'read_file' })

    expect(twice).toBe(once)
  })

  test('leaves a failed build on the newest prompt', () => {
    expect(setBuildError(base, 'No model key')).toEqual([
      {
        key: 'prompt-0',
        prompt: 'Build it',
        assistant: [],
        error: 'No model key'
      }
    ])
  })
})

test('toolTarget reads a path from the call arguments', () => {
  expect(toolTarget({ arguments: { path: 'src/App.tsx' } })).toBe('src/App.tsx')
  expect(toolTarget({ arguments: {} })).toBeUndefined()
  expect(toolTarget({})).toBeUndefined()
})
