import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { brotliCompress, gzip, constants as zlibConstants } from "node:zlib";
import handleHealthRequest from "./health.js";
import handleRoomRequest, { MAX_REQUEST_BODY_BYTES } from "./room.js";
import handleRumRequest, { MAX_RUM_BODY_BYTES } from "./rum.js";
import handleTelemetryRequest, { MAX_TELEMETRY_BODY_BYTES } from "./telemetry.js";

const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const DIST_DIR = resolve(__dirname, "..", "dist");
const PORT = Number(process.env["PORT"]) || 8080;

export const DEFAULT_STATIC_CACHE_MAX_BYTES = 24 * 1024 * 1024;
export const DEFAULT_API_COMPRESSION_THRESHOLD_BYTES = 1024;

export type SupportedEncoding = "br" | "gzip";

const BROTLI_QUALITY = 6;
const GZIP_LEVEL = 6;

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

const COMPRESSIBLE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".html",
  ".js",
  ".mjs",
  ".css",
  ".json",
  ".webmanifest",
  ".xml",
  ".svg",
  ".txt",
]);

const EXPLICIT_CRAWL_CONTENT_TYPES: Readonly<Record<string, string>> = {
  "/sitemap.xml": "application/xml; charset=utf-8",
  "/robots.txt": "text/plain; charset=utf-8",
};

const ROOT_IMAGE_CACHE_CONTROL = "public, max-age=86400, stale-while-revalidate=604800";

const ROOT_IMAGE_ASSETS: ReadonlySet<string> = new Set([
  "/favicon.svg",
  "/icon-192.png",
  "/icon-512.png",
  "/apple-touch-icon.png",
  "/og-image.jpg",
  "/og-image.svg",
]);

const SCREENSHOT_IMAGE_PATTERN = /^\/screenshots\/[^/]+\.(?:png|jpe?g|webp)$/i;

const SERVICE_WORKER_ASSET_PATTERN = /^\/(?:sw\.js|workbox(?:-[^/]+)?\.js)$/;

function isScreenshotImageAsset(pathname: string): boolean {
  return SCREENSHOT_IMAGE_PATTERN.test(pathname);
}

function isServiceWorkerAsset(pathname: string): boolean {
  return SERVICE_WORKER_ASSET_PATTERN.test(pathname);
}

function isCompressibleExtension(ext: string): boolean {
  return COMPRESSIBLE_EXTENSIONS.has(ext.toLowerCase());
}

function isCompressibleContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return (
    mediaType === "application/json" ||
    mediaType === "application/javascript" ||
    mediaType === "application/manifest+json" ||
    mediaType === "application/xml" ||
    mediaType === "image/svg+xml" ||
    mediaType.startsWith("text/") ||
    mediaType.endsWith("+json") ||
    mediaType.endsWith("+xml")
  );
}

export function negotiateEncoding(
  acceptEncodingHeader: string | string[] | undefined,
): SupportedEncoding | null {
  const rawHeader = Array.isArray(acceptEncodingHeader)
    ? acceptEncodingHeader.join(",")
    : acceptEncodingHeader;
  if (!rawHeader) {
    return null;
  }

  let brQ: number | undefined;
  let gzipQ: number | undefined;
  let wildcardQ: number | undefined;

  for (const part of rawHeader.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;

    const segments = trimmed.split(";");
    const token = segments[0]?.trim().toLowerCase();
    if (!token) continue;

    let q = 1;
    let validQ = true;
    for (let i = 1; i < segments.length; i++) {
      const param = segments[i]?.trim();
      if (!param) continue;
      const eqIdx = param.indexOf("=");
      if (eqIdx === -1) continue;
      const key = param.slice(0, eqIdx).trim().toLowerCase();
      if (key !== "q") continue;
      const rawValue = param.slice(eqIdx + 1).trim();
      if (!/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(rawValue)) {
        validQ = false;
        break;
      }
      q = Number(rawValue);
      break;
    }

    if (!validQ) continue;

    if (token === "br") {
      brQ = brQ === undefined ? q : Math.max(brQ, q);
    } else if (token === "gzip" || token === "x-gzip") {
      gzipQ = gzipQ === undefined ? q : Math.max(gzipQ, q);
    } else if (token === "*") {
      wildcardQ = wildcardQ === undefined ? q : Math.max(wildcardQ, q);
    }
  }

  const effectiveBr = brQ ?? wildcardQ ?? 0;
  const effectiveGzip = gzipQ ?? wildcardQ ?? 0;

  if (effectiveBr <= 0 && effectiveGzip <= 0) {
    return null;
  }
  if (effectiveBr >= effectiveGzip) {
    return "br";
  }
  return "gzip";
}

