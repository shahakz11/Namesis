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
  AvatarColor,
  AvatarEmoji,
  ClientToHostMessage,
  HostToClientMessage,
  PeerStatus,
  PlayerAvatar,
  SanitizedRoomState,
} from "@/types";
import {
  getOwnRecordValue,
  isValidAvatarColor,
  isValidAvatarEmoji,
  isValidClientMessage,
  isValidHostMessage,
  isValidRoomCode,
  sanitizeRoomCode,
} from "@/types";
import {
  BROADCAST_CHANNEL_NAME,
  type BroadcastChannelFactory,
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
  type FetchLike,
  isValidBroadcastEnvelope,
  MAX_CLIENT_RECONNECT_ATTEMPTS,
  MAX_PEER_UNAVAILABLE_RETRIES,
  type PeerErrorLike,
  type PeerFactory,
  type PeerLike,
  peerIdForRoom,
  postRelayJson,
} from "./protocol";
import {
  createRelayPollController,
  resolveTransportOptions,
  teardownBroadcastChannel,
} from "./transportHelpers";

export type ReconnectTerminalReason = "connection_lost" | "room_closed";

export interface ClientReconnectState {
  readonly state: "idle" | "reconnecting" | "offline";
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly reason: ReconnectTerminalReason | null;
}

export interface ClientTransportCallbacks {
  onStatusChange: (status: PeerStatus) => void;
  onReconnectStateChange?: (state: ClientReconnectState) => void;
  onRoomSync: (room: SanitizedRoomState, serverNow: number) => void;
  onJoinAck: (msg: Extract<HostToClientMessage, { type: "JOIN_ACK" }>) => void;
  onKicked: (reason?: string) => void;
  onError: (code: string, message: string) => void;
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
  submitGuess(round: number, guess: string): Promise<boolean>;
  leave(): void;
  dispose(): void;
}

export interface ClientTransportOptions {
  peerFactory?: PeerFactory;
  broadcastChannelFactory?: BroadcastChannelFactory;
  relayFetch?: FetchLike | null;
  relayEndpoint?: string;
  relayPollIntervalMs?: number;
  relayHiddenPollIntervalMs?: number;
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
  const {
    peerFactory: customPeerFactory,
    broadcastChannelFactory,
    relayFetch,
    relayEndpoint,
    relayPollIntervalMs,
    relayHiddenPollIntervalMs,
  } = resolveTransportOptions(options);
  const maxReconnectAttempts = options.maxReconnectAttempts ?? MAX_CLIENT_RECONNECT_ATTEMPTS;
  const reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS;
  const maxPeerUnavailableRetries =
    options.maxPeerUnavailableRetries ?? MAX_PEER_UNAVAILABLE_RETRIES;
  const peerUnavailableRetryDelayMs =
    options.peerUnavailableRetryDelayMs ?? DEFAULT_PEER_UNAVAILABLE_RETRY_DELAY_MS;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const localProbeTimeoutMs = options.localProbeTimeoutMs ?? DEFAULT_LOCAL_PROBE_TIMEOUT_MS;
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
  const relayPoll = createRelayPollController();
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

