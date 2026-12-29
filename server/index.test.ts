// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AppServerOptions, createAppServer, isPathWithinRoot } from "./index.js";

const EXPECTED_PERMISSIONS_POLICY = "camera=(), microphone=(), geolocation=()";
const EXPECTED_ROOT_IMAGE_CACHE = "public, max-age=86400, stale-while-revalidate=604800";

async function startTestServer(
  options: AppServerOptions,
): Promise<{ server: Server; baseUrl: string }> {
  const server = createAppServer(options);
  await new Promise<void>((resolveReady, rejectReady) => {
    server.once("error", rejectReady);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectReady);
      resolveReady();
    });
  });
  const address = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function stopTestServer(server: Server | null): Promise<void> {
  if (!server) return;
  await new Promise<void>((resolveClosed, rejectClosed) => {
    server.close((err) => {
      if (err) {
        rejectClosed(err);
        return;
      }
      resolveClosed();
    });
  });
}

function createFixtureDist(): string {
  const dir = mkdtempSync(join(tmpdir(), "namesis-server-test-"));
  writeFileSync(join(dir, "index.html"), "<!DOCTYPE html><html><body>Namesis SPA</body></html>");
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "assets", "app-abc123.js"), 'console.log("ok");');
  writeFileSync(join(dir, "favicon.svg"), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  writeFileSync(join(dir, "icon-192.png"), Buffer.from([137, 80, 78, 71]));
  writeFileSync(join(dir, "icon-512.png"), Buffer.from([137, 80, 78, 71]));
  writeFileSync(join(dir, "apple-touch-icon.png"), Buffer.from([137, 80, 78, 71]));
  writeFileSync(join(dir, "og-image.png"), Buffer.from([137, 80, 78, 71]));
  writeFileSync(join(dir, "og-image.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  writeFileSync(join(dir, "og-image.svg"), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  return dir;
}

describe("server/index.ts HTTP contracts", () => {
  let activeServer: Server | null = null;
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await stopTestServer(activeServer);
    activeServer = null;
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("serves GET / with clean security headers, no-cache, ETag, Last-Modified, and Content-Length", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);
    const indexSize = statSync(join(distDir, "index.html")).size;

    const started = await startTestServer({ distDir });
    activeServer = started.server;

    const res = await fetch(`${started.baseUrl}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("permissions-policy")).toBe(EXPECTED_PERMISSIONS_POLICY);
    expect(res.headers.get("permissions-policy")).not.toContain("interest-cohort");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("content-length")).toBe(String(indexSize));
    expect(res.headers.get("etag")).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]+"$/);
    expect(res.headers.get("last-modified")).toBeTruthy();
    expect(await res.text()).toContain("Namesis SPA");
  });

  it("returns HTTP 304 without body bytes or disk reads when If-None-Match or If-Modified-Since matches", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);

    const readFileSpy = vi.fn((filePath: string) => readFile(filePath));
    const started = await startTestServer({ distDir, readFile: readFileSpy });
    activeServer = started.server;

    const initial = await fetch(`${started.baseUrl}/`);
    expect(initial.status).toBe(200);
    const etag = initial.headers.get("etag");
    const lastModified = initial.headers.get("last-modified");
    expect(etag).toBeTruthy();
    expect(lastModified).toBeTruthy();
    expect(readFileSpy).toHaveBeenCalledTimes(1);

    // Matching If-None-Match returns 304 with zero body bytes and no readFile call
    const etagRes = await fetch(`${started.baseUrl}/`, {
      headers: { "If-None-Match": etag! },
    });
    expect(etagRes.status).toBe(304);
    expect(etagRes.headers.get("etag")).toBe(etag);
    expect(etagRes.headers.get("cache-control")).toBe("no-cache");
    expect(etagRes.headers.get("permissions-policy")).toBe(EXPECTED_PERMISSIONS_POLICY);
    expect((await etagRes.arrayBuffer()).byteLength).toBe(0);
    expect(readFileSpy).toHaveBeenCalledTimes(1);

    // Matching If-Modified-Since returns 304 without disk read
    const imsRes = await fetch(`${started.baseUrl}/`, {
      headers: { "If-Modified-Since": lastModified! },
    });
    expect(imsRes.status).toBe(304);
    expect((await imsRes.arrayBuffer()).byteLength).toBe(0);
    expect(readFileSpy).toHaveBeenCalledTimes(1);

    // Non-matching If-None-Match overrides If-Modified-Since and serves 200
    const mismatchRes = await fetch(`${started.baseUrl}/`, {
      headers: {
        "If-None-Match": 'W/"mismatch-etag"',
        "If-Modified-Since": lastModified!,
      },
    });
    expect(mismatchRes.status).toBe(200);
    expect(await mismatchRes.text()).toContain("Namesis SPA");
    expect(readFileSpy).toHaveBeenCalledTimes(2);
  });

  it("serves HEAD / with accurate Content-Length and zero body bytes without reading the file from disk", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);
    const indexSize = statSync(join(distDir, "index.html")).size;

    const readFileSpy = vi.fn((filePath: string) => readFile(filePath));
    const started = await startTestServer({ distDir, readFile: readFileSpy });
    activeServer = started.server;

    const headRes = await fetch(`${started.baseUrl}/`, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-length")).toBe(String(indexSize));
    expect(headRes.headers.get("etag")).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]+"$/);
    expect(headRes.headers.get("last-modified")).toBeTruthy();
    expect(headRes.headers.get("permissions-policy")).toBe(EXPECTED_PERMISSIONS_POLICY);
    expect((await headRes.arrayBuffer()).byteLength).toBe(0);
    expect(readFileSpy).not.toHaveBeenCalled();
  });

  it("returns HTTP 404 for missing /assets/* and missing static file extensions while preserving SPA fallback", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);

    const started = await startTestServer({ distDir });
    activeServer = started.server;

    const missingAsset = await fetch(`${started.baseUrl}/assets/does-not-exist.js`);
    expect(missingAsset.status).toBe(404);
    expect(missingAsset.headers.get("permissions-policy")).toBe(EXPECTED_PERMISSIONS_POLICY);
    expect(missingAsset.headers.get("cache-control")).toBe("no-store");
    expect(missingAsset.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const missingAssetBody = await missingAsset.text();
    expect(missingAssetBody).not.toContain("<!DOCTYPE");
    expect(missingAssetBody).not.toContain("<html");

    const missingExt = await fetch(`${started.baseUrl}/missing-style.css`);
    expect(missingExt.status).toBe(404);
    expect(missingExt.headers.get("cache-control")).toBe("no-store");
    expect(await missingExt.text()).not.toContain("<!DOCTYPE");

    const existingAsset = await fetch(`${started.baseUrl}/assets/app-abc123.js`);
    expect(existingAsset.status).toBe(200);
    expect(existingAsset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(existingAsset.headers.get("etag")).toBeTruthy();
    expect(await existingAsset.text()).toContain('console.log("ok")');

    // Extensionless SPA routes still fall back to index.html
    const spaRoute = await fetch(`${started.baseUrl}/room/ABCD`);
    expect(spaRoute.status).toBe(200);
    expect(spaRoute.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(spaRoute.headers.get("cache-control")).toBe("no-cache");
    expect(await spaRoute.text()).toContain("Namesis SPA");
  });

  it("returns HTTP 404 JSON with no-store for unknown /api/* routes regardless of HTTP method", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);

    const started = await startTestServer({ distDir });
    activeServer = started.server;

    for (const method of ["GET", "POST", "PUT", "DELETE"] as const) {
      const res = await fetch(`${started.baseUrl}/api/does-not-exist`, { method });
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("permissions-policy")).toBe(EXPECTED_PERMISSIONS_POLICY);
      expect(await res.json()).toEqual({ ok: false, error: "NOT_FOUND" });
    }

    const headApi = await fetch(`${started.baseUrl}/api/does-not-exist`, { method: "HEAD" });
    expect(headApi.status).toBe(404);
    expect(headApi.headers.get("cache-control")).toBe("no-store");
    expect((await headApi.arrayBuffer()).byteLength).toBe(0);
  });

  it("returns HTTP 400 with security headers and no-store on malformed percent-encoded URIs without logging internal errors", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const started = await startTestServer({ distDir });
    activeServer = started.server;

    const res = await fetch(`${started.baseUrl}/%E0%A4%A`);
    expect(res.status).toBe(400);
    expect(res.headers.get("permissions-policy")).toBe(EXPECTED_PERMISSIONS_POLICY);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("serves root icons and social images with 24-hour cache window and ETag", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);

    const started = await startTestServer({ distDir });
    activeServer = started.server;

    const rootAssets = [
      "/favicon.svg",
      "/icon-192.png",
      "/icon-512.png",
      "/apple-touch-icon.png",
      "/og-image.png",
      "/og-image.svg",
      "/og-image.jpg",
    ];

    for (const assetPath of rootAssets) {
      const res = await fetch(`${started.baseUrl}${assetPath}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe(EXPECTED_ROOT_IMAGE_CACHE);
      expect(res.headers.get("etag")).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]+"$/);
      expect(res.headers.get("permissions-policy")).toBe(EXPECTED_PERMISSIONS_POLICY);
    }
  });

  it("prevents sibling-prefix directory matches in isPathWithinRoot", () => {
    expect(isPathWithinRoot("/tmp/app/dist", "/tmp/app/dist/index.html")).toBe(true);
    expect(isPathWithinRoot("/tmp/app/dist", "/tmp/app/dist")).toBe(true);
    expect(isPathWithinRoot("/tmp/app/dist", "/tmp/app/dist-server/index.js")).toBe(false);
    expect(isPathWithinRoot("/tmp/app/dist", "/tmp/app/dist2/secret.txt")).toBe(false);
  });
});
