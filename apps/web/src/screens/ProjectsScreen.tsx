import { useEffect, useRef, useState } from 'react'
import {
  ArrowUp,
  ArrowUpRight,
  FolderOpen,
  LoaderCircle,
  LogOut,
  Plus
} from 'lucide-react'
import { CosmicBackdrop } from '@/components/CosmicBackdrop'
import { createProject, listProjects, type Project } from '@/lib/api'

// Home is the "describe an app" moment, not a dashboard: one composer floats in
// a starfield, with saved projects tucked into the header instead of the hero.
export function ProjectsScreen({
  onOpen,
  onSignOut
}: {
  onOpen: (project: Project, firstPrompt?: string) => void
  onSignOut: () => void
}) {
  const [projects, setProjects] = useState<Project[] | null>(null)
  const [prompt, setPrompt] = useState('')
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [recentOpen, setRecentOpen] = useState(false)
  const composerRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const recentRef = useRef<HTMLDivElement>(null)
  const recentButtonRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    let alive = true
    listProjects().then((rows) => alive && setProjects(rows))
    return () => {
      alive = false
    }
  }, [])

  useEffect(() => {
    if (!recentOpen) return

    function onPointerDown(event: PointerEvent) {
      if (!recentRef.current?.contains(event.target as Node)) {
        setRecentOpen(false)
      }
    }

    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setRecentOpen(false)
        recentButtonRef.current?.focus()
      }
    }

    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)

    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [recentOpen])

  async function create() {
    const text = prompt.trim()
    if (!text || creating) return
    setCreating(true)
    setError(null)
    const project = await createProject(text.slice(0, 60))
    setCreating(false)
    if (project) onOpen(project, text)
    else setError('Could not create the project. Try again.')
  }

  function openProject(project: Project) {
    setRecentOpen(false)
    onOpen(project)
  }

  return (
    <div className="relative isolate h-dvh overflow-hidden bg-black text-foreground">
      <CosmicBackdrop anchorRef={composerRef} />

      <div className="relative z-10 h-full">
        <header className="absolute inset-x-0 top-0 z-20 flex items-center justify-between px-5 py-4 sm:px-8 sm:py-5">
          <div className="flex items-center gap-2.5">
            <svg aria-hidden viewBox="0 0 28 28" className="size-7 shrink-0">
              <rect width="28" height="28" rx="7.5" className="fill-white" />
              <path
                fillRule="evenodd"
                d="M8.5 7h5.5c3.1 0 5.4 1.9 5.4 4.8s-2.3 4.8-5.4 4.8h-2.8V21H8.5V7Zm2.7 2.4v4.8h2.6c1.7 0 2.8-.9 2.8-2.4s-1.1-2.4-2.8-2.4h-2.6Z"
                className="fill-[#080706]"
              />
            </svg>
            <span className="text-[17px] font-semibold tracking-[-0.025em] text-white">
              Proclus
            </span>
          </div>

          <div ref={recentRef} className="relative flex items-center gap-1">
            <button
              ref={recentButtonRef}
              type="button"
              onClick={() => setRecentOpen((open) => !open)}
              aria-expanded={recentOpen}
              aria-haspopup="true"
              className="flex h-9 items-center gap-2 rounded-full px-3 text-xs font-medium text-white/50 transition-colors hover:bg-white/[0.05] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/30"
            >
              <FolderOpen className="size-3.5" />
              <span className="hidden sm:inline">Recent</span>
              {projects && projects.length > 0 ? (
                <span className="grid h-4 min-w-4 place-items-center rounded-full bg-white/10 px-1 font-mono text-[9px] text-white/60">
                  {projects.length}
                </span>
              ) : null}
            </button>

            <button
              onClick={onSignOut}
              aria-label="Sign out"
              title="Sign out"
              className="grid size-9 place-items-center rounded-full text-white/40 transition-colors hover:bg-white/[0.05] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/30"
            >
              <LogOut className="size-4" />
            </button>

            {recentOpen ? (
              <div
                aria-label="Recent builds"
                className="absolute right-0 top-full mt-2 w-[min(calc(100vw-2.5rem),340px)] overflow-hidden rounded-2xl border border-white/10 bg-[#080808] shadow-[0_28px_80px_-24px_rgba(0,0,0,0.95)]"
              >
                <div className="flex items-center justify-between px-4 pt-3.5 pb-2">
                  <span className="font-mono text-[9px] tracking-[0.2em] text-white/40 uppercase">
                    Recent builds
                  </span>
                  {projects && projects.length > 0 ? (
                    <span className="font-mono text-[9px] text-white/30">
                      {projects.length}
                    </span>
                  ) : null}
                </div>

                <div className="no-scrollbar max-h-[min(56dvh,420px)] overflow-y-auto px-1.5 pb-1.5">
                  {projects === null ? (
                    <div className="space-y-1.5 p-1">
                      <div className="h-11 animate-pulse rounded-xl bg-white/[0.04]" />
                      <div className="h-11 animate-pulse rounded-xl bg-white/[0.03]" />
                    </div>
                  ) : projects.length === 0 ? (
                    <p className="px-3 py-6 text-center text-xs leading-relaxed text-white/40">
                      No builds yet. Your first prompt will show up here.
                    </p>
                  ) : (
                    <ul className="space-y-0.5">
                      {projects.map((project) => (
                        <li key={project.id}>
                          <button
                            type="button"
                            onClick={() => openProject(project)}
                            className="group flex w-full items-center gap-3 rounded-xl px-2.5 py-2.5 text-left transition-colors hover:bg-white/[0.05] focus-visible:bg-white/[0.06] focus-visible:outline-none"
                          >
                            <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-white/[0.07] bg-white/[0.03] text-white/35 transition-colors group-hover:text-white/70">
                              <FolderOpen className="size-3.5" />
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-[13px] font-medium text-white/80 transition-colors group-hover:text-white">
                                {project.name}
                              </span>
                              <span className="mt-0.5 block font-mono text-[9px] tracking-[0.12em] text-white/30 uppercase">
                                {timeAgo(project.createdAt)}
                              </span>
                            </span>
                            <ArrowUpRight className="size-3.5 shrink-0 text-white/20 transition-colors group-hover:text-white/60" />
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            ) : null}
          </div>
        </header>

        <main className="no-scrollbar flex h-full flex-col items-center overflow-y-auto px-5 py-24">
          <section className="my-auto flex w-full max-w-[900px] -translate-y-[5vh] flex-col items-center text-center">
            <h1 className="cosmic-rise text-[clamp(2.1rem,3.6vw,3rem)] leading-none font-medium tracking-[-0.045em] text-white">
              A new era
            </h1>

            <p className="cosmic-rise mt-4 max-w-[560px] text-balance text-[14px] leading-relaxed text-white/50 [animation-delay:70ms] sm:text-[15px]">
              Introducing the intelligent Proclus Agent. The future of
              generative software.
            </p>

            <form
              onSubmit={(e) => {
                e.preventDefault()
                void create()
              }}
              className="cosmic-fade relative mt-12 w-full max-w-[clamp(560px,57vw,820px)] text-left [animation-delay:140ms] sm:mt-16"
            >
              <div ref={composerRef} className="relative">
                <div className="group relative rounded-[28px] bg-[linear-gradient(180deg,rgba(255,255,255,0.9),rgba(255,255,255,0.24)_46%,rgba(255,255,255,0.1))] p-px shadow-[0_0_40px_-14px_rgba(198,218,255,0.28),0_30px_80px_-44px_rgba(0,0,0,0.95)] transition-shadow duration-300 focus-within:shadow-[0_0_52px_-12px_rgba(198,218,255,0.36),0_30px_80px_-44px_rgba(0,0,0,0.95)]">
                  <div className="relative overflow-hidden rounded-[27px] bg-[#050505]">
                    <div
                      aria-hidden
                      className="pointer-events-none absolute inset-x-12 top-0 h-px bg-gradient-to-r from-transparent via-white/80 to-transparent"
                    />

                    <textarea
                      ref={textareaRef}
                      value={prompt}
                      onChange={(e) => setPrompt(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                          e.preventDefault()
                          void create()
                        }
                      }}
                      rows={1}
                      maxLength={100_000}
                      aria-label="Describe the app to build"
                      placeholder="Ask me to do anything..."
                      className="relative block w-full resize-none bg-transparent px-5 pt-5 pb-0 text-[15px] leading-6 text-white placeholder:text-white/35 focus:outline-none sm:px-6"
                    />

                    <div className="relative flex items-center justify-between px-3.5 pt-2 pb-3.5 sm:px-4 sm:pb-4">
                      <button
                        type="button"
                        onClick={() => textareaRef.current?.focus()}
                        aria-label="Focus prompt"
                        className="grid size-9 place-items-center rounded-full border border-white/10 bg-white/[0.05] text-white/50 transition-colors hover:bg-white/[0.09] hover:text-white/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/30"
                      >
                        <Plus className="size-4" />
                      </button>

                      <div className="flex items-center gap-4">
                        <span className="text-[11px] text-white/30 sm:text-[12px]">
                          <span className="text-white/55">Auto</span> Medium
                        </span>
                        <button
                          type="submit"
                          disabled={!prompt.trim() || creating}
                          aria-label="Build app"
                          className="grid size-9 place-items-center rounded-full bg-white text-black transition-[background-color,transform,box-shadow] duration-200 hover:scale-[1.04] hover:bg-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60 disabled:pointer-events-none disabled:bg-white/10 disabled:text-white/30"
                        >
                          {creating ? (
                            <LoaderCircle className="size-4 animate-spin" />
                          ) : (
                            <ArrowUp className="size-4" strokeWidth={2.4} />
                          )}
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {error ? (
                <p className="mt-3 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-center text-xs text-destructive">
                  {error}
                </p>
              ) : null}
            </form>
          </section>
        </main>
      </div>
    </div>
  )
}

// Relative time for the saved projects list.
function timeAgo(iso: string) {
  const secs = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000)
  if (secs < 60) return 'just now'
  const mins = Math.floor(secs / 60)
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  const days = Math.floor(hrs / 24)
  return days === 1 ? 'yesterday' : `${days}d ago`
}
