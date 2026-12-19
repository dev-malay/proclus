import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { isApiPath, serveWebRequest, webDistDir } from "./web";

const roots: string[] = [];

async function setup() {
  const base = await mkdtemp(path.join(tmpdir(), "proclus-web-"));
  roots.push(base);
  const dist = path.join(base, "dist");
  await mkdir(path.join(dist, "assets"), { recursive: true });
  await writeFile(
    path.join(dist, "index.html"),
    "<!doctype html><div id=\"root\"></div>\n"
  );
  await writeFile(path.join(dist, "assets", "app.js"), "console.log(1);\n");
  return { base, dist };
}

afterAll(async () => {
  await Promise.all(
    roots.map((root) => rm(root, { recursive: true, force: true }))
  );
});

describe("static web serving", () => {
  test("serves index.html for the root and SPA routes", async () => {
    const { dist } = await setup();

    for (const pathname of ["/", "/builder"]) {
      const response = await serveWebRequest(
        new Request(`http://localhost${pathname}`),
        dist
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(response.headers.get("cache-control")).toBe("no-cache");
      expect(await response.text()).toContain('id="root"');
    }
  });

  test("serves built assets with immutable caching", async () => {
    const { dist } = await setup();
    const response = await serveWebRequest(
      new Request("http://localhost/assets/app.js"),
      dist
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("immutable");
    expect(await response.text()).toBe("console.log(1);\n");
  });

  test("does not serve index.html for API paths", async () => {
    const { dist } = await setup();

    for (const pathname of [
      "/config",
      "/health",
      "/projects",
      "/projects/project-1/missing",
      "/api/auth/missing"
    ]) {
      const response = await serveWebRequest(
        new Request(`http://localhost${pathname}`),
        dist
      );

      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    }
  });

  test("rejects paths outside the dist folder", async () => {
    const { base, dist } = await setup();
    await writeFile(path.join(base, "secret.txt"), "secret\n");
    const response = await serveWebRequest(
      new Request("http://localhost/%2e%2e%2fsecret.txt"),
      dist
    );

    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("secret");
  });

  test("returns 404 when the build output is missing", async () => {
    const { base } = await setup();
    const response = await serveWebRequest(
      new Request("http://localhost/"),
      path.join(base, "missing")
    );

    expect(response.status).toBe(404);
  });

  test("supports HEAD requests", async () => {
    const { dist } = await setup();
    const response = await serveWebRequest(
      new Request("http://localhost/assets/app.js", { method: "HEAD" }),
      dist
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe("16");
    expect(await response.text()).toBe("");
  });

  test("recognizes API path prefixes", () => {
    expect(isApiPath("/projects/abc")).toBe(true);
    expect(isApiPath("/api/auth/session")).toBe(true);
    expect(isApiPath("/config")).toBe(true);
    expect(isApiPath("/health")).toBe(true);
    expect(isApiPath("/")).toBe(false);
    expect(isApiPath("/builder")).toBe(false);
  });

  test("resolves WEB_DIST_DIR from the repo root", () => {
    expect(webDistDir()).toEndWith(path.join("apps", "web", "dist"));
  });
});
