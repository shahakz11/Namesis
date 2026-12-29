// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AppServerOptions,
  createAppServer,
  DEFAULT_MAX_BODY_BYTES,
  negotiateEncoding,
  StaticAssetCache,
} from "./index.js";
import { MAX_REQUEST_BODY_BYTES, resetMemoryStoreForTests } from "./room.js";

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
