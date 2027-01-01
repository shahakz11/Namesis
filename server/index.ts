import { access, readFile, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  applySecurityHeaders,
  BodyTooLargeError,
  DEFAULT_API_COMPRESSION_THRESHOLD_BYTES,
  DEFAULT_MAX_BODY_BYTES,
  handleDirectJsonApiHandler,
  handleSseStreamRoute,
  handleWebApiHandler,
  readRequestBody,
  type SseRouteHandler,
  type SseStreamContext,
  SseStreamRegistry,
  sendApiNotFound,
  sendBadRequest,
  sendEarlyApiRejection,
  sendStaticFileNotFound,
} from "./apiAdapters.js";
import handleHealthRequest, { handleReadyRequest } from "./health.js";
import {
  attachServerStreamResources,
  logServerStartup,
  registerServerLifecycle,
} from "./lifecycle.js";
import {
  type ActiveLogLevel,
  mapLogLevelToSeverity,
  parseCloudTraceContext,
  runWithTraceContext,
} from "./logger.js";
import { resolveRequestId, sanitizeErrorMessage } from "./relayLogger.js";
import { handleRoomBufferRequest, MAX_REQUEST_BODY_BYTES } from "./room.js";
import {
  MAX_STREAM_REQUEST_BODY_BYTES,
  RoomStreamManager,
  type RoomStreamManagerOptions,
} from "./roomStream.js";
import handleRumRequest, { MAX_RUM_BODY_BYTES } from "./rum.js";
import {
  extractIncomingRequestId,
  type ServerLogRecord,
  sanitizeLoggedPath,
  serverLogger,
  setServerLogLevelForTests,
  setServerLogSinkForTests,
} from "./serverLogger.js";
import {
  BROTLI_QUALITY,
  compressBuffer,
  DEFAULT_SOCIAL_PREVIEW_CACHE_MAX_BYTES,
  DEFAULT_STATIC_CACHE_MAX_BYTES,
  DYNAMIC_BROTLI_QUALITY,
  DYNAMIC_GZIP_LEVEL,
  GZIP_LEVEL,
  isCompressibleContentType,
  negotiateEncoding,
  StaticAssetCache,
} from "./staticCache.js";
import {
  type AppServerFsOps,
  createIndexHtmlHandler,
  createIndexHtmlReadabilityChecker,
  isNonSpaAssetPath,
  isPathWithinRoot,
  type ReadFileFn,
  type StaticFileStat,
  serveFile,
} from "./staticFiles.js";
import handleTelemetryRequest, { MAX_TELEMETRY_BODY_BYTES } from "./telemetry.js";

export {
  BROTLI_QUALITY,
  compressBuffer,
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
};

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const DIST_DIR = resolve(__dirname, "..", "..", "dist");
const PORT = Number(process.env["PORT"]) || 8080;
const DEFAULT_INDEX_HTML_CHECK_CACHE_MS = 5_000;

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

export function createAppServer(options?: AppServerOptions): Server {
  const staticRoot = resolve(options?.distDir ?? DIST_DIR);
  const sseStreamRegistry = options?.sseStreamRegistry ?? new SseStreamRegistry();
  const roomStreamManager = new RoomStreamManager({
    ...options?.roomStreamOptions,
    sseStreamRegistry: options?.roomStreamOptions?.sseStreamRegistry ?? sseStreamRegistry,
  });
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
  const sseRoutes = options?.sseRoutes;
  const indexHtmlPath = join(staticRoot, "index.html");
  const indexHtmlCheckCacheMs = Math.max(0, options?.indexHtmlCheckCacheMs ?? 0);

  const checkIndexHtmlReadable = createIndexHtmlReadabilityChecker({
    indexHtmlPath,
    statFn,
    accessFn,
    cacheMs: indexHtmlCheckCacheMs,
    customCheck: options?.checkIndexHtmlReadable,
  });

  const serveIndexHtml = createIndexHtmlHandler({
    indexHtmlPath,
    staticCache,
    socialPreviewCache,
    statFn,
    readFileFn,
  });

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
              port: PORT,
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
              port: PORT,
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
            { allowedMethods: ["POST"], maxBodyBytes: MAX_RUM_BODY_BYTES, port: PORT },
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
            { allowedMethods: ["POST"], maxBodyBytes: MAX_TELEMETRY_BODY_BYTES, port: PORT },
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

        const resolvedPathname =
          pathname === "/privacy" || pathname === "/privacy/" ? "/privacy/index.html" : pathname;
        const safeRelPath = normalize(resolvedPathname)
          .replace(/^(\.\.[/\\])+/, "")
          .replace(/^[/\\]+/, "");
        const candidatePath = resolve(staticRoot, safeRelPath);

        if (safeRelPath.length > 0 && isPathWithinRoot(staticRoot, candidatePath)) {
          if (staticCache.get(candidatePath) !== undefined) {
            await serveFile(
              req,
              res,
              candidatePath,
              resolvedPathname,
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
              resolvedPathname,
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

  attachServerStreamResources(server, roomStreamManager, sseStreamRegistry);
  server.on("close", () => {
    roomStreamManager.closeAll();
  });
  return server;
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
