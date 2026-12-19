// Server contract + shared shapes for the web app.
// Set VITE_API_URL at build time to override the API base. Production uses
// the same origin; local dev points at the API from `bun run dev`.

export const API =
  import.meta.env.VITE_API_URL ?? (import.meta.env.DEV ? 'http://localhost:4000' : '')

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

export type SnapshotRestoreResult = {
  snapshot: Snapshot
  safetySnapshot: Snapshot
}

// Restore one snapshot, saving the current files as a safety snapshot first.
export async function restoreSnapshot(
  projectId: string,
  snapshotId: string
): Promise<SnapshotRestoreResult> {
  let res: Response

  try {
    res = await postJSON(
      `/projects/${projectId}/snapshots/${snapshotId}/restore`,
      {}
    )
  } catch {
    throw new Error('Could not reach the server. Check your connection and try again.')
  }

  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    throw new Error(restoreFailure(res.status, body?.error))
  }

  return (await res.json()) as SnapshotRestoreResult
}

function restoreFailure(status: number, code?: string) {
  if (status === 401) return 'Your session ended. Sign in again to restore a snapshot.'
  if (status === 404 && code === 'snapshot_not_found') return 'That snapshot is no longer available.'
  if (status === 404) return 'This project is no longer available.'
  return 'Could not restore this snapshot. Try again.'
}

export type CodeFile = { path: string; size: number }

export type CodeFileContent = { path: string; size: number; content: string }

export class CodeRequestError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'CodeRequestError'
    this.status = status
  }
}

async function codeRequest<T>(path: string): Promise<T> {
  let res: Response

  try {
    res = await fetch(`${API}${path}`, {
      credentials: 'include',
      cache: 'no-store'
    })
  } catch {
    throw new CodeRequestError(
      0,
      'Could not reach the server. Check your connection and try again.'
    )
  }

  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { message?: string } | null
    throw new CodeRequestError(res.status, body?.message || codeFailure(res.status))
  }

  try {
    return (await res.json()) as T
  } catch {
    throw new CodeRequestError(res.status, 'The server sent an invalid code response.')
  }
}

function codeFailure(status: number) {
  if (status === 401) return 'Your session ended. Sign in again to view the code.'
  if (status === 404) return 'This project or file is no longer available.'
  return 'Could not load the project code. Try again.'
}

// Current workspace files for the code pane.
export async function listCodeFiles(projectId: string): Promise<CodeFile[]> {
  const data = await codeRequest<{ files?: CodeFile[] }>(`/projects/${projectId}/code`)
  return Array.isArray(data.files) ? data.files : []
}

// One utf-8 workspace file.
export function readCodeFile(projectId: string, path: string): Promise<CodeFileContent> {
  const query = new URLSearchParams({ path }).toString()
  return codeRequest<CodeFileContent>(`/projects/${projectId}/code/file?${query}`)
}

// Authenticated source zip download URL.
export function codeDownloadUrl(projectId: string): string {
  return `${API}/projects/${projectId}/code/download`
}

