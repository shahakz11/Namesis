import type { IncomingMessage, ServerResponse } from "node:http";
import type { loadClientStreamCatchUp, loadHostStreamCatchUp, RoomApiResult } from "./room.js";
import type { RoomEvent } from "./roomEventBus.js";

interface SseCapacityRegistryLike {
  readonly maxPerIpStreams: number;
  checkCapacity(ipKey: string): "ok" | "global_limit" | "per_ip_limit";
  getIpStreamCount(ipKey: string): number;
  recordRejection(reason: "global_limit" | "per_ip_limit" | "draining"): void;
}

export const DEFAULT_SSE_MAX_BUFFERED_BYTES = 64 * 1024;
const DEFAULT_SSE_MAX_GLOBAL_STREAMS = 200;
const DEFAULT_SSE_MAX_PER_IP_STREAMS = 8;
const DEFAULT_SSE_KEEPALIVE_INTERVAL_MS = 25_000;
const DEFAULT_SSE_RECONNECT_RETRY_MS = 1_500;
const DEFAULT_SSE_RECONNECT_JITTER_MS = 3_000;
const MAX_SSE_RECONNECT_RETRY_MS = 30_000;

function normalizeNonNegativeMs(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(0, Math.trunc(value));
}

export function resolveSseRegistryConfig(options?: {
  readonly maxGlobalStreams?: number;
  readonly maxPerIpStreams?: number;
  readonly keepaliveIntervalMs?: number;
  readonly reconnectRetryMs?: number;
  readonly reconnectRetryJitterMs?: number;
  readonly maxBufferedBytes?: number;
}) {
  return {
    maxGlobalStreams: Math.max(
      1,
      Math.trunc(options?.maxGlobalStreams ?? DEFAULT_SSE_MAX_GLOBAL_STREAMS),
    ),
    maxPerIpStreams: Math.max(
      1,
      Math.trunc(options?.maxPerIpStreams ?? DEFAULT_SSE_MAX_PER_IP_STREAMS),
    ),
    keepaliveIntervalMs: normalizeNonNegativeMs(
      options?.keepaliveIntervalMs,
      DEFAULT_SSE_KEEPALIVE_INTERVAL_MS,
    ),
    reconnectRetryMs: normalizeNonNegativeMs(
      options?.reconnectRetryMs,
      DEFAULT_SSE_RECONNECT_RETRY_MS,
    ),
    reconnectRetryJitterMs: normalizeNonNegativeMs(
      options?.reconnectRetryJitterMs,
      DEFAULT_SSE_RECONNECT_JITTER_MS,
    ),
    maxBufferedBytes: normalizeMaxBufferedBytes(options?.maxBufferedBytes),
  };
}

export function formatShutdownReconnectFrame(baseMs: number, jitterMs: number): string {
  const safeBase = Math.min(
    MAX_SSE_RECONNECT_RETRY_MS,
    normalizeNonNegativeMs(baseMs, DEFAULT_SSE_RECONNECT_RETRY_MS),
  );
  const safeJitter = normalizeNonNegativeMs(jitterMs, DEFAULT_SSE_RECONNECT_JITTER_MS);
  const jitterOffset = safeJitter > 0 ? Math.floor(Math.random() * (safeJitter + 1)) : 0;
  const retryMs = Math.min(MAX_SSE_RECONNECT_RETRY_MS, safeBase + jitterOffset);
  return formatSseEventFrame("reconnect", { reason: "server_shutdown" }, { retryMs });
}

export function normalizeMaxBufferedBytes(value?: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_SSE_MAX_BUFFERED_BYTES;
  }
  return Math.max(1, Math.trunc(value));
}

export function configureSseSocket(req: IncomingMessage, res: ServerResponse): void {
  req.setTimeout?.(0);
  res.setTimeout?.(0);
  req.socket?.setTimeout?.(0);
  req.socket?.setNoDelay?.(true);
}

export function endSseResponse(res: ServerResponse): void {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.end();
  } catch {
    // benign-catch: socket may already be closed during teardown
  }
}

export function destroySseResponse(res: ServerResponse): void {
  if (res.destroyed) return;
  try {
    res.destroy();
  } catch {
    // benign-catch: socket may already be destroyed during teardown
  }
}

