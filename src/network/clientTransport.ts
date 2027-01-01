/**
 * Player client transport (same-browser BroadcastChannel v2 + PeerJS remote P2P).
 *
 * Reliability guarantees (Audit #6 P1-8 & P1-9, docs/GAME_SPEC.md §5.7):
 * - Probes `BroadcastChannel("namesis_channel_v2")` for a live host tab first; never joins stale
 *   `localStorage` rooms.
 * - Handles `conn.on("close")` / `conn.on("error")` and dead mobile sockets via `PING`/`PONG`
 *   heartbeat with bounded exponential-backoff reconnection (up to 3 retries using `REJOIN`).
 * - Clean status transitions: `connecting` -> `ready` -> `reconnecting` -> `offline` | `error`.
 * - Rejects malformed host packets via `isValidHostMessage` and guards against stale out-of-order
 *   `SYNC_ROOM` updates.
 * - Clean `dispose()` that clears every timer/interval, closes sockets/channels, and destroys Peer.
 */

import { classifyErrorKind } from "@/telemetry/diagnostics";
import type {
  AvatarColor,
  AvatarEmoji,
  ClientToHostMessage,
  ClientTransportErrorCode,
  HostErrorCode,
  HostToClientMessage,
  KickReasonCode,
  PeerStatus,
  PlayerAvatar,
  ReactionBurst,
  ReactionEmoji,
  SanitizedRoomState,
  UiLocale,
} from "@/types";
import {
  getOwnRecordValue,
  isValidAvatarColor,
  isValidAvatarEmoji,
  isValidClientMessage,
  isValidHostMessage,
  isValidReactionEmoji,
  isValidRoomCode,
  isValidUiLocale,
  sanitizeRoomCode,
} from "@/types";
import {
  BROADCAST_CHANNEL_NAME,
  type BroadcastChannelLike,
  type BroadcastEnvelope,
  createDefaultPeer,
  createUniqueSenderId,
  type DataConnectionLike,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_HEARTBEAT_TIMEOUT_MS,
  DEFAULT_LOCAL_PROBE_TIMEOUT_MS,
  DEFAULT_PEER_UNAVAILABLE_RETRY_DELAY_MS,
  DEFAULT_RECONNECT_BASE_DELAY_MS,
  DEFAULT_RELAY_HANDSHAKE_FAST_WINDOW_MS,
  DEFAULT_RELAY_HANDSHAKE_POLL_INTERVAL_MS,
  type HostPromotionPayload,
  type IceStateSnapshot,
  isValidBroadcastEnvelope,
  MAX_CLIENT_RECONNECT_ATTEMPTS,
  MAX_PEER_UNAVAILABLE_RETRIES,
  type PeerErrorLike,
  type PeerLike,
  peerIdForRoom,
  postRelayJsonWithTiming,
  type TransportDiagnosticEvent,
  type TransportFallbackReason,
  type TransportMode,
  type TransportOfflineReason,
} from "./protocol";
import { createRelayStreamController } from "./relayStream";
import {
  type BaseTransportOptions,
  buildRelayPollFailedPayload,
  createRelayPollController,
  createTransportDiagnosticEmitter,
  hasPeerConnectionGetStats,
  pruneAcknowledgedRelayIds,
  readPeerConnectionIceSnapshot,
  readSelectedCandidatePairSummary,
  rememberBoundedId,
  resolveTransportOptions,
  sanitizeDiagnosticCode,
  sanitizeIceStateSnapshot,
  teardownBroadcastChannel,
  trackRelayMessageId,
} from "./transportHelpers";

type ReconnectTerminalReason = "connection_lost" | "room_closed";

export interface ClientReconnectState {
  readonly state: "idle" | "reconnecting" | "migrating" | "offline";
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly reason: ReconnectTerminalReason | null;
}

interface ClientTransportCallbacks {
  onStatusChange: (status: PeerStatus) => void;
  onReconnectStateChange?: (state: ClientReconnectState) => void;
  onRoomSync: (room: SanitizedRoomState, serverNow: number) => void;
  onJoinAck: (msg: Extract<HostToClientMessage, { type: "JOIN_ACK" }>) => void;
  onKicked: (reason?: string, reasonCode?: KickReasonCode) => void;
  onReactionBurst?: (burst: ReactionBurst) => void;
  onHostPromotion?: (promotion: HostPromotionPayload) => void;
  onError: (
    code: ClientTransportErrorCode | HostErrorCode | (string & {}),
    message: string,
  ) => void;
  onHostDisconnected: () => void;
}

export interface ClientTransport {
  readonly status: PeerStatus;
  readonly isLocalTab: boolean;
  readonly reconnectState: ClientReconnectState;
  connect(
    roomCode: string,
    playerId: string,
    nickname: string,
    isRejoin?: boolean,
    reconnectToken?: string,
    avatar?: PlayerAvatar,
    asSpectator?: boolean,
  ): void;
  reconnect(): boolean;
  updateAvatar?(avatarEmoji: AvatarEmoji, avatarColor: AvatarColor): boolean;
  sendReaction?(emoji: ReactionEmoji): boolean;
  updateNickname?(nickname: string): boolean;
  rerollNickname?(): boolean;
  setReady?(ready: boolean): boolean;
  claimSeat?(nickname?: string, avatar?: PlayerAvatar): boolean;
  submitGuess(round: number, guess: string): Promise<boolean>;
  leave(): void;
  getDiagnostics?(): readonly TransportDiagnosticEvent[];
  dispose(): void;
}

interface ClientTransportOptions extends BaseTransportOptions {
  maxReconnectAttempts?: number;
  reconnectBaseDelayMs?: number;
  maxPeerUnavailableRetries?: number;
  peerUnavailableRetryDelayMs?: number;
  connectTimeoutMs?: number;
  localProbeTimeoutMs?: number;
  relayHandshakePollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  getLocale?: () => UiLocale;
}

