import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { extractClientIpFromHeaders } from "./clientIp.js";
import type { SseStreamMetricsSnapshot } from "./health.js";
import { type ActiveLogLevel, mapLogLevelToSeverity } from "./logger.js";
import { hashRelayIdentifier, mapResponseLogLevel, sanitizeErrorMessage } from "./relayLogger.js";
import type { RoomApiResult } from "./room.js";
import { sanitizeLoggedPath, serverLogger } from "./serverLogger.js";
import {
  appendVaryAcceptEncoding,
  compressBuffer,
  isCompressibleContentType,
  negotiateEncoding,
} from "./staticCache.js";

const DEFAULT_REQUEST_PORT = Number(process.env["PORT"]) || 8080;

export const DEFAULT_MAX_BODY_BYTES = 16 * 1024; // 16 KiB
export const DEFAULT_API_COMPRESSION_THRESHOLD_BYTES = 1024;

const DEFAULT_SSE_MAX_GLOBAL_STREAMS = 200;
const DEFAULT_SSE_MAX_PER_IP_STREAMS = 8;
const DEFAULT_SSE_KEEPALIVE_INTERVAL_MS = 25_000;
const DEFAULT_SSE_RECONNECT_RETRY_MS = 1_500;
const SSE_KEEPALIVE_FRAME = ": keepalive\n\n";

export function applySecurityHeaders(res: ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
}

export class BodyTooLargeError extends Error {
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

export function sendEarlyApiRejection(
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

export async function readRequestBody(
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

export async function handleWebApiHandler(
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
    readonly port?: number;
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

  const port = options?.port ?? DEFAULT_REQUEST_PORT;
  const webReq = new Request(`http://localhost:${port}${req.url ?? defaultPath}`, {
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

export async function handleDirectJsonApiHandler(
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

export async function handleSseStreamRoute(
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

export function sendApiNotFound(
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

export function sendBadRequest(req: IncomingMessage, res: ServerResponse): void {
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

export function sendStaticFileNotFound(req: IncomingMessage, res: ServerResponse): void {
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
