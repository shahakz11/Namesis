import type { Stats } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import handleHealthRequest from "./health.js";
import handleRoomRequest from "./room.js";
import handleRumRequest, { MAX_RUM_BODY_BYTES } from "./rum.js";
import handleTelemetryRequest, { MAX_TELEMETRY_BODY_BYTES } from "./telemetry.js";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const DIST_DIR = resolve(__dirname, "..", "dist");
const PORT = Number(process.env["PORT"]) || 8080;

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
]);

const SCREENSHOT_IMAGE_PATTERN = /^\/screenshots\/[^/]+\.(?:png|jpe?g|webp)$/i;

const SERVICE_WORKER_ASSET_PATTERN = /^\/(?:sw\.js|workbox(?:-[^/]+)?\.js)$/;

function isScreenshotImageAsset(pathname: string): boolean {
  return SCREENSHOT_IMAGE_PATTERN.test(pathname);
}

function isServiceWorkerAsset(pathname: string): boolean {
  return SERVICE_WORKER_ASSET_PATTERN.test(pathname);
}

function applySecurityHeaders(res: ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
}

class BodyTooLargeError extends Error {
  constructor() {
    super("PAYLOAD_TOO_LARGE");
    this.name = "BodyTooLargeError";
  }
}

async function readRequestBody(req: IncomingMessage, maxBytes?: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    totalBytes += buf.byteLength;
    if (maxBytes !== undefined && totalBytes > maxBytes) {
      throw new BodyTooLargeError();
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function handleWebApiHandler(
  req: IncomingMessage,
  res: ServerResponse,
  defaultPath: string,
  handler: (webReq: Request) => Response | Promise<Response>,
  options?: { readonly maxBodyBytes?: number },
): Promise<void> {
  const method = req.method ?? "GET";
  let bodyBuffer: Buffer | undefined;
  if (method !== "GET" && method !== "HEAD") {
    try {
      bodyBuffer = await readRequestBody(req, options?.maxBodyBytes);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        applySecurityHeaders(res);
        res.statusCode = 413;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        res.end(JSON.stringify({ ok: false, error: "PAYLOAD_TOO_LARGE" }));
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

  if (method.toUpperCase() === "HEAD") {
    res.end();
    return;
  }

  const responseBuffer = Buffer.from(await webRes.arrayBuffer());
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

function createWeakEtag(fileStat: Stats): string {
  return `W/"${fileStat.size.toString(16)}-${Math.trunc(fileStat.mtimeMs).toString(16)}"`;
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

function isNotModified(req: IncomingMessage, etag: string, fileStat: Stats): boolean {
  const ifNoneMatch = req.headers["if-none-match"];
  if (typeof ifNoneMatch === "string" && ifNoneMatch.trim().length > 0) {
    return matchesIfNoneMatch(ifNoneMatch, etag);
  }
  if (Array.isArray(ifNoneMatch) && ifNoneMatch.length > 0) {
    return matchesIfNoneMatch(ifNoneMatch.join(","), etag);
  }

  const ifModifiedSince = req.headers["if-modified-since"];
  if (typeof ifModifiedSince === "string" && ifModifiedSince.trim().length > 0) {
    const sinceMs = Date.parse(ifModifiedSince);
    if (!Number.isNaN(sinceMs)) {
      const fileMtimeSecMs = Math.floor(fileStat.mtimeMs / 1000) * 1000;
      return fileMtimeSecMs <= sinceMs;
    }
  }

  return false;
}

function getCacheControlForStaticFile(pathname: string, ext: string): string {
  if (pathname.startsWith("/assets/")) {
    return "public, max-age=31536000, immutable";
  }
  if (isServiceWorkerAsset(pathname) || ext === ".html") {
    return "no-cache";
  }
  if (ROOT_IMAGE_ASSETS.has(pathname) || isScreenshotImageAsset(pathname)) {
    return ROOT_IMAGE_CACHE_CONTROL;
  }
  if (pathname === "/manifest.webmanifest" || pathname in EXPLICIT_CRAWL_CONTENT_TYPES) {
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
  isHead = false,
  existingStat?: Stats,
  readFileFn: ReadFileFn = readFile,
): Promise<void> {
  const fileStat = existingStat ?? (await stat(filePath));
  const ext = extname(filePath).toLowerCase();
  const contentType =
    EXPLICIT_CRAWL_CONTENT_TYPES[pathname] ?? MIME_TYPES[ext] ?? "application/octet-stream";
  const etag = createWeakEtag(fileStat);
  const lastModified = fileStat.mtime.toUTCString();

  applySecurityHeaders(res);
  res.setHeader("Cache-Control", getCacheControlForStaticFile(pathname, ext));
  res.setHeader("ETag", etag);
  res.setHeader("Last-Modified", lastModified);

  if (isNotModified(req, etag, fileStat)) {
    res.statusCode = 304;
    res.end();
    return;
  }

  res.setHeader("Content-Type", contentType);
  res.setHeader("Content-Length", String(fileStat.size));
  res.statusCode = 200;

  if (isHead) {
    res.end();
    return;
  }

  const data = await readFileFn(filePath);
  res.end(data);
}

export interface AppServerOptions {
  readonly distDir?: string;
  readonly readFile?: ReadFileFn;
}

export function createAppServer(options?: AppServerOptions): Server {
  const staticRoot = resolve(options?.distDir ?? DIST_DIR);
  const readFileFn: ReadFileFn = options?.readFile ?? readFile;

  return createServer(async (req, res) => {
    try {
      let pathname: string;
      try {
        const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
        pathname = decodeURIComponent(url.pathname);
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
        await handleWebApiHandler(req, res, "/api/health", handleHealthRequest);
        return;
      }

      if (pathname === "/api/room") {
        await handleWebApiHandler(req, res, "/api/room", handleRoomRequest);
        return;
      }

      if (pathname === "/api/rum") {
        await handleWebApiHandler(
          req,
          res,
          "/api/rum",
          (webReq) => handleRumRequest(webReq, { ip: req.socket.remoteAddress ?? undefined }),
          { maxBodyBytes: MAX_RUM_BODY_BYTES },
        );
        return;
      }

      if (pathname === "/api/telemetry") {
        await handleWebApiHandler(
          req,
          res,
          "/api/telemetry",
          (webReq) => handleTelemetryRequest(webReq, { ip: req.socket.remoteAddress ?? undefined }),
          { maxBodyBytes: MAX_TELEMETRY_BODY_BYTES },
        );
        return;
      }

      if (pathname === "/api" || pathname.startsWith("/api/")) {
        sendApiNotFound(req, res);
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
      const safeRelPath = normalize(pathname)
        .replace(/^(\.\.[/\\])+/, "")
        .replace(/^[/\\]+/, "");
      const candidatePath = resolve(staticRoot, safeRelPath);

      if (isPathWithinRoot(staticRoot, candidatePath)) {
        try {
          const info = await stat(candidatePath);
          if (info.isFile()) {
            await serveFile(req, res, candidatePath, pathname, isHead, info, readFileFn);
            return;
          }
        } catch {
          // benign-catch: missing static asset falls through to 404 for asset paths or SPA index.html fallback
        }
      }

      if (isNonSpaAssetPath(pathname)) {
        sendStaticFileNotFound(req, res);
        return;
      }

      await serveFile(
        req,
        res,
        join(staticRoot, "index.html"),
        "/index.html",
        isHead,
        undefined,
        readFileFn,
      );
    } catch (err) {
      console.error("Server error:", err);
      applySecurityHeaders(res);
      res.statusCode = 500;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ ok: false, error: "INTERNAL_SERVER_ERROR" }));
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