async function compressBuffer(input: Buffer, encoding: SupportedEncoding): Promise<Buffer> {
  if (encoding === "br") {
    return brotliCompressAsync(input, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: input.byteLength,
      },
    });
  }
  return gzipAsync(input, { level: GZIP_LEVEL });
}

function appendVaryAcceptEncoding(res: ServerResponse): void {
  const existing = res.getHeader("Vary");
  if (existing === undefined) {
    res.setHeader("Vary", "Accept-Encoding");
    return;
  }
  const existingStr = Array.isArray(existing) ? existing.join(", ") : String(existing);
  const tokens = existingStr.split(",").map((v) => v.trim().toLowerCase());
  if (!tokens.includes("accept-encoding") && !tokens.includes("*")) {
    res.setHeader("Vary", `${existingStr}, Accept-Encoding`);
  }
}

interface StaticCacheEntry {
  readonly raw: Buffer;
  readonly compressible: boolean;
  br?: Buffer | null;
  gzip?: Buffer | null;
  brPending?: Promise<Buffer | null>;
  gzipPending?: Promise<Buffer | null>;
  totalBytes: number;
}

export class StaticAssetCache {
  private readonly entries = new Map<string, StaticCacheEntry>();
  private currentBytes = 0;
  private readonly maxBytes: number;

  constructor(maxBytes: number = DEFAULT_STATIC_CACHE_MAX_BYTES) {
    this.maxBytes = Math.max(0, maxBytes);
  }

  get totalBytes(): number {
    return this.currentBytes;
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): StaticCacheEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    // Promote to most-recently-used
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  set(key: string, raw: Buffer, compressible: boolean): StaticCacheEntry {
    const entry: StaticCacheEntry = {
      raw,
      compressible,
      totalBytes: raw.byteLength,
    };

    if (this.maxBytes === 0 || raw.byteLength > this.maxBytes) {
      return entry;
    }

    const existing = this.entries.get(key);
    if (existing) {
      this.currentBytes -= existing.totalBytes;
      this.entries.delete(key);
    }

    this.entries.set(key, entry);
    this.currentBytes += entry.totalBytes;
    this.evictToFit(key);
    return entry;
  }

  async getCompressedVariant(
    key: string,
    entry: StaticCacheEntry,
    encoding: SupportedEncoding,
  ): Promise<Buffer | null> {
    if (!entry.compressible) {
      return null;
    }

    const cached = encoding === "br" ? entry.br : entry.gzip;
    if (cached !== undefined) {
      return cached;
    }

    const pending = encoding === "br" ? entry.brPending : entry.gzipPending;
    if (pending) {
      return pending;
    }

    const compressionPromise = (async (): Promise<Buffer | null> => {
      const compressed = await compressBuffer(entry.raw, encoding);
      const variant = compressed.byteLength < entry.raw.byteLength ? compressed : null;

      const isStillCached = this.entries.get(key) === entry;
      if (variant === null) {
        if (encoding === "br") {
          entry.br = null;
        } else {
          entry.gzip = null;
        }
        return null;
      }

      if (isStillCached && entry.totalBytes + variant.byteLength <= this.maxBytes) {
        if (encoding === "br") {
          entry.br = variant;
        } else {
          entry.gzip = variant;
        }
        entry.totalBytes += variant.byteLength;
        this.currentBytes += variant.byteLength;
        this.evictToFit(key);
      }

      return variant;
    })();

    if (encoding === "br") {
      entry.brPending = compressionPromise;
    } else {
      entry.gzipPending = compressionPromise;
    }

    try {
      return await compressionPromise;
    } finally {
      if (encoding === "br") {
        entry.brPending = undefined;
      } else {
        entry.gzipPending = undefined;
      }
    }
  }

