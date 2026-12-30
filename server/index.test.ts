// @vitest-environment node
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAppServer, DEFAULT_MAX_BODY_BYTES } from "./index.js";
import { MAX_REQUEST_BODY_BYTES, resetMemoryStoreForTests } from "./room.js";

async function startTestServer(): Promise<{ server: Server; port: number; baseUrl: string }> {
  const server = createAppServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return { server, port: address.port, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function stopTestServer(server: Server | null): Promise<void> {
  if (!server) return;
  await new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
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