export function createSseBackpressureGuard(res: ServerResponse, maxBufferedBytes: number) {
  let backpressured = false;
  const hasExceededBufferLimit = (): boolean => (res.writableLength ?? 0) > maxBufferedBytes;
  return {
    maxBufferedBytes,
    isBackpressured: (): boolean => backpressured,
    hasExceededBufferLimit,
    onDrain: (): void => {
      backpressured = false;
    },
    writeChunk: (
      chunk: string,
      callbacks: {
        readonly isClosed: () => boolean;
        readonly onClosedSocket: () => void;
        readonly onBackpressureOverflow: () => void;
        readonly onWriteError: () => void;
      },
    ): boolean => {
      if (callbacks.isClosed()) return false;
      if (res.writableEnded || res.destroyed) {
        callbacks.onClosedSocket();
        return false;
      }
      if (hasExceededBufferLimit()) {
        callbacks.onBackpressureOverflow();
        return false;
      }
      try {
        backpressured = res.write(chunk) === false;
        if (hasExceededBufferLimit()) {
          callbacks.onBackpressureOverflow();
          return false;
        }
        return true;
      } catch {
        // benign-catch: broken client socket triggers stream cleanup
        callbacks.onWriteError();
        return false;
      }
    },
  };
}

export function sanitizeSseFieldLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

export function formatSseEventFrame(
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
  for (const line of serialized.split(/\r?\n/)) {
    lines.push(`data: ${line}`);
  }
  return `${lines.join("\n")}\n\n`;
}

export function recordPresenceTimestamps(
  lastSeenBySender: Map<string, number>,
  presence: Record<string, number> | undefined,
): void {
  if (!presence) return;
  for (const [senderId, lastSeen] of Object.entries(presence)) {
    const existing = lastSeenBySender.get(senderId);
    if (existing === undefined || lastSeen > existing) {
      lastSeenBySender.set(senderId, lastSeen);
    }
  }
}

export function checkSseRegistryCapacity(
  registry: SseCapacityRegistryLike | undefined,
  clientIp: string,
  existingIpKey: string | null,
): RoomApiResult | null {
  if (!registry) return null;
  const reject = (
    reason: "global_limit" | "per_ip_limit",
    status: number,
    error: string,
  ): RoomApiResult => {
    registry.recordRejection(reason);
    return { status, headers: { "Retry-After": "5" }, body: { ok: false, error } };
  };
  const capacity = registry.checkCapacity(clientIp);
  if (capacity === "global_limit") {
    if (existingIpKey === null) {
      return reject("global_limit", 503, "SSE_CAPACITY_EXCEEDED");
    }
    if (
      existingIpKey !== clientIp &&
      registry.getIpStreamCount(clientIp) >= registry.maxPerIpStreams
    ) {
      return reject("per_ip_limit", 429, "SSE_TOO_MANY_STREAMS");
    }
    return null;
  }
  if (capacity === "per_ip_limit" && (existingIpKey === null || existingIpKey !== clientIp)) {
    return reject("per_ip_limit", 429, "SSE_TOO_MANY_STREAMS");
  }
  return null;
}

export function sendDrainingSseError(
  registry: Pick<SseCapacityRegistryLike, "recordRejection"> | undefined,
  res: ServerResponse,
  requestId: string,
  applySecurityHeaders: (res: ServerResponse) => void,
  recordRejection: boolean,
): void {
  if (recordRejection) {
    registry?.recordRejection("draining");
  }
  sendJsonError(
    res,
    requestId,
    {
      status: 503,
      headers: { "Retry-After": "2" },
      body: { ok: false, error: "SERVER_DRAINING" },
    },
    applySecurityHeaders,
  );
}

export function dispatchHostRoomEvent(
  event: RoomEvent,
  context: {
    readonly streamId: string;
    readonly isClosed: () => boolean;
    readonly cursors: { lastInboxSeq: number };
    readonly lastSeenBySender: Map<string, number>;
    readonly writeRaw: (chunk: string) => boolean;
    readonly closeStream: () => void;
  },
): void {
  if (context.isClosed()) return;
  switch (event.type) {
    case "inbox_message": {
      if (event.message.seq <= context.cursors.lastInboxSeq) return;
      context.cursors.lastInboxSeq = event.message.seq;
      recordPresenceTimestamps(context.lastSeenBySender, event.presence);
      context.writeRaw(
        formatSseFrame("inbox", {
          messages: [event.message],
          ...(event.presence ? { presence: event.presence } : {}),
        }),
      );
      return;
    }
    case "presence": {
      const previousLastSeen = context.lastSeenBySender.get(event.senderId);
      if (previousLastSeen !== undefined && event.lastSeen <= previousLastSeen) return;
      context.lastSeenBySender.set(event.senderId, event.lastSeen);
      context.writeRaw(
        formatSseFrame("presence", { presence: { [event.senderId]: event.lastSeen } }),
      );
      return;
    }
    case "host_handoff": {
      context.writeRaw(
        formatSseFrame("host_superseded", {
          error: "HOST_SUPERSEDED",
          hostEpoch: event.hostEpoch,
        }),
      );
      context.closeStream();
      return;
    }
    case "room_closed": {
      context.writeRaw(
        formatSseFrame("room_closed", {
          closed: true,
          error: "ROOM_NOT_FOUND",
        }),
      );
      context.closeStream();
      return;
    }
    case "stream_superseded": {
      if (event.role === "host" && event.streamId !== context.streamId) {
        context.closeStream();
      }
      return;
    }
    default:
      return;
  }
}

