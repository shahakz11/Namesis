import { classifyErrorKind } from "@/telemetry/diagnostics";
import type { ClientToHostMessage } from "@/types";
import {
  createDefaultPeer,
  type DataConnectionLike,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_HEARTBEAT_TIMEOUT_MS,
  DEFAULT_PEER_UNAVAILABLE_RETRY_DELAY_MS,
  type IceStateSnapshot,
  MAX_PEER_UNAVAILABLE_RETRIES,
  type PeerErrorLike,
  type PeerFactory,
  type PeerLike,
  peerIdForRoom,
  type TransportMode,
  type TransportOfflineReason,
} from "./protocol";
import {
  hasPeerConnectionGetStats,
  readPeerConnectionIceSnapshot,
  readSelectedCandidatePairSummary,
  sanitizeDiagnosticCode,
  type TransportDiagnosticPayloadWithOptionalMode,
} from "./transportHelpers";

export interface ClientDisconnectDiagnosticMeta extends IceStateSnapshot {
  mode?: TransportMode;
  offlineReason?: TransportOfflineReason;
  peerErrorType?: string;
  httpStatus?: number;
  errorCode?: string;
  rttMs?: number;
  requestId?: string;
}

export interface ClientPeerChannelOptions {
  maxPeerUnavailableRetries?: number;
  peerUnavailableRetryDelayMs?: number;
  connectTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
}

interface ClientPeerChannelDeps extends ClientPeerChannelOptions {
  peerFactory?: PeerFactory;
  isDisposed: () => boolean;
  isInactive: () => boolean;
  isReady: () => boolean;
  isLocalTab: () => boolean;
  isRelayMode: () => boolean;
  getTransportMode: () => TransportMode;
  getRoomCode: () => string;
  getPlayerId: () => string;
  hasJoinedOnce: () => boolean;
  getReconnectAttempts: () => number;
  emitDiagnostic: (payload: TransportDiagnosticPayloadWithOptionalMode) => void;
  buildHandshakeMessage: (useRejoin: boolean) => ClientToHostMessage;
  sendClientMessage: (msg: ClientToHostMessage) => boolean;
  onHostMessage: (rawData: unknown) => void;
  onInvalidJoinPayload: () => void;
  onPeerUnavailableTerminal: () => void;
  onConnectTimeoutPreJoin: () => void;
  onUnexpectedDisconnect: (meta?: ClientDisconnectDiagnosticMeta) => void;
}