  function enterTerminalOffline(reason: ReconnectTerminalReason): void {
    clearAllTimers();
    closePeerResources();
    closeBroadcastChannel(false);
    localTabMode = false;
    relayMode = false;
    relayClientToken = null;
    lastSyncVersion = -1;
    lastSyncUpdatedAt = -1;
    setReconnectState({
      state: "offline",
      attempt: reconnectAttempts,
      maxAttempts: maxReconnectAttempts,
      reason,
    });
    setStatus("offline");
    if (!disposed) {
      callbacks.onHostDisconnected();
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

  function stopRelayPolling(): void {
    relayPoll.stop();
    relayConsecutiveErrors = 0;
    relayPendingAckIds = [];
    relaySeenMessageIds.clear();
  }

  function rememberRelaySeenMessageId(id: string): boolean {
    if (relaySeenMessageIds.has(id)) return false;
    relaySeenMessageIds.add(id);
    if (relaySeenMessageIds.size > 500) {
      const oldest = relaySeenMessageIds.values().next().value;
      if (oldest !== undefined) {
        relaySeenMessageIds.delete(oldest);
      }
    }
    return true;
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

  function buildHandshakeMessage(useRejoin: boolean): ClientToHostMessage {
    if (!useRejoin) {
      const msg: Extract<ClientToHostMessage, { type: "JOIN" }> = {
        type: "JOIN",
        playerId,
        nickname,
      };
      if (avatar && isValidAvatarEmoji(avatar.emoji)) {
        msg.avatarEmoji = avatar.emoji;
      }
      if (avatar && isValidAvatarColor(avatar.color)) {
        msg.avatarColor = avatar.color;
      }
      if (asSpectatorMode) {
        msg.asSpectator = true;
      }
      return msg;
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
    if (avatar && isValidAvatarEmoji(avatar.emoji)) {
      msg.avatarEmoji = avatar.emoji;
    }
    if (avatar && isValidAvatarColor(avatar.color)) {
      msg.avatarColor = avatar.color;
    }
    if (asSpectatorMode) {
      msg.asSpectator = true;
    }
    return msg;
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

    if (relayMode) {
      if (!relayFetch || !roomCode || !relayClientToken) return false;
      void postRelayJson(relayFetch, relayEndpoint, {
        action: "client_send",
        code: roomCode,
        senderId: tabSenderId,
        clientToken: relayClientToken,
        payload: msg,
      });
      return true;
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

    const wasLocalTab = localTabMode;
    const wasRelay = relayMode || lastTransportMode === "relay";

    connectTimer = clearTimer(connectTimer);
    stopHeartbeat();
    stopRelayPolling();
    closePeerResources();
    lastSyncVersion = -1;
    lastSyncUpdatedAt = -1;

    if (wasLocalTab) {
      enterTerminalOffline("room_closed");
      return;
    }

    if (!hasJoinedOnce) {
      relayMode = false;
      relayClientToken = null;
      setStatus("offline");
      callbacks.onError("CONNECTION_FAILED", "לא ניתן להתחבר למארח");
      return;
    }

    if (wasRelay) {
      relayMode = false;
      relayClientToken = null;
    }

    if (reconnectAttempts < maxReconnectAttempts) {
      reconnectAttempts += 1;
      setReconnectState({
        state: "reconnecting",
        attempt: reconnectAttempts,
        maxAttempts: maxReconnectAttempts,
        reason: null,
      });
      setStatus("reconnecting");
      const delay = reconnectBaseDelayMs * 2 ** (reconnectAttempts - 1);
      reconnectTimer = clearTimer(reconnectTimer);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (disposed || kicked || leftIntentionally) return;
        if (wasRelay && relayFetch) {
          tabSenderId = createUniqueSenderId();
          tryRelayOrFallbackToPeer(true, true);
        } else {
          startPeerConnection(true);
        }
      }, delay);
      return;
    }

    enterTerminalOffline("connection_lost");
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
          leftIntentionally = true;
          stopHeartbeat();
          stopRelayPolling();
          closePeerResources();
          closeBroadcastChannel(false);
          relayMode = false;
          relayClientToken = null;
          setStatus("error");
          callbacks.onJoinAck(raw);
          callbacks.onError("JOIN_REJECTED", raw.reason ?? "ההצטרפות לחדר נדחתה");
          return;
        }

        hasJoinedOnce = true;
        reconnectAttempts = 0;
        peerUnavailableAttempts = 0;
        lastTransportMode = localTabMode ? "local" : relayMode ? "relay" : "peer";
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
        kicked = true;
        clearAllTimers();
        closePeerResources();
        closeBroadcastChannel(false);
        localTabMode = false;
        relayMode = false;
        relayClientToken = null;
        setStatus("offline");
        callbacks.onKicked(raw.reason);
        return;
      }

      case "PONG": {
        // Deadline already cleared above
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

      if (hasJoinedOnce && !localTabMode) {
        handleUnexpectedDisconnect();
        return;
      }

      closePeerResources();
      closeBroadcastChannel(false);
      stopRelayPolling();
      localTabMode = false;
      relayMode = false;
      relayClientToken = null;
      setStatus("offline");
      callbacks.onError(
        "CONNECT_TIMEOUT",
        "פג זמן ההתחברות למארח. בדקו שהחדר עדיין פתוח או נסו מרשת Wi-Fi אחרת.",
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
      } catch {
        handleUnexpectedDisconnect();
        return;
      }

      activeConn = conn;

      let handshakeSent = false;
      const sendHandshake = (): void => {
        if (handshakeSent || disposed || activeConn !== conn) return;
        handshakeSent = true;
        const msg = buildHandshakeMessage(useRejoin);
        if (!sendClientMessage(msg)) {
          connectTimer = clearTimer(connectTimer);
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
          connectTimer = clearTimer(connectTimer);
          closePeerResources();
          reconnectTimer = clearTimer(reconnectTimer);
          const retryDelay = peerUnavailableRetryDelayMs * peerUnavailableAttempts;
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            if (disposed || kicked || leftIntentionally) return;
            startPeerConnection(useRejoin);
          }, retryDelay);
          return;
        }
        connectTimer = clearTimer(connectTimer);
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

  function startPeerConnection(useRejoin: boolean): void {
    closePeerResources();
    if (disposed || kicked || leftIntentionally) return;

    armConnectTimeout();

    const initSeq = ++peerInitSeq;

    let peerOrPromise: PeerLike | Promise<PeerLike>;
    try {
      peerOrPromise = customPeerFactory ? customPeerFactory() : createDefaultPeer();
    } catch {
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
              // Ignore destroy errors on stale peer
            }
            return;
          }
          attachPeerListeners(peer, useRejoin);
        })
        .catch(() => {
          if (disposed || kicked || leftIntentionally || initSeq !== peerInitSeq) return;
          connectTimer = clearTimer(connectTimer);
          handleUnexpectedDisconnect();
        });
    } else {
      attachPeerListeners(peerOrPromise, useRejoin);
    }
  }

  function recordRelayPollFailure(): void {
    relayConsecutiveErrors += 1;
    if (relayConsecutiveErrors >= 5) {
      handleUnexpectedDisconnect();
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
      try {
        const res = await postRelayJson(relayFetch, relayEndpoint, {
          action: "client_poll",
          code: targetCode,
          senderId: tabSenderId,
          clientToken: token,
          afterSeq: relayLastOutboxSeq,
          ackIds: ackBatch.length > 0 ? ackBatch : undefined,
          ...(hasJoinedOnce && lastSyncVersion >= 0 ? { sinceVersion: lastSyncVersion } : {}),
        });

        if (disposed || kicked || leftIntentionally || !relayMode || targetCode !== roomCode) {
          return;
        }

        if (!res) {
          recordRelayPollFailure();
          return;
        }

        if (res.status === 404) {
          try {
            const errBody = (await res.json()) as { ok?: boolean; error?: string };
            if (errBody?.error === "ROOM_NOT_FOUND") {
              enterTerminalOffline("room_closed");
              return;
            }
          } catch {
            // Non-JSON 404
          }
        }

        if (!res.ok) {
          recordRelayPollFailure();
          return;
        }

        const data = (await res.json()) as {
          ok?: boolean;
          messages?: Array<{ id?: string; seq: number; payload: unknown }>;
          roomSync?: { room: SanitizedRoomState; serverNow: number } | null;
        };
        if (!data?.ok) return;

        if (ackBatch.length > 0) {
          const ackedSet = new Set(ackBatch);
          relayPendingAckIds = relayPendingAckIds.filter((id) => !ackedSet.has(id));
        }

        relayConsecutiveErrors = 0;

        if (Array.isArray(data.messages)) {
          for (const item of data.messages) {
            if (typeof item.id === "string" && item.id.length > 0) {
              relayPendingAckIds.push(item.id);
              if (!rememberRelaySeenMessageId(item.id)) {
                continue;
              }
            }
            if (typeof item.seq === "number" && item.seq > relayLastOutboxSeq) {
              relayLastOutboxSeq = item.seq;
            }
            handleHostMessage(item.payload);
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
        recordRelayPollFailure();
      }
    });
  }

  function tryRelayOrFallbackToPeer(useRejoin: boolean, relayOnly = false): void {
    if (disposed || kicked || leftIntentionally) return;
    if (!relayFetch) {
      if (relayOnly) {
        handleUnexpectedDisconnect();
        return;
      }
      startPeerConnection(useRejoin);
      return;
    }

    const msg = buildHandshakeMessage(useRejoin);

    if (!isValidClientMessage(msg)) {
      setStatus("error");
      callbacks.onError("INVALID_JOIN_PAYLOAD", "פרטי ההצטרפות אינם תקינים");
      return;
    }

    const targetCode = roomCode;
    armConnectTimeout();

    void (async () => {
      const res = await postRelayJson(relayFetch, relayEndpoint, {
        action: "client_send",
        code: targetCode,
        senderId: tabSenderId,
        payload: msg,
      });

      if (disposed || kicked || leftIntentionally || targetCode !== roomCode) {
        return;
      }

      if (res && res.ok) {
        try {
          const data = (await res.json()) as { ok?: boolean; clientToken?: unknown };
          if (data?.ok && typeof data.clientToken === "string" && data.clientToken.length > 0) {
            relayClientToken = data.clientToken;
            relayMode = true;
            lastTransportMode = "relay";
            relayLastOutboxSeq = 0;
            relayConsecutiveErrors = 0;
            relayPendingAckIds = [];
            relaySeenMessageIds.clear();
            relayPoll.start(pollRelayOutbox, relayPollIntervalMs, true, relayHiddenPollIntervalMs);
            return;
          }
        } catch {
          // Fall through
        }
      }

      if (res && res.status === 429) {
        try {
          const errBody = (await res.json()) as { ok?: boolean; error?: string };
          if (errBody?.ok === false && errBody?.error === "ROOM_FULL") {
            connectTimer = clearTimer(connectTimer);
            setStatus("error");
            callbacks.onError("ROOM_FULL", "החדר מלא, לא ניתן להצטרף כרגע");
            return;
          }
        } catch {
          // Ignore non-JSON 429
        }
      }

      if (res && res.status === 404) {
        try {
          const errBody = (await res.json()) as { ok?: boolean; error?: string };
          if (errBody?.ok === false && errBody?.error === "ROOM_NOT_FOUND") {
            if (hasJoinedOnce || relayOnly) {
              enterTerminalOffline("room_closed");
              return;
            }
            connectTimer = clearTimer(connectTimer);
            setStatus("error");
            callbacks.onError("ROOM_NOT_FOUND", "החדר לא נמצא או שהמארח סגר את החדר");
            return;
          }
        } catch {
          // Non-JSON 404 (e.g. vite preview static host) -> fall back to PeerJS when not relayOnly
        }
      }

      if (relayOnly) {
        handleUnexpectedDisconnect();
        return;
      }

      // Relay unavailable on this host -> seamlessly fall back to PeerJS P2P
      connectTimer = clearTimer(connectTimer);
      startPeerConnection(useRejoin);
    })();
  }

  function probeLocalHostOrFallback(useRejoin: boolean): void {
    const channel = broadcastChannelFactory(BROADCAST_CHANNEL_NAME);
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
        callbacks.onError("INVALID_ROOM_CODE", "קוד חדר לא תקין");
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
      localTabMode = false;
      relayMode = false;
      lastTransportMode = null;
      relayClientToken = null;
      relayLastOutboxSeq = 0;
      hasJoinedOnce = false;
      kicked = false;
      leftIntentionally = false;
      reconnectAttempts = 0;
      peerUnavailableAttempts = 0;
      lastSyncVersion = -1;
      lastSyncUpdatedAt = -1;

      setReconnectState({
        state: "idle",
        attempt: 0,
        maxAttempts: maxReconnectAttempts,
        reason: null,
      });
      setStatus("connecting");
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
      localTabMode = false;
      relayMode = false;
      relayClientToken = null;
      relayLastOutboxSeq = 0;
      relayConsecutiveErrors = 0;
      peerUnavailableAttempts = 0;
      lastSyncVersion = -1;
      lastSyncUpdatedAt = -1;
      hasJoinedOnce = true;
      reconnectAttempts = 1;

      setReconnectState({
        state: "reconnecting",
        attempt: reconnectAttempts,
        maxAttempts: maxReconnectAttempts,
        reason: null,
      });
      setStatus("reconnecting");

      if (lastTransportMode === "relay" && relayFetch) {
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
        if (!relayFetch || !roomCode || !relayClientToken) return false;
        const targetCode = roomCode;
        const res = await postRelayJson(relayFetch, relayEndpoint, {
          action: "client_send",
          code: targetCode,
          senderId: tabSenderId,
          clientToken: relayClientToken,
          payload: msg,
        });
        if (!res) return false;
        if (res.status === 404) {
          try {
            const errBody = (await res.json()) as { ok?: boolean; error?: string };
            if (errBody?.error === "ROOM_NOT_FOUND") {
              if (!disposed && !kicked && !leftIntentionally && targetCode === roomCode) {
                enterTerminalOffline("room_closed");
              }
              return false;
            }
          } catch {
            // Non-JSON 404
          }
        }
        return Boolean(res.ok);
      }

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
      relayMode = false;
      lastTransportMode = null;
      relayClientToken = null;
      hasJoinedOnce = false;
      reconnectToken = undefined;
      reconnectAttempts = 0;
      lastSyncVersion = -1;
      lastSyncUpdatedAt = -1;
      setReconnectState({
        state: "idle",
        attempt: 0,
        maxAttempts: maxReconnectAttempts,
        reason: null,
      });
      setStatus("idle");
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      clearAllTimers();
      closeBroadcastChannel(!kicked && !leftIntentionally);
      closePeerResources();
      localTabMode = false;
      relayMode = false;
      lastTransportMode = null;
      relayClientToken = null;
      currentReconnectState = {
        state: "idle",
        attempt: 0,
        maxAttempts: maxReconnectAttempts,
        reason: null,
      };
      currentStatus = "idle";
    },
  };
}
