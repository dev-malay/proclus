// Signed-in home. The builder replaces this placeholder in a later phase.
export function Landing({
  name,
  email,
  onSignOut,
}: {
  name: string
  email: string
  onSignOut: () => void
}) {
  return (
    <div className="min-h-dvh bg-background text-foreground">
      <header className="border-b border-border">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between px-6">
          <span className="text-lg font-semibold tracking-tight">Proclus</span>
          <button
            onClick={onSignOut}
            className="rounded-md border border-input bg-card px-4 py-2 text-sm font-medium text-card-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          >
            Sign out
          </button>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-6 py-24">
        <p className="font-mono text-xs uppercase tracking-[0.18em] text-brand">
          Signed in
        </p>
        <h1 className="mt-4 text-4xl font-semibold tracking-tight sm:text-5xl">
          Welcome, {name}
        </h1>
        <p className="mt-3 text-muted-foreground">{email}</p>

        <div className="mt-12 rounded-xl border border-border bg-card p-8">
          <p className="text-sm text-muted-foreground">
            Your projects will appear here.
          </p>
        </div>
      </main>
    </div>
  )
}