export function createClientTransport(
  callbacks: ClientTransportCallbacks,
  options: ClientTransportOptions = {},
): ClientTransport {
  const transportOptions = resolveTransportOptions(options);
  const maxReconnectAttempts = options.maxReconnectAttempts ?? MAX_CLIENT_RECONNECT_ATTEMPTS;
  const reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS;
  const maxPeerUnavailableRetries =
    options.maxPeerUnavailableRetries ?? MAX_PEER_UNAVAILABLE_RETRIES;
  const peerUnavailableRetryDelayMs =
    options.peerUnavailableRetryDelayMs ?? DEFAULT_PEER_UNAVAILABLE_RETRY_DELAY_MS;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const localProbeTimeoutMs = options.localProbeTimeoutMs ?? DEFAULT_LOCAL_PROBE_TIMEOUT_MS;
  const relayHandshakePollIntervalMs =
    options.relayHandshakePollIntervalMs ??
    (transportOptions.relayPollIntervalMs > 0
      ? Math.min(DEFAULT_RELAY_HANDSHAKE_POLL_INTERVAL_MS, transportOptions.relayPollIntervalMs)
      : 0);
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;

  let tabSenderId = createUniqueSenderId();

  let currentStatus: PeerStatus = "idle";
  let currentReconnectState: ClientReconnectState = {
    state: "idle",
    attempt: 0,
    maxAttempts: maxReconnectAttempts,
    reason: null,
  };
  let localTabMode = false;
  let relayMode = false;
  let lastTransportMode: "local" | "relay" | "peer" | null = null;
  let disposed = false;

  let roomCode = "";
  let playerId = "";
  let nickname = "";
  let avatar: PlayerAvatar | undefined;
  let asSpectatorMode = false;
  let reconnectToken: string | undefined;
  let hasJoinedOnce = false;
  let kicked = false;
  let leftIntentionally = false;
  let reconnectAttempts = 0;
  let peerUnavailableAttempts = 0;

  let lastSyncVersion = -1;
  let lastSyncUpdatedAt = -1;

  let activePeer: PeerLike | null = null;
  let activeConn: DataConnectionLike | null = null;
  let peerInitSeq = 0;
  let broadcastChannel: BroadcastChannelLike | null = null;

  let relayClientToken: string | null = null;
  let relayLastOutboxSeq = 0;
  let relayLastReactionSeq = 0;
  const relayPoll = createRelayPollController();
  let relayPollIntervalActiveMs: number | null = null;
  let relayStreamActive = false;
  let relayHandshakePending = false;
  let relayHandshakeStepDownTimer: ReturnType<typeof setTimeout> | null = null;
  let relayConsecutiveErrors = 0;
  let lastAutoRejoinAt = 0;
  let relayPendingAckIds: string[] = [];
  const relaySeenMessageIds = new Set<string>();

  let probeTimer: ReturnType<typeof setTimeout> | null = null;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  let pongDeadlineTimer: ReturnType<typeof setTimeout> | null = null;

  function setStatus(next: PeerStatus): void {
    currentStatus = next;
    if (!disposed) {
      callbacks.onStatusChange(next);
    }
  }

  function setReconnectState(next: ClientReconnectState): void {
    currentReconnectState = next;
    if (!disposed) {
      callbacks.onReconnectStateChange?.(next);
    }
  }

  function resetConnectionState(opts: {
    preserveLastTransportMode: boolean;
    reconnectState: ClientReconnectState["state"];
    attempt: number;
    reason: ReconnectTerminalReason | null;
    status: PeerStatus;
    notify: boolean;
  }): void {
    localTabMode = false;
    relayMode = false;
    if (!opts.preserveLastTransportMode) {
      lastTransportMode = null;
    }
    relayClientToken = null;
    lastSyncVersion = -1;
    lastSyncUpdatedAt = -1;
    const nextReconnectState: ClientReconnectState = {
      state: opts.reconnectState,
      attempt: opts.attempt,
      maxAttempts: maxReconnectAttempts,
      reason: opts.reason,
    };
    if (opts.notify) {
      setReconnectState(nextReconnectState);
      setStatus(opts.status);
    } else {
      currentReconnectState = nextReconnectState;
      currentStatus = opts.status;
    }
  }

  function getCurrentTransportMode(): TransportMode {
    if (localTabMode) return "local";
    if (relayMode) return "relay";
    return lastTransportMode ?? "peer";
  }

  const diagnostics = createTransportDiagnosticEmitter({
    role: "client",
    getRoomCode: () => roomCode,
    isDisposed: () => disposed,
    getDefaultMode: getCurrentTransportMode,
    onDiagnostic: transportOptions.onDiagnostic,
    diagnosticBufferSize: transportOptions.diagnosticBufferSize,
  });
  const emitDiagnostic = diagnostics.emit;

  interface DisconnectDiagnosticMeta extends IceStateSnapshot {
    mode?: TransportMode;
    offlineReason?: TransportOfflineReason;
    peerErrorType?: string;
    httpStatus?: number;
    errorCode?: string;
    rttMs?: number;
    requestId?: string;
  }

  function emitOfflineDiagnostic(
    reason: ReconnectTerminalReason,
    mode: TransportMode,
    meta?: DisconnectDiagnosticMeta,
  ): void {
    emitDiagnostic({
      kind: "offline",
      mode,
      reason: meta?.offlineReason ?? reason,
      reconnectCount: reconnectAttempts,
      peerErrorType: meta?.peerErrorType,
      httpStatus: meta?.httpStatus,
      errorCode: meta?.errorCode,
      rttMs: meta?.rttMs,
      requestId: meta?.requestId,
      ...sanitizeIceStateSnapshot(meta),
    });
  }

  function enterTerminalOffline(
    reason: ReconnectTerminalReason,
    meta?: DisconnectDiagnosticMeta,
  ): void {
    emitOfflineDiagnostic(reason, meta?.mode ?? getCurrentTransportMode(), meta);
    clearAllTimers();
    closePeerResources();
    closeBroadcastChannel(false);
    resetConnectionState({
      preserveLastTransportMode: true,
      reconnectState: "offline",
      attempt: reconnectAttempts,
      reason,
      status: "offline",
      notify: true,
    });
    if (!disposed) {
      callbacks.onHostDisconnected();
    }
  }

  function failPreJoinRelayError(
    errorCode: Extract<ClientTransportErrorCode, "ROOM_CLOSED" | "ROOM_NOT_FOUND">,
    meta: {
      httpStatus: number;
      rttMs?: number;
      requestId?: string;
    },
  ): void {
    emitDiagnostic({
      kind: "relay_open_failed",
      mode: "relay",
      httpStatus: meta.httpStatus,
      errorCode,
      rttMs: meta.rttMs,
      requestId: meta.requestId,
      terminalStatus: "error",
    });
    clearAllTimers();
    closePeerResources();
    closeBroadcastChannel(false);
    const shouldNotifyReconnectReset = currentReconnectState.state !== "idle";
    resetConnectionState({
      preserveLastTransportMode: false,
      reconnectState: "idle",
      attempt: 0,
      reason: null,
      status: "error",
      notify: shouldNotifyReconnectReset,
    });
    if (!shouldNotifyReconnectReset) {
      setStatus("error");
    }
    if (!disposed) {
      callbacks.onError(
        errorCode,
        errorCode === "ROOM_CLOSED"
          ? "The host closed the room"
          : "Room not found or host closed the room",
      );
    }
  }

  function clearTimer(handle: ReturnType<typeof setTimeout> | null): null {
    if (handle !== null) {
      clearTimeout(handle);
    }
    return null;
  }

  function stopHeartbeat(): void {
    if (heartbeatInterval !== null) {
      clearInterval(heartbeatInterval);
      heartbeatInterval = null;
    }
    pongDeadlineTimer = clearTimer(pongDeadlineTimer);
  }

  function syncRelayPollInterval(): void {
    if (disposed || kicked || leftIntentionally || !relayMode) {
      relayPoll.stop();
      relayPollIntervalActiveMs = null;
      return;
    }
    if (transportOptions.relayPollIntervalMs <= 0) {
      relayPoll.start(pollRelayOutbox, 0, false);
      relayPollIntervalActiveMs = null;
      return;
    }
    const desired = relayStreamActive
      ? transportOptions.relayStreamHeartbeatPollIntervalMs
      : relayHandshakePending
        ? relayHandshakePollIntervalMs
        : transportOptions.relayPollIntervalMs;
    if (relayPollIntervalActiveMs === desired) {
      return;
    }
    relayPollIntervalActiveMs = desired;
    const hiddenIntervalMs = relayStreamActive
      ? Math.max(transportOptions.relayHiddenPollIntervalMs, desired)
      : transportOptions.relayHiddenPollIntervalMs;
    relayPoll.start(pollRelayOutbox, desired, false, hiddenIntervalMs);
  }

  const relayStream = createRelayStreamController({
    fetchFn: transportOptions.relayFetch,
    endpoint: transportOptions.relayStreamEndpoint,
    getRequestBody: () => {
      if (disposed || kicked || leftIntentionally || !relayMode || !roomCode || !relayClientToken) {
        return null;
      }
      return {
        role: "client",
        code: roomCode,
        senderId: tabSenderId,
        clientToken: relayClientToken,
        afterSeq: relayLastOutboxSeq,
        afterReactionSeq: relayLastReactionSeq,
        ...(hasJoinedOnce && lastSyncVersion >= 0 ? { sinceVersion: lastSyncVersion } : {}),
      };
    },
    onOpen: () => {
      if (disposed || kicked || leftIntentionally || !relayMode) return;
      relayStreamActive = true;
      relayConsecutiveErrors = 0;
      syncRelayPollInterval();
    },
    onClose: () => {
      if (!relayStreamActive) return;
      relayStreamActive = false;
      if (!disposed && !kicked && !leftIntentionally && relayMode) {
        syncRelayPollInterval();
      }
    },
    onEvent: (eventName, rawData) => {
      if (disposed || kicked || leftIntentionally || !relayMode || !rawData) return;
      if (typeof rawData !== "object") return;
      const data = rawData as Record<string, unknown>;
      relayConsecutiveErrors = 0;

      switch (eventName) {
        case "outbox": {
          const messages = Array.isArray(data["messages"])
            ? (data["messages"] as Array<{ id?: string; seq: number; payload: unknown }>)
            : [];
          for (const item of messages) {
            if (!trackRelayMessageId(item.id, relayPendingAckIds, relaySeenMessageIds)) {
              continue;
            }
            if (typeof item.seq === "number" && item.seq > relayLastOutboxSeq) {
              relayLastOutboxSeq = item.seq;
            }
            handleHostMessage(item.payload);
          }
          return;
        }
        case "room_sync": {
          const roomSync = data["roomSync"] as
            | { room?: SanitizedRoomState; serverNow?: number }
            | null
            | undefined;
          if (!roomSync || typeof roomSync !== "object" || !roomSync.room) return;
          if (currentReconnectState.state === "migrating") {
            emitDiagnostic({
              kind: "host_failover",
              mode: "relay",
              action: "host_migration_resolved",
              ok: true,
            });
            setReconnectState({
              state: "idle",
              attempt: 0,
              maxAttempts: maxReconnectAttempts,
              reason: null,
            });
          }
          handleHostMessage({
            type: "SYNC_ROOM",
            room: roomSync.room,
            serverNow:
              typeof roomSync.serverNow === "number" && Number.isFinite(roomSync.serverNow)
                ? roomSync.serverNow
                : Date.now(),
          });
          return;
        }
        case "reactions": {
          if (!hasJoinedOnce) return;
          const reactionSeq = data["reactionSeq"];
          if (
            typeof reactionSeq === "number" &&
            Number.isFinite(reactionSeq) &&
            reactionSeq > relayLastReactionSeq
          ) {
            relayLastReactionSeq = reactionSeq;
          }
          const reactions = Array.isArray(data["reactions"])
            ? (data["reactions"] as Array<{ id?: string; seq: number; payload: unknown }>)
            : [];
          for (const item of reactions) {
            if (typeof item.id === "string" && item.id.length > 0) {
              if (!rememberBoundedId(relaySeenMessageIds, item.id)) {
                continue;
              }
            }
            if (
              typeof item.seq === "number" &&
              Number.isFinite(item.seq) &&
              item.seq > relayLastReactionSeq
            ) {
              relayLastReactionSeq = item.seq;
            }
            handleHostMessage(item.payload);
          }
          return;
        }
        case "host_promotion": {
          const hostPromotion = data["hostPromotion"] as HostPromotionPayload | null | undefined;
          if (
            hostPromotion &&
            typeof hostPromotion === "object" &&
            typeof hostPromotion.hostToken === "string" &&
            hostPromotion.hostToken.length > 0 &&
            hostPromotion.baseRoom &&
            typeof hostPromotion.baseRoom.room === "object" &&
            hostPromotion.baseRoom.room !== null
          ) {
            emitDiagnostic({
              kind: "host_failover",
              mode: "relay",
              action: "host_promotion",
              ok: true,
            });
            stopRelayPolling();
            relayMode = false;
            setReconnectState({
              state: "idle",
              attempt: 0,
              maxAttempts: maxReconnectAttempts,
              reason: null,
            });
            callbacks.onHostPromotion?.(hostPromotion);
          }
          return;
        }
        case "host_migrating": {
          if (currentReconnectState.state !== "migrating") {
            emitDiagnostic({
              kind: "host_failover",
              mode: "relay",
              action: "host_migrating",
              ok: true,
            });
          }
          setReconnectState({
            state: "migrating",
            attempt: 0,
            maxAttempts: maxReconnectAttempts,
            reason: null,
          });
          return;
        }
        case "room_closed": {
          if (hasJoinedOnce) {
            enterTerminalOffline("room_closed", {
              mode: "relay",
              httpStatus: 410,
              errorCode: "ROOM_CLOSED",
            });
          } else {
            failPreJoinRelayError("ROOM_CLOSED", { httpStatus: 410 });
          }
          return;
        }
        default:
          return;
      }
    },
    onTerminalError: (err) => {
      if (disposed || kicked || leftIntentionally || !relayMode) return;
      if (err.status === 410 && (!err.error || err.error === "ROOM_CLOSED")) {
        if (hasJoinedOnce) {
          enterTerminalOffline("room_closed", {
            mode: "relay",
            httpStatus: 410,
            errorCode: "ROOM_CLOSED",
          });
        } else {
          failPreJoinRelayError("ROOM_CLOSED", { httpStatus: 410 });
        }
        return;
      }
      if (err.status === 404 && err.error === "ROOM_NOT_FOUND") {
        if (hasJoinedOnce) {
          handleUnexpectedDisconnect({
            mode: "relay",
            httpStatus: 404,
            errorCode: "ROOM_NOT_FOUND",
          });
          return;
        }
        failPreJoinRelayError("ROOM_NOT_FOUND", { httpStatus: 404 });
      }
    },
  });

  function stopRelayPolling(): void {
    relayHandshakeStepDownTimer = clearTimer(relayHandshakeStepDownTimer);
    relayHandshakePending = false;
    relayStream.stop();
    relayStreamActive = false;
    relayPoll.stop();
    relayPollIntervalActiveMs = null;
    relayConsecutiveErrors = 0;
    relayPendingAckIds = [];
    relaySeenMessageIds.clear();
  }

  function clearAllTimers(): void {
    probeTimer = clearTimer(probeTimer);
    connectTimer = clearTimer(connectTimer);
    reconnectTimer = clearTimer(reconnectTimer);
    stopHeartbeat();
    stopRelayPolling();
  }

  function closePeerResources(): void {
    peerInitSeq += 1;
    const conn = activeConn;
    const peer = activePeer;
    activeConn = null;
    activePeer = null;

    if (conn) {
      try {
        conn.close();
      } catch {
        // benign-catch: ignore close errors on already-closed peer connection
      }
    }
    if (peer) {
      try {
        peer.destroy();
      } catch {
        // benign-catch: ignore destroy errors during peer cleanup
      }
    }
  }

  function closeBroadcastChannel(notifyTabClosed: boolean): void {
    const channel = broadcastChannel;
    broadcastChannel = null;
    if (!channel) return;

    const closeEnvelope: BroadcastEnvelope | undefined =
      notifyTabClosed && localTabMode && hasJoinedOnce && roomCode
        ? {
            channel: BROADCAST_CHANNEL_NAME,
            roomCode,
            direction: "tab_closed",
            senderId: tabSenderId,
          }
        : undefined;

    teardownBroadcastChannel(channel, closeEnvelope);
  }

  function getClientLocale(): UiLocale | undefined {
    const candidate = options.getLocale?.();
    return isValidUiLocale(candidate) ? candidate : undefined;
  }

  function applyHandshakeProfileFields<
    T extends {
      avatarEmoji?: AvatarEmoji;
      avatarColor?: AvatarColor;
      asSpectator?: boolean;
      locale?: UiLocale;
    },
  >(msg: T): T {
    if (avatar && isValidAvatarEmoji(avatar.emoji)) {
      msg.avatarEmoji = avatar.emoji;
    }
    if (avatar && isValidAvatarColor(avatar.color)) {
      msg.avatarColor = avatar.color;
    }
    if (asSpectatorMode) {
      msg.asSpectator = true;
    }
    const clientLocale = getClientLocale();
    if (clientLocale) {
      msg.locale = clientLocale;
    }
    return msg;
  }

  function buildHandshakeMessage(useRejoin: boolean): ClientToHostMessage {
    if (!useRejoin) {
      return applyHandshakeProfileFields<Extract<ClientToHostMessage, { type: "JOIN" }>>({
        type: "JOIN",
        playerId,
        nickname,
      });
    }
    const msg: Extract<ClientToHostMessage, { type: "REJOIN" }> = {
      type: "REJOIN",
      playerId,
    };
    if (nickname) {
      msg.nickname = nickname;
    }
    if (reconnectToken) {
      msg.reconnectToken = reconnectToken;
    }
    return applyHandshakeProfileFields(msg);
  }

  function sendClientMessage(msg: ClientToHostMessage): boolean {
    if (!isValidClientMessage(msg)) return false;

    if (localTabMode) {
      if (!broadcastChannel || !roomCode) return false;
      const env: BroadcastEnvelope = {
        channel: BROADCAST_CHANNEL_NAME,
        roomCode,
        direction: "c2h",
        senderId: tabSenderId,
        payload: msg,
      };
      try {
        broadcastChannel.postMessage(env);
        return true;
      } catch (err) {
        emitDiagnostic({
          kind: "transport_error",
          mode: "local",
          failureStage: "broadcast_send",
          errorKind: classifyErrorKind(err),
        });
        return false;
      }
    }

    if (relayMode) {
      if (!transportOptions.relayFetch || !roomCode || !relayClientToken) return false;
      const targetCode = roomCode;
      void postRelayJsonWithTiming(transportOptions.relayFetch, transportOptions.relayEndpoint, {
        action: "client_send",
        code: targetCode,
        senderId: tabSenderId,
        clientToken: relayClientToken,
        payload: msg,
      }).then(({ response, rttMs, httpStatus, requestId, errorCode }) => {
        if (disposed || kicked || leftIntentionally || targetCode !== roomCode) return;
        if (response) {
          emitDiagnostic({
            kind: "relay_rtt",
            mode: "relay",
            action: "client_send",
            rttMs,
            ok: response.ok,
            httpStatus,
          });
        }
        if (!response) {
          emitDiagnostic({
            kind: "relay_write_failed",
            mode: "relay",
            action: "client_send",
            errorCode: "NETWORK_ERROR",
            rttMs,
            requestId,
          });
        } else if (!response.ok) {
          emitDiagnostic({
            kind: "relay_write_failed",
            mode: "relay",
            action: "client_send",
            httpStatus,
            ...(errorCode ? { errorCode } : {}),
            rttMs,
            requestId,
          });
        }
      });
      return true;
    }

    if (!activeConn?.open) return false;
    try {
      activeConn.send(msg);
      return true;
    } catch (err) {
      emitDiagnostic({
        kind: "transport_error",
        mode: "peer",
        failureStage: "peer_send",
        errorKind: classifyErrorKind(err),
      });
      return false;
    }
  }

  function startHeartbeat(): void {
    stopHeartbeat();
    if (relayMode || heartbeatIntervalMs <= 0 || disposed) return;

    heartbeatInterval = setInterval(() => {
      if (disposed || currentStatus !== "ready") {
        stopHeartbeat();
        return;
      }

      const sent = sendClientMessage({
        type: "PING",
        playerId,
        ts: Date.now(),
      });

      if (!sent) {
        handleUnexpectedDisconnect({ errorCode: "HEARTBEAT_SEND_FAILED" });
        return;
      }

      if (pongDeadlineTimer === null && heartbeatTimeoutMs > 0) {
        pongDeadlineTimer = setTimeout(() => {
          pongDeadlineTimer = null;
          if (!disposed && currentStatus === "ready") {
            handleUnexpectedDisconnect({
              offlineReason: "heartbeat_timeout",
              errorCode: "HEARTBEAT_TIMEOUT",
            });
          }
        }, heartbeatTimeoutMs);
      }
    }, heartbeatIntervalMs);
  }

  function handleUnexpectedDisconnect(meta?: DisconnectDiagnosticMeta): void {
    if (disposed || kicked || leftIntentionally) return;

    const wasLocalTab = localTabMode;
    const wasRelay = relayMode || lastTransportMode === "relay";
    const disconnectMode: TransportMode =
      meta?.mode ?? (wasLocalTab ? "local" : wasRelay ? "relay" : "peer");
    const iceSnapshot: IceStateSnapshot =
      disconnectMode === "peer"
        ? { ...readPeerConnectionIceSnapshot(activeConn), ...sanitizeIceStateSnapshot(meta) }
        : {};
    const enrichedMeta: DisconnectDiagnosticMeta | undefined =
      meta || Object.keys(iceSnapshot).length > 0 ? { ...meta, ...iceSnapshot } : undefined;

    connectTimer = clearTimer(connectTimer);
    stopHeartbeat();
    stopRelayPolling();
    closePeerResources();
    lastSyncVersion = -1;
    lastSyncUpdatedAt = -1;

    if (wasLocalTab) {
      enterTerminalOffline("room_closed", { ...enrichedMeta, mode: "local" });
      return;
    }

    if (!hasJoinedOnce) {
      emitOfflineDiagnostic("connection_lost", disconnectMode, enrichedMeta);
      relayMode = false;
      relayClientToken = null;
      setStatus("offline");
      callbacks.onError(
        "CONNECTION_FAILED" satisfies ClientTransportErrorCode,
        "Unable to connect to the host",
      );
      return;
    }

    if (wasRelay) {
      relayMode = false;
      relayClientToken = null;
    }

    if (reconnectAttempts < maxReconnectAttempts) {
      reconnectAttempts += 1;
      const delay = reconnectBaseDelayMs * 2 ** (reconnectAttempts - 1);
      if (meta?.errorCode === "HEARTBEAT_TIMEOUT" || meta?.errorCode === "HEARTBEAT_SEND_FAILED") {
        emitDiagnostic({
          kind: "peer_error",
          mode: disconnectMode,
          source: "connection",
          peerErrorType: meta.errorCode,
          reconnectCount: reconnectAttempts,
          ...iceSnapshot,
        });
      }
      emitDiagnostic({
        kind: "reconnect_attempt",
        mode: disconnectMode,
        attempt: reconnectAttempts,
        maxAttempts: maxReconnectAttempts,
        delayMs: delay,
      });
      setReconnectState({
        state: "reconnecting",
        attempt: reconnectAttempts,
        maxAttempts: maxReconnectAttempts,
        reason: null,
      });
      setStatus("reconnecting");
      reconnectTimer = clearTimer(reconnectTimer);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (disposed || kicked || leftIntentionally) return;
        if (wasRelay && transportOptions.relayFetch) {
          tabSenderId = createUniqueSenderId();
          tryRelayOrFallbackToPeer(true, true);
        } else {
          startPeerConnection(true);
        }
      }, delay);
      return;
    }

    enterTerminalOffline("connection_lost", { ...enrichedMeta, mode: disconnectMode });
  }

  function handleHostMessage(raw: unknown): void {
    if (disposed) return;
    if (!isValidHostMessage(raw)) return;

    // Any valid message from the host proves the link is alive
    pongDeadlineTimer = clearTimer(pongDeadlineTimer);

    switch (raw.type) {
      case "JOIN_ACK": {
        if (raw.playerId !== playerId) return;
        connectTimer = clearTimer(connectTimer);

        if (!raw.accepted) {
          const rejectMode: TransportMode = localTabMode ? "local" : relayMode ? "relay" : "peer";
          const safeReasonCode = raw.reasonCode
            ? sanitizeDiagnosticCode(raw.reasonCode)
            : undefined;
          emitDiagnostic({
            kind: "join_rejected",
            mode: rejectMode,
            ...(safeReasonCode ? { errorCode: safeReasonCode, reason: safeReasonCode } : {}),
          });
          leftIntentionally = true;
          stopHeartbeat();
          stopRelayPolling();
          closePeerResources();
          closeBroadcastChannel(false);
          relayMode = false;
          relayClientToken = null;
          setStatus("error");
          callbacks.onJoinAck(raw);
          callbacks.onError(
            "JOIN_REJECTED" satisfies ClientTransportErrorCode,
            raw.reason ?? "Room join was rejected",
          );
          return;
        }

        hasJoinedOnce = true;
        reconnectAttempts = 0;
        peerUnavailableAttempts = 0;
        lastTransportMode = localTabMode ? "local" : relayMode ? "relay" : "peer";
        if (raw.role === "player" || raw.role === "spectator") {
          asSpectatorMode = raw.role === "spectator";
        }
        if (raw.assignedNickname) {
          nickname = raw.assignedNickname;
        }
        if (raw.reconnectToken) {
          reconnectToken = raw.reconnectToken;
        }
        if (raw.room) {
          lastSyncVersion = raw.room.version;
          lastSyncUpdatedAt = raw.room.updatedAt;
        }

        setReconnectState({
          state: "idle",
          attempt: 0,
          maxAttempts: maxReconnectAttempts,
          reason: null,
        });
        if (relayMode && relayHandshakePending) {
          relayHandshakePending = false;
          relayHandshakeStepDownTimer = clearTimer(relayHandshakeStepDownTimer);
          syncRelayPollInterval();
        }
        setStatus("ready");
        callbacks.onJoinAck(raw);
        startHeartbeat();
        return;
      }

      case "SYNC_ROOM": {
        if (
          raw.room.code === roomCode &&
          ((raw.room.version < lastSyncVersion && raw.room.updatedAt < lastSyncUpdatedAt) ||
            (raw.room.version === lastSyncVersion && raw.room.updatedAt === lastSyncUpdatedAt))
        ) {
          return;
        }
        lastSyncVersion = raw.room.version;
        lastSyncUpdatedAt = raw.room.updatedAt;
        const selfPlayer = getOwnRecordValue(raw.room.players, playerId);
        if (selfPlayer) {
          asSpectatorMode = false;
          if (selfPlayer.nickname) {
            nickname = selfPlayer.nickname;
          }
        }
        const selfSpectator = getOwnRecordValue(raw.room.spectators, playerId);
        const isSelfDisconnected =
          (selfPlayer && !selfPlayer.connected) || (selfSpectator && !selfSpectator.connected);
        if (
          relayMode &&
          hasJoinedOnce &&
          isSelfDisconnected &&
          Date.now() - lastAutoRejoinAt > 2000
        ) {
          lastAutoRejoinAt = Date.now();
          sendClientMessage(buildHandshakeMessage(true));
        }
        callbacks.onRoomSync(raw.room, raw.serverNow);
        return;
      }

      case "KICKED": {
        if (raw.playerId !== playerId) return;
        emitDiagnostic({
          kind: "offline",
          mode: getCurrentTransportMode(),
          reason: "kicked",
          reconnectCount: reconnectAttempts,
        });
        kicked = true;
        clearAllTimers();
        closePeerResources();
        closeBroadcastChannel(false);
        localTabMode = false;
        relayMode = false;
        relayClientToken = null;
        setStatus("offline");
        if (raw.reasonCode !== undefined) {
          callbacks.onKicked(raw.reason, raw.reasonCode);
        } else {
          callbacks.onKicked(raw.reason);
        }
        return;
      }

      case "REACTION_BURST": {
        callbacks.onReactionBurst?.({
          playerId: raw.playerId,
          nickname: raw.nickname,
          avatarEmoji: raw.avatarEmoji,
          avatarColor: raw.avatarColor,
          emoji: raw.emoji,
          sentAt: raw.sentAt,
        });
        return;
      }

      case "PONG": {
        // Deadline already cleared above
        if (typeof raw.ts === "number" && Number.isFinite(raw.ts) && raw.ts > 0) {
          emitDiagnostic({
            kind: "heartbeat_rtt",
            mode: getCurrentTransportMode(),
            rttMs: Math.max(0, Date.now() - raw.ts),
          });
        }
        return;
      }

      case "ERROR": {
        if (
          raw.code === "UNAUTHORIZED" &&
          relayMode &&
          hasJoinedOnce &&
          Date.now() - lastAutoRejoinAt > 2000
        ) {
          lastAutoRejoinAt = Date.now();
          sendClientMessage(buildHandshakeMessage(true));
          return;
        }
        callbacks.onError(raw.code, raw.message);
        return;
      }
    }
  }

  function armConnectTimeout(): void {
    connectTimer = clearTimer(connectTimer);
    if (connectTimeoutMs <= 0) return;

    connectTimer = setTimeout(() => {
      connectTimer = null;
      if (disposed || kicked || leftIntentionally) return;
      if (currentStatus === "ready") return;

      const mode = getCurrentTransportMode();
      const iceSnapshot = mode === "peer" ? readPeerConnectionIceSnapshot(activeConn) : {};
      emitDiagnostic({
        kind: "connect_timeout",
        mode,
        timeoutMs: connectTimeoutMs,
        reconnectCount: reconnectAttempts,
        ...iceSnapshot,
      });

      if (hasJoinedOnce && !localTabMode) {
        handleUnexpectedDisconnect({ mode, ...iceSnapshot });
        return;
      }

      emitDiagnostic({
        kind: "offline",
        mode,
        reason: "connect_timeout",
        reconnectCount: reconnectAttempts,
        ...iceSnapshot,
      });
      closePeerResources();
      closeBroadcastChannel(false);
      stopRelayPolling();
      localTabMode = false;
      relayMode = false;
      relayClientToken = null;
      setStatus("offline");
      callbacks.onError(
        "CONNECT_TIMEOUT" satisfies ClientTransportErrorCode,
        "Connection to host timed out",
      );
    }, connectTimeoutMs);
  }

  function attachPeerListeners(peer: PeerLike, useRejoin: boolean): void {
    activePeer = peer;

    peer.on("open", () => {
      if (disposed || activePeer !== peer) return;

      let conn: DataConnectionLike;
      try {
        conn = peer.connect(peerIdForRoom(roomCode), {
          reliable: true,
          serialization: "json",
        });
      } catch (err) {
        emitDiagnostic({
          kind: "transport_error",
          mode: "peer",
          failureStage: "peer_connect",
          errorKind: classifyErrorKind(err),
        });
        handleUnexpectedDisconnect();
        return;
      }

      activeConn = conn;

      let handshakeSent = false;
      let candidatePairCaptured = false;
      const captureCandidatePair = (): void => {
        if (candidatePairCaptured || disposed || activeConn !== conn) return;
        candidatePairCaptured = true;
        if (!hasPeerConnectionGetStats(conn)) return;
        void readSelectedCandidatePairSummary(conn)
          .then((summary) => {
            if (!summary || disposed || activeConn !== conn) return;
            emitDiagnostic({
              kind: "ice_candidate_pair",
              mode: "peer",
              ...summary,
              ...readPeerConnectionIceSnapshot(conn),
            });
          })
          .catch(() => {
            // benign-catch: one-shot client ICE stats capture must never disrupt connection setup
          });
      };

      const sendHandshake = (): void => {
        if (handshakeSent || disposed || activeConn !== conn) return;
        handshakeSent = true;
        captureCandidatePair();
        const msg = buildHandshakeMessage(useRejoin);
        if (!sendClientMessage(msg)) {
          connectTimer = clearTimer(connectTimer);
          closePeerResources();
          setStatus("error");
          callbacks.onError(
            "INVALID_JOIN_PAYLOAD" satisfies ClientTransportErrorCode,
            "Invalid join payload",
          );
        }
      };

      conn.on("open", sendHandshake);

      conn.on("data", (rawData: unknown) => {
        if (disposed || activeConn !== conn) return;
        handleHostMessage(rawData);
      });

      conn.on("close", () => {
        if (disposed || activeConn !== conn) return;
        handleUnexpectedDisconnect();
      });

      conn.on("error", (err: PeerErrorLike) => {
        if (disposed || activeConn !== conn) return;
        const peerErrorType = sanitizeDiagnosticCode(err?.type);
        const iceSnapshot = readPeerConnectionIceSnapshot(conn);
        emitDiagnostic({
          kind: "peer_error",
          mode: "peer",
          source: "connection",
          peerErrorType,
          reconnectCount: reconnectAttempts,
          ...iceSnapshot,
        });
        handleUnexpectedDisconnect({ mode: "peer", peerErrorType, ...iceSnapshot });
      });

      // Handle synchronously-open mock or pre-opened connection
      if (conn.open) {
        sendHandshake();
      }
    });

    peer.on("error", (err: PeerErrorLike) => {
      if (disposed || activePeer !== peer) return;
      const errType = err?.type ?? "";
      const peerErrorType = sanitizeDiagnosticCode(errType);
      const iceSnapshot = readPeerConnectionIceSnapshot(activeConn);

      if (errType === "peer-unavailable" && !hasJoinedOnce) {
        if (peerUnavailableAttempts < maxPeerUnavailableRetries) {
          emitDiagnostic({
            kind: "peer_error",
            mode: "peer",
            source: "peer",
            peerErrorType,
            reconnectCount: reconnectAttempts,
            ...iceSnapshot,
          });
          peerUnavailableAttempts += 1;
          connectTimer = clearTimer(connectTimer);
          closePeerResources();
          reconnectTimer = clearTimer(reconnectTimer);
          const retryDelay = peerUnavailableRetryDelayMs * peerUnavailableAttempts;
          emitDiagnostic({
            kind: "peer_unavailable_retry",
            mode: "peer",
            attempt: peerUnavailableAttempts,
            maxAttempts: maxPeerUnavailableRetries,
            delayMs: retryDelay,
            peerErrorType,
          });
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            if (disposed || kicked || leftIntentionally) return;
            startPeerConnection(useRejoin);
          }, retryDelay);
          return;
        }
        emitDiagnostic({
          kind: "peer_error",
          mode: "peer",
          source: "peer",
          peerErrorType,
          reconnectCount: reconnectAttempts,
          terminal: true,
          ...iceSnapshot,
        });
        connectTimer = clearTimer(connectTimer);
        closePeerResources();
        setStatus("error");
        callbacks.onError(
          "PEER_UNAVAILABLE" satisfies ClientTransportErrorCode,
          "Room not found or host is offline",
        );
        return;
      }

      emitDiagnostic({
        kind: "peer_error",
        mode: "peer",
        source: "peer",
        peerErrorType,
        reconnectCount: reconnectAttempts,
        ...iceSnapshot,
      });

      handleUnexpectedDisconnect({ mode: "peer", peerErrorType, ...iceSnapshot });
    });

    peer.on("disconnected", () => {
      if (disposed || activePeer !== peer) return;
      const dataChannelOpen = hasJoinedOnce && activeConn?.open === true;
      emitDiagnostic({
        kind: "signaling_disconnected",
        mode: "peer",
        peerDestroyed: peer.destroyed === true,
        dataChannelOpen,
        reconnectCount: reconnectAttempts,
        ...readPeerConnectionIceSnapshot(activeConn),
      });
      // If the WebRTC DataChannel is already open & authenticated, do NOT kill the live
      // P2P session just because the PeerJS signaling WebSocket idled out; heartbeat monitors P2P.
      if (dataChannelOpen) {
        return;
      }
      if (hasJoinedOnce) {
        handleUnexpectedDisconnect();
      }
    });
  }

  function startPeerConnection(useRejoin: boolean): void {
    closePeerResources();
    if (disposed || kicked || leftIntentionally) return;

    armConnectTimeout();

    const initSeq = ++peerInitSeq;

    let peerOrPromise: PeerLike | Promise<PeerLike>;
    try {
      peerOrPromise = transportOptions.peerFactory
        ? transportOptions.peerFactory()
        : createDefaultPeer();
    } catch (err) {
      emitDiagnostic({
        kind: "transport_error",
        mode: "peer",
        failureStage: "peer_init",
        errorKind: classifyErrorKind(err),
      });
      connectTimer = clearTimer(connectTimer);
      handleUnexpectedDisconnect();
      return;
    }

    if (peerOrPromise instanceof Promise) {
      void peerOrPromise
        .then((peer) => {
          if (disposed || kicked || leftIntentionally || initSeq !== peerInitSeq) {
            try {
              peer.destroy();
            } catch {
              // benign-catch: ignore destroy errors on stale peer
            }
            return;
          }
          attachPeerListeners(peer, useRejoin);
        })
        .catch((err) => {
          emitDiagnostic({
            kind: "transport_error",
            mode: "peer",
            failureStage: "peer_init",
            errorKind: classifyErrorKind(err),
          });
          if (disposed || kicked || leftIntentionally || initSeq !== peerInitSeq) return;
          connectTimer = clearTimer(connectTimer);
          handleUnexpectedDisconnect();
        });
    } else {
      attachPeerListeners(peerOrPromise, useRejoin);
    }
  }

  function recordRelayPollFailure(meta?: {
    httpStatus?: number;
    errorCode?: string;
    rttMs?: number;
    requestId?: string;
  }): void {
    relayConsecutiveErrors += 1;
    emitDiagnostic(buildRelayPollFailedPayload(relayConsecutiveErrors, meta));
    if (relayConsecutiveErrors >= 5) {
      handleUnexpectedDisconnect({
        mode: "relay",
        httpStatus: meta?.httpStatus,
        errorCode: meta?.errorCode,
        rttMs: meta?.rttMs,
        requestId: meta?.requestId,
      });
    }
  }

  async function pollRelayOutbox(): Promise<void> {
    if (
      disposed ||
      kicked ||
      leftIntentionally ||
      !relayMode ||
      relayPoll.isInFlight ||
      !roomCode ||
      !relayClientToken
    ) {
      return;
    }
    const targetCode = roomCode;
    const token = relayClientToken;
    const ackBatch = relayPendingAckIds.slice();
    await relayPoll.run(async () => {
      let pollRequestId: string | undefined;
      try {
        const {
          response: res,
          rttMs,
          httpStatus,
          requestId,
          errorCode,
        } = await postRelayJsonWithTiming(
          transportOptions.relayFetch,
          transportOptions.relayEndpoint,
          {
            action: "client_poll",
            code: targetCode,
            senderId: tabSenderId,
            clientToken: token,
            afterSeq: relayLastOutboxSeq,
            afterReactionSeq: relayLastReactionSeq,
            ackIds: ackBatch.length > 0 ? ackBatch : undefined,
            ...(hasJoinedOnce && lastSyncVersion >= 0 ? { sinceVersion: lastSyncVersion } : {}),
          },
        );
        pollRequestId = requestId;

        if (disposed || kicked || leftIntentionally || !relayMode || targetCode !== roomCode) {
          return;
        }

        if (!res) {
          recordRelayPollFailure({ rttMs, errorCode: "NETWORK_ERROR", requestId });
          return;
        }

        emitDiagnostic({
          kind: "relay_rtt",
          mode: "relay",
          action: "client_poll",
          rttMs,
          ok: res.ok,
          httpStatus,
        });

        if (res.status === 410) {
          let parsedError = "ROOM_CLOSED";
          try {
            const errBody = (await res.json()) as { ok?: boolean; error?: string };
            if (typeof errBody?.error === "string" && errBody.error.length > 0) {
              parsedError = errBody.error;
            }
          } catch {
            // benign-catch: non-JSON 410 body still terminates room_closed
          }
          if (parsedError === "ROOM_CLOSED") {
            if (hasJoinedOnce) {
              enterTerminalOffline("room_closed", {
                mode: "relay",
                httpStatus: 410,
                errorCode: "ROOM_CLOSED",
                rttMs,
                requestId,
              });
            } else {
              failPreJoinRelayError("ROOM_CLOSED", {
                httpStatus: 410,
                rttMs,
                requestId,
              });
            }
            return;
          }
        }

        if (res.status === 404) {
          try {
            const errBody = (await res.json()) as { ok?: boolean; error?: string };
            if (errBody?.error === "ROOM_NOT_FOUND") {
              if (hasJoinedOnce) {
                handleUnexpectedDisconnect({
                  mode: "relay",
                  httpStatus: 404,
                  errorCode: "ROOM_NOT_FOUND",
                  rttMs,
                  requestId,
                });
                return;
              }
              failPreJoinRelayError("ROOM_NOT_FOUND", {
                httpStatus: 404,
                rttMs,
                requestId,
              });
              return;
            }
          } catch {
            // benign-catch: non-JSON 404 body falls through to default relay error handling
          }
        }

        if (!res.ok) {
          recordRelayPollFailure({ httpStatus, errorCode, rttMs, requestId });
          return;
        }

        const data = (await res.json()) as {
          ok?: boolean;
          messages?: Array<{ id?: string; seq: number; payload: unknown }>;
          roomSync?: { room: SanitizedRoomState; serverNow: number } | null;
          reactions?: Array<{ id?: string; seq: number; payload: unknown }>;
          reactionSeq?: number;
          hostPromotion?: HostPromotionPayload | null;
          hostMigrating?: boolean;
        };
        if (!data?.ok) {
          recordRelayPollFailure({
            httpStatus,
            rttMs,
            errorCode: "INVALID_RESPONSE",
            requestId,
          });
          return;
        }

        relayPendingAckIds = pruneAcknowledgedRelayIds(relayPendingAckIds, ackBatch);

        relayConsecutiveErrors = 0;

        if (
          data.hostPromotion &&
          typeof data.hostPromotion === "object" &&
          typeof data.hostPromotion.hostToken === "string" &&
          data.hostPromotion.hostToken.length > 0 &&
          data.hostPromotion.baseRoom &&
          typeof data.hostPromotion.baseRoom.room === "object" &&
          data.hostPromotion.baseRoom.room !== null
        ) {
          emitDiagnostic({
            kind: "host_failover",
            mode: "relay",
            action: "host_promotion",
            ok: true,
            httpStatus,
            rttMs,
            requestId,
          });
          stopRelayPolling();
          relayMode = false;
          setReconnectState({
            state: "idle",
            attempt: 0,
            maxAttempts: maxReconnectAttempts,
            reason: null,
          });
          callbacks.onHostPromotion?.(data.hostPromotion);
          return;
        }

        if (data.hostMigrating === true) {
          if (currentReconnectState.state !== "migrating") {
            emitDiagnostic({
              kind: "host_failover",
              mode: "relay",
              action: "host_migrating",
              ok: true,
              httpStatus,
              rttMs,
              requestId,
            });
          }
          setReconnectState({
            state: "migrating",
            attempt: 0,
            maxAttempts: maxReconnectAttempts,
            reason: null,
          });
        } else if (currentReconnectState.state === "migrating" && data.roomSync?.room) {
          emitDiagnostic({
            kind: "host_failover",
            mode: "relay",
            action: "host_migration_resolved",
            ok: true,
            httpStatus,
            rttMs,
            requestId,
          });
          setReconnectState({
            state: "idle",
            attempt: 0,
            maxAttempts: maxReconnectAttempts,
            reason: null,
          });
        }

        if (Array.isArray(data.messages)) {
          for (const item of data.messages) {
            if (!trackRelayMessageId(item.id, relayPendingAckIds, relaySeenMessageIds)) {
              continue;
            }
            if (typeof item.seq === "number" && item.seq > relayLastOutboxSeq) {
              relayLastOutboxSeq = item.seq;
            }
            handleHostMessage(item.payload);
          }
        }

        if (!disposed && !kicked && !leftIntentionally && relayMode && hasJoinedOnce) {
          if (
            typeof data.reactionSeq === "number" &&
            Number.isFinite(data.reactionSeq) &&
            data.reactionSeq > relayLastReactionSeq
          ) {
            relayLastReactionSeq = data.reactionSeq;
          }
          if (Array.isArray(data.reactions)) {
            for (const item of data.reactions) {
              if (typeof item.id === "string" && item.id.length > 0) {
                if (!rememberBoundedId(relaySeenMessageIds, item.id)) {
                  continue;
                }
              }
              if (
                typeof item.seq === "number" &&
                Number.isFinite(item.seq) &&
                item.seq > relayLastReactionSeq
              ) {
                relayLastReactionSeq = item.seq;
              }
              handleHostMessage(item.payload);
            }
          }
        }

        if (
          !disposed &&
          !kicked &&
          !leftIntentionally &&
          relayMode &&
          data.roomSync &&
          typeof data.roomSync === "object" &&
          data.roomSync.room
        ) {
          handleHostMessage({
            type: "SYNC_ROOM",
            room: data.roomSync.room,
            serverNow: data.roomSync.serverNow,
          });
        }
      } catch {
        // benign-catch: surfaced via typed relay_poll_failed diagnostic
        recordRelayPollFailure({ errorCode: "POLL_EXCEPTION", requestId: pollRequestId });
      }
    });
  }

  function tryRelayOrFallbackToPeer(useRejoin: boolean, relayOnly = false): void {
    if (disposed || kicked || leftIntentionally) return;
    if (!transportOptions.relayFetch) {
      if (relayOnly) {
        handleUnexpectedDisconnect({ mode: "relay", errorCode: "RELAY_UNAVAILABLE" });
        return;
      }
      startPeerConnection(useRejoin);
      return;
    }

    const msg = buildHandshakeMessage(useRejoin);

    if (!isValidClientMessage(msg)) {
      setStatus("error");
      callbacks.onError(
        "INVALID_JOIN_PAYLOAD" satisfies ClientTransportErrorCode,
        "Invalid join payload",
      );
      return;
    }

    const targetCode = roomCode;
    armConnectTimeout();

    void (async () => {
      const {
        response: res,
        rttMs,
        httpStatus,
        requestId,
      } = await postRelayJsonWithTiming(
        transportOptions.relayFetch,
        transportOptions.relayEndpoint,
        {
          action: "client_send",
          code: targetCode,
          senderId: tabSenderId,
          payload: msg,
        },
      );

      if (disposed || kicked || leftIntentionally || targetCode !== roomCode) {
        return;
      }

      if (res?.ok) {
        try {
          const data = (await res.json()) as { ok?: boolean; clientToken?: unknown };
          if (data?.ok && typeof data.clientToken === "string" && data.clientToken.length > 0) {
            relayClientToken = data.clientToken;
            relayMode = true;
            lastTransportMode = "relay";
            relayLastOutboxSeq = 0;
            relayLastReactionSeq = 0;
            relayConsecutiveErrors = 0;
            relayPendingAckIds = [];
            relaySeenMessageIds.clear();
            emitDiagnostic({
              kind: "relay_rtt",
              mode: "relay",
              action: "client_send",
              rttMs,
              ok: true,
              httpStatus,
            });
            relayHandshakePending = true;
            relayHandshakeStepDownTimer = clearTimer(relayHandshakeStepDownTimer);
            syncRelayPollInterval();
            relayStream.start();
            if (
              relayHandshakePollIntervalMs > 0 &&
              relayHandshakePollIntervalMs < transportOptions.relayPollIntervalMs
            ) {
              relayHandshakeStepDownTimer = setTimeout(() => {
                relayHandshakeStepDownTimer = null;
                if (
                  disposed ||
                  kicked ||
                  leftIntentionally ||
                  !relayMode ||
                  !relayHandshakePending
                ) {
                  return;
                }
                relayHandshakePending = false;
                syncRelayPollInterval();
              }, DEFAULT_RELAY_HANDSHAKE_FAST_WINDOW_MS);
            }
            return;
          }
        } catch {
          // benign-catch: non-JSON error body falls through to standard status handling
        }
      }

      if (res && res.status === 429) {
        try {
          const errBody = (await res.json()) as { ok?: boolean; error?: string };
          if (errBody?.ok === false && errBody?.error === "ROOM_FULL") {
            emitDiagnostic({
              kind: "relay_open_failed",
              mode: "relay",
              httpStatus: 429,
              errorCode: "ROOM_FULL",
              rttMs,
              requestId,
              terminalStatus: "error",
            });
            connectTimer = clearTimer(connectTimer);
            setStatus("error");
            callbacks.onError("ROOM_FULL" satisfies ClientTransportErrorCode, "Room is full");
            return;
          }
        } catch {
          // benign-catch: ignore non-JSON 429 body
        }
      }

      if (res && res.status === 410) {
        try {
          const errBody = (await res.json()) as { ok?: boolean; error?: string };
          if (errBody?.ok === false && errBody?.error === "ROOM_CLOSED") {
            if (hasJoinedOnce) {
              enterTerminalOffline("room_closed", {
                mode: "relay",
                httpStatus: 410,
                errorCode: "ROOM_CLOSED",
                rttMs,
                requestId,
              });
            } else {
              failPreJoinRelayError("ROOM_CLOSED", {
                httpStatus: 410,
                rttMs,
                requestId,
              });
            }
            return;
          }
        } catch {
          // benign-catch: ignore non-JSON 410 body
        }
      }

      if (res && res.status === 404) {
        try {
          const errBody = (await res.json()) as { ok?: boolean; error?: string };
          if (errBody?.ok === false && errBody?.error === "ROOM_NOT_FOUND") {
            if (hasJoinedOnce) {
              handleUnexpectedDisconnect({
                mode: "relay",
                httpStatus: 404,
                errorCode: "ROOM_NOT_FOUND",
                rttMs,
                requestId,
              });
              return;
            }
            failPreJoinRelayError("ROOM_NOT_FOUND", {
              httpStatus: 404,
              rttMs,
              requestId,
            });
            return;
          }
        } catch {
          // benign-catch: non-JSON 404 (e.g. static host) falls back to PeerJS when not relayOnly
        }
      }

      if (relayOnly) {
        handleUnexpectedDisconnect({
          mode: "relay",
          httpStatus,
          rttMs,
          requestId,
          errorCode: res ? undefined : "NETWORK_ERROR",
        });
        return;
      }

      const fallbackReason: TransportFallbackReason = !res
        ? "relay_network_error"
        : res.ok
          ? "relay_invalid_response"
          : res.status >= 500
            ? "relay_http_error"
            : "relay_non_json";

      emitDiagnostic({
        kind: "fallback_to_peer",
        mode: "relay",
        reason: fallbackReason,
        httpStatus,
        rttMs,
        requestId,
      });

      // Relay unavailable on this host -> seamlessly fall back to PeerJS P2P
      connectTimer = clearTimer(connectTimer);
      startPeerConnection(useRejoin);
    })();
  }

  function probeLocalHostOrFallback(useRejoin: boolean): void {
    const channel = transportOptions.broadcastChannelFactory(BROADCAST_CHANNEL_NAME);
    if (!channel) {
      tryRelayOrFallbackToPeer(useRejoin);
      return;
    }

    broadcastChannel = channel;
    let answered = false;

    channel.onmessage = (ev) => {
      if (disposed || broadcastChannel !== channel) return;
      if (!isValidBroadcastEnvelope(ev.data)) return;
      const env = ev.data;
      if (env.roomCode !== roomCode) return;

      if (env.direction === "probe_ack" && env.targetId === tabSenderId && !answered) {
        answered = true;
        probeTimer = clearTimer(probeTimer);
        localTabMode = true;
        armConnectTimeout();
        const msg = buildHandshakeMessage(useRejoin);
        if (!sendClientMessage(msg)) {
          connectTimer = clearTimer(connectTimer);
          closeBroadcastChannel(false);
          localTabMode = false;
          setStatus("error");
          callbacks.onError(
            "INVALID_JOIN_PAYLOAD" satisfies ClientTransportErrorCode,
            "Invalid join payload",
          );
        }
        return;
      }

      if (env.direction === "host_closed" && localTabMode) {
        handleUnexpectedDisconnect();
        return;
      }

      if (env.direction === "h2c" && env.targetId === tabSenderId && localTabMode) {
        handleHostMessage(env.payload);
      }
    };

    const probeEnv: BroadcastEnvelope = {
      channel: BROADCAST_CHANNEL_NAME,
      roomCode,
      direction: "probe",
      senderId: tabSenderId,
    };
    try {
      channel.postMessage(probeEnv);
    } catch (err) {
      emitDiagnostic({
        kind: "transport_error",
        mode: "local",
        failureStage: "broadcast_probe",
        errorKind: classifyErrorKind(err),
        level: "debug",
      });
      closeBroadcastChannel(false);
      tryRelayOrFallbackToPeer(useRejoin);
      return;
    }

    probeTimer = setTimeout(() => {
      probeTimer = null;
      if (answered || disposed || kicked || leftIntentionally) return;
      closeBroadcastChannel(false);
      tryRelayOrFallbackToPeer(useRejoin);
    }, localProbeTimeoutMs);
  }

  return {
    get status(): PeerStatus {
      return currentStatus;
    },

    get isLocalTab(): boolean {
      return localTabMode;
    },

    get reconnectState(): ClientReconnectState {
      return currentReconnectState;
    },

    connect(
      targetRoomCode: string,
      targetPlayerId: string,
      targetNickname: string,
      isRejoin = false,
      targetReconnectToken?: string,
      targetAvatar?: PlayerAvatar,
      asSpectator = false,
    ): void {
      disposed = false;
      clearAllTimers();
      closePeerResources();
      closeBroadcastChannel(false);

      const cleanCode = sanitizeRoomCode(targetRoomCode);
      if (!isValidRoomCode(cleanCode)) {
        setStatus("error");
        callbacks.onError(
          "INVALID_ROOM_CODE" satisfies ClientTransportErrorCode,
          "Invalid room code",
        );
        return;
      }

      tabSenderId = createUniqueSenderId();
      roomCode = cleanCode;
      playerId = targetPlayerId.trim();
      nickname = targetNickname.trim();
      avatar =
        targetAvatar &&
        isValidAvatarEmoji(targetAvatar.emoji) &&
        isValidAvatarColor(targetAvatar.color)
          ? { emoji: targetAvatar.emoji, color: targetAvatar.color }
          : undefined;
      asSpectatorMode = Boolean(asSpectator);
      reconnectToken = isRejoin ? targetReconnectToken?.trim() || undefined : undefined;
      relayLastOutboxSeq = 0;
      relayLastReactionSeq = 0;
      hasJoinedOnce = false;
      kicked = false;
      leftIntentionally = false;
      reconnectAttempts = 0;
      peerUnavailableAttempts = 0;

      resetConnectionState({
        preserveLastTransportMode: false,
        reconnectState: "idle",
        attempt: 0,
        reason: null,
        status: "connecting",
        notify: true,
      });
      probeLocalHostOrFallback(isRejoin);
    },

    reconnect(): boolean {
      if (disposed || kicked || leftIntentionally || !roomCode || !playerId) {
        return false;
      }

      clearAllTimers();
      closePeerResources();
      closeBroadcastChannel(false);

      tabSenderId = createUniqueSenderId();
      relayLastOutboxSeq = 0;
      relayLastReactionSeq = 0;
      relayConsecutiveErrors = 0;
      peerUnavailableAttempts = 0;
      hasJoinedOnce = true;
      reconnectAttempts = 1;

      resetConnectionState({
        preserveLastTransportMode: true,
        reconnectState: "reconnecting",
        attempt: reconnectAttempts,
        reason: null,
        status: "reconnecting",
        notify: true,
      });

      emitDiagnostic({
        kind: "reconnect_attempt",
        mode: lastTransportMode ?? "peer",
        attempt: reconnectAttempts,
        maxAttempts: maxReconnectAttempts,
        delayMs: 0,
        manual: true,
      });

      if (lastTransportMode === "relay" && transportOptions.relayFetch) {
        tryRelayOrFallbackToPeer(true, true);
      } else if (lastTransportMode === "peer") {
        startPeerConnection(true);
      } else {
        probeLocalHostOrFallback(true);
      }
      return true;
    },

    updateAvatar(avatarEmoji: AvatarEmoji, avatarColor: AvatarColor): boolean {
      if (disposed || kicked || leftIntentionally || currentStatus !== "ready") {
        return false;
      }
      if (!isValidAvatarEmoji(avatarEmoji) || !isValidAvatarColor(avatarColor)) {
        return false;
      }
      avatar = { emoji: avatarEmoji, color: avatarColor };
      return sendClientMessage({
        type: "UPDATE_AVATAR",
        playerId,
        avatarEmoji,
        avatarColor,
      });
    },

    sendReaction(emoji: ReactionEmoji): boolean {
      if (disposed || kicked || leftIntentionally || currentStatus !== "ready") {
        return false;
      }
      if (!isValidReactionEmoji(emoji)) {
        return false;
      }
      return sendClientMessage({
        type: "SEND_REACTION",
        playerId,
        emoji,
      });
    },

    updateNickname(nextNickname: string): boolean {
      if (disposed || kicked || leftIntentionally || currentStatus !== "ready") {
        return false;
      }
      const trimmed = nextNickname.trim().slice(0, 18);
      if (trimmed.length < 2) {
        return false;
      }
      const msg: ClientToHostMessage = {
        type: "UPDATE_NICKNAME",
        playerId,
        nickname: trimmed,
      };
      if (!isValidClientMessage(msg)) {
        return false;
      }
      nickname = trimmed;
      return sendClientMessage(msg);
    },

    rerollNickname(): boolean {
      if (disposed || kicked || leftIntentionally || currentStatus !== "ready" || !playerId) {
        return false;
      }
      const msg: Extract<ClientToHostMessage, { type: "REROLL_NICKNAME" }> = {
        type: "REROLL_NICKNAME",
        playerId,
      };
      const clientLocale = getClientLocale();
      if (clientLocale) {
        msg.locale = clientLocale;
      }
      if (!isValidClientMessage(msg)) {
        return false;
      }
      return sendClientMessage(msg);
    },

    setReady(ready: boolean): boolean {
      if (disposed || kicked || leftIntentionally || currentStatus !== "ready") {
        return false;
      }
      const msg: ClientToHostMessage = {
        type: "SET_READY",
        playerId,
        ready,
      };
      if (!isValidClientMessage(msg)) {
        return false;
      }
      return sendClientMessage(msg);
    },

    claimSeat(nextNickname?: string, nextAvatar?: PlayerAvatar): boolean {
      if (disposed || kicked || leftIntentionally || currentStatus !== "ready" || !playerId) {
        return false;
      }
      const msg: Extract<ClientToHostMessage, { type: "CLAIM_SEAT" }> = {
        type: "CLAIM_SEAT",
        playerId,
      };
      if (nextNickname !== undefined) {
        const trimmed = nextNickname.trim().slice(0, 18);
        if (trimmed.length < 2) {
          return false;
        }
        msg.nickname = trimmed;
      }
      if (nextAvatar) {
        if (!isValidAvatarEmoji(nextAvatar.emoji) || !isValidAvatarColor(nextAvatar.color)) {
          return false;
        }
        msg.avatarEmoji = nextAvatar.emoji;
        msg.avatarColor = nextAvatar.color;
      }
      const clientLocale = getClientLocale();
      if (clientLocale) {
        msg.locale = clientLocale;
      }
      if (!isValidClientMessage(msg)) {
        return false;
      }
      if (msg.nickname) {
        nickname = msg.nickname;
      }
      if (nextAvatar) {
        avatar = { emoji: nextAvatar.emoji, color: nextAvatar.color };
      }
      return sendClientMessage(msg);
    },

    async submitGuess(round: number, guess: string): Promise<boolean> {
      if (disposed || kicked || leftIntentionally || currentStatus !== "ready") {
        return false;
      }
      const msg: ClientToHostMessage = {
        type: "SUBMIT_GUESS",
        playerId,
        round,
        guess,
      };
      if (!isValidClientMessage(msg)) {
        return false;
      }

      if (relayMode) {
        if (!transportOptions.relayFetch || !roomCode || !relayClientToken) return false;
        const targetCode = roomCode;
        const {
          response: res,
          rttMs,
          httpStatus,
          requestId,
          errorCode,
        } = await postRelayJsonWithTiming(
          transportOptions.relayFetch,
          transportOptions.relayEndpoint,
          {
            action: "client_send",
            code: targetCode,
            senderId: tabSenderId,
            clientToken: relayClientToken,
            payload: msg,
          },
        );
        const isStillActiveRoom =
          !disposed && !kicked && !leftIntentionally && targetCode === roomCode;
        if (!res) {
          if (isStillActiveRoom) {
            emitDiagnostic({
              kind: "relay_write_failed",
              mode: "relay",
              action: "client_send",
              errorCode: "NETWORK_ERROR",
              rttMs,
              requestId,
            });
          }
          return false;
        }
        if (isStillActiveRoom) {
          emitDiagnostic({
            kind: "relay_rtt",
            mode: "relay",
            action: "client_send",
            rttMs,
            ok: res.ok,
            httpStatus,
          });
        }
        if (res.status === 410) {
          let parsedError = "ROOM_CLOSED";
          try {
            const errBody = (await res.json()) as { ok?: boolean; error?: string };
            if (typeof errBody?.error === "string" && errBody.error.length > 0) {
              parsedError = errBody.error;
            }
          } catch {
            // benign-catch: non-JSON 410 body still terminates room_closed
          }
          if (parsedError === "ROOM_CLOSED") {
            if (isStillActiveRoom && relayMode) {
              if (hasJoinedOnce) {
                enterTerminalOffline("room_closed", {
                  mode: "relay",
                  httpStatus: 410,
                  errorCode: "ROOM_CLOSED",
                  rttMs,
                  requestId,
                });
              } else {
                failPreJoinRelayError("ROOM_CLOSED", {
                  httpStatus: 410,
                  rttMs,
                  requestId,
                });
              }
            }
            return false;
          }
        }
        if (res.status === 404) {
          try {
            const errBody = (await res.json()) as { ok?: boolean; error?: string };
            if (errBody?.error === "ROOM_NOT_FOUND") {
              if (isStillActiveRoom && relayMode) {
                if (hasJoinedOnce) {
                  handleUnexpectedDisconnect({
                    mode: "relay",
                    httpStatus: 404,
                    errorCode: "ROOM_NOT_FOUND",
                    rttMs,
                    requestId,
                  });
                } else {
                  failPreJoinRelayError("ROOM_NOT_FOUND", {
                    httpStatus: 404,
                    rttMs,
                    requestId,
                  });
                }
              }
              return false;
            }
          } catch {
            // benign-catch: non-JSON 404 body falls through to res.ok return
          }
        }
        if (!res.ok) {
          if (isStillActiveRoom) {
            emitDiagnostic({
              kind: "relay_write_failed",
              mode: "relay",
              action: "client_send",
              httpStatus,
              ...(errorCode ? { errorCode } : {}),
              rttMs,
              requestId,
            });
          }
          return false;
        }
        return true;
      }

      return sendClientMessage(msg);
    },

    leave(): void {
      leftIntentionally = true;
      if (hasJoinedOnce && playerId) {
        sendClientMessage({ type: "LEAVE", playerId });
      }
      clearAllTimers();
      closePeerResources();
      closeBroadcastChannel(false);
      hasJoinedOnce = false;
      reconnectToken = undefined;
      reconnectAttempts = 0;
      resetConnectionState({
        preserveLastTransportMode: false,
        reconnectState: "idle",
        attempt: 0,
        reason: null,
        status: "idle",
        notify: true,
      });
    },

    getDiagnostics(): readonly TransportDiagnosticEvent[] {
      return diagnostics.snapshot();
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      diagnostics.clear();
      clearAllTimers();
      closeBroadcastChannel(!kicked && !leftIntentionally);
      closePeerResources();
      resetConnectionState({
        preserveLastTransportMode: false,
        reconnectState: "idle",
        attempt: 0,
        reason: null,
        status: "idle",
        notify: false,
      });
    },
  };
}
