import { useEffect, useState } from 'react'
import { createProject, listProjects, type Project } from '@/lib/api'

// Home is the "describe an app" moment, not a dashboard: the composer is centered and
// given the viewport, with saved projects kept quietly below it.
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

  useEffect(() => {
    let alive = true
    listProjects().then((rows) => alive && setProjects(rows))
    return () => {
      alive = false
    }
  }, [])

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

  return (
    <div className="min-h-dvh bg-background text-foreground">
      <header className="flex items-center justify-between px-6 py-6 sm:px-12 sm:py-7">
        <span className="text-lg font-semibold tracking-tight">Proclus</span>
        <button
          onClick={onSignOut}
          className="rounded-md px-3 py-2 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        >
          Sign out
        </button>
      </header>

      <section className="mx-auto flex max-w-[680px] flex-col items-center px-6 pt-16 text-center sm:pt-24">
        <h1 className="text-balance text-5xl leading-none font-normal tracking-[-0.02em] sm:text-6xl lg:text-[68px]">
          What should we{' '}
          <em className="pr-[0.07em] text-brand">build</em>?
        </h1>
        <p className="mt-5 text-balance text-base text-muted-foreground">
          Describe it in a sentence. You'll refine it as it comes together.
        </p>

        <form
          onSubmit={(e) => {
            e.preventDefault()
            void create()
          }}
          className="mt-11 w-full text-left"
        >
          <div className="rounded-[10px] border border-input bg-card shadow-[0_24px_48px_-24px_rgb(0_0_0/0.8)] transition-shadow focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2 focus-within:ring-offset-background">
            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault()
                  void create()
                }
              }}
              rows={3}
              autoFocus
              maxLength={100_000}
              aria-label="Describe the app to build"
              placeholder="A habit tracker with streaks and a calm weekly view"
              className="block w-full resize-none bg-transparent px-5 pt-4 pb-2 text-base leading-relaxed text-foreground placeholder:text-muted-foreground focus:outline-none"
            />
            <div className="flex items-center justify-end gap-3 px-3.5 pb-3.5">
              <span className="hidden text-xs text-muted-foreground sm:inline">Ctrl + Enter</span>
              <button
                type="submit"
                disabled={!prompt.trim() || creating}
                className="h-9 rounded-md bg-primary px-4 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50"
              >
                {creating ? 'Starting...' : 'Build'}
              </button>
            </div>
          </div>
          {error && <p className="mt-3 text-sm text-destructive">{error}</p>}
        </form>
      </section>

      {projects === null && (
        <div className="mx-auto mt-16 w-full max-w-[680px] px-6">
          <div className="h-12 w-full animate-pulse rounded-[10px] bg-card" />
        </div>
      )}

      {projects && projects.length > 0 && (
        <section className="mx-auto mt-16 w-full max-w-[680px] px-6 pb-20 sm:mt-20">
          <h2 className="text-[11px] tracking-[0.1em] text-muted-foreground uppercase">Recent</h2>
          <ul className="mt-2.5 border-y border-border">
            {projects.map((project) => (
              <li key={project.id} className="border-t border-border first:border-t-0">
                <button
                  onClick={() => onOpen(project)}
                  className="flex w-full items-baseline justify-between gap-4 rounded-sm px-0.5 py-[15px] text-left transition-colors hover:text-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="truncate text-[15px]">{project.name}</span>
                  <span className="shrink-0 text-[13px] text-muted-foreground">
                    {timeAgo(project.createdAt)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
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
