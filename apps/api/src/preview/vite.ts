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

type ViteRequest = {
  url?: string
}

type ViteResponse = {
  statusCode: number
  setHeader: (name: string, value: string) => void
  end: (body: string) => void
}

type ViteServerLike = {
  middlewares: {
    use: (
      handler: (req: ViteRequest, res: ViteResponse, next: () => void) => void
    ) => void
  }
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
    },
    plugins: [viteClientStubPlugin(input.base)]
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

function viteClientStubPlugin(base: string) {
  const clientPath = `${base}@vite/client`

  return {
    name: "proclus:vite-client-stub",
    configureServer(server: ViteServerLike) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.split("?")[0] !== clientPath) return next()

        res.statusCode = 200
        res.setHeader("content-type", "text/javascript")
        res.end(VITE_CLIENT_STUB)
      })
    },
    transformIndexHtml: {
      order: "post" as const,
      handler(html: string) {
        return stripViteClientScript(html)
      }
    }
  }
}

const VITE_CLIENT_STUB = `const sheets = new Map();
let lastInserted;
export function updateStyle(id, content) {
  let style = sheets.get(id);
  if (!style) {
    style = document.createElement("style");
    style.setAttribute("type", "text/css");
    style.setAttribute("data-vite-dev-id", id);
    style.textContent = content;
    if (lastInserted) lastInserted.insertAdjacentElement("afterend", style);
    else document.head.appendChild(style);
    lastInserted = style;
    sheets.set(id, style);
    return;
  }
  if (style.textContent !== content) style.textContent = content;
}
export function removeStyle(id) {
  const style = sheets.get(id);
  if (!style) return;
  style.remove();
  sheets.delete(id);
}
export function createHotContext() {
  return {
    accept() {},
    acceptExports() {},
    dispose() {},
    prune() {},
    decline() {},
    invalidate() {},
    on() {},
    off() {},
    send() {},
    data: {}
  };
}
export function injectQuery(url, queryToInject) {
  if (url[0] !== "." && url[0] !== "/") return url;
  const pathname = url.replace(/[?#].*$/, "");
  const queryIndex = url.indexOf("?");
  const hashIndex = url.indexOf("#");
  const search = queryIndex >= 0
    ? url.slice(queryIndex + 1, hashIndex >= 0 ? hashIndex : undefined)
    : "";
  const hash = hashIndex >= 0 ? url.slice(hashIndex) : "";
  return pathname + "?" + queryToInject + (search ? "&" + search : "") + hash;
}
`

// Vite always injects its dev client in serve mode. The real client falls back
// to a 127.0.0.1 websocket and triggers browser local-network permission
// prompts, so preview serves this no-network stub with style support instead.
export function stripViteClientScript(html: string): string {
  return html.replace(
    /<script\b[^>]*\bsrc=["'][^"']*\/@vite\/client["'][^>]*>\s*<\/script>\s*/g,
    ""
  )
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
