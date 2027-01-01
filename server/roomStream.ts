import type { IncomingMessage, ServerResponse } from "node:http";
import type { SseStreamRegistry } from "./apiAdapters.js";
import { extractClientIpFromHeaders } from "./clientIp.js";
import { hashRelayIdentifier, logRelayDiagnostic } from "./relayLogger.js";
import {
  type AuthenticatedClientStreamSession,
  type AuthenticatedHostStreamSession,
  authenticateRoomStreamRequest,
  type BroadcastProjectionTarget,
  buildBroadcastRoomSyncSnapshot,
  claimHostPromotionForStream,
  loadClientStreamCatchUp,
  loadHostStreamCatchUp,
  MAX_SENDERS_PER_ROOM,
  projectBroadcastEventForClient,
  type RoomApiResult,
  resolveBroadcastProjectionTarget,
} from "./room.js";
import {
  getRoomEventBus,
  type RoomBroadcastEvent,
  type RoomEvent,
  type RoomEventBus,
} from "./roomEventBus.js";

export const DEFAULT_SSE_KEEPALIVE_INTERVAL_MS = 20_000;
export const MAX_STREAM_REQUEST_BODY_BYTES = 16 * 1024;

type RegisteredRoomSseStream = Parameters<SseStreamRegistry["register"]>[0];

interface ActiveRoomStream {
  readonly code: string;
  readonly role: "host" | "client";
  readonly senderId?: string;
  readonly ipKey: string;
  readonly registeredSseStream?: RegisteredRoomSseStream;
  close(): void;
}

interface RoomStreamSlot {
  host: ActiveRoomStream | null;
  readonly clients: Map<string, ActiveRoomStream>;
}

export interface RoomStreamManagerOptions {
  readonly keepaliveIntervalMs?: number;
  readonly maxClientsPerRoom?: number;
  readonly eventBus?: RoomEventBus;
  readonly sseStreamRegistry?: SseStreamRegistry;
}

interface HandleRoomStreamParams {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly bodyBuffer: Buffer | undefined;
  readonly requestId: string;
  readonly isDraining: () => boolean;
  readonly applySecurityHeaders: (res: ServerResponse) => void;
}

