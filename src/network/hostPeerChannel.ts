import { classifyErrorKind } from "@/telemetry/diagnostics";
import {
  type ClientToHostMessage,
  type HostErrorCode,
  type HostToClientMessage,
  MAX_PLAYERS_PER_ROOM,
  type PeerStatus,
  type RoomState,
  type SanitizedRoomState,
} from "@/types";
import { isValidClientMessage } from "@/typesWire";
import type { HostMessageTransportContext } from "./hostMessageRouter";
import {
  createDefaultPeer,
  type DataConnectionLike,
  DEFAULT_HOST_RECONNECT_BASE_DELAY_MS,
  DEFAULT_KICK_CLOSE_DELAY_MS,
  MAX_HOST_RECONNECT_ATTEMPTS,
  type PeerErrorLike,
  type PeerFactory,
  type PeerLike,
  peerIdForRoom,
} from "./protocol";
import {
  hasIceStateSnapshot,
  hasPeerConnectionGetStats,
  readPeerConnectionIceSnapshot,
  readSelectedCandidatePairSummary,
  sanitizeDiagnosticCode,
  type TransportDiagnosticPayload,
} from "./transportHelpers";

type RoomSanitizer = (room: RoomState, peerPlayerId: string | null) => SanitizedRoomState;
const MAX_CONCURRENT_PEER_CONNECTIONS = MAX_PLAYERS_PER_ROOM * 2;
const MAX_PEER_MESSAGE_KEYS = 8;

const OFFLINE_PEER_ERRORS = new Set([
  "network",
  "server-error",
  "socket-error",
  "socket-closed",
  "disconnected",
  "browser-incompatible",
  "webrtc",
]);

export function isWithinPeerPayloadLimits(rawData: unknown, maxBytes: number): boolean {
  if (typeof rawData !== "object" || rawData === null || Array.isArray(rawData)) {
    return false;
  }
  const proto = Object.getPrototypeOf(rawData);
  if (proto !== null && proto !== Object.prototype && Object.getPrototypeOf(proto) !== null) {
    return false;
  }
  const record = rawData as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0 || keys.length > MAX_PEER_MESSAGE_KEYS) {
    return false;
  }
  if (maxBytes <= 0) {
    return true;
  }
  for (const key of keys) {
    if (key.length > maxBytes) return false;
    const val = record[key];
    if (typeof val === "string" && val.length > maxBytes) {
      return false;
    }
  }
  try {
    const serialized = JSON.stringify(record);
    return typeof serialized === "string" && serialized.length <= maxBytes;
  } catch {
    // benign-catch: non-serializable candidate fails size check cleanly
    return false;
  }
}

export interface HostPeerChannelOptions {
  maxHostReconnectAttempts?: number;
  hostReconnectBaseDelayMs?: number;
  kickCloseDelayMs?: number;
  peerHandshakeTimeoutMs?: number;
  peerRateLimitWindowMs?: number;
  peerUnauthMaxMessagesPerWindow?: number;
  peerAuthMaxMessagesPerWindow?: number;
  peerMaxInvalidMessages?: number;
  peerMaxMessageBytes?: number;
}

interface HostPeerChannelDeps extends HostPeerChannelOptions {
  peerFactory?: PeerFactory;
  isDisposed: () => boolean;
  getRoomCode: () => string;
  getStatus: () => PeerStatus;
  setStatus: (next: PeerStatus) => void;
  isRelayActive: () => boolean;
  isRelayOpening: () => boolean;
  isResumeMode: () => boolean;
  isUnavailableIdExhausted: () => boolean;
  tryRotateRoomCode: () => boolean;
  onUnavailableIdRotated: () => void;
  onPeerOpen: () => void;
  onClientMessage: (msg: ClientToHostMessage, conn: DataConnectionLike) => void;
  onPeerDisconnected: (playerId: string) => void;
  emitDiagnostic: (payload: TransportDiagnosticPayload) => void;
}

