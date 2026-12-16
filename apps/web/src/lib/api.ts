// Server contract + shared shapes for the web app.
// Set VITE_API_URL at build time (Vercel env) for deployments; the fallback is the local
// API from `bun run dev`. Baked in at build - changing it needs a redeploy, not a restart.



export const API = import.meta.env.VITE_API_URL ?? 'http://localhost:4000'

export type Project = { id: string; name: string; createdAt: string; updatedAt: string }

export type Snapshot = {
  id: string
  buildId: string | null
  label: string
  fileCount: number
  sizeBytes: number
  createdAt: string
  restoredAt: string | null
}

// Token usage saved on each build row.
export type BuildSummary = {
  id: string
  prompt: string
  status: 'running' | 'done' | 'error' | 'stopped'
  finishReason: string | null
  error: string | null
  promptTokens: number
  completionTokens: number
  createdAt: string
}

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

// List the signed-in user's projects, newest first. A failed call reads as an empty list.
export function listProjects(): Promise<Project[]> {
  return getJSON<Project[]>('/projects', [])
}

// Create a project
export async function createProject(name: string): Promise<Project | null> {
  const res = await postJSON('/projects', { name })
  return res.ok ? ((await res.json()) as Project) : null
}

// Recent builds, oldest first, with token usage for the chat.
export async function listBuilds(projectId: string): Promise<BuildSummary[]> {
  return getJSON<BuildSummary[]>(`/projects/${projectId}/builds`, [])
}

// Snapshot history, newestt first.
export async function listSnapshots(projectId: string): Promise<Snapshot[]> {
  const res = await fetch(`${API}/projects/${projectId}/snapshots`, authed)
  if (!res.ok) throw new Error(String(res.status))
  return (await res.json()) as Snapshot[]

}

