import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { brotliCompress, gzip, constants as zlibConstants } from "node:zlib";
import { extractClientIpFromHeaders } from "./clientIp.js";
import handleHealthRequest, {
  handleReadyRequest,
  type SseStreamMetricsSnapshot,
} from "./health.js";
import {
  type ActiveLogLevel,
  type CloudLogSeverity,
  createStructuredLogger,
  type LogLevel,
  mapLogLevelToSeverity,
  parseCloudTraceContext,
  runWithTraceContext,
} from "./logger.js";
import {
  checkRelayHashSaltConfiguration,
  hashRelayIdentifier,
  mapResponseLogLevel,
  resolveRequestId,
  sanitizeErrorMessage,
} from "./relayLogger.js";
import {
  closeRelayStore,
  handleRoomBufferRequest,
  MAX_REQUEST_BODY_BYTES,
  type RoomApiResult,
} from "./room.js";
import {
  MAX_STREAM_REQUEST_BODY_BYTES,
  RoomStreamManager,
  type RoomStreamManagerOptions,
} from "./roomStream.js";
import handleRumRequest, { MAX_RUM_BODY_BYTES } from "./rum.js";
import {
  buildSocialPreviewCacheKey,
  type CompiledSocialPreviewTemplate,
  compileSocialPreviewTemplate,
  hasDynamicSocialQuery,
  parseSocialQuery,
  renderSocialPreviewTemplate,
} from "./socialPreview.js";
import handleTelemetryRequest, { MAX_TELEMETRY_BODY_BYTES } from "./telemetry.js";

const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const DIST_DIR = resolve(__dirname, "..", "..", "dist");
const PORT = Number(process.env["PORT"]) || 8080;

const DEFAULT_STATIC_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const DEFAULT_SOCIAL_PREVIEW_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_API_COMPRESSION_THRESHOLD_BYTES = 1024;

type SupportedEncoding = "br" | "gzip";
type CompressionProfile = "static" | "dynamic";

export const BROTLI_QUALITY = 6;
export const GZIP_LEVEL = 6;
export const DYNAMIC_BROTLI_QUALITY = 2;
export const DYNAMIC_GZIP_LEVEL = 1;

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
  ".bin": "application/octet-stream",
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
  ".bin",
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
  "/og-image.png",
  "/og-image.svg",
  "/og-image-en.jpg",
  "/og-image-en.svg",
]);

const SCREENSHOT_IMAGE_PATTERN = /^\/screenshots\/[^/]+\.(?:png|jpe?g|webp)$/i;

const SERVICE_WORKER_ASSET_PATTERN = /^\/(?:sw\.js|sw-offline-pack\.js|workbox(?:-[^/]+)?\.js)$/;

function isScreenshotImageAsset(pathname: string): boolean {
  return SCREENSHOT_IMAGE_PATTERN.test(pathname);
}

function isServiceWorkerAsset(pathname: string): boolean {
  return SERVICE_WORKER_ASSET_PATTERN.test(pathname);
}

function isCompressibleExtension(ext: string): boolean {
  return COMPRESSIBLE_EXTENSIONS.has(ext.toLowerCase());
}

export function isCompressibleContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (mediaType === "text/event-stream") {
    return false;
  }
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

export async function compressBuffer(
  input: Buffer,
  encoding: SupportedEncoding,
  profile: CompressionProfile = "static",
): Promise<Buffer> {
  if (encoding === "br") {
    const quality = profile === "dynamic" ? DYNAMIC_BROTLI_QUALITY : BROTLI_QUALITY;
    return brotliCompressAsync(input, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: quality,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: input.byteLength,
      },
    });
  }
  const level = profile === "dynamic" ? DYNAMIC_GZIP_LEVEL : GZIP_LEVEL;
  return gzipAsync(input, { level });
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

interface StaticFileStat {
  isFile(): boolean;
  readonly size: number;
  readonly mtimeMs: number;
  readonly mtime: Date;
}

interface StaticAssetMetadata {
  readonly etag: string;
  readonly lastModified: string;
  readonly mtimeMs: number;
}

interface StaticCacheEntry {
  readonly raw: Buffer;
  readonly compressible: boolean;
  readonly etag: string;
  readonly lastModified: string;
  readonly mtimeMs: number;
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