  private evictToFit(protectedKey: string): void {
    if (this.currentBytes <= this.maxBytes) {
      return;
    }
    for (const [candidateKey, candidateEntry] of this.entries) {
      if (this.currentBytes <= this.maxBytes) {
        break;
      }
      if (candidateKey === protectedKey) {
        continue;
      }
      this.entries.delete(candidateKey);
      this.currentBytes -= candidateEntry.totalBytes;
    }
  }
}

function applySecurityHeaders(res: ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=(), interest-cohort=()",
  );
}

export const DEFAULT_MAX_BODY_BYTES = 16 * 1024; // 16 KiB

class BodyTooLargeError extends Error {
  constructor() {
    super("PAYLOAD_TOO_LARGE");
    this.name = "BodyTooLargeError";
  }
}

function parseContentLength(header: string | string[] | undefined): number | null {
  if (header === undefined) return null;
  const values = Array.isArray(header) ? header : [header];
  let maxDeclared: number | null = null;
  for (const raw of values) {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) {
        maxDeclared = maxDeclared === null ? parsed : Math.max(maxDeclared, parsed);
      }
    }
  }
  return maxDeclared;
}

function sendEarlyApiRejection(
  req: IncomingMessage,
  res: ServerResponse,
  statusCode: number,
  errorCode: string,
  extraHeaders?: Record<string, string>,
): void {
  req.pause();
  applySecurityHeaders(res);
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Connection", "close");
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      res.setHeader(key, value);
    }
  }

  const cleanupRequestStream = (): void => {
    if (!req.destroyed) {
      req.destroy();
    }
  };

  if ((req.method ?? "GET").toUpperCase() === "HEAD") {
    res.end(cleanupRequestStream);
    return;
  }

  res.end(JSON.stringify({ ok: false, error: errorCode }), cleanupRequestStream);
}

async function readRequestBody(
  req: IncomingMessage,
  maxBytes: number = DEFAULT_MAX_BODY_BYTES,
): Promise<Buffer> {
  const limit = Number.isFinite(maxBytes) && maxBytes >= 0 ? maxBytes : DEFAULT_MAX_BODY_BYTES;
  const declaredLength = parseContentLength(req.headers["content-length"]);
  if (declaredLength !== null && declaredLength > limit) {
    req.pause();
    throw new BodyTooLargeError();
  }

  return new Promise<Buffer>((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = (): void => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("close", onClose);
    };

    const onData = (chunk: Buffer | string): void => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > limit) {
        settled = true;
        cleanup();
        req.pause();
        rejectBody(new BodyTooLargeError());
        return;
      }
      chunks.push(buf);
    };

    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveBody(Buffer.concat(chunks));
    };

    const onError = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectBody(err);
    };

    const onClose = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (req.complete) {
        resolveBody(Buffer.concat(chunks));
      } else {
        rejectBody(new Error("Request stream closed before completion"));
      }
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("close", onClose);
  });
}

