/**
 * Host-authoritative multiplayer transport (PeerJS + same-browser BroadcastChannel v2).
 *
 * Security & Reliability guarantees (Audit #6 P0-7, P1-8, P1-9):
 * - Binds every authenticated PeerJS `DataConnection` (and local-tab `senderId`) to its `playerId`.
 * - Validates every incoming payload with `isValidClientMessage`; drops & errors on malformed packets.
 * - Rejects unauthenticated messages before `JOIN`/`REJOIN` succeeds and blocks `playerId` spoofing.
 * - Never broadcasts `SYNC_ROOM` on `conn.on("open")` before authentication completes.
 * - Invokes `sanitize(room, peerPlayerId)` individually per peer during `broadcast()` so no secret
 *   guesses ever leak during `"input"` or `"finalizing"`.
 * - Handles `conn.close` / `conn.error`, `kickPeer`, `unavailable-id` room-code regeneration retries,
 *   and leak-free `dispose()`.
 */

import type {
  ClientToHostMessage,
  HostToClientMessage,
  PeerStatus,
  RoomState,
  SanitizedRoomState,
} from "@/types";
import { isValidClientMessage, isValidRoomCode, sanitizeRoomCode } from "@/types";
import {
  BROADCAST_CHANNEL_NAME,
  DEFAULT_HOST_RECONNECT_BASE_DELAY_MS,
  DEFAULT_KICK_CLOSE_DELAY_MS,
  DEFAULT_RELAY_CLIENT_TIMEOUT_MS,
  DEFAULT_RELAY_LIVENESS_SWEEP_INTERVAL_MS,
  DEFAULT_RELAY_MAX_CONSECUTIVE_ERRORS,
  DEFAULT_RELAY_POLL_INTERVAL_MS,
  DEFAULT_RELAY_RECONNECTING_ERRORS,
  MAX_HOST_RECONNECT_ATTEMPTS,
  MAX_UNAVAILABLE_ID_RETRIES,
  RELAY_API_ENDPOINT,
  createDefaultBroadcastChannel,
  createDefaultFetch,
  createDefaultPeer,
  createUniqueSenderId,
  generateFallbackRoomCode,
  isValidBroadcastEnvelope,
  peerIdForRoom,
  type BroadcastChannelFactory,
  type BroadcastChannelLike,
  type BroadcastEnvelope,
  type DataConnectionLike,
  type FetchLike,
  type PeerErrorLike,
  type PeerFactory,
  type PeerLike,
} from "./protocol";
import {
  cleanupStaleLocalRooms,
  removeLocalRoomSnapshot,
  saveLocalRoomSnapshot,
} from "./storage";

export type RoomSanitizer = (
  room: RoomState,
  peerPlayerId: string | null,
) => SanitizedRoomState;

export interface JoinDecision {
  accepted: boolean;
  assignedNickname?: string;
  reason?: string;
  room?: SanitizedRoomState;
}

export interface HostTransportCallbacks {
  onPeerStatusChange: (status: PeerStatus, roomCode: string) => void;
  onClientJoin: (playerId: string, nickname: string, isRejoin: boolean) => JoinDecision;
  onClientSubmit: (playerId: string, round: number, guess: string) => void;
  onClientLeave: (playerId: string) => void;
  onPeerDisconnected: (playerId: string) => void;
  onRoomCodeChanged?: (newCode: string) => void;
}

export interface HostTransport {
  readonly status: PeerStatus;
  readonly roomCode: string;
  start(initialCode: string): void;
  broadcast(room: RoomState, sanitize: RoomSanitizer): void;
  kickPeer(playerId: string, reason?: string): void;
  dispose(): void;
}

export interface HostTransportOptions {
  peerFactory?: PeerFactory;
  broadcastChannelFactory?: BroadcastChannelFactory;
  relayFetch?: FetchLike | null;
  relayEndpoint?: string;
  relayPollIntervalMs?: number;
  relayClientTimeoutMs?: number;
  relayLivenessSweepIntervalMs?: number;
  relayReconnectingErrors?: number;
  relayMaxConsecutiveErrors?: number;
  generateRoomCode?: () => string;
  maxUnavailableIdRetries?: number;
  maxHostReconnectAttempts?: number;
  hostReconnectBaseDelayMs?: number;
  kickCloseDelayMs?: number;
}

const OFFLINE_PEER_ERRORS = new Set([
  "network",
  "server-error",
  "socket-error",
  "socket-closed",
  "disconnected",
  "browser-incompatible",
  "webrtc",
]);

