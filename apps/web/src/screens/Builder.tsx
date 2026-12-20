import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  ArrowUp,
  Check,
  CircleAlert,
  Code2,
  Download,
  ExternalLink,
  FilePlus2,
  FileText,
  FolderOpen,
  History,
  LoaderCircle,
  Pencil,
  RotateCw,
  Trash2,
  WifiOff,
  Wrench,
  X
} from 'lucide-react'
import {
  API,
  authed,
  codeDownloadUrl,
  listBuilds,
  listCodeFiles,
  listSnapshots,
  postJSON,
  readCodeFile,
  restoreSnapshot,
  type CodeFile,
  type CodeFileContent,
  type Project,
  type Snapshot
} from '@/lib/api'
import {
  addTool,
  appendText,
  attachBuildUsage,
  historyToFeed,
  resumeWindow,
  setBuildError,
  setBuildUsage,
  setToolResult,
  type BuildEvent,
  type FeedItem,
  type StoredMessage,
  type ToolPart
} from '@/lib/agent'

// Give a lost stream a few missed heartbeats before calling the build offline.
const STALE_STREAM_MS = 15_000

type PreviewState =
  | { status: 'starting'; url: null }
  | { status: 'ready'; url: string }
  | { status: 'error'; url: null; message: string }

// The project workspace: conversation on the left, the generated app on the
// right. History comes from Postgres, live turns from the project event stream.
export function Builder({
  project,
  firstPrompt,
  onBack
}: {
  project: Project
  firstPrompt?: string
  onBack: () => void
}) {
  const [feed, setFeed] = useState<FeedItem[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [working, setWorkingState] = useState(false)
  const [connection, setConnection] = useState<'idle' | 'live' | 'lost'>('idle')
  const [preview, setPreview] = useState<PreviewState>({ status: 'starting', url: null })
  const [previewKey, setPreviewKey] = useState(0)
  const [pane, setPane] = useState<'preview' | 'code' | 'history'>('preview')
  const [snapshots, setSnapshots] = useState<Snapshot[]>([])
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyError, setHistoryError] = useState<string | null>(null)
  const [restoringSnapshotId, setRestoringSnapshotId] = useState<string | null>(null)
  const [restoreError, setRestoreError] = useState<string | null>(null)
  const [codeFiles, setCodeFiles] = useState<CodeFile[]>([])
  const [codeLoading, setCodeLoading] = useState(false)
  const [codeError, setCodeError] = useState<string | null>(null)
  const [selectedCodePath, setSelectedCodePath] = useState<string | null>(null)
  const [codeFile, setCodeFile] = useState<CodeFileContent | null>(null)
  const [codeFileLoading, setCodeFileLoading] = useState(false)
  const [codeFileError, setCodeFileError] = useState<string | null>(null)

  const workingRef = useRef(false)
  const sourceRef = useRef<EventSource | null>(null)
  const previewRequestRef = useRef(0)
  const historyRequestRef = useRef(0)
  const codeListRequestRef = useRef(0)
  const codeFileRequestRef = useRef(0)
  const selectedCodeRef = useRef<string | null>(null)
  const restoringSnapshotRef = useRef(false)
  const skipRef = useRef<{ textLength: number; toolIds: Set<string> } | null>(null)
  const sendingRef = useRef(false)
  const startedRef = useRef(false)
  const bootedRef = useRef<string | null>(null)
  const staleRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)

  const setWorking = useCallback((value: boolean) => {
    workingRef.current = value
    setWorkingState(value)
  }, [])

  const clearStale = useCallback(() => {
    if (!staleRef.current) return
    clearTimeout(staleRef.current)
    staleRef.current = null
  }, [])

  const closeStream = useCallback(() => {
    clearStale()
    sourceRef.current?.close()
    sourceRef.current = null
  }, [clearStale])

  // Ask the API for the project preview. Repeated calls reuse the same server,
  // and a newer request wins so a slow answer cannot replace a fresh one.
  const loadPreview = useCallback(async () => {
    const request = previewRequestRef.current + 1
    previewRequestRef.current = request

    try {
      const res = await postJSON(`/projects/${project.id}/preview`, {})
      if (previewRequestRef.current !== request) return

      const body = (await res.json().catch(() => null)) as {
        url?: string
        message?: string
      } | null

      if (!res.ok) {
        setPreview({
          status: 'error',
          url: null,
          message: previewFailure(res.status, body?.message)
        })
        return
      }

      if (!body?.url) {
        setPreview({
          status: 'error',
          url: null,
          message: 'The preview did not return an address.'
        })
        return
      }

      setPreview({ status: 'ready', url: body.url })
      setPreviewKey((current) => current + 1)
    } catch {
      if (previewRequestRef.current !== request) return

      setPreview({
        status: 'error',
        url: null,
        message: 'Could not reach the preview server. Try again.'
      })
    }
  }, [project.id])

  // Load the project snapshot history. A newer request wins.
  const loadSnapshots = useCallback(async () => {
    const request = historyRequestRef.current + 1
    historyRequestRef.current = request
    setHistoryLoading(true)
    setHistoryError(null)

    try {
      const rows = await listSnapshots(project.id)
      if (historyRequestRef.current !== request) return
      setSnapshots(rows)
    } catch {
      if (historyRequestRef.current !== request) return
      setHistoryError('Could not load snapshot history.')
    } finally {
      if (historyRequestRef.current === request) setHistoryLoading(false)
    }
  }, [project.id])

  // Load one workspace file. A newer request wins.
  const loadCodeFile = useCallback(
    async (path: string) => {
      const request = codeFileRequestRef.current + 1
      codeFileRequestRef.current = request
      setCodeFileLoading(true)
      setCodeFileError(null)

      try {
        const file = await readCodeFile(project.id, path)
        if (codeFileRequestRef.current !== request) return
        setCodeFile(file)
      } catch (error) {
        if (codeFileRequestRef.current !== request) return
        setCodeFile(null)
        setCodeFileError(
          error instanceof Error ? error.message : 'Could not load this file.'
        )
      } finally {
        if (codeFileRequestRef.current === request) setCodeFileLoading(false)
      }
    },
    [project.id]
  )

  // Load the current file list after a build or when the code pane opens.
  // Keep the selected file when it still exists, otherwise pick a key file.
  const loadCodeFiles = useCallback(
    async (preferredPath?: string) => {
      const request = codeListRequestRef.current + 1
      codeListRequestRef.current = request
      setCodeLoading(true)
      setCodeError(null)

      try {
        const files = await listCodeFiles(project.id)
        if (codeListRequestRef.current !== request) return
        setCodeFiles(files)

        const current = preferredPath ?? selectedCodeRef.current
        const next =
          current && files.some((file) => file.path === current)
            ? current
            : defaultCodePath(files)

        selectedCodeRef.current = next
        setSelectedCodePath(next)

        if (next) {
          void loadCodeFile(next)
        } else {
          codeFileRequestRef.current += 1
          setCodeFile(null)
          setCodeFileLoading(false)
          setCodeFileError(null)
        }
      } catch (error) {
        if (codeListRequestRef.current !== request) return
        setCodeError(
          error instanceof Error ? error.message : 'Could not load project files.'
        )
      } finally {
        if (codeListRequestRef.current === request) setCodeLoading(false)
      }
    },
    [loadCodeFile, project.id]
  )

  const selectCodeFile = useCallback(
    (path: string) => {
      selectedCodeRef.current = path
      setSelectedCodePath(path)
      void loadCodeFile(path)
    },
    [loadCodeFile]
  )

  // Restore a snapshot, then refresh history, code, and the preview.
  const restoreProjectSnapshot = useCallback(
    async (snapshotId: string) => {
      if (workingRef.current || restoringSnapshotRef.current) return

      restoringSnapshotRef.current = true
      setRestoringSnapshotId(snapshotId)
      setRestoreError(null)

      try {
        await restoreSnapshot(project.id, snapshotId)
        setPreview({ status: 'starting', url: null })
        await Promise.all([loadSnapshots(), loadCodeFiles(), loadPreview()])
      } catch (error) {
        setRestoreError(
          error instanceof Error
            ? error.message
            : 'Could not restore this snapshot. Try again.'
        )
      } finally {
        restoringSnapshotRef.current = false
        setRestoringSnapshotId(null)
      }
    },
    [loadCodeFiles, loadPreview, loadSnapshots, project.id]
  )

  const onStreamEvent = useCallback(
    (event: BuildEvent) => {
      switch (event.type) {
        case 'attached':
          setConnection('live')
          setWorking(event.status === 'running')
          break

        case 'text': {
          const skip = skipRef.current
          let delta = event.delta

          if (skip && skip.textLength > 0) {
            if (delta.length <= skip.textLength) {
              skip.textLength -= delta.length
              break
            }

            delta = delta.slice(skip.textLength)
            skip.textLength = 0
          }
          if (delta) setFeed((current) => appendText(current, delta))
          break
        }

        case 'tool_start':
          if (skipRef.current?.toolIds.has(event.id)) break
          setFeed((current) =>
            addTool(current, {
              id: event.id,
              name: event.name,
              target: event.target
            })
          )
          break

        case 'tool_result':
          if (skipRef.current?.toolIds.has(event.id)) break
          setFeed((current) => setToolResult(current, event.id, event.ok))
          break

          
        case 'done': {
          const usage = event.usage
          if (usage) setFeed((current) => setBuildUsage(current, usage))
          setWorking(false)
          setConnection('idle')
          closeStream()
          void loadPreview()
          void loadSnapshots()
          void loadCodeFiles()
          break
        }

        case 'build_failed':
          setFeed((current) => setBuildError(current, event.message))
          setWorking(false)
          setConnection('idle')
          closeStream()
          void loadSnapshots()
          void loadCodeFiles()
          break

        case 'reasoning':
        case 'ping':
          break
      }
    },
    [closeStream, loadCodeFiles, loadPreview, loadSnapshots, setWorking]
  )

  const connect = useCallback(() => {
    closeStream()

    const source = new EventSource(`${API}/projects/${project.id}/events`, {
      withCredentials: true
    })
    sourceRef.current = source

    source.onopen = () => {
      if (sourceRef.current !== source) return
      setConnection('live')
    }

    source.onmessage = (message) => {
      if (sourceRef.current !== source) return

      clearStale()
      setConnection('live')

      const event = parseEvent(message.data)
      if (event) onStreamEvent(event)
    }

    source.onerror = () => {
      if (sourceRef.current !== source) return

      setConnection('lost')

      // No channel means no build to watch. Stop the browser retry loop.
      if (!workingRef.current) {
        source.close()
        sourceRef.current = null
        setConnection('idle')
        return
      }

      if (staleRef.current) return

      staleRef.current = setTimeout(() => {
        staleRef.current = null
        if (sourceRef.current !== source) return

        source.close()
        sourceRef.current = null
        setWorking(false)
        setConnection('idle')
      }, STALE_STREAM_MS)
    }
  }, [clearStale, closeStream, onStreamEvent, project.id, setWorking])

  const startBuild = useCallback(
    async (prompt: string): Promise<boolean> => {
      const text = prompt.trim()
      if (!text || sendingRef.current) return false

      sendingRef.current = true
      stickRef.current = true
      setNotice(null)
      setWorking(true)
      setConnection('idle')
      skipRef.current = null
      closeStream()

      const key = `prompt-${Date.now()}`
      setFeed((current) => [...current, { key, prompt: text, assistant: [] }])

      try {
        const res = await postJSON(`/projects/${project.id}/builds`, { prompt: text })

        if (res.status === 409) {
          setFeed((current) => current.filter((item) => item.key !== key))
          setWorking(false)
          setNotice('A build is already running for this project.')
          connect()
          return false
        }

        if (!res.ok) {
          setWorking(false)
          setFeed((current) => setBuildError(current, startFailure(res.status)))
          return false
        }

        connect()
        return true
      } catch {
        setWorking(false)
        setFeed((current) =>
          setBuildError(
            current,
            'Could not reach the builder. Check the server and try again.'
          )
        )
        return false
      } finally {
        sendingRef.current = false
      }
    },
    [closeStream, connect, project.id, setWorking]
  )

  useEffect(() => {
    let alive = true

    if (bootedRef.current !== project.id) {
      bootedRef.current = project.id
      startedRef.current = false
    }

    // The reset waits a tick so React does not see state writes in the effect
    // body. The history fetch is asynchronous, so nothing can race the reset.
    queueMicrotask(() => {
      if (!alive) return
      setLoading(true)
      setLoadError(null)
      setNotice(null)
      setWorking(false)
      setFeed([])
      setPane('preview')
      setSnapshots([])
      setHistoryLoading(false)
      setHistoryError(null)
      setRestoringSnapshotId(null)
      setRestoreError(null)
      restoringSnapshotRef.current = false
      setCodeFiles([])
      setCodeLoading(false)
      setCodeError(null)
      setSelectedCodePath(null)
      setCodeFile(null)
      setCodeFileLoading(false)
      setCodeFileError(null)
      selectedCodeRef.current = null
      historyRequestRef.current += 1
      codeListRequestRef.current += 1
      codeFileRequestRef.current += 1
      skipRef.current = null
      closeStream()
    })

    void (async () => {
      let history: StoredMessage[] = []

      try {
        const res = await fetch(`${API}/projects/${project.id}/messages`, authed)
        if (!res.ok) throw new Error(String(res.status))
        history = (await res.json()) as StoredMessage[]
      } catch {
        if (alive) setLoadError('Could not load earlier messages.')
      }

      const builds = await listBuilds(project.id)

      if (!alive) return

      const items = attachBuildUsage(historyToFeed(history), builds)
      const window = resumeWindow(history)

      setFeed(items)
      skipRef.current = {
        textLength: window.textLength,
        toolIds: new Set(window.toolIds)
      }
      setLoading(false)
      connect()

      // A fresh project carries the prompt from the home screen. Start it once,
      // after history loads, so a refresh mid-build does not start a duplicate.
      if (firstPrompt && items.length === 0 && !startedRef.current) {
        startedRef.current = true
        void startBuild(firstPrompt)
      }
    })()

    return () => {
      alive = false
      codeListRequestRef.current += 1
      codeFileRequestRef.current += 1
      closeStream()
    }
  }, [closeStream, connect, firstPrompt, project.id, setWorking, startBuild])

  // Start the preview as soon as the builder opens. The API reuses a running
  // server, so StrictMode's second setup is harmless.
  useEffect(() => {
    let alive = true

    queueMicrotask(() => {
      if (alive) void loadPreview()
    })

    return () => {
      alive = false
      previewRequestRef.current += 1
    }
  }, [loadPreview])

  // Snapshot history loads with the project so the tab has a current count.
  useEffect(() => {
    let alive = true

    queueMicrotask(() => {
      if (alive) void loadSnapshots()
    })

    return () => {
      alive = false
      historyRequestRef.current += 1
    }
  }, [loadSnapshots])

  useEffect(() => {
    const el = scrollRef.current
    if (!el || !stickRef.current) return
    el.scrollTop = el.scrollHeight
  }, [feed, working, loading])

  function trackScroll() {
    const el = scrollRef.current
    if (!el) return
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64
  }

  async function send() {
    const text = draft.trim()
    if (
      !text ||
      workingRef.current ||
      sendingRef.current ||
      restoringSnapshotRef.current
    ) {
      return
    }

    setDraft('')
    const started = await startBuild(text)
    if (!started) setDraft(text)
  }

  function retryPreview() {
    setPreview({ status: 'starting', url: null })
    void loadPreview()
  }

  function openHistory() {
    setPane('history')
    void loadSnapshots()
  }

  function openCode() {
    setPane('code')
    void loadCodeFiles()
  }

  const state = loading
    ? 'loading'
    : working
      ? connection === 'lost'
        ? 'lost'
        : 'working'
      : 'ready'

  const stateLabel =
    state === 'loading'
      ? 'Loading'
      : state === 'lost'
        ? 'Reconnecting'
        : state === 'working'
          ? 'Working'
          : 'Ready'

  const stateDot =
    state === 'lost'
      ? 'bg-destructive'
      : state === 'working'
        ? 'animate-pulse bg-brand'
        : 'bg-muted-foreground/40'

  const previewLabel =
    preview.status === 'ready'
      ? 'Live'
      : preview.status === 'starting'
        ? 'Starting'
        : 'Offline'

  const previewDot =
    preview.status === 'ready'
      ? 'bg-brand'
      : preview.status === 'starting'
        ? 'animate-pulse bg-brand'
        : 'bg-destructive'

  return (
    <div className="grid h-dvh grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)_minmax(0,1fr)] overflow-hidden bg-background text-foreground md:grid-cols-[420px_minmax(0,1fr)] md:grid-rows-1">
      <aside className="flex min-h-0 min-w-0 flex-col border-b border-border md:border-r md:border-b-0">
        <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-3">
          <button
            onClick={onBack}
            aria-label="Back to projects"
            className="grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ArrowLeft className="size-4" />
          </button>
          <span className="min-w-0 flex-1 truncate text-sm font-medium">{project.name}</span>
          <span className="ml-auto flex shrink-0 items-center gap-1.5 font-mono text-[10px] tracking-[0.12em] text-muted-foreground uppercase">
            <span className={`size-1.5 rounded-full ${stateDot}`} />
            {stateLabel}
          </span>
        </header>

        <div
          ref={scrollRef}
          onScroll={trackScroll}
          className="min-h-0 flex-1 overflow-y-auto px-4 py-6"
        >
          {loadError ? (
            <div className="mb-4 flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs leading-relaxed text-destructive">
              <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
              <span>{loadError}</span>
            </div>
          ) : null}

          {loading ? (
            <div className="space-y-4">
              <div className="ml-auto h-16 w-2/3 animate-pulse rounded-[10px] bg-card" />
              <div className="h-24 w-full animate-pulse rounded-[10px] bg-card" />
            </div>
          ) : feed.length === 0 ? (
            <div className="grid h-full place-items-center px-6 text-center">
              <div>
                <p className="font-mono text-[11px] tracking-[0.18em] text-brand uppercase">
                  Builder
                </p>
                <p className="mt-3 max-w-[280px] text-sm leading-relaxed text-muted-foreground">
                  Describe the change you want. The agent reads and edits the project as it
                  works.
                </p>
              </div>
            </div>
          ) : (
            <div className="space-y-8">
              {feed.map((item, index) => (
                <div key={item.key} className="space-y-4">
                  <div className="flex justify-end">
                    <div className="max-w-[85%] rounded-xl border border-border bg-card px-4 py-3 text-sm leading-relaxed break-words whitespace-pre-wrap">
                      {item.prompt}
                    </div>
                  </div>
                  <AssistantBlock
                    item={item}
                    live={working && index === feed.length - 1}
                  />
                </div>
              ))}
            </div>
          )}
        </div>

        {connection === 'lost' && working ? (
          <div className="flex shrink-0 items-center gap-2 border-t border-border bg-brand-soft px-4 py-2 text-xs text-brand">
            <WifiOff className="size-3.5 shrink-0" />
            Connection lost. Reconnecting...
          </div>
        ) : null}

        <div className="shrink-0 border-t border-border p-3">
          {notice ? (
            <div className="mb-2 flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs leading-relaxed text-destructive">
              <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
              <span>{notice}</span>
            </div>
          ) : null}

          <div className="rounded-2xl border border-input bg-field px-3 pt-2.5 pb-2 transition-[border-color,box-shadow] focus-within:border-foreground/30 focus-within:shadow-[0_0_32px_-14px_rgb(198_218_255/0.55)]">
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  void send()
                }
              }}
              rows={2}
              maxLength={100_000}
              aria-label="Message the builder"
              placeholder={
                working
                  ? 'The builder is working...'
                  : 'Describe a change, fix, or new feature'
              }
              className="block w-full resize-none bg-transparent text-sm leading-relaxed text-foreground placeholder:text-muted-foreground focus:outline-none"
            />
            <div className="mt-1 flex items-center justify-between gap-3">
              <span className="text-[11px] text-muted-foreground">
                {restoringSnapshotId
                  ? 'Restoring snapshot'
                  : working
                    ? 'Wait for this build to finish'
                    : 'Enter to send, Shift+Enter for a new line'}
              </span>
              <button
                type="button"
                onClick={() => void send()}
                disabled={!draft.trim() || working || restoringSnapshotId !== null}
                aria-label="Send message"
                className="grid size-8 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
              >
                <ArrowUp className="size-4" />
              </button>
            </div>
          </div>
        </div>
      </aside>

      <main className="min-h-0 min-w-0 p-3 md:p-5">
        <div className="flex h-full flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-[0_0_60px_-24px_rgb(198_218_255/0.28)]">
          <div className="flex h-11 shrink-0 items-center justify-between border-b border-border px-2">
            <div className="no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
              <button
                type="button"
                onClick={() => setPane('preview')}
                aria-pressed={pane === 'preview'}
                className={`flex h-8 shrink-0 items-center gap-2 rounded-md px-2 font-mono text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-2.5 ${
                  pane === 'preview'
                    ? 'bg-accent text-foreground'
                    : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                }`}
              >
                <span className={`size-1.5 rounded-full ${previewDot}`} />
                <span>Preview</span>
                <span className="text-muted-foreground/60">{previewLabel}</span>
              </button>
              <button
                type="button"
                onClick={openCode}
                aria-pressed={pane === 'code'}
                className={`flex h-8 shrink-0 items-center gap-2 rounded-md px-2 font-mono text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-2.5 ${
                  pane === 'code'
                    ? 'bg-accent text-foreground'
                    : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                }`}
              >
                <Code2 className="size-3.5" />
                <span>Code</span>
                {codeFiles.length > 0 ? (
                  <span className="rounded-full border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    {codeFiles.length}
                  </span>
                ) : null}
              </button>
              <button
                type="button"
                onClick={openHistory}
                aria-pressed={pane === 'history'}
                className={`flex h-8 shrink-0 items-center gap-2 rounded-md px-2 font-mono text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-2.5 ${
                  pane === 'history'
                    ? 'bg-accent text-foreground'
                    : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                }`}
              >
                <History className="size-3.5" />
                <span>History</span>
                {snapshots.length > 0 ? (
                  <span className="rounded-full border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    {snapshots.length}
                  </span>
                ) : null}
              </button>
            </div>
            <div className="flex shrink-0 items-center gap-1 text-muted-foreground">
              {pane === 'preview' ? (
                <>
                  <button
                    type="button"
                    onClick={() => void loadPreview()}
                    disabled={preview.status !== 'ready'}
                    aria-label="Reload preview"
                    className="grid size-8 place-items-center rounded-md transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
                  >
                    <RotateCw className="size-4" />
                  </button>
                  {preview.status === 'ready' ? (
                    <a
                      href={preview.url}
                      target="_blank"
                      rel="noreferrer"
                      aria-label="Open preview in a new tab"
                      className="grid size-8 place-items-center rounded-md transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <ExternalLink className="size-4" />
                    </a>
                  ) : (
                    <button
                      type="button"
                      disabled
                      aria-label="Open preview in a new tab"
                      className="grid size-8 place-items-center rounded-md transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
                    >
                      <ExternalLink className="size-4" />
                    </button>
                  )}
                </>
              ) : pane === 'code' ? (
                <>
                  <button
                    type="button"
                    onClick={() => void loadCodeFiles()}
                    disabled={codeLoading}
                    aria-label="Refresh project code"
                    className="grid size-8 place-items-center rounded-md transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
                  >
                    <RotateCw className={`size-4 ${codeLoading ? 'animate-spin' : ''}`} />
                  </button>
                  {codeFiles.length > 0 ? (
                    <a
                      href={codeDownloadUrl(project.id)}
                      download
                      aria-label="Download project source"
                      className="grid size-8 place-items-center rounded-md transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <Download className="size-4" />
                    </a>
                  ) : (
                    <button
                      type="button"
                      disabled
                      aria-label="Download project source"
                      className="grid size-8 place-items-center rounded-md transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
                    >
                      <Download className="size-4" />
                    </button>
                  )}
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => void loadSnapshots()}
                  disabled={historyLoading}
                  aria-label="Refresh snapshot history"
                  className="grid size-8 place-items-center rounded-md transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
                >
                  <RotateCw
                    className={`size-4 ${historyLoading ? 'animate-spin' : ''}`}
                  />
                </button>
              )}
            </div>
          </div>

          {pane === 'preview' ? (
            <div className="relative flex-1 bg-background">
              {preview.status === 'ready' ? (
                <iframe
                  key={previewKey}
                  src={preview.url}
                  title={`${project.name} preview`}
                  className="absolute inset-0 size-full border-0 bg-white"
                />
              ) : (
                <>
                  <div
                    className="absolute inset-0"
                    style={{
                      backgroundImage:
                        'radial-gradient(circle, rgb(215 229 255 / 0.1) 1px, transparent 1px)',
                      backgroundSize: '18px 18px'
                    }}
                  />
                  <div className="relative grid h-full place-items-center px-6 text-center">
                    {preview.status === 'starting' ? (
                      <div>
                        <LoaderCircle className="mx-auto size-5 animate-spin text-brand" />
                        <p className="mt-3 font-mono text-[11px] tracking-[0.18em] text-brand uppercase">
                          Starting
                        </p>
                        <p className="mt-2 text-sm text-muted-foreground">
                          Bringing the preview up.
                        </p>
                      </div>
                    ) : (
                      <div>
                        <CircleAlert className="mx-auto size-5 text-destructive" />
                        <p className="mt-3 font-mono text-[11px] tracking-[0.18em] text-destructive uppercase">
                          Offline
                        </p>
                        <p className="mt-2 max-w-[280px] text-sm leading-relaxed text-muted-foreground">
                          {preview.message}
                        </p>
                        <button
                          type="button"
                          onClick={retryPreview}
                          className="mt-4 rounded-md border border-input bg-card px-3 py-1.5 text-xs font-medium transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          Try again
                        </button>
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          ) : pane === 'code' ? (
            <CodeBrowser
              files={codeFiles}
              loading={codeLoading}
              error={codeError}
              selectedPath={selectedCodePath}
              file={codeFile}
              fileLoading={codeFileLoading}
              fileError={codeFileError}
              onSelect={selectCodeFile}
              onRetry={() => void loadCodeFiles()}
            />
          ) : (
            <SnapshotHistory
              snapshots={snapshots}
              loading={historyLoading}
              error={historyError}
              restoringId={restoringSnapshotId}
              restoreError={restoreError}
              restoreDisabled={working}
              onRestore={(snapshotId) => void restoreProjectSnapshot(snapshotId)}
              onRetry={() => void loadSnapshots()}
            />
          )}
        </div>
      </main>
    </div>
  )
}

function AssistantBlock({ item, live }: { item: FeedItem; live: boolean }) {
  const hasContent = item.assistant.length > 0 || item.error || live
  if (!hasContent) return null

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-1.5 font-mono text-[10px] tracking-[0.14em] text-muted-foreground uppercase">
        <span className="size-1.5 rounded-full bg-brand" />
        Builder
      </div>

      {item.assistant.map((part, index) =>
        part.kind === 'text' ? (
          <p
            key={`text-${index}`}
            className="text-sm leading-relaxed break-words whitespace-pre-wrap text-foreground/90"
          >
            {part.text}
          </p>
        ) : (
          <ToolRow key={part.id} tool={part} live={live} />
        )
      )}

      {item.usage ? (
        <p
          className="font-mono text-[10px] tracking-[0.12em] text-muted-foreground uppercase"
          title={`${item.usage.promptTokens.toLocaleString()} prompt tokens, ${item.usage.completionTokens.toLocaleString()} completion tokens`}
        >
          {formatTokens(item.usage.promptTokens)} input /{' '}
          {formatTokens(item.usage.completionTokens)} output tokens
        </p>
      ) : null}

      {item.error ? (
        <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs leading-relaxed text-destructive">
          <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
          <span>{item.error}</span>
        </div>
      ) : null}

      {live ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <span className="relative flex size-2">
            <span className="absolute inline-flex size-full animate-ping rounded-full bg-brand/60" />
            <span className="relative inline-flex size-2 rounded-full bg-brand" />
          </span>
          Working
        </div>
      ) : null}
    </div>
  )
}

