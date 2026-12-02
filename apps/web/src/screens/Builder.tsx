import { ArrowLeft, ExternalLink, RotateCw } from 'lucide-react'
import type { Project } from '@/lib/api'

// The project workspace: conversation on the left, the generated app on the right.
// The agent stream and live preview arrive in the next phase.
export function Builder({
  project,
  firstPrompt,
  onBack,
}: {
  project: Project
  firstPrompt?: string
  onBack: () => void
}) {
  return (
    <div className="grid h-dvh grid-rows-[minmax(0,1fr)_minmax(0,1fr)] bg-background text-foreground md:grid-cols-[420px_minmax(0,1fr)] md:grid-rows-1">
      <aside className="flex min-h-0 flex-col border-b border-border md:border-r md:border-b-0">
        <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-3">
          <button
            onClick={onBack}
            aria-label="Back to projects"
            className="grid size-8 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ArrowLeft className="size-4" />
          </button>
          <span className="truncate text-sm font-medium">{project.name}</span>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-6">
          {firstPrompt ? (
            <div className="ml-auto max-w-[85%] rounded-[10px] bg-card px-4 py-3 text-sm leading-relaxed">
              {firstPrompt}
            </div>
          ) : (
            <div className="grid h-full place-items-center text-center">
              <p className="text-sm text-muted-foreground">No conversation yet.</p>
            </div>
          )}
        </div>

        <div className="shrink-0 border-t border-border p-3">
          <div className="rounded-[10px] border border-input bg-card px-4 py-3">
            <p className="text-sm text-muted-foreground">The builder is not connected yet.</p>
          </div>
        </div>
      </aside>

      <main className="min-h-0 p-3 md:p-5">
        <div className="flex h-full flex-col overflow-hidden rounded-[10px] border border-border bg-card shadow-[0_24px_48px_-24px_rgb(0_0_0/0.8)]">
          <div className="flex h-11 shrink-0 items-center justify-between border-b border-border px-4">
            <div className="flex items-center gap-2 font-mono text-xs text-muted-foreground">
              <span className="size-1.5 rounded-full bg-brand" />
              <span>Preview</span>
            </div>
            <div className="flex items-center gap-1 text-muted-foreground">
              <button
                disabled
                aria-label="Reload preview"
                className="grid size-8 place-items-center rounded-md transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
              >
                <RotateCw className="size-4" />
              </button>
              <button
                disabled
                aria-label="Open preview in a new tab"
                className="grid size-8 place-items-center rounded-md transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
              >
                <ExternalLink className="size-4" />
              </button>
            </div>
          </div>

          <div className="relative flex-1 bg-background">
            <div
              className="absolute inset-0"
              style={{
                backgroundImage:
                  'radial-gradient(circle, rgb(237 236 236 / 0.08) 1px, transparent 1px)',
                backgroundSize: '18px 18px',
              }}
            />
            <div className="relative grid h-full place-items-center px-6 text-center">
              <div>
                <p className="font-mono text-[11px] tracking-[0.18em] text-brand uppercase">
                  Waiting
                </p>
                <p className="mt-3 text-sm text-muted-foreground">
                  Your app will appear here.
                </p>
              </div>
            </div>
          </div>
        </div>
      </main>
    </div>
  )
}
