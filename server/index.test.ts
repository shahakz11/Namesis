// @vitest-environment node
import { EventEmitter } from "node:events";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  brotliCompressSync,
  brotliDecompressSync,
  gunzipSync,
  gzipSync,
  constants as zlibConstants,
} from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type HealthLogRecord,
  setHealthLogLevelForTests,
  setHealthLogSinkForTests,
} from "./health.js";
import {
  type AppServerOptions,
  BROTLI_QUALITY,
  compressBuffer,
  createAppServer,
  DEFAULT_MAX_BODY_BYTES,
  DYNAMIC_BROTLI_QUALITY,
  DYNAMIC_GZIP_LEVEL,
  GZIP_LEVEL,
  isCompressibleContentType,
  isPathWithinRoot,
  logServerStartup,
  negotiateEncoding,
  registerServerLifecycle,
  type ServerLogRecord,
  type SseRouteHandler,
  type SseStreamContext,
  SseStreamRegistry,
  StaticAssetCache,
  setServerLogLevelForTests,
  setServerLogSinkForTests,
} from "./index.js";
import {
  type RelayLogRecord,
  setRelayLogLevelForTests,
  setRelayLogSinkForTests,
} from "./relayLogger.js";
import { MAX_REQUEST_BODY_BYTES, resetMemoryStoreForTests, setStoreForTests } from "./room.js";
import { createRedisRelayStore, type RedisClientLike } from "./store.js";

const EXPECTED_PERMISSIONS_POLICY = "camera=(), microphone=(), geolocation=()";
const EXPECTED_ROOT_IMAGE_CACHE = "public, max-age=86400, stale-while-revalidate=604800";

interface RawHttpResponse {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}

