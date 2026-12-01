// Signed-in home. 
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
      <header className="border-b border-black/10">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between px-6">
          <span className="text-lg font-semibold tracking-tight">Proclus</span>
          <button
            onClick={onSignOut}
            className="rounded-md border border-black/15 px-4 py-2 text-sm font-medium transition-colors hover:bg-black/5"
          >
            Sign out
          </button>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-6 py-24">
        <p className="font-mono text-xs uppercase tracking-[0.18em] text-neutral-500">
          Signed in
        </p>
        <h1 className="mt-4 text-4xl font-semibold tracking-tight sm:text-5xl">
          Welcome, {name}
        </h1>
        <p className="mt-3 text-neutral-600">{email}</p>

        <div className="mt-12 rounded-xl border border-black/10 p-8">
          <p className="text-sm text-neutral-500">
            projects will all appear here.
          </p>
        </div>
      </main>
    </div>
  )
}
