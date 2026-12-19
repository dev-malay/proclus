import { describe, expect, test } from "bun:test";
import {
  previewBasePath,
  proxyPreview,
  publicPreviewUrl
} from "./proxy";

describe("preview proxy", () => {
  test("builds the preview path under the project", () => {
    expect(previewBasePath("project-1")).toBe(
      "/projects/project-1/preview/"
    );
  });

  test("builds a public url from forwarded headers", () => {
    const request = new Request(
      "http://internal:4000/projects/project-1/preview",
      {
        headers: {
          "x-forwarded-proto": "https",
          "x-forwarded-host": "proclus.onrender.com"
        }
      }
    );

    expect(publicPreviewUrl(request, "project-1")).toBe(
      "https://proclus.onrender.com/projects/project-1/preview/"
    );
  });

  test("falls back to the request origin", () => {
    const request = new Request(
      "http://localhost:4000/projects/project-1/preview"
    );

    expect(publicPreviewUrl(request, "project-1")).toBe(
      "http://localhost:4000/projects/project-1/preview/"
    );
  });

  test("forwards requests and strips transport headers", async () => {
    const originalFetch = globalThis.fetch;
    const captured = {
      url: "",
      method: "",
      headers: new Headers()
    };

    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit
    ) => {
      captured.url = String(input);
      captured.method = init?.method ?? "GET";
      captured.headers = new Headers(init?.headers);
      return new Response("upstream body", {
        status: 200,
        headers: {
          "content-type": "text/html",
          "content-encoding": "gzip",
          "content-length": "999",
          connection: "keep-alive",
          "x-upstream": "yes"
        }
      });
    }) as unknown as typeof fetch;

    try {
      const request = new Request(
        "http://public.example/projects/project-1/preview/src/main.tsx?t=1",
        {
          headers: {
            "accept-encoding": "gzip, br",
            "x-custom": "1"
          }
        }
      );
      const response = await proxyPreview(request, "http://127.0.0.1:5001/");

      expect(captured.url).toBe(
        "http://127.0.0.1:5001/projects/project-1/preview/src/main.tsx?t=1"
      );
      expect(captured.method).toBe("GET");
      expect(captured.headers.get("host")).toBeNull();
      expect(captured.headers.get("accept-encoding")).toBe("identity");
      expect(captured.headers.get("x-custom")).toBe("1");
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("text/html");
      expect(response.headers.get("content-encoding")).toBeNull();
      expect(response.headers.get("content-length")).toBeNull();
      expect(response.headers.get("connection")).toBeNull();
      expect(response.headers.get("x-upstream")).toBe("yes");
      expect(await response.text()).toBe("upstream body");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("rewrites internal redirects to relative paths", async () => {
    const originalFetch = globalThis.fetch;

    globalThis.fetch = (async () =>
      new Response(null, {
        status: 302,
        headers: {
          location: "http://127.0.0.1:5001/projects/project-1/preview/next"
        }
      })) as unknown as typeof fetch;

    try {
      const request = new Request(
        "http://public.example/projects/project-1/preview/"
      );
      const response = await proxyPreview(request, "http://127.0.0.1:5001/");

      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe(
        "/projects/project-1/preview/next"
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