async function handleWebApiHandler(
  req: IncomingMessage,
  res: ServerResponse,
  defaultPath: string,
  handler: (webReq: Request) => Response | Promise<Response>,
  options?: {
    readonly maxBodyBytes?: number;
    readonly allowedMethods?: readonly string[];
    readonly compress?: boolean;
    readonly compressThresholdBytes?: number;
  },
): Promise<void> {
  const method = (req.method ?? "GET").toUpperCase();
  if (options?.allowedMethods && !options.allowedMethods.includes(method)) {
    sendEarlyApiRejection(req, res, 405, "METHOD_NOT_ALLOWED", {
      Allow: options.allowedMethods.join(", "),
    });
    return;
  }

  const maxBodyBytes = options?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  let bodyBuffer: Buffer | undefined;
  if (method !== "GET" && method !== "HEAD") {
    try {
      bodyBuffer = await readRequestBody(req, maxBodyBytes);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        sendEarlyApiRejection(req, res, 413, "PAYLOAD_TOO_LARGE");
        return;
      }
      throw err;
    }
  }
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === "string") {
      headers.set(key, value);
    } else if (Array.isArray(value)) {
      headers.set(key, value.join(", "));
    }
  }

  const webReq = new Request(`http://localhost:${PORT}${req.url ?? defaultPath}`, {
    method,
    headers,
    body: bodyBuffer && bodyBuffer.length > 0 ? new Uint8Array(bodyBuffer) : undefined,
  });

  const webRes = await handler(webReq);
  applySecurityHeaders(res);
  res.statusCode = webRes.status;
  webRes.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });

  if (options?.compress) {
    appendVaryAcceptEncoding(res);
  }

  if (method.toUpperCase() === "HEAD") {
    res.end();
    return;
  }

  const responseBuffer = Buffer.from(await webRes.arrayBuffer());
  const threshold = options?.compressThresholdBytes ?? DEFAULT_API_COMPRESSION_THRESHOLD_BYTES;

  if (
    options?.compress &&
    !webRes.headers.has("content-encoding") &&
    isCompressibleContentType(webRes.headers.get("content-type")) &&
    responseBuffer.byteLength >= threshold
  ) {
    const encoding = negotiateEncoding(req.headers["accept-encoding"]);
    if (encoding !== null) {
      const compressed = await compressBuffer(responseBuffer, encoding);
      if (compressed.byteLength < responseBuffer.byteLength) {
        res.setHeader("Content-Encoding", encoding);
        res.setHeader("Content-Length", String(compressed.byteLength));
        res.end(compressed);
        return;
      }
    }
  }

  res.setHeader("Content-Length", String(responseBuffer.byteLength));
  res.end(responseBuffer);
}

function sendApiNotFound(req: IncomingMessage, res: ServerResponse): void {
  applySecurityHeaders(res);
  res.statusCode = 404;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  if ((req.method ?? "GET").toUpperCase() === "HEAD") {
    res.end();
    return;
  }
  res.end(JSON.stringify({ ok: false, error: "NOT_FOUND" }));
}

function sendCrawlFileNotFound(req: IncomingMessage, res: ServerResponse): void {
  applySecurityHeaders(res);
  res.statusCode = 404;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  if ((req.method ?? "GET").toUpperCase() === "HEAD") {
    res.end();
    return;
  }
  res.end("Not Found");
}

async function serveFile(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  pathname: string,
  cache: StaticAssetCache,
  readFileFn: AppServerFsOps["readFile"],
  isHead = false,
): Promise<void> {
  const ext = extname(filePath).toLowerCase();
  const contentType =
    EXPLICIT_CRAWL_CONTENT_TYPES[pathname] ?? MIME_TYPES[ext] ?? "application/octet-stream";
  const compressible = isCompressibleExtension(ext);

  let entry = cache.get(filePath);
  if (!entry) {
    const data = await readFileFn(filePath);
    entry = cache.set(filePath, data, compressible);
  }

  applySecurityHeaders(res);
  res.setHeader("Content-Type", contentType);

  if (pathname.startsWith("/assets/")) {
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  } else if (isServiceWorkerAsset(pathname) || ext === ".html") {
    res.setHeader("Cache-Control", "no-cache");
  } else if (ROOT_IMAGE_ASSETS.has(pathname) || isScreenshotImageAsset(pathname)) {
    res.setHeader("Cache-Control", ROOT_IMAGE_CACHE_CONTROL);
  } else if (pathname === "/manifest.webmanifest" || pathname in EXPLICIT_CRAWL_CONTENT_TYPES) {
    res.setHeader("Cache-Control", "public, max-age=3600");
  } else {
    res.setHeader("Cache-Control", "public, max-age=3600");
  }

  let body: Buffer = entry.raw;
  if (entry.compressible) {
    appendVaryAcceptEncoding(res);
    const encoding = negotiateEncoding(req.headers["accept-encoding"]);
    if (encoding !== null) {
      const compressed = await cache.getCompressedVariant(filePath, entry, encoding);
      if (compressed !== null) {
        res.setHeader("Content-Encoding", encoding);
        body = compressed;
      }
    }
  }

  res.setHeader("Content-Length", String(body.byteLength));
  res.statusCode = 200;
  if (isHead) {
    res.end();
    return;
  }
  res.end(body);
}

export interface AppServerFsOps {
  readonly stat: (filePath: string) => Promise<{ isFile(): boolean }>;
  readonly readFile: (filePath: string) => Promise<Buffer>;
}