function ToolRow({ tool, live }: { tool: ToolPart; live: boolean }) {
  return (
    <div className="flex items-center gap-2 rounded-md border border-border bg-card/40 px-2.5 py-1.5 text-xs">
      <ToolIcon name={tool.name} />
      <span className="shrink-0 text-muted-foreground">{toolVerb(tool)}</span>
      {tool.target ? (
        <span className="truncate font-mono text-[11px] text-foreground/75">
          {tool.target}
        </span>
      ) : null}
      <span className="ml-auto shrink-0">
        {tool.ok === undefined ? (
          live ? (
            <LoaderCircle className="size-3.5 animate-spin text-muted-foreground" />
          ) : (
            <CircleAlert className="size-3.5 text-muted-foreground" />
          )
        ) : tool.ok ? (
          <Check className="size-3.5 text-success" />
        ) : (
          <X className="size-3.5 text-destructive" />
        )}
      </span>
    </div>
  )
}

function ToolIcon({ name }: { name: string }) {
  const className = 'size-3.5 shrink-0 text-muted-foreground'

  switch (name) {
    case 'list_files':
      return <FolderOpen className={className} />
    case 'read_file':
      return <FileText className={className} />
    case 'write_file':
      return <FilePlus2 className={className} />
    case 'edit_file':
      return <Pencil className={className} />
    case 'delete_file':
      return <Trash2 className={className} />
    default:
      return <Wrench className={className} />
  }
}

