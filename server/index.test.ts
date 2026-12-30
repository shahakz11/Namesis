// @vitest-environment node
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AppServerOptions,
  createAppServer,
  DEFAULT_MAX_BODY_BYTES,
  isPathWithinRoot,
  type ServerLogRecord,
  setServerLogLevelForTests,
  setServerLogSinkForTests,
} from "./index.js";
import {
  type RelayLogRecord,
  setRelayLogLevelForTests,
  setRelayLogSinkForTests,
} from "./relayLogger.js";
import { MAX_REQUEST_BODY_BYTES, resetMemoryStoreForTests, setStoreForTests } from "./room.js";

const EXPECTED_PERMISSIONS_POLICY = "camera=(), microphone=(), geolocation=()";
const EXPECTED_ROOT_IMAGE_CACHE = "public, max-age=86400, stale-while-revalidate=604800";

async function startTestServer(
  options?: AppServerOptions,
): Promise<{ server: Server; port: number; baseUrl: string }> {
  const server = createAppServer(options);
  await new Promise<void>((resolveReady, rejectReady) => {
    server.once("error", rejectReady);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectReady);
      resolveReady();
    });
  });
  const address = server.address() as AddressInfo;
  return { server, port: address.port, baseUrl: `http://127.0.0.1:${address.port}` };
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

interface StreamingRejectionResult {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly bodyText: string;
  readonly rejectedBeforeEnd: boolean;
}

function testStreamingRejection(
  port: number,
  path: string,
  totalBytes: number,
  delayBeforeEndMs: number,
  options?: { readonly method?: string; readonly headers?: Record<string, string> },
): Promise<StreamingRejectionResult> {
  return new Promise((resolve, reject) => {
    let ended = false;
    let settled = false;
    let endTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (result: StreamingRejectionResult): void => {
      if (settled) return;
      settled = true;
      if (endTimer) clearTimeout(endTimer);
      resolve(result);
    };

    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      if (endTimer) clearTimeout(endTimer);
      reject(err);
    };

    const requestHeaders: Record<string, string> = {
      "Content-Type": "application/json",
      ...options?.headers,
    };
    if (!("Content-Length" in requestHeaders) && !("Transfer-Encoding" in requestHeaders)) {
      requestHeaders["Transfer-Encoding"] = "chunked";
    }

    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: options?.method ?? "POST",
        headers: requestHeaders,
      },
      (res) => {
        const rejectedBeforeEnd = !ended;
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on("end", () => {
          finish({
            status: res.statusCode ?? 0,
            headers: res.headers,
            bodyText: Buffer.concat(chunks).toString("utf8"),
            rejectedBeforeEnd,
          });
        });
        res.on("error", fail);
      },
    );

    req.on("error", (err) => {
      // Once the server rejects and closes the connection mid-stream, the client
      // socket may emit ECONNRESET/EPIPE on pending writes; ignore if already settled.
      if (!settled) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ECONNRESET" && code !== "EPIPE") {
          fail(err);
        }
      }
    });

    if (totalBytes > 0) {
      const chunkSize = 16 * 1024;
      const chunk = Buffer.alloc(chunkSize, " ");
      let remaining = totalBytes;
      while (remaining > 0) {
        const toWrite = Math.min(chunkSize, remaining);
        req.write(toWrite === chunkSize ? chunk : chunk.subarray(0, toWrite));
        remaining -= toWrite;
      }
    } else {
      req.flushHeaders();
    }

    endTimer = setTimeout(() => {
      ended = true;
      if (!req.destroyed && !req.writableEnded) {
        req.end();
      }
    }, delayBeforeEndMs);
  });
}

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

