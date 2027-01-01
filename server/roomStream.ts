import { randomUUID } from "node:crypto";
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
import {
  configureSseSocket,
  createSseBackpressureGuard,
  DEFAULT_SSE_MAX_BUFFERED_BYTES,
  destroySseResponse,
  endSseResponse,
  formatSseFrame,
  normalizeMaxBufferedBytes,
  openSseResponse,
  recordPresenceTimestamps,
  sendJsonError,
  sendRoomNotFoundError,
  sendStreamUnavailableError,
  writeClientCatchUpFrames,
  writeHostCatchUpFrames,
} from "./roomStreamHelpers.js";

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
  readonly maxBufferedBytes?: number;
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

export class RoomStreamManager {
  private readonly rooms = new Map<string, RoomStreamSlot>();
  private readonly activeStreams = new Set<ActiveRoomStream>();
  private readonly broadcastFrameCache = new WeakMap<RoomBroadcastEvent, Map<string, string>>();
  private readonly keepaliveIntervalMs: number;
  private readonly maxClientsPerRoom: number;
  private readonly maxBufferedBytes: number;
  private readonly eventBusOverride?: RoomEventBus;
  private readonly sseStreamRegistry?: SseStreamRegistry;

  constructor(options?: RoomStreamManagerOptions) {
    this.keepaliveIntervalMs = Math.max(
      250,
      options?.keepaliveIntervalMs ?? DEFAULT_SSE_KEEPALIVE_INTERVAL_MS,
    );
    this.maxClientsPerRoom = Math.max(1, options?.maxClientsPerRoom ?? MAX_SENDERS_PER_ROOM);
    this.maxBufferedBytes = normalizeMaxBufferedBytes(
      options?.maxBufferedBytes ??
        options?.sseStreamRegistry?.maxBufferedBytes ??
        DEFAULT_SSE_MAX_BUFFERED_BYTES,
    );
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
    req: IncomingMessage,
    res: ServerResponse,
    requestId: string,
    identity: {
      readonly code: string;
      readonly role: "host" | "client";
      readonly senderId?: string;
    },
    clientIp: string,
    applySecurityHeaders: (res: ServerResponse) => void,
  ) {
    const streamId = randomUUID();
    let closed = false;
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
    let unsubscribe: (() => void) | null = null;
    const backpressure = createSseBackpressureGuard(res, this.maxBufferedBytes);
    const onDisconnect = (): void => {
      closeStream();
    };

    const closeStream = (options?: {
      readonly endResponse?: boolean;
      readonly destroy?: boolean;
    }): void => {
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
      req.off("error", onDisconnect);
      res.off("close", onDisconnect);
      res.off("error", onDisconnect);
      res.off("drain", backpressure.onDrain);
      if (options?.destroy) {
        destroySseResponse(res);
      } else if (options?.endResponse !== false) {
        endSseResponse(res);
      }
    };

    const closeDeadStream = (): void => {
      if (closed) return;
      this.sseStreamRegistry?.recordDeadSocketCleanup();
      closeStream({ destroy: true });
    };

    const registeredSseStream: RegisteredRoomSseStream | undefined = this.sseStreamRegistry
      ? {
          requestId,
          ipKey: clientIp,
          ipHash: hashRelayIdentifier("ip", clientIp),
          path: "/api/room/stream",
          res,
          maxBufferedBytes: this.maxBufferedBytes,
          isBackpressured: backpressure.isBackpressured,
          write: () =>
            !closed &&
            !res.writableEnded &&
            !res.destroyed &&
            !backpressure.isBackpressured() &&
            !backpressure.hasExceededBufferLimit(),
          closeDeadSocket: closeDeadStream,
          closeForShutdown: (reconnectFrame: string) => {
            if (closed) return;
            if (!res.headersSent) {
              closeStream({ endResponse: false });
              this.sendDrainingError(res, requestId, applySecurityHeaders, false);
              return;
            }
            if (!res.writableEnded && !res.destroyed) {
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
      close: () => closeStream(),
    };

    const writeRaw = (chunk: string): boolean =>
      backpressure.writeChunk(chunk, {
        isClosed: () => closed,
        onClosedSocket: closeDeadStream,
        onBackpressureOverflow: closeDeadStream,
        onWriteError: closeDeadStream,
      });

    return {
      stream,
      streamId,
      isClosed: () => closed,
      closeWithoutEnd: () => closeStream({ endResponse: false }),
      setUnsubscribe: (fn: () => void) => {
        unsubscribe = fn;
      },
      writeRaw,
      activate: () => {
        configureSseSocket(req, res);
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
        req.on("error", onDisconnect);
        res.on("close", onDisconnect);
        res.on("error", onDisconnect);
        res.on("drain", backpressure.onDrain);
        this.getEventBus().publish(identity.code, {
          type: "stream_superseded",
          roomCode: identity.code,
          role: identity.role,
          ...(identity.senderId !== undefined ? { senderId: identity.senderId } : {}),
          streamId,
        });
      },
      startKeepalive: () => {
        if (closed) return;
        keepaliveTimer = setInterval(() => {
          if (backpressure.isBackpressured() || backpressure.hasExceededBufferLimit()) {
            closeDeadStream();
            return;
          }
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
      await this.openHostStream(req, res, session, requestId, clientIp, applySecurityHeaders);
    } else {
      await this.openClientStream(req, res, session, requestId, clientIp, applySecurityHeaders);
    }
  }

  private async openHostStream(
    req: IncomingMessage,
    res: ServerResponse,
    session: AuthenticatedHostStreamSession,
    requestId: string,
    clientIp: string,
    applySecurityHeaders: (res: ServerResponse) => void,
  ): Promise<void> {
    let buffering = true;
    const bufferedEvents: RoomEvent[] = [];
    const cursors = { lastInboxSeq: session.afterSeq };
    const lastSeenBySender = new Map<string, number>();
    const runtime = this.createStreamRuntime(
      req,
      res,
      requestId,
      { code: session.code, role: "host" },
      clientIp,
      applySecurityHeaders,
    );
    const { stream, streamId, isClosed, writeRaw } = runtime;

    const dispatchHostEvent = (event: RoomEvent): void => {
      if (isClosed()) return;
      switch (event.type) {
        case "inbox_message": {
          if (event.message.seq <= cursors.lastInboxSeq) return;
          cursors.lastInboxSeq = event.message.seq;
          recordPresenceTimestamps(lastSeenBySender, event.presence);
          writeRaw(
            formatSseFrame("inbox", {
              messages: [event.message],
              ...(event.presence ? { presence: event.presence } : {}),
            }),
          );
          return;
        }
        case "presence": {
          const previousLastSeen = lastSeenBySender.get(event.senderId);
          if (previousLastSeen !== undefined && event.lastSeen <= previousLastSeen) return;
          lastSeenBySender.set(event.senderId, event.lastSeen);
          writeRaw(formatSseFrame("presence", { presence: { [event.senderId]: event.lastSeen } }));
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
        case "stream_superseded": {
          if (event.role === "host" && event.streamId !== streamId) {
            stream.close();
          }
          return;
        }
        default:
          return;
      }
    };

    // Subscribe BEFORE reading catch-up state so no events are missed during connect
    const eventBus = this.getEventBus();
    runtime.setUnsubscribe(
      eventBus.subscribe(session.code, (event) => {
        if (isClosed()) return;
        if (event.type === "stream_superseded") {
          dispatchHostEvent(event);
          return;
        }
        if (buffering) {
          bufferedEvents.push(event);
          return;
        }
        dispatchHostEvent(event);
      }),
    );

    runtime.activate();
    if (typeof eventBus.waitForSubscription === "function") {
      await eventBus.waitForSubscription(session.code);
    }
    if (isClosed()) return;

    let catchUp: Awaited<ReturnType<typeof loadHostStreamCatchUp>>;
    try {
      catchUp = await loadHostStreamCatchUp(session.code, session.afterSeq);
    } catch (err) {
      logRelayDiagnostic("server.room_stream.catchup_failed", err, {
        level: "warn",
        roomHash: hashRelayIdentifier("room", session.code),
        failureStage: "host_catchup",
      });
      if (isClosed()) return;
      runtime.closeWithoutEnd();
      sendStreamUnavailableError(res, requestId, applySecurityHeaders);
      return;
    }

    if (isClosed()) return;

    recordPresenceTimestamps(lastSeenBySender, catchUp.presence);
    openSseResponse(res, requestId, applySecurityHeaders);
    if (!writeRaw(formatSseFrame("connected", { ok: true, role: "host" }))) return;
    if (!writeHostCatchUpFrames(catchUp, writeRaw, cursors)) return;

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
    req: IncomingMessage,
    res: ServerResponse,
    session: AuthenticatedClientStreamSession,
    requestId: string,
    clientIp: string,
    applySecurityHeaders: (res: ServerResponse) => void,
  ): Promise<void> {
    let buffering = true;
    const bufferedEvents: RoomEvent[] = [];
    const cursors = {
      lastOutboxSeq: session.afterSeq,
      lastSentVersion: session.sinceVersion,
      lastReactionSeq: session.afterReactionSeq,
    };
    const runtime = this.createStreamRuntime(
      req,
      res,
      requestId,
      { code: session.code, role: "client", senderId: session.senderId },
      clientIp,
      applySecurityHeaders,
    );
    const { stream, streamId, isClosed, writeRaw } = runtime;

    const dispatchClientEvent = (event: RoomEvent): void => {
      if (isClosed()) return;
      switch (event.type) {
        case "outbox_message": {
          if (event.targetSenderId !== session.senderId) return;
          if (event.message.seq <= cursors.lastOutboxSeq) return;
          cursors.lastOutboxSeq = event.message.seq;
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
              cursors.lastSentVersion,
            );
            if (!target) return;
            const frame = this.getOrFormatBroadcastRoomSyncFrame(event, target);
            if (frame === null) return;
            if (target.roomVersion !== null) {
              cursors.lastSentVersion = target.roomVersion;
            }
            writeRaw(frame);
            return;
          }
          const projected = projectBroadcastEventForClient(
            event,
            session.senderId,
            cursors.lastSentVersion,
          );
          if (!projected) return;
          if (projected.roomVersion !== null) {
            cursors.lastSentVersion = projected.roomVersion;
          }
          writeRaw(formatSseFrame("room_sync", { roomSync: projected.roomSync }));
          return;
        }
        case "reaction_burst": {
          if (session.rejectedAt !== undefined) return;
          const fresh = event.reactions.filter((entry) => entry.seq > cursors.lastReactionSeq);
          const nextSeq = Math.max(cursors.lastReactionSeq, event.reactionSeq);
          if (fresh.length === 0 && nextSeq <= cursors.lastReactionSeq) return;
          cursors.lastReactionSeq = nextSeq;
          writeRaw(
            formatSseFrame("reactions", {
              reactions: fresh,
              reactionSeq: cursors.lastReactionSeq,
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
        case "stream_superseded": {
          if (
            event.role === "client" &&
            event.senderId === session.senderId &&
            event.streamId !== streamId
          ) {
            stream.close();
          }
          return;
        }
        default:
          return;
      }
    };

    // Subscribe BEFORE reading catch-up state so no events are missed during connect
    const eventBus = this.getEventBus();
    runtime.setUnsubscribe(
      eventBus.subscribe(session.code, (event) => {
        if (isClosed()) return;
        if (event.type === "stream_superseded") {
          dispatchClientEvent(event);
          return;
        }
        if (buffering) {
          bufferedEvents.push(event);
          return;
        }
        dispatchClientEvent(event);
      }),
    );

    runtime.activate();
    if (typeof eventBus.waitForSubscription === "function") {
      await eventBus.waitForSubscription(session.code);
    }
    if (isClosed()) return;

    let catchUp: Awaited<ReturnType<typeof loadClientStreamCatchUp>>;
    try {
      catchUp = await loadClientStreamCatchUp(session);
    } catch (err) {
      logRelayDiagnostic("server.room_stream.catchup_failed", err, {
        level: "warn",
        roomHash: hashRelayIdentifier("room", session.code),
        failureStage: "client_catchup",
      });
      if (isClosed()) return;
      runtime.closeWithoutEnd();
      sendStreamUnavailableError(res, requestId, applySecurityHeaders);
      return;
    }

    if (isClosed()) return;

    if (catchUp === null) {
      runtime.closeWithoutEnd();
      sendRoomNotFoundError(res, requestId, applySecurityHeaders);
      return;
    }

    openSseResponse(res, requestId, applySecurityHeaders);
    if (!writeRaw(formatSseFrame("connected", { ok: true, role: "client" }))) return;
    if (!writeClientCatchUpFrames(catchUp, writeRaw, () => stream.close(), cursors)) return;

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
