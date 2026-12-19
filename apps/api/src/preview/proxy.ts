// Preview traffic stays on the API origin and is proxied to the internal Vite
// server, so previews work behind a single public port.

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade"
]);

const RESPONSE_SKIP = new Set([
  "content-encoding",
  "content-length",
  "set-cookie"
]);

const HOST_PATTERN = /^[A-Za-z0-9.-]+(?::\d+)?$|^\[[0-9A-Fa-f:]+\](?::\d+)?$/;

export function previewBasePath(projectId: string): string {
  return `/projects/${encodeURIComponent(projectId)}/preview/`;
}

export function publicPreviewUrl(request: Request, projectId: string): string {
  return `${publicOrigin(request)}${previewBasePath(projectId)}`;
}

export function publicOrigin(request: Request): string {
  const url = new URL(request.url);
  const forwardedProto = firstHeaderValue(
    request.headers.get("x-forwarded-proto")
  );
  const protocol =
    forwardedProto === "http" || forwardedProto === "https"
      ? forwardedProto
      : url.protocol.replace(":", "");
  const forwardedHost = hostValue(request.headers.get("x-forwarded-host"));
  const host = hostValue(request.headers.get("host"));

  return `${protocol}://${forwardedHost ?? host ?? url.host}`;
}

export async function proxyPreview(
  request: Request,
  previewUrl: string
): Promise<Response> {
  const url = new URL(request.url);
  const upstreamUrl = new URL(previewUrl);
  upstreamUrl.pathname = url.pathname;
  upstreamUrl.search = url.search;

  const headers = new Headers();

  request.headers.forEach((value, key) => {
    const lower = key.toLowerCase();

    if (lower === "host" || lower === "accept-encoding") return;
    if (HOP_BY_HOP.has(lower)) return;

    headers.append(key, value);
  });
  headers.set("accept-encoding", "identity");

  const method = request.method === "HEAD" ? "HEAD" : "GET";
  const upstream = await fetch(upstreamUrl, {
    method,
    headers,
    redirect: "manual"
  });
  const responseHeaders = new Headers();

  upstream.headers.forEach((value, key) => {
    const lower = key.toLowerCase();

    if (HOP_BY_HOP.has(lower)) return;
    if (RESPONSE_SKIP.has(lower)) return;

    if (lower === "location") {
      responseHeaders.set(key, rewriteLocation(value, upstreamUrl));
      return;
    }

    responseHeaders.append(key, value);
  });

  const noBody =
    method === "HEAD" ||
    upstream.status === 204 ||
    upstream.status === 205 ||
    upstream.status === 304;

  return new Response(noBody ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders
  });
}

function rewriteLocation(value: string, upstreamUrl: URL): string {
  try {
    const parsed = new URL(value, upstreamUrl);

    if (parsed.origin === upstreamUrl.origin) {
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
  } catch {
    return value;
  }

  return value;
}

function firstHeaderValue(value: string | null): string | null {
  if (!value) return null;

  const first = value.split(",")[0]?.trim();
  return first ? first : null;
}

function hostValue(value: string | null): string | null {
  const host = firstHeaderValue(value);

  return host && HOST_PATTERN.test(host) ? host : null;
}
