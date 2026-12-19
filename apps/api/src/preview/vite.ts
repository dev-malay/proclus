import path from "node:path"
import { pathToFileURL } from "node:url"

// Vite comes from the template's own install, so the API never needs Vite as a
// dependency. Each project gets a separate cache folder.

type ViteServer = {
  resolvedUrls: { local: string[] | null } | null
  listen: () => Promise<unknown>
  close: () => Promise<void>
}

type ViteModule = {
  createServer: (options: Record<string, unknown>) => Promise<ViteServer>
}

const modules = new Map<string, Promise<ViteModule>>()

export type VitePreviewInput = {
  workspaceDir: string
  templateDir: string
  cacheDir: string
  base: string
}

export type VitePreview = {
  url: string
  close: () => Promise<void>
}

export async function startVitePreview(
  input: VitePreviewInput
): Promise<VitePreview> {
  const vite = await loadVite(input.templateDir)

  const server = await vite.createServer({
    root: input.workspaceDir,
    base: input.base,
    configFile: path.join(input.workspaceDir, "vite.config.ts"),
    cacheDir: input.cacheDir,
    logLevel: "silent",
    clearScreen: false,
    server: {
      host: "127.0.0.1",
      port: 0,
      strictPort: false,
      hmr: false,
      // The linked node_modules folder lives outside the workspace root, so
      // Vite needs both paths to serve React and the Vite client.
      fs: { allow: [input.workspaceDir, input.templateDir] }
    }
  })

  try {
    await server.listen()

    const url = server.resolvedUrls?.local?.[0]
    if (!url) throw new Error("vite did not report a local url")

    return {
      url,
      close: () => server.close()
    }
  } catch (error) {
    await server.close().catch(() => {})
    throw error
  }
}

function loadVite(templateDir: string): Promise<ViteModule> {
  const entry = path.join(
    templateDir,
    "node_modules",
    "vite",
    "dist",
    "node",
    "index.js"
  )
  const cached = modules.get(entry)
  if (cached) return cached

  const loaded = (async () => {
    try {
      return (await import(pathToFileURL(entry).href)) as ViteModule
    } catch (error) {
      modules.delete(entry)
      throw error
    }
  })()

  modules.set(entry, loaded)
  return loaded
}
