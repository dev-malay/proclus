import path from "node:path"
import {
  workspaces,
  linkTemplateModules,
  type WorkspaceManager
} from "../agent/workspace"
import { startVitePreview } from "./vite"
import { previewBasePath } from "./proxy"

// Local previews are dev servers for generated apps. One server per project,
// started on demand and stopped after a quiet spell so ports do not pile up.

const DEFAULT_IDLE_TTL_MS = 10 * 60_000
const CACHE_DIR = ".vite-preview"

export type PreviewInput = {
  projectId: string
  workspaceDir: string
  templateDir: string
  cacheDir: string
  base: string
}

export type PreviewHandle = {
  url: string
  close: () => Promise<void>
}

export type PreviewFactory = (input: PreviewInput) => Promise<PreviewHandle>

export type PreviewManagerOptions = {
  workspaces?: WorkspaceManager
  idleTtlMs?: number
  create?: PreviewFactory
}

type RunningPreview = {
  projectId: string
  handle: PreviewHandle
  timer: ReturnType<typeof setTimeout> | null
}

export class PreviewError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "PreviewError"
  }
}

export class PreviewManager {
  private readonly store: WorkspaceManager
  private readonly idleTtlMs: number
  private readonly create: PreviewFactory
  private readonly running = new Map<string, RunningPreview>()
  private readonly starting = new Map<string, Promise<RunningPreview>>()

  constructor(options: PreviewManagerOptions = {}) {
    this.store = options.workspaces ?? workspaces
    this.idleTtlMs = options.idleTtlMs ?? idleTtl()
    this.create = options.create ?? startVitePreview
  }

  // Return the running URL or start a new server. Concurrent requests share
  // one start so a double mount cannot launch two servers.
  async start(projectId: string): Promise<{ url: string }> {
    const current = this.running.get(projectId)

    if (current) {
      this.touch(current)
      return { url: current.handle.url }
    }

    const pending = this.starting.get(projectId)

    if (pending) {
      const preview = await pending
      this.remember(preview)
      return { url: preview.handle.url }
    }

    const task = this.startOnce(projectId)
    this.starting.set(projectId, task)

    try {
      const preview = await task
      this.remember(preview)
      return { url: preview.handle.url }
    } finally {
      if (this.starting.get(projectId) === task) {
        this.starting.delete(projectId)
      }
    }
  }

  // Stop a project's preview now. Returns false when nothing was running.
  async stop(projectId: string): Promise<boolean> {
    const current = this.running.get(projectId)
    if (!current) return false

    await this.close(current)
    return true
  }

  // Used on shutdown so a restart does not leave old dev servers behind.
  async closeAll(): Promise<void> {
    const all = [...this.running.values()]
    this.running.clear()
    await Promise.all(all.map((preview) => this.close(preview)))
  }

  private async startOnce(projectId: string): Promise<RunningPreview> {
    const workspaceDir = await this.store.ensure(projectId)
    const templateDir = this.store.templateRoot()

    try {
      await linkTemplateModules(workspaceDir, templateDir)

      const handle = await this.create({
        projectId,
        workspaceDir,
        templateDir,
        cacheDir: path.join(workspaceDir, CACHE_DIR),
        base: previewBasePath(projectId)
      })

      return { projectId, handle, timer: null }
    } catch (error) {
      throw error instanceof PreviewError
        ? error
        : new PreviewError("could not start the preview", { cause: error })
    }
  }

  private remember(preview: RunningPreview) {
    const current = this.running.get(preview.projectId)

    if (current && current !== preview) {
      void preview.handle.close().catch(() => {})
      this.touch(current)
      return
    }

    this.running.set(preview.projectId, preview)
    this.touch(preview)
  }

  private touch(preview: RunningPreview) {
    if (preview.timer) clearTimeout(preview.timer)

    preview.timer = setTimeout(() => {
      preview.timer = null
      void this.close(preview)
    }, this.idleTtlMs)

    preview.timer.unref?.()
  }

  private async close(preview: RunningPreview) {
    if (preview.timer) {
      clearTimeout(preview.timer)
      preview.timer = null
    }

    if (this.running.get(preview.projectId) === preview) {
      this.running.delete(preview.projectId)
    }

    await preview.handle.close().catch(() => {})
  }
}

function idleTtl(): number {
  const value = Number(process.env["PREVIEW_IDLE_TTL_MS"])
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_IDLE_TTL_MS
}

// Shared instance for the API. Tests construct their own manager with a fake
// workspace and preview factory.
export const previews = new PreviewManager()