export function sendStreamUnavailableError(
  res: ServerResponse,
  requestId: string,
  applySecurityHeaders: (res: ServerResponse) => void,
): void {
  sendJsonError(
    res,
    requestId,
    {
      status: 503,
      headers: { "Retry-After": "2" },
      body: { ok: false, error: "STREAM_UNAVAILABLE" },
    },
    applySecurityHeaders,
  );
}

export function sendRoomNotFoundError(
  res: ServerResponse,
  requestId: string,
  applySecurityHeaders: (res: ServerResponse) => void,
): void {
  sendJsonError(
    res,
    requestId,
    { status: 404, headers: {}, body: { ok: false, error: "ROOM_NOT_FOUND" } },
    applySecurityHeaders,
  );
}

export function writeHostCatchUpFrames(
  catchUp: Awaited<ReturnType<typeof loadHostStreamCatchUp>>,
  writeRaw: (chunk: string) => boolean,
  cursors: { lastInboxSeq: number },
): boolean {
  if (catchUp.messages.length > 0) {
    for (const msg of catchUp.messages) {
      if (msg.seq > cursors.lastInboxSeq) {
        cursors.lastInboxSeq = msg.seq;
      }
    }
    return writeRaw(
      formatSseFrame("inbox", { messages: catchUp.messages, presence: catchUp.presence }),
    );
  }
  if (Object.keys(catchUp.presence).length > 0) {
    return writeRaw(formatSseFrame("presence", { presence: catchUp.presence }));
  }
  return true;
}

export function writeClientCatchUpFrames(
  catchUp: NonNullable<Awaited<ReturnType<typeof loadClientStreamCatchUp>>>,
  writeRaw: (chunk: string) => boolean,
  closeStream: () => void,
  cursors: { lastOutboxSeq: number; lastSentVersion: number | null; lastReactionSeq: number },
): boolean {
  if (catchUp.hostPromotion) {
    writeRaw(formatSseFrame("host_promotion", { hostPromotion: catchUp.hostPromotion }));
    closeStream();
    return false;
  }
  if (
    catchUp.hostMigrating &&
    !writeRaw(formatSseFrame("host_migrating", { hostMigrating: true }))
  ) {
    return false;
  }
  if (catchUp.messages.length > 0) {
    for (const msg of catchUp.messages) {
      if (msg.seq > cursors.lastOutboxSeq) {
        cursors.lastOutboxSeq = msg.seq;
      }
    }
    if (!writeRaw(formatSseFrame("outbox", { messages: catchUp.messages }))) return false;
  }
  if (catchUp.roomSync) {
    if (catchUp.roomVersion !== null) {
      cursors.lastSentVersion = catchUp.roomVersion;
    }
    if (!writeRaw(formatSseFrame("room_sync", { roomSync: catchUp.roomSync }))) return false;
  }
  if (catchUp.reactions.length > 0 || catchUp.reactionSeq > cursors.lastReactionSeq) {
    cursors.lastReactionSeq = Math.max(cursors.lastReactionSeq, catchUp.reactionSeq);
    if (
      !writeRaw(
        formatSseFrame("reactions", {
          reactions: catchUp.reactions,
          reactionSeq: cursors.lastReactionSeq,
        }),
      )
    ) {
      return false;
    }
  }
  return true;
}

export function formatSseFrame(eventName: string, payload: unknown): string {
  return `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
}

export function openSseResponse(
  res: ServerResponse,
  requestId: string,
  applySecurityHeaders: (res: ServerResponse) => void,
): void {
  applySecurityHeaders(res);
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.setHeader("X-Request-Id", requestId);
  res.flushHeaders?.();
}

export function sendJsonError(
  res: ServerResponse,
  requestId: string,
  result: RoomApiResult,
  applySecurityHeaders: (res: ServerResponse) => void,
): void {
  if (res.headersSent || res.writableEnded) return;
  applySecurityHeaders(res);
  res.statusCode = result.status;
  for (const [key, value] of Object.entries(result.headers)) {
    res.setHeader(key, value);
  }
  if (!res.hasHeader("Content-Type")) {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
  }
  if (!res.hasHeader("Cache-Control")) {
    res.setHeader("Cache-Control", "no-store");
  }
  if (!res.hasHeader("X-Request-Id")) {
    res.setHeader("X-Request-Id", requestId);
  }
  const serialized = result.body === null ? "" : JSON.stringify(result.body);
  res.setHeader("Content-Length", String(Buffer.byteLength(serialized, "utf8")));
  res.end(serialized);
}
