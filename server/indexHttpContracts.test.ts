import { rmSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { Server } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFixtureDist,
  EXPECTED_PERMISSIONS_POLICY,
  EXPECTED_ROOT_IMAGE_CACHE,
  startTestServer,
  stopTestServer,
  testStreamingRejection,
} from "../tests/helpers/serverIndexTestHelpers.js";
import {
  DEFAULT_MAX_BODY_BYTES,
  isPathWithinRoot,
  setServerLogLevelForTests,
  setServerLogSinkForTests,
} from "./index.js";
import { setRelayLogLevelForTests, setRelayLogSinkForTests } from "./relayLogger.js";
import { MAX_REQUEST_BODY_BYTES, resetMemoryStoreForTests } from "./room.js";

describe("server/index.ts HTTP contracts", () => {
  let activeServer: Server | null = null;
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    setServerLogSinkForTests(null);
    setServerLogLevelForTests(null);
    setRelayLogSinkForTests(null);
    setRelayLogLevelForTests(null);
    resetMemoryStoreForTests();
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

    const res = await fetch(`${started.baseUrl}/`, {
      headers: { "Accept-Encoding": "identity" },
    });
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

    // Non-matching If-None-Match overrides If-Modified-Since and serves 200 from static cache
    const mismatchRes = await fetch(`${started.baseUrl}/`, {
      headers: {
        "If-None-Match": 'W/"mismatch-etag"',
        "If-Modified-Since": lastModified!,
      },
    });
    expect(mismatchRes.status).toBe(200);
    expect(await mismatchRes.text()).toContain("Namesis SPA");
    expect(readFileSpy).toHaveBeenCalledTimes(1);

    // Cold-cache conditional 304 on an unread asset never reads from disk
    const headAsset = await fetch(`${started.baseUrl}/assets/app-abc123.js`, { method: "HEAD" });
    expect(headAsset.status).toBe(200);
    const assetEtag = headAsset.headers.get("etag");
    expect(assetEtag).toBeTruthy();
    expect(readFileSpy).toHaveBeenCalledTimes(1);

    const coldNotModified = await fetch(`${started.baseUrl}/assets/app-abc123.js`, {
      headers: { "If-None-Match": assetEtag! },
    });
    expect(coldNotModified.status).toBe(304);
    expect((await coldNotModified.arrayBuffer()).byteLength).toBe(0);
    expect(readFileSpy).toHaveBeenCalledTimes(1);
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

describe("server/index HTTP request body limits and method enforcement", () => {
  let server: Server | null = null;
  let port = 0;
  let baseUrl = "";

  beforeEach(async () => {
    resetMemoryStoreForTests();
    const started = await startTestServer();
    server = started.server;
    port = started.port;
    baseUrl = started.baseUrl;
  });

  afterEach(async () => {
    await stopTestServer(server);
    server = null;
    resetMemoryStoreForTests();
  });

  it("defines a safe non-zero default request body byte limit", () => {
    expect(DEFAULT_MAX_BODY_BYTES).toBeGreaterThan(0);
    expect(DEFAULT_MAX_BODY_BYTES).toBeLessThanOrEqual(MAX_REQUEST_BODY_BYTES);
  });

  it("rejects chunked POST /api/room exceeding MAX_REQUEST_BODY_BYTES mid-stream with 413", async () => {
    const res = await testStreamingRejection(port, "/api/room", 512 * 1024, 500);

    expect(res.status).toBe(413);
    expect(res.rejectedBeforeEnd).toBe(true);
    expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(JSON.parse(res.bodyText)).toEqual({ ok: false, error: "PAYLOAD_TOO_LARGE" });
  });

  it("rejects chunked POST /api/health mid-stream with 405 before buffering body", async () => {
    const res = await testStreamingRejection(port, "/api/health", 512 * 1024, 500);

    expect(res.status).toBe(405);
    expect(res.rejectedBeforeEnd).toBe(true);
    expect(res.headers["allow"]).toBe("GET, HEAD");
    expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(JSON.parse(res.bodyText)).toEqual({ ok: false, error: "METHOD_NOT_ALLOWED" });
  });

  it("rejects disallowed methods on /api/room mid-stream with 405 before buffering body", async () => {
    const putRes = await testStreamingRejection(port, "/api/room", 64 * 1024, 500, {
      method: "PUT",
    });

    expect(putRes.status).toBe(405);
    expect(putRes.rejectedBeforeEnd).toBe(true);
    expect(putRes.headers["allow"]).toBe("POST");
    expect(putRes.headers["cache-control"]).toBe("no-store");
    expect(JSON.parse(putRes.bodyText)).toEqual({ ok: false, error: "METHOD_NOT_ALLOWED" });

    const headRes = await fetch(`${baseUrl}/api/room`, { method: "HEAD" });
    expect(headRes.status).toBe(405);
    expect(headRes.headers.get("allow")).toBe("POST");
    expect(await headRes.text()).toBe("");
  });

  it("rejects oversized Content-Length on POST /api/room immediately before reading chunks", async () => {
    const res = await testStreamingRejection(port, "/api/room", 0, 500, {
      headers: {
        "Content-Length": String(MAX_REQUEST_BODY_BYTES + 1),
      },
    });

    expect(res.status).toBe(413);
    expect(res.rejectedBeforeEnd).toBe(true);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(JSON.parse(res.bodyText)).toEqual({ ok: false, error: "PAYLOAD_TOO_LARGE" });
  });

  it("preserves valid POST /api/room actions and per-action limits (16 KiB standard, 256 KiB host_broadcast)", async () => {
    const openRes = await fetch(`${baseUrl}/api/room`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "host_open",
        code: "LIM01",
        hostToken: "host-token-lim01",
      }),
    });
    expect(openRes.status).toBe(200);

    // Standard action > 16 KiB is still rejected with 413 by server/room.ts
    const oversizedStandardRes = await fetch(`${baseUrl}/api/room`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "host_open",
        code: "LIM02",
        hostToken: "x".repeat(20 * 1024),
      }),
    });
    expect(oversizedStandardRes.status).toBe(413);
    expect(await oversizedStandardRes.json()).toEqual({ ok: false, error: "PAYLOAD_TOO_LARGE" });

    // host_broadcast > 16 KiB and <= 256 KiB succeeds through the HTTP adapter
    const broadcastRes = await fetch(`${baseUrl}/api/room`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "host_broadcast",
        code: "LIM01",
        hostToken: "host-token-lim01",
        room: {
          code: "LIM01",
          phase: "lobby",
          padding: "p".repeat(32 * 1024),
        },
      }),
    });
    expect(broadcastRes.status).toBe(200);
    expect(await broadcastRes.json()).toMatchObject({ ok: true });
  });
});