function formatSseFrame(eventName: string, payload: unknown): string {
  return `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
}

function sendJsonError(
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

export class RoomStreamManager {
  private readonly rooms = new Map<string, RoomStreamSlot>();
  private readonly activeStreams = new Set<ActiveRoomStream>();
  private readonly broadcastFrameCache = new WeakMap<RoomBroadcastEvent, Map<string, string>>();
  private readonly keepaliveIntervalMs: number;
  private readonly maxClientsPerRoom: number;
  private readonly eventBusOverride?: RoomEventBus;
  private readonly sseStreamRegistry?: SseStreamRegistry;

  constructor(options?: RoomStreamManagerOptions) {
    this.keepaliveIntervalMs = Math.max(
      250,
      options?.keepaliveIntervalMs ?? DEFAULT_SSE_KEEPALIVE_INTERVAL_MS,
    );
    this.maxClientsPerRoom = Math.max(1, options?.maxClientsPerRoom ?? MAX_SENDERS_PER_ROOM);
    this.eventBusOverride = options?.eventBus;
    this.sseStreamRegistry = options?.sseStreamRegistry;
  }

  private getEventBus(): RoomEventBus {
    return this.eventBusOverride ?? getRoomEventBus();
  }

  private getOrFormatBroadcastRoomSyncFrame(
    event: RoomBroadcastEvent,
    target: BroadcastProjectionTarget,
  ): string | null {
    let eventCache = this.broadcastFrameCache.get(event);
    if (!eventCache) {
      eventCache = new Map<string, string>();
      this.broadcastFrameCache.set(event, eventCache);
    }
    const cached = eventCache.get(target.bucketKey);
    if (cached !== undefined) {
      return cached;
    }
    const roomSync = buildBroadcastRoomSyncSnapshot(event, target.projectionPlayerId);
    if (!roomSync) {
      return null;
    }
    const frame = formatSseFrame("room_sync", { roomSync });
    eventCache.set(target.bucketKey, frame);
    return frame;
  }

  getActiveStreamCount(): number {
    return this.activeStreams.size;
  }

  closeAll(): void {
    for (const stream of [...this.activeStreams]) {
      stream.close();
    }
  }

  private getOrCreateSlot(code: string): RoomStreamSlot {
    let slot = this.rooms.get(code);
    if (!slot) {
      slot = { host: null, clients: new Map() };
      this.rooms.set(code, slot);
    }
    return slot;
  }

  private cleanupSlotIfEmpty(code: string): void {
    const slot = this.rooms.get(code);
    if (!slot) return;
    if (slot.host === null && slot.clients.size === 0) {
      this.rooms.delete(code);
    }
  }

  private unregisterStream(stream: ActiveRoomStream): void {
    this.activeStreams.delete(stream);
    if (stream.registeredSseStream) {
      this.sseStreamRegistry?.unregister(stream.registeredSseStream);
    }
    const slot = this.rooms.get(stream.code);
    if (!slot) return;
    if (stream.role === "host") {
      if (slot.host === stream) {
        slot.host = null;
      }
    } else if (stream.senderId !== undefined) {
      if (slot.clients.get(stream.senderId) === stream) {
        slot.clients.delete(stream.senderId);
      }
    }
    this.cleanupSlotIfEmpty(stream.code);
  }

  private checkStreamCapacity(
    clientIp: string,
    existingStream: ActiveRoomStream | null,
  ): RoomApiResult | null {
    const registry = this.sseStreamRegistry;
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
      if (!existingStream) {
        return reject("global_limit", 503, "SSE_CAPACITY_EXCEEDED");
      }
      if (
        existingStream.ipKey !== clientIp &&
        registry.getIpStreamCount(clientIp) >= registry.maxPerIpStreams
      ) {
        return reject("per_ip_limit", 429, "SSE_TOO_MANY_STREAMS");
      }
      return null;
    }
    if (capacity === "per_ip_limit" && (!existingStream || existingStream.ipKey !== clientIp)) {
      return reject("per_ip_limit", 429, "SSE_TOO_MANY_STREAMS");
    }
    return null;
  }

  private sendDrainingError(
    res: ServerResponse,
    requestId: string,
    applySecurityHeaders: (res: ServerResponse) => void,
    recordRejection: boolean,
  ): void {
    if (recordRejection) {
      this.sseStreamRegistry?.recordRejection("draining");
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

  private createStreamRuntime(
    res: ServerResponse,
    requestId: string,
    identity: {
      readonly code: string;
      readonly role: "host" | "client";
      readonly senderId?: string;
    },
    clientIp: string,
  ) {
    let closed = false;
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
    let unsubscribe: (() => void) | null = null;

    const onDisconnect = (): void => {
      closeStream();
    };

    const closeStream = (): void => {
      if (closed) return;
      closed = true;
      if (keepaliveTimer !== null) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
      if (unsubscribe !== null) {
        unsubscribe();
        unsubscribe = null;
      }
      this.unregisterStream(stream);
      res.off("close", onDisconnect);
      res.off("error", onDisconnect);
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
          // benign-catch: ignore end errors on already-closed SSE socket
        }
      }
    };

    const registeredSseStream: RegisteredRoomSseStream | undefined = this.sseStreamRegistry
      ? {
          requestId,
          ipKey: clientIp,
          ipHash: hashRelayIdentifier("ip", clientIp),
          path: "/api/room/stream",
          res,
          // RoomStreamManager manages its own keepalive frames after SSE headers are flushed.
          write: () => !closed && !res.writableEnded && !res.destroyed,
          closeDeadSocket: () => {
            if (closed) return;
            this.sseStreamRegistry?.recordDeadSocketCleanup();
            closeStream();
          },
          closeForShutdown: (reconnectFrame: string) => {
            if (closed) return;
            if (res.headersSent && !res.writableEnded && !res.destroyed) {
              try {
                res.write(reconnectFrame);
              } catch {
                // benign-catch: best-effort reconnect frame before ending socket
              }
            }
            closeStream();
          },
        }
      : undefined;

    const stream: ActiveRoomStream = {
      code: identity.code,
      role: identity.role,
      ...(identity.senderId !== undefined ? { senderId: identity.senderId } : {}),
      ipKey: clientIp,
      registeredSseStream,
      close: closeStream,
    };

    const writeRaw = (chunk: string): boolean => {
      if (closed || res.writableEnded || res.destroyed) {
        closeStream();
        return false;
      }
      try {
        res.write(chunk);
        return true;
      } catch {
        // benign-catch: broken pipe or closed socket tears down SSE stream cleanly
        closeStream();
        return false;
      }
    };

    return {
      stream,
      isClosed: () => closed,
      setUnsubscribe: (fn: () => void) => {
        unsubscribe = fn;
      },
      writeRaw,
      activate: () => {
        const slot = this.getOrCreateSlot(identity.code);
        const previous =
          identity.role === "host"
            ? slot.host
            : identity.senderId !== undefined
              ? (slot.clients.get(identity.senderId) ?? null)
              : null;
        if (identity.role === "host") {
          slot.host = stream;
        } else if (identity.senderId !== undefined) {
          slot.clients.set(identity.senderId, stream);
        }
        this.activeStreams.add(stream);
        if (previous && previous !== stream) {
          previous.close();
        }
        if (registeredSseStream) {
          this.sseStreamRegistry?.register(registeredSseStream);
        }
        res.on("close", onDisconnect);
        res.on("error", onDisconnect);
      },
      startKeepalive: () => {
        if (closed) return;
        keepaliveTimer = setInterval(() => {
          writeRaw(": keepalive\n\n");
        }, this.keepaliveIntervalMs);
        keepaliveTimer.unref?.();
      },
    };
  }

  async handleStreamRequest(params: HandleRoomStreamParams): Promise<void> {
    const { req, res, bodyBuffer, requestId, isDraining, applySecurityHeaders } = params;

    if (isDraining()) {
      this.sendDrainingError(res, requestId, applySecurityHeaders, true);
      return;
    }

    const authResult = await authenticateRoomStreamRequest(req.headers, bodyBuffer, {
      ip: req.socket.remoteAddress ?? undefined,
      requestId,
    });

    if (!authResult.ok) {
      sendJsonError(res, requestId, authResult.response, applySecurityHeaders);
      return;
    }

    if (isDraining() || res.writableEnded || res.destroyed) {
      if (!res.headersSent && !res.writableEnded) {
        this.sendDrainingError(res, requestId, applySecurityHeaders, isDraining());
      }
      return;
    }

    const { session } = authResult;
    const clientIp = extractClientIpFromHeaders(req.headers, {
      ip: req.socket.remoteAddress ?? undefined,
    });
    const existingSlot = this.rooms.get(session.code);
    const existingStream =
      session.role === "host"
        ? (existingSlot?.host ?? null)
        : (existingSlot?.clients.get(session.senderId) ?? null);

    const capacityRejection = this.checkStreamCapacity(clientIp, existingStream);
    if (capacityRejection) {
      sendJsonError(res, requestId, capacityRejection, applySecurityHeaders);
      return;
    }

    const slot = this.getOrCreateSlot(session.code);

    if (
      session.role === "client" &&
      !slot.clients.has(session.senderId) &&
      slot.clients.size >= this.maxClientsPerRoom
    ) {
      this.cleanupSlotIfEmpty(session.code);
      sendJsonError(
        res,
        requestId,
        { status: 429, headers: {}, body: { ok: false, error: "STREAM_LIMIT_REACHED" } },
        applySecurityHeaders,
      );
      return;
    }

    if (session.role === "host") {
      await this.openHostStream(res, session, requestId, clientIp, applySecurityHeaders);
    } else {
      await this.openClientStream(res, session, requestId, clientIp, applySecurityHeaders);
    }
  }

  private openSseResponse(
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

  private async openHostStream(
    res: ServerResponse,
    session: AuthenticatedHostStreamSession,
    requestId: string,
    clientIp: string,
    applySecurityHeaders: (res: ServerResponse) => void,
  ): Promise<void> {
    let buffering = true;
    const bufferedEvents: RoomEvent[] = [];
    let lastInboxSeq = session.afterSeq;
    const runtime = this.createStreamRuntime(
      res,
      requestId,
      { code: session.code, role: "host" },
      clientIp,
    );
    const { stream, isClosed, writeRaw } = runtime;

    const dispatchHostEvent = (event: RoomEvent): void => {
      if (isClosed()) return;
      switch (event.type) {
        case "inbox_message": {
          if (event.message.seq <= lastInboxSeq) return;
          lastInboxSeq = event.message.seq;
          writeRaw(
            formatSseFrame("inbox", {
              messages: [event.message],
              ...(event.presence ? { presence: event.presence } : {}),
            }),
          );
          return;
        }
        case "presence": {
          writeRaw(
            formatSseFrame("presence", {
              presence: { [event.senderId]: event.lastSeen },
            }),
          );
          return;
        }
        case "host_handoff": {
          writeRaw(
            formatSseFrame("host_superseded", {
              error: "HOST_SUPERSEDED",
              hostEpoch: event.hostEpoch,
            }),
          );
          stream.close();
          return;
        }
        case "room_closed": {
          writeRaw(
            formatSseFrame("room_closed", {
              closed: true,
              error: "ROOM_NOT_FOUND",
            }),
          );
          stream.close();
          return;
        }
        default:
          return;
      }
    };

    // Subscribe BEFORE reading catch-up state so no events are missed during connect
    runtime.setUnsubscribe(
      this.getEventBus().subscribe(session.code, (event) => {
        if (isClosed()) return;
        if (buffering) {
          bufferedEvents.push(event);
          return;
        }
        dispatchHostEvent(event);
      }),
    );

    runtime.activate();

    let catchUp: Awaited<ReturnType<typeof loadHostStreamCatchUp>>;
    try {
      catchUp = await loadHostStreamCatchUp(session.code, session.afterSeq);
    } catch (err) {
      logRelayDiagnostic("server.room_stream.catchup_failed", err, {
        level: "warn",
        roomHash: hashRelayIdentifier("room", session.code),
        failureStage: "host_catchup",
      });
      stream.close();
      return;
    }

    if (isClosed()) return;

    this.openSseResponse(res, requestId, applySecurityHeaders);
    if (!writeRaw(formatSseFrame("connected", { ok: true, role: "host" }))) {
      return;
    }

    if (catchUp.messages.length > 0) {
      for (const msg of catchUp.messages) {
        if (msg.seq > lastInboxSeq) {
          lastInboxSeq = msg.seq;
        }
      }
      if (
        !writeRaw(
          formatSseFrame("inbox", {
            messages: catchUp.messages,
            presence: catchUp.presence,
          }),
        )
      ) {
        return;
      }
    } else if (Object.keys(catchUp.presence).length > 0) {
      if (
        !writeRaw(
          formatSseFrame("presence", {
            presence: catchUp.presence,
          }),
        )
      ) {
        return;
      }
    }

    buffering = false;
    while (bufferedEvents.length > 0 && !isClosed()) {
      const next = bufferedEvents.shift();
      if (next) {
        dispatchHostEvent(next);
      }
    }

    runtime.startKeepalive();
  }

  private async openClientStream(
    res: ServerResponse,
    session: AuthenticatedClientStreamSession,
    requestId: string,
    clientIp: string,
    applySecurityHeaders: (res: ServerResponse) => void,
  ): Promise<void> {
    let buffering = true;
    const bufferedEvents: RoomEvent[] = [];
    let lastOutboxSeq = session.afterSeq;
    let lastSentVersion: number | null = session.sinceVersion;
    let lastReactionSeq = session.afterReactionSeq;
    const runtime = this.createStreamRuntime(
      res,
      requestId,
      { code: session.code, role: "client", senderId: session.senderId },
      clientIp,
    );
    const { stream, isClosed, writeRaw } = runtime;

    const dispatchClientEvent = (event: RoomEvent): void => {
      if (isClosed()) return;
      switch (event.type) {
        case "outbox_message": {
          if (event.targetSenderId !== session.senderId) return;
          if (event.message.seq <= lastOutboxSeq) return;
          lastOutboxSeq = event.message.seq;
          writeRaw(
            formatSseFrame("outbox", {
              messages: [event.message],
            }),
          );
          return;
        }
        case "room_broadcast": {
          if (event.baseRoom) {
            const target = resolveBroadcastProjectionTarget(
              event,
              session.senderId,
              lastSentVersion,
            );
            if (!target) return;
            const frame = this.getOrFormatBroadcastRoomSyncFrame(event, target);
            if (frame === null) return;
            if (target.roomVersion !== null) {
              lastSentVersion = target.roomVersion;
            }
            writeRaw(frame);
            return;
          }
          const projected = projectBroadcastEventForClient(
            event,
            session.senderId,
            lastSentVersion,
          );
          if (!projected) return;
          if (projected.roomVersion !== null) {
            lastSentVersion = projected.roomVersion;
          }
          writeRaw(formatSseFrame("room_sync", { roomSync: projected.roomSync }));
          return;
        }
        case "reaction_burst": {
          if (session.rejectedAt !== undefined) return;
          const fresh = event.reactions.filter((entry) => entry.seq > lastReactionSeq);
          const nextSeq = Math.max(lastReactionSeq, event.reactionSeq);
          if (fresh.length === 0 && nextSeq <= lastReactionSeq) return;
          lastReactionSeq = nextSeq;
          writeRaw(
            formatSseFrame("reactions", {
              reactions: fresh,
              reactionSeq: lastReactionSeq,
            }),
          );
          return;
        }
        case "host_handoff": {
          if (session.rejectedAt !== undefined) return;
          if (event.targetSenderId === session.senderId) {
            void claimHostPromotionForStream(session.code, session.senderId)
              .then((hostPromotion) => {
                if (isClosed() || !hostPromotion) return;
                writeRaw(formatSseFrame("host_promotion", { hostPromotion }));
                stream.close();
              })
              .catch((err) => {
                logRelayDiagnostic("server.room_stream.promotion_claim_failed", err, {
                  level: "warn",
                  roomHash: hashRelayIdentifier("room", session.code),
                  failureStage: "stream_promotion_claim",
                });
              });
          } else {
            writeRaw(
              formatSseFrame("host_migrating", {
                hostMigrating: true,
                hostEpoch: event.hostEpoch,
              }),
            );
          }
          return;
        }
        case "room_closed": {
          writeRaw(
            formatSseFrame("room_closed", {
              closed: true,
              error: "ROOM_NOT_FOUND",
            }),
          );
          stream.close();
          return;
        }
        default:
          return;
      }
    };

    // Subscribe BEFORE reading catch-up state so no events are missed during connect
    runtime.setUnsubscribe(
      this.getEventBus().subscribe(session.code, (event) => {
        if (isClosed()) return;
        if (buffering) {
          bufferedEvents.push(event);
          return;
        }
        dispatchClientEvent(event);
      }),
    );

    runtime.activate();

    let catchUp: Awaited<ReturnType<typeof loadClientStreamCatchUp>>;
    try {
      catchUp = await loadClientStreamCatchUp(session);
    } catch (err) {
      logRelayDiagnostic("server.room_stream.catchup_failed", err, {
        level: "warn",
        roomHash: hashRelayIdentifier("room", session.code),
        failureStage: "client_catchup",
      });
      stream.close();
      return;
    }

    if (isClosed()) return;

    this.openSseResponse(res, requestId, applySecurityHeaders);
    if (!writeRaw(formatSseFrame("connected", { ok: true, role: "client" }))) {
      return;
    }

    if (catchUp.hostPromotion) {
      writeRaw(formatSseFrame("host_promotion", { hostPromotion: catchUp.hostPromotion }));
      stream.close();
      return;
    }

    if (catchUp.hostMigrating) {
      if (!writeRaw(formatSseFrame("host_migrating", { hostMigrating: true }))) {
        return;
      }
    }

    if (catchUp.messages.length > 0) {
      for (const msg of catchUp.messages) {
        if (msg.seq > lastOutboxSeq) {
          lastOutboxSeq = msg.seq;
        }
      }
      if (!writeRaw(formatSseFrame("outbox", { messages: catchUp.messages }))) {
        return;
      }
    }

    if (catchUp.roomSync) {
      if (catchUp.roomVersion !== null) {
        lastSentVersion = catchUp.roomVersion;
      }
      if (!writeRaw(formatSseFrame("room_sync", { roomSync: catchUp.roomSync }))) {
        return;
      }
    }

    if (catchUp.reactions.length > 0 || catchUp.reactionSeq > lastReactionSeq) {
      lastReactionSeq = Math.max(lastReactionSeq, catchUp.reactionSeq);
      if (
        !writeRaw(
          formatSseFrame("reactions", {
            reactions: catchUp.reactions,
            reactionSeq: lastReactionSeq,
          }),
        )
      ) {
        return;
      }
    }

    buffering = false;
    while (bufferedEvents.length > 0 && !isClosed()) {
      const next = bufferedEvents.shift();
      if (next) {
        dispatchClientEvent(next);
      }
    }

    runtime.startKeepalive();
  }
}