function requestRaw(
  port: number,
  path: string,
  options?: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  },
): Promise<RawHttpResponse> {
  return new Promise((resolveResponse, rejectRequest) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: options?.method ?? "GET",
        headers: options?.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolveResponse({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on("error", rejectRequest);
    if (options?.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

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

describe("negotiateEncoding", () => {
  it("prefers br over gzip when both are accepted with equal weight", () => {
    expect(negotiateEncoding("br, gzip")).toBe("br");
    expect(negotiateEncoding("gzip, deflate, br")).toBe("br");
    expect(negotiateEncoding("gzip;q=0.8, br;q=0.8")).toBe("br");
  });

  it("respects quality weights and selects gzip when gzip has higher q", () => {
    expect(negotiateEncoding("br;q=0.5, gzip;q=0.9")).toBe("gzip");
    expect(negotiateEncoding("gzip")).toBe("gzip");
    expect(negotiateEncoding("x-gzip")).toBe("gzip");
    expect(negotiateEncoding("br; q=0.2, gzip; q=0.7")).toBe("gzip");
  });

  it("respects q=0 exclusions and wildcard fallbacks", () => {
    expect(negotiateEncoding("br;q=0, gzip;q=0")).toBeNull();
    expect(negotiateEncoding("br;q=0, gzip")).toBe("gzip");
    expect(negotiateEncoding("gzip;q=0, br")).toBe("br");
    expect(negotiateEncoding("br;q=0, *")).toBe("gzip");
    expect(negotiateEncoding("br;q=0, gzip;q=0, *")).toBeNull();
    expect(negotiateEncoding("*")).toBe("br");
    expect(negotiateEncoding("*;q=0")).toBeNull();
  });

  it("returns null for missing, empty, unsupported, or malformed headers", () => {
    expect(negotiateEncoding(undefined)).toBeNull();
    expect(negotiateEncoding("")).toBeNull();
    expect(negotiateEncoding("identity")).toBeNull();
    expect(negotiateEncoding("deflate")).toBeNull();
    expect(negotiateEncoding("br;q=invalid, gzip;q=1.5")).toBeNull();
    expect(negotiateEncoding(["gzip;q=0.4", "br;q=0.9"])).toBe("br");
  });
});

describe("StaticAssetCache", () => {
  it("evicts least-recently-used entries when byte cap is exceeded", async () => {
    const cache = new StaticAssetCache(300);
    const bufA = Buffer.from("a".repeat(120));
    const bufB = Buffer.from("b".repeat(120));
    const bufC = Buffer.from("c".repeat(120));

    cache.set("a", bufA, true);
    cache.set("b", bufB, true);
    expect(cache.totalBytes).toBe(240);

    // Touch "a" so "b" becomes least recently used
    expect(cache.get("a")).toBeDefined();

    cache.set("c", bufC, true);
    expect(cache.totalBytes).toBeLessThanOrEqual(300);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBeDefined();
    expect(cache.get("c")).toBeDefined();
  });

  it("accounts for compressed variant bytes within the configured cap", async () => {
    const cache = new StaticAssetCache(2000);
    const raw = Buffer.from("Namesis static payload ".repeat(60));
    const entry = cache.set("/assets/app.js", raw, true);

    const br = await cache.getCompressedVariant("/assets/app.js", entry, "br");
    expect(br).not.toBeNull();
    expect(br!.byteLength).toBeLessThan(raw.byteLength);
    expect(cache.totalBytes).toBe(raw.byteLength + br!.byteLength);
    expect(cache.totalBytes).toBeLessThanOrEqual(2000);
  });

  it("does not cache entries larger than maxBytes", () => {
    const cache = new StaticAssetCache(50);
    const oversized = Buffer.from("x".repeat(100));
    const entry = cache.set("/assets/huge.js", oversized, true);
    expect(entry.raw.byteLength).toBe(100);
    expect(cache.size).toBe(0);
    expect(cache.totalBytes).toBe(0);
  });
});

describe("server/index static caching, compression, and /api/room compression", () => {
  let activeServer: Server | null = null;
  const tempDirs: string[] = [];

  afterEach(async () => {
    await stopTestServer(activeServer);
    activeServer = null;
    resetMemoryStoreForTests();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function createFixtureDist(): string {
    const dir = mkdtempSync(join(tmpdir(), "namesis-server-cache-test-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, "assets"), { recursive: true });

    writeFileSync(
      join(dir, "index.html"),
      `<!DOCTYPE html><html><head><title>Namesis</title></head><body>${"<div>Namesis Home</div>".repeat(40)}</body></html>`,
    );
    writeFileSync(
      join(dir, "assets", "app.js"),
      `export const names = [${Array.from({ length: 120 }, (_, i) => `"Name_${i}"`).join(",")}];\n`,
    );
    writeFileSync(
      join(dir, "assets", "app.css"),
      Array.from({ length: 80 }, (_, i) => `.card-${i} { display: flex; padding: 12px; }`).join(
        "\n",
      ),
    );
    writeFileSync(
      join(dir, "icon-192.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, ...new Array(256).fill(0xab)]),
    );
    writeFileSync(join(dir, "preview.webp"), Buffer.from(`RIFFxxxxWEBP${"0".repeat(256)}`));
    writeFileSync(join(dir, "assets", "font.woff2"), Buffer.from(`wOF2${"1".repeat(256)}`));

    return dir;
  }

  it("serves /, /assets/*.js, and /assets/*.css compressed with br or gzip and uncompressed on identity/q=0", async () => {
    const distDir = createFixtureDist();
    const started = await startTestServer({ distDir });
    activeServer = started.server;

    const expectedHtml = await readFile(join(distDir, "index.html"));
    const expectedJs = await readFile(join(distDir, "assets", "app.js"));
    const expectedCss = await readFile(join(distDir, "assets", "app.css"));

    // Brotli preferred for br, gzip
    for (const [path, expected, expectedCacheControl] of [
      ["/", expectedHtml, "no-cache"],
      ["/assets/app.js", expectedJs, "public, max-age=31536000, immutable"],
      ["/assets/app.css", expectedCss, "public, max-age=31536000, immutable"],
    ] as const) {
      const brRes = await requestRaw(started.port, path, {
        headers: { "Accept-Encoding": "br, gzip" },
      });
      expect(brRes.status).toBe(200);
      expect(brRes.headers["content-encoding"]).toBe("br");
      expect(brRes.headers["vary"]).toBe("Accept-Encoding");
      expect(brRes.headers["content-length"]).toBe(String(brRes.body.byteLength));
      expect(brRes.headers["cache-control"]).toBe(expectedCacheControl);
      expect(brRes.headers["x-content-type-options"]).toBe("nosniff");
      expect(brRes.headers["x-frame-options"]).toBe("DENY");
      expect(brRes.body.byteLength).toBeLessThan(expected.byteLength);
      expect(brotliDecompressSync(brRes.body).equals(expected)).toBe(true);
    }

    // Gzip when only gzip is accepted
    const gzipRes = await requestRaw(started.port, "/assets/app.js", {
      headers: { "Accept-Encoding": "gzip" },
    });
    expect(gzipRes.status).toBe(200);
    expect(gzipRes.headers["content-encoding"]).toBe("gzip");
    expect(gzipRes.headers["vary"]).toBe("Accept-Encoding");
    expect(gzipRes.headers["content-length"]).toBe(String(gzipRes.body.byteLength));
    expect(gzipRes.body.byteLength).toBeLessThan(expectedJs.byteLength);
    expect(gunzipSync(gzipRes.body).equals(expectedJs)).toBe(true);

    // Uncompressed when Accept-Encoding is omitted
    const identityRes = await requestRaw(started.port, "/assets/app.js");
    expect(identityRes.status).toBe(200);
    expect(identityRes.headers["content-encoding"]).toBeUndefined();
    expect(identityRes.headers["vary"]).toBe("Accept-Encoding");
    expect(identityRes.headers["content-length"]).toBe(String(expectedJs.byteLength));
    expect(identityRes.body.equals(expectedJs)).toBe(true);

    // Uncompressed when br;q=0, gzip;q=0
    const excludedRes = await requestRaw(started.port, "/assets/app.css", {
      headers: { "Accept-Encoding": "br;q=0, gzip;q=0" },
    });
    expect(excludedRes.status).toBe(200);
    expect(excludedRes.headers["content-encoding"]).toBeUndefined();
    expect(excludedRes.headers["vary"]).toBe("Accept-Encoding");
    expect(excludedRes.headers["content-length"]).toBe(String(expectedCss.byteLength));
    expect(excludedRes.body.equals(expectedCss)).toBe(true);
  });

  it("serves /assets/*.bin with application/octet-stream, immutable cache headers, Vary: Accept-Encoding, and br/gzip compression", async () => {
    const distDir = createFixtureDist();
    const binPayload = Buffer.from(`NFCB\x01\x00\x00\x00\x00${"0Aaron\n2liyah\n".repeat(120)}`);
    writeFileSync(join(distDir, "assets", "names-db-us-deadbeef.bin"), binPayload);

    const started = await startTestServer({ distDir });
    activeServer = started.server;

    const brRes = await requestRaw(started.port, "/assets/names-db-us-deadbeef.bin", {
      headers: { "Accept-Encoding": "br, gzip" },
    });
    expect(brRes.status).toBe(200);
    expect(brRes.headers["content-type"]).toBe("application/octet-stream");
    expect(brRes.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(brRes.headers["vary"]).toBe("Accept-Encoding");
    expect(brRes.headers["content-encoding"]).toBe("br");
    expect(brRes.body.byteLength).toBeLessThan(binPayload.byteLength);
    expect(brotliDecompressSync(brRes.body).equals(binPayload)).toBe(true);

    const gzipRes = await requestRaw(started.port, "/assets/names-db-us-deadbeef.bin", {
      headers: { "Accept-Encoding": "gzip" },
    });
    expect(gzipRes.status).toBe(200);
    expect(gzipRes.headers["content-type"]).toBe("application/octet-stream");
    expect(gzipRes.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(gzipRes.headers["vary"]).toBe("Accept-Encoding");
    expect(gzipRes.headers["content-encoding"]).toBe("gzip");
    expect(gzipRes.body.byteLength).toBeLessThan(binPayload.byteLength);
    expect(gunzipSync(gzipRes.body).equals(binPayload)).toBe(true);

    const identityRes = await requestRaw(started.port, "/assets/names-db-us-deadbeef.bin");
    expect(identityRes.status).toBe(200);
    expect(identityRes.headers["content-type"]).toBe("application/octet-stream");
    expect(identityRes.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(identityRes.headers["vary"]).toBe("Accept-Encoding");
    expect(identityRes.headers["content-encoding"]).toBeUndefined();
    expect(identityRes.body.equals(binPayload)).toBe(true);
  });

  it("skips compression for binary assets (.png, .webp, .woff2)", async () => {
    const distDir = createFixtureDist();
    const started = await startTestServer({ distDir });
    activeServer = started.server;

    for (const [path, fileRel] of [
      ["/icon-192.png", "icon-192.png"],
      ["/preview.webp", "preview.webp"],
      ["/assets/font.woff2", join("assets", "font.woff2")],
    ] as const) {
      const expected = await readFile(join(distDir, fileRel));
      const res = await requestRaw(started.port, path, {
        headers: { "Accept-Encoding": "br, gzip" },
      });
      expect(res.status).toBe(200);
      expect(res.headers["content-encoding"]).toBeUndefined();
      expect(res.headers["vary"]).toBeUndefined();
      expect(res.headers["content-length"]).toBe(String(expected.byteLength));
      expect(res.body.equals(expected)).toBe(true);
    }
  });

  it("reuses cached static assets from memory without repeated disk stat or readFile calls", async () => {
    const distDir = createFixtureDist();
    const statSpy = vi.fn((filePath: string) => stat(filePath));
    const readFileSpy = vi.fn((filePath: string) => readFile(filePath));

    const started = await startTestServer({
      distDir,
      fsOps: { stat: statSpy, readFile: readFileSpy },
    });
    activeServer = started.server;

    // First request to /assets/app.js triggers 1 stat + 1 readFile
    await requestRaw(started.port, "/assets/app.js", {
      headers: { "Accept-Encoding": "br, gzip" },
    });
    expect(statSpy).toHaveBeenCalledTimes(1);
    expect(readFileSpy).toHaveBeenCalledTimes(1);

    // Subsequent requests across br, gzip, and identity hit memory only
    await requestRaw(started.port, "/assets/app.js", {
      headers: { "Accept-Encoding": "br, gzip" },
    });
    await requestRaw(started.port, "/assets/app.js", {
      headers: { "Accept-Encoding": "gzip" },
    });
    await requestRaw(started.port, "/assets/app.js");
    expect(statSpy).toHaveBeenCalledTimes(1);
    expect(readFileSpy).toHaveBeenCalledTimes(1);

    // Root index.html also caches after first request with zero repeated disk reads
    await requestRaw(started.port, "/", { headers: { "Accept-Encoding": "br, gzip" } });
    const readsAfterIndex = readFileSpy.mock.calls.length;
    const statsAfterIndex = statSpy.mock.calls.length;
    await requestRaw(started.port, "/", { headers: { "Accept-Encoding": "br, gzip" } });
    await requestRaw(started.port, "/", { headers: { "Accept-Encoding": "gzip" } });
    expect(readFileSpy).toHaveBeenCalledTimes(readsAfterIndex);
    expect(statSpy).toHaveBeenCalledTimes(statsAfterIndex);
  });

  it("evicts least-recently-used static assets under the configured byte cap", async () => {
    const distDir = mkdtempSync(join(tmpdir(), "namesis-server-lru-test-"));
    tempDirs.push(distDir);
    mkdirSync(join(distDir, "assets"), { recursive: true });

    // Create three 1 KB assets; set cache cap to 2,200 bytes so at most 2 raw assets fit
    writeFileSync(join(distDir, "assets", "a.js"), `const a = "${"A".repeat(1000)}";`);
    writeFileSync(join(distDir, "assets", "b.js"), `const b = "${"B".repeat(1000)}";`);
    writeFileSync(join(distDir, "assets", "c.js"), `const c = "${"C".repeat(1000)}";`);

    const readCounts = new Map<string, number>();
    const trackedReadFile = (async (...args: Parameters<typeof readFile>) => {
      const key = String(args[0]);
      readCounts.set(key, (readCounts.get(key) ?? 0) + 1);
      return readFile(...args);
    }) as typeof readFile;

    const started = await startTestServer({
      distDir,
      staticCacheMaxBytes: 2200,
      fsOps: { stat, readFile: trackedReadFile },
    });
    activeServer = started.server;

    const pathA = join(distDir, "assets", "a.js");
    const pathB = join(distDir, "assets", "b.js");
    const pathC = join(distDir, "assets", "c.js");

    // Load A then B (both fit in 2,200 B)
    await requestRaw(started.port, "/assets/a.js");
    await requestRaw(started.port, "/assets/b.js");
    expect(readCounts.get(pathA)).toBe(1);
    expect(readCounts.get(pathB)).toBe(1);

    // Touch A so B is least-recently-used
    await requestRaw(started.port, "/assets/a.js");
    expect(readCounts.get(pathA)).toBe(1);

    // Load C -> must evict B while keeping A
    await requestRaw(started.port, "/assets/c.js");
    expect(readCounts.get(pathC)).toBe(1);

    // A is still cached (no new read)
    await requestRaw(started.port, "/assets/a.js");
    expect(readCounts.get(pathA)).toBe(1);

    // B was evicted (requires a fresh disk read)
    await requestRaw(started.port, "/assets/b.js");
    expect(readCounts.get(pathB)).toBe(2);
  });

  it("compresses large /api/room JSON responses and skips small responses below threshold", async () => {
    const distDir = createFixtureDist();
    const started = await startTestServer({ distDir });
    activeServer = started.server;

    // Small /api/room response (host_open) -> below 1,024 B threshold, uncompressed
    const openRes = await requestRaw(started.port, "/api/room", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept-Encoding": "br, gzip",
      },
      body: JSON.stringify({
        action: "host_open",
        code: "CMP01",
        hostToken: "host-token-compress",
      }),
    });
    expect(openRes.status).toBe(200);
    expect(openRes.headers["content-encoding"]).toBeUndefined();
    expect(openRes.headers["vary"]).toBe("Accept-Encoding");
    expect(openRes.headers["cache-control"]).toBe("no-store");
    expect(openRes.headers["content-length"]).toBe(String(openRes.body.byteLength));
    expect(JSON.parse(openRes.body.toString("utf8"))).toMatchObject({ ok: true });

    // Register a client and broadcast a 12-player snapshot (> 1,024 B)
    const joinRes = await requestRaw(started.port, "/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "client_send",
        code: "CMP01",
        senderId: "sender-1",
        payload: { type: "JOIN", playerId: "player-1", nickname: "Player 1" },
      }),
    });
    expect(joinRes.status).toBe(200);
    const { clientToken } = JSON.parse(joinRes.body.toString("utf8")) as {
      clientToken: string;
    };

    const players = Array.from({ length: 12 }, (_, idx) => ({
      id: `player-${idx + 1}`,
      nickname: `Player ${idx + 1}`,
      score: idx * 100,
      connected: true,
      history: Array.from({ length: 6 }, (_, r) => ({
        round: r + 1,
        name: `RareName_${idx}_${r}`,
        points: 120 + r,
      })),
    }));

    const bcRes = await requestRaw(started.port, "/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "host_broadcast",
        code: "CMP01",
        hostToken: "host-token-compress",
        serverNow: 2000,
        perSenderRooms: {
          "sender-1": {
            code: "CMP01",
            phase: "results",
            round: 6,
            players,
          },
        },
        anonymousRoom: { code: "CMP01", phase: "results", round: 6, players },
      }),
    });
    expect(bcRes.status).toBe(200);

    const pollPayload = JSON.stringify({
      action: "client_poll",
      code: "CMP01",
      senderId: "sender-1",
      clientToken,
    });

    // Identity baseline
    const rawPoll = await requestRaw(started.port, "/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: pollPayload,
    });
    expect(rawPoll.status).toBe(200);
    expect(rawPoll.headers["content-encoding"]).toBeUndefined();
    expect(rawPoll.headers["vary"]).toBe("Accept-Encoding");
    expect(rawPoll.body.byteLength).toBeGreaterThan(1024);

    // Brotli compressed
    const brPoll = await requestRaw(started.port, "/api/room", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept-Encoding": "br, gzip",
      },
      body: pollPayload,
    });
    expect(brPoll.status).toBe(200);
    expect(brPoll.headers["content-encoding"]).toBe("br");
    expect(brPoll.headers["vary"]).toBe("Accept-Encoding");
    expect(brPoll.headers["content-length"]).toBe(String(brPoll.body.byteLength));
    expect(brPoll.body.byteLength).toBeLessThan(rawPoll.body.byteLength / 4);
    expect(JSON.parse(brotliDecompressSync(brPoll.body).toString("utf8"))).toEqual(
      JSON.parse(rawPoll.body.toString("utf8")),
    );

    // Gzip compressed
    const gzPoll = await requestRaw(started.port, "/api/room", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept-Encoding": "gzip",
      },
      body: pollPayload,
    });
    expect(gzPoll.status).toBe(200);
    expect(gzPoll.headers["content-encoding"]).toBe("gzip");
    expect(gzPoll.headers["vary"]).toBe("Accept-Encoding");
    expect(gzPoll.headers["content-length"]).toBe(String(gzPoll.body.byteLength));
    expect(gzPoll.body.byteLength).toBeLessThan(rawPoll.body.byteLength / 4);
    expect(JSON.parse(gunzipSync(gzPoll.body).toString("utf8"))).toEqual(
      JSON.parse(rawPoll.body.toString("utf8")),
    );

    // q=0 exclusion returns uncompressed JSON
    const excludedPoll = await requestRaw(started.port, "/api/room", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept-Encoding": "br;q=0, gzip;q=0",
      },
      body: pollPayload,
    });
    expect(excludedPoll.status).toBe(200);
    expect(excludedPoll.headers["content-encoding"]).toBeUndefined();
    expect(excludedPoll.headers["vary"]).toBe("Accept-Encoding");
    expect(excludedPoll.body.byteLength).toBe(rawPoll.body.byteLength);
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
    copyFileSync(
      join(publicDir, "manifest.webmanifest"),
      join(tempDistDir, "manifest.webmanifest"),
    );
    copyFileSync(
      join(publicDir, "manifest.en.webmanifest"),
      join(tempDistDir, "manifest.en.webmanifest"),
    );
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

    const headRes = await fetch(`${baseUrl}/`, {
      method: "HEAD",
      headers: { "Accept-Encoding": "identity" },
    });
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
    expect(html).toContain('<link rel="manifest" href="/manifest.en.webmanifest" />');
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

  it("rewrites ?lang=en, ?country=US, and ?country=US&lang=he with consolidated canonicals, synced html lang/dir, /og-image-en.jpg, and HEAD support", async () => {
    const langRes = await fetch(`${baseUrl}/?lang=en`);
    expect(langRes.status).toBe(200);
    const langHtml = await langRes.text();
    expect(langHtml).toContain('<html lang="en" dir="ltr">');
    expect(langHtml).toContain('<link rel="manifest" href="/manifest.en.webmanifest" />');
    expect(extractMetaContent(langHtml, "property", "og:locale")).toBe("en_US");
    expect(extractMetaContent(langHtml, "property", "og:image")).toMatch(/\/og-image-en\.jpg$/);
    expect(extractCanonicalHref(langHtml)).toBe("https://namesis.netlify.app/?lang=en");

    const langHeadIdentity = await fetch(`${baseUrl}/?lang=en`, {
      method: "HEAD",
      headers: { "Accept-Encoding": "identity" },
    });
    expect(langHeadIdentity.status).toBe(200);
    expect(langHeadIdentity.headers.get("content-encoding")).toBeNull();
    expect(langHeadIdentity.headers.get("vary")).toBe("Accept-Encoding");
    expect(langHeadIdentity.headers.get("etag")).toMatch(/^W\/"[0-9a-f]+-[A-Za-z0-9_-]+"$/);
    expect(Number(langHeadIdentity.headers.get("content-length"))).toBe(
      Buffer.byteLength(langHtml, "utf8"),
    );
    expect(await langHeadIdentity.text()).toBe("");

    const langPort = (server!.address() as AddressInfo).port;
    const langGetBr = await requestRaw(langPort, "/?lang=en", {
      headers: { "Accept-Encoding": "br, gzip" },
    });
    expect(langGetBr.status).toBe(200);
    expect(langGetBr.headers["content-encoding"]).toBe("br");
    const langHeadBr = await requestRaw(langPort, "/?lang=en", {
      method: "HEAD",
      headers: { "Accept-Encoding": "br, gzip" },
    });
    expect(langHeadBr.status).toBe(200);
    expect(langHeadBr.headers["content-encoding"]).toBe("br");
    expect(langHeadBr.headers["vary"]).toBe("Accept-Encoding");
    expect(langHeadBr.headers["content-length"]).toBe(String(langGetBr.body.byteLength));
    expect(langHeadBr.body.byteLength).toBe(0);

    const countryRes = await fetch(`${baseUrl}/?country=US`);
    expect(countryRes.status).toBe(200);
    const countryHtml = await countryRes.text();
    expect(countryHtml).toContain('<html lang="en" dir="ltr">');
    expect(countryHtml).toContain('<link rel="manifest" href="/manifest.en.webmanifest" />');
    expect(extractMetaContent(countryHtml, "property", "og:locale")).toBe("en_US");
    expect(extractMetaContent(countryHtml, "property", "og:image")).toMatch(/\/og-image-en\.jpg$/);
    expect(extractMetaContent(countryHtml, "property", "og:url")).toBe(
      "https://namesis.netlify.app/?country=US",
    );
    expect(extractCanonicalHref(countryHtml)).toBe("https://namesis.netlify.app/?lang=en");

    const countryHeRes = await fetch(`${baseUrl}/?country=US&lang=he`);
    expect(countryHeRes.status).toBe(200);
    const countryHeHtml = await countryHeRes.text();
    expect(countryHeHtml).toContain('<html lang="he" dir="rtl">');
    expect(countryHeHtml).toContain('<link rel="manifest" href="/manifest.webmanifest" />');
    expect(extractMetaContent(countryHeHtml, "property", "og:locale")).toBe("he_IL");
    expect(extractMetaContent(countryHeHtml, "property", "og:url")).toBe(
      "https://namesis.netlify.app/?country=US&amp;lang=he",
    );
    expect(extractCanonicalHref(countryHeHtml)).toBe("https://namesis.netlify.app/");
  });

  it("rewrites ?preset= links with localized metadata while falling back to static HTML for invalid presets", async () => {
    const usRes = await fetch(`${baseUrl}/?preset=1f&c=US&n=Classic+Mix`);
    expect(usRes.status).toBe(200);
    const usHtml = await usRes.text();
    expect(usHtml).toContain('<html lang="en" dir="ltr">');
    expect(extractTitle(usHtml)).toContain("Classic Mix");
    expect(extractTitle(usHtml)).toContain("5 rules");
    expect(extractMetaContent(usHtml, "property", "og:locale")).toBe("en_US");
    expect(extractMetaContent(usHtml, "property", "og:image")).toMatch(/\/og-image-en\.jpg$/);
    expect(extractMetaContent(usHtml, "property", "og:url")).toBe(
      "https://namesis.netlify.app/?preset=1f&amp;c=US&amp;n=Classic+Mix",
    );
    expect(extractCanonicalHref(usHtml)).toBe("https://namesis.netlify.app/");

    const ilRes = await fetch(`${baseUrl}/?preset=7&c=IL`);
    expect(ilRes.status).toBe(200);
    const ilHtml = await ilRes.text();
    expect(ilHtml).toContain('<html lang="he" dir="rtl">');
    expect(extractTitle(ilHtml)).toContain("3 חוקים");
    expect(extractMetaContent(ilHtml, "property", "og:locale")).toBe("he_IL");
    expect(extractMetaContent(ilHtml, "property", "og:image")).toMatch(/\/og-image\.jpg$/);
    expect(extractCanonicalHref(ilHtml)).toBe("https://namesis.netlify.app/");

    for (const invalidPath of [
      "/?preset=0&c=US",
      "/?preset=20000&c=US",
      "/?preset=1f",
      "/?preset=1f&c=US&n=%3Cscript%3E",
    ]) {
      const invalidRes = await fetch(`${baseUrl}${invalidPath}`);
      expect(invalidRes.status).toBe(200);
      expect(await invalidRes.text()).toBe(indexHtmlSource);
    }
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

  it("serves /manifest.en.webmanifest with manifest MIME type, 1h cache-control, and English PWA metadata", async () => {
    const res = await fetch(`${baseUrl}/manifest.en.webmanifest`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/manifest+json; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");

    const manifest = (await res.json()) as Record<string, unknown>;
    expect(manifest["id"]).toBe("/");
    expect(manifest["lang"]).toBe("en");
    expect(manifest["dir"]).toBe("ltr");
    expect(manifest["start_url"]).toBe("/?lang=en");
  });

  it("compresses dynamic social preview HTML with br, gzip, and identity and emits Vary, weak ETag, no-cache, and security headers", async () => {
    const port = (server!.address() as AddressInfo).port;
    const dynamicPaths = [
      "/?room=ABCD&lang=en",
      "/?lang=en",
      "/?country=US",
      "/?daily=2026-12-30&c=US&target=420&by=Alex",
      "/?preset=1f&c=US&n=Classic+Mix",
    ];

    for (const path of dynamicPaths) {
      const identityRes = await requestRaw(port, path, {
        headers: { "Accept-Encoding": "identity" },
      });
      expect(identityRes.status).toBe(200);
      expect(identityRes.headers["content-encoding"]).toBeUndefined();
      expect(identityRes.headers["vary"]).toBe("Accept-Encoding");
      expect(identityRes.headers["cache-control"]).toBe("no-cache");
      expect(identityRes.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(identityRes.headers["x-content-type-options"]).toBe("nosniff");
      expect(identityRes.headers["x-frame-options"]).toBe("DENY");
      expect(identityRes.headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
      expect(identityRes.headers["permissions-policy"]).toBe(EXPECTED_PERMISSIONS_POLICY);
      expect(identityRes.headers["etag"]).toMatch(/^W\/"[0-9a-f]+-[A-Za-z0-9_-]+"$/);
      expect(identityRes.headers["content-length"]).toBe(String(identityRes.body.byteLength));

      const brRes = await requestRaw(port, path, {
        headers: { "Accept-Encoding": "br, gzip" },
      });
      expect(brRes.status).toBe(200);
      expect(brRes.headers["content-encoding"]).toBe("br");
      expect(brRes.headers["vary"]).toBe("Accept-Encoding");
      expect(brRes.headers["cache-control"]).toBe("no-cache");
      expect(brRes.headers["etag"]).toBe(identityRes.headers["etag"]);
      expect(brRes.headers["content-length"]).toBe(String(brRes.body.byteLength));
      expect(brRes.body.byteLength).toBeLessThan(identityRes.body.byteLength);
      expect(brotliDecompressSync(brRes.body).equals(identityRes.body)).toBe(true);

      const gzipRes = await requestRaw(port, path, {
        headers: { "Accept-Encoding": "gzip" },
      });
      expect(gzipRes.status).toBe(200);
      expect(gzipRes.headers["content-encoding"]).toBe("gzip");
      expect(gzipRes.headers["vary"]).toBe("Accept-Encoding");
      expect(gzipRes.headers["etag"]).toBe(identityRes.headers["etag"]);
      expect(gzipRes.headers["content-length"]).toBe(String(gzipRes.body.byteLength));
      expect(gzipRes.body.byteLength).toBeLessThan(identityRes.body.byteLength);
      expect(gunzipSync(gzipRes.body).equals(identityRes.body)).toBe(true);
    }
  });

  it("supports HTTP 304 If-None-Match revalidation for GET and HEAD dynamic previews without compressing and ignores If-Modified-Since", async () => {
    const previewCache = new StaticAssetCache(2 * 1024 * 1024);
    const isolated = await startTestServer({
      distDir: tempDistDir,
      socialPreviewCache: previewCache,
    });
    try {
      // Seed cache with identity only so no compressed variants exist yet
      const initial = await requestRaw(isolated.port, "/?room=ABCD&lang=en", {
        headers: { "Accept-Encoding": "identity" },
      });
      expect(initial.status).toBe(200);
      const etag = initial.headers["etag"];
      expect(etag).toMatch(/^W\/"[0-9a-f]+-[A-Za-z0-9_-]+"$/);
      const bytesAfterIdentity = previewCache.totalBytes;

      // Conditional GET with matching ETag returns 304 with zero body bytes and does NOT trigger br compression
      const get304 = await requestRaw(isolated.port, "/?room=ABCD&lang=en", {
        headers: {
          "Accept-Encoding": "br, gzip",
          "If-None-Match": String(etag),
        },
      });
      expect(get304.status).toBe(304);
      expect(get304.body.byteLength).toBe(0);
      expect(get304.headers["etag"]).toBe(etag);
      expect(get304.headers["cache-control"]).toBe("no-cache");
      expect(get304.headers["vary"]).toBe("Accept-Encoding");
      expect(get304.headers["x-content-type-options"]).toBe("nosniff");
      expect(get304.headers["x-frame-options"]).toBe("DENY");
      expect(get304.headers["permissions-policy"]).toBe(EXPECTED_PERMISSIONS_POLICY);
      expect(previewCache.totalBytes).toBe(bytesAfterIdentity);

      // Conditional HEAD with matching ETag also returns 304 with zero body bytes
      const head304 = await requestRaw(isolated.port, "/?room=ABCD&lang=en", {
        method: "HEAD",
        headers: {
          "Accept-Encoding": "br, gzip",
          "If-None-Match": String(etag),
        },
      });
      expect(head304.status).toBe(304);
      expect(head304.body.byteLength).toBe(0);
      expect(head304.headers["etag"]).toBe(etag);
      expect(head304.headers["cache-control"]).toBe("no-cache");

      // If-Modified-Since alone must NOT return 304 for dynamic HTML
      const imsRes = await requestRaw(isolated.port, "/?room=ABCD&lang=en", {
        headers: {
          "Accept-Encoding": "identity",
          "If-Modified-Since": new Date(Date.now() + 86_400_000).toUTCString(),
        },
      });
      expect(imsRes.status).toBe(200);
      expect(imsRes.body.byteLength).toBe(initial.body.byteLength);
    } finally {
      await stopTestServer(isolated.server);
    }
  });

  it("shares one cache entry and ETag across noise params and parameter reordering", async () => {
    const previewCache = new StaticAssetCache(2 * 1024 * 1024);
    const isolated = await startTestServer({
      distDir: tempDistDir,
      socialPreviewCache: previewCache,
    });
    try {
      const resA = await requestRaw(isolated.port, "/?lang=en&utm_source=a", {
        headers: { "Accept-Encoding": "br, gzip" },
      });
      const resB = await requestRaw(isolated.port, "/?utm_source=b&lang=EN&fbclid=xyz", {
        headers: { "Accept-Encoding": "br, gzip" },
      });
      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);
      expect(resA.headers["etag"]).toBe(resB.headers["etag"]);
      expect(resA.body.equals(resB.body)).toBe(true);
      expect(previewCache.size).toBe(1);
    } finally {
      await stopTestServer(isolated.server);
    }
  });

  it("evicts least-recently-used dynamic previews within byte cap without evicting StaticAssetCache entries", async () => {
    mkdirSync(join(tempDistDir, "assets"), { recursive: true });
    writeFileSync(
      join(tempDistDir, "assets", "app.js"),
      `export const x = "${"Z".repeat(2048)}";\n`,
    );

    const readCounts = new Map<string, number>();
    const trackedReadFile = (async (filePath: string) => {
      readCounts.set(filePath, (readCounts.get(filePath) ?? 0) + 1);
      return readFile(filePath);
    }) as typeof readFile;

    // Fit at most ~2 raw+br preview entries (~41 KiB raw + ~9.5 KiB br ~= 51 KiB each -> cap at 115 KiB)
    const previewCapBytes = 115 * 1024;
    const previewCache = new StaticAssetCache(previewCapBytes);
    const isolated = await startTestServer({
      distDir: tempDistDir,
      staticCacheMaxBytes: 512 * 1024,
      socialPreviewCache: previewCache,
      fsOps: { stat, readFile: trackedReadFile },
    });

    try {
      const assetPath = join(tempDistDir, "assets", "app.js");
      const indexPath = join(tempDistDir, "index.html");

      // Warm static asset in StaticAssetCache
      const staticRes1 = await requestRaw(isolated.port, "/assets/app.js", {
        headers: { "Accept-Encoding": "br, gzip" },
      });
      expect(staticRes1.status).toBe(200);
      expect(readCounts.get(assetPath)).toBe(1);

      // Load 2 previews (R001, R002) then touch R001 so R002 becomes LRU
      await requestRaw(isolated.port, "/?room=R001&lang=en", {
        headers: { "Accept-Encoding": "br, gzip" },
      });
      await requestRaw(isolated.port, "/?room=R002&lang=en", {
        headers: { "Accept-Encoding": "br, gzip" },
      });
      expect(previewCache.size).toBe(2);
      expect(previewCache.totalBytes).toBeLessThanOrEqual(previewCapBytes);

      // Touch R001 -> R002 is now LRU
      await requestRaw(isolated.port, "/?room=R001&lang=en", {
        headers: { "Accept-Encoding": "br, gzip" },
      });

      // Load R003..R005 -> must evict oldest entries while staying strictly within previewCapBytes
      for (const code of ["R003", "R004", "R005"]) {
        const res = await requestRaw(isolated.port, `/?room=${code}&lang=en`, {
          headers: { "Accept-Encoding": "br, gzip" },
        });
        expect(res.status).toBe(200);
        expect(res.headers["content-encoding"]).toBe("br");
        expect(previewCache.totalBytes).toBeLessThanOrEqual(previewCapBytes);
      }
      expect(previewCache.size).toBeLessThanOrEqual(2);

      // index.html was read from disk only once and /assets/app.js was never evicted from staticCache
      expect(readCounts.get(indexPath)).toBe(1);
      const staticRes2 = await requestRaw(isolated.port, "/assets/app.js", {
        headers: { "Accept-Encoding": "br, gzip" },
      });
      expect(staticRes2.status).toBe(200);
      expect(readCounts.get(assetPath)).toBe(1);
    } finally {
      await stopTestServer(isolated.server);
    }
  });
});

describe("Cloud Trace correlation, graceful shutdown, readiness, and static error logging", () => {
  const savedProject = process.env["GOOGLE_CLOUD_PROJECT"];
  let activeServer: Server | null = null;
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    if (savedProject === undefined) {
      delete process.env["GOOGLE_CLOUD_PROJECT"];
    } else {
      process.env["GOOGLE_CLOUD_PROJECT"] = savedProject;
    }
    setServerLogSinkForTests(null);
    setServerLogLevelForTests(null);
    setHealthLogSinkForTests(null);
    setHealthLogLevelForTests(null);
    setRelayLogSinkForTests(null);
    setRelayLogLevelForTests(null);
    resetMemoryStoreForTests();
    if (activeServer?.listening) {
      await stopTestServer(activeServer);
    }
    activeServer = null;
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("propagates X-Cloud-Trace-Context from HTTP request entry into downstream structured logs", async () => {
    process.env["GOOGLE_CLOUD_PROJECT"] = "famous-continuum-5c43l";
    const distDir = createFixtureDist();
    tempDirs.push(distDir);

    const healthRecords: HealthLogRecord[] = [];
    const serverRecords: ServerLogRecord[] = [];
    const relayRecords: RelayLogRecord[] = [];
    setHealthLogSinkForTests((_line, rec) => healthRecords.push(rec));
    setServerLogSinkForTests((_line, rec) => serverRecords.push(rec));
    setRelayLogSinkForTests((_line, rec) => relayRecords.push(rec));

    const started = await startTestServer({ distDir });
    activeServer = started.server;

    const traceHeader = "105445aa7843bc8bf206b12000100000/123456789;o=1";
    const expectedTraceFields = {
      "logging.googleapis.com/trace":
        "projects/famous-continuum-5c43l/traces/105445aa7843bc8bf206b12000100000",
      "logging.googleapis.com/spanId": "123456789",
      "logging.googleapis.com/trace_sampled": true,
    };

    const healthRes = await fetch(`${started.baseUrl}/api/health`, {
      headers: { "X-Cloud-Trace-Context": traceHeader },
    });
    expect(healthRes.status).toBe(200);
    expect(healthRecords[0]).toMatchObject({
      event: "health.check",
      ...expectedTraceFields,
    });

    const notFoundRes = await fetch(`${started.baseUrl}/api/does-not-exist`, {
      headers: { "X-Cloud-Trace-Context": traceHeader },
    });
    expect(notFoundRes.status).toBe(404);
    expect(serverRecords[0]).toMatchObject({
      event: "server.request",
      ...expectedTraceFields,
    });

    const roomRes = await fetch(`${started.baseUrl}/api/room`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Cloud-Trace-Context": traceHeader,
      },
      body: JSON.stringify({ action: "host_open", code: "TRAC1", hostToken: "tok-trace-1" }),
    });
    expect(roomRes.status).toBe(200);
    expect(relayRecords[0]).toMatchObject({
      event: "relay.request",
      ...expectedTraceFields,
    });

    // Malformed header does not emit trace fields and never fails the request
    const malformedRes = await fetch(`${started.baseUrl}/api/health`, {
      headers: { "X-Cloud-Trace-Context": "bad-trace/invalid;o=9" },
    });
    expect(malformedRes.status).toBe(200);
    expect(
      (healthRecords[1] as unknown as Record<string, unknown>)["logging.googleapis.com/trace"],
    ).toBeUndefined();
  });

  it("emits a structured startup log record via serverLogger", () => {
    const serverRecords: ServerLogRecord[] = [];
    setServerLogSinkForTests((_line, rec) => serverRecords.push(rec));

    logServerStartup(8080, "0.0.0.0");

    expect(serverRecords).toHaveLength(1);
    expect(serverRecords[0]).toMatchObject({
      event: "server.startup",
      level: "info",
      severity: "INFO",
      ok: true,
      host: "0.0.0.0",
      port: 8080,
      message: "server.startup listening on http://0.0.0.0:8080",
    });
  });

  it("handles SIGTERM and SIGINT by flipping draining state, returning 503 on /api/ready, emitting structured shutdown logs, and closing cleanly", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);

    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      const serverRecords: ServerLogRecord[] = [];
      setServerLogSinkForTests((_line, rec) => serverRecords.push(rec));

      let draining = false;
      const started = await startTestServer({
        distDir,
        isDraining: () => draining,
      });
      activeServer = started.server;

      const fakeProcess = new EventEmitter();
      const exitSpy = vi.fn();
      const lifecycle = registerServerLifecycle(started.server, {
        processTarget: fakeProcess,
        shutdownTimeoutMs: 2000,
        exit: exitSpy,
        onDrainingChange: (next) => {
          draining = next;
        },
      });

      try {
        expect(lifecycle.isDraining()).toBe(false);
        const beforeReady = await fetch(`${started.baseUrl}/api/ready`);
        expect(beforeReady.status).toBe(200);

        // Emit signal -> immediately marks draining and begins clean shutdown
        fakeProcess.emit(signal);
        expect(lifecycle.isDraining()).toBe(true);
        expect(draining).toBe(true);

        await vi.waitFor(() => {
          expect(exitSpy).toHaveBeenCalledWith(0);
        });
        expect(started.server.listening).toBe(false);
        expect(
          serverRecords.some(
            (r) =>
              r.event === "server.shutdown" &&
              r.level === "info" &&
              "signal" in r &&
              r.signal === signal &&
              r.draining === true,
          ),
        ).toBe(true);
      } finally {
        lifecycle.dispose();
        if (started.server.listening) {
          await stopTestServer(started.server);
        }
        activeServer = null;
      }
    }
  });

  it("closes the Redis relay store cleanly during SIGTERM and SIGINT shutdown", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);

    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      const quitSpy = vi.fn(async () => "OK");
      const mockRedisClient: RedisClientLike = {
        status: "ready",
        async hget() {
          return null;
        },
        async hmget(_key, ...fields) {
          return fields.map(() => null);
        },
        async eval() {
          return 1;
        },
        async ping() {
          return "PONG";
        },
        quit: quitSpy,
        disconnect() {},
      };
      const redisStore = createRedisRelayStore("redis://127.0.0.1:6379", {
        client: mockRedisClient,
      });
      setStoreForTests(redisStore);

      const started = await startTestServer({ distDir });
      activeServer = started.server;

      const fakeProcess = new EventEmitter();
      const exitSpy = vi.fn();
      const lifecycle = registerServerLifecycle(started.server, {
        processTarget: fakeProcess,
        shutdownTimeoutMs: 2000,
        exit: exitSpy,
      });

      try {
        fakeProcess.emit(signal);
        await vi.waitFor(() => {
          expect(exitSpy).toHaveBeenCalledWith(0);
        });
        expect(quitSpy).toHaveBeenCalledTimes(1);
      } finally {
        lifecycle.dispose();
        if (started.server.listening) {
          await stopTestServer(started.server);
        }
        activeServer = null;
        resetMemoryStoreForTests();
      }
    }
  });

  it("returns 503 on /api/ready when draining or when dist/index.html is unreadable while keeping /api/health at 200", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);

    let draining = false;
    let indexReadable = true;
    const started = await startTestServer({
      distDir,
      isDraining: () => draining,
      checkIndexHtmlReadable: async () => indexReadable,
    });
    activeServer = started.server;

    expect((await fetch(`${started.baseUrl}/api/ready`)).status).toBe(200);
    expect((await fetch(`${started.baseUrl}/api/health`)).status).toBe(200);

    draining = true;
    expect((await fetch(`${started.baseUrl}/api/ready`)).status).toBe(503);
    expect((await fetch(`${started.baseUrl}/api/health`)).status).toBe(200);

    draining = false;
    indexReadable = false;
    expect((await fetch(`${started.baseUrl}/api/ready`)).status).toBe(503);
    expect((await fetch(`${started.baseUrl}/api/health`)).status).toBe(200);

    indexReadable = true;
    expect((await fetch(`${started.baseUrl}/api/ready`)).status).toBe(200);
  });

  it("emits structured error logs on server.on('error'), uncaughtException, and unhandledRejection", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);

    const cases = [
      {
        trigger: (srv: Server, _proc: EventEmitter) =>
          srv.emit("error", new Error("listen EADDRINUSE: address already in use")),
        expectedEvent: "server.error",
      },
      {
        trigger: (_srv: Server, proc: EventEmitter) =>
          proc.emit("uncaughtException", new Error("boom uncaught")),
        expectedEvent: "server.uncaught_exception",
      },
      {
        trigger: (_srv: Server, proc: EventEmitter) =>
          proc.emit("unhandledRejection", new Error("boom rejection")),
        expectedEvent: "server.unhandled_rejection",
      },
    ] as const;

    for (const testCase of cases) {
      const serverRecords: ServerLogRecord[] = [];
      setServerLogSinkForTests((_line, rec) => serverRecords.push(rec));

      const started = await startTestServer({ distDir });
      activeServer = started.server;
      const fakeProcess = new EventEmitter();
      const exitSpy = vi.fn();
      const lifecycle = registerServerLifecycle(started.server, {
        processTarget: fakeProcess,
        shutdownTimeoutMs: 2000,
        exit: exitSpy,
      });

      try {
        testCase.trigger(started.server, fakeProcess);
        expect(lifecycle.isDraining()).toBe(true);
        await vi.waitFor(() => {
          expect(exitSpy).toHaveBeenCalledWith(1);
        });
        expect(
          serverRecords.some(
            (r) =>
              r.event === testCase.expectedEvent && r.level === "error" && r.severity === "ERROR",
          ),
        ).toBe(true);
      } finally {
        lifecycle.dispose();
        if (started.server.listening) {
          await stopTestServer(started.server);
        }
        activeServer = null;
      }
    }
  });

  it("forces exit after bounded shutdown timeout if server.close does not finish in time", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);
    const serverRecords: ServerLogRecord[] = [];
    setServerLogSinkForTests((_line, rec) => serverRecords.push(rec));

    const started = await startTestServer({ distDir });
    activeServer = started.server;
    const realClose = started.server.close.bind(started.server);
    vi.spyOn(started.server, "close").mockImplementation(() => started.server);
    const closeAllSpy = vi.fn();
    started.server.closeAllConnections = closeAllSpy;

    const fakeProcess = new EventEmitter();
    const exitSpy = vi.fn();
    const lifecycle = registerServerLifecycle(started.server, {
      processTarget: fakeProcess,
      shutdownTimeoutMs: 25,
      exit: exitSpy,
    });

    try {
      fakeProcess.emit("SIGTERM");
      await vi.waitFor(() => {
        expect(exitSpy).toHaveBeenCalledWith(1);
      });
      expect(closeAllSpy).toHaveBeenCalledTimes(1);
      expect(
        serverRecords.some(
          (r) =>
            r.event === "server.shutdown" &&
            r.level === "warn" &&
            "timedOut" in r &&
            r.timedOut === true,
        ),
      ).toBe(true);
    } finally {
      lifecycle.dispose();
      await new Promise<void>((resolveClose) => realClose(() => resolveClose()));
      activeServer = null;
    }
  });

  it("falls through on statFn ENOENT to SPA fallback or 404, while readFile and compression failures in serveFile emit server.error and return HTTP 500", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);
    const serverRecords: ServerLogRecord[] = [];
    setServerLogSinkForTests((_line, rec) => serverRecords.push(rec));

    const staticCache = new StaticAssetCache(1024 * 1024);
    const assetPath = join(distDir, "assets", "app-abc123.js");
    let failReadFile = false;

    const started = await startTestServer({
      distDir,
      staticCache,
      fsOps: {
        stat,
        readFile: async (filePath) => {
          if (failReadFile && filePath === assetPath) {
            const err = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
            throw err;
          }
          return readFile(filePath);
        },
      },
    });
    activeServer = started.server;

    // 1. statFn ENOENT on SPA route falls through to index.html without server.error
    const spaRes = await fetch(`${started.baseUrl}/room/PLAY1`);
    expect(spaRes.status).toBe(200);
    expect(await spaRes.text()).toContain("Namesis SPA");

    // 2. statFn ENOENT on non-SPA asset path returns 404 without server.error
    const missingAssetRes = await fetch(`${started.baseUrl}/assets/missing-chunk.js`);
    expect(missingAssetRes.status).toBe(404);
    expect(serverRecords).toHaveLength(0);

    // 3. readFile failure inside serveFile emits server.error and returns HTTP 500
    failReadFile = true;
    const readErrRes = await fetch(`${started.baseUrl}/assets/app-abc123.js`, {
      headers: { "Accept-Encoding": "identity" },
    });
    expect(readErrRes.status).toBe(500);
    expect(readErrRes.headers.get("etag")).toBeNull();
    expect(readErrRes.headers.get("last-modified")).toBeNull();
    expect(await readErrRes.json()).toEqual({ ok: false, error: "INTERNAL_SERVER_ERROR" });
    expect(serverRecords).toHaveLength(1);
    expect(serverRecords[0]).toMatchObject({
      event: "server.error",
      level: "error",
      severity: "ERROR",
      status: 500,
      path: "/assets/app-abc123.js",
      errorCode: "INTERNAL_SERVER_ERROR",
    });

    // 4. Compression failure inside serveFile emits server.error and returns HTTP 500
    failReadFile = false;
    const compressSpy = vi
      .spyOn(staticCache, "getCompressedVariant")
      .mockRejectedValueOnce(new Error("brotli compression fault"));
    const compressErrRes = await fetch(`${started.baseUrl}/assets/app-abc123.js`, {
      headers: { "Accept-Encoding": "br, gzip" },
    });
    expect(compressSpy).toHaveBeenCalledTimes(1);
    expect(compressErrRes.status).toBe(500);
    expect(compressErrRes.headers.get("content-encoding")).toBeNull();
    expect(await compressErrRes.json()).toEqual({ ok: false, error: "INTERNAL_SERVER_ERROR" });
    expect(serverRecords).toHaveLength(2);
    expect(serverRecords[1]).toMatchObject({
      event: "server.error",
      level: "error",
      severity: "ERROR",
      status: 500,
      path: "/assets/app-abc123.js",
      errorMessage: "brotli compression fault",
    });
  });

  it("handles /api/room directly via Buffer without allocating Web Request, Headers, or Response objects", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);
    const started = await startTestServer({ distDir });
    activeServer = started.server;

    const requestCtorSpy = vi.spyOn(globalThis, "Request");
    const headersCtorSpy = vi.spyOn(globalThis, "Headers");
    const responseCtorSpy = vi.spyOn(globalThis, "Response");

    const openRes = await requestRaw(started.port, "/api/room", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Request-Id": "req-direct-1",
      },
      body: JSON.stringify({
        action: "host_open",
        code: "DIR01",
        hostToken: "host-token-direct",
      }),
    });
    expect(openRes.status).toBe(200);
    expect(openRes.headers["x-request-id"]).toBe("req-direct-1");
    expect(openRes.headers["cache-control"]).toBe("no-store");
    expect(openRes.headers["vary"]).toBe("Accept-Encoding");
    expect(openRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(JSON.parse(openRes.body.toString("utf8"))).toEqual({ ok: true });

    const joinRes = await requestRaw(started.port, "/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "client_send",
        code: "DIR01",
        senderId: "sender-direct",
        payload: { type: "JOIN", playerId: "player-direct", nickname: "Direct" },
      }),
    });
    expect(joinRes.status).toBe(200);
    const { clientToken } = JSON.parse(joinRes.body.toString("utf8")) as { clientToken: string };

    const pollRes = await requestRaw(started.port, "/api/room", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept-Encoding": "br, gzip",
      },
      body: JSON.stringify({
        action: "client_poll",
        code: "DIR01",
        senderId: "sender-direct",
        clientToken,
      }),
    });
    expect(pollRes.status).toBe(200);
    expect(JSON.parse(pollRes.body.toString("utf8"))).toMatchObject({ ok: true });

    expect(requestCtorSpy).not.toHaveBeenCalled();
    expect(headersCtorSpy).not.toHaveBeenCalled();
    expect(responseCtorSpy).not.toHaveBeenCalled();
  });

  it("uses fast dynamic compression (br q=2, gzip l=1) for /api/room while keeping static compression (br q=6, gzip l=6) for StaticAssetCache", async () => {
    expect(BROTLI_QUALITY).toBe(6);
    expect(GZIP_LEVEL).toBe(6);
    expect(DYNAMIC_BROTLI_QUALITY).toBe(2);
    expect(DYNAMIC_GZIP_LEVEL).toBe(1);

    const samplePayload = Buffer.from(
      JSON.stringify({
        ok: true,
        players: Array.from({ length: 16 }, (_, i) => ({
          id: `player-${i}`,
          nickname: `Player_${i}`,
          score: i * 100,
          history: Array.from({ length: 6 }, (__, r) => ({
            round: r + 1,
            name: `Name_${i}_${r}`,
            points: 100 + r,
          })),
        })),
      }),
      "utf8",
    );

    const expectedStaticBr = brotliCompressSync(samplePayload, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: samplePayload.byteLength,
      },
    });
    const expectedDynamicBr = brotliCompressSync(samplePayload, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: DYNAMIC_BROTLI_QUALITY,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: samplePayload.byteLength,
      },
    });
    const expectedStaticGzip = gzipSync(samplePayload, { level: GZIP_LEVEL });
    const expectedDynamicGzip = gzipSync(samplePayload, { level: DYNAMIC_GZIP_LEVEL });

    expect((await compressBuffer(samplePayload, "br", "static")).equals(expectedStaticBr)).toBe(
      true,
    );
    expect((await compressBuffer(samplePayload, "br", "dynamic")).equals(expectedDynamicBr)).toBe(
      true,
    );
    expect((await compressBuffer(samplePayload, "gzip", "static")).equals(expectedStaticGzip)).toBe(
      true,
    );
    expect(
      (await compressBuffer(samplePayload, "gzip", "dynamic")).equals(expectedDynamicGzip),
    ).toBe(true);

    // Verify StaticAssetCache uses static quality (q=6 / l=6)
    const cache = new StaticAssetCache(1024 * 1024);
    const entry = cache.set("/static/test.json", samplePayload, true);
    const cachedBr = await cache.getCompressedVariant("/static/test.json", entry, "br");
    const cachedGzip = await cache.getCompressedVariant("/static/test.json", entry, "gzip");
    expect(cachedBr?.equals(expectedStaticBr)).toBe(true);
    expect(cachedGzip?.equals(expectedStaticGzip)).toBe(true);

    // Verify /api/room HTTP responses use dynamic quality (q=2 / l=1)
    const distDir = createFixtureDist();
    tempDirs.push(distDir);
    const started = await startTestServer({ distDir });
    activeServer = started.server;

    await requestRaw(started.port, "/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "host_open", code: "DYN01", hostToken: "host-dyn" }),
    });
    const joinRes = await requestRaw(started.port, "/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "client_send",
        code: "DYN01",
        senderId: "sender-dyn",
        payload: { type: "JOIN", playerId: "player-dyn", nickname: "Dyn" },
      }),
    });
    const { clientToken } = JSON.parse(joinRes.body.toString("utf8")) as { clientToken: string };

    const players = Array.from({ length: 12 }, (_, idx) => ({
      id: `player-${idx + 1}`,
      nickname: `Player ${idx + 1}`,
      score: idx * 100,
      history: Array.from({ length: 6 }, (__, r) => ({
        round: r + 1,
        name: `RareName_${idx}_${r}`,
        points: 120 + r,
      })),
    }));
    await requestRaw(started.port, "/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "host_broadcast",
        code: "DYN01",
        hostToken: "host-dyn",
        serverNow: 5000,
        baseRoom: { code: "DYN01", version: 1, phase: "results", round: 6, players },
        playerCurrentSubmissions: {},
        senderToPlayerId: { "sender-dyn": "player-1" },
      }),
    });

    const pollBody = JSON.stringify({
      action: "client_poll",
      code: "DYN01",
      senderId: "sender-dyn",
      clientToken,
    });

    const rawPoll = await requestRaw(started.port, "/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: pollBody,
    });
    const brPoll = await requestRaw(started.port, "/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept-Encoding": "br" },
      body: pollBody,
    });
    const gzPoll = await requestRaw(started.port, "/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept-Encoding": "gzip" },
      body: pollBody,
    });

    const expectedPollBr = brotliCompressSync(rawPoll.body, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: DYNAMIC_BROTLI_QUALITY,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: rawPoll.body.byteLength,
      },
    });
    const expectedPollGz = gzipSync(rawPoll.body, { level: DYNAMIC_GZIP_LEVEL });

    expect(brPoll.headers["content-encoding"]).toBe("br");
    expect(brPoll.body.equals(expectedPollBr)).toBe(true);
    expect(gzPoll.headers["content-encoding"]).toBe("gzip");
    expect(gzPoll.body.equals(expectedPollGz)).toBe(true);
  });

  it("excludes text/event-stream from isCompressibleContentType while preserving other compressible types", () => {
    expect(isCompressibleContentType("text/event-stream")).toBe(false);
    expect(isCompressibleContentType("text/event-stream; charset=utf-8")).toBe(false);
    expect(isCompressibleContentType("TEXT/EVENT-STREAM; charset=UTF-8")).toBe(false);
    expect(isCompressibleContentType(null)).toBe(false);
    expect(isCompressibleContentType("application/json")).toBe(true);
    expect(isCompressibleContentType("application/json; charset=utf-8")).toBe(true);
    expect(isCompressibleContentType("text/html; charset=utf-8")).toBe(true);
    expect(isCompressibleContentType("text/plain")).toBe(true);
    expect(isCompressibleContentType("image/png")).toBe(false);
  });

  it("streams two sequential SSE writes incrementally before res.end() with no Content-Encoding or Content-Length", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);

    let activeStream: SseStreamContext | null = null;
    let firstChunkSent = false;
    let resolveStreamReady!: () => void;
    const streamReady = new Promise<void>((r) => {
      resolveStreamReady = r;
    });

    const sseHandler: SseRouteHandler = (stream) => {
      activeStream = stream;
      expect(stream.req.socket.timeout).toBe(0);
      stream.sendEvent("room_update", { version: 1, step: "first" }, { id: "1" });
      firstChunkSent = true;
      resolveStreamReady();
    };

    const registry = new SseStreamRegistry({ keepaliveIntervalMs: 0 });
    const started = await startTestServer({
      distDir,
      sseStreamRegistry: registry,
      sseRoutes: {
        "/api/room/events": sseHandler,
      },
    });
    activeServer = started.server;

    await new Promise<void>((resolveTest, rejectTest) => {
      const req = httpRequest(
        {
          hostname: "127.0.0.1",
          port: started.port,
          path: "/api/room/events?code=ABC12&token=secret-token-123",
          method: "GET",
          headers: {
            "Accept-Encoding": "br, gzip",
            "X-Request-Id": "sse-req-1",
          },
        },
        (res) => {
          try {
            expect(res.statusCode).toBe(200);
            expect(res.headers["content-type"]).toBe("text/event-stream");
            expect(res.headers["cache-control"]).toBe("no-cache, no-transform");
            expect(res.headers["connection"]).toBe("keep-alive");
            expect(res.headers["x-accel-buffering"]).toBe("no");
            expect(res.headers["x-request-id"]).toBe("sse-req-1");
            expect(res.headers["x-content-type-options"]).toBe("nosniff");
            expect(res.headers["x-frame-options"]).toBe("DENY");
            expect(res.headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
            expect(res.headers["permissions-policy"]).toBe(EXPECTED_PERMISSIONS_POLICY);
            expect(res.headers["content-encoding"]).toBeUndefined();
            expect(res.headers["content-length"]).toBeUndefined();
          } catch (err) {
            req.destroy();
            rejectTest(err);
            return;
          }

          let received = "";
          let sawFirstBeforeEnd = false;
          let sawSecondBeforeEnd = false;
          let ended = false;

          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            received += chunk;
            if (!sawFirstBeforeEnd && received.includes('"step":"first"')) {
              sawFirstBeforeEnd = true;
              expect(ended).toBe(false);
              expect(firstChunkSent).toBe(true);
              expect(activeStream?.isClosed()).toBe(false);
              expect(registry.activeCount).toBe(1);
              // Write second event while stream is still open (before res.end)
              activeStream?.sendEvent("room_update", { version: 2, step: "second" }, { id: "2" });
            } else if (
              sawFirstBeforeEnd &&
              !sawSecondBeforeEnd &&
              received.includes('"step":"second"')
            ) {
              sawSecondBeforeEnd = true;
              expect(ended).toBe(false);
              activeStream?.close();
            }
          });

          res.on("end", () => {
            ended = true;
            try {
              expect(sawFirstBeforeEnd).toBe(true);
              expect(sawSecondBeforeEnd).toBe(true);
              expect(received).toContain("event: room_update\nid: 1\ndata: ");
              expect(received).toContain("event: room_update\nid: 2\ndata: ");
              resolveTest();
            } catch (err) {
              rejectTest(err);
            }
          });

          res.on("error", rejectTest);
        },
      );

      req.on("error", rejectTest);
      req.end();
    });

    await streamReady;
    await vi.waitFor(() => {
      expect(registry.activeCount).toBe(0);
    });
  });

  it("sends keepalive comments, enforces per-IP and global stream caps, rejects when draining, and scrubs SSE logs", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);
    const serverRecords: ServerLogRecord[] = [];
    setServerLogSinkForTests((_line, rec) => serverRecords.push(rec));

    let draining = false;
    const registry = new SseStreamRegistry({
      maxGlobalStreams: 2,
      maxPerIpStreams: 1,
      keepaliveIntervalMs: 30,
    });

    const started = await startTestServer({
      distDir,
      isDraining: () => draining,
      sseStreamRegistry: registry,
      sseRoutes: {
        "/api/stream": (stream) => {
          stream.sendEvent("connected", { ok: true });
        },
      },
    });
    activeServer = started.server;

    const openSseClient = (
      forwardedFor: string,
      path = "/api/stream?roomCode=SECRET1&hostToken=topsecret",
    ) =>
      new Promise<{
        req: ReturnType<typeof httpRequest>;
        status: number;
        headers: IncomingHttpHeaders;
        chunks: string[];
        waitForChunk: (predicate: (joined: string) => boolean) => Promise<string>;
      }>((resolveClient, rejectClient) => {
        const chunks: string[] = [];
        const waiters: Array<{
          predicate: (joined: string) => boolean;
          resolve: (joined: string) => void;
        }> = [];
        const req = httpRequest(
          {
            hostname: "127.0.0.1",
            port: started.port,
            path,
            method: "GET",
            headers: {
              "X-Forwarded-For": forwardedFor,
            },
          },
          (res) => {
            res.setEncoding("utf8");
            res.on("data", (chunk: string) => {
              chunks.push(chunk);
              const joined = chunks.join("");
              for (let i = waiters.length - 1; i >= 0; i -= 1) {
                const waiter = waiters[i];
                if (waiter?.predicate(joined)) {
                  waiters.splice(i, 1);
                  waiter.resolve(joined);
                }
              }
            });
            resolveClient({
              req,
              status: res.statusCode ?? 0,
              headers: res.headers,
              chunks,
              waitForChunk: (predicate) => {
                const existing = chunks.join("");
                if (predicate(existing)) {
                  return Promise.resolve(existing);
                }
                return new Promise<string>((resolveWait) => {
                  waiters.push({ predicate, resolve: resolveWait });
                });
              },
            });
          },
        );
        req.on("error", (err) => {
          // Ignore expected ECONNRESET after client.req.destroy()
          if (!req.destroyed) {
            rejectClient(err);
          }
        });
        req.end();
      });

    // 1. Non-GET method rejected with 405
    const postReject = await requestRaw(started.port, "/api/stream", { method: "POST" });
    expect(postReject.status).toBe(405);
    expect(postReject.headers["allow"]).toBe("GET");

    // 2. Open first stream from IP A and verify keepalive comment arrives
    const clientA1 = await openSseClient("203.0.113.10");
    expect(clientA1.status).toBe(200);
    const keepalivePayload = await clientA1.waitForChunk((text) =>
      text.includes(": keepalive\n\n"),
    );
    expect(keepalivePayload).toContain(": keepalive\n\n");
    expect(registry.activeCount).toBe(1);
    expect(registry.getIpStreamCount("203.0.113.10")).toBe(1);

    // 3. Second stream from same IP A exceeds per-IP cap (1) -> HTTP 429
    const perIpReject = await requestRaw(started.port, "/api/stream", {
      headers: { "X-Forwarded-For": "203.0.113.10" },
    });
    expect(perIpReject.status).toBe(429);
    expect(perIpReject.headers["retry-after"]).toBe("5");
    expect(JSON.parse(perIpReject.body.toString("utf8"))).toEqual({
      ok: false,
      error: "SSE_TOO_MANY_STREAMS",
    });

    // 4. Open second stream from IP B -> fills global cap (2)
    const clientB1 = await openSseClient("203.0.113.20");
    expect(clientB1.status).toBe(200);
    await clientB1.waitForChunk((text) => text.includes("event: connected"));
    expect(registry.activeCount).toBe(2);

    // 5. Third stream from IP C exceeds global cap (2) -> HTTP 503
    const globalReject = await requestRaw(started.port, "/api/stream", {
      headers: { "X-Forwarded-For": "203.0.113.30" },
    });
    expect(globalReject.status).toBe(503);
    expect(globalReject.headers["retry-after"]).toBe("5");
    expect(JSON.parse(globalReject.body.toString("utf8"))).toEqual({
      ok: false,
      error: "SSE_CAPACITY_EXCEEDED",
    });

    // 6. Disconnect client A1 and verify slot is cleaned up automatically
    clientA1.req.destroy();
    await vi.waitFor(() => {
      expect(registry.activeCount).toBe(1);
      expect(registry.getIpStreamCount("203.0.113.10")).toBe(0);
    });

    // 7. When draining is true, new stream is rejected with HTTP 503
    draining = true;
    const drainingReject = await requestRaw(started.port, "/api/stream", {
      headers: { "X-Forwarded-For": "203.0.113.10" },
    });
    expect(drainingReject.status).toBe(503);
    expect(drainingReject.headers["retry-after"]).toBe("2");
    expect(JSON.parse(drainingReject.body.toString("utf8"))).toEqual({
      ok: false,
      error: "SERVER_DRAINING",
    });

    // Cleanup remaining open stream
    clientB1.req.destroy();
    await vi.waitFor(() => {
      expect(registry.activeCount).toBe(0);
    });

    // 8. Verify structured SSE logs scrubbed query params, room codes, tokens, and raw IPs
    const sseLogs = serverRecords.filter((rec) => rec.event === "server.sse");
    expect(sseLogs.length).toBeGreaterThanOrEqual(2);
    const serializedLogs = JSON.stringify(sseLogs);
    expect(serializedLogs).not.toContain("SECRET1");
    expect(serializedLogs).not.toContain("topsecret");
    expect(serializedLogs).not.toContain("203.0.113.10");
    expect(serializedLogs).not.toContain("203.0.113.20");
    expect(sseLogs.every((rec) => rec.path === "/api/stream")).toBe(true);
  });

  it("broadcasts SSE reconnect event, closes all active streams, and exits with code 0 on SIGTERM before shutdown timeout", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);
    const serverRecords: ServerLogRecord[] = [];
    setServerLogSinkForTests((_line, rec) => serverRecords.push(rec));

    let draining = false;
    const registry = new SseStreamRegistry({
      keepaliveIntervalMs: 60_000,
      reconnectRetryMs: 1_200,
    });

    const started = await startTestServer({
      distDir,
      isDraining: () => draining,
      sseStreamRegistry: registry,
      sseRoutes: {
        "/api/room/stream": (stream) => {
          stream.sendEvent("ready", { status: "open" });
        },
      },
    });
    activeServer = started.server;

    const fakeProcess = new EventEmitter();
    const exitSpy = vi.fn();
    const lifecycle = registerServerLifecycle(started.server, {
      processTarget: fakeProcess,
      shutdownTimeoutMs: 5_000,
      exit: exitSpy,
      onDrainingChange: (next) => {
        draining = next;
      },
    });

    const connectClient = () =>
      new Promise<{
        received: () => string;
        closed: Promise<string>;
      }>((resolveClient, rejectClient) => {
        let buffer = "";
        let resolveClosed!: (all: string) => void;
        const closed = new Promise<string>((r) => {
          resolveClosed = r;
        });

        const req = httpRequest(
          {
            hostname: "127.0.0.1",
            port: started.port,
            path: "/api/room/stream",
            method: "GET",
          },
          (res) => {
            res.setEncoding("utf8");
            res.on("data", (chunk: string) => {
              buffer += chunk;
              if (buffer.includes("event: ready")) {
                resolveClient({
                  received: () => buffer,
                  closed,
                });
              }
            });
            res.on("end", () => {
              resolveClosed(buffer);
            });
          },
        );
        req.on("error", rejectClient);
        req.end();
      });

    try {
      const [client1, client2] = await Promise.all([connectClient(), connectClient()]);
      expect(registry.activeCount).toBe(2);

      const startedAt = Date.now();
      fakeProcess.emit("SIGTERM");

      const [body1, body2] = await Promise.all([client1.closed, client2.closed]);
      await vi.waitFor(() => {
        expect(exitSpy).toHaveBeenCalledWith(0);
      });
      const elapsedMs = Date.now() - startedAt;

      expect(elapsedMs).toBeLessThan(2_000);
      expect(draining).toBe(true);
      expect(lifecycle.isDraining()).toBe(true);
      expect(registry.activeCount).toBe(0);

      for (const body of [body1, body2]) {
        expect(body).toContain("event: reconnect\n");
        expect(body).toContain("retry: 1200\n");
        expect(body).toContain('data: {"reason":"server_shutdown"}\n\n');
      }

      expect(
        serverRecords.some(
          (r) =>
            r.event === "server.shutdown" &&
            "timedOut" in r &&
            r.timedOut === false &&
            r.exitCode === 0 &&
            r.closedStreams === 2,
        ),
      ).toBe(true);

      const shutdownCloseLogs = serverRecords.filter(
        (r) => r.event === "server.sse" && r.action === "shutdown_close",
      );
      expect(shutdownCloseLogs).toHaveLength(2);
      for (const log of shutdownCloseLogs) {
        expect(log.event === "server.sse" ? log.durationMs : undefined).toBeGreaterThanOrEqual(0);
      }
    } finally {
      lifecycle.dispose();
      activeServer = null;
    }
  });

  it("cleans up dead sockets detected during keepalive ticks idempotently with listener teardown, onClose once, metrics, and durationMs", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);
    const serverRecords: ServerLogRecord[] = [];
    setServerLogSinkForTests((_line, rec) => serverRecords.push(rec));

    let activeStream: SseStreamContext | null = null;
    const onCloseSpy = vi.fn();
    let resolveOpened!: () => void;
    const streamOpened = new Promise<void>((r) => {
      resolveOpened = r;
    });

    const registry = new SseStreamRegistry({
      maxGlobalStreams: 10,
      maxPerIpStreams: 4,
      keepaliveIntervalMs: 25,
    });

    const started = await startTestServer({
      distDir,
      sseStreamRegistry: registry,
      sseRoutes: {
        "/api/stream": (stream) => {
          activeStream = stream;
          stream.onClose(onCloseSpy);
          stream.sendEvent("connected", { ok: true });
          resolveOpened();
        },
      },
    });
    activeServer = started.server;

    let clientReq: ReturnType<typeof httpRequest> | null = null;
    try {
      clientReq = await new Promise<ReturnType<typeof httpRequest>>(
        (resolveConnected, rejectConnected) => {
          const req = httpRequest(
            {
              hostname: "127.0.0.1",
              port: started.port,
              path: "/api/stream",
              method: "GET",
              headers: { "X-Forwarded-For": "198.51.100.55" },
            },
            (res) => {
              res.setEncoding("utf8");
              res.once("data", () => {
                resolveConnected(req);
              });
            },
          );
          req.on("error", (err) => {
            if (!req.destroyed) {
              rejectConnected(err);
            }
          });
          req.end();
        },
      );

      await streamOpened;
      expect(activeStream).not.toBeNull();
      const stream = activeStream as unknown as SseStreamContext;
      expect(registry.activeCount).toBe(1);
      expect(stream.res.listenerCount("close")).toBeGreaterThanOrEqual(1);
      expect(stream.req.listenerCount("error")).toBeGreaterThanOrEqual(1);
      expect(stream.res.listenerCount("error")).toBeGreaterThanOrEqual(1);

      // Simulate a dead socket where res.destroyed becomes true without firing res.on("close")
      Object.defineProperty(stream.res, "destroyed", {
        value: true,
        configurable: true,
      });

      await vi.waitFor(() => {
        expect(registry.activeCount).toBe(0);
      });

      expect(registry.getIpStreamCount("198.51.100.55")).toBe(0);
      expect(onCloseSpy).toHaveBeenCalledTimes(1);
      expect(stream.isClosed()).toBe(true);
      expect(stream.res.listenerCount("close")).toBe(0);
      expect(stream.req.listenerCount("error")).toBe(0);
      expect(stream.res.listenerCount("error")).toBe(0);

      // Racing write, close event, handler close, and shutdown must remain strictly idempotent
      expect(stream.write("data: after-dead\n\n")).toBe(false);
      stream.res.emit("close");
      stream.close();
      expect(registry.closeAllForShutdown("SIGTERM")).toBe(0);
      expect(onCloseSpy).toHaveBeenCalledTimes(1);

      const snapshot = registry.getMetricsSnapshot();
      expect(snapshot).toEqual({
        activeStreams: 0,
        maxGlobalStreams: 10,
        maxPerIpStreams: 4,
        utilizationPercent: 0,
        openedStreams: 1,
        globalRejections: 0,
        perIpRejections: 0,
        drainingRejections: 0,
        deadSocketCleanups: 1,
      });

      const closeLogs = serverRecords.filter(
        (rec) => rec.event === "server.sse" && rec.action === "close",
      );
      expect(closeLogs).toHaveLength(1);
      expect(closeLogs[0]).toMatchObject({
        event: "server.sse",
        action: "close",
        reason: "keepalive_dead_socket",
        activeStreams: 0,
      });
      const closeLog = closeLogs[0];
      expect(
        closeLog?.event === "server.sse" ? closeLog.durationMs : undefined,
      ).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(closeLogs)).not.toContain("198.51.100.55");
    } finally {
      clientReq?.destroy();
    }
  });

  it("cleans up dead sockets detected during writeChunk when res.writableEnded is true before closed is set", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);
    const serverRecords: ServerLogRecord[] = [];
    setServerLogSinkForTests((_line, rec) => serverRecords.push(rec));

    let activeStream: SseStreamContext | null = null;
    const onCloseSpy = vi.fn();
    let resolveOpened!: () => void;
    const streamOpened = new Promise<void>((r) => {
      resolveOpened = r;
    });

    const registry = new SseStreamRegistry({
      maxGlobalStreams: 10,
      maxPerIpStreams: 4,
      keepaliveIntervalMs: 0,
    });

    const started = await startTestServer({
      distDir,
      sseStreamRegistry: registry,
      sseRoutes: {
        "/api/stream": (stream) => {
          activeStream = stream;
          stream.onClose(onCloseSpy);
          stream.sendEvent("connected", { ok: true });
          resolveOpened();
        },
      },
    });
    activeServer = started.server;

    let clientReq: ReturnType<typeof httpRequest> | null = null;
    try {
      clientReq = await new Promise<ReturnType<typeof httpRequest>>(
        (resolveConnected, rejectConnected) => {
          const req = httpRequest(
            {
              hostname: "127.0.0.1",
              port: started.port,
              path: "/api/stream",
              method: "GET",
              headers: { "X-Forwarded-For": "198.51.100.66" },
            },
            (res) => {
              res.setEncoding("utf8");
              res.once("data", () => {
                resolveConnected(req);
              });
            },
          );
          req.on("error", (err) => {
            if (!req.destroyed) {
              rejectConnected(err);
            }
          });
          req.end();
        },
      );

      await streamOpened;
      const stream = activeStream as unknown as SseStreamContext;
      expect(registry.activeCount).toBe(1);

      // Simulate ended response before closed flag is set
      Object.defineProperty(stream.res, "writableEnded", {
        value: true,
        configurable: true,
      });

      expect(stream.write("data: ping\n\n")).toBe(false);
      // Repeated write must be a no-op
      expect(stream.write("data: ping-2\n\n")).toBe(false);

      expect(registry.activeCount).toBe(0);
      expect(registry.getIpStreamCount("198.51.100.66")).toBe(0);
      expect(onCloseSpy).toHaveBeenCalledTimes(1);
      expect(stream.res.listenerCount("close")).toBe(0);
      expect(stream.req.listenerCount("error")).toBe(0);
      expect(stream.res.listenerCount("error")).toBe(0);
      expect(registry.getMetricsSnapshot().deadSocketCleanups).toBe(1);

      const closeLogs = serverRecords.filter(
        (rec) => rec.event === "server.sse" && rec.action === "close",
      );
      expect(closeLogs).toHaveLength(1);
      expect(closeLogs[0]).toMatchObject({
        event: "server.sse",
        action: "close",
        reason: "write_closed_socket",
        activeStreams: 0,
      });
      const closeLog = closeLogs[0];
      expect(
        closeLog?.event === "server.sse" ? closeLog.durationMs : undefined,
      ).toBeGreaterThanOrEqual(0);
    } finally {
      clientReq?.destroy();
    }
  });

  it("wires sseStreamRegistry telemetry into /api/health and /api/ready logs including rejection counters without exposing raw IPs", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);
    const healthLogs: HealthLogRecord[] = [];
    setHealthLogSinkForTests((_line, rec) => healthLogs.push(rec));

    let draining = false;
    const registry = new SseStreamRegistry({
      maxGlobalStreams: 2,
      maxPerIpStreams: 1,
      keepaliveIntervalMs: 0,
    });

    const started = await startTestServer({
      distDir,
      isDraining: () => draining,
      sseStreamRegistry: registry,
      sseRoutes: {
        "/api/stream": (stream) => {
          stream.sendEvent("connected", { ok: true });
        },
      },
    });
    activeServer = started.server;

    const openClient = (ip: string) =>
      new Promise<ReturnType<typeof httpRequest>>((resolveClient, rejectClient) => {
        const req = httpRequest(
          {
            hostname: "127.0.0.1",
            port: started.port,
            path: "/api/stream",
            method: "GET",
            headers: { "X-Forwarded-For": ip },
          },
          (res) => {
            res.setEncoding("utf8");
            res.once("data", () => resolveClient(req));
          },
        );
        req.on("error", (err) => {
          if (!req.destroyed) rejectClient(err);
        });
        req.end();
      });

    const client1 = await openClient("203.0.113.101");
    const client2 = await openClient("203.0.113.102");
    try {
      // Trigger global rejection (503) since global cap = 2 is full
      const globalReject = await requestRaw(started.port, "/api/stream", {
        headers: { "X-Forwarded-For": "203.0.113.103" },
      });
      expect(globalReject.status).toBe(503);

      // Free 1 slot, then trigger per-IP rejection (429) for IP 1
      client2.destroy();
      await vi.waitFor(() => {
        expect(registry.activeCount).toBe(1);
      });
      const perIpReject = await requestRaw(started.port, "/api/stream", {
        headers: { "X-Forwarded-For": "203.0.113.101" },
      });
      expect(perIpReject.status).toBe(429);

      // Probe /api/health and /api/ready while healthy
      const healthRes = await fetch(`${started.baseUrl}/api/health`);
      expect(healthRes.status).toBe(200);
      const readyRes = await fetch(`${started.baseUrl}/api/ready`);
      expect(readyRes.status).toBe(200);

      // Trigger draining rejection (503), then probe /api/health (200) and /api/ready (503)
      draining = true;
      const drainingReject = await requestRaw(started.port, "/api/stream", {
        headers: { "X-Forwarded-For": "203.0.113.104" },
      });
      expect(drainingReject.status).toBe(503);

      const healthDrainingRes = await fetch(`${started.baseUrl}/api/health`);
      expect(healthDrainingRes.status).toBe(200);
      const readyDrainingRes = await fetch(`${started.baseUrl}/api/ready`);
      expect(readyDrainingRes.status).toBe(503);

      expect(healthLogs).toHaveLength(4);
      expect(healthLogs[0]).toMatchObject({
        event: "health.check",
        status: 200,
        activeStreams: 1,
        maxGlobalStreams: 2,
        maxPerIpStreams: 1,
        streamUtilizationPercent: 50,
        sseOpenedStreams: 2,
        sseGlobalRejections: 1,
        ssePerIpRejections: 1,
        sseDrainingRejections: 0,
        sseDeadSocketCleanups: 0,
      });
      expect(healthLogs[1]).toMatchObject({
        event: "ready.check",
        status: 200,
        activeStreams: 1,
        maxGlobalStreams: 2,
        maxPerIpStreams: 1,
        streamUtilizationPercent: 50,
        sseOpenedStreams: 2,
        sseGlobalRejections: 1,
        ssePerIpRejections: 1,
        sseDrainingRejections: 0,
        sseDeadSocketCleanups: 0,
      });
      expect(healthLogs[2]).toMatchObject({
        event: "health.check",
        status: 200,
        sseDrainingRejections: 1,
      });
      expect(healthLogs[3]).toMatchObject({
        event: "ready.check",
        status: 503,
        draining: true,
        sseDrainingRejections: 1,
      });

      const serializedHealthLogs = JSON.stringify(healthLogs);
      expect(serializedHealthLogs).not.toContain("203.0.113.101");
      expect(serializedHealthLogs).not.toContain("203.0.113.102");
      expect(serializedHealthLogs).not.toContain("203.0.113.103");
      expect(serializedHealthLogs).not.toContain("203.0.113.104");
    } finally {
      client1.destroy();
      client2.destroy();
      await vi.waitFor(() => {
        expect(registry.activeCount).toBe(0);
      });
    }
  });

  it("reports exact closedStreams in server.shutdown logs for both non-listening and timed-out shutdown paths", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);
    const serverRecords: ServerLogRecord[] = [];
    setServerLogSinkForTests((_line, rec) => serverRecords.push(rec));

    // 1. Non-listening server path
    const nonListeningRegistry = new SseStreamRegistry({ keepaliveIntervalMs: 0 });
    const nonListeningServer = createAppServer({
      distDir,
      sseStreamRegistry: nonListeningRegistry,
    });
    const fakeProcess1 = new EventEmitter();
    const exitSpy1 = vi.fn();
    const lifecycle1 = registerServerLifecycle(nonListeningServer, {
      processTarget: fakeProcess1,
      exit: exitSpy1,
      sseStreamRegistry: nonListeningRegistry,
    });
    try {
      await lifecycle1.shutdown("SIGTERM", 0);
      expect(exitSpy1).toHaveBeenCalledWith(0);
      expect(
        serverRecords.some(
          (r) =>
            r.event === "server.shutdown" &&
            "timedOut" in r &&
            r.timedOut === false &&
            r.closedStreams === 0,
        ),
      ).toBe(true);
    } finally {
      lifecycle1.dispose();
    }

    // 2. Listening server timeout path with an active SSE stream
    serverRecords.length = 0;
    const timeoutRegistry = new SseStreamRegistry({ keepaliveIntervalMs: 0 });
    const started = await startTestServer({
      distDir,
      sseStreamRegistry: timeoutRegistry,
      sseRoutes: {
        "/api/stream": (stream) => {
          stream.sendEvent("ready", { ok: true });
        },
      },
    });
    activeServer = started.server;

    // Override server.close so it never invokes its callback, forcing the shutdown timeout branch
    const originalClose = started.server.close.bind(started.server);
    vi.spyOn(started.server, "close").mockImplementation(() => started.server);

    const fakeProcess2 = new EventEmitter();
    const exitSpy2 = vi.fn();
    const lifecycle2 = registerServerLifecycle(started.server, {
      processTarget: fakeProcess2,
      shutdownTimeoutMs: 40,
      exit: exitSpy2,
      sseStreamRegistry: timeoutRegistry,
    });

    let clientReq: ReturnType<typeof httpRequest> | null = null;
    try {
      clientReq = await new Promise<ReturnType<typeof httpRequest>>(
        (resolveConnected, rejectConnected) => {
          const req = httpRequest(
            {
              hostname: "127.0.0.1",
              port: started.port,
              path: "/api/stream",
              method: "GET",
            },
            (res) => {
              res.setEncoding("utf8");
              res.once("data", () => resolveConnected(req));
            },
          );
          req.on("error", (err) => {
            if (!req.destroyed) rejectConnected(err);
          });
          req.end();
        },
      );

      expect(timeoutRegistry.activeCount).toBe(1);
      await lifecycle2.shutdown("SIGTERM", 0);
      expect(exitSpy2).toHaveBeenCalledWith(1);
      expect(timeoutRegistry.activeCount).toBe(0);
      expect(
        serverRecords.some(
          (r) =>
            r.event === "server.shutdown" &&
            "timedOut" in r &&
            r.timedOut === true &&
            r.closedStreams === 1,
        ),
      ).toBe(true);
    } finally {
      clientReq?.destroy();
      lifecycle2.dispose();
      vi.restoreAllMocks();
      await new Promise<void>((resolveClose) => {
        originalClose(() => resolveClose());
      });
      activeServer = null;
    }
  });

  it("shares SseStreamRegistry caps across POST /api/room/stream and sseRoutes and reports metrics on /api/health and /api/ready", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);
    const healthRecords: HealthLogRecord[] = [];
    setHealthLogLevelForTests("info");
    setHealthLogSinkForTests((_line, rec) => healthRecords.push(rec));

    const registry = new SseStreamRegistry({
      maxGlobalStreams: 2,
      maxPerIpStreams: 1,
      keepaliveIntervalMs: 0,
    });
    const started = await startTestServer({
      distDir,
      sseStreamRegistry: registry,
      sseRoutes: {
        "/api/stream": (stream) => {
          stream.sendEvent("connected", { ok: true });
        },
      },
    });
    activeServer = started.server;

    const hostToken = "host_shared_reg_tok";
    const openRoomRes = await fetch(`${started.baseUrl}/api/room`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "host_open", code: "SHR01", hostToken }),
    });
    expect(openRoomRes.status).toBe(200);

    const joinRes = await fetch(`${started.baseUrl}/api/room`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "client_send",
        code: "SHR01",
        senderId: "s_shr1",
        payload: { type: "JOIN", playerId: "p_shr1", nickname: "Shr1" },
      }),
    });
    expect(joinRes.status).toBe(200);
    const joinData = (await joinRes.json()) as { clientToken: string };

    const hostController = new AbortController();
    let genericReq: ReturnType<typeof httpRequest> | null = null;
    try {
      // 1. Open host room stream from IP A (uses IP A's 1 slot)
      const hostRes = await fetch(`${started.baseUrl}/api/room/stream`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          "X-Forwarded-For": "203.0.113.10",
        },
        body: JSON.stringify({ role: "host", code: "SHR01", hostToken }),
        signal: hostController.signal,
      });
      expect(hostRes.status).toBe(200);
      expect(registry.activeCount).toBe(1);

      // 2. Second stream on /api/room/stream from same IP A is rejected with 429
      const perIpReject = await fetch(`${started.baseUrl}/api/room/stream`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": "203.0.113.10",
        },
        body: JSON.stringify({
          role: "client",
          code: "SHR01",
          senderId: "s_shr1",
          clientToken: joinData.clientToken,
        }),
      });
      expect(perIpReject.status).toBe(429);
      expect(perIpReject.headers.get("retry-after")).toBe("5");
      expect(await perIpReject.json()).toEqual({ ok: false, error: "SSE_TOO_MANY_STREAMS" });

      // 3. Open a generic SSE route stream from IP B -> fills global cap (2)
      genericReq = await new Promise<ReturnType<typeof httpRequest>>(
        (resolveConnected, rejectConnected) => {
          const req = httpRequest(
            {
              hostname: "127.0.0.1",
              port: started.port,
              path: "/api/stream",
              method: "GET",
              headers: { "X-Forwarded-For": "203.0.113.20" },
            },
            (res) => {
              res.setEncoding("utf8");
              res.once("data", () => resolveConnected(req));
            },
          );
          req.on("error", (err) => {
            if (!req.destroyed) rejectConnected(err);
          });
          req.end();
        },
      );
      expect(registry.activeCount).toBe(2);

      // 4. Room stream from IP C hits shared global cap -> 503 SSE_CAPACITY_EXCEEDED
      const globalReject = await fetch(`${started.baseUrl}/api/room/stream`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": "203.0.113.30",
        },
        body: JSON.stringify({
          role: "client",
          code: "SHR01",
          senderId: "s_shr1",
          clientToken: joinData.clientToken,
        }),
      });
      expect(globalReject.status).toBe(503);
      expect(globalReject.headers.get("retry-after")).toBe("5");
      expect(await globalReject.json()).toEqual({ ok: false, error: "SSE_CAPACITY_EXCEEDED" });

      // 5. Verify /api/health and /api/ready reflect combined SSE telemetry
      expect((await fetch(`${started.baseUrl}/api/health`)).status).toBe(200);
      expect((await fetch(`${started.baseUrl}/api/ready`)).status).toBe(200);
      const healthLog = healthRecords.find((r) => r.event === "health.check");
      const readyLog = healthRecords.find((r) => r.event === "ready.check");
      for (const rec of [healthLog, readyLog]) {
        expect(rec?.activeStreams).toBe(2);
        expect(rec?.sseOpenedStreams).toBe(2);
        expect(rec?.ssePerIpRejections).toBe(1);
        expect(rec?.sseGlobalRejections).toBe(1);
      }
    } finally {
      hostController.abort();
      genericReq?.destroy();
      setHealthLogSinkForTests(null);
      setHealthLogLevelForTests(null);
      await vi.waitFor(() => {
        expect(registry.activeCount).toBe(0);
      });
    }
  });
});
