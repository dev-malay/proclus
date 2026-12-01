import { useEffect, useState } from 'react'
import { authClient } from '@/authClient'
import { getJSON } from '@/lib/api'

// Sign in page. GitHub when configured, otherwise email/password only.
export function LoginScreen({ onSignup }: { onSignup: () => void }) {
  const [github, setGithub] = useState(false)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [reveal, setReveal] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    getJSON('/config', { github: false }).then((c) => setGithub(!!c.github))
  }, [])

  async function signInEmail(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    const res = await authClient.signIn.email({
      email: email.trim().toLowerCase(),
      password,
    })
    setBusy(false)
    if (res.error) {
      setError('That email and password didnt match. Try again.')
    }
  }

  async function signInGitHub() {
    setBusy(true)
    setError(null)
    const res = await authClient.signIn.social({
      provider: 'github',
      callbackURL: window.location.origin,
    })
    setBusy(false)
    if (res.error) {
      setError('GitHub sign-in failed. Try again.')
    }
  }

  return (
    <div className="relative grid min-h-dvh place-items-center bg-background px-6">
      <div className="w-full max-w-sm">
        <div className="text-center">
          <h1 className="text-2xl font-semibold tracking-tight">Sign in</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            Welcome back to Proclus
          </p>
        </div>

        {github && (
          <button
            onClick={signInGitHub}
            className="mt-8 h-10 w-full rounded-md border border-input bg-card px-4 text-sm font-medium text-card-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50"
          >
            Continue with GitHub
          </button>
        )}
        {github && (
          <p className="mt-3 text-center text-xs text-muted-foreground">
            Or sign in with email below
          </p>
        )}

        <form onSubmit={signInEmail} className="mt-8 space-y-5">
          <div className="space-y-2">
            <label className="text-sm font-semibold leading-none text-muted-foreground peer-disabled:cursor-not-allowed peer-disabled:opacity-70">
              Email
            </label>
            <input
              id="email"
              type="email"
              autoFocus
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="flex h-10 w-full rounded-md border border-input bg-field px-3 py-2 text-sm text-foreground ring-offset-background file:border-0 file:text-sm file:font-medium placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 md:text-sm"
            />
          </div>
          <div className="space-y-2">
            <label className="text-sm font-semibold leading-none text-muted-foreground peer-disabled:cursor-not-allowed peer-disabled:opacity-70">
              Password
            </label>
            <input
              id="password"
              type={reveal ? 'text' : 'password'}
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="flex h-10 w-full rounded-md border border-input bg-field px-3 py-2 text-sm text-foreground ring-offset-background file:border-0 file:text-sm file:font-medium placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 md:text-sm"
            />
          </div>
          {error && <p className="text-sm text-destructive">{error}</p>}
          <button
            type="submit"
            className="flex h-10 w-full justify-center rounded-md border border-transparent bg-primary px-6 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50"
            disabled={busy}
          >
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
          <p className="text-center text-xs text-muted-foreground">
            Dont have an account?{' '}
            <button
              type="button"
              onClick={onSignup}
              className="text-sm font-medium text-brand underline-offset-4 hover:underline"
            >
              Create one
            </button>
          </p>
        </form>
      </div>
    </div>
  )
}