type CodeRow =
  | { kind: 'dir'; key: string; label: string; depth: number }
  | {
      kind: 'file'
      key: string
      label: string
      path: string
      size: number
      depth: number
    }

const DEFAULT_CODE_PATHS = [
  'src/App.tsx',
  'src/index.css',
  'src/main.tsx',
  'index.html'
]

function defaultCodePath(files: CodeFile[]): string | null {
  for (const path of DEFAULT_CODE_PATHS) {
    if (files.some((file) => file.path === path)) return path
  }

  return files[0]?.path ?? null
}

function buildCodeRows(files: CodeFile[]): CodeRow[] {
  const rows: CodeRow[] = []
  const seenDirs = new Set<string>()

  for (const file of files) {
    const segments = file.path.split('/')

    for (let index = 0; index < segments.length - 1; index += 1) {
      const dirPath = segments.slice(0, index + 1).join('/')
      if (seenDirs.has(dirPath)) continue
      seenDirs.add(dirPath)
      rows.push({
        kind: 'dir',
        key: `dir:${dirPath}`,
        label: segments[index] ?? dirPath,
        depth: index
      })
    }

    rows.push({
      kind: 'file',
      key: `file:${file.path}`,
      label: segments[segments.length - 1] ?? file.path,
      path: file.path,
      size: file.size,
      depth: segments.length - 1
    })
  }

  return rows
}