export function createClientPeerChannel(deps: ClientPeerChannelDeps) {
  const maxPeerUnavailableRetries = deps.maxPeerUnavailableRetries ?? MAX_PEER_UNAVAILABLE_RETRIES;
  const peerUnavailableRetryDelayMs =
    deps.peerUnavailableRetryDelayMs ?? DEFAULT_PEER_UNAVAILABLE_RETRY_DELAY_MS;
  const connectTimeoutMs = deps.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const heartbeatIntervalMs = deps.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const heartbeatTimeoutMs = deps.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;

  let activePeer: PeerLike | null = null;
  let activeConn: DataConnectionLike | null = null;
  let peerInitSeq = 0;
  let peerUnavailableAttempts = 0;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  let pongDeadlineTimer: ReturnType<typeof setTimeout> | null = null;
  let peerUnavailableRetryTimer: ReturnType<typeof setTimeout> | null = null;

  function clearConnectTimeout(): void {
    if (connectTimer !== null) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
  }

  function armConnectTimeout(): void {
    clearConnectTimeout();
    if (connectTimeoutMs <= 0) return;

    connectTimer = setTimeout(() => {
      connectTimer = null;
      if (deps.isInactive() || deps.isReady()) return;

      const mode = deps.getTransportMode();
      const iceSnapshot = mode === "peer" ? readPeerConnectionIceSnapshot(activeConn) : {};
      deps.emitDiagnostic({
        kind: "connect_timeout",
        mode,
        timeoutMs: connectTimeoutMs,
        reconnectCount: deps.getReconnectAttempts(),
        ...iceSnapshot,
      });

      if (deps.hasJoinedOnce() && !deps.isLocalTab()) {
        deps.onUnexpectedDisconnect({ mode, ...iceSnapshot });
        return;
      }

      deps.emitDiagnostic({
        kind: "offline",
        mode,
        reason: "connect_timeout",
        reconnectCount: deps.getReconnectAttempts(),
        ...iceSnapshot,
      });
      close();
      deps.onConnectTimeoutPreJoin();
    }, connectTimeoutMs);
  }

  function clearPongDeadline(): void {
    if (pongDeadlineTimer !== null) {
      clearTimeout(pongDeadlineTimer);
      pongDeadlineTimer = null;
    }
  }

  function clearPeerUnavailableRetryTimer(): void {
    if (peerUnavailableRetryTimer !== null) {
      clearTimeout(peerUnavailableRetryTimer);
      peerUnavailableRetryTimer = null;
    }
  }

  function stopHeartbeat(): void {
    if (heartbeatInterval !== null) {
      clearInterval(heartbeatInterval);
      heartbeatInterval = null;
    }
    clearPongDeadline();
  }

  function close(): void {
    clearPeerUnavailableRetryTimer();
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

  function send(msg: ClientToHostMessage): boolean {
    if (!activeConn?.open) return false;
    try {
      activeConn.send(msg);
      return true;
    } catch (err) {
      deps.emitDiagnostic({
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
    if (deps.isRelayMode() || heartbeatIntervalMs <= 0 || deps.isDisposed()) return;

    heartbeatInterval = setInterval(() => {
      if (deps.isDisposed() || !deps.isReady()) {
        stopHeartbeat();
        return;
      }

      const sent = deps.sendClientMessage({
        type: "PING",
        playerId: deps.getPlayerId(),
        ts: Date.now(),
      });

      if (!sent) {
        deps.onUnexpectedDisconnect({ errorCode: "HEARTBEAT_SEND_FAILED" });
        return;
      }

      if (pongDeadlineTimer === null && heartbeatTimeoutMs > 0) {
        pongDeadlineTimer = setTimeout(() => {
          pongDeadlineTimer = null;
          if (!deps.isDisposed() && deps.isReady()) {
            deps.onUnexpectedDisconnect({
              offlineReason: "heartbeat_timeout",
              errorCode: "HEARTBEAT_TIMEOUT",
            });
          }
        }, heartbeatTimeoutMs);
      }
    }, heartbeatIntervalMs);
  }

  function attachPeerListeners(peer: PeerLike, useRejoin: boolean): void {
    activePeer = peer;

    peer.on("open", () => {
      if (deps.isDisposed() || activePeer !== peer) return;

      let conn: DataConnectionLike;
      try {
        conn = peer.connect(peerIdForRoom(deps.getRoomCode()), {
          reliable: true,
          serialization: "json",
        });
      } catch (err) {
        deps.emitDiagnostic({
          kind: "transport_error",
          mode: "peer",
          failureStage: "peer_connect",
          errorKind: classifyErrorKind(err),
        });
        deps.onUnexpectedDisconnect();
        return;
      }

      activeConn = conn;

      let handshakeSent = false;
      let candidatePairCaptured = false;
      const captureCandidatePair = (): void => {
        if (candidatePairCaptured || deps.isDisposed() || activeConn !== conn) return;
        candidatePairCaptured = true;
        if (!hasPeerConnectionGetStats(conn)) return;
        void readSelectedCandidatePairSummary(conn)
          .then((summary) => {
            if (!summary || deps.isDisposed() || activeConn !== conn) return;
            deps.emitDiagnostic({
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
        if (handshakeSent || deps.isDisposed() || activeConn !== conn) return;
        handshakeSent = true;
        captureCandidatePair();
        const msg = deps.buildHandshakeMessage(useRejoin);
        if (!deps.sendClientMessage(msg)) {
          clearConnectTimeout();
          close();
          deps.onInvalidJoinPayload();
        }
      };

      conn.on("open", sendHandshake);

      conn.on("data", (rawData: unknown) => {
        if (deps.isDisposed() || activeConn !== conn) return;
        deps.onHostMessage(rawData);
      });

      conn.on("close", () => {
        if (deps.isDisposed() || activeConn !== conn) return;
        deps.onUnexpectedDisconnect();
      });

      conn.on("error", (err: PeerErrorLike) => {
        if (deps.isDisposed() || activeConn !== conn) return;
        const peerErrorType = sanitizeDiagnosticCode(err?.type);
        const iceSnapshot = readPeerConnectionIceSnapshot(conn);
        deps.emitDiagnostic({
          kind: "peer_error",
          mode: "peer",
          source: "connection",
          peerErrorType,
          reconnectCount: deps.getReconnectAttempts(),
          ...iceSnapshot,
        });
        deps.onUnexpectedDisconnect({ mode: "peer", peerErrorType, ...iceSnapshot });
      });

      // Handle synchronously-open mock or pre-opened connection
      if (conn.open) {
        sendHandshake();
      }
    });

    peer.on("error", (err: PeerErrorLike) => {
      if (deps.isDisposed() || activePeer !== peer) return;
      const errType = err?.type ?? "";
      const peerErrorType = sanitizeDiagnosticCode(errType);
      const iceSnapshot = readPeerConnectionIceSnapshot(activeConn);

      if (errType === "peer-unavailable" && !deps.hasJoinedOnce()) {
        if (peerUnavailableAttempts < maxPeerUnavailableRetries) {
          deps.emitDiagnostic({
            kind: "peer_error",
            mode: "peer",
            source: "peer",
            peerErrorType,
            reconnectCount: deps.getReconnectAttempts(),
            ...iceSnapshot,
          });
          peerUnavailableAttempts += 1;
          clearConnectTimeout();
          close();
          const retryDelay = peerUnavailableRetryDelayMs * peerUnavailableAttempts;
          deps.emitDiagnostic({
            kind: "peer_unavailable_retry",
            mode: "peer",
            attempt: peerUnavailableAttempts,
            maxAttempts: maxPeerUnavailableRetries,
            delayMs: retryDelay,
            peerErrorType,
          });
          peerUnavailableRetryTimer = setTimeout(() => {
            peerUnavailableRetryTimer = null;
            if (deps.isInactive()) return;
            start(useRejoin);
          }, retryDelay);
          return;
        }
        deps.emitDiagnostic({
          kind: "peer_error",
          mode: "peer",
          source: "peer",
          peerErrorType,
          reconnectCount: deps.getReconnectAttempts(),
          terminal: true,
          ...iceSnapshot,
        });
        clearConnectTimeout();
        close();
        deps.onPeerUnavailableTerminal();
        return;
      }

      deps.emitDiagnostic({
        kind: "peer_error",
        mode: "peer",
        source: "peer",
        peerErrorType,
        reconnectCount: deps.getReconnectAttempts(),
        ...iceSnapshot,
      });

      deps.onUnexpectedDisconnect({ mode: "peer", peerErrorType, ...iceSnapshot });
    });

    peer.on("disconnected", () => {
      if (deps.isDisposed() || activePeer !== peer) return;
      const dataChannelOpen = deps.hasJoinedOnce() && activeConn?.open === true;
      deps.emitDiagnostic({
        kind: "signaling_disconnected",
        mode: "peer",
        peerDestroyed: peer.destroyed === true,
        dataChannelOpen,
        reconnectCount: deps.getReconnectAttempts(),
        ...readPeerConnectionIceSnapshot(activeConn),
      });
      // If the WebRTC DataChannel is already open & authenticated, do NOT kill the live
      // P2P session just because the PeerJS signaling WebSocket idled out; heartbeat monitors P2P.
      if (dataChannelOpen) {
        return;
      }
      if (deps.hasJoinedOnce()) {
        deps.onUnexpectedDisconnect();
      }
    });
  }

  function start(useRejoin: boolean): void {
    close();
    if (deps.isInactive()) return;

    armConnectTimeout();

    const initSeq = ++peerInitSeq;

    let peerOrPromise: PeerLike | Promise<PeerLike>;
    try {
      peerOrPromise = deps.peerFactory ? deps.peerFactory() : createDefaultPeer();
    } catch (err) {
      deps.emitDiagnostic({
        kind: "transport_error",
        mode: "peer",
        failureStage: "peer_init",
        errorKind: classifyErrorKind(err),
      });
      clearConnectTimeout();
      deps.onUnexpectedDisconnect();
      return;
    }

    if (peerOrPromise instanceof Promise) {
      void peerOrPromise
        .then((peer) => {
          if (deps.isInactive() || initSeq !== peerInitSeq) {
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
          deps.emitDiagnostic({
            kind: "transport_error",
            mode: "peer",
            failureStage: "peer_init",
            errorKind: classifyErrorKind(err),
          });
          if (deps.isInactive() || initSeq !== peerInitSeq) return;
          clearConnectTimeout();
          deps.onUnexpectedDisconnect();
        });
    } else {
      attachPeerListeners(peerOrPromise, useRejoin);
    }
  }

  return {
    start,
    send,
    armConnectTimeout,
    clearConnectTimeout,
    startHeartbeat,
    stopHeartbeat,
    clearPongDeadline,
    close,

    readIceSnapshot(): IceStateSnapshot {
      return readPeerConnectionIceSnapshot(activeConn);
    },

    resetPeerUnavailableAttempts(): void {
      peerUnavailableAttempts = 0;
    },

    dispose(): void {
      clearConnectTimeout();
      stopHeartbeat();
      close();
    },
  };
}