export function createHostPeerChannel(deps: HostPeerChannelDeps) {
  const maxHostReconnectAttempts = deps.maxHostReconnectAttempts ?? MAX_HOST_RECONNECT_ATTEMPTS;
  const hostReconnectBaseDelayMs =
    deps.hostReconnectBaseDelayMs ?? DEFAULT_HOST_RECONNECT_BASE_DELAY_MS;
  const kickCloseDelayMs = deps.kickCloseDelayMs ?? DEFAULT_KICK_CLOSE_DELAY_MS;
  const peerHandshakeTimeoutMs = deps.peerHandshakeTimeoutMs ?? 10_000;
  const peerRateLimitWindowMs = deps.peerRateLimitWindowMs ?? 5_000;
  const peerUnauthMaxMessagesPerWindow = deps.peerUnauthMaxMessagesPerWindow ?? 10;
  const peerAuthMaxMessagesPerWindow = deps.peerAuthMaxMessagesPerWindow ?? 30;
  const peerMaxInvalidMessages = deps.peerMaxInvalidMessages ?? 5;
  const peerMaxMessageBytes = deps.peerMaxMessageBytes ?? 4_096;

  let activePeer: PeerLike | null = null;
  let peerInitSeq = 0;
  let peerReady = false;
  let hostReconnectAttempts = 0;

  const connToPlayerId = new Map<DataConnectionLike, string>();
  const playerIdToConn = new Map<string, DataConnectionLike>();
  const unauthenticatedConns = new Set<DataConnectionLike>();
  const unauthenticatedTimers = new Map<DataConnectionLike, ReturnType<typeof setTimeout>>();
  const peerMessageTimestamps = new Map<DataConnectionLike, number[]>();
  const peerInvalidMessageStrikes = new Map<DataConnectionLike, number>();
  const pendingPeerMessages = new Map<DataConnectionLike, HostToClientMessage[]>();
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

  function scheduleTimer(fn: () => void, delayMs: number): void {
    const handle = setTimeout(() => {
      pendingTimers.delete(handle);
      fn();
    }, delayMs);
    pendingTimers.add(handle);
  }

  function safeClose(conn: DataConnectionLike): void {
    try {
      conn.close();
    } catch {
      // benign-catch: ignore already-closed socket errors
    }
  }

  function clearHandshakeTimer(conn: DataConnectionLike): void {
    const handle = unauthenticatedTimers.get(conn);
    if (handle !== undefined) {
      clearTimeout(handle);
      unauthenticatedTimers.delete(conn);
    }
  }

  function clearAllHandshakeTimers(): void {
    for (const handle of unauthenticatedTimers.values()) {
      clearTimeout(handle);
    }
    unauthenticatedTimers.clear();
  }

  function clearTimers(): void {
    for (const handle of pendingTimers) {
      clearTimeout(handle);
    }
    pendingTimers.clear();
    clearAllHandshakeTimers();
  }

  function clearPeerRateLimitState(conn: DataConnectionLike): void {
    peerMessageTimestamps.delete(conn);
    peerInvalidMessageStrikes.delete(conn);
  }

  function scheduleUnauthenticatedClose(
    conn: DataConnectionLike,
    delayMs = kickCloseDelayMs,
  ): void {
    clearHandshakeTimer(conn);
    const handle = setTimeout(() => {
      unauthenticatedTimers.delete(conn);
      if (deps.isDisposed() || connToPlayerId.has(conn) || !unauthenticatedConns.has(conn)) return;
      unauthenticatedConns.delete(conn);
      pendingPeerMessages.delete(conn);
      clearPeerRateLimitState(conn);
      safeClose(conn);
    }, delayMs);
    unauthenticatedTimers.set(conn, handle);
  }

  function startHandshakeTimer(conn: DataConnectionLike): void {
    clearHandshakeTimer(conn);
    if (peerHandshakeTimeoutMs <= 0) return;
    scheduleUnauthenticatedClose(conn, peerHandshakeTimeoutMs);
  }

  function closeUnauthenticatedConnections(): void {
    clearAllHandshakeTimers();
    const connsToClose = [...unauthenticatedConns];
    unauthenticatedConns.clear();
    for (const conn of connsToClose) {
      pendingPeerMessages.delete(conn);
      clearPeerRateLimitState(conn);
      safeClose(conn);
    }
  }

  function enqueuePendingPeerMessage(conn: DataConnectionLike, msg: HostToClientMessage): void {
    const queue = pendingPeerMessages.get(conn) ?? [];
    if (msg.type === "SYNC_ROOM") {
      const existingSyncIdx = queue.findIndex((item) => item.type === "SYNC_ROOM");
      if (existingSyncIdx !== -1) {
        queue[existingSyncIdx] = msg;
        pendingPeerMessages.set(conn, queue);
        return;
      }
    }
    if (queue.length >= 20) {
      queue.shift();
    }
    queue.push(msg);
    pendingPeerMessages.set(conn, queue);
  }

  function flushPendingPeerMessages(conn: DataConnectionLike): void {
    if (deps.isDisposed() || !conn.open) return;
    const queue = pendingPeerMessages.get(conn);
    if (!queue || queue.length === 0) return;
    pendingPeerMessages.delete(conn);
    for (const msg of queue) {
      try {
        conn.send(msg);
      } catch (err) {
        if (conn.open) {
          deps.emitDiagnostic({
            kind: "peer_error",
            mode: "peer",
            source: "connection",
            peerErrorType: sanitizeDiagnosticCode(
              err instanceof Error && err.name ? err.name : "send_failed",
              "send_failed",
            ),
            reconnectCount: hostReconnectAttempts,
            ...readPeerConnectionIceSnapshot(conn),
          });
        }
      }
    }
  }

  function send(conn: DataConnectionLike, msg: HostToClientMessage): boolean {
    if (!conn.open) {
      enqueuePendingPeerMessage(conn, msg);
      return true;
    }
    try {
      conn.send(msg);
      return true;
    } catch (err) {
      if (conn.open) {
        deps.emitDiagnostic({
          kind: "peer_error",
          mode: "peer",
          source: "connection",
          peerErrorType: sanitizeDiagnosticCode(
            err instanceof Error && err.name ? err.name : "send_failed",
            "send_failed",
          ),
          reconnectCount: hostReconnectAttempts,
          ...readPeerConnectionIceSnapshot(conn),
        });
      }
      return false;
    }
  }

  function handlePeerConnectionDrop(conn: DataConnectionLike): void {
    clearHandshakeTimer(conn);
    unauthenticatedConns.delete(conn);
    pendingPeerMessages.delete(conn);
    clearPeerRateLimitState(conn);
    const boundId = connToPlayerId.get(conn);
    if (!boundId) return;

    connToPlayerId.delete(conn);
    if (playerIdToConn.get(boundId) === conn) {
      playerIdToConn.delete(boundId);
      if (!deps.isDisposed()) {
        deps.onPeerDisconnected(boundId);
      }
    }
  }

  function disconnectAbusivePeer(
    conn: DataConnectionLike,
    code: HostErrorCode,
    reasonMessage: string,
  ): void {
    if (conn.open) {
      send(conn, {
        type: "ERROR",
        code,
        message: reasonMessage,
      });
    }
    handlePeerConnectionDrop(conn);
    safeClose(conn);
  }

  function handleIncomingPeerConnection(conn: DataConnectionLike): void {
    if (
      deps.isDisposed() ||
      unauthenticatedConns.size + playerIdToConn.size >= MAX_CONCURRENT_PEER_CONNECTIONS
    ) {
      safeClose(conn);
      return;
    }

    unauthenticatedConns.add(conn);
    startHandshakeTimer(conn);

    let candidatePairCaptured = false;
    const captureCandidatePair = (): void => {
      if (candidatePairCaptured || deps.isDisposed()) return;
      candidatePairCaptured = true;
      if (!hasPeerConnectionGetStats(conn)) return;
      void readSelectedCandidatePairSummary(conn)
        .then((summary) => {
          if (!summary || deps.isDisposed()) return;
          deps.emitDiagnostic({
            kind: "ice_candidate_pair",
            mode: "peer",
            ...summary,
            ...readPeerConnectionIceSnapshot(conn),
          });
        })
        .catch(() => {
          // benign-catch: one-shot host ICE stats capture must never disrupt peer setup
        });
    };

    conn.on("open", () => {
      flushPendingPeerMessages(conn);
      captureCandidatePair();
    });

    conn.on("data", (rawData: unknown) => {
      if (deps.isDisposed() || (!unauthenticatedConns.has(conn) && !connToPlayerId.has(conn))) {
        return;
      }

      const isAuthenticated = connToPlayerId.has(conn);
      const maxMessagesPerWindow = isAuthenticated
        ? peerAuthMaxMessagesPerWindow
        : peerUnauthMaxMessagesPerWindow;
      if (peerRateLimitWindowMs > 0 && maxMessagesPerWindow > 0) {
        const now = Date.now();
        const cutoff = now - peerRateLimitWindowMs;
        const existing = peerMessageTimestamps.get(conn);
        const recent = existing ? existing.filter((ts) => ts > cutoff) : [];
        if (recent.length >= maxMessagesPerWindow) {
          disconnectAbusivePeer(conn, "RATE_LIMITED", "Too many messages, connection closed");
          return;
        }
        recent.push(now);
        peerMessageTimestamps.set(conn, recent);
      }

      if (
        !isWithinPeerPayloadLimits(rawData, peerMaxMessageBytes) ||
        !isValidClientMessage(rawData)
      ) {
        const strikes = (peerInvalidMessageStrikes.get(conn) ?? 0) + 1;
        if (peerMaxInvalidMessages > 0 && strikes >= peerMaxInvalidMessages) {
          disconnectAbusivePeer(
            conn,
            "TOO_MANY_INVALID_MESSAGES",
            "Too many invalid messages, connection closed",
          );
          return;
        }
        peerInvalidMessageStrikes.set(conn, strikes);
        send(conn, {
          type: "ERROR",
          code: "INVALID_MESSAGE" satisfies HostErrorCode,
          message: "Invalid message",
        });
        return;
      }
      deps.onClientMessage(rawData, conn);
    });

    conn.on("close", () => {
      if (!deps.isDisposed() && (connToPlayerId.has(conn) || unauthenticatedConns.has(conn))) {
        const iceSnapshot = readPeerConnectionIceSnapshot(conn);
        if (hasIceStateSnapshot(iceSnapshot)) {
          deps.emitDiagnostic({
            kind: "peer_error",
            mode: "peer",
            source: "connection",
            peerErrorType: "connection_closed",
            reconnectCount: hostReconnectAttempts,
            ...iceSnapshot,
          });
        }
      }
      handlePeerConnectionDrop(conn);
    });

    conn.on("error", (err: PeerErrorLike) => {
      deps.emitDiagnostic({
        kind: "peer_error",
        mode: "peer",
        source: "connection",
        peerErrorType: sanitizeDiagnosticCode(err?.type),
        reconnectCount: hostReconnectAttempts,
        ...readPeerConnectionIceSnapshot(conn),
      });
      handlePeerConnectionDrop(conn);
    });

    if (conn.open) {
      captureCandidatePair();
    }
  }

  function destroyActivePeer(): void {
    peerInitSeq += 1;
    const peer = activePeer;
    activePeer = null;
    peerReady = false;
    if (!peer) return;
    try {
      peer.destroy();
    } catch {
      // benign-catch: ignore destroy errors during peer cleanup
    }
  }

  function handlePeerInitFailure(initialStatus: PeerStatus): void {
    if (!deps.isRelayActive() && !(initialStatus === "reconnecting" && deps.isRelayOpening())) {
      deps.emitDiagnostic({
        kind: "offline",
        mode: "peer",
        reason: "peer_init_failed",
        reconnectCount: hostReconnectAttempts,
      });
      deps.setStatus("offline");
    }
  }

  function attachPeerListeners(peer: PeerLike): void {
    activePeer = peer;

    peer.on("open", () => {
      if (deps.isDisposed() || activePeer !== peer) return;
      peerReady = true;
      hostReconnectAttempts = 0;
      deps.onPeerOpen();
    });

    peer.on("connection", (conn: DataConnectionLike) => {
      if (deps.isDisposed() || activePeer !== peer) {
        safeClose(conn);
        return;
      }
      handleIncomingPeerConnection(conn);
    });

    const scheduleHostSignalingReconnect = (targetPeer: PeerLike): void => {
      if (deps.isDisposed() || activePeer !== targetPeer || deps.isRelayActive()) return;
      if (hostReconnectAttempts >= maxHostReconnectAttempts) {
        if (!deps.isRelayActive()) {
          deps.emitDiagnostic({
            kind: "offline",
            mode: "peer",
            reason: "host_reconnect_exhausted",
            reconnectCount: hostReconnectAttempts,
          });
          deps.setStatus("offline");
        }
        return;
      }
      hostReconnectAttempts += 1;
      const delay =
        hostReconnectAttempts === 1
          ? 0
          : Math.min(10_000, hostReconnectBaseDelayMs * 2 ** (hostReconnectAttempts - 2));
      deps.emitDiagnostic({
        kind: "reconnect_attempt",
        mode: "peer",
        attempt: hostReconnectAttempts,
        maxAttempts: maxHostReconnectAttempts,
        delayMs: delay,
      });
      if (!deps.isRelayActive()) {
        deps.setStatus("reconnecting");
      }

      const attemptReconnect = (): void => {
        if (deps.isDisposed() || activePeer !== targetPeer || deps.isRelayActive()) return;
        if (targetPeer.destroyed) {
          initForCurrentCode();
          return;
        }
        try {
          if (typeof targetPeer.reconnect === "function") {
            targetPeer.reconnect();
          } else {
            initForCurrentCode();
          }
        } catch (err) {
          deps.emitDiagnostic({
            kind: "transport_error",
            mode: "peer",
            failureStage: "peer_signaling_reconnect",
            errorKind: classifyErrorKind(err),
          });
          scheduleHostSignalingReconnect(targetPeer);
        }
      };

      if (hostReconnectAttempts === 1) {
        attemptReconnect();
      } else {
        scheduleTimer(attemptReconnect, delay);
      }
    };

    peer.on("disconnected", () => {
      if (deps.isDisposed() || activePeer !== peer) return;
      peerReady = false;
      const relayActive = deps.isRelayActive();
      deps.emitDiagnostic({
        kind: "signaling_disconnected",
        mode: "peer",
        peerDestroyed: peer.destroyed === true,
        dataChannelOpen: playerIdToConn.size > 0,
        relayActive,
        reconnectCount: hostReconnectAttempts,
      });
      if (peer.destroyed) {
        if (!relayActive) {
          deps.emitDiagnostic({
            kind: "offline",
            mode: "peer",
            reason: "peer_disconnected",
            reconnectCount: hostReconnectAttempts,
          });
          deps.setStatus("offline");
        }
        return;
      }
      scheduleHostSignalingReconnect(peer);
    });

    peer.on("close", () => {
      if (deps.isDisposed() || activePeer !== peer) return;
      peerReady = false;
      if (!deps.isRelayActive()) {
        deps.emitDiagnostic({
          kind: "offline",
          mode: "peer",
          reason: "peer_closed",
          reconnectCount: hostReconnectAttempts,
        });
        deps.setStatus("offline");
      }
    });

    peer.on("error", (err: PeerErrorLike) => {
      if (deps.isDisposed() || activePeer !== peer) return;
      peerReady = false;
      const errType = err?.type ?? "";
      const safePeerErrorType = sanitizeDiagnosticCode(errType);

      if (errType === "unavailable-id") {
        const relayHandlesSession =
          deps.isRelayActive() || (deps.isResumeMode() && deps.isRelayOpening());
        const isTerminalUnavailableId = !relayHandlesSession && deps.isUnavailableIdExhausted();
        deps.emitDiagnostic({
          kind: "peer_error",
          mode: "peer",
          source: "peer",
          peerErrorType: safePeerErrorType,
          reconnectCount: hostReconnectAttempts,
          ...(isTerminalUnavailableId ? { terminal: true } : {}),
        });
        if (relayHandlesSession) return;
        if (deps.tryRotateRoomCode()) {
          deps.onUnavailableIdRotated();
          initForCurrentCode();
          return;
        }
        destroyActivePeer();
        deps.setStatus("error");
        return;
      }

      if (OFFLINE_PEER_ERRORS.has(errType)) {
        deps.emitDiagnostic({
          kind: "peer_error",
          mode: "peer",
          source: "peer",
          peerErrorType: safePeerErrorType,
          reconnectCount: hostReconnectAttempts,
        });
        if (!deps.isRelayActive()) {
          deps.emitDiagnostic({
            kind: "offline",
            mode: "peer",
            reason: "peer_error",
            peerErrorType: safePeerErrorType,
            reconnectCount: hostReconnectAttempts,
          });
          deps.setStatus("offline");
        }
        return;
      }

      const isTerminalPeerError = !deps.isRelayActive();
      deps.emitDiagnostic({
        kind: "peer_error",
        mode: "peer",
        source: "peer",
        peerErrorType: safePeerErrorType,
        reconnectCount: hostReconnectAttempts,
        ...(isTerminalPeerError ? { terminal: true } : {}),
      });
      if (isTerminalPeerError) {
        deps.setStatus("error");
      }
    });
  }

  function initForCurrentCode(initialStatus: PeerStatus = "connecting"): void {
    destroyActivePeer();
    if (deps.isDisposed()) return;

    if (!deps.isRelayActive() && deps.getStatus() !== initialStatus) {
      deps.setStatus(initialStatus);
    }

    const peerId = peerIdForRoom(deps.getRoomCode());
    const initSeq = ++peerInitSeq;

    let peerOrPromise: PeerLike | Promise<PeerLike>;
    try {
      peerOrPromise = deps.peerFactory ? deps.peerFactory(peerId) : createDefaultPeer(peerId);
    } catch (err) {
      deps.emitDiagnostic({
        kind: "transport_error",
        mode: "peer",
        failureStage: "peer_init",
        errorKind: classifyErrorKind(err),
      });
      handlePeerInitFailure(initialStatus);
      return;
    }

    if (peerOrPromise instanceof Promise) {
      void peerOrPromise
        .then((peer) => {
          if (deps.isDisposed() || initSeq !== peerInitSeq) {
            try {
              peer.destroy();
            } catch {
              // benign-catch: ignore destroy errors on stale peer
            }
            return;
          }
          attachPeerListeners(peer);
        })
        .catch((err) => {
          deps.emitDiagnostic({
            kind: "transport_error",
            mode: "peer",
            failureStage: "peer_init",
            errorKind: classifyErrorKind(err),
          });
          if (deps.isDisposed() || initSeq !== peerInitSeq) return;
          handlePeerInitFailure(initialStatus);
        });
    } else {
      attachPeerListeners(peerOrPromise);
    }
  }

  function closeAllConnections(): void {
    clearAllHandshakeTimers();
    const connsToClose = new Set<DataConnectionLike>([
      ...unauthenticatedConns,
      ...connToPlayerId.keys(),
      ...playerIdToConn.values(),
    ]);
    unauthenticatedConns.clear();
    pendingPeerMessages.clear();
    peerMessageTimestamps.clear();
    peerInvalidMessageStrikes.clear();
    connToPlayerId.clear();
    playerIdToConn.clear();

    for (const conn of connsToClose) {
      safeClose(conn);
    }
  }

  function bindPlayer(playerId: string, conn: DataConnectionLike): void {
    const oldConn = playerIdToConn.get(playerId);
    if (oldConn && oldConn !== conn) {
      connToPlayerId.delete(oldConn);
      playerIdToConn.delete(playerId);
      clearPeerRateLimitState(oldConn);
      safeClose(oldConn);
    }
    clearHandshakeTimer(conn);
    unauthenticatedConns.delete(conn);
    connToPlayerId.set(conn, playerId);
    playerIdToConn.set(playerId, conn);
  }

  function unbindPlayer(playerId: string): void {
    const existing = playerIdToConn.get(playerId);
    if (existing === undefined) return;
    playerIdToConn.delete(playerId);
    if (connToPlayerId.get(existing) === playerId) {
      connToPlayerId.delete(existing);
    }
    safeClose(existing);
  }

  return {
    get isReady(): boolean {
      return peerReady;
    },

    get hasActivePeer(): boolean {
      return activePeer !== null;
    },

    initForCurrentCode,
    destroyActivePeer,
    send,
    safeClose,
    scheduleUnauthenticatedClose,
    closeUnauthenticatedConnections,
    bindPlayer,
    unbindPlayer,
    clearTimers,
    closeAllConnections,

    getPlayerForConn(conn: DataConnectionLike): string | undefined {
      return connToPlayerId.get(conn);
    },

    getConnForPlayer(playerId: string): DataConnectionLike | undefined {
      return playerIdToConn.get(playerId);
    },

    getBoundPlayerIds(): IterableIterator<string> {
      return playerIdToConn.keys();
    },

    unbindConn(conn: DataConnectionLike, playerId: string): void {
      connToPlayerId.delete(conn);
      clearPeerRateLimitState(conn);
      if (playerIdToConn.get(playerId) === conn) {
        playerIdToConn.delete(playerId);
      }
    },

    createMessageContext(
      conn: DataConnectionLike,
      helpers: {
        isHijackingPlayer: (playerId: string) => boolean;
        onBeforeBind: (playerId: string) => void;
        onAfterBind: () => void;
      },
    ): HostMessageTransportContext {
      return {
        sendReply: (reply) => send(conn, reply),
        getBoundPlayerId: () => connToPlayerId.get(conn),
        isHijackingPlayer: helpers.isHijackingPlayer,
        bindPlayer: (playerId) => {
          helpers.onBeforeBind(playerId);
          bindPlayer(playerId, conn);
          helpers.onAfterBind();
        },
        unbindLeavingPlayer: (playerId) => {
          connToPlayerId.delete(conn);
          clearPeerRateLimitState(conn);
          if (playerIdToConn.get(playerId) === conn) {
            playerIdToConn.delete(playerId);
          }
        },
        afterLeave: () => safeClose(conn),
        onJoinRejected: () => {
          if (!connToPlayerId.get(conn)) {
            scheduleUnauthenticatedClose(conn, kickCloseDelayMs);
          }
        },
      };
    },

    broadcastRoom(room: RoomState, sanitize: RoomSanitizer, serverNow: number): void {
      for (const [playerId, conn] of playerIdToConn.entries()) {
        const sanitized = sanitize(room, playerId);
        send(conn, {
          type: "SYNC_ROOM",
          room: sanitized,
          serverNow,
        });
      }
    },

    broadcastReaction(msg: Extract<HostToClientMessage, { type: "REACTION_BURST" }>): void {
      for (const conn of playerIdToConn.values()) {
        send(conn, msg);
      }
    },

    kickPlayer(playerId: string, kickMsg: Extract<HostToClientMessage, { type: "KICKED" }>): void {
      const peerConn = playerIdToConn.get(playerId);
      if (!peerConn) return;
      playerIdToConn.delete(playerId);
      connToPlayerId.delete(peerConn);
      clearPeerRateLimitState(peerConn);
      send(peerConn, kickMsg);
      scheduleTimer(() => {
        safeClose(peerConn);
      }, kickCloseDelayMs);
    },

    resetReconnectAttempts(): void {
      hostReconnectAttempts = 0;
    },

    dispose(): void {
      clearTimers();
      closeAllConnections();
      destroyActivePeer();
    },
  };
}
