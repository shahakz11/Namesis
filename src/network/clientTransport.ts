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

import type {
  ClientToHostMessage,
  HostToClientMessage,
  PeerStatus,
  SanitizedRoomState,
} from "@/types";
import {
  isValidClientMessage,
  isValidHostMessage,
  isValidRoomCode,
  sanitizeRoomCode,
} from "@/types";
import {
  BROADCAST_CHANNEL_NAME,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_HEARTBEAT_TIMEOUT_MS,
  DEFAULT_LOCAL_PROBE_TIMEOUT_MS,
  DEFAULT_PEER_UNAVAILABLE_RETRY_DELAY_MS,
  DEFAULT_RECONNECT_BASE_DELAY_MS,
  MAX_CLIENT_RECONNECT_ATTEMPTS,
  MAX_PEER_UNAVAILABLE_RETRIES,
  createDefaultBroadcastChannel,
  createDefaultPeer,
  createUniqueSenderId,
  isValidBroadcastEnvelope,
  peerIdForRoom,
  type BroadcastChannelFactory,
  type BroadcastChannelLike,
  type BroadcastEnvelope,
  type DataConnectionLike,
  type PeerErrorLike,
  type PeerFactory,
  type PeerLike,
} from "./protocol";
import { cleanupStaleLocalRooms } from "./storage";

export interface ClientTransportCallbacks {
  onStatusChange: (status: PeerStatus) => void;
  onRoomSync: (room: SanitizedRoomState, serverNow: number) => void;
  onJoinAck: (msg: Extract<HostToClientMessage, { type: "JOIN_ACK" }>) => void;
  onKicked: (reason?: string) => void;
  onError: (code: string, message: string) => void;
  onHostDisconnected: () => void;
}

export interface ClientTransport {
  readonly status: PeerStatus;
  readonly isLocalTab: boolean;
  connect(roomCode: string, playerId: string, nickname: string, isRejoin?: boolean): void;
  submitGuess(round: number, guess: string): boolean;
  leave(): void;
  dispose(): void;
}

export interface ClientTransportOptions {
  peerFactory?: PeerFactory;
  broadcastChannelFactory?: BroadcastChannelFactory;
  maxReconnectAttempts?: number;
  reconnectBaseDelayMs?: number;
  maxPeerUnavailableRetries?: number;
  peerUnavailableRetryDelayMs?: number;
  connectTimeoutMs?: number;
  localProbeTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
}

