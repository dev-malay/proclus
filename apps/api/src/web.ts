import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The built web app is served from the API origin with an SPA fallback.
// API paths stay JSON 404s instead of returning index.html.

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(MODULE_DIR, "../../..");
const DEFAULT_WEB_DIST_DIR = path.join(REPO_ROOT, "apps", "web", "dist");

export function webDistDir(): string {
  const value = process.env["WEB_DIST_DIR"]?.trim();
  return value ? path.resolve(REPO_ROOT, value) : DEFAULT_WEB_DIST_DIR;
}

export function isApiPath(pathname: string): boolean {
  return (
    pathname === "/config" ||
    pathname === "/health" ||
    pathname === "/projects" ||
    pathname.startsWith("/projects/") ||
    pathname === "/api" ||
    pathname.startsWith("/api/")
  );
}

export async function serveWebRequest(
  request: Request,
  rootDir: string = webDistDir()
): Promise<Response> {
  const url = new URL(request.url);
  let pathname: string;

  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return plainResponse("Bad request", 400);
  }

  if (isApiPath(pathname)) {
    return jsonNotFound();
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return plainResponse("Method not allowed", 405);
  }

  if (pathname.includes("\0")) {
    return plainResponse("Bad request", 400);
  }

  const root = path.resolve(rootDir);
  const relative = pathname.replace(/^\/+/, "");

  if (relative.length > 0 && !pathname.endsWith("/")) {
    const target = path.resolve(root, ...relative.split("/"));

    if (!isInside(root, target)) {
      return jsonNotFound();
    }

    const info = await stat(target).catch(() => null);

    if (info?.isFile()) {
      return fileResponse(
        target,
        request.method,
        pathname.startsWith("/assets/")
      );
    }
  }

  const index = path.join(root, "index.html");
  const indexInfo = await stat(index).catch(() => null);

  if (!indexInfo?.isFile()) {
    return jsonNotFound();
  }

  return fileResponse(index, request.method, false);
}

function isInside(root: string, target: string): boolean {
  return target === root || target.startsWith(root + path.sep);
}

function fileResponse(
  filePath: string,
  method: string,
  immutable: boolean
): Response {
  const file = Bun.file(filePath);
  const headers = new Headers({
    "cache-control": immutable
      ? "public, max-age=31536000, immutable"
      : "no-cache"
  });

  if (file.type) {
    headers.set("content-type", file.type);
  }

  if (method === "HEAD") {
    headers.set("content-length", String(file.size));
    return new Response(null, { status: 200, headers });
  }

  return new Response(file, { status: 200, headers });
}

function jsonNotFound(): Response {
  return new Response(JSON.stringify({ error: "not_found" }), {
    status: 404,
    headers: { "content-type": "application/json" }
  });
}

function plainResponse(body: string, status: number): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain;charset=utf-8" }
  });
}