describe("server/index structured Cloud Logging on edge paths (404, 405, 413, 500)", () => {
  let server: Server | null = null;
  let port = 0;
  let baseUrl = "";
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    setServerLogSinkForTests(null);
    setServerLogLevelForTests(null);
    setRelayLogSinkForTests(null);
    setRelayLogLevelForTests(null);
    resetMemoryStoreForTests();
    await stopTestServer(server);
    server = null;
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("sets X-Request-Id and emits scrubbed structured JSON logs to stdout for 404, 405, and 413 edge rejections", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    setServerLogLevelForTests("info");

    const started = await startTestServer();
    server = started.server;
    port = started.port;
    baseUrl = started.baseUrl;

    // 404 unknown /api/* route with sensitive query parameters
    const notFoundRes = await fetch(
      `${baseUrl}/api/unknown-endpoint?room=SECRET404&hostToken=htok_404`,
      { headers: { "x-request-id": "req-edge-404" } },
    );
    expect(notFoundRes.status).toBe(404);
    expect(notFoundRes.headers.get("x-request-id")).toBe("req-edge-404");
    expect(await notFoundRes.json()).toEqual({ ok: false, error: "NOT_FOUND" });

    // 405 early API rejection
    const methodRes = await fetch(`${baseUrl}/api/room`, {
      method: "GET",
      headers: { "x-request-id": "req-edge-405" },
    });
    expect(methodRes.status).toBe(405);
    expect(methodRes.headers.get("allow")).toBe("POST");
    expect(methodRes.headers.get("x-request-id")).toBe("req-edge-405");
    expect(await methodRes.json()).toEqual({ ok: false, error: "METHOD_NOT_ALLOWED" });

    // 413 mid-stream early API rejection
    const tooLargeRes = await testStreamingRejection(port, "/api/room", 512 * 1024, 500, {
      headers: { "x-request-id": "req-edge-413" },
    });
    expect(tooLargeRes.status).toBe(413);
    expect(tooLargeRes.rejectedBeforeEnd).toBe(true);
    expect(tooLargeRes.headers["x-request-id"]).toBe("req-edge-413");
    expect(JSON.parse(tooLargeRes.bodyText)).toEqual({ ok: false, error: "PAYLOAD_TOO_LARGE" });

    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledTimes(3);

    const line404 = String(logSpy.mock.calls[0]?.[0]);
    const rec404 = JSON.parse(line404) as ServerLogRecord;
    expect(rec404).toMatchObject({
      event: "server.request",
      level: "info",
      severity: "INFO",
      requestId: "req-edge-404",
      method: "GET",
      path: "/api/unknown-endpoint",
      status: 404,
      ok: false,
      errorCode: "NOT_FOUND",
    });
    expect(line404).not.toContain("SECRET404");
    expect(line404).not.toContain("htok_404");
    expect(line404).not.toContain("?room=");

    const rec405 = JSON.parse(String(logSpy.mock.calls[1]?.[0])) as ServerLogRecord;
    expect(rec405).toMatchObject({
      event: "server.request",
      level: "warn",
      severity: "WARNING",
      requestId: "req-edge-405",
      method: "GET",
      path: "/api/room",
      status: 405,
      ok: false,
      errorCode: "METHOD_NOT_ALLOWED",
    });

    const rec413 = JSON.parse(String(logSpy.mock.calls[2]?.[0])) as ServerLogRecord;
    expect(rec413).toMatchObject({
      event: "server.request",
      level: "warn",
      severity: "WARNING",
      requestId: "req-edge-413",
      method: "POST",
      path: "/api/room",
      status: 413,
      ok: false,
      errorCode: "PAYLOAD_TOO_LARGE",
    });
  });

  it("scrubs top-level 500 errors, emits ERROR JSON to stdout without console.error, and correlates X-Request-Id with room.ts", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    setServerLogLevelForTests("info");
    setRelayLogLevelForTests("info");

    const boom = new Error(
      'Unexpected store fault at https://namesis.app/?room=ROOM500&hostToken=htok_500 nickname="Noam500"',
    );
    setStoreForTests({
      get: async () => {
        throw boom;
      },
      getWithMetadata: async () => {
        throw boom;
      },
      set: async () => ({ etag: "mock", modified: true }),
      delete: async () => {},
      list: async () => ({ blobs: [] }),
    });

    const started = await startTestServer();
    server = started.server;
    baseUrl = started.baseUrl;

    const res = await fetch(`${baseUrl}/api/room`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "host_poll",
        code: "ROOM500",
        hostToken: "htok_500",
      }),
    });

    expect(res.status).toBe(500);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
    const responseRequestId = res.headers.get("x-request-id");
    expect(responseRequestId).toBeTruthy();
    expect(await res.json()).toEqual({ ok: false, error: "INTERNAL_SERVER_ERROR" });

    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();

    const lines = logSpy.mock.calls.map((call) => String(call[0]));
    const parsed = lines.map((line) => JSON.parse(line) as RelayLogRecord | ServerLogRecord);

    const diagnosticLog = parsed.find((rec) => rec.event === "relay.diagnostic");
    const relayReqLog = parsed.find((rec) => rec.event === "relay.request");
    const serverErrLog = parsed.find((rec) => rec.event === "server.error");

    expect(diagnosticLog).toMatchObject({
      event: "relay.diagnostic",
      level: "error",
      severity: "ERROR",
      requestId: responseRequestId,
    });
    expect(relayReqLog).toMatchObject({
      event: "relay.request",
      level: "error",
      severity: "ERROR",
      status: 500,
      errorCode: "INTERNAL_ERROR",
      requestId: responseRequestId,
    });
    expect(serverErrLog).toMatchObject({
      event: "server.error",
      level: "error",
      severity: "ERROR",
      status: 500,
      errorCode: "INTERNAL_SERVER_ERROR",
      requestId: responseRequestId,
      errorName: "Error",
    });

    for (const line of lines) {
      expect(line).not.toContain("ROOM500");
      expect(line).not.toContain("htok_500");
      expect(line).not.toContain("Noam500");
      expect(line).not.toContain("?room=");
      expect(line).not.toContain("at Object.");
    }
  });
});