export function createClientTransport(
  callbacks: ClientTransportCallbacks,
  options: ClientTransportOptions = {},
): ClientTransport {
  const peerFactory = options.peerFactory ?? createDefaultPeer;
  const broadcastChannelFactory =
    options.broadcastChannelFactory ?? createDefaultBroadcastChannel;
  const maxReconnectAttempts =
    options.maxReconnectAttempts ?? MAX_CLIENT_RECONNECT_ATTEMPTS;
  const reconnectBaseDelayMs =
    options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS;
  const maxPeerUnavailableRetries =
    options.maxPeerUnavailableRetries ?? MAX_PEER_UNAVAILABLE_RETRIES;
  const peerUnavailableRetryDelayMs =
    options.peerUnavailableRetryDelayMs ?? DEFAULT_PEER_UNAVAILABLE_RETRY_DELAY_MS;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const localProbeTimeoutMs =
    options.localProbeTimeoutMs ?? DEFAULT_LOCAL_PROBE_TIMEOUT_MS;
  const heartbeatIntervalMs =
    options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const heartbeatTimeoutMs =
    options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;

  const tabSenderId = createUniqueSenderId();

  let currentStatus: PeerStatus = "idle";
  let localTabMode = false;
  let disposed = false;

  let roomCode = "";
  let playerId = "";
  let nickname = "";
  let hasJoinedOnce = false;
  let kicked = false;
  let leftIntentionally = false;
  let reconnectAttempts = 0;
  let peerUnavailableAttempts = 0;

  let lastSyncVersion = -1;
  let lastSyncUpdatedAt = -1;

  let activePeer: PeerLike | null = null;
  let activeConn: DataConnectionLike | null = null;
  let broadcastChannel: BroadcastChannelLike | null = null;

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

  function clearProbeTimer(): void {
    if (probeTimer !== null) {
      clearTimeout(probeTimer);
      probeTimer = null;
    }
  }

  function clearConnectTimer(): void {
    if (connectTimer !== null) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
  }

  function clearReconnectTimer(): void {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function clearPongDeadline(): void {
    if (pongDeadlineTimer !== null) {
      clearTimeout(pongDeadlineTimer);
      pongDeadlineTimer = null;
    }
  }

  function stopHeartbeat(): void {
    if (heartbeatInterval !== null) {
      clearInterval(heartbeatInterval);
      heartbeatInterval = null;
    }
    clearPongDeadline();
  }

  function clearAllTimers(): void {
    clearProbeTimer();
    clearConnectTimer();
    clearReconnectTimer();
    stopHeartbeat();
  }

  function closePeerResources(): void {
    const conn = activeConn;
    const peer = activePeer;
    activeConn = null;
    activePeer = null;

    if (conn) {
      try {
        conn.close();
      } catch {
        // Ignore
      }
    }
    if (peer) {
      try {
        peer.destroy();
      } catch {
        // Ignore
      }
    }
  }

  function closeBroadcastChannel(notifyTabClosed: boolean): void {
    const channel = broadcastChannel;
    broadcastChannel = null;
    if (!channel) return;

    if (notifyTabClosed && localTabMode && hasJoinedOnce && roomCode) {
      const env: BroadcastEnvelope = {
        channel: BROADCAST_CHANNEL_NAME,
        roomCode,
        direction: "tab_closed",
        senderId: tabSenderId,
      };
      try {
        channel.postMessage(env);
      } catch {
        // Ignore
      }
    }

    channel.onmessage = null;
    try {
      channel.close();
    } catch {
      // Ignore
    }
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
      } catch {
        return false;
      }
    }

    if (!activeConn || !activeConn.open) return false;
    try {
      activeConn.send(msg);
      return true;
    } catch {
      return false;
    }
  }

  function startHeartbeat(): void {
    stopHeartbeat();
    if (heartbeatIntervalMs <= 0 || disposed) return;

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
        handleUnexpectedDisconnect();
        return;
      }

      if (pongDeadlineTimer === null && heartbeatTimeoutMs > 0) {
        pongDeadlineTimer = setTimeout(() => {
          pongDeadlineTimer = null;
          if (!disposed && currentStatus === "ready") {
            handleUnexpectedDisconnect();
          }
        }, heartbeatTimeoutMs);
      }
    }, heartbeatIntervalMs);
  }

  function handleUnexpectedDisconnect(): void {
    if (disposed || kicked || leftIntentionally) return;

    clearConnectTimer();
    stopHeartbeat();
    closePeerResources();

    if (localTabMode) {
      closeBroadcastChannel(false);
      localTabMode = false;
      setStatus("offline");
      callbacks.onHostDisconnected();
      return;
    }

    if (!hasJoinedOnce) {
      setStatus("offline");
      callbacks.onError("CONNECTION_FAILED", "לא ניתן להתחבר למארח");
      return;
    }

    if (reconnectAttempts < maxReconnectAttempts) {
      reconnectAttempts += 1;
      setStatus("reconnecting");
      const delay = reconnectBaseDelayMs * Math.pow(2, reconnectAttempts - 1);
      clearReconnectTimer();
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (disposed || kicked || leftIntentionally) return;
        startPeerConnection(true);
      }, delay);
      return;
    }

    setStatus("offline");
    callbacks.onHostDisconnected();
  }

  function handleHostMessage(raw: unknown): void {
    if (disposed) return;
    if (!isValidHostMessage(raw)) return;

    // Any valid message from the host proves the link is alive
    clearPongDeadline();

    switch (raw.type) {
      case "JOIN_ACK": {
        const isReclaimedSeat =
          raw.accepted && !hasJoinedOnce && raw.playerId !== playerId;
        if (raw.playerId !== playerId && !isReclaimedSeat) return;
        if (isReclaimedSeat) {
          playerId = raw.playerId;
        }
        clearConnectTimer();

        if (!raw.accepted) {
          leftIntentionally = true;
          stopHeartbeat();
          closePeerResources();
          closeBroadcastChannel(false);
          setStatus("error");
          callbacks.onJoinAck(raw);
          callbacks.onError("JOIN_REJECTED", raw.reason ?? "ההצטרפות לחדר נדחתה");
          return;
        }

        hasJoinedOnce = true;
        reconnectAttempts = 0;
        peerUnavailableAttempts = 0;
        if (raw.assignedNickname) {
          nickname = raw.assignedNickname;
        }
        if (raw.room) {
          lastSyncVersion = raw.room.version;
          lastSyncUpdatedAt = raw.room.updatedAt;
        }

        setStatus("ready");
        callbacks.onJoinAck(raw);
        startHeartbeat();
        return;
      }

      case "SYNC_ROOM": {
        if (
          raw.room.code === roomCode &&
          raw.room.version < lastSyncVersion &&
          raw.room.updatedAt < lastSyncUpdatedAt
        ) {
          return;
        }
        lastSyncVersion = raw.room.version;
        lastSyncUpdatedAt = raw.room.updatedAt;
        callbacks.onRoomSync(raw.room, raw.serverNow);
        return;
      }

      case "KICKED": {
        if (raw.playerId !== playerId) return;
        kicked = true;
        clearAllTimers();
        closePeerResources();
        closeBroadcastChannel(false);
        localTabMode = false;
        setStatus("offline");
        callbacks.onKicked(raw.reason);
        return;
      }

      case "PONG": {
        // Deadline already cleared above
        return;
      }

      case "ERROR": {
        callbacks.onError(raw.code, raw.message);
        return;
      }
    }
  }

  function armConnectTimeout(): void {
    clearConnectTimer();
    if (connectTimeoutMs <= 0) return;

    connectTimer = setTimeout(() => {
      connectTimer = null;
      if (disposed || kicked || leftIntentionally) return;
      if (currentStatus === "ready") return;

      if (hasJoinedOnce && !localTabMode) {
        handleUnexpectedDisconnect();
        return;
      }

      closePeerResources();
      closeBroadcastChannel(false);
      localTabMode = false;
      setStatus("offline");
      callbacks.onError(
        "CONNECT_TIMEOUT",
        "פג זמן ההתחברות למארח. בדקו שהחדר עדיין פתוח או נסו מרשת Wi-Fi אחרת.",
      );
    }, connectTimeoutMs);
  }

  function startPeerConnection(useRejoin: boolean): void {
    closePeerResources();
    if (disposed || kicked || leftIntentionally) return;

    armConnectTimeout();

    let peer: PeerLike;
    try {
      peer = peerFactory();
    } catch {
      clearConnectTimer();
      handleUnexpectedDisconnect();
      return;
    }

    activePeer = peer;

    peer.on("open", () => {
      if (disposed || activePeer !== peer) return;

      let conn: DataConnectionLike;
      try {
        conn = peer.connect(peerIdForRoom(roomCode), {
          reliable: true,
          serialization: "json",
        });
      } catch {
        handleUnexpectedDisconnect();
        return;
      }

      activeConn = conn;

      let handshakeSent = false;
      const sendHandshake = (): void => {
        if (handshakeSent || disposed || activeConn !== conn) return;
        handshakeSent = true;
        const msg: ClientToHostMessage = useRejoin
          ? nickname
            ? { type: "REJOIN", playerId, nickname }
            : { type: "REJOIN", playerId }
          : { type: "JOIN", playerId, nickname };
        if (!sendClientMessage(msg)) {
          clearConnectTimer();
          closePeerResources();
          setStatus("error");
          callbacks.onError("INVALID_JOIN_PAYLOAD", "פרטי ההצטרפות אינם תקינים");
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

      conn.on("error", () => {
        if (disposed || activeConn !== conn) return;
        handleUnexpectedDisconnect();
      });

      // Handle synchronously-open mock or pre-opened connection
      if (conn.open) {
        sendHandshake();
      }
    });

    peer.on("error", (err: PeerErrorLike) => {
      if (disposed || activePeer !== peer) return;
      const errType = err?.type ?? "";

      if (errType === "peer-unavailable" && !hasJoinedOnce) {
        if (peerUnavailableAttempts < maxPeerUnavailableRetries) {
          peerUnavailableAttempts += 1;
          clearConnectTimer();
          closePeerResources();
          clearReconnectTimer();
          const retryDelay = peerUnavailableRetryDelayMs * peerUnavailableAttempts;
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            if (disposed || kicked || leftIntentionally) return;
            startPeerConnection(useRejoin);
          }, retryDelay);
          return;
        }
        clearConnectTimer();
        closePeerResources();
        setStatus("error");
        callbacks.onError(
          "PEER_UNAVAILABLE",
          "החדר לא נמצא או שהמארח לא מחובר. ודאו שהחדר פתוח ושקוד החדר מדויק.",
        );
        return;
      }

      handleUnexpectedDisconnect();
    });

    peer.on("disconnected", () => {
      if (disposed || activePeer !== peer) return;
      // If the WebRTC DataChannel is already open & authenticated, do NOT kill the live
      // P2P session just because the PeerJS signaling WebSocket idled out; heartbeat monitors P2P.
      if (hasJoinedOnce && activeConn?.open) {
        return;
      }
      if (hasJoinedOnce) {
        handleUnexpectedDisconnect();
      }
    });
  }

  function probeLocalHostOrFallback(useRejoin: boolean): void {
    const channel = broadcastChannelFactory(BROADCAST_CHANNEL_NAME);
    if (!channel) {
      startPeerConnection(useRejoin);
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
        clearProbeTimer();
        localTabMode = true;
        armConnectTimeout();
        const msg: ClientToHostMessage = useRejoin
          ? nickname
            ? { type: "REJOIN", playerId, nickname }
            : { type: "REJOIN", playerId }
          : { type: "JOIN", playerId, nickname };
        if (!sendClientMessage(msg)) {
          clearConnectTimer();
          closeBroadcastChannel(false);
          localTabMode = false;
          setStatus("error");
          callbacks.onError("INVALID_JOIN_PAYLOAD", "פרטי ההצטרפות אינם תקינים");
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
    } catch {
      closeBroadcastChannel(false);
      startPeerConnection(useRejoin);
      return;
    }

    probeTimer = setTimeout(() => {
      probeTimer = null;
      if (answered || disposed || kicked || leftIntentionally) return;
      closeBroadcastChannel(false);
      startPeerConnection(useRejoin);
    }, localProbeTimeoutMs);
  }

  return {
    get status(): PeerStatus {
      return currentStatus;
    },

    get isLocalTab(): boolean {
      return localTabMode;
    },

    connect(
      targetRoomCode: string,
      targetPlayerId: string,
      targetNickname: string,
      isRejoin = false,
    ): void {
      disposed = false;
      clearAllTimers();
      closePeerResources();
      closeBroadcastChannel(false);
      cleanupStaleLocalRooms();

      const cleanCode = sanitizeRoomCode(targetRoomCode);
      if (!isValidRoomCode(cleanCode)) {
        setStatus("error");
        callbacks.onError("INVALID_ROOM_CODE", "קוד חדר לא תקין");
        return;
      }

      roomCode = cleanCode;
      playerId = targetPlayerId.trim();
      nickname = targetNickname.trim();
      localTabMode = false;
      hasJoinedOnce = false;
      kicked = false;
      leftIntentionally = false;
      reconnectAttempts = 0;
      peerUnavailableAttempts = 0;
      lastSyncVersion = -1;
      lastSyncUpdatedAt = -1;

      setStatus("connecting");
      probeLocalHostOrFallback(isRejoin);
    },

    submitGuess(round: number, guess: string): boolean {
      if (disposed || kicked || leftIntentionally || currentStatus !== "ready") {
        return false;
      }
      return sendClientMessage({
        type: "SUBMIT_GUESS",
        playerId,
        round,
        guess,
      });
    },

    leave(): void {
      leftIntentionally = true;
      if (hasJoinedOnce && playerId) {
        sendClientMessage({ type: "LEAVE", playerId });
      }
      clearAllTimers();
      closePeerResources();
      closeBroadcastChannel(false);
      localTabMode = false;
      hasJoinedOnce = false;
      setStatus("idle");
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      clearAllTimers();
      closeBroadcastChannel(!kicked && !leftIntentionally);
      closePeerResources();
      localTabMode = false;
      currentStatus = "idle";
    },
  };
}
