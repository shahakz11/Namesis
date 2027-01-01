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
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EXPECTED_PERMISSIONS_POLICY,
  requestRaw,
  startTestServer,
  stopTestServer,
  testStreamingRejection,
} from "../tests/helpers/serverIndexTestHelpers.js";
import {
  createAppServer,
  type ServerLogRecord,
  StaticAssetCache,
  setServerLogLevelForTests,
  setServerLogSinkForTests,
} from "./index.js";
import {
  type RelayLogRecord,
  setRelayLogLevelForTests,
  setRelayLogSinkForTests,
} from "./relayLogger.js";
import { resetMemoryStoreForTests, setStoreForTests } from "./room.js";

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