  set(
    key: string,
    raw: Buffer,
    compressible: boolean,
    metadata?: StaticAssetMetadata,
  ): StaticCacheEntry {
    const entry: StaticCacheEntry = {
      raw,
      compressible,
      etag: metadata?.etag ?? "",
      lastModified: metadata?.lastModified ?? "",
      mtimeMs: metadata?.mtimeMs ?? 0,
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
      const compressed = await compressBuffer(entry.raw, encoding, "static");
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
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
}

export const DEFAULT_MAX_BODY_BYTES = 16 * 1024; // 16 KiB
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
const DEFAULT_INDEX_HTML_CHECK_CACHE_MS = 5_000;
const DEFAULT_SSE_MAX_GLOBAL_STREAMS = 200;
const DEFAULT_SSE_MAX_PER_IP_STREAMS = 8;
const DEFAULT_SSE_KEEPALIVE_INTERVAL_MS = 25_000;
const DEFAULT_SSE_RECONNECT_RETRY_MS = 1_500;
const SSE_KEEPALIVE_FRAME = ": keepalive\n\n";

interface ServerRequestLogRecord {
  readonly timestamp: string;
  readonly level: ActiveLogLevel;
  readonly severity: CloudLogSeverity;
  readonly message: string;
  readonly event: "server.request" | "server.error";
  readonly requestId: string;
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly ok: boolean;
  readonly errorCode: string | null;
  readonly errorName?: string;
  readonly errorMessage?: string;
}

interface ServerLifecycleLogRecord {
  readonly timestamp: string;
  readonly level: ActiveLogLevel;
  readonly severity: CloudLogSeverity;
  readonly message: string;
  readonly event:
    | "server.startup"
    | "server.shutdown"
    | "server.error"
    | "server.uncaught_exception"
    | "server.unhandled_rejection";
  readonly ok: boolean;
  readonly host?: string;
  readonly port?: number;
  readonly signal?: string;
  readonly reason?: string;
  readonly draining?: boolean;
  readonly exitCode?: number;
  readonly timedOut?: boolean;
  readonly closedStreams?: number;
  readonly errorName?: string;
  readonly errorMessage?: string;
}

interface ServerStreamLogRecord {
  readonly timestamp: string;
  readonly level: ActiveLogLevel;
  readonly severity: CloudLogSeverity;
  readonly message: string;
  readonly event: "server.sse";
  readonly requestId: string;
  readonly method: string;
  readonly path: string;
  readonly action: "open" | "close" | "shutdown_close" | "error";
  readonly ok: boolean;
  readonly activeStreams: number;
  readonly ipHash: string;
  readonly durationMs?: number;
  readonly reason?: string;
  readonly errorName?: string;
  readonly errorMessage?: string;
}

export type ServerLogRecord =
  ServerRequestLogRecord | ServerLifecycleLogRecord | ServerStreamLogRecord;

type ServerLogSink = (line: string, record: ServerLogRecord) => void;

const serverLogger = createStructuredLogger<ServerLogRecord>([
  "SERVER_LOG_LEVEL",
  "RELAY_LOG_LEVEL",
]);

export function setServerLogSinkForTests(sink: ServerLogSink | null): void {
  serverLogger.setSinkForTests(sink);
}

export function setServerLogLevelForTests(level: LogLevel | null): void {
  serverLogger.setLevelForTests(level);
}

function extractIncomingRequestId(header: string | string[] | undefined): string | null {
  if (typeof header === "string") return header;
  if (Array.isArray(header) && typeof header[0] === "string") return header[0];
  return null;
}

function sanitizeLoggedPath(rawPath: string | undefined): string {
  const withoutHash = (rawPath ?? "/").split("#")[0] ?? "/";
  const withoutQuery = withoutHash.split("?")[0] ?? "/";
  const cleaned = sanitizeErrorMessage(withoutQuery).errorMessage;
  return cleaned.length > 0 ? cleaned : "/";
}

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
  requestId: string,
  pathname: string,
  extraHeaders?: Record<string, string>,
): void {
  const method = (req.method ?? "GET").toUpperCase();
  const level: ActiveLogLevel =
    statusCode >= 500
      ? "error"
      : statusCode === 405 || statusCode === 413
        ? "warn"
        : mapResponseLogLevel(statusCode);
  if (serverLogger.shouldEmit(level)) {
    const safePath = sanitizeLoggedPath(pathname);
    serverLogger.emit({
      timestamp: new Date().toISOString(),
      level,
      severity: mapLogLevelToSeverity(level),
      message: `server.request ${method} ${safePath} ${statusCode} ${errorCode}`,
      event: "server.request",
      requestId,
      method,
      path: safePath,
      status: statusCode,
      ok: false,
      errorCode,
    });
  }

  req.pause();
  applySecurityHeaders(res);
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Request-Id", requestId);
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

  if (method === "HEAD") {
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
  requestId: string,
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
    sendEarlyApiRejection(req, res, 405, "METHOD_NOT_ALLOWED", requestId, defaultPath, {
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
        sendEarlyApiRejection(req, res, 413, "PAYLOAD_TOO_LARGE", requestId, defaultPath);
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
  headers.set("x-request-id", requestId);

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
  if (!res.hasHeader("X-Request-Id")) {
    res.setHeader("X-Request-Id", requestId);
  }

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
      const compressed = await compressBuffer(responseBuffer, encoding, "dynamic");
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

async function handleDirectJsonApiHandler(
  req: IncomingMessage,
  res: ServerResponse,
  defaultPath: string,
  requestId: string,
  handler: (
    method: string,
    headers: IncomingHttpHeaders,
    bodyBuffer?: Buffer,
  ) => RoomApiResult | Promise<RoomApiResult>,
  options?: {
    readonly maxBodyBytes?: number;
    readonly allowedMethods?: readonly string[];
    readonly compress?: boolean;
    readonly compressThresholdBytes?: number;
  },
): Promise<void> {
  const method = (req.method ?? "GET").toUpperCase();
  if (options?.allowedMethods && !options.allowedMethods.includes(method)) {
    sendEarlyApiRejection(req, res, 405, "METHOD_NOT_ALLOWED", requestId, defaultPath, {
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
        sendEarlyApiRejection(req, res, 413, "PAYLOAD_TOO_LARGE", requestId, defaultPath);
        return;
      }
      throw err;
    }
  }

  const result = await handler(method, req.headers, bodyBuffer);
  applySecurityHeaders(res);
  res.statusCode = result.status;

  let hasContentEncoding = false;
  let contentType: string | null = null;
  for (const [key, value] of Object.entries(result.headers)) {
    res.setHeader(key, value);
    const lowerKey = key.toLowerCase();
    if (lowerKey === "content-encoding") {
      hasContentEncoding = true;
    } else if (lowerKey === "content-type") {
      contentType = value;
    }
  }
  if (!res.hasHeader("X-Request-Id")) {
    res.setHeader("X-Request-Id", requestId);
  }

  if (options?.compress) {
    appendVaryAcceptEncoding(res);
  }

  if (method === "HEAD") {
    res.end();
    return;
  }

  if (result.body === null) {
    res.setHeader("Content-Length", "0");
    res.end();
    return;
  }

  const responseBuffer = Buffer.from(JSON.stringify(result.body), "utf8");
  const threshold = options?.compressThresholdBytes ?? DEFAULT_API_COMPRESSION_THRESHOLD_BYTES;

  if (
    options?.compress &&
    !hasContentEncoding &&
    isCompressibleContentType(contentType) &&
    responseBuffer.byteLength >= threshold
  ) {
    const encoding = negotiateEncoding(req.headers["accept-encoding"]);
    if (encoding !== null) {
      const compressed = await compressBuffer(responseBuffer, encoding, "dynamic");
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

interface SseStreamRegistryOptions {
  readonly maxGlobalStreams?: number;
  readonly maxPerIpStreams?: number;
  readonly keepaliveIntervalMs?: number;
  readonly reconnectRetryMs?: number;
}

export interface SseStreamContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly requestId: string;
  readonly pathname: string;
  readonly searchParams: URLSearchParams;
  readonly clientIp: string;
  readonly write: (chunk: string) => boolean;
  readonly sendEvent: (
    event: string,
    data: string | Record<string, unknown>,
    options?: { readonly id?: string; readonly retryMs?: number },
  ) => boolean;
  readonly sendComment: (comment: string) => boolean;
  readonly close: () => void;
  readonly isClosed: () => boolean;
  readonly onClose: (listener: () => void) => void;
}

export type SseRouteHandler = (stream: SseStreamContext) => void | Promise<void>;

interface RegisteredSseStream {
  readonly requestId: string;
  readonly ipKey: string;
  readonly ipHash: string;
  readonly path: string;
  readonly res: ServerResponse;
  readonly write: (chunk: string) => boolean;
  readonly closeDeadSocket: (reason: string) => void;
  readonly closeForShutdown: (reconnectFrame: string, reason: string) => void;
}

function sanitizeSseFieldLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function formatSseEventFrame(
  event: string,
  data: string | Record<string, unknown>,
  options?: { readonly id?: string; readonly retryMs?: number },
): string {
  const lines: string[] = [];
  const safeEvent = sanitizeSseFieldLine(event);
  if (safeEvent.length > 0) {
    lines.push(`event: ${safeEvent}`);
  }
  if (options?.id !== undefined) {
    const safeId = sanitizeSseFieldLine(options.id);
    if (safeId.length > 0) {
      lines.push(`id: ${safeId}`);
    }
  }
  if (options?.retryMs !== undefined && Number.isFinite(options.retryMs) && options.retryMs >= 0) {
    lines.push(`retry: ${Math.trunc(options.retryMs)}`);
  }
  const serialized = typeof data === "string" ? data : JSON.stringify(data);
  const dataLines = serialized.split(/\r?\n/);
  for (const line of dataLines) {
    lines.push(`data: ${line}`);
  }
  return `${lines.join("\n")}\n\n`;
}

export class SseStreamRegistry {
  private readonly activeStreams = new Set<RegisteredSseStream>();
  private readonly perIpCounts = new Map<string, number>();
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private openedStreamsCount = 0;
  private globalRejectionsCount = 0;
  private perIpRejectionsCount = 0;
  private drainingRejectionsCount = 0;
  private deadSocketCleanupsCount = 0;
  readonly maxGlobalStreams: number;
  readonly maxPerIpStreams: number;
  readonly keepaliveIntervalMs: number;
  readonly reconnectRetryMs: number;

  constructor(options?: SseStreamRegistryOptions) {
    this.maxGlobalStreams = Math.max(
      1,
      Math.trunc(options?.maxGlobalStreams ?? DEFAULT_SSE_MAX_GLOBAL_STREAMS),
    );
    this.maxPerIpStreams = Math.max(
      1,
      Math.trunc(options?.maxPerIpStreams ?? DEFAULT_SSE_MAX_PER_IP_STREAMS),
    );
    this.keepaliveIntervalMs = Math.max(
      0,
      Math.trunc(options?.keepaliveIntervalMs ?? DEFAULT_SSE_KEEPALIVE_INTERVAL_MS),
    );
    this.reconnectRetryMs = Math.max(
      0,
      Math.trunc(options?.reconnectRetryMs ?? DEFAULT_SSE_RECONNECT_RETRY_MS),
    );
  }

  get activeCount(): number {
    return this.activeStreams.size;
  }

  getIpStreamCount(ipKey: string): number {
    return this.perIpCounts.get(ipKey) ?? 0;
  }

  recordRejection(reason: "global_limit" | "per_ip_limit" | "draining"): void {
    if (reason === "global_limit") {
      this.globalRejectionsCount += 1;
    } else if (reason === "per_ip_limit") {
      this.perIpRejectionsCount += 1;
    } else {
      this.drainingRejectionsCount += 1;
    }
  }

  recordDeadSocketCleanup(): void {
    this.deadSocketCleanupsCount += 1;
  }

  getMetricsSnapshot(): SseStreamMetricsSnapshot {
    const activeStreams = this.activeStreams.size;
    const utilizationPercent =
      this.maxGlobalStreams > 0
        ? Math.min(
            100,
            Math.max(0, Math.round((activeStreams / this.maxGlobalStreams) * 10000) / 100),
          )
        : 100;
    return {
      activeStreams,
      maxGlobalStreams: this.maxGlobalStreams,
      maxPerIpStreams: this.maxPerIpStreams,
      utilizationPercent,
      openedStreams: this.openedStreamsCount,
      globalRejections: this.globalRejectionsCount,
      perIpRejections: this.perIpRejectionsCount,
      drainingRejections: this.drainingRejectionsCount,
      deadSocketCleanups: this.deadSocketCleanupsCount,
    };
  }

  checkCapacity(ipKey: string): "ok" | "global_limit" | "per_ip_limit" {
    if (this.activeStreams.size >= this.maxGlobalStreams) {
      return "global_limit";
    }
    if ((this.perIpCounts.get(ipKey) ?? 0) >= this.maxPerIpStreams) {
      return "per_ip_limit";
    }
    return "ok";
  }

  register(stream: RegisteredSseStream): void {
    if (this.activeStreams.has(stream)) {
      return;
    }
    this.activeStreams.add(stream);
    this.openedStreamsCount += 1;
    this.perIpCounts.set(stream.ipKey, (this.perIpCounts.get(stream.ipKey) ?? 0) + 1);
    this.ensureKeepaliveTimer();
  }

  unregister(stream: RegisteredSseStream): boolean {
    if (!this.activeStreams.delete(stream)) {
      return false;
    }
    const nextCount = (this.perIpCounts.get(stream.ipKey) ?? 1) - 1;
    if (nextCount <= 0) {
      this.perIpCounts.delete(stream.ipKey);
    } else {
      this.perIpCounts.set(stream.ipKey, nextCount);
    }
    if (this.activeStreams.size === 0) {
      this.stopKeepaliveTimer();
    }
    return true;
  }

  closeAllForShutdown(reason = "SIGTERM"): number {
    this.stopKeepaliveTimer();
    const snapshot = [...this.activeStreams];
    if (snapshot.length === 0) {
      return 0;
    }
    const reconnectFrame = formatSseEventFrame(
      "reconnect",
      { reason: "server_shutdown" },
      { retryMs: this.reconnectRetryMs },
    );
    for (const stream of snapshot) {
      stream.closeForShutdown(reconnectFrame, reason);
    }
    return snapshot.length;
  }

  private ensureKeepaliveTimer(): void {
    if (this.keepaliveTimer !== null || this.keepaliveIntervalMs <= 0) {
      return;
    }
    this.keepaliveTimer = setInterval(() => {
      for (const stream of [...this.activeStreams]) {
        if (
          stream.res.writableEnded ||
          stream.res.destroyed ||
          !stream.write(SSE_KEEPALIVE_FRAME)
        ) {
          stream.closeDeadSocket("keepalive_dead_socket");
        }
      }
    }, this.keepaliveIntervalMs);
    this.keepaliveTimer.unref?.();
  }

  private stopKeepaliveTimer(): void {
    if (this.keepaliveTimer !== null) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }
}

const serverStreamRegistries = new WeakMap<Server, SseStreamRegistry>();

async function handleSseStreamRoute(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  searchParams: URLSearchParams,
  requestId: string,
  handler: SseRouteHandler,
  options: {
    readonly isDraining: () => boolean;
    readonly streamRegistry: SseStreamRegistry;
    readonly allowedMethods?: readonly string[];
  },
): Promise<void> {
  const method = (req.method ?? "GET").toUpperCase();
  const allowedMethods = options.allowedMethods ?? ["GET"];
  if (!allowedMethods.includes(method)) {
    sendEarlyApiRejection(req, res, 405, "METHOD_NOT_ALLOWED", requestId, pathname, {
      Allow: allowedMethods.join(", "),
    });
    return;
  }

  if (options.isDraining()) {
    options.streamRegistry.recordRejection("draining");
    sendEarlyApiRejection(req, res, 503, "SERVER_DRAINING", requestId, pathname, {
      "Retry-After": "2",
    });
    return;
  }

  const clientIp = extractClientIpFromHeaders(req.headers, {
    ip: req.socket.remoteAddress ?? undefined,
  });
  const capacity = options.streamRegistry.checkCapacity(clientIp);
  if (capacity === "global_limit") {
    options.streamRegistry.recordRejection("global_limit");
    sendEarlyApiRejection(req, res, 503, "SSE_CAPACITY_EXCEEDED", requestId, pathname, {
      "Retry-After": "5",
    });
    return;
  }
  if (capacity === "per_ip_limit") {
    options.streamRegistry.recordRejection("per_ip_limit");
    sendEarlyApiRejection(req, res, 429, "SSE_TOO_MANY_STREAMS", requestId, pathname, {
      "Retry-After": "5",
    });
    return;
  }

  // Disable per-request Node timeouts and Nagle buffering for long-lived SSE streams.
  req.setTimeout(0);
  res.setTimeout(0);
  req.socket?.setTimeout?.(0);
  req.socket?.setNoDelay?.(true);

  applySecurityHeaders(res);
  res.removeHeader("Content-Encoding");
  res.removeHeader("Content-Length");
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.setHeader("X-Request-Id", requestId);
  res.flushHeaders();

  const openedAtMs = Date.now();
  const safePath = sanitizeLoggedPath(pathname);
  const ipHash = hashRelayIdentifier("ip", clientIp);
  const closeListeners = new Set<() => void>();
  let closed = false;

  const writeChunk = (chunk: string): boolean => {
    if (closed) {
      return false;
    }
    if (res.writableEnded || res.destroyed) {
      cleanup("write_closed_socket", false, "close", true);
      return false;
    }
    try {
      res.write(chunk);
      return true;
    } catch {
      // benign-catch: broken client socket triggers stream cleanup
      cleanup("write_error", false, "close", true);
      return false;
    }
  };

  const registeredStream: RegisteredSseStream = {
    requestId,
    ipKey: clientIp,
    ipHash,
    path: safePath,
    res,
    write: writeChunk,
    closeDeadSocket: (reason: string) => {
      cleanup(reason, false, "close", true);
    },
    closeForShutdown: (reconnectFrame: string, reason: string) => {
      if (closed) {
        return;
      }
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.write(reconnectFrame);
        } catch {
          // benign-catch: best-effort reconnect event before ending socket
        }
      }
      cleanup(reason, true, "shutdown_close");
    },
  };

  const detachSocketListeners = (): void => {
    req.off("error", onStreamError);
    res.off("close", onDisconnect);
    res.off("error", onStreamError);
  };

  const cleanup = (
    reason: string,
    endResponse: boolean,
    logAction: "close" | "shutdown_close" = "close",
    isDeadSocket = false,
  ): void => {
    if (closed) {
      return;
    }
    closed = true;
    detachSocketListeners();
    options.streamRegistry.unregister(registeredStream);
    if (isDeadSocket) {
      options.streamRegistry.recordDeadSocketCleanup();
    }

    if (endResponse && !res.writableEnded && !res.destroyed) {
      try {
        res.end();
      } catch {
        // benign-catch: socket may already be closed during teardown
      }
    }

    for (const listener of [...closeListeners]) {
      try {
        listener();
      } catch {
        // benign-catch: isolate individual stream cleanup listeners
      }
    }
    closeListeners.clear();

    const durationMs = Math.max(0, Date.now() - openedAtMs);
    const level: ActiveLogLevel = "info";
    if (serverLogger.shouldEmit(level)) {
      serverLogger.emit({
        timestamp: new Date().toISOString(),
        level,
        severity: mapLogLevelToSeverity(level),
        message: `server.sse ${logAction} ${method} ${safePath} (${reason})`,
        event: "server.sse",
        requestId,
        method,
        path: safePath,
        action: logAction,
        ok: true,
        activeStreams: options.streamRegistry.activeCount,
        ipHash,
        durationMs,
        reason,
      });
    }
  };

  const onDisconnect = (): void => {
    cleanup("client_disconnect", false);
  };

  const onStreamError = (err: Error): void => {
    const { errorName, errorMessage } = sanitizeErrorMessage(err);
    const level: ActiveLogLevel = "warn";
    if (serverLogger.shouldEmit(level)) {
      serverLogger.emit({
        timestamp: new Date().toISOString(),
        level,
        severity: mapLogLevelToSeverity(level),
        message: `server.sse error ${method} ${safePath} (${errorName}${errorMessage ? `: ${errorMessage}` : ""})`,
        event: "server.sse",
        requestId,
        method,
        path: safePath,
        action: "error",
        ok: false,
        activeStreams: options.streamRegistry.activeCount,
        ipHash,
        errorName,
        errorMessage,
      });
    }
    cleanup("stream_error", false);
  };

  options.streamRegistry.register(registeredStream);
  req.on("error", onStreamError);
  res.on("close", onDisconnect);
  res.on("error", onStreamError);

  if (serverLogger.shouldEmit("info")) {
    serverLogger.emit({
      timestamp: new Date().toISOString(),
      level: "info",
      severity: mapLogLevelToSeverity("info"),
      message: `server.sse open ${method} ${safePath}`,
      event: "server.sse",
      requestId,
      method,
      path: safePath,
      action: "open",
      ok: true,
      activeStreams: options.streamRegistry.activeCount,
      ipHash,
    });
  }

  const streamContext: SseStreamContext = {
    req,
    res,
    requestId,
    pathname,
    searchParams,
    clientIp,
    write: writeChunk,
    sendEvent: (event, data, eventOptions) =>
      writeChunk(formatSseEventFrame(event, data, eventOptions)),
    sendComment: (comment) => writeChunk(`: ${sanitizeSseFieldLine(comment)}\n\n`),
    close: () => cleanup("handler_close", true),
    isClosed: () => closed || res.writableEnded || res.destroyed,
    onClose: (listener) => {
      if (closed) {
        listener();
        return;
      }
      closeListeners.add(listener);
    },
  };

  try {
    await handler(streamContext);
  } catch (err) {
    const { errorName, errorMessage } = sanitizeErrorMessage(err);
    if (serverLogger.shouldEmit("error")) {
      serverLogger.emit({
        timestamp: new Date().toISOString(),
        level: "error",
        severity: mapLogLevelToSeverity("error"),
        message: `server.sse error ${method} ${safePath} (${errorName}${errorMessage ? `: ${errorMessage}` : ""})`,
        event: "server.sse",
        requestId,
        method,
        path: safePath,
        action: "error",
        ok: false,
        activeStreams: options.streamRegistry.activeCount,
        ipHash,
        errorName,
        errorMessage,
      });
    }
    cleanup("handler_error", true);
  }
}

function sendApiNotFound(
  req: IncomingMessage,
  res: ServerResponse,
  requestId: string,
  pathname: string,
): void {
  const method = (req.method ?? "GET").toUpperCase();
  const level: ActiveLogLevel = "info";
  if (serverLogger.shouldEmit(level)) {
    const safePath = sanitizeLoggedPath(pathname);
    serverLogger.emit({
      timestamp: new Date().toISOString(),
      level,
      severity: mapLogLevelToSeverity(level),
      message: `server.request ${method} ${safePath} 404 NOT_FOUND`,
      event: "server.request",
      requestId,
      method,
      path: safePath,
      status: 404,
      ok: false,
      errorCode: "NOT_FOUND",
    });
  }

  applySecurityHeaders(res);
  res.statusCode = 404;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Request-Id", requestId);
  if (method === "HEAD") {
    res.end();
    return;
  }
  res.end(JSON.stringify({ ok: false, error: "NOT_FOUND" }));
}

function sendBadRequest(req: IncomingMessage, res: ServerResponse): void {
  applySecurityHeaders(res);
  res.statusCode = 400;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  if ((req.method ?? "GET").toUpperCase() === "HEAD") {
    res.end();
    return;
  }
  res.end("Bad Request");
}

function sendStaticFileNotFound(req: IncomingMessage, res: ServerResponse): void {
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

export function isPathWithinRoot(rootDir: string, candidatePath: string): boolean {
  const resolvedRoot = resolve(rootDir);
  const resolvedCandidate = resolve(candidatePath);
  const rootPrefix = resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`;
  return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(rootPrefix);
}

function isNonSpaAssetPath(pathname: string): boolean {
  return (
    pathname === "/assets" ||
    pathname.startsWith("/assets/") ||
    pathname in EXPLICIT_CRAWL_CONTENT_TYPES ||
    isServiceWorkerAsset(pathname) ||
    extname(pathname) !== ""
  );
}

function createWeakEtag(fileStat: StaticFileStat): string {
  return `W/"${fileStat.size.toString(16)}-${Math.trunc(fileStat.mtimeMs).toString(16)}"`;
}

function createContentWeakEtag(content: Buffer): string {
  const digest = createHash("sha256").update(content).digest("base64url").slice(0, 16);
  return `W/"${content.byteLength.toString(16)}-${digest}"`;
}

function stripWeakEtagPrefix(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith("W/") || trimmed.startsWith("w/") ? trimmed.slice(2).trim() : trimmed;
}

function matchesIfNoneMatch(headerValue: string, etag: string): boolean {
  const trimmed = headerValue.trim();
  if (trimmed === "*") {
    return true;
  }
  const target = stripWeakEtagPrefix(etag);
  return trimmed.split(",").some((candidate) => stripWeakEtagPrefix(candidate) === target);
}

function matchesRequestIfNoneMatch(req: IncomingMessage, etag: string): boolean {
  const ifNoneMatch = req.headers["if-none-match"];
  if (typeof ifNoneMatch === "string" && ifNoneMatch.trim().length > 0) {
    return matchesIfNoneMatch(ifNoneMatch, etag);
  }
  if (Array.isArray(ifNoneMatch) && ifNoneMatch.length > 0) {
    return matchesIfNoneMatch(ifNoneMatch.join(","), etag);
  }
  return false;
}

function isNotModified(req: IncomingMessage, etag: string, mtimeMs: number): boolean {
  const ifNoneMatch = req.headers["if-none-match"];
  if (
    (typeof ifNoneMatch === "string" && ifNoneMatch.trim().length > 0) ||
    (Array.isArray(ifNoneMatch) && ifNoneMatch.length > 0)
  ) {
    return matchesRequestIfNoneMatch(req, etag);
  }

  const ifModifiedSince = req.headers["if-modified-since"];
  if (typeof ifModifiedSince === "string" && ifModifiedSince.trim().length > 0) {
    const sinceMs = Date.parse(ifModifiedSince);
    if (!Number.isNaN(sinceMs)) {
      const fileMtimeSecMs = Math.floor(mtimeMs / 1000) * 1000;
      return fileMtimeSecMs <= sinceMs;
    }
  }

  return false;
}

function getCacheControlForStaticFile(pathname: string, ext: string): string {
  if (pathname.startsWith("/assets/")) {
    return "public, max-age=31536000, immutable";
  }
  if (isServiceWorkerAsset(pathname) || pathname === "/offline-pack.json" || ext === ".html") {
    return "no-cache";
  }
  if (ROOT_IMAGE_ASSETS.has(pathname) || isScreenshotImageAsset(pathname)) {
    return ROOT_IMAGE_CACHE_CONTROL;
  }
  if (
    pathname === "/manifest.webmanifest" ||
    pathname === "/manifest.en.webmanifest" ||
    pathname in EXPLICIT_CRAWL_CONTENT_TYPES
  ) {
    return "public, max-age=3600";
  }
  return "public, max-age=3600";
}

type ReadFileFn = (filePath: string) => Promise<Buffer>;

async function serveFile(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  pathname: string,
  cache: StaticAssetCache,
  statFn: AppServerFsOps["stat"],
  readFileFn: ReadFileFn,
  isHead = false,
  existingStat?: StaticFileStat,
): Promise<void> {
  const ext = extname(filePath).toLowerCase();
  const contentType =
    EXPLICIT_CRAWL_CONTENT_TYPES[pathname] ?? MIME_TYPES[ext] ?? "application/octet-stream";
  const compressible = isCompressibleExtension(ext);

  let entry = cache.get(filePath);
  let etag: string;
  let lastModified: string;
  let mtimeMs: number;
  let rawSize: number;

  if (entry) {
    etag = entry.etag;
    lastModified = entry.lastModified;
    mtimeMs = entry.mtimeMs;
    rawSize = entry.raw.byteLength;
  } else {
    const fileStat = existingStat ?? (await statFn(filePath));
    etag = createWeakEtag(fileStat);
    lastModified = fileStat.mtime.toUTCString();
    mtimeMs = fileStat.mtimeMs;
    rawSize = fileStat.size;
  }

  applySecurityHeaders(res);
  res.setHeader("Cache-Control", getCacheControlForStaticFile(pathname, ext));
  res.setHeader("ETag", etag);
  res.setHeader("Last-Modified", lastModified);
  if (compressible) {
    appendVaryAcceptEncoding(res);
  }

  if (isNotModified(req, etag, mtimeMs)) {
    res.statusCode = 304;
    res.end();
    return;
  }

  res.setHeader("Content-Type", contentType);

  if (isHead && !entry) {
    res.setHeader("Content-Length", String(rawSize));
    res.statusCode = 200;
    res.end();
    return;
  }

  if (!entry) {
    const data = await readFileFn(filePath);
    entry = cache.set(filePath, data, compressible, { etag, lastModified, mtimeMs });
  }

  let body: Buffer = entry.raw;
  if (entry.compressible) {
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

interface AppServerFsOps {
  readonly stat: (filePath: string) => Promise<StaticFileStat>;
  readonly readFile: ReadFileFn;
  readonly access?: (filePath: string, mode?: number) => Promise<void>;
}

export interface AppServerOptions {
  readonly distDir?: string;
  readonly staticCacheMaxBytes?: number;
  readonly staticCache?: StaticAssetCache;
  readonly socialPreviewCacheMaxBytes?: number;
  readonly socialPreviewCache?: StaticAssetCache;
  readonly apiCompressionThresholdBytes?: number;
  readonly fsOps?: AppServerFsOps;
  readonly readFile?: ReadFileFn;
  readonly isDraining?: () => boolean;
  readonly checkIndexHtmlReadable?: () => Promise<boolean> | boolean;
  readonly indexHtmlCheckCacheMs?: number;
  readonly roomStreamOptions?: RoomStreamManagerOptions;
  readonly sseStreamRegistry?: SseStreamRegistry;
  readonly sseRoutes?: Readonly<Record<string, SseRouteHandler>>;
}

const serverStreamManagers = new WeakMap<Server, RoomStreamManager>();

export function createAppServer(options?: AppServerOptions): Server {
  const staticRoot = resolve(options?.distDir ?? DIST_DIR);
  const roomStreamManager = new RoomStreamManager(options?.roomStreamOptions);
  const staticCache =
    options?.staticCache ??
    new StaticAssetCache(options?.staticCacheMaxBytes ?? DEFAULT_STATIC_CACHE_MAX_BYTES);
  const socialPreviewCache =
    options?.socialPreviewCache ??
    new StaticAssetCache(
      options?.socialPreviewCacheMaxBytes ?? DEFAULT_SOCIAL_PREVIEW_CACHE_MAX_BYTES,
    );
  const apiCompressionThresholdBytes =
    options?.apiCompressionThresholdBytes ?? DEFAULT_API_COMPRESSION_THRESHOLD_BYTES;
  const statFn = options?.fsOps?.stat ?? stat;
  const readFileFn: ReadFileFn = options?.fsOps?.readFile ?? options?.readFile ?? readFile;
  const accessFn = options?.fsOps?.access ?? access;
  const isDrainingFn = options?.isDraining ?? (() => false);
  const sseStreamRegistry = options?.sseStreamRegistry ?? new SseStreamRegistry();
  const sseRoutes = options?.sseRoutes;
  const indexHtmlPath = join(staticRoot, "index.html");
  const indexHtmlCheckCacheMs = Math.max(0, options?.indexHtmlCheckCacheMs ?? 0);
  let cachedIndexHtmlCheck: { readonly readable: boolean; readonly checkedAtMs: number } | null =
    null;
  let indexHtmlCheckPending: Promise<boolean> | null = null;
  let cachedCompiledTemplate: CompiledSocialPreviewTemplate | null = null;
  let compiledTemplatePending: Promise<CompiledSocialPreviewTemplate> | null = null;

  async function checkIndexHtmlReadable(): Promise<boolean> {
    if (options?.checkIndexHtmlReadable) {
      try {
        return Boolean(await options.checkIndexHtmlReadable());
      } catch {
        // benign-catch: readiness check failure treats dist/index.html as unreadable
        return false;
      }
    }

    if (
      indexHtmlCheckCacheMs > 0 &&
      cachedIndexHtmlCheck !== null &&
      Date.now() - cachedIndexHtmlCheck.checkedAtMs < indexHtmlCheckCacheMs
    ) {
      return cachedIndexHtmlCheck.readable;
    }

    if (indexHtmlCheckPending !== null) {
      return indexHtmlCheckPending;
    }

    const checkPromise = (async (): Promise<boolean> => {
      try {
        const info = await statFn(indexHtmlPath);
        if (!info.isFile()) {
          return false;
        }
        await accessFn(indexHtmlPath, fsConstants.R_OK);
        return true;
      } catch {
        // benign-catch: missing or unreadable dist/index.html reports not ready
        return false;
      }
    })();

    indexHtmlCheckPending = checkPromise;
    try {
      const readable = await checkPromise;
      if (indexHtmlCheckCacheMs > 0) {
        cachedIndexHtmlCheck = { readable, checkedAtMs: Date.now() };
      }
      return readable;
    } finally {
      indexHtmlCheckPending = null;
    }
  }

  async function loadCompiledIndexHtmlTemplate(): Promise<CompiledSocialPreviewTemplate> {
    if (cachedCompiledTemplate !== null) {
      return cachedCompiledTemplate;
    }
    if (compiledTemplatePending !== null) {
      return compiledTemplatePending;
    }

    const loadPromise = (async (): Promise<CompiledSocialPreviewTemplate> => {
      const cachedEntry = staticCache.get(indexHtmlPath);
      const content = cachedEntry
        ? cachedEntry.raw.toString("utf8")
        : (await readFileFn(indexHtmlPath)).toString("utf8");
      const compiled = compileSocialPreviewTemplate(content);
      cachedCompiledTemplate = compiled;
      return compiled;
    })();

    compiledTemplatePending = loadPromise;
    try {
      return await loadPromise;
    } finally {
      compiledTemplatePending = null;
    }
  }

  async function serveIndexHtml(
    req: IncomingMessage,
    res: ServerResponse,
    searchParams: URLSearchParams,
    isHead: boolean,
  ): Promise<void> {
    if (searchParams.entries().next().done) {
      await serveFile(
        req,
        res,
        indexHtmlPath,
        "/index.html",
        staticCache,
        statFn,
        readFileFn,
        isHead,
      );
      return;
    }

    const parsed = parseSocialQuery(searchParams);
    if (!hasDynamicSocialQuery(parsed)) {
      await serveFile(
        req,
        res,
        indexHtmlPath,
        "/index.html",
        staticCache,
        statFn,
        readFileFn,
        isHead,
      );
      return;
    }

    const compiledTemplate = await loadCompiledIndexHtmlTemplate();
    const cacheKey = buildSocialPreviewCacheKey(parsed, compiledTemplate.canonicalOrigin);
    if (cacheKey === null) {
      await serveFile(
        req,
        res,
        indexHtmlPath,
        "/index.html",
        staticCache,
        statFn,
        readFileFn,
        isHead,
      );
      return;
    }

    let entry = socialPreviewCache.get(cacheKey);
    if (!entry) {
      const html = renderSocialPreviewTemplate(compiledTemplate, parsed);
      const raw = Buffer.from(html, "utf8");
      const etag = createContentWeakEtag(raw);
      entry = socialPreviewCache.set(cacheKey, raw, true, {
        etag,
        lastModified: "",
        mtimeMs: 0,
      });
    }

    applySecurityHeaders(res);
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("ETag", entry.etag);
    appendVaryAcceptEncoding(res);

    if (matchesRequestIfNoneMatch(req, entry.etag)) {
      res.statusCode = 304;
      res.end();
      return;
    }

    res.setHeader("Content-Type", "text/html; charset=utf-8");

    let body: Buffer = entry.raw;
    const encoding = negotiateEncoding(req.headers["accept-encoding"]);
    if (encoding !== null) {
      const compressed = await socialPreviewCache.getCompressedVariant(cacheKey, entry, encoding);
      if (compressed !== null) {
        res.setHeader("Content-Encoding", encoding);
        body = compressed;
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

  const server = createServer((req, res) => {
    const traceContext = parseCloudTraceContext(req.headers["x-cloud-trace-context"]);
    return runWithTraceContext(traceContext, async () => {
      const requestId = resolveRequestId(
        undefined,
        extractIncomingRequestId(req.headers["x-request-id"]),
      );
      let rawLoggedPath: string | undefined = req.url;

      try {
        let pathname: string;
        let searchParams: URLSearchParams;
        try {
          const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
          pathname = decodeURIComponent(url.pathname);
          rawLoggedPath = pathname;
          searchParams = url.searchParams;
        } catch {
          // benign-catch: malformed request URL or percent-encoding returns HTTP 400
          sendBadRequest(req, res);
          return;
        }

        if (pathname.includes("\0")) {
          sendBadRequest(req, res);
          return;
        }

        if (pathname === "/api/health") {
          await handleWebApiHandler(
            req,
            res,
            "/api/health",
            requestId,
            (webReq) =>
              handleHealthRequest(webReq, {
                requestId,
                getSseMetrics: () => sseStreamRegistry.getMetricsSnapshot(),
              }),
            {
              allowedMethods: ["GET", "HEAD"],
              maxBodyBytes: 0,
            },
          );
          return;
        }

        if (pathname === "/api/ready") {
          await handleWebApiHandler(
            req,
            res,
            "/api/ready",
            requestId,
            async (webReq) => {
              const indexHtmlReadable = await checkIndexHtmlReadable();
              return await handleReadyRequest(webReq, {
                requestId,
                isDraining: isDrainingFn,
                isIndexHtmlReadable: () => indexHtmlReadable,
                getSseMetrics: () => sseStreamRegistry.getMetricsSnapshot(),
              });
            },
            {
              allowedMethods: ["GET", "HEAD"],
              maxBodyBytes: 0,
            },
          );
          return;
        }

        if (pathname === "/api/room") {
          await handleDirectJsonApiHandler(
            req,
            res,
            "/api/room",
            requestId,
            (reqMethod, reqHeaders, reqBody) =>
              handleRoomBufferRequest(reqMethod, reqHeaders, reqBody, {
                ip: req.socket.remoteAddress ?? undefined,
                requestId,
              }),
            {
              allowedMethods: ["POST"],
              maxBodyBytes: MAX_REQUEST_BODY_BYTES,
              compress: true,
              compressThresholdBytes: apiCompressionThresholdBytes,
            },
          );
          return;
        }

        if (sseRoutes && Object.hasOwn(sseRoutes, pathname)) {
          const sseHandler = sseRoutes[pathname];
          if (sseHandler) {
            await handleSseStreamRoute(req, res, pathname, searchParams, requestId, sseHandler, {
              isDraining: isDrainingFn,
              streamRegistry: sseStreamRegistry,
            });
            return;
          }
        }

        if (pathname === "/api/room/stream") {
          const method = (req.method ?? "GET").toUpperCase();
          if (method !== "POST") {
            sendEarlyApiRejection(
              req,
              res,
              405,
              "METHOD_NOT_ALLOWED",
              requestId,
              "/api/room/stream",
              { Allow: "POST" },
            );
            return;
          }
          let bodyBuffer: Buffer | undefined;
          try {
            bodyBuffer = await readRequestBody(req, MAX_STREAM_REQUEST_BODY_BYTES);
          } catch (err) {
            if (err instanceof BodyTooLargeError) {
              sendEarlyApiRejection(
                req,
                res,
                413,
                "PAYLOAD_TOO_LARGE",
                requestId,
                "/api/room/stream",
              );
              return;
            }
            throw err;
          }
          await roomStreamManager.handleStreamRequest({
            req,
            res,
            bodyBuffer,
            requestId,
            isDraining: isDrainingFn,
            applySecurityHeaders,
          });
          return;
        }

        if (pathname === "/api/rum") {
          await handleWebApiHandler(
            req,
            res,
            "/api/rum",
            requestId,
            (webReq) =>
              handleRumRequest(webReq, { ip: req.socket.remoteAddress ?? undefined, requestId }),
            { allowedMethods: ["POST"], maxBodyBytes: MAX_RUM_BODY_BYTES },
          );
          return;
        }

        if (pathname === "/api/telemetry") {
          await handleWebApiHandler(
            req,
            res,
            "/api/telemetry",
            requestId,
            (webReq) =>
              handleTelemetryRequest(webReq, {
                ip: req.socket.remoteAddress ?? undefined,
                requestId,
              }),
            { allowedMethods: ["POST"], maxBodyBytes: MAX_TELEMETRY_BODY_BYTES },
          );
          return;
        }

        if (pathname === "/api" || pathname.startsWith("/api/")) {
          sendApiNotFound(req, res, requestId, pathname);
          return;
        }

        if (pathname.toLowerCase().endsWith(".map")) {
          sendStaticFileNotFound(req, res);
          return;
        }

        if (req.method !== "GET" && req.method !== "HEAD") {
          applySecurityHeaders(res);
          res.statusCode = 405;
          res.end("Method Not Allowed");
          return;
        }

        const isHead = req.method === "HEAD";

        if (pathname === "/index.html") {
          await serveIndexHtml(req, res, searchParams, isHead);
          return;
        }

        const safeRelPath = normalize(pathname)
          .replace(/^(\.\.[/\\])+/, "")
          .replace(/^[/\\]+/, "");
        const candidatePath = resolve(staticRoot, safeRelPath);

        if (safeRelPath.length > 0 && isPathWithinRoot(staticRoot, candidatePath)) {
          if (staticCache.get(candidatePath) !== undefined) {
            await serveFile(
              req,
              res,
              candidatePath,
              pathname,
              staticCache,
              statFn,
              readFileFn,
              isHead,
            );
            return;
          }
          let info: StaticFileStat | null = null;
          try {
            info = await statFn(candidatePath);
          } catch {
            // benign-catch: missing static asset falls through to 404 for asset paths or SPA index.html fallback
          }
          if (info?.isFile()) {
            await serveFile(
              req,
              res,
              candidatePath,
              pathname,
              staticCache,
              statFn,
              readFileFn,
              isHead,
              info,
            );
            return;
          }
        }

        if (isNonSpaAssetPath(pathname)) {
          sendStaticFileNotFound(req, res);
          return;
        }

        await serveIndexHtml(req, res, searchParams, isHead);
      } catch (err) {
        const method = (req.method ?? "GET").toUpperCase();
        const level: ActiveLogLevel = "error";
        if (serverLogger.shouldEmit(level)) {
          const loggedPath = sanitizeLoggedPath(rawLoggedPath);
          const { errorName, errorMessage } = sanitizeErrorMessage(err);
          serverLogger.emit({
            timestamp: new Date().toISOString(),
            level,
            severity: mapLogLevelToSeverity(level),
            message: `server.error ${method} ${loggedPath} 500 INTERNAL_SERVER_ERROR (${errorName}${errorMessage ? `: ${errorMessage}` : ""})`,
            event: "server.error",
            requestId,
            method,
            path: loggedPath,
            status: 500,
            ok: false,
            errorCode: "INTERNAL_SERVER_ERROR",
            errorName,
            errorMessage,
          });
        }
        if (!res.headersSent && !res.writableEnded) {
          res.removeHeader("ETag");
          res.removeHeader("Last-Modified");
          res.removeHeader("Content-Encoding");
          res.removeHeader("Content-Length");
          applySecurityHeaders(res);
          res.statusCode = 500;
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.setHeader("Cache-Control", "no-store");
          res.setHeader("X-Request-Id", requestId);
          res.end(JSON.stringify({ ok: false, error: "INTERNAL_SERVER_ERROR" }));
        } else if (!res.writableEnded) {
          res.end();
        }
      }
    });
  });

  serverStreamManagers.set(server, roomStreamManager);
  server.on("close", () => {
    roomStreamManager.closeAll();
  });
  serverStreamRegistries.set(server, sseStreamRegistry);
  return server;
}

interface ProcessSignalTarget {
  on(event: "SIGTERM" | "SIGINT", listener: () => void): unknown;
  on(event: "uncaughtException", listener: (err: Error) => void): unknown;
  on(event: "unhandledRejection", listener: (reason: unknown) => void): unknown;
  off(event: "SIGTERM" | "SIGINT", listener: () => void): unknown;
  off(event: "uncaughtException", listener: (err: Error) => void): unknown;
  off(event: "unhandledRejection", listener: (reason: unknown) => void): unknown;
}

interface ServerLifecycleOptions {
  readonly processTarget?: ProcessSignalTarget;
  readonly shutdownTimeoutMs?: number;
  readonly exit?: (code: number) => void;
  readonly onDrainingChange?: (draining: boolean) => void;
  readonly sseStreamRegistry?: SseStreamRegistry;
}

interface ServerLifecycleController {
  isDraining(): boolean;
  shutdown(reason: string, exitCode?: number): Promise<void>;
  dispose(): void;
}

export function logServerStartup(port: number, host = "0.0.0.0"): void {
  const level: ActiveLogLevel = "info";
  serverLogger.emit({
    timestamp: new Date().toISOString(),
    level,
    severity: mapLogLevelToSeverity(level),
    message: `server.startup listening on http://${host}:${port}`,
    event: "server.startup",
    ok: true,
    host,
    port,
  });
  checkRelayHashSaltConfiguration();
}

export function registerServerLifecycle(
  server: Server,
  options?: ServerLifecycleOptions,
): ServerLifecycleController {
  const processTarget: ProcessSignalTarget = options?.processTarget ?? process;
  const shutdownTimeoutMs = Math.max(1, options?.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS);
  const exitFn = options?.exit ?? ((code: number) => process.exit(code));
  const onDrainingChange = options?.onDrainingChange;
  const activeStreamRegistry = options?.sseStreamRegistry ?? serverStreamRegistries.get(server);

  let draining = false;
  let shutdownPromise: Promise<void> | null = null;

  function setDraining(next: boolean): void {
    if (draining === next) return;
    draining = next;
    onDrainingChange?.(next);
  }

  function shutdown(reason: string, exitCode = 0): Promise<void> {
    if (shutdownPromise !== null) {
      return shutdownPromise;
    }

    setDraining(true);
    serverStreamManagers.get(server)?.closeAll();
    const signal = reason === "SIGTERM" || reason === "SIGINT" ? reason : undefined;
    const startLevel: ActiveLogLevel = exitCode === 0 ? "info" : "error";
    serverLogger.emit({
      timestamp: new Date().toISOString(),
      level: startLevel,
      severity: mapLogLevelToSeverity(startLevel),
      message: `server.shutdown initiated (${reason})`,
      event: "server.shutdown",
      ok: exitCode === 0,
      signal,
      reason,
      draining: true,
      exitCode,
    });

    shutdownPromise = new Promise<void>((resolveShutdown) => {
      let finished = false;
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      let closedStreams = 0;

      const finalize = (finalExitCode: number, timedOut: boolean, closeErr?: Error): void => {
        if (finished) return;
        finished = true;
        if (timeoutHandle !== null) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }

        if (closeErr) {
          const { errorName, errorMessage } = sanitizeErrorMessage(closeErr);
          serverLogger.emit({
            timestamp: new Date().toISOString(),
            level: "error",
            severity: mapLogLevelToSeverity("error"),
            message: `server.shutdown close failed (${reason}): ${errorName}${errorMessage ? `: ${errorMessage}` : ""}`,
            event: "server.shutdown",
            ok: false,
            signal,
            reason,
            draining: true,
            exitCode: finalExitCode,
            timedOut,
            closedStreams,
            errorName,
            errorMessage,
          });
        } else if (timedOut) {
          serverLogger.emit({
            timestamp: new Date().toISOString(),
            level: "warn",
            severity: mapLogLevelToSeverity("warn"),
            message: `server.shutdown timed out after ${shutdownTimeoutMs}ms (${reason}); forcing exit`,
            event: "server.shutdown",
            ok: false,
            signal,
            reason,
            draining: true,
            exitCode: finalExitCode,
            timedOut: true,
            closedStreams,
          });
        } else {
          serverLogger.emit({
            timestamp: new Date().toISOString(),
            level: "info",
            severity: mapLogLevelToSeverity("info"),
            message: `server.shutdown completed cleanly (${reason})`,
            event: "server.shutdown",
            ok: finalExitCode === 0,
            signal,
            reason,
            draining: true,
            exitCode: finalExitCode,
            timedOut: false,
            closedStreams,
          });
        }

        exitFn(finalExitCode);
        resolveShutdown();
      };

      const closeStoreAndFinalize = (finalExitCode: number, closeErr?: Error): void => {
        void closeRelayStore().then(
          () => {
            finalize(finalExitCode, false, closeErr);
          },
          (storeCloseErr: unknown) => {
            const normalizedErr =
              closeErr ??
              (storeCloseErr instanceof Error ? storeCloseErr : new Error(String(storeCloseErr)));
            finalize(1, false, normalizedErr);
          },
        );
      };

      if (!server.listening) {
        closedStreams = activeStreamRegistry?.closeAllForShutdown(reason) ?? 0;
        closeStoreAndFinalize(exitCode);
        return;
      }

      timeoutHandle = setTimeout(() => {
        server.closeAllConnections?.();
        finalize(exitCode === 0 ? 1 : exitCode, true);
      }, shutdownTimeoutMs);
      timeoutHandle.unref?.();

      server.close((closeErr) => {
        closeStoreAndFinalize(closeErr ? 1 : exitCode, closeErr ?? undefined);
      });
      closedStreams = activeStreamRegistry?.closeAllForShutdown(reason) ?? 0;
      server.closeIdleConnections?.();
    });

    return shutdownPromise;
  }

  const onSigterm = (): void => {
    void shutdown("SIGTERM", 0);
  };

  const onSigint = (): void => {
    void shutdown("SIGINT", 0);
  };

  const onServerError = (err: Error): void => {
    const { errorName, errorMessage } = sanitizeErrorMessage(err);
    serverLogger.emit({
      timestamp: new Date().toISOString(),
      level: "error",
      severity: mapLogLevelToSeverity("error"),
      message: `server.error listener fault (${errorName}${errorMessage ? `: ${errorMessage}` : ""})`,
      event: "server.error",
      ok: false,
      reason: "server.error",
      errorName,
      errorMessage,
    });
    void shutdown("server.error", 1);
  };

  const onUncaughtException = (err: Error): void => {
    const { errorName, errorMessage } = sanitizeErrorMessage(err);
    serverLogger.emit({
      timestamp: new Date().toISOString(),
      level: "error",
      severity: mapLogLevelToSeverity("error"),
      message: `server.uncaught_exception (${errorName}${errorMessage ? `: ${errorMessage}` : ""})`,
      event: "server.uncaught_exception",
      ok: false,
      reason: "uncaughtException",
      errorName,
      errorMessage,
    });
    void shutdown("uncaughtException", 1);
  };

  const onUnhandledRejection = (reason: unknown): void => {
    const { errorName, errorMessage } = sanitizeErrorMessage(reason);
    serverLogger.emit({
      timestamp: new Date().toISOString(),
      level: "error",
      severity: mapLogLevelToSeverity("error"),
      message: `server.unhandled_rejection (${errorName}${errorMessage ? `: ${errorMessage}` : ""})`,
      event: "server.unhandled_rejection",
      ok: false,
      reason: "unhandledRejection",
      errorName,
      errorMessage,
    });
    void shutdown("unhandledRejection", 1);
  };

  processTarget.on("SIGTERM", onSigterm);
  processTarget.on("SIGINT", onSigint);
  processTarget.on("uncaughtException", onUncaughtException);
  processTarget.on("unhandledRejection", onUnhandledRejection);
  server.on("error", onServerError);

  return {
    isDraining: () => draining,
    shutdown,
    dispose: () => {
      processTarget.off("SIGTERM", onSigterm);
      processTarget.off("SIGINT", onSigint);
      processTarget.off("uncaughtException", onUncaughtException);
      processTarget.off("unhandledRejection", onUnhandledRejection);
      server.off("error", onServerError);
    },
  };
}

const isMainModule =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  let draining = false;
  const sseStreamRegistry = new SseStreamRegistry();
  const server = createAppServer({
    isDraining: () => draining,
    indexHtmlCheckCacheMs: DEFAULT_INDEX_HTML_CHECK_CACHE_MS,
    sseStreamRegistry,
  });
  registerServerLifecycle(server, {
    sseStreamRegistry,
    onDrainingChange: (nextDraining) => {
      draining = nextDraining;
    },
  });
  server.listen(PORT, "0.0.0.0", () => {
    logServerStartup(PORT, "0.0.0.0");
  });
}