function CodeBrowser({
  files,
  loading,
  error,
  selectedPath,
  file,
  fileLoading,
  fileError,
  onSelect,
  onRetry
}: {
  files: CodeFile[]
  loading: boolean
  error: string | null
  selectedPath: string | null
  file: CodeFileContent | null
  fileLoading: boolean
  fileError: string | null
  onSelect: (path: string) => void
  onRetry: () => void
}) {
  if (loading && files.length === 0) {
    return (
      <div className="grid flex-1 place-items-center bg-background px-6 text-center">
        <div>
          <LoaderCircle className="mx-auto size-5 animate-spin text-brand" />
          <p className="mt-3 font-mono text-[11px] tracking-[0.18em] text-brand uppercase">
            Loading
          </p>
          <p className="mt-2 text-sm text-muted-foreground">
            Reading the workspace files.
          </p>
        </div>
      </div>
    )
  }

  if (error) {
    return (
      <div className="grid flex-1 place-items-center bg-background px-6 text-center">
        <div>
          <CircleAlert className="mx-auto size-5 text-destructive" />
          <p className="mt-3 font-mono text-[11px] tracking-[0.18em] text-destructive uppercase">
            Unavailable
          </p>
          <p className="mt-2 max-w-[280px] text-sm leading-relaxed text-muted-foreground">
            {error}
          </p>
          <button
            type="button"
            onClick={onRetry}
            className="mt-4 rounded-md border border-input bg-card px-3 py-1.5 text-xs font-medium transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Try again
          </button>
        </div>
      </div>
    )
  }

  if (files.length === 0) {
    return (
      <div className="grid flex-1 place-items-center bg-background px-6 text-center">
        <div>
          <Code2 className="mx-auto size-5 text-muted-foreground" />
          <p className="mt-3 font-mono text-[11px] tracking-[0.18em] text-muted-foreground uppercase">
            No files
          </p>
          <p className="mt-2 max-w-[280px] text-sm leading-relaxed text-muted-foreground">
            Project files will appear here after the first build.
          </p>
        </div>
      </div>
    )
  }

  const rows = buildCodeRows(files)

  return (
    <div className="flex min-h-0 flex-1 bg-background">
      <aside className="min-h-0 w-52 shrink-0 overflow-y-auto border-r border-border bg-card/40 p-1.5">
        <div className="space-y-0.5">
          {rows.map((row) =>
            row.kind === 'dir' ? (
              <div
                key={row.key}
                title={row.label}
                className="flex h-7 items-center gap-1.5 rounded-md pr-2 font-mono text-[11px] text-muted-foreground"
                style={{ paddingLeft: `${row.depth * 12 + 8}px` }}
              >
                <FolderOpen className="size-3.5 shrink-0" />
                <span className="truncate">{row.label}</span>
              </div>
            ) : (
              <button
                key={row.key}
                type="button"
                onClick={() => onSelect(row.path)}
                aria-pressed={selectedPath === row.path}
                title={row.path}
                className={`flex h-7 w-full items-center gap-1.5 rounded-md pr-2 text-left font-mono text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  selectedPath === row.path
                    ? 'bg-accent text-foreground'
                    : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
                }`}
                style={{ paddingLeft: `${row.depth * 12 + 8}px` }}
              >
                <FileText className="size-3.5 shrink-0" />
                <span className="truncate">{row.label}</span>
              </button>
            )
          )}
        </div>
      </aside>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-3 font-mono text-[11px] text-muted-foreground">
          <span className="truncate text-foreground/80">
            {selectedPath ?? 'No file selected'}
          </span>
          {file ? (
            <span className="ml-auto shrink-0">{formatBytes(file.size)}</span>
          ) : null}
        </div>

        <div className="relative min-h-0 flex-1 overflow-auto">
          {fileLoading ? (
            <div className="grid h-full place-items-center px-6 text-center">
              <div>
                <LoaderCircle className="mx-auto size-5 animate-spin text-brand" />
                <p className="mt-2 text-sm text-muted-foreground">
                  Loading file.
                </p>
              </div>
            </div>
          ) : fileError ? (
            <div className="grid h-full place-items-center px-6 text-center">
              <div>
                <CircleAlert className="mx-auto size-5 text-destructive" />
                <p className="mt-2 max-w-[280px] text-sm leading-relaxed text-muted-foreground">
                  {fileError}
                </p>
                {selectedPath ? (
                  <button
                    type="button"
                    onClick={() => onSelect(selectedPath)}
                    className="mt-4 rounded-md border border-input bg-card px-3 py-1.5 text-xs font-medium transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    Try again
                  </button>
                ) : null}
              </div>
            </div>
          ) : file ? (
            <pre
              className="w-max min-w-full p-4 font-mono text-xs leading-5 whitespace-pre text-foreground/90"
              style={{ tabSize: 2 }}
            >
              {file.content}
            </pre>
          ) : (
            <div className="grid h-full place-items-center px-6 text-center">
              <p className="text-sm text-muted-foreground">
                Select a file to view its source.
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function SnapshotHistory({
  snapshots,
  loading,
  error,
  restoringId,
  restoreError,
  restoreDisabled,
  onRestore,
  onRetry
}: {
  snapshots: Snapshot[]
  loading: boolean
  error: string | null
  restoringId: string | null
  restoreError: string | null
  restoreDisabled: boolean
  onRestore: (snapshotId: string) => void
  onRetry: () => void
}) {
  if (loading && snapshots.length === 0) {
    return (
      <div className="grid flex-1 place-items-center bg-background px-6 text-center">
        <div>
          <LoaderCircle className="mx-auto size-5 animate-spin text-brand" />
          <p className="mt-3 font-mono text-[11px] tracking-[0.18em] text-brand uppercase">
            Loading
          </p>
          <p className="mt-2 text-sm text-muted-foreground">
            Reading the snapshot history.
          </p>
        </div>
      </div>
    )
  }

  if (error) {
    return (
      <div className="grid flex-1 place-items-center bg-background px-6 text-center">
        <div>
          <CircleAlert className="mx-auto size-5 text-destructive" />
          <p className="mt-3 font-mono text-[11px] tracking-[0.18em] text-destructive uppercase">
            Unavailable
          </p>
          <p className="mt-2 max-w-[280px] text-sm leading-relaxed text-muted-foreground">
            {error}
          </p>
          <button
            type="button"
            onClick={onRetry}
            className="mt-4 rounded-md border border-input bg-card px-3 py-1.5 text-xs font-medium transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Try again
          </button>
        </div>
      </div>
    )
  }

  if (snapshots.length === 0) {
    return (
      <div className="grid flex-1 place-items-center bg-background px-6 text-center">
        <div>
          <History className="mx-auto size-5 text-muted-foreground" />
          <p className="mt-3 font-mono text-[11px] tracking-[0.18em] text-muted-foreground uppercase">
            No snapshots
          </p>
          <p className="mt-2 max-w-[280px] text-sm leading-relaxed text-muted-foreground">
            Snapshots are saved whenever a build changes project files, including
            partial edits from failed or stopped builds.
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="flex-1 overflow-y-auto bg-background p-3">
      <p className="mb-2 text-[11px] text-muted-foreground">
        {restoringId
          ? 'Restoring snapshot files...'
          : restoreDisabled
            ? 'Wait for the current build to finish before restoring a snapshot.'
            : 'Click a snapshot to restore its code.'}
      </p>
      {restoreError ? (
        <div className="mb-2 flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs leading-relaxed text-destructive">
          <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
          <span>{restoreError}</span>
        </div>
      ) : null}
      <ol className="space-y-1.5">
        {snapshots.map((snapshot) => (
          <li key={snapshot.id}>
            <button
              type="button"
              onClick={() => onRestore(snapshot.id)}
              disabled={restoreDisabled || restoringId !== null}
              title={
                restoreDisabled
                  ? 'Wait for the current build to finish'
                  : 'Restore this snapshot'
              }
              className="w-full rounded-md border border-border bg-card px-3 py-2.5 text-left transition-colors hover:border-foreground/25 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
            >
              <div className="flex items-center gap-2">
                <p className="min-w-0 flex-1 truncate text-sm text-foreground">
                  {snapshot.label}
                </p>
                {restoringId === snapshot.id ? (
                  <LoaderCircle className="size-3.5 shrink-0 animate-spin text-brand" />
                ) : (
                  <RotateCw className="size-3.5 shrink-0 text-muted-foreground" />
                )}
                {snapshot.restoredAt ? (
                  <span className="shrink-0 rounded-full border border-brand/30 bg-brand/10 px-1.5 py-0.5 font-mono text-[10px] tracking-[0.08em] text-brand uppercase">
                    Restored
                  </span>
                ) : null}
              </div>
              <p className="mt-1 font-mono text-[11px] text-muted-foreground">
                {formatSnapshotTime(snapshot.createdAt)}
                <span className="px-1 text-muted-foreground/40">/</span>
                {snapshot.fileCount} {snapshot.fileCount === 1 ? 'file' : 'files'}
                <span className="px-1 text-muted-foreground/40">/</span>
                {formatBytes(snapshot.sizeBytes)}
              </p>
            </button>
          </li>
        ))}
      </ol>
    </div>
  )
}

function toolVerb(tool: ToolPart) {
  switch (tool.name) {
    case 'list_files':
      return tool.target ? 'Listed' : 'Listed files'
    case 'read_file':
      return 'Read'
    case 'write_file':
      return 'Wrote'
    case 'edit_file':
      return 'Edited'
    case 'delete_file':
      return 'Deleted'
    default:
      return tool.name
  }
}

function parseEvent(data: string): BuildEvent | null {
  try {
    return JSON.parse(data) as BuildEvent
  } catch {
    return null
  }
}

function startFailure(status: number) {
  if (status === 401) return 'Your session ended. Sign in again to keep building.'
  if (status === 404) return 'This project is no longer available.'
  return 'The builder could not start this build. Try again.'
}

function previewFailure(status: number, message?: string) {
  if (status === 401) return 'Your session ended. Sign in again to see the preview.'
  if (status === 404) return 'This project is no longer available.'
  return message || 'The preview could not start. Try again.'
}

const snapshotTime = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit'
})

function formatSnapshotTime(iso: string) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return 'Unknown time'
  return snapshotTime.format(date)
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`

  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = 0

  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }

  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`
}

function formatTokens(tokens: number) {
  if (tokens < 1000) return String(tokens)
  return `${(tokens / 1000).toFixed(tokens >= 10_000 ? 0 : 1)}k`
}