export interface AppServerOptions {
  readonly distDir?: string;
  readonly staticCacheMaxBytes?: number;
  readonly apiCompressionThresholdBytes?: number;
  readonly fsOps?: AppServerFsOps;
}

export function createAppServer(options?: AppServerOptions): Server {
  const staticRoot = resolve(options?.distDir ?? DIST_DIR);
  const staticCache = new StaticAssetCache(
    options?.staticCacheMaxBytes ?? DEFAULT_STATIC_CACHE_MAX_BYTES,
  );
  const apiCompressionThresholdBytes =
    options?.apiCompressionThresholdBytes ?? DEFAULT_API_COMPRESSION_THRESHOLD_BYTES;
  const statFn = options?.fsOps?.stat ?? stat;
  const readFileFn = options?.fsOps?.readFile ?? readFile;

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
      const pathname = decodeURIComponent(url.pathname);

      if (pathname === "/api/health") {
        await handleWebApiHandler(req, res, "/api/health", handleHealthRequest, {
          allowedMethods: ["GET", "HEAD"],
          maxBodyBytes: 0,
        });
        return;
      }

      if (pathname === "/api/room") {
        await handleWebApiHandler(
          req,
          res,
          "/api/room",
          (webReq) => handleRoomRequest(webReq, { ip: req.socket.remoteAddress ?? undefined }),
          {
            allowedMethods: ["POST"],
            maxBodyBytes: MAX_REQUEST_BODY_BYTES,
            compress: true,
            compressThresholdBytes: apiCompressionThresholdBytes,
          },
        );
        return;
      }

      if (pathname === "/api/rum") {
        await handleWebApiHandler(
          req,
          res,
          "/api/rum",
          (webReq) => handleRumRequest(webReq, { ip: req.socket.remoteAddress ?? undefined }),
          { allowedMethods: ["POST"], maxBodyBytes: MAX_RUM_BODY_BYTES },
        );
        return;
      }

      if (pathname === "/api/telemetry") {
        await handleWebApiHandler(
          req,
          res,
          "/api/telemetry",
          (webReq) => handleTelemetryRequest(webReq, { ip: req.socket.remoteAddress ?? undefined }),
          { allowedMethods: ["POST"], maxBodyBytes: MAX_TELEMETRY_BODY_BYTES },
        );
        return;
      }

      if (pathname === "/api" || pathname.startsWith("/api/")) {
        sendApiNotFound(req, res);
        return;
      }

      if (pathname.toLowerCase().endsWith(".map")) {
        sendCrawlFileNotFound(req, res);
        return;
      }

      if (req.method !== "GET" && req.method !== "HEAD") {
        applySecurityHeaders(res);
        res.statusCode = 405;
        res.end("Method Not Allowed");
        return;
      }

      const isHead = req.method === "HEAD";
      const safeRelPath = normalize(pathname)
        .replace(/^(\.\.[/\\])+/, "")
        .replace(/^[/\\]+/, "");
      const candidatePath = join(staticRoot, safeRelPath);

      if (safeRelPath.length > 0 && candidatePath.startsWith(staticRoot)) {
        if (staticCache.get(candidatePath) !== undefined) {
          await serveFile(req, res, candidatePath, pathname, staticCache, readFileFn, isHead);
          return;
        }
        try {
          const info = await statFn(candidatePath);
          if (info.isFile()) {
            await serveFile(req, res, candidatePath, pathname, staticCache, readFileFn, isHead);
            return;
          }
        } catch {
          // benign-catch: missing static asset falls through to SPA index unless explicit crawl asset
        }
      }

      if (pathname in EXPLICIT_CRAWL_CONTENT_TYPES || isServiceWorkerAsset(pathname)) {
        sendCrawlFileNotFound(req, res);
        return;
      }

      await serveFile(
        req,
        res,
        join(staticRoot, "index.html"),
        "/index.html",
        staticCache,
        readFileFn,
        isHead,
      );
    } catch (err) {
      console.error("Server error:", err);
      if (!res.headersSent && !res.writableEnded) {
        applySecurityHeaders(res);
        res.statusCode = 500;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ ok: false, error: "INTERNAL_SERVER_ERROR" }));
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });
}

const isMainModule =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  const server = createAppServer();
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Namesis server listening on http://0.0.0.0:${PORT}`);
  });
}
