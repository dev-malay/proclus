// Server contract + shared shapes for the web app.
// Set VITE_API_URL at build time (Vercel env) for deployments; the fallback is the local
// API from `bun run dev`. Baked in at build - changing it needs a redeploy, not a restart.



export const API = import.meta.env.VITE_API_URL ?? 'http://localhost:4000'

// Every call carries the session cookie (the API is a separate origin)
export const authed: RequestInit = { credentials: 'include' }

export async function postJSON(path: string, body: unknown) {
  return fetch(`${API}${path}`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
}

export async function getJSON<T>(path: string, fallback: T): Promise<T> {
  try {
    const res = await fetch(`${API}${path}`, authed)
    return res.ok ? ((await res.json()) as T) : fallback
  } catch {return fallback
  }
}