function extractMetaContent(
  html: string,
  attrName: "property" | "name",
  attrValue: string,
): string {
  const escaped = attrValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `<meta\\s+[^>]*${attrName}=["']${escaped}["'][^>]*content=["']([^"']*)["'][^>]*>`,
    "i",
  );
  const match = html.match(pattern);
  expect(match?.[1], `Missing <meta ${attrName}="${attrValue}">`).toBeDefined();
  return match?.[1] ?? "";
}

function extractTitle(html: string): string {
  const match = html.match(/<title>([\s\S]*?)<\/title>/i);
  expect(match?.[1], "Missing <title>").toBeDefined();
  return match?.[1] ?? "";
}

function extractCanonicalHref(html: string): string {
  const match = html.match(/<link\s+[^>]*rel=["']canonical["'][^>]*href=["']([^"']+)["'][^>]*>/i);
  expect(match?.[1], 'Missing <link rel="canonical">').toBeDefined();
  return match?.[1] ?? "";
}

function parseJpegHeader(bytes: Buffer): {
  readonly width: number;
  readonly height: number;
  readonly isProgressive: boolean;
} {
  expect(bytes[0]).toBe(0xff);
  expect(bytes[1]).toBe(0xd8);
  let offset = 2;
  while (offset < bytes.length - 1) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset += 1;
    }
    const marker = bytes[offset];
    offset += 1;
    if (marker === undefined || marker === 0xd9 || marker === 0xda) break;
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
    if (offset + 2 > bytes.length) break;
    const segmentLength = bytes.readUInt16BE(offset);
    if (marker === 0xc0 || marker === 0xc2) {
      return {
        height: bytes.readUInt16BE(offset + 3),
        width: bytes.readUInt16BE(offset + 5),
        isProgressive: marker === 0xc2,
      };
    }
    offset += segmentLength;
  }
  throw new Error("Could not find SOF0/SOF2 frame header in JPEG");
}

describe("server/index dynamic social preview metadata and English OG image", () => {
  const repoRoot = resolve(import.meta.dirname, "..");
  const publicDir = join(repoRoot, "public");
  const indexHtmlSource = readFileSync(join(repoRoot, "index.html"), "utf8");
  let tempDistDir = "";
  let server: Server | null = null;
  let baseUrl = "";

  beforeEach(async () => {
    tempDistDir = mkdtempSync(join(tmpdir(), "namesis-social-preview-"));
    copyFileSync(join(repoRoot, "index.html"), join(tempDistDir, "index.html"));
    copyFileSync(join(publicDir, "og-image-en.jpg"), join(tempDistDir, "og-image-en.jpg"));
    copyFileSync(join(publicDir, "og-image-en.svg"), join(tempDistDir, "og-image-en.svg"));

    const appServer = createAppServer({ distDir: tempDistDir });
    await new Promise<void>((resolveReady, rejectReady) => {
      appServer.once("error", rejectReady);
      appServer.listen(0, "127.0.0.1", () => {
        appServer.off("error", rejectReady);
        resolveReady();
      });
    });
    server = appServer;
    const address = appServer.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    await stopTestServer(server);
    server = null;
    if (tempDistDir) {
      rmSync(tempDistDir, { recursive: true, force: true });
      tempDistDir = "";
    }
  });

  it("serves default root HTML verbatim for GET / and supports HEAD /", async () => {
    const getRes = await fetch(`${baseUrl}/`);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(getRes.headers.get("cache-control")).toBe("no-cache");
    const body = await getRes.text();
    expect(body).toBe(indexHtmlSource);

    const headRes = await fetch(`${baseUrl}/`, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(headRes.headers.get("cache-control")).toBe("no-cache");
    expect(Number(headRes.headers.get("content-length"))).toBe(Buffer.byteLength(body, "utf8"));
    expect(await headRes.text()).toBe("");
  });

  it("rewrites Daily Challenge US link with score, challenger, en_US locale, and /og-image-en.jpg", async () => {
    const res = await fetch(`${baseUrl}/?daily=2026-05-01&c=US&target=420&by=Dana`);
    expect(res.status).toBe(200);
    const html = await res.text();

    const title = extractTitle(html);
    expect(title).toContain("420");
    expect(title).toContain("Dana");
    expect(extractMetaContent(html, "name", "description")).toContain("420");
    expect(extractMetaContent(html, "name", "description")).toContain("Dana");
    expect(extractMetaContent(html, "property", "og:locale")).toBe("en_US");
    expect(extractMetaContent(html, "property", "og:image")).toMatch(/\/og-image-en\.jpg$/);
    expect(extractMetaContent(html, "property", "og:image:secure_url")).toMatch(
      /\/og-image-en\.jpg$/,
    );
    expect(extractMetaContent(html, "name", "twitter:image")).toMatch(/\/og-image-en\.jpg$/);
    expect(extractCanonicalHref(html)).toBe("https://namesis.netlify.app/");
  });

  it("rewrites room invite links with room code while keeping root canonical", async () => {
    const res = await fetch(`${baseUrl}/?room=ABCDE`);
    expect(res.status).toBe(200);
    const html = await res.text();

    expect(extractTitle(html)).toContain("ABCDE");
    expect(extractMetaContent(html, "property", "og:title")).toContain("ABCDE");
    expect(extractMetaContent(html, "name", "twitter:title")).toContain("ABCDE");
    expect(extractCanonicalHref(html)).toBe("https://namesis.netlify.app/");
  });

  it("rewrites ?lang=en and ?country=US with English tags, /og-image-en.jpg, self canonical, and HEAD support", async () => {
    const langRes = await fetch(`${baseUrl}/?lang=en`);
    expect(langRes.status).toBe(200);
    const langHtml = await langRes.text();
    expect(extractMetaContent(langHtml, "property", "og:locale")).toBe("en_US");
    expect(extractMetaContent(langHtml, "property", "og:image")).toMatch(/\/og-image-en\.jpg$/);
    expect(extractCanonicalHref(langHtml)).toBe("https://namesis.netlify.app/?lang=en");

    const langHead = await fetch(`${baseUrl}/?lang=en`, { method: "HEAD" });
    expect(langHead.status).toBe(200);
    expect(Number(langHead.headers.get("content-length"))).toBe(
      Buffer.byteLength(langHtml, "utf8"),
    );
    expect(await langHead.text()).toBe("");

    const countryRes = await fetch(`${baseUrl}/?country=US`);
    expect(countryRes.status).toBe(200);
    const countryHtml = await countryRes.text();
    expect(extractMetaContent(countryHtml, "property", "og:locale")).toBe("en_US");
    expect(extractMetaContent(countryHtml, "property", "og:image")).toMatch(/\/og-image-en\.jpg$/);
    expect(extractCanonicalHref(countryHtml)).toBe("https://namesis.netlify.app/?country=US");
  });

  it("ignores XSS payloads in query params and returns safe default metadata", async () => {
    const res = await fetch(`${baseUrl}/?room=%3Cscript%3E&by=%22%3E%3Csvg%3E`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toBe(indexHtmlSource);
    expect(extractTitle(html)).not.toContain("<script>");
    expect(extractMetaContent(html, "property", "og:title")).not.toContain("<script>");
    expect(html).not.toContain("><svg>");
  });

  it("serves /og-image-en.jpg (1200x630 progressive JPEG < 100 KB) and /og-image-en.svg with social cache headers", async () => {
    const expectedCache = "public, max-age=86400, stale-while-revalidate=604800";
    const jpgPath = join(publicDir, "og-image-en.jpg");
    const jpgStats = statSync(jpgPath);
    expect(jpgStats.size).toBeGreaterThan(0);
    expect(jpgStats.size).toBeLessThan(100 * 1024);

    const jpgMeta = parseJpegHeader(readFileSync(jpgPath));
    expect(jpgMeta).toEqual({ width: 1200, height: 630, isProgressive: true });

    const jpgRes = await fetch(`${baseUrl}/og-image-en.jpg`);
    expect(jpgRes.status).toBe(200);
    expect(jpgRes.headers.get("content-type")).toBe("image/jpeg");
    expect(jpgRes.headers.get("cache-control")).toBe(expectedCache);
    expect(jpgRes.headers.get("x-content-type-options")).toBe("nosniff");

    const svgRes = await fetch(`${baseUrl}/og-image-en.svg`);
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("content-type")).toBe("image/svg+xml");
    expect(svgRes.headers.get("cache-control")).toBe(expectedCache);
  });
});