export function createHostTransport(
  callbacks: HostTransportCallbacks,
  options: HostTransportOptions = {},
): HostTransport {
  const peerFactory = options.peerFactory ?? createDefaultPeer;
  const broadcastChannelFactory =
    options.broadcastChannelFactory ?? createDefaultBroadcastChannel;
  const relayFetch =
    options.relayFetch !== undefined ? options.relayFetch : createDefaultFetch();
  const relayEndpoint = options.relayEndpoint ?? RELAY_API_ENDPOINT;
  const relayPollIntervalMs =
    options.relayPollIntervalMs ?? DEFAULT_RELAY_POLL_INTERVAL_MS;
  const relayClientTimeoutMs =
    options.relayClientTimeoutMs ?? DEFAULT_RELAY_CLIENT_TIMEOUT_MS;
  const relayLivenessSweepIntervalMs =
    options.relayLivenessSweepIntervalMs ??
    Math.min(
      DEFAULT_RELAY_LIVENESS_SWEEP_INTERVAL_MS,
      Math.max(100, Math.floor(relayClientTimeoutMs / 4)),
    );
  const relayReconnectingErrors =
    options.relayReconnectingErrors ?? DEFAULT_RELAY_RECONNECTING_ERRORS;
  const relayMaxConsecutiveErrors =
    options.relayMaxConsecutiveErrors ?? DEFAULT_RELAY_MAX_CONSECUTIVE_ERRORS;
  const generateCode = options.generateRoomCode ?? generateFallbackRoomCode;
  const maxUnavailableIdRetries =
    options.maxUnavailableIdRetries ?? MAX_UNAVAILABLE_ID_RETRIES;
  const maxHostReconnectAttempts =
    options.maxHostReconnectAttempts ?? MAX_HOST_RECONNECT_ATTEMPTS;
  const hostReconnectBaseDelayMs =
    options.hostReconnectBaseDelayMs ?? DEFAULT_HOST_RECONNECT_BASE_DELAY_MS;
  const kickCloseDelayMs = options.kickCloseDelayMs ?? DEFAULT_KICK_CLOSE_DELAY_MS;

  let currentStatus: PeerStatus = "idle";
  let currentCode = "";
  let disposed = false;
  let activePeer: PeerLike | null = null;
  let peerReady = false;
  let unavailableIdRetries = 0;
  let hostReconnectAttempts = 0;
  let latestRoom: RoomState | null = null;

  // Strict authenticated PeerJS connection bindings
  const connToPlayerId = new Map<DataConnectionLike, string>();
  const playerIdToConn = new Map<string, DataConnectionLike>();
  const unauthenticatedConns = new Set<DataConnectionLike>();
  // Outgoing message buffer for PeerJS connections where `data` arrives before `conn.open === true`
  const pendingPeerMessages = new Map<DataConnectionLike, HostToClientMessage[]>();

  // Strict authenticated BroadcastChannel (same-browser multi-tab) bindings
  let broadcastChannel: BroadcastChannelLike | null = null;
  const senderIdToLocalPlayer = new Map<string, string>();
  const localPlayerToSenderId = new Map<string, string>();

  // Strict authenticated HTTPS Relay bindings (Netlify Function + Blobs)
  let relayActive = false;
  let relayHostToken = "";
  let relayLastInboxSeq = 0;
  let relayPollTimer: ReturnType<typeof setInterval> | null = null;
  let relayLivenessTimer: ReturnType<typeof setInterval> | null = null;
  let relayPollInFlight = false;
  let relayConsecutiveErrors = 0;
  let relayPendingAckIds: string[] = [];
  const relaySeenMessageIds = new Set<string>();
  const relaySenderToPlayer = new Map<string, string>();
  const relayPlayerToSender = new Map<string, string>();
  const relaySenderLastSeen = new Map<string, number>();
  const relaySenderLastServerPresence = new Map<string, number>();

  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

  function setStatus(next: PeerStatus): void {
    currentStatus = next;
    if (!disposed) {
      callbacks.onPeerStatusChange(next, currentCode);
    }
  }

  function scheduleTimer(fn: () => void, delayMs: number): void {
    const handle = setTimeout(() => {
      pendingTimers.delete(handle);
      fn();
    }, delayMs);
    pendingTimers.add(handle);
  }

  function clearAllTimers(): void {
    for (const handle of pendingTimers) {
      clearTimeout(handle);
    }
    pendingTimers.clear();
  }

  function enqueuePendingPeerMessage(
    conn: DataConnectionLike,
    msg: HostToClientMessage,
  ): void {
    const queue = pendingPeerMessages.get(conn) ?? [];
    // Coalesce consecutive SYNC_ROOM snapshots so a newly-opening peer gets the latest state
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
    if (disposed || !conn.open) return;
    const queue = pendingPeerMessages.get(conn);
    if (!queue || queue.length === 0) return;
    pendingPeerMessages.delete(conn);
    for (const msg of queue) {
      try {
        conn.send(msg);
      } catch {
        // Ignore send errors on closing sockets
      }
    }
  }

  function safeSend(conn: DataConnectionLike, msg: HostToClientMessage): boolean {
    if (!conn.open) {
      // PeerJS can emit `data` on the host side slightly before `conn.open` flips to true;
      // buffer replies (especially JOIN_ACK) and flush them as soon as `open` fires.
      enqueuePendingPeerMessage(conn, msg);
      return true;
    }
    try {
      conn.send(msg);
      return true;
    } catch {
      return false;
    }
  }

  function safeClose(conn: DataConnectionLike): void {
    try {
      conn.close();
    } catch {
      // Ignore already-closed socket errors
    }
  }

  function postToLocalTab(targetId: string, payload: HostToClientMessage): void {
    if (!broadcastChannel || !currentCode) return;
    const envelope: BroadcastEnvelope = {
      channel: BROADCAST_CHANNEL_NAME,
      roomCode: currentCode,
      direction: "h2c",
      targetId,
      payload,
    };
    try {
      broadcastChannel.postMessage(envelope);
    } catch {
      // Ignore closed channel errors
    }
  }

  function clearLocalBindingForPlayer(playerId: string): void {
    const oldSender = localPlayerToSenderId.get(playerId);
    if (oldSender) {
      localPlayerToSenderId.delete(playerId);
      if (senderIdToLocalPlayer.get(oldSender) === playerId) {
        senderIdToLocalPlayer.delete(oldSender);
      }
    }
  }

  function clearRelayBindingForPlayer(playerId: string): void {
    const oldSender = relayPlayerToSender.get(playerId);
    if (oldSender) {
      relayPlayerToSender.delete(playerId);
      if (relaySenderToPlayer.get(oldSender) === playerId) {
        relaySenderToPlayer.delete(oldSender);
      }
      relaySenderLastSeen.delete(oldSender);
      relaySenderLastServerPresence.delete(oldSender);
    }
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

  function touchRelaySenderActivity(senderId: string, now = Date.now()): void {
    relaySenderLastSeen.set(senderId, now);
  }

  function stopRelayLivenessSweeper(): void {
    if (relayLivenessTimer !== null) {
      clearInterval(relayLivenessTimer);
      relayLivenessTimer = null;
    }
  }

  function sweepExpiredRelaySenders(): void {
    if (disposed || !relayActive || relayClientTimeoutMs <= 0) return;
    const now = Date.now();
    const expired: Array<{ senderId: string; playerId: string }> = [];

    for (const [senderId, playerId] of relaySenderToPlayer.entries()) {
      const lastSeen = relaySenderLastSeen.get(senderId);
      if (lastSeen !== undefined && now - lastSeen >= relayClientTimeoutMs) {
        expired.push({ senderId, playerId });
      }
    }

    for (const { senderId, playerId } of expired) {
      relaySenderToPlayer.delete(senderId);
      relaySenderLastSeen.delete(senderId);
      relaySenderLastServerPresence.delete(senderId);
      if (relayPlayerToSender.get(playerId) === senderId) {
        relayPlayerToSender.delete(playerId);
        if (!disposed) {
          callbacks.onPeerDisconnected(playerId);
        }
      }
    }
  }

  function startRelayLivenessSweeper(): void {
    stopRelayLivenessSweeper();
    if (relayClientTimeoutMs <= 0 || relayLivenessSweepIntervalMs <= 0) return;
    relayLivenessTimer = setInterval(() => {
      sweepExpiredRelaySenders();
    }, relayLivenessSweepIntervalMs);
  }

  async function relayPost(payload: Record<string, unknown>): Promise<Response | null> {
    if (!relayFetch) return null;
    try {
      return await relayFetch(relayEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    } catch {
      return null;
    }
  }

  function sendToRelaySender(targetSenderId: string, payload: HostToClientMessage): void {
    if (!relayActive || !currentCode || !relayHostToken) return;
    void relayPost({
      action: "host_send",
      code: currentCode,
      hostToken: relayHostToken,
      targetSenderId,
      payload,
    });
  }

  function stopRelayPolling(): void {
    if (relayPollTimer !== null) {
      clearInterval(relayPollTimer);
      relayPollTimer = null;
    }
    stopRelayLivenessSweeper();
    relayPollInFlight = false;
  }

  function handleRelayPollFailure(terminalStatus?: 403 | 404): void {
    if (disposed) return;
    if (terminalStatus === 403 || terminalStatus === 404) {
      relayActive = false;
      relayConsecutiveErrors = 0;
      stopRelayPolling();
      if (!peerReady) {
        setStatus(terminalStatus === 403 ? "error" : "offline");
      }
      return;
    }

    relayConsecutiveErrors += 1;
    if (!peerReady) {
      if (relayConsecutiveErrors >= relayMaxConsecutiveErrors) {
        if (currentStatus !== "offline") {
          setStatus("offline");
        }
      } else if (relayConsecutiveErrors >= relayReconnectingErrors) {
        if (currentStatus !== "reconnecting") {
          setStatus("reconnecting");
        }
      }
    }
  }

  async function pollRelayInbox(): Promise<void> {
    if (disposed || !relayActive || relayPollInFlight || !currentCode || !relayHostToken) {
      return;
    }
    relayPollInFlight = true;
    const pollCode = currentCode;
    const pollToken = relayHostToken;
    const ackBatch = relayPendingAckIds.slice();
    try {
      const res = await relayPost({
        action: "host_poll",
        code: pollCode,
        hostToken: pollToken,
        afterSeq: relayLastInboxSeq,
        ackIds: ackBatch.length > 0 ? ackBatch : undefined,
      });
      if (disposed || pollCode !== currentCode || pollToken !== relayHostToken || !relayActive) {
        return;
      }
      if (!res) {
        handleRelayPollFailure();
        return;
      }
      if (res.status === 403 || res.status === 404) {
        handleRelayPollFailure(res.status);
        return;
      }
      if (!res.ok) {
        handleRelayPollFailure();
        return;
      }
      const data = (await res.json()) as {
        ok?: boolean;
        messages?: Array<{ id?: string; seq: number; senderId: string; payload: unknown }>;
        presence?: Record<string, number>;
      };
      if (disposed || pollCode !== currentCode || pollToken !== relayHostToken || !relayActive) {
        return;
      }
      if (!data?.ok || !Array.isArray(data.messages)) {
        handleRelayPollFailure();
        return;
      }

      if (ackBatch.length > 0) {
        const ackedSet = new Set(ackBatch);
        relayPendingAckIds = relayPendingAckIds.filter((id) => !ackedSet.has(id));
      }

      relayConsecutiveErrors = 0;
      if (currentStatus !== "ready") {
        setStatus("ready");
      }

      const now = Date.now();
      for (const item of data.messages) {
        if (typeof item.id === "string" && item.id.length > 0) {
          relayPendingAckIds.push(item.id);
          if (!rememberRelaySeenMessageId(item.id)) {
            continue;
          }
        }
        if (typeof item.seq === "number" && item.seq > relayLastInboxSeq) {
          relayLastInboxSeq = item.seq;
        }
        if (typeof item.senderId !== "string") continue;
        if (!isValidClientMessage(item.payload)) {
          sendToRelaySender(item.senderId, {
            type: "ERROR",
            code: "INVALID_MESSAGE",
            message: "הודעה לא תקינה",
          });
          continue;
        }
        handleAuthenticatedMessage(item.payload, {
          kind: "relay",
          senderId: item.senderId,
        });
        if (relaySenderToPlayer.has(item.senderId)) {
          touchRelaySenderActivity(item.senderId, now);
        }
      }

      if (data.presence && typeof data.presence === "object" && !Array.isArray(data.presence)) {
        for (const [senderId, serverTs] of Object.entries(data.presence)) {
          if (!relaySenderToPlayer.has(senderId)) continue;
          if (typeof serverTs !== "number" || !Number.isFinite(serverTs)) continue;
          const prevServerTs = relaySenderLastServerPresence.get(senderId);
          if (prevServerTs === undefined || serverTs > prevServerTs) {
            relaySenderLastServerPresence.set(senderId, serverTs);
            touchRelaySenderActivity(senderId, now);
          }
        }
      }

      sweepExpiredRelaySenders();
    } catch {
      if (!disposed && pollCode === currentCode && pollToken === relayHostToken && relayActive) {
        handleRelayPollFailure();
      }
    } finally {
      relayPollInFlight = false;
    }
  }

  function openRelayRoom(): void {
    stopRelayPolling();
    relayActive = false;
    relayLastInboxSeq = 0;
    relayConsecutiveErrors = 0;
    relayPendingAckIds = [];
    relaySeenMessageIds.clear();
    relaySenderToPlayer.clear();
    relayPlayerToSender.clear();
    relaySenderLastSeen.clear();
    relaySenderLastServerPresence.clear();
    if (!relayFetch || !currentCode) return;

    const targetCode = currentCode;
    const token = `host_${createUniqueSenderId()}`;
    relayHostToken = token;

    void (async () => {
      const res = await relayPost({
        action: "host_open",
        code: targetCode,
        hostToken: token,
      });
      if (!res || disposed || currentCode !== targetCode || relayHostToken !== token) {
        return;
      }

      if (res.status === 409) {
        if (unavailableIdRetries < maxUnavailableIdRetries) {
          unavailableIdRetries += 1;
          const previousCode = currentCode;
          let nextCode = sanitizeRoomCode(generateCode());
          if (!isValidRoomCode(nextCode) || nextCode === previousCode) {
            nextCode = generateFallbackRoomCode();
          }
          removeLocalRoomSnapshot(previousCode);
          currentCode = nextCode;
          callbacks.onRoomCodeChanged?.(currentCode);
          openRelayRoom();
          initPeerForCurrentCode();
          return;
        }
        if (!peerReady) {
          destroyActivePeer();
          setStatus("error");
        }
        return;
      }

      if (!res.ok) {
        return;
      }
      try {
        const data = (await res.json()) as { ok?: boolean };
        if (!data?.ok) return;
      } catch {
        return;
      }
      if (disposed || currentCode !== targetCode || relayHostToken !== token) return;

      relayActive = true;
      relayConsecutiveErrors = 0;
      setStatus("ready");

      if (relayPollIntervalMs > 0) {
        relayPollTimer = setInterval(() => {
          void pollRelayInbox();
        }, relayPollIntervalMs);
      }
      startRelayLivenessSweeper();
      void pollRelayInbox();
    })();
  }

  function closeRelayRoom(notifyServer: boolean): void {
    const wasActive = relayActive;
    const oldCode = currentCode;
    const oldToken = relayHostToken;
    stopRelayPolling();
    relayActive = false;
    relayHostToken = "";
    relayLastInboxSeq = 0;
    relayConsecutiveErrors = 0;
    relayPendingAckIds = [];
    relaySeenMessageIds.clear();
    relaySenderToPlayer.clear();
    relayPlayerToSender.clear();
    relaySenderLastSeen.clear();
    relaySenderLastServerPresence.clear();

    if (notifyServer && wasActive && oldCode && oldToken) {
      void relayPost({
        action: "host_close",
        code: oldCode,
        hostToken: oldToken,
      });
    }
  }

  function clearPeerBindingForPlayer(playerId: string, closeOldSocket: boolean): void {
    const oldConn = playerIdToConn.get(playerId);
    if (oldConn) {
      playerIdToConn.delete(playerId);
      if (connToPlayerId.get(oldConn) === playerId) {
        connToPlayerId.delete(oldConn);
      }
      if (closeOldSocket) {
        safeClose(oldConn);
      }
    }
  }

  function findDisconnectedSeatByNickname(nickname: string): string | null {
    if (!latestRoom) return null;
    const normalized = nickname.trim().toLowerCase();
    if (!normalized) return null;

    for (const player of Object.values(latestRoom.players)) {
      if (player.isBot || player.isHost || player.connected) continue;
      if (player.nickname.trim().toLowerCase() !== normalized) continue;
      const activePeerConn = playerIdToConn.get(player.id);
      if (activePeerConn && activePeerConn.open) continue;
      if (localPlayerToSenderId.has(player.id)) continue;
      if (relayPlayerToSender.has(player.id)) continue;
      return player.id;
    }
    return null;
  }

  function handleAuthenticatedMessage(
    msg: ClientToHostMessage,
    transport:
      | { kind: "peer"; conn: DataConnectionLike }
      | { kind: "local"; senderId: string }
      | { kind: "relay"; senderId: string },
  ): void {
    const sendReply = (reply: HostToClientMessage): void => {
      if (transport.kind === "peer") {
        safeSend(transport.conn, reply);
      } else if (transport.kind === "local") {
        postToLocalTab(transport.senderId, reply);
      } else {
        sendToRelaySender(transport.senderId, reply);
      }
    };

    const getBoundPlayerId = (): string | undefined =>
      transport.kind === "peer"
        ? connToPlayerId.get(transport.conn)
        : transport.kind === "local"
          ? senderIdToLocalPlayer.get(transport.senderId)
          : relaySenderToPlayer.get(transport.senderId);

    switch (msg.type) {
      case "JOIN":
      case "REJOIN": {
        const existingBound = getBoundPlayerId();
        if (existingBound && existingBound !== msg.playerId) {
          sendReply({
            type: "ERROR",
            code: "ALREADY_BOUND",
            message: "החיבור כבר משויך לשחקן אחר",
          });
          return;
        }

        let effectivePlayerId = msg.playerId;
        let isRejoin = msg.type === "REJOIN";

        // Prevent a new JOIN from hijacking an already-open active player seat;
        // mobile refresh/reclaim must use REJOIN.
        if (!isRejoin) {
          const existingPeerConn = playerIdToConn.get(msg.playerId);
          const existingLocalSender = localPlayerToSenderId.get(msg.playerId);
          const existingRelaySender = relayPlayerToSender.get(msg.playerId);
          const hijackingPeer =
            existingPeerConn &&
            existingPeerConn.open &&
            (transport.kind !== "peer" || existingPeerConn !== transport.conn);
          const hijackingLocal =
            existingLocalSender !== undefined &&
            (transport.kind !== "local" || existingLocalSender !== transport.senderId);
          const hijackingRelay =
            existingRelaySender !== undefined &&
            (transport.kind !== "relay" || existingRelaySender !== transport.senderId);

          if (hijackingPeer || hijackingLocal || hijackingRelay) {
            sendReply({
              type: "JOIN_ACK",
              playerId: msg.playerId,
              accepted: false,
              reason: "שחקן עם מזהה זה כבר מחובר לחדר",
            });
            return;
          }

          // Smooth seat recovery: if a returning player sends JOIN with their previous
          // disconnected playerId or with a nickname matching an already-disconnected
          // non-bot player, reclaim their exact seat & score as a REJOIN.
          const existingSeat = latestRoom?.players[msg.playerId];
          if (
            existingSeat &&
            !existingSeat.isBot &&
            !existingSeat.isHost &&
            !existingSeat.connected
          ) {
            isRejoin = true;
          } else if (!existingSeat && msg.nickname) {
            const reclaimedId = findDisconnectedSeatByNickname(msg.nickname);
            if (reclaimedId) {
              effectivePlayerId = reclaimedId;
              isRejoin = true;
            }
          }
        } else if (
          latestRoom &&
          !latestRoom.players[msg.playerId] &&
          msg.nickname
        ) {
          const reclaimedId = findDisconnectedSeatByNickname(msg.nickname);
          if (reclaimedId) {
            effectivePlayerId = reclaimedId;
          }
        }

        const decision = callbacks.onClientJoin(
          effectivePlayerId,
          msg.nickname ?? "",
          isRejoin,
        );

        if (!decision.accepted) {
          sendReply({
            type: "JOIN_ACK",
            playerId: effectivePlayerId,
            accepted: false,
            reason: decision.reason,
          });
          return;
        }

        // Clean up any previous transport binding for this playerId (e.g. mobile refresh rejoin)
        // BEFORE binding the new connection so the stale socket's close event won't drop the new seat.
        if (transport.kind === "peer") {
          const oldConn = playerIdToConn.get(effectivePlayerId);
          if (oldConn && oldConn !== transport.conn) {
            connToPlayerId.delete(oldConn);
            playerIdToConn.delete(effectivePlayerId);
            safeClose(oldConn);
          }
          clearLocalBindingForPlayer(effectivePlayerId);
          clearRelayBindingForPlayer(effectivePlayerId);
          unauthenticatedConns.delete(transport.conn);
          connToPlayerId.set(transport.conn, effectivePlayerId);
          playerIdToConn.set(effectivePlayerId, transport.conn);
        } else if (transport.kind === "local") {
          const oldSender = localPlayerToSenderId.get(effectivePlayerId);
          if (oldSender && oldSender !== transport.senderId) {
            senderIdToLocalPlayer.delete(oldSender);
            localPlayerToSenderId.delete(effectivePlayerId);
          }
          clearPeerBindingForPlayer(effectivePlayerId, true);
          clearRelayBindingForPlayer(effectivePlayerId);
          senderIdToLocalPlayer.set(transport.senderId, effectivePlayerId);
          localPlayerToSenderId.set(effectivePlayerId, transport.senderId);
        } else {
          const oldSender = relayPlayerToSender.get(effectivePlayerId);
          if (oldSender && oldSender !== transport.senderId) {
            relaySenderToPlayer.delete(oldSender);
            relayPlayerToSender.delete(effectivePlayerId);
            relaySenderLastSeen.delete(oldSender);
            relaySenderLastServerPresence.delete(oldSender);
          }
          clearPeerBindingForPlayer(effectivePlayerId, true);
          clearLocalBindingForPlayer(effectivePlayerId);
          relaySenderToPlayer.set(transport.senderId, effectivePlayerId);
          relayPlayerToSender.set(effectivePlayerId, transport.senderId);
          touchRelaySenderActivity(transport.senderId);
        }

        sendReply({
          type: "JOIN_ACK",
          playerId: effectivePlayerId,
          accepted: true,
          assignedNickname: decision.assignedNickname,
          room: decision.room,
        });
        return;
      }

      case "SUBMIT_GUESS": {
        const boundId = getBoundPlayerId();
        if (!boundId) {
          sendReply({
            type: "ERROR",
            code: "UNAUTHORIZED",
            message: "יש להצטרף לחדר לפני שליחת ניחוש",
          });
          return;
        }
        if (msg.playerId !== boundId) {
          sendReply({
            type: "ERROR",
            code: "FORBIDDEN",
            message: "זוהתה אי-התאמה במזהה השחקן",
          });
          return;
        }
        callbacks.onClientSubmit(boundId, msg.round, msg.guess);
        return;
      }

      case "LEAVE": {
        const boundId = getBoundPlayerId();
        if (!boundId) {
          sendReply({
            type: "ERROR",
            code: "UNAUTHORIZED",
            message: "חיבור לא מאומת",
          });
          return;
        }
        if (msg.playerId !== boundId) {
          sendReply({
            type: "ERROR",
            code: "FORBIDDEN",
            message: "זוהתה אי-התאמה במזהה השחקן",
          });
          return;
        }

        if (transport.kind === "peer") {
          connToPlayerId.delete(transport.conn);
          if (playerIdToConn.get(boundId) === transport.conn) {
            playerIdToConn.delete(boundId);
          }
          callbacks.onClientLeave(boundId);
          safeClose(transport.conn);
        } else if (transport.kind === "local") {
          senderIdToLocalPlayer.delete(transport.senderId);
          if (localPlayerToSenderId.get(boundId) === transport.senderId) {
            localPlayerToSenderId.delete(boundId);
          }
          callbacks.onClientLeave(boundId);
        } else {
          relaySenderToPlayer.delete(transport.senderId);
          relaySenderLastSeen.delete(transport.senderId);
          relaySenderLastServerPresence.delete(transport.senderId);
          if (relayPlayerToSender.get(boundId) === transport.senderId) {
            relayPlayerToSender.delete(boundId);
          }
          callbacks.onClientLeave(boundId);
        }
        return;
      }

      case "PING": {
        const boundId = getBoundPlayerId();
        if (!boundId) {
          sendReply({
            type: "ERROR",
            code: "UNAUTHORIZED",
            message: "חיבור לא מאומת",
          });
          return;
        }
        if (msg.playerId !== boundId) {
          sendReply({
            type: "ERROR",
            code: "FORBIDDEN",
            message: "זוהתה אי-התאמה במזהה השחקן",
          });
          return;
        }
        sendReply({
          type: "PONG",
          ts: msg.ts,
          serverNow: Date.now(),
        });
        return;
      }
    }
  }

  function handlePeerConnectionDrop(conn: DataConnectionLike): void {
    unauthenticatedConns.delete(conn);
    pendingPeerMessages.delete(conn);
    const boundId = connToPlayerId.get(conn);
    if (!boundId) return;

    connToPlayerId.delete(conn);
    if (playerIdToConn.get(boundId) === conn) {
      playerIdToConn.delete(boundId);
      if (!disposed) {
        callbacks.onPeerDisconnected(boundId);
      }
    }
  }

  function handleIncomingPeerConnection(conn: DataConnectionLike): void {
    if (disposed) {
      safeClose(conn);
      return;
    }

    unauthenticatedConns.add(conn);

    // Flush any queued JOIN_ACK / SYNC_ROOM if client data arrived before host's `open` settled
    conn.on("open", () => {
      flushPendingPeerMessages(conn);
    });

    // IMPORTANT (Audit #6 P0-7 & P1-9):
    // Do NOT send SYNC_ROOM on `open` — wait for validated JOIN / REJOIN first.
    conn.on("data", (rawData: unknown) => {
      if (disposed) return;
      if (!isValidClientMessage(rawData)) {
        safeSend(conn, {
          type: "ERROR",
          code: "INVALID_MESSAGE",
          message: "הודעה לא תקינה",
        });
        return;
      }
      handleAuthenticatedMessage(rawData, { kind: "peer", conn });
    });

    conn.on("close", () => {
      handlePeerConnectionDrop(conn);
    });

    conn.on("error", () => {
      handlePeerConnectionDrop(conn);
    });
  }

  function openBroadcastChannel(): void {
    closeBroadcastChannel(false);
    const channel = broadcastChannelFactory(BROADCAST_CHANNEL_NAME);
    if (!channel) return;
    broadcastChannel = channel;

    channel.onmessage = (ev) => {
      if (disposed) return;
      if (!isValidBroadcastEnvelope(ev.data)) return;
      const env = ev.data;
      if (env.roomCode !== currentCode) return;

      if (env.direction === "probe") {
        const ack: BroadcastEnvelope = {
          channel: BROADCAST_CHANNEL_NAME,
          roomCode: currentCode,
          direction: "probe_ack",
          targetId: env.senderId,
        };
        try {
          channel.postMessage(ack);
        } catch {
          // Ignore
        }
        return;
      }

      if (env.direction === "tab_closed") {
        const boundId = senderIdToLocalPlayer.get(env.senderId);
        if (boundId) {
          senderIdToLocalPlayer.delete(env.senderId);
          if (localPlayerToSenderId.get(boundId) === env.senderId) {
            localPlayerToSenderId.delete(boundId);
            if (!disposed) {
              callbacks.onPeerDisconnected(boundId);
            }
          }
        }
        return;
      }

      if (env.direction === "c2h") {
        handleAuthenticatedMessage(env.payload, {
          kind: "local",
          senderId: env.senderId,
        });
      }
    };
  }

  function closeBroadcastChannel(notifyClosed: boolean): void {
    const channel = broadcastChannel;
    broadcastChannel = null;
    if (!channel) return;

    if (notifyClosed && currentCode) {
      const closedEnv: BroadcastEnvelope = {
        channel: BROADCAST_CHANNEL_NAME,
        roomCode: currentCode,
        direction: "host_closed",
      };
      try {
        channel.postMessage(closedEnv);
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

  function destroyActivePeer(): void {
    const peer = activePeer;
    activePeer = null;
    peerReady = false;
    if (!peer) return;
    try {
      peer.destroy();
    } catch {
      // Ignore destroy errors
    }
  }

  function initPeerForCurrentCode(): void {
    destroyActivePeer();
    if (disposed) return;

    if (!relayActive) {
      setStatus("connecting");
    }

    let peer: PeerLike;
    try {
      peer = peerFactory(peerIdForRoom(currentCode));
    } catch {
      if (!relayActive) {
        setStatus("offline");
      }
      return;
    }

    activePeer = peer;

    peer.on("open", () => {
      if (disposed || activePeer !== peer) return;
      peerReady = true;
      unavailableIdRetries = 0;
      hostReconnectAttempts = 0;
      setStatus("ready");
    });

    peer.on("connection", (conn: DataConnectionLike) => {
      if (disposed || activePeer !== peer) {
        safeClose(conn);
        return;
      }
      handleIncomingPeerConnection(conn);
    });

    const scheduleHostSignalingReconnect = (targetPeer: PeerLike): void => {
      if (disposed || activePeer !== targetPeer) return;
      if (hostReconnectAttempts >= maxHostReconnectAttempts) {
        if (!relayActive) {
          setStatus("offline");
        }
        return;
      }
      hostReconnectAttempts += 1;
      if (!relayActive) {
        setStatus("reconnecting");
      }

      const attemptReconnect = (): void => {
        if (disposed || activePeer !== targetPeer) return;
        if (targetPeer.destroyed) {
          initPeerForCurrentCode();
          return;
        }
        try {
          if (typeof targetPeer.reconnect === "function") {
            targetPeer.reconnect();
          } else {
            initPeerForCurrentCode();
          }
        } catch {
          scheduleHostSignalingReconnect(targetPeer);
        }
      };

      if (hostReconnectAttempts === 1) {
        attemptReconnect();
      } else {
        const delay = Math.min(
          10_000,
          hostReconnectBaseDelayMs * Math.pow(2, hostReconnectAttempts - 2),
        );
        scheduleTimer(attemptReconnect, delay);
      }
    };

    peer.on("disconnected", () => {
      if (disposed || activePeer !== peer) return;
      peerReady = false;
      if (peer.destroyed) {
        if (!relayActive) {
          setStatus("offline");
        }
        return;
      }
      scheduleHostSignalingReconnect(peer);
    });

    peer.on("close", () => {
      if (disposed || activePeer !== peer) return;
      peerReady = false;
      if (!relayActive) {
        setStatus("offline");
      }
    });

    peer.on("error", (err: PeerErrorLike) => {
      if (disposed || activePeer !== peer) return;
      peerReady = false;
      const errType = err?.type ?? "";

      if (errType === "unavailable-id") {
        if (relayActive) return;
        if (unavailableIdRetries < maxUnavailableIdRetries) {
          unavailableIdRetries += 1;
          const previousCode = currentCode;
          let nextCode = sanitizeRoomCode(generateCode());
          if (!isValidRoomCode(nextCode) || nextCode === previousCode) {
            nextCode = generateFallbackRoomCode();
          }
          removeLocalRoomSnapshot(previousCode);
          currentCode = nextCode;
          callbacks.onRoomCodeChanged?.(currentCode);
          openRelayRoom();
          initPeerForCurrentCode();
          return;
        }
        destroyActivePeer();
        setStatus("error");
        return;
      }

      if (OFFLINE_PEER_ERRORS.has(errType)) {
        if (!relayActive) {
          setStatus("offline");
        }
        return;
      }

      if (!relayActive) {
        setStatus("error");
      }
    });
  }

  function closeAllConnections(): void {
    const connsToClose = new Set<DataConnectionLike>([
      ...unauthenticatedConns,
      ...connToPlayerId.keys(),
      ...playerIdToConn.values(),
    ]);
    unauthenticatedConns.clear();
    pendingPeerMessages.clear();
    connToPlayerId.clear();
    playerIdToConn.clear();
    senderIdToLocalPlayer.clear();
    localPlayerToSenderId.clear();

    for (const conn of connsToClose) {
      safeClose(conn);
    }
  }

  return {
    get status(): PeerStatus {
      return currentStatus;
    },

    get roomCode(): string {
      return currentCode;
    },

    start(initialCode: string): void {
      disposed = false;
      latestRoom = null;
      clearAllTimers();
      closeAllConnections();
      destroyActivePeer();
      cleanupStaleLocalRooms();

      const sanitized = sanitizeRoomCode(initialCode);
      if (isValidRoomCode(sanitized)) {
        currentCode = sanitized;
      } else {
        currentCode = generateFallbackRoomCode();
        callbacks.onRoomCodeChanged?.(currentCode);
      }

      unavailableIdRetries = 0;
      hostReconnectAttempts = 0;
      openBroadcastChannel();
      openRelayRoom();
      initPeerForCurrentCode();
    },

    broadcast(room: RoomState, sanitize: RoomSanitizer): void {
      if (disposed) return;
      latestRoom = room;
      const serverNow = Date.now();

      // Per-peer sanitization over PeerJS (Fix #6 P0-7)
      for (const [playerId, conn] of playerIdToConn.entries()) {
        const sanitized = sanitize(room, playerId);
        safeSend(conn, {
          type: "SYNC_ROOM",
          room: sanitized,
          serverNow,
        });
      }

      // Per-peer sanitization over same-browser BroadcastChannel
      if (broadcastChannel && localPlayerToSenderId.size > 0) {
        for (const [playerId, senderId] of localPlayerToSenderId.entries()) {
          const sanitized = sanitize(room, playerId);
          postToLocalTab(senderId, {
            type: "SYNC_ROOM",
            room: sanitized,
            serverNow,
          });
        }
      }

      // Persist an anonymous sanitized snapshot (no player's secret guess during input)
      const anonymousSnapshot = sanitize(room, null);
      saveLocalRoomSnapshot(anonymousSnapshot);

      // Publish per-peer sanitized snapshots over HTTPS Relay
      if (relayActive && currentCode && relayHostToken) {
        const perPlayerRooms: Record<string, SanitizedRoomState> = {};
        for (const playerId of relayPlayerToSender.keys()) {
          perPlayerRooms[playerId] = sanitize(room, playerId);
        }
        void relayPost({
          action: "host_broadcast",
          code: currentCode,
          hostToken: relayHostToken,
          serverNow,
          perPlayerRooms,
          anonymousRoom: anonymousSnapshot,
        });
      }
    },

    kickPeer(playerId: string, reason?: string): void {
      const peerConn = playerIdToConn.get(playerId);
      if (peerConn) {
        // Unbind immediately so subsequent packets are rejected and close doesn't emit disconnect
        playerIdToConn.delete(playerId);
        connToPlayerId.delete(peerConn);
        safeSend(peerConn, {
          type: "KICKED",
          playerId,
          reason,
        });
        scheduleTimer(() => {
          safeClose(peerConn);
        }, kickCloseDelayMs);
      }

      const localSender = localPlayerToSenderId.get(playerId);
      if (localSender) {
        localPlayerToSenderId.delete(playerId);
        senderIdToLocalPlayer.delete(localSender);
        postToLocalTab(localSender, {
          type: "KICKED",
          playerId,
          reason,
        });
      }

      const relaySender = relayPlayerToSender.get(playerId);
      if (relaySender) {
        relayPlayerToSender.delete(playerId);
        relaySenderToPlayer.delete(relaySender);
        relaySenderLastSeen.delete(relaySender);
        relaySenderLastServerPresence.delete(relaySender);
        sendToRelaySender(relaySender, {
          type: "KICKED",
          playerId,
          reason,
        });
      }
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      latestRoom = null;
      clearAllTimers();
      closeRelayRoom(true);
      closeBroadcastChannel(true);
      closeAllConnections();
      destroyActivePeer();
      if (currentCode) {
        removeLocalRoomSnapshot(currentCode);
      }
      currentStatus = "idle";
    },
  };
}
