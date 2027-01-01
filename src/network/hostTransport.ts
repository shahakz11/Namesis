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

import { classifyErrorKind } from "@/telemetry/diagnostics";
import type {
  AppRole,
  AvatarColor,
  AvatarEmoji,
  ClientToHostMessage,
  HostErrorCode,
  HostToClientMessage,
  JoinRejectReasonCode,
  KickReasonCode,
  PeerStatus,
  PlayerAvatar,
  ReactionBurst,
  ReactionEmoji,
  RoomState,
  SanitizedRoomState,
  UiLocale,
} from "@/types";
import {
  generateRoomCode,
  getOwnRecordValue,
  isReservedLocalPlayerId,
  isValidClientMessage,
  isValidHostMessage,
  isValidReconnectToken,
  isValidRoomCode,
  MAX_PLAYERS_PER_ROOM,
  MAX_SPECTATORS_PER_ROOM,
  sanitizeRoomCode,
} from "@/types";
import {
  BROADCAST_CHANNEL_NAME,
  type BroadcastChannelLike,
  type BroadcastEnvelope,
  createDefaultPeer,
  createUniqueSenderId,
  type DataConnectionLike,
  DEFAULT_HOST_RECONNECT_BASE_DELAY_MS,
  DEFAULT_KICK_CLOSE_DELAY_MS,
  DEFAULT_RELAY_CLIENT_TIMEOUT_MS,
  DEFAULT_RELAY_IDLE_POLL_INTERVAL_MS,
  DEFAULT_RELAY_LIVENESS_SWEEP_INTERVAL_MS,
  DEFAULT_RELAY_LOBBY_GRACE_MS,
  DEFAULT_RELAY_LOBBY_POLL_INTERVAL_MS,
  DEFAULT_RELAY_MAX_CONSECUTIVE_ERRORS,
  DEFAULT_RELAY_RECONNECTING_ERRORS,
  INVALID_REJOIN_REASON,
  isValidBroadcastEnvelope,
  MAX_HOST_RECONNECT_ATTEMPTS,
  MAX_UNAVAILABLE_ID_RETRIES,
  type PeerErrorLike,
  type PeerLike,
  peerIdForRoom,
  postRelayJson,
  postRelayJsonWithTiming,
  type TransportDiagnosticEvent,
  type TransportFallbackReason,
} from "./protocol";
import { createRelayStreamController } from "./relayStream";
import {
  type BaseTransportOptions,
  buildRelayPollFailedPayload,
  createRelayPollController,
  createTransportDiagnosticEmitter,
  hasIceStateSnapshot,
  hasPeerConnectionGetStats,
  pruneAcknowledgedRelayIds,
  readPeerConnectionIceSnapshot,
  readSelectedCandidatePairSummary,
  resolveTransportOptions,
  sanitizeDiagnosticCode,
  teardownBroadcastChannel,
  trackRelayMessageId,
} from "./transportHelpers";

export { INVALID_REJOIN_REASON };

type RoomSanitizer = (room: RoomState, peerPlayerId: string | null) => SanitizedRoomState;

interface JoinDecision {
  accepted: boolean;
  role?: Exclude<AppRole, "host">;
  canSpectate?: boolean;
  spectatorCount?: number;
  assignedNickname?: string;
  reasonCode?: JoinRejectReasonCode;
  reason?: string;
  room?: SanitizedRoomState;
}

export interface HostTransportCallbacks {
  onPeerStatusChange: (status: PeerStatus, roomCode: string) => void;
  onClientJoin: (
    playerId: string,
    nickname: string,
    isRejoin: boolean,
    avatar?: Partial<PlayerAvatar>,
    asSpectator?: boolean,
    locale?: UiLocale,
  ) => JoinDecision;
  onClientUpdateAvatar?: (
    playerId: string,
    avatarEmoji: AvatarEmoji,
    avatarColor: AvatarColor,
  ) => void;
  onClientUpdateNickname?: (playerId: string, nickname: string) => void;
  onClientRerollNickname?: (playerId: string, locale?: UiLocale) => void;
  onClientSetReady?: (playerId: string, ready: boolean) => void;
  onClientClaimSeat?: (
    playerId: string,
    nickname?: string,
    avatar?: Partial<PlayerAvatar>,
    locale?: UiLocale,
  ) => JoinDecision;
  onClientSubmit: (playerId: string, round: number, guess: string) => void;
  onClientReaction?: (playerId: string, emoji: ReactionEmoji) => void;
  onClientLeave: (playerId: string) => void;
  onPeerDisconnected: (playerId: string) => void;
  onRoomCodeChanged?: (newCode: string) => void;
  onHostSuperseded?: (hostEpoch?: number) => void;
  onBatchStart?: () => void;
  onBatchEnd?: () => void;
}

export interface HostTransport {
  readonly status: PeerStatus;
  readonly isRelayActive?: boolean;
  readonly roomCode: string;
  readonly relayHostToken: string;
  readonly relayPlayerSenders: Record<string, string>;
  readonly playerReconnectTokens: Record<string, string>;
  readonly relayPendingSendQueueCount?: number;
  start(
    initialCode: string,
    persistedRelayHostToken?: string,
    persistedRelayPlayerSenders?: Record<string, string>,
    persistedPlayerReconnectTokens?: Record<string, string>,
  ): void;
  reconnect(): void;
  broadcast(room: RoomState, sanitize: RoomSanitizer): void;
  broadcastReaction?(burst: ReactionBurst): void;
  transferHost?(targetPlayerId: string): Promise<boolean>;
  leaveRoom?(options?: { handoff?: boolean }): Promise<boolean>;
  kickPeer(playerId: string, reason?: string, reasonCode?: KickReasonCode): void;
  getDiagnostics?(): readonly TransportDiagnosticEvent[];
  dispose(): void;
}

interface HostTransportOptions extends BaseTransportOptions {
  eagerPeerFallback?: boolean;
  relayIdlePollIntervalMs?: number;
  relayLobbyPollIntervalMs?: number;
  relayLobbyGraceMs?: number;
  relayClientTimeoutMs?: number;
  relayLivenessSweepIntervalMs?: number;
  relayReconnectingErrors?: number;
  relayMaxConsecutiveErrors?: number;
  relayMaxConcurrentSends?: number;
  generateRoomCode?: () => string;
  maxUnavailableIdRetries?: number;
  maxHostReconnectAttempts?: number;
  hostReconnectBaseDelayMs?: number;
  maxRelayRehydrateAttempts?: number;
  relayRehydrateBaseDelayMs?: number;
  kickCloseDelayMs?: number;
  avatarUpdateThrottleMs?: number;
  nicknameUpdateThrottleMs?: number;
  peerHandshakeTimeoutMs?: number;
  peerRateLimitWindowMs?: number;
  peerUnauthMaxMessagesPerWindow?: number;
  peerAuthMaxMessagesPerWindow?: number;
  peerMaxInvalidMessages?: number;
  peerMaxMessageBytes?: number;
  reactionMinIntervalMs?: number;
  reactionWindowMs?: number;
  reactionMaxPerWindow?: number;
}

const MAX_CONCURRENT_PEER_CONNECTIONS = MAX_PLAYERS_PER_ROOM * 2;
const MAX_TOTAL_BOUND_PEERS = MAX_PLAYERS_PER_ROOM + MAX_SPECTATORS_PER_ROOM;
const DEFAULT_AVATAR_UPDATE_THROTTLE_MS = 250;
const DEFAULT_NICKNAME_UPDATE_THROTTLE_MS = 250;
const DEFAULT_PEER_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_PEER_RATE_LIMIT_WINDOW_MS = 5_000;
const DEFAULT_PEER_UNAUTH_MAX_MESSAGES_PER_WINDOW = 10;
const DEFAULT_PEER_AUTH_MAX_MESSAGES_PER_WINDOW = 30;
const DEFAULT_PEER_MAX_INVALID_MESSAGES = 5;
const DEFAULT_PEER_MAX_MESSAGE_BYTES = 4_096;
const MAX_PEER_MESSAGE_KEYS = 8;
const DEFAULT_REACTION_MIN_INTERVAL_MS = 700;
const DEFAULT_REACTION_WINDOW_MS = 10_000;
const DEFAULT_REACTION_MAX_PER_WINDOW = 6;
const DEFAULT_RELAY_MAX_CONCURRENT_SENDS = 6;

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

const OFFLINE_PEER_ERRORS = new Set([
  "network",
  "server-error",
  "socket-error",
  "socket-closed",
  "disconnected",
  "browser-incompatible",
  "webrtc",
]);

function generateReconnectToken(): string {
  const bytes = new Uint8Array(32); // 256 bits of entropy
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    throw new Error("Secure random generator unavailable");
  }
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

function constantTimeEquals(a: string, b: string): boolean {
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i += 1) {
    const codeA = i < a.length ? a.charCodeAt(i) : 0;
    const codeB = i < b.length ? b.charCodeAt(i) : 0;
    diff |= codeA ^ codeB;
  }
  return diff === 0;
}

export function createHostTransport(
  callbacks: HostTransportCallbacks,
  options: HostTransportOptions = {},
): HostTransport {
  const transportOptions = resolveTransportOptions(options);
  const eagerPeerFallback = options.eagerPeerFallback ?? false;
  const relayIdlePollIntervalMs =
    options.relayIdlePollIntervalMs ??
    (options.relayPollIntervalMs !== undefined
      ? options.relayPollIntervalMs
      : DEFAULT_RELAY_IDLE_POLL_INTERVAL_MS);
  const relayLobbyPollIntervalMs =
    options.relayLobbyPollIntervalMs ??
    Math.min(
      DEFAULT_RELAY_LOBBY_POLL_INTERVAL_MS,
      transportOptions.relayPollIntervalMs,
      relayIdlePollIntervalMs,
    );
  const relayLobbyGraceMs = options.relayLobbyGraceMs ?? DEFAULT_RELAY_LOBBY_GRACE_MS;
  const relayClientTimeoutMs = options.relayClientTimeoutMs ?? DEFAULT_RELAY_CLIENT_TIMEOUT_MS;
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
  const relayMaxConcurrentSends =
    typeof options.relayMaxConcurrentSends === "number" &&
    Number.isFinite(options.relayMaxConcurrentSends)
      ? Math.max(1, Math.floor(options.relayMaxConcurrentSends))
      : DEFAULT_RELAY_MAX_CONCURRENT_SENDS;
  const generateCode = options.generateRoomCode ?? generateRoomCode;
  const maxUnavailableIdRetries = options.maxUnavailableIdRetries ?? MAX_UNAVAILABLE_ID_RETRIES;
  const maxHostReconnectAttempts = options.maxHostReconnectAttempts ?? MAX_HOST_RECONNECT_ATTEMPTS;
  const hostReconnectBaseDelayMs =
    options.hostReconnectBaseDelayMs ?? DEFAULT_HOST_RECONNECT_BASE_DELAY_MS;
  const maxRelayRehydrateAttempts = options.maxRelayRehydrateAttempts ?? maxHostReconnectAttempts;
  const relayRehydrateBaseDelayMs = options.relayRehydrateBaseDelayMs ?? hostReconnectBaseDelayMs;
  const kickCloseDelayMs = options.kickCloseDelayMs ?? DEFAULT_KICK_CLOSE_DELAY_MS;
  const avatarUpdateThrottleMs =
    options.avatarUpdateThrottleMs ?? DEFAULT_AVATAR_UPDATE_THROTTLE_MS;
  const nicknameUpdateThrottleMs =
    options.nicknameUpdateThrottleMs ?? DEFAULT_NICKNAME_UPDATE_THROTTLE_MS;
  const peerHandshakeTimeoutMs =
    options.peerHandshakeTimeoutMs ?? DEFAULT_PEER_HANDSHAKE_TIMEOUT_MS;
  const peerRateLimitWindowMs = options.peerRateLimitWindowMs ?? DEFAULT_PEER_RATE_LIMIT_WINDOW_MS;
  const peerUnauthMaxMessagesPerWindow =
    options.peerUnauthMaxMessagesPerWindow ?? DEFAULT_PEER_UNAUTH_MAX_MESSAGES_PER_WINDOW;
  const peerAuthMaxMessagesPerWindow =
    options.peerAuthMaxMessagesPerWindow ?? DEFAULT_PEER_AUTH_MAX_MESSAGES_PER_WINDOW;
  const peerMaxInvalidMessages =
    options.peerMaxInvalidMessages ?? DEFAULT_PEER_MAX_INVALID_MESSAGES;
  const peerMaxMessageBytes = options.peerMaxMessageBytes ?? DEFAULT_PEER_MAX_MESSAGE_BYTES;
  const reactionMinIntervalMs = options.reactionMinIntervalMs ?? DEFAULT_REACTION_MIN_INTERVAL_MS;
  const reactionWindowMs = options.reactionWindowMs ?? DEFAULT_REACTION_WINDOW_MS;
  const reactionMaxPerWindow = options.reactionMaxPerWindow ?? DEFAULT_REACTION_MAX_PER_WINDOW;

  let currentStatus: PeerStatus = "idle";
  let currentCode = "";
  let disposed = false;
  let activePeer: PeerLike | null = null;
  let peerInitSeq = 0;
  let peerReady = false;
  let unavailableIdRetries = 0;
  let hostReconnectAttempts = 0;
  let latestRoom: RoomState | null = null;
  let latestSanitizer: RoomSanitizer | null = null;

  // Strict authenticated PeerJS connection bindings
  const connToPlayerId = new Map<DataConnectionLike, string>();
  const playerIdToConn = new Map<string, DataConnectionLike>();
  const unauthenticatedConns = new Set<DataConnectionLike>();
  const unauthenticatedTimers = new Map<DataConnectionLike, ReturnType<typeof setTimeout>>();
  // Per-connection sliding-window rate limit & invalid-message strike tracking
  const peerMessageTimestamps = new Map<DataConnectionLike, number[]>();
  const peerInvalidMessageStrikes = new Map<DataConnectionLike, number>();
  // Outgoing message buffer for PeerJS connections where `data` arrives before `conn.open === true`
  const pendingPeerMessages = new Map<DataConnectionLike, HostToClientMessage[]>();

  // Strict authenticated BroadcastChannel (same-browser multi-tab) bindings
  let broadcastChannel: BroadcastChannelLike | null = null;
  const senderIdToLocalPlayer = new Map<string, string>();
  const localPlayerToSenderId = new Map<string, string>();

  // Strict authenticated HTTPS Relay bindings (Netlify Function + Blobs)
  let relayActive = false;
  let relaySessionId = 0;
  let relayOpening = false;
  let peerFallbackActive = false;
  let isResumeMode = false;
  let relayHostToken = "";
  let relayLastInboxSeq = 0;
  const relayPoll = createRelayPollController();
  let relayPollIntervalActiveMs: number | null = null;
  let relayStreamActive = false;
  let relayLivenessTimer: ReturnType<typeof setInterval> | null = null;
  let relayBroadcastInFlight = false;
  let pendingRelayBroadcast: { room: RoomState; sanitize: RoomSanitizer } | null = null;
  let relayReactionInFlight = false;
  let pendingRelayReactions: Array<Extract<HostToClientMessage, { type: "REACTION_BURST" }>> = [];
  const MAX_PENDING_RELAY_REACTIONS = 50;
  let batchDepth = 0;
  let batchBroadcastPending = false;
  let batchRelayBroadcastPending = false;
  let relayConsecutiveErrors = 0;
  let relayRehydrateAttempts = 0;
  let relayRehydrateTimer: ReturnType<typeof setTimeout> | null = null;
  let relayPendingAckIds: string[] = [];
  const relaySeenMessageIds = new Set<string>();
  const relaySenderToPlayer = new Map<string, string>();
  const relayPlayerToSender = new Map<string, string>();
  // Preserved playerId -> senderId mappings from a previous host session so
  // resumed broadcasts can still target authenticated senderIds before REJOIN.
  const pendingResumeRelaySenders = new Map<string, string>();
  const relaySenderLastSeen = new Map<string, number>();
  const relaySenderLastServerPresence = new Map<string, number>();

  // Host-only secret per-player seat tokens (never serialized into RoomState / SanitizedRoomState)
  const playerReconnectTokens = new Map<string, string>();
  const boundRoles = new Map<string, Exclude<AppRole, "host">>();
  const lastAvatarUpdateAt = new Map<string, number>();
  const reactionTimestampsByPlayer = new Map<string, number[]>();
  const lastNicknameUpdateAt = new Map<string, number>();

  function getBoundCounts(): { players: number; spectators: number; total: number } {
    const activeIds = new Set<string>([
      ...playerIdToConn.keys(),
      ...localPlayerToSenderId.keys(),
      ...relayPlayerToSender.keys(),
    ]);
    let players = 0;
    let spectators = 0;
    for (const id of activeIds) {
      if (boundRoles.get(id) === "spectator") {
        spectators += 1;
      } else {
        players += 1;
      }
    }
    return { players, spectators, total: activeIds.size };
  }

  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

  function setStatus(next: PeerStatus): void {
    currentStatus = next;
    if (!disposed) {
      callbacks.onPeerStatusChange(next, currentCode);
    }
  }

  const diagnostics = createTransportDiagnosticEmitter({
    role: "host",
    getRoomCode: () => currentCode,
    isDisposed: () => disposed,
    onDiagnostic: transportOptions.onDiagnostic,
    diagnosticBufferSize: transportOptions.diagnosticBufferSize,
  });
  const emitDiagnostic = diagnostics.emit;

  function scheduleTimer(fn: () => void, delayMs: number): void {
    const handle = setTimeout(() => {
      pendingTimers.delete(handle);
      fn();
    }, delayMs);
    pendingTimers.add(handle);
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

  function clearPeerRateLimitState(conn: DataConnectionLike): void {
    peerMessageTimestamps.delete(conn);
    peerInvalidMessageStrikes.delete(conn);
  }

  function scheduleUnauthenticatedClose(conn: DataConnectionLike, delayMs: number): void {
    clearHandshakeTimer(conn);
    const handle = setTimeout(() => {
      unauthenticatedTimers.delete(conn);
      if (disposed || connToPlayerId.has(conn) || !unauthenticatedConns.has(conn)) return;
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

  function clearRelayRehydrateTimer(): void {
    if (relayRehydrateTimer !== null) {
      clearTimeout(relayRehydrateTimer);
      relayRehydrateTimer = null;
    }
  }

  function clearAllTimers(): void {
    for (const handle of pendingTimers) {
      clearTimeout(handle);
    }
    pendingTimers.clear();
    clearAllHandshakeTimers();
    clearRelayLobbyGraceTimer();
    clearRelayRehydrateTimer();
  }

  function enqueuePendingPeerMessage(conn: DataConnectionLike, msg: HostToClientMessage): void {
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
      } catch (err) {
        if (conn.open) {
          emitDiagnostic({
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
    } catch (err) {
      if (conn.open) {
        emitDiagnostic({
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

  function safeClose(conn: DataConnectionLike): void {
    try {
      conn.close();
    } catch {
      // benign-catch: ignore already-closed socket errors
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
      // benign-catch: ignore closed BroadcastChannel errors
    }
  }

  function unbindPlayer<T>(
    playerId: string,
    playerToTarget: Map<string, T>,
    targetToPlayer: Map<T, string>,
    onRemoved?: (target: T) => void,
  ): void {
    const existing = playerToTarget.get(playerId);
    if (existing === undefined) return;
    playerToTarget.delete(playerId);
    if (targetToPlayer.get(existing) === playerId) {
      targetToPlayer.delete(existing);
    }
    onRemoved?.(existing);
  }

  const relaySendChains = new Map<string, Promise<void>>();
  let relaySendInFlight = 0;
  const relaySendWaiters: Array<() => void> = [];

  function wakeNextRelaySendWaiter(): void {
    if (relaySendInFlight < relayMaxConcurrentSends) {
      const nextWaiter = relaySendWaiters.shift();
      if (nextWaiter) {
        nextWaiter();
      }
    }
  }

  async function acquireRelaySendSlot(sessionId: number): Promise<boolean> {
    if (disposed || sessionId !== relaySessionId) {
      return false;
    }
    while (relaySendInFlight >= relayMaxConcurrentSends) {
      await new Promise<void>((resolve) => {
        relaySendWaiters.push(resolve);
      });
      if (disposed || sessionId !== relaySessionId) {
        wakeNextRelaySendWaiter();
        return false;
      }
    }
    relaySendInFlight += 1;
    return true;
  }

  function releaseRelaySendSlot(): void {
    relaySendInFlight = Math.max(0, relaySendInFlight - 1);
    wakeNextRelaySendWaiter();
  }

  function clearRelaySendQueue(): void {
    relaySendChains.clear();
    if (relaySendWaiters.length > 0) {
      const waiters = relaySendWaiters.splice(0);
      for (const wake of waiters) {
        wake();
      }
    }
  }

  function clearRelaySenderLiveness(senderId: string): void {
    relaySenderLastSeen.delete(senderId);
    relaySenderLastServerPresence.delete(senderId);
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

    if (expired.length === 0) {
      return;
    }

    runInBatch(() => {
      for (const { senderId, playerId } of expired) {
        relaySenderToPlayer.delete(senderId);
        clearRelaySenderLiveness(senderId);
        if (relayPlayerToSender.get(playerId) === senderId) {
          relayPlayerToSender.delete(playerId);
          if (!disposed) {
            callbacks.onPeerDisconnected(playerId);
          }
        }
      }
      syncRelayPollInterval();
    });
  }

  function startRelayLivenessSweeper(): void {
    stopRelayLivenessSweeper();
    if (relayClientTimeoutMs <= 0 || relayLivenessSweepIntervalMs <= 0) return;
    relayLivenessTimer = setInterval(() => {
      sweepExpiredRelaySenders();
    }, relayLivenessSweepIntervalMs);
  }

  function sendToRelaySender(targetSenderId: string, payload: HostToClientMessage): void {
    if (disposed || !relayActive || !currentCode || !relayHostToken) return;
    const code = currentCode;
    const hostToken = relayHostToken;
    const sessionId = relaySessionId;
    const prev = relaySendChains.get(targetSenderId) ?? Promise.resolve();
    const next: Promise<void> = prev
      .then(async () => {
        const acquired = await acquireRelaySendSlot(sessionId);
        if (!acquired) return;
        try {
          const { response, rttMs, httpStatus, requestId, errorCode } =
            await postRelayJsonWithTiming(
              transportOptions.relayFetch,
              transportOptions.relayEndpoint,
              {
                action: "host_send",
                code,
                hostToken,
                targetSenderId,
                payload,
              },
            );
          if (disposed || sessionId !== relaySessionId) return;
          if (response) {
            emitDiagnostic({
              kind: "relay_rtt",
              mode: "relay",
              action: "host_send",
              rttMs,
              ok: response.ok,
              httpStatus,
            });
          }
          if (!response) {
            emitDiagnostic({
              kind: "relay_write_failed",
              mode: "relay",
              action: "host_send",
              errorCode: "NETWORK_ERROR",
              rttMs,
              requestId,
            });
          } else if (!response.ok) {
            emitDiagnostic({
              kind: "relay_write_failed",
              mode: "relay",
              action: "host_send",
              httpStatus,
              ...(errorCode ? { errorCode } : {}),
              rttMs,
              requestId,
            });
          }
        } finally {
          releaseRelaySendSlot();
        }
      })
      .finally(() => {
        if (relaySendChains.get(targetSenderId) === next) {
          relaySendChains.delete(targetSenderId);
        }
      });
    relaySendChains.set(targetSenderId, next);
  }

  let relayLobbyGraceUntilMs: number | null = null;
  let relayLobbyGraceTimer: ReturnType<typeof setTimeout> | null = null;

  function clearRelayLobbyGraceTimer(): void {
    if (relayLobbyGraceTimer !== null) {
      clearTimeout(relayLobbyGraceTimer);
      relayLobbyGraceTimer = null;
    }
  }

  function isRelayLobbyGraceActive(now = Date.now()): boolean {
    return (
      relayLobbyGraceMs > 0 &&
      relayLobbyPollIntervalMs > 0 &&
      relayLobbyGraceUntilMs !== null &&
      now < relayLobbyGraceUntilMs
    );
  }

  function armRelayLobbyGraceWindow(): void {
    clearRelayLobbyGraceTimer();
    if (disposed || !relayActive || relayLobbyGraceMs <= 0 || relayLobbyPollIntervalMs <= 0) {
      relayLobbyGraceUntilMs = null;
      return;
    }
    relayLobbyGraceUntilMs = Date.now() + relayLobbyGraceMs;
    relayLobbyGraceTimer = setTimeout(() => {
      relayLobbyGraceTimer = null;
      if (disposed || !relayActive) return;
      syncRelayPollInterval();
    }, relayLobbyGraceMs);
  }

  const relayStream = createRelayStreamController({
    fetchFn: transportOptions.relayFetch,
    endpoint: transportOptions.relayStreamEndpoint,
    getRequestBody: () => {
      if (disposed || !relayActive || !currentCode || !relayHostToken) return null;
      return {
        role: "host",
        code: currentCode,
        hostToken: relayHostToken,
        afterSeq: relayLastInboxSeq,
      };
    },
    onOpen: () => {
      if (disposed || !relayActive) return;
      relayStreamActive = true;
      relayConsecutiveErrors = 0;
      if (currentStatus !== "ready") {
        setStatus("ready");
      }
      syncRelayPollInterval();
    },
    onClose: () => {
      if (!relayStreamActive) return;
      relayStreamActive = false;
      if (!disposed && relayActive) {
        syncRelayPollInterval();
      }
    },
    onEvent: (eventName, rawData) => {
      if (disposed || !relayActive || !rawData || typeof rawData !== "object") return;
      const data = rawData as Record<string, unknown>;
      switch (eventName) {
        case "inbox": {
          relayConsecutiveErrors = 0;
          if (currentStatus !== "ready") {
            setStatus("ready");
          }
          const messages = Array.isArray(data["messages"])
            ? (data["messages"] as Array<{
                id?: string;
                seq: number;
                senderId: string;
                payload: unknown;
              }>)
            : [];
          const presence =
            data["presence"] && typeof data["presence"] === "object"
              ? (data["presence"] as Record<string, number>)
              : undefined;
          const now = Date.now();
          if (messages.length > 0) {
            runInBatch(() => {
              processRelayInboxMessages(messages, now);
              processRelayPresence(presence, now);
            });
          } else if (presence) {
            processRelayPresence(presence, now);
          }
          return;
        }
        case "presence": {
          const presence =
            data["presence"] && typeof data["presence"] === "object"
              ? (data["presence"] as Record<string, number>)
              : undefined;
          if (presence) {
            processRelayPresence(presence, Date.now());
          }
          return;
        }
        case "host_superseded": {
          const hostEpoch =
            typeof data["hostEpoch"] === "number" && Number.isFinite(data["hostEpoch"])
              ? data["hostEpoch"]
              : undefined;
          handleHostSuperseded(hostEpoch, { httpStatus: 403 });
          return;
        }
        case "room_closed": {
          handleRelayPollFailure(410, { httpStatus: 410, errorCode: "ROOM_CLOSED" });
          return;
        }
        default:
          return;
      }
    },
    onTerminalError: (err) => {
      if (disposed || !relayActive) return;
      if (err.status === 403 && err.error === "HOST_SUPERSEDED") {
        handleHostSuperseded(err.hostEpoch, { httpStatus: 403 });
        return;
      }
      handleRelayPollFailure(err.status, { httpStatus: err.status, errorCode: err.error });
    },
  });

  function stopRelayPolling(): void {
    clearRelayLobbyGraceTimer();
    relayLobbyGraceUntilMs = null;
    relayStream.stop();
    relayStreamActive = false;
    relayPoll.stop();
    relayPollIntervalActiveMs = null;
    stopRelayLivenessSweeper();
  }

  function hasRelayTargets(): boolean {
    return relayPlayerToSender.size > 0 || pendingResumeRelaySenders.size > 0;
  }

  function getDesiredRelayPollIntervalMs(): number {
    if (transportOptions.relayPollIntervalMs <= 0) return 0;
    if (relayStreamActive) {
      return transportOptions.relayStreamHeartbeatPollIntervalMs;
    }
    if (hasRelayTargets()) {
      if (latestRoom?.phase === "lobby" && isRelayLobbyGraceActive()) {
        return relayLobbyPollIntervalMs;
      }
      return transportOptions.relayPollIntervalMs;
    }
    const isOpenLobby = latestRoom === null || latestRoom.phase === "lobby";
    if (isOpenLobby && isRelayLobbyGraceActive()) {
      return relayLobbyPollIntervalMs;
    }
    return relayIdlePollIntervalMs;
  }

  function syncRelayPollInterval(): void {
    if (disposed || !relayActive) {
      stopRelayPolling();
      return;
    }
    const desired = getDesiredRelayPollIntervalMs();
    if (desired <= 0) {
      relayPoll.start(pollRelayInbox, 0, false);
      relayPollIntervalActiveMs = null;
      return;
    }
    if (relayPollIntervalActiveMs === desired) {
      return;
    }
    relayPollIntervalActiveMs = desired;
    const hiddenIntervalMs = relayStreamActive
      ? Math.max(transportOptions.relayHiddenPollIntervalMs, desired)
      : transportOptions.relayHiddenPollIntervalMs;
    relayPoll.start(pollRelayInbox, desired, false, hiddenIntervalMs);
  }

  function dispatchBroadcast(room: RoomState, sanitize: RoomSanitizer): void {
    if (disposed) return;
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

    // Publish a single anonymous base snapshot + active-round per-player submission map
    // + authenticated senderId->playerId bindings over HTTPS Relay (single-flight coalesced,
    // skipped when no relay players are connected).
    enqueueRelayBroadcast(room, sanitize);
  }

  function runInBatch<T>(fn: () => T): T {
    const isOutermost = batchDepth === 0;
    batchDepth += 1;
    let batchStartNotified = false;
    try {
      if (isOutermost && !disposed) {
        batchStartNotified = true;
        callbacks.onBatchStart?.();
      }
      return fn();
    } finally {
      batchDepth = Math.max(0, batchDepth - 1);
      if (isOutermost) {
        const shouldBroadcast = batchBroadcastPending;
        const shouldRelayBroadcast = batchRelayBroadcastPending;
        batchBroadcastPending = false;
        batchRelayBroadcastPending = false;
        try {
          if (!disposed) {
            if (shouldBroadcast && latestRoom && latestSanitizer) {
              dispatchBroadcast(latestRoom, latestSanitizer);
            } else if (
              shouldRelayBroadcast &&
              pendingRelayBroadcast &&
              !relayBroadcastInFlight &&
              isRelayBroadcastReady()
            ) {
              void flushRelayBroadcastQueue();
            }
          }
        } finally {
          if (batchStartNotified) {
            callbacks.onBatchEnd?.();
          }
        }
      }
    }
  }

  function isRelayBroadcastReady(): boolean {
    return (
      !disposed &&
      relayActive &&
      Boolean(currentCode) &&
      Boolean(relayHostToken) &&
      hasRelayTargets()
    );
  }

  function enqueueRelayBroadcast(room: RoomState, sanitize: RoomSanitizer): void {
    if (!isRelayBroadcastReady()) {
      return;
    }
    pendingRelayBroadcast = { room, sanitize };
    if (batchDepth > 0) {
      batchRelayBroadcastPending = true;
      return;
    }
    if (relayBroadcastInFlight) {
      return;
    }
    void flushRelayBroadcastQueue();
  }

  async function flushRelayBroadcastQueue(): Promise<void> {
    if (relayBroadcastInFlight) return;
    relayBroadcastInFlight = true;
    const sessionId = relaySessionId;
    try {
      while (pendingRelayBroadcast && sessionId === relaySessionId && isRelayBroadcastReady()) {
        const next = pendingRelayBroadcast;
        pendingRelayBroadcast = null;

        const targetCode = currentCode;
        const targetToken = relayHostToken;
        const baseRoom = next.sanitize(next.room, null);
        const isSecretPhase =
          next.room.phase === "countdown" ||
          next.room.phase === "input" ||
          next.room.phase === "finalizing";
        const playerCurrentSubmissions = isSecretPhase
          ? { ...(next.room.submissions[next.room.round] ?? {}) }
          : {};
        const senderToPlayerId: Record<string, string> = {};
        for (const [playerId, senderId] of relayPlayerToSender.entries()) {
          senderToPlayerId[senderId] = playerId;
        }
        for (const [playerId, senderId] of pendingResumeRelaySenders.entries()) {
          if (relayPlayerToSender.has(playerId)) continue;
          const player = getOwnRecordValue(next.room.players, playerId);
          const spectator = getOwnRecordValue(next.room.spectators, playerId);
          if ((player && !player.isBot && !player.isHost) || spectator) {
            senderToPlayerId[senderId] = playerId;
          }
        }
        if (Object.keys(senderToPlayerId).length === 0) {
          continue;
        }

        const {
          response: broadcastRes,
          rttMs,
          httpStatus,
          requestId,
          errorCode,
        } = await postRelayJsonWithTiming(
          transportOptions.relayFetch,
          transportOptions.relayEndpoint,
          {
            action: "host_broadcast",
            code: targetCode,
            hostToken: targetToken,
            serverNow: Date.now(),
            baseRoom,
            playerCurrentSubmissions,
            senderToPlayerId,
          },
        );
        if (disposed || sessionId !== relaySessionId) {
          return;
        }
        if (broadcastRes) {
          emitDiagnostic({
            kind: "relay_rtt",
            mode: "relay",
            action: "host_broadcast",
            rttMs,
            ok: broadcastRes.ok,
            httpStatus,
          });
        }
        if (!broadcastRes) {
          emitDiagnostic({
            kind: "relay_write_failed",
            mode: "relay",
            action: "host_broadcast",
            errorCode: "NETWORK_ERROR",
            rttMs,
            requestId,
          });
          continue;
        }
        if (broadcastRes.status === 403) {
          let errCode: string | undefined;
          try {
            const errBody = (await broadcastRes.json()) as {
              error?: unknown;
              hostEpoch?: unknown;
            };
            if (errBody?.error === "HOST_SUPERSEDED") {
              handleHostSuperseded(
                typeof errBody.hostEpoch === "number" ? errBody.hostEpoch : undefined,
                { httpStatus: 403, rttMs, requestId },
              );
              return;
            }
            if (typeof errBody?.error === "string") {
              errCode = sanitizeDiagnosticCode(errBody.error);
            }
          } catch {
            // benign-catch: ignore non-JSON 403 body on host_broadcast
          }
          const resolvedErrorCode = errCode ?? errorCode;
          emitDiagnostic({
            kind: "relay_write_failed",
            mode: "relay",
            action: "host_broadcast",
            httpStatus: 403,
            ...(resolvedErrorCode ? { errorCode: resolvedErrorCode } : {}),
            rttMs,
            requestId,
          });
        } else if (!broadcastRes.ok) {
          emitDiagnostic({
            kind: "relay_write_failed",
            mode: "relay",
            action: "host_broadcast",
            httpStatus,
            ...(errorCode ? { errorCode } : {}),
            rttMs,
            requestId,
          });
        }
      }
    } finally {
      if (sessionId === relaySessionId) {
        relayBroadcastInFlight = false;
        if (pendingRelayBroadcast && batchDepth === 0 && isRelayBroadcastReady()) {
          void flushRelayBroadcastQueue();
        }
      }
    }
  }

  function enqueueRelayReaction(
    msg: Extract<HostToClientMessage, { type: "REACTION_BURST" }>,
  ): void {
    if (
      disposed ||
      !relayActive ||
      !currentCode ||
      !relayHostToken ||
      relayPlayerToSender.size === 0
    ) {
      return;
    }
    pendingRelayReactions.push(msg);
    if (pendingRelayReactions.length > MAX_PENDING_RELAY_REACTIONS) {
      pendingRelayReactions.splice(0, pendingRelayReactions.length - MAX_PENDING_RELAY_REACTIONS);
    }
    if (relayReactionInFlight) {
      return;
    }
    void flushRelayReactionQueue();
  }

  async function flushRelayReactionQueue(): Promise<void> {
    if (relayReactionInFlight) return;
    relayReactionInFlight = true;
    const sessionId = relaySessionId;
    try {
      while (
        pendingRelayReactions.length > 0 &&
        !disposed &&
        relayActive &&
        sessionId === relaySessionId &&
        currentCode &&
        relayHostToken &&
        relayPlayerToSender.size > 0
      ) {
        const batch = pendingRelayReactions.splice(0, MAX_PENDING_RELAY_REACTIONS);
        const targetCode = currentCode;
        const targetToken = relayHostToken;

        const {
          response: reactionRes,
          rttMs,
          httpStatus,
          requestId,
          errorCode,
        } = await postRelayJsonWithTiming(
          transportOptions.relayFetch,
          transportOptions.relayEndpoint,
          {
            action: "host_broadcast_reaction",
            code: targetCode,
            hostToken: targetToken,
            reactions: batch,
          },
        );
        if (disposed || sessionId !== relaySessionId) {
          return;
        }
        if (reactionRes) {
          emitDiagnostic({
            kind: "relay_rtt",
            mode: "relay",
            action: "host_broadcast_reaction",
            rttMs,
            ok: reactionRes.ok,
            httpStatus,
          });
        }
        if (!reactionRes) {
          emitDiagnostic({
            kind: "relay_write_failed",
            mode: "relay",
            action: "host_broadcast_reaction",
            errorCode: "NETWORK_ERROR",
            rttMs,
            requestId,
          });
        } else if (!reactionRes.ok) {
          emitDiagnostic({
            kind: "relay_write_failed",
            mode: "relay",
            action: "host_broadcast_reaction",
            httpStatus,
            ...(errorCode ? { errorCode } : {}),
            rttMs,
            requestId,
          });
        }
      }
    } finally {
      if (sessionId === relaySessionId) {
        relayReactionInFlight = false;
        if (
          pendingRelayReactions.length > 0 &&
          !disposed &&
          relayActive &&
          currentCode &&
          relayHostToken &&
          relayPlayerToSender.size > 0
        ) {
          void flushRelayReactionQueue();
        }
      }
    }
  }

  function processRelayInboxMessages(
    messages: Array<{ id?: string; seq: number; senderId: string; payload: unknown }>,
    now = Date.now(),
  ): void {
    if (messages.length === 0) return;
    runInBatch(() => {
      for (const item of messages) {
        if (!trackRelayMessageId(item.id, relayPendingAckIds, relaySeenMessageIds)) {
          continue;
        }
        if (typeof item.seq === "number" && item.seq > relayLastInboxSeq) {
          relayLastInboxSeq = item.seq;
        }
        if (typeof item.senderId !== "string") continue;
        if (!isValidClientMessage(item.payload)) {
          sendToRelaySender(item.senderId, {
            type: "ERROR",
            code: "INVALID_MESSAGE" satisfies HostErrorCode,
            message: "Invalid message",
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
    });
  }

  function processRelayPresence(
    presence: Record<string, number> | undefined,
    now = Date.now(),
  ): void {
    if (presence && typeof presence === "object" && !Array.isArray(presence)) {
      for (const [senderId, serverTs] of Object.entries(presence)) {
        if (!relaySenderToPlayer.has(senderId)) continue;
        if (typeof serverTs !== "number" || !Number.isFinite(serverTs)) continue;
        const prevServerTs = relaySenderLastServerPresence.get(senderId);
        if (prevServerTs === undefined || serverTs > prevServerTs) {
          relaySenderLastServerPresence.set(senderId, serverTs);
          touchRelaySenderActivity(senderId, now);
        }
      }
    }
  }

  function publishLatestRoomToRelay(): void {
    if (!latestRoom || !latestSanitizer) return;
    enqueueRelayBroadcast(latestRoom, latestSanitizer);
  }
  function handleHostSuperseded(
    hostEpoch?: number,
    meta?: { httpStatus?: number; rttMs?: number; requestId?: string },
  ): void {
    if (disposed || !relayActive) return;
    emitDiagnostic({
      kind: "offline",
      mode: "relay",
      reason: "host_superseded",
      httpStatus: meta?.httpStatus ?? 403,
      errorCode: "HOST_SUPERSEDED",
      rttMs: meta?.rttMs,
      requestId: meta?.requestId,
    });
    resetRelaySessionState(true);
    setStatus("offline");
    callbacks.onHostSuperseded?.(hostEpoch);
  }

  function scheduleRelayRehydration(meta?: {
    httpStatus?: number;
    errorCode?: string;
    rttMs?: number;
    requestId?: string;
  }): void {
    if (disposed || !currentCode || !relayHostToken) return;
    const rehydrateCode = currentCode;
    const rehydrateToken = relayHostToken;

    // Preserve active relay player bindings so snapshots republish once the room re-activates.
    for (const [playerId, senderId] of relayPlayerToSender.entries()) {
      pendingResumeRelaySenders.set(playerId, senderId);
    }

    relayActive = false;
    relayOpening = false;
    relayConsecutiveErrors = 0;
    stopRelayPolling();
    clearRelayRehydrateTimer();

    if (relayRehydrateAttempts >= maxRelayRehydrateAttempts) {
      if (!peerReady) {
        emitDiagnostic({
          kind: "offline",
          mode: "relay",
          reason: "relay_room_not_found",
          httpStatus: meta?.httpStatus ?? 404,
          errorCode: meta?.errorCode ?? "ROOM_NOT_FOUND",
          rttMs: meta?.rttMs,
          requestId: meta?.requestId,
        });
        setStatus("offline");
      }
      return;
    }

    relayRehydrateAttempts += 1;
    const delayMs = relayRehydrateBaseDelayMs * 2 ** (relayRehydrateAttempts - 1);
    emitDiagnostic({
      kind: "reconnect_attempt",
      mode: "relay",
      attempt: relayRehydrateAttempts,
      maxAttempts: maxRelayRehydrateAttempts,
      delayMs,
    });
    if (!peerReady && currentStatus !== "reconnecting") {
      setStatus("reconnecting");
    }

    relayRehydrateTimer = setTimeout(() => {
      relayRehydrateTimer = null;
      if (disposed || currentCode !== rehydrateCode || relayHostToken !== rehydrateToken) {
        return;
      }
      isResumeMode = true;
      openRelayRoom(rehydrateToken, { reportFailure: true, isRehydration: true });
    }, delayMs);
  }

  function handleRelayPollFailure(
    terminalStatus?: 403 | 404 | 410,
    meta?: { httpStatus?: number; errorCode?: string; rttMs?: number; requestId?: string },
  ): void {
    if (disposed) return;
    if (terminalStatus === 404) {
      const nextConsecutive = relayConsecutiveErrors + 1;
      emitDiagnostic(buildRelayPollFailedPayload(nextConsecutive, meta, 404));
      scheduleRelayRehydration({
        httpStatus: 404,
        errorCode: meta?.errorCode ?? "ROOM_NOT_FOUND",
        rttMs: meta?.rttMs,
        requestId: meta?.requestId,
      });
      return;
    }
    if (terminalStatus === 403 || terminalStatus === 410) {
      const nextConsecutive = relayConsecutiveErrors + 1;
      const pollTerminalStatus = terminalStatus === 403 && !peerReady ? "error" : undefined;
      emitDiagnostic(
        buildRelayPollFailedPayload(nextConsecutive, meta, terminalStatus, pollTerminalStatus),
      );
      relayActive = false;
      relayConsecutiveErrors = 0;
      clearRelayRehydrateTimer();
      stopRelayPolling();
      if (!peerReady) {
        if (terminalStatus === 410) {
          emitDiagnostic({
            kind: "offline",
            mode: "relay",
            reason: "room_closed",
            httpStatus: 410,
            errorCode: meta?.errorCode ?? "ROOM_CLOSED",
            rttMs: meta?.rttMs,
            requestId: meta?.requestId,
          });
        }
        setStatus(terminalStatus === 403 ? "error" : "offline");
      }
      return;
    }

    relayConsecutiveErrors += 1;
    emitDiagnostic(buildRelayPollFailedPayload(relayConsecutiveErrors, meta));
    if (!peerReady) {
      if (relayConsecutiveErrors >= relayMaxConsecutiveErrors) {
        if (currentStatus !== "offline") {
          emitDiagnostic({
            kind: "offline",
            mode: "relay",
            reason: "relay_poll_failed",
            httpStatus: meta?.httpStatus,
            errorCode: meta?.errorCode,
            rttMs: meta?.rttMs,
            requestId: meta?.requestId,
          });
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
    if (disposed || !relayActive || relayPoll.isInFlight || !currentCode || !relayHostToken) {
      return;
    }
    const pollCode = currentCode;
    const pollToken = relayHostToken;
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
            action: "host_poll",
            code: pollCode,
            hostToken: pollToken,
            afterSeq: relayLastInboxSeq,
            ackIds: ackBatch.length > 0 ? ackBatch : undefined,
          },
        );
        pollRequestId = requestId;
        if (disposed || pollCode !== currentCode || pollToken !== relayHostToken || !relayActive) {
          return;
        }
        if (!res) {
          handleRelayPollFailure(undefined, { rttMs, errorCode: "NETWORK_ERROR", requestId });
          return;
        }
        emitDiagnostic({
          kind: "relay_rtt",
          mode: "relay",
          action: "host_poll",
          rttMs,
          ok: res.ok,
          httpStatus,
        });
        if (res.status === 403 || res.status === 404 || res.status === 410) {
          let parsedErrorCode: string | undefined;
          try {
            const errBody = (await res.json()) as { error?: unknown; hostEpoch?: unknown };
            if (res.status === 403 && errBody?.error === "HOST_SUPERSEDED") {
              handleHostSuperseded(
                typeof errBody.hostEpoch === "number" ? errBody.hostEpoch : undefined,
                { httpStatus: 403, rttMs, requestId },
              );
              return;
            }
            if (typeof errBody?.error === "string") {
              parsedErrorCode = sanitizeDiagnosticCode(errBody.error);
            }
          } catch {
            // benign-catch: non-JSON error body falls through to standard poll failure
          }
          handleRelayPollFailure(res.status, {
            httpStatus: res.status,
            errorCode: parsedErrorCode,
            rttMs,
            requestId,
          });
          return;
        }
        if (!res.ok) {
          handleRelayPollFailure(undefined, { httpStatus, errorCode, rttMs, requestId });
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
          handleRelayPollFailure(undefined, {
            httpStatus,
            rttMs,
            errorCode: "INVALID_RESPONSE",
            requestId,
          });
          return;
        }

        relayPendingAckIds = pruneAcknowledgedRelayIds(relayPendingAckIds, ackBatch);

        relayConsecutiveErrors = 0;
        relayRehydrateAttempts = 0;
        if (currentStatus !== "ready") {
          setStatus("ready");
        }

        const now = Date.now();
        if (data.messages.length > 0) {
          runInBatch(() => {
            processRelayInboxMessages(data.messages ?? [], now);
            processRelayPresence(data.presence, now);
            sweepExpiredRelaySenders();
          });
        } else {
          processRelayPresence(data.presence, now);
          sweepExpiredRelaySenders();
        }
      } catch {
        // benign-catch: surfaced via typed relay_poll_failed diagnostic
        if (!disposed && pollCode === currentCode && pollToken === relayHostToken && relayActive) {
          handleRelayPollFailure(undefined, {
            errorCode: "POLL_EXCEPTION",
            requestId: pollRequestId,
          });
        }
      }
    });
  }

  function rotateRoomCodeOnCollision(
    reason: "unavailable-id" | "relay_conflict",
    meta?: { httpStatus?: number; rttMs?: number },
  ): boolean {
    if (unavailableIdRetries >= maxUnavailableIdRetries) {
      return false;
    }
    closeUnauthenticatedConnections();
    unavailableIdRetries += 1;
    const previousCode = currentCode;
    let nextCode = sanitizeRoomCode(generateCode());
    if (!isValidRoomCode(nextCode) || nextCode === previousCode) {
      nextCode = generateRoomCode();
    }
    currentCode = nextCode;
    emitDiagnostic({
      kind: "room_rotation",
      mode: reason === "relay_conflict" ? "relay" : "peer",
      reason,
      attempt: unavailableIdRetries,
      maxAttempts: maxUnavailableIdRetries,
      httpStatus: meta?.httpStatus,
      rttMs: meta?.rttMs,
    });
    callbacks.onRoomCodeChanged?.(currentCode);
    return true;
  }

  function resetRelaySessionState(clearResumeState: boolean): number {
    stopRelayPolling();
    relaySessionId += 1;
    clearRelaySendQueue();
    relayActive = false;
    relayBroadcastInFlight = false;
    pendingRelayBroadcast = null;
    relayReactionInFlight = false;
    pendingRelayReactions = [];
    batchBroadcastPending = false;
    batchRelayBroadcastPending = false;
    relayOpening = false;
    relayLastInboxSeq = 0;
    relayConsecutiveErrors = 0;
    relayPendingAckIds = [];
    relaySeenMessageIds.clear();
    relaySenderToPlayer.clear();
    relayPlayerToSender.clear();
    relaySenderLastSeen.clear();
    relaySenderLastServerPresence.clear();
    if (clearResumeState) {
      clearRelayRehydrateTimer();
      relayRehydrateAttempts = 0;
      relayHostToken = "";
      pendingResumeRelaySenders.clear();
    }
    return relaySessionId;
  }

  function openRelayRoom(
    persistedToken?: string,
    options: { reportFailure?: boolean; isRehydration?: boolean } = {},
  ): void {
    const sessionId = resetRelaySessionState(false);
    if (!transportOptions.relayFetch || !currentCode) return;

    const targetCode = currentCode;
    const trimmedPersisted = typeof persistedToken === "string" ? persistedToken.trim() : "";
    const resumingExisting = trimmedPersisted.length > 0;
    const token = resumingExisting ? trimmedPersisted : `host_${createUniqueSenderId()}`;
    relayHostToken = token;
    relayOpening = true;

    const isStaleSession = (): boolean =>
      disposed ||
      sessionId !== relaySessionId ||
      currentCode !== targetCode ||
      relayHostToken !== token;

    const canFallbackToPeer = (): boolean => !resumingExisting && !eagerPeerFallback && !activePeer;

    const fallbackToPeer = (
      reason: TransportFallbackReason,
      meta?: { httpStatus?: number; rttMs?: number; requestId?: string },
    ): void => {
      if (isStaleSession()) return;
      emitDiagnostic({
        kind: "fallback_to_peer",
        mode: "relay",
        reason,
        httpStatus: meta?.httpStatus,
        rttMs: meta?.rttMs,
        requestId: meta?.requestId,
      });
      relayHostToken = "";
      relayOpening = false;
      peerFallbackActive = true;
      initPeerForCurrentCode(options.reportFailure ? "reconnecting" : "connecting");
    };

    const reportRelayOpenFailure = (
      status: "offline" | "error" = "offline",
      meta?: { httpStatus?: number; errorCode?: string; rttMs?: number; requestId?: string },
      terminal = false,
    ): void => {
      if (isStaleSession()) return;
      const safeErrorCode = meta?.errorCode ? sanitizeDiagnosticCode(meta.errorCode) : undefined;
      emitDiagnostic({
        kind: "relay_open_failed",
        mode: "relay",
        httpStatus: meta?.httpStatus,
        errorCode: safeErrorCode,
        rttMs: meta?.rttMs,
        requestId: meta?.requestId,
        terminalStatus: status,
      });
      if (options.isRehydration && !terminal && status === "offline") {
        scheduleRelayRehydration({
          httpStatus: meta?.httpStatus,
          errorCode: safeErrorCode,
          rttMs: meta?.rttMs,
          requestId: meta?.requestId,
        });
        return;
      }
      if (!options.reportFailure && (eagerPeerFallback || activePeer !== null)) return;
      if (!peerReady && !relayActive) {
        if (status === "offline") {
          emitDiagnostic({
            kind: "offline",
            mode: "relay",
            reason:
              meta?.httpStatus === 410 || safeErrorCode === "ROOM_CLOSED"
                ? "room_closed"
                : "relay_open_failed",
            httpStatus: meta?.httpStatus,
            errorCode: safeErrorCode,
            rttMs: meta?.rttMs,
            requestId: meta?.requestId,
          });
        }
        setStatus(status);
      }
    };

    const activateRelay = (
      initialMessages?: Array<{ id?: string; seq: number; senderId: string; payload: unknown }>,
      initialPresence?: Record<string, number>,
    ): void => {
      runInBatch(() => {
        relayOpening = false;
        unavailableIdRetries = 0;
        relayActive = true;
        relayConsecutiveErrors = 0;
        setStatus("ready");
        const now = Date.now();
        if (initialMessages && initialMessages.length > 0) {
          processRelayInboxMessages(initialMessages, now);
        }
        if (initialPresence) {
          processRelayPresence(initialPresence, now);
        }
        if (latestRoom === null || latestRoom.phase === "lobby") {
          armRelayLobbyGraceWindow();
        }
        publishLatestRoomToRelay();
        syncRelayPollInterval();
        relayStream.start();
        startRelayLivenessSweeper();
      });
    };

    void (async () => {
      try {
        if (resumingExisting) {
          const {
            response: pollRes,
            rttMs: pollRttMs,
            httpStatus: pollHttpStatus,
            requestId: pollRequestId,
          } = await postRelayJsonWithTiming(
            transportOptions.relayFetch,
            transportOptions.relayEndpoint,
            {
              action: "host_poll",
              code: targetCode,
              hostToken: token,
              afterSeq: 0,
            },
          );
          if (isStaleSession()) {
            return;
          }
          if (!pollRes) {
            reportRelayOpenFailure("offline", {
              rttMs: pollRttMs,
              errorCode: "NETWORK_ERROR",
              requestId: pollRequestId,
            });
            return;
          }
          type RelayPollResponse = {
            ok?: boolean;
            error?: string;
            messages?: Array<{ id?: string; seq: number; senderId: string; payload: unknown }>;
            presence?: Record<string, number>;
          };
          let pollData: RelayPollResponse | null = null;
          try {
            pollData = (await pollRes.json()) as RelayPollResponse;
          } catch {
            // benign-catch: surfaced via typed relay_open_failed diagnostic
            reportRelayOpenFailure(pollRes.status === 403 ? "error" : "offline", {
              httpStatus: pollHttpStatus,
              rttMs: pollRttMs,
              errorCode: "INVALID_JSON",
              requestId: pollRequestId,
            });
            return;
          }
          if (isStaleSession()) return;

          if (pollRes.ok && pollData?.ok) {
            relayRehydrateAttempts = 0;
            emitDiagnostic({
              kind: "relay_rtt",
              mode: "relay",
              action: "host_poll",
              rttMs: pollRttMs,
              ok: true,
              httpStatus: pollHttpStatus,
            });
            activateRelay(
              Array.isArray(pollData.messages) ? pollData.messages : undefined,
              pollData.presence,
            );
            return;
          }

          // Only fall back to host_open if the relay room expired or was not found
          if (pollRes.status !== 404 && pollData?.error !== "ROOM_NOT_FOUND") {
            if (pollRes.status === 403 && pollData?.error === "HOST_SUPERSEDED") {
              emitDiagnostic({
                kind: "offline",
                mode: "relay",
                reason: "host_superseded",
                httpStatus: pollHttpStatus ?? 403,
                errorCode: "HOST_SUPERSEDED",
                rttMs: pollRttMs,
                requestId: pollRequestId,
              });
              resetRelaySessionState(true);
              setStatus("offline");
              callbacks.onHostSuperseded?.(
                typeof (pollData as { hostEpoch?: unknown })?.hostEpoch === "number"
                  ? ((pollData as { hostEpoch?: number }).hostEpoch ?? undefined)
                  : undefined,
              );
              return;
            }
            const isTerminalRoomClosed =
              pollRes.status === 410 || pollData?.error === "ROOM_CLOSED";
            reportRelayOpenFailure(
              pollRes.status === 403 ? "error" : "offline",
              {
                httpStatus: pollHttpStatus,
                rttMs: pollRttMs,
                errorCode: pollData?.error ?? (isTerminalRoomClosed ? "ROOM_CLOSED" : undefined),
                requestId: pollRequestId,
              },
              isTerminalRoomClosed || pollRes.status === 403,
            );
            return;
          }
        }

        const {
          response: res,
          rttMs,
          httpStatus,
          requestId,
        } = await postRelayJsonWithTiming(
          transportOptions.relayFetch,
          transportOptions.relayEndpoint,
          {
            action: "host_open",
            code: targetCode,
            hostToken: token,
          },
        );
        if (isStaleSession()) {
          return;
        }
        if (!res) {
          if (canFallbackToPeer()) {
            fallbackToPeer("relay_network_error", { rttMs, requestId });
          } else {
            reportRelayOpenFailure("offline", { rttMs, errorCode: "NETWORK_ERROR", requestId });
          }
          return;
        }
        if (res.status === 409) {
          if (
            !options.isRehydration &&
            rotateRoomCodeOnCollision("relay_conflict", { httpStatus, rttMs })
          ) {
            isResumeMode = false;
            openRelayRoom();
            if (eagerPeerFallback) {
              initPeerForCurrentCode();
            }
          } else if (!peerReady) {
            clearRelayRehydrateTimer();
            emitDiagnostic({
              kind: "relay_open_failed",
              mode: "relay",
              httpStatus: 409,
              errorCode: "ROOM_CONFLICT",
              rttMs,
              requestId,
              terminalStatus: "error",
            });
            destroyActivePeer();
            setStatus("error");
          }
          return;
        }
        if (!res.ok) {
          let isStructuredJsonError = false;
          let parsedErrorCode: string | undefined;
          let parsedHostEpoch: number | undefined;
          try {
            const errBody = (await res.json()) as {
              ok?: unknown;
              error?: unknown;
              hostEpoch?: unknown;
            };
            if (
              errBody !== null &&
              typeof errBody === "object" &&
              !Array.isArray(errBody) &&
              (errBody.ok === false || typeof errBody.error === "string")
            ) {
              isStructuredJsonError = true;
              if (typeof errBody.error === "string") {
                parsedErrorCode = errBody.error;
              }
              if (typeof errBody.hostEpoch === "number") {
                parsedHostEpoch = errBody.hostEpoch;
              }
            }
          } catch {
            // benign-catch: non-JSON error response (e.g. static host 404 or proxy 5xx HTML)
          }
          if (isStaleSession()) return;

          if (res.status === 403 && parsedErrorCode === "HOST_SUPERSEDED") {
            emitDiagnostic({
              kind: "offline",
              mode: "relay",
              reason: "host_superseded",
              httpStatus: httpStatus ?? 403,
              errorCode: "HOST_SUPERSEDED",
              rttMs,
              requestId,
            });
            resetRelaySessionState(true);
            setStatus("offline");
            callbacks.onHostSuperseded?.(parsedHostEpoch);
            return;
          }

          if (
            !isStructuredJsonError &&
            (res.status === 404 || res.status >= 500) &&
            canFallbackToPeer()
          ) {
            fallbackToPeer(res.status >= 500 ? "relay_http_error" : "relay_non_json", {
              httpStatus,
              rttMs,
              requestId,
            });
            return;
          }
          const isTerminalOpenError =
            res.status === 403 || res.status === 410 || parsedErrorCode === "ROOM_CLOSED";
          reportRelayOpenFailure(
            res.status === 403 ? "error" : "offline",
            {
              httpStatus,
              rttMs,
              errorCode: parsedErrorCode ?? (res.status === 410 ? "ROOM_CLOSED" : undefined),
              requestId,
            },
            isTerminalOpenError,
          );
          return;
        }
        try {
          const data = (await res.json()) as { ok?: boolean };
          if (!data?.ok) {
            reportRelayOpenFailure("offline", {
              httpStatus,
              rttMs,
              errorCode: "INVALID_RESPONSE",
              requestId,
            });
            return;
          }
        } catch {
          // benign-catch: surfaced via typed fallback_to_peer or relay_open_failed diagnostic
          if (canFallbackToPeer()) {
            fallbackToPeer("relay_non_json", { httpStatus, rttMs, requestId });
          } else {
            reportRelayOpenFailure("offline", {
              httpStatus,
              rttMs,
              errorCode: "INVALID_JSON",
              requestId,
            });
          }
          return;
        }
        if (isStaleSession()) return;

        emitDiagnostic({
          kind: "relay_rtt",
          mode: "relay",
          action: "host_open",
          rttMs,
          ok: true,
          httpStatus,
        });
        activateRelay();
        void pollRelayInbox();
      } finally {
        if (sessionId === relaySessionId) {
          relayOpening = false;
        }
      }
    })();
  }

  function closeRelayRoom(notifyServer: boolean): void {
    const wasActive = relayActive;
    const oldCode = currentCode;
    const oldToken = relayHostToken;
    resetRelaySessionState(true);

    if (notifyServer && wasActive && oldCode && oldToken) {
      void postRelayJson(transportOptions.relayFetch, transportOptions.relayEndpoint, {
        action: "host_close",
        code: oldCode,
        hostToken: oldToken,
      });
    }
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

    const requireBoundPlayer = (
      claimedPlayerId: string,
      unauthorizedMessage = "Unauthenticated connection",
    ): string | null => {
      const boundId = getBoundPlayerId();
      if (!boundId) {
        sendReply({
          type: "ERROR",
          code: "UNAUTHORIZED" satisfies HostErrorCode,
          message: unauthorizedMessage,
        });
        return null;
      }
      if (claimedPlayerId !== boundId) {
        sendReply({
          type: "ERROR",
          code: "FORBIDDEN" satisfies HostErrorCode,
          message: "Player ID mismatch",
        });
        return null;
      }
      const boundPlayer = latestRoom?.players[boundId];
      if (isReservedLocalPlayerId(boundId) || boundPlayer?.isHost || boundPlayer?.isBot) {
        sendReply({
          type: "ERROR",
          code: "FORBIDDEN" satisfies HostErrorCode,
          message: "Player ID is reserved for host or bot",
        });
        return null;
      }
      return boundId;
    };

    switch (msg.type) {
      case "JOIN":
      case "REJOIN": {
        const existingBound = getBoundPlayerId();
        if (existingBound && existingBound !== msg.playerId) {
          sendReply({
            type: "ERROR",
            code: "ALREADY_BOUND" satisfies HostErrorCode,
            message: "Connection is already bound to another player",
          });
          return;
        }

        const effectivePlayerId = msg.playerId;
        const isRejoin = msg.type === "REJOIN";
        const existingLocalSeat = latestRoom?.players[effectivePlayerId];

        const rejectJoin = (
          reason?: string,
          reasonCode?: JoinRejectReasonCode,
          canSpectate?: boolean,
          spectatorCount?: number,
        ): void => {
          const ackMsg: Extract<HostToClientMessage, { type: "JOIN_ACK" }> = {
            type: "JOIN_ACK",
            playerId: effectivePlayerId,
            accepted: false,
            reason,
          };
          if (reasonCode !== undefined) {
            ackMsg.reasonCode = reasonCode;
          }
          if (canSpectate !== undefined) {
            ackMsg.canSpectate = canSpectate;
          }
          if (spectatorCount !== undefined) {
            ackMsg.spectatorCount = spectatorCount;
          }
          sendReply(ackMsg);
          if (transport.kind === "peer" && !connToPlayerId.has(transport.conn)) {
            scheduleUnauthenticatedClose(transport.conn, kickCloseDelayMs);
          }
        };

        if (
          isReservedLocalPlayerId(effectivePlayerId) ||
          existingLocalSeat?.isHost ||
          existingLocalSeat?.isBot
        ) {
          rejectJoin("Player ID is reserved for host or bot", "RESERVED_PLAYER_ID");
          return;
        }

        if (isRejoin) {
          // Require a valid host-issued secret seat token before calling onClientJoin
          // or replacing any existing PeerJS, BroadcastChannel, or relay binding.
          const expectedToken = playerReconnectTokens.get(effectivePlayerId);
          if (
            !expectedToken ||
            typeof msg.reconnectToken !== "string" ||
            !constantTimeEquals(expectedToken, msg.reconnectToken)
          ) {
            rejectJoin(INVALID_REJOIN_REASON, "INVALID_REJOIN");
            return;
          }
        } else {
          // Prevent a new JOIN from hijacking an active or disconnected player seat;
          // reclaiming an existing playerId requires REJOIN with the secret reconnectToken.
          const existingPeerConn = playerIdToConn.get(effectivePlayerId);
          const existingLocalSender = localPlayerToSenderId.get(effectivePlayerId);
          const existingRelaySender = relayPlayerToSender.get(effectivePlayerId);
          const hijackingPeer =
            existingPeerConn?.open &&
            (transport.kind !== "peer" || existingPeerConn !== transport.conn);
          const hijackingLocal =
            existingLocalSender !== undefined &&
            (transport.kind !== "local" || existingLocalSender !== transport.senderId);
          const hijackingRelay =
            existingRelaySender !== undefined &&
            (transport.kind !== "relay" || existingRelaySender !== transport.senderId);
          const reclaimingExistingSeat =
            existingBound !== effectivePlayerId &&
            (playerReconnectTokens.has(effectivePlayerId) ||
              Boolean(getOwnRecordValue(latestRoom?.players, effectivePlayerId)) ||
              Boolean(getOwnRecordValue(latestRoom?.spectators, effectivePlayerId)));

          if (hijackingPeer || hijackingLocal || hijackingRelay || reclaimingExistingSeat) {
            rejectJoin("A player with this ID is already connected", "DUPLICATE_PLAYER_ID");
            return;
          }

          const boundCounts = getBoundCounts();
          if (existingBound !== effectivePlayerId && boundCounts.total >= MAX_TOTAL_BOUND_PEERS) {
            rejectJoin(`Room is full (max ${MAX_PLAYERS_PER_ROOM} players)`, "ROOM_FULL", false);
            return;
          }
          if (
            msg.asSpectator === true &&
            existingBound !== effectivePlayerId &&
            boundCounts.spectators >= MAX_SPECTATORS_PER_ROOM
          ) {
            rejectJoin(
              `Spectator capacity is full (max ${MAX_SPECTATORS_PER_ROOM} spectators)`,
              "SPECTATORS_FULL",
              false,
              boundCounts.spectators,
            );
            return;
          }
          if (
            msg.asSpectator !== true &&
            existingBound !== effectivePlayerId &&
            boundCounts.players >= MAX_PLAYERS_PER_ROOM
          ) {
            const canSpectate =
              (latestRoom?.settings.allowSpectators ?? true) &&
              boundCounts.spectators < MAX_SPECTATORS_PER_ROOM &&
              boundCounts.total < MAX_TOTAL_BOUND_PEERS;
            rejectJoin(
              `Room is full (max ${MAX_PLAYERS_PER_ROOM} players)`,
              "ROOM_FULL",
              canSpectate,
              boundCounts.spectators,
            );
            return;
          }
        }

        const avatarPayload: Partial<PlayerAvatar> | undefined =
          msg.avatarEmoji !== undefined || msg.avatarColor !== undefined
            ? { emoji: msg.avatarEmoji, color: msg.avatarColor }
            : undefined;
        const asSpectator = msg.asSpectator === true;
        const locale = msg.locale;
        const decision =
          locale !== undefined
            ? callbacks.onClientJoin(
                effectivePlayerId,
                msg.nickname ?? "",
                isRejoin,
                avatarPayload,
                asSpectator ? true : undefined,
                locale,
              )
            : asSpectator
              ? callbacks.onClientJoin(
                  effectivePlayerId,
                  msg.nickname ?? "",
                  isRejoin,
                  avatarPayload,
                  true,
                )
              : avatarPayload
                ? callbacks.onClientJoin(
                    effectivePlayerId,
                    msg.nickname ?? "",
                    isRejoin,
                    avatarPayload,
                  )
                : callbacks.onClientJoin(effectivePlayerId, msg.nickname ?? "", isRejoin);

        if (!decision.accepted) {
          rejectJoin(
            decision.reason,
            decision.reasonCode,
            decision.canSpectate,
            decision.spectatorCount,
          );
          return;
        }

        const resolvedRole: Exclude<AppRole, "host"> =
          decision.role ?? (asSpectator ? "spectator" : "player");
        if (!isRejoin && existingBound !== effectivePlayerId) {
          const boundCounts = getBoundCounts();
          if (resolvedRole === "spectator") {
            if (
              boundCounts.spectators >= MAX_SPECTATORS_PER_ROOM ||
              boundCounts.total >= MAX_TOTAL_BOUND_PEERS
            ) {
              rejectJoin(
                `Spectator capacity is full (max ${MAX_SPECTATORS_PER_ROOM} spectators)`,
                "SPECTATORS_FULL",
                false,
                boundCounts.spectators,
              );
              return;
            }
          } else if (boundCounts.players >= MAX_PLAYERS_PER_ROOM) {
            rejectJoin(`Room is full (max ${MAX_PLAYERS_PER_ROOM} players)`, "ROOM_FULL");
            return;
          }
        }
        boundRoles.set(effectivePlayerId, resolvedRole);

        // Issue or reuse the host-only secret reconnect token for this authenticated seat
        let reconnectToken = playerReconnectTokens.get(effectivePlayerId);
        if (!reconnectToken) {
          reconnectToken = generateReconnectToken();
          playerReconnectTokens.set(effectivePlayerId, reconnectToken);
        }

        // Clean up any previous transport binding for this playerId (e.g. mobile refresh rejoin)
        // BEFORE binding the new connection so the stale socket's close event won't drop the new seat.
        let firstRelayPlayerJoined = false;
        pendingResumeRelaySenders.delete(effectivePlayerId);
        if (transport.kind === "peer") {
          const oldConn = playerIdToConn.get(effectivePlayerId);
          if (oldConn && oldConn !== transport.conn) {
            connToPlayerId.delete(oldConn);
            playerIdToConn.delete(effectivePlayerId);
            clearPeerRateLimitState(oldConn);
            safeClose(oldConn);
          }
          unbindPlayer(effectivePlayerId, localPlayerToSenderId, senderIdToLocalPlayer);
          unbindPlayer(
            effectivePlayerId,
            relayPlayerToSender,
            relaySenderToPlayer,
            clearRelaySenderLiveness,
          );
          clearHandshakeTimer(transport.conn);
          unauthenticatedConns.delete(transport.conn);
          connToPlayerId.set(transport.conn, effectivePlayerId);
          playerIdToConn.set(effectivePlayerId, transport.conn);
          syncRelayPollInterval();
        } else if (transport.kind === "local") {
          const oldSender = localPlayerToSenderId.get(effectivePlayerId);
          if (oldSender && oldSender !== transport.senderId) {
            senderIdToLocalPlayer.delete(oldSender);
            localPlayerToSenderId.delete(effectivePlayerId);
          }
          unbindPlayer(effectivePlayerId, playerIdToConn, connToPlayerId, safeClose);
          unbindPlayer(
            effectivePlayerId,
            relayPlayerToSender,
            relaySenderToPlayer,
            clearRelaySenderLiveness,
          );
          senderIdToLocalPlayer.set(transport.senderId, effectivePlayerId);
          localPlayerToSenderId.set(effectivePlayerId, transport.senderId);
          syncRelayPollInterval();
        } else {
          const wasRelayEmpty = relayPlayerToSender.size === 0;
          const oldSender = relayPlayerToSender.get(effectivePlayerId);
          if (oldSender && oldSender !== transport.senderId) {
            relaySenderToPlayer.delete(oldSender);
            relayPlayerToSender.delete(effectivePlayerId);
            relaySenderLastSeen.delete(oldSender);
            relaySenderLastServerPresence.delete(oldSender);
          }
          unbindPlayer(effectivePlayerId, playerIdToConn, connToPlayerId, safeClose);
          unbindPlayer(effectivePlayerId, localPlayerToSenderId, senderIdToLocalPlayer);
          relaySenderToPlayer.set(transport.senderId, effectivePlayerId);
          relayPlayerToSender.set(effectivePlayerId, transport.senderId);
          firstRelayPlayerJoined = wasRelayEmpty && relayPlayerToSender.size > 0;
          touchRelaySenderActivity(transport.senderId);
          syncRelayPollInterval();
        }

        sendReply({
          type: "JOIN_ACK",
          playerId: effectivePlayerId,
          accepted: true,
          role: resolvedRole,
          assignedNickname: decision.assignedNickname,
          reconnectToken,
          room: decision.room,
        });

        if (firstRelayPlayerJoined && latestRoom && latestSanitizer) {
          enqueueRelayBroadcast(latestRoom, latestSanitizer);
        }
        return;
      }

      case "UPDATE_AVATAR": {
        const boundId = requireBoundPlayer(msg.playerId, "Join the room before updating avatar");
        if (!boundId) return;
        if (boundRoles.get(boundId) === "spectator") return;
        if (latestRoom && latestRoom.phase !== "lobby") {
          sendReply({
            type: "ERROR",
            code: "AVATAR_LOBBY_ONLY" satisfies HostErrorCode,
            message: "Avatar can only be changed in the lobby",
          });
          return;
        }
        const now = Date.now();
        const lastAt = lastAvatarUpdateAt.get(boundId) ?? 0;
        if (avatarUpdateThrottleMs > 0 && now - lastAt < avatarUpdateThrottleMs) {
          return;
        }
        lastAvatarUpdateAt.set(boundId, now);
        callbacks.onClientUpdateAvatar?.(boundId, msg.avatarEmoji, msg.avatarColor);
        return;
      }

      case "UPDATE_NICKNAME": {
        const boundId = requireBoundPlayer(msg.playerId, "Join the room before updating nickname");
        if (!boundId) return;
        if (boundRoles.get(boundId) === "spectator") return;
        if (latestRoom && latestRoom.phase !== "lobby") {
          sendReply({
            type: "ERROR",
            code: "NICKNAME_LOBBY_ONLY" satisfies HostErrorCode,
            message: "Nickname can only be changed in the lobby",
          });
          return;
        }
        if (latestRoom?.settings.friendlyNicknames === true) {
          sendReply({
            type: "ERROR",
            code: "FRIENDLY_NICKNAMES_ENFORCED" satisfies HostErrorCode,
            message: "Custom nicknames are disabled while Friendly Nicknames mode is active",
          });
          return;
        }
        const now = Date.now();
        const lastAt = lastNicknameUpdateAt.get(boundId) ?? 0;
        if (nicknameUpdateThrottleMs > 0 && now - lastAt < nicknameUpdateThrottleMs) {
          return;
        }
        lastNicknameUpdateAt.set(boundId, now);
        callbacks.onClientUpdateNickname?.(boundId, msg.nickname);
        return;
      }

      case "REROLL_NICKNAME": {
        const boundId = requireBoundPlayer(msg.playerId, "Join the room before rerolling nickname");
        if (!boundId) return;
        if (boundRoles.get(boundId) === "spectator") return;
        if (latestRoom && latestRoom.phase !== "lobby") {
          sendReply({
            type: "ERROR",
            code: "NICKNAME_LOBBY_ONLY" satisfies HostErrorCode,
            message: "Nickname can only be changed in the lobby",
          });
          return;
        }
        if (latestRoom && latestRoom.settings.friendlyNicknames !== true) {
          sendReply({
            type: "ERROR",
            code: "FRIENDLY_NICKNAMES_INACTIVE" satisfies HostErrorCode,
            message: "Nickname reroll is only available while Friendly Nicknames mode is active",
          });
          return;
        }
        const currentPlayer = getOwnRecordValue(latestRoom?.players, boundId);
        if (
          currentPlayer &&
          typeof currentPlayer.nicknameRerollsRemaining === "number" &&
          currentPlayer.nicknameRerollsRemaining <= 0
        ) {
          sendReply({
            type: "ERROR",
            code: "NICKNAME_REROLLS_EXHAUSTED" satisfies HostErrorCode,
            message: "No nickname rerolls remaining",
          });
          return;
        }
        const now = Date.now();
        const lastAt = lastNicknameUpdateAt.get(boundId) ?? 0;
        if (nicknameUpdateThrottleMs > 0 && now - lastAt < nicknameUpdateThrottleMs) {
          return;
        }
        lastNicknameUpdateAt.set(boundId, now);
        if (msg.locale !== undefined) {
          callbacks.onClientRerollNickname?.(boundId, msg.locale);
        } else {
          callbacks.onClientRerollNickname?.(boundId);
        }
        return;
      }

      case "SET_READY": {
        const boundId = requireBoundPlayer(msg.playerId, "Join the room before setting ready");
        if (!boundId) return;
        if (boundRoles.get(boundId) === "spectator") return;
        if (latestRoom && latestRoom.phase !== "lobby" && latestRoom.phase !== "podium") {
          sendReply({
            type: "ERROR",
            code: "READY_LOBBY_ONLY" satisfies HostErrorCode,
            message: "Ready status can only be changed in the lobby or on the podium",
          });
          return;
        }
        callbacks.onClientSetReady?.(boundId, msg.ready);
        return;
      }

      case "CLAIM_SEAT": {
        const boundId = requireBoundPlayer(msg.playerId, "Join the room before claiming a seat");
        if (!boundId) return;
        if (boundRoles.get(boundId) !== "spectator") {
          sendReply({
            type: "ERROR",
            code: "INVALID_ROLE" satisfies HostErrorCode,
            message: "Only spectators can claim an open seat",
          });
          return;
        }
        const CLAIMABLE_SEAT_PHASES = new Set<RoomState["phase"]>([
          "lobby",
          "input",
          "results",
          "podium",
        ]);
        if (latestRoom && !CLAIMABLE_SEAT_PHASES.has(latestRoom.phase)) {
          sendReply({
            type: "ERROR",
            code: "CLAIM_SEAT_REJECTED" satisfies HostErrorCode,
            message: "Cannot claim a seat right now",
          });
          return;
        }
        const boundCounts = getBoundCounts();
        if (boundCounts.players >= MAX_PLAYERS_PER_ROOM) {
          sendReply({
            type: "ERROR",
            code: "ROOM_FULL" satisfies HostErrorCode,
            message: `Room is full (max ${MAX_PLAYERS_PER_ROOM} players)`,
          });
          return;
        }
        if (!callbacks.onClientClaimSeat) {
          sendReply({
            type: "ERROR",
            code: "UNSUPPORTED" satisfies HostErrorCode,
            message: "Cannot claim a seat right now",
          });
          return;
        }
        const avatarPayload: Partial<PlayerAvatar> | undefined =
          msg.avatarEmoji !== undefined || msg.avatarColor !== undefined
            ? { emoji: msg.avatarEmoji, color: msg.avatarColor }
            : undefined;
        const decision =
          msg.locale !== undefined
            ? callbacks.onClientClaimSeat(boundId, msg.nickname, avatarPayload, msg.locale)
            : callbacks.onClientClaimSeat(boundId, msg.nickname, avatarPayload);
        if (!decision.accepted) {
          sendReply({
            type: "ERROR",
            code: decision.reasonCode ?? ("CLAIM_SEAT_REJECTED" satisfies HostErrorCode),
            message: decision.reason ?? "Cannot claim a seat right now",
          });
          return;
        }
        boundRoles.set(boundId, "player");
        let reconnectToken = playerReconnectTokens.get(boundId);
        if (!reconnectToken) {
          reconnectToken = generateReconnectToken();
          playerReconnectTokens.set(boundId, reconnectToken);
        }
        sendReply({
          type: "JOIN_ACK",
          playerId: boundId,
          accepted: true,
          role: "player",
          assignedNickname: decision.assignedNickname,
          reconnectToken,
          room: decision.room,
        });
        return;
      }

      case "SUBMIT_GUESS": {
        const boundId = requireBoundPlayer(msg.playerId, "Join the room before submitting a guess");
        if (!boundId) return;
        if (boundRoles.get(boundId) === "spectator") return;
        callbacks.onClientSubmit(boundId, msg.round, msg.guess);
        return;
      }

      case "SEND_REACTION": {
        const boundId = getBoundPlayerId();
        if (!boundId || msg.playerId !== boundId) return;
        const boundPlayer = latestRoom?.players[boundId];
        if (isReservedLocalPlayerId(boundId) || boundPlayer?.isHost || boundPlayer?.isBot) {
          return;
        }
        if (
          latestRoom &&
          latestRoom.phase !== "lobby" &&
          latestRoom.phase !== "results" &&
          latestRoom.phase !== "podium"
        ) {
          return;
        }
        const now = Date.now();
        const existing = reactionTimestampsByPlayer.get(boundId) ?? [];
        const cutoff = now - reactionWindowMs;
        const recent = existing.filter((ts) => ts > cutoff);
        const lastAt = recent[recent.length - 1];
        if (
          reactionMinIntervalMs > 0 &&
          lastAt !== undefined &&
          now - lastAt < reactionMinIntervalMs
        ) {
          reactionTimestampsByPlayer.set(boundId, recent);
          return;
        }
        if (reactionMaxPerWindow > 0 && recent.length >= reactionMaxPerWindow) {
          reactionTimestampsByPlayer.set(boundId, recent);
          return;
        }
        recent.push(now);
        reactionTimestampsByPlayer.set(boundId, recent);
        callbacks.onClientReaction?.(boundId, msg.emoji);
        return;
      }

      case "LEAVE": {
        const boundId = requireBoundPlayer(msg.playerId);
        if (!boundId) return;

        playerReconnectTokens.delete(boundId);
        boundRoles.delete(boundId);
        lastAvatarUpdateAt.delete(boundId);
        reactionTimestampsByPlayer.delete(boundId);
        lastNicknameUpdateAt.delete(boundId);
        if (transport.kind === "peer") {
          connToPlayerId.delete(transport.conn);
          clearPeerRateLimitState(transport.conn);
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
          pendingResumeRelaySenders.delete(boundId);
          syncRelayPollInterval();
          callbacks.onClientLeave(boundId);
        }
        return;
      }

      case "PING": {
        const boundId = requireBoundPlayer(msg.playerId);
        if (!boundId) return;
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
    clearHandshakeTimer(conn);
    unauthenticatedConns.delete(conn);
    pendingPeerMessages.delete(conn);
    clearPeerRateLimitState(conn);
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

  function disconnectAbusivePeer(
    conn: DataConnectionLike,
    code: HostErrorCode,
    reasonMessage: string,
  ): void {
    if (conn.open) {
      safeSend(conn, {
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
      disposed ||
      unauthenticatedConns.size + playerIdToConn.size >= MAX_CONCURRENT_PEER_CONNECTIONS
    ) {
      safeClose(conn);
      return;
    }

    unauthenticatedConns.add(conn);
    startHandshakeTimer(conn);

    let candidatePairCaptured = false;
    const captureCandidatePair = (): void => {
      if (candidatePairCaptured || disposed) return;
      candidatePairCaptured = true;
      if (!hasPeerConnectionGetStats(conn)) return;
      void readSelectedCandidatePairSummary(conn)
        .then((summary) => {
          if (!summary || disposed) return;
          emitDiagnostic({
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

    // Flush any queued JOIN_ACK / SYNC_ROOM if client data arrived before host's `open` settled
    conn.on("open", () => {
      flushPendingPeerMessages(conn);
      captureCandidatePair();
    });

    // IMPORTANT (Audit #6 P0-7 & P1-9):
    // Do NOT send SYNC_ROOM on `open` — wait for validated JOIN / REJOIN first.
    conn.on("data", (rawData: unknown) => {
      if (disposed || (!unauthenticatedConns.has(conn) && !connToPlayerId.has(conn))) {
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
        safeSend(conn, {
          type: "ERROR",
          code: "INVALID_MESSAGE" satisfies HostErrorCode,
          message: "Invalid message",
        });
        return;
      }
      handleAuthenticatedMessage(rawData, { kind: "peer", conn });
    });

    conn.on("close", () => {
      if (!disposed && (connToPlayerId.has(conn) || unauthenticatedConns.has(conn))) {
        const iceSnapshot = readPeerConnectionIceSnapshot(conn);
        if (hasIceStateSnapshot(iceSnapshot)) {
          emitDiagnostic({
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
      emitDiagnostic({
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

  function openBroadcastChannel(): void {
    closeBroadcastChannel(false);
    const channel = transportOptions.broadcastChannelFactory(BROADCAST_CHANNEL_NAME);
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
          // benign-catch: ignore postMessage error on closing BroadcastChannel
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

    const closeEnvelope: BroadcastEnvelope | undefined =
      notifyClosed && currentCode
        ? {
            channel: BROADCAST_CHANNEL_NAME,
            roomCode: currentCode,
            direction: "host_closed",
          }
        : undefined;

    teardownBroadcastChannel(channel, closeEnvelope);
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

  function attachPeerListeners(peer: PeerLike): void {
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
      if (disposed || activePeer !== targetPeer || relayActive) return;
      if (hostReconnectAttempts >= maxHostReconnectAttempts) {
        if (!relayActive) {
          emitDiagnostic({
            kind: "offline",
            mode: "peer",
            reason: "host_reconnect_exhausted",
            reconnectCount: hostReconnectAttempts,
          });
          setStatus("offline");
        }
        return;
      }
      hostReconnectAttempts += 1;
      const delay =
        hostReconnectAttempts === 1
          ? 0
          : Math.min(10_000, hostReconnectBaseDelayMs * 2 ** (hostReconnectAttempts - 2));
      emitDiagnostic({
        kind: "reconnect_attempt",
        mode: "peer",
        attempt: hostReconnectAttempts,
        maxAttempts: maxHostReconnectAttempts,
        delayMs: delay,
      });
      if (!relayActive) {
        setStatus("reconnecting");
      }

      const attemptReconnect = (): void => {
        if (disposed || activePeer !== targetPeer || relayActive) return;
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
        } catch (err) {
          emitDiagnostic({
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
      if (disposed || activePeer !== peer) return;
      peerReady = false;
      emitDiagnostic({
        kind: "signaling_disconnected",
        mode: "peer",
        peerDestroyed: peer.destroyed === true,
        dataChannelOpen: playerIdToConn.size > 0,
        relayActive,
        reconnectCount: hostReconnectAttempts,
      });
      if (peer.destroyed) {
        if (!relayActive) {
          emitDiagnostic({
            kind: "offline",
            mode: "peer",
            reason: "peer_disconnected",
            reconnectCount: hostReconnectAttempts,
          });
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
        emitDiagnostic({
          kind: "offline",
          mode: "peer",
          reason: "peer_closed",
          reconnectCount: hostReconnectAttempts,
        });
        setStatus("offline");
      }
    });

    peer.on("error", (err: PeerErrorLike) => {
      if (disposed || activePeer !== peer) return;
      peerReady = false;
      const errType = err?.type ?? "";
      const safePeerErrorType = sanitizeDiagnosticCode(errType);

      if (errType === "unavailable-id") {
        const relayHandlesSession = relayActive || (isResumeMode && relayOpening);
        const isTerminalUnavailableId =
          !relayHandlesSession && unavailableIdRetries >= maxUnavailableIdRetries;
        emitDiagnostic({
          kind: "peer_error",
          mode: "peer",
          source: "peer",
          peerErrorType: safePeerErrorType,
          reconnectCount: hostReconnectAttempts,
          ...(isTerminalUnavailableId ? { terminal: true } : {}),
        });
        if (relayHandlesSession) return;
        if (rotateRoomCodeOnCollision("unavailable-id")) {
          if (!peerFallbackActive) {
            openRelayRoom();
          }
          initPeerForCurrentCode();
          return;
        }
        destroyActivePeer();
        setStatus("error");
        return;
      }

      if (OFFLINE_PEER_ERRORS.has(errType)) {
        emitDiagnostic({
          kind: "peer_error",
          mode: "peer",
          source: "peer",
          peerErrorType: safePeerErrorType,
          reconnectCount: hostReconnectAttempts,
        });
        if (!relayActive) {
          emitDiagnostic({
            kind: "offline",
            mode: "peer",
            reason: "peer_error",
            peerErrorType: safePeerErrorType,
            reconnectCount: hostReconnectAttempts,
          });
          setStatus("offline");
        }
        return;
      }

      const isTerminalPeerError = !relayActive;
      emitDiagnostic({
        kind: "peer_error",
        mode: "peer",
        source: "peer",
        peerErrorType: safePeerErrorType,
        reconnectCount: hostReconnectAttempts,
        ...(isTerminalPeerError ? { terminal: true } : {}),
      });
      if (isTerminalPeerError) {
        setStatus("error");
      }
    });
  }

  function handlePeerInitFailure(initialStatus: PeerStatus): void {
    if (!relayActive && !(initialStatus === "reconnecting" && relayOpening)) {
      emitDiagnostic({
        kind: "offline",
        mode: "peer",
        reason: "peer_init_failed",
        reconnectCount: hostReconnectAttempts,
      });
      setStatus("offline");
    }
  }

  function initPeerForCurrentCode(initialStatus: PeerStatus = "connecting"): void {
    destroyActivePeer();
    if (disposed) return;

    if (!relayActive && currentStatus !== initialStatus) {
      setStatus(initialStatus);
    }

    const peerId = peerIdForRoom(currentCode);
    const initSeq = ++peerInitSeq;

    let peerOrPromise: PeerLike | Promise<PeerLike>;
    try {
      peerOrPromise = transportOptions.peerFactory
        ? transportOptions.peerFactory(peerId)
        : createDefaultPeer(peerId);
    } catch (err) {
      emitDiagnostic({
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
          if (disposed || initSeq !== peerInitSeq) {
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
          emitDiagnostic({
            kind: "transport_error",
            mode: "peer",
            failureStage: "peer_init",
            errorKind: classifyErrorKind(err),
          });
          if (disposed || initSeq !== peerInitSeq) return;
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

    get isRelayActive(): boolean {
      return relayActive;
    },

    get roomCode(): string {
      return currentCode;
    },

    get relayHostToken(): string {
      return relayHostToken;
    },

    get relayPlayerSenders(): Record<string, string> {
      const snapshot: Record<string, string> = {};
      for (const [playerId, senderId] of pendingResumeRelaySenders.entries()) {
        snapshot[playerId] = senderId;
      }
      for (const [playerId, senderId] of relayPlayerToSender.entries()) {
        snapshot[playerId] = senderId;
      }
      return snapshot;
    },

    get playerReconnectTokens(): Record<string, string> {
      const snapshot: Record<string, string> = {};
      for (const [playerId, token] of playerReconnectTokens.entries()) {
        snapshot[playerId] = token;
      }
      return snapshot;
    },

    get relayPendingSendQueueCount(): number {
      return relaySendChains.size;
    },

    start(
      initialCode: string,
      persistedRelayHostToken?: string,
      persistedRelayPlayerSenders?: Record<string, string>,
      persistedPlayerReconnectTokens?: Record<string, string>,
    ): void {
      disposed = false;
      latestRoom = null;
      latestSanitizer = null;
      playerReconnectTokens.clear();
      boundRoles.clear();
      lastAvatarUpdateAt.clear();
      lastNicknameUpdateAt.clear();
      clearAllTimers();
      closeAllConnections();
      destroyActivePeer();

      const sanitized = sanitizeRoomCode(initialCode);
      if (isValidRoomCode(sanitized)) {
        currentCode = sanitized;
      } else {
        currentCode = generateRoomCode();
        callbacks.onRoomCodeChanged?.(currentCode);
      }

      isResumeMode =
        typeof persistedRelayHostToken === "string" && persistedRelayHostToken.trim().length > 0;
      pendingResumeRelaySenders.clear();
      if (isResumeMode && persistedRelayPlayerSenders) {
        for (const [playerId, senderId] of Object.entries(persistedRelayPlayerSenders)) {
          if (
            typeof playerId === "string" &&
            playerId.trim().length > 0 &&
            typeof senderId === "string" &&
            senderId.trim().length > 0
          ) {
            pendingResumeRelaySenders.set(playerId.trim(), senderId.trim());
          }
        }
      }
      if (persistedPlayerReconnectTokens) {
        for (const [playerId, token] of Object.entries(persistedPlayerReconnectTokens)) {
          const cleanId = playerId.trim();
          if (cleanId.length > 0 && isValidReconnectToken(token)) {
            playerReconnectTokens.set(cleanId, token);
          }
        }
      }
      unavailableIdRetries = 0;
      hostReconnectAttempts = 0;
      relayRehydrateAttempts = 0;
      peerFallbackActive = false;
      openBroadcastChannel();
      if (transportOptions.relayFetch) {
        if (currentStatus !== "connecting") {
          setStatus("connecting");
        }
        openRelayRoom(persistedRelayHostToken);
        if (eagerPeerFallback) {
          initPeerForCurrentCode();
        }
      } else {
        initPeerForCurrentCode();
      }
    },

    reconnect(): void {
      if (disposed || !currentCode) return;
      clearAllTimers();
      relayConsecutiveErrors = 0;
      relayRehydrateAttempts = 0;
      hostReconnectAttempts = 0;
      unavailableIdRetries = 0;

      // Preserve active relay player bindings across reconnect so the latest room snapshot
      // is republished to all existing guests as soon as the relay room re-activates.
      for (const [playerId, senderId] of relayPlayerToSender.entries()) {
        pendingResumeRelaySenders.set(playerId, senderId);
      }

      const existingRelayToken = relayHostToken.trim();
      isResumeMode = existingRelayToken.length > 0;

      if (!broadcastChannel) {
        openBroadcastChannel();
      }

      setStatus("reconnecting");
      if (!transportOptions.relayFetch) {
        initPeerForCurrentCode("reconnecting");
        return;
      }
      if (eagerPeerFallback) {
        openRelayRoom(existingRelayToken || undefined, { reportFailure: true });
        initPeerForCurrentCode("reconnecting");
        return;
      }
      if (peerFallbackActive) {
        initPeerForCurrentCode("reconnecting");
        return;
      }
      openRelayRoom(existingRelayToken || undefined, { reportFailure: true });
    },

    broadcast(room: RoomState, sanitize: RoomSanitizer): void {
      if (disposed) return;
      const previousPhase = latestRoom?.phase ?? null;
      latestRoom = room;
      latestSanitizer = sanitize;
      if (previousPhase !== room.phase) {
        if (room.phase === "lobby" && previousPhase !== null) {
          armRelayLobbyGraceWindow();
        } else if (room.phase !== "lobby") {
          clearRelayLobbyGraceTimer();
          relayLobbyGraceUntilMs = null;
        }
        syncRelayPollInterval();
      }
      if (batchDepth > 0) {
        batchBroadcastPending = true;
        return;
      }
      dispatchBroadcast(room, sanitize);
    },

    broadcastReaction(burst: ReactionBurst): void {
      if (disposed) return;
      const msg: Extract<HostToClientMessage, { type: "REACTION_BURST" }> = {
        type: "REACTION_BURST",
        playerId: burst.playerId,
        nickname: burst.nickname,
        avatarEmoji: burst.avatarEmoji,
        avatarColor: burst.avatarColor,
        emoji: burst.emoji,
        sentAt: burst.sentAt,
      };
      if (!isValidHostMessage(msg)) return;

      for (const conn of playerIdToConn.values()) {
        safeSend(conn, msg);
      }

      if (broadcastChannel && localPlayerToSenderId.size > 0) {
        for (const senderId of localPlayerToSenderId.values()) {
          postToLocalTab(senderId, msg);
        }
      }

      if (relayActive && relayPlayerToSender.size > 0) {
        enqueueRelayReaction(msg);
      }
    },

    async transferHost(targetPlayerId: string): Promise<boolean> {
      if (disposed || !relayActive || !currentCode || !relayHostToken) {
        return false;
      }
      const targetCode = currentCode;
      const targetToken = relayHostToken;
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
          action: "host_transfer",
          code: targetCode,
          hostToken: targetToken,
          targetPlayerId,
        },
      );
      if (res) {
        emitDiagnostic({
          kind: "relay_rtt",
          mode: "relay",
          action: "host_transfer",
          rttMs,
          ok: res.ok,
          httpStatus,
        });
      }
      if (!res) {
        emitDiagnostic({
          kind: "host_failover",
          mode: "relay",
          action: "host_transfer",
          ok: false,
          errorCode: "NETWORK_ERROR",
          rttMs,
          requestId,
        });
        return false;
      }
      if (!res.ok) {
        emitDiagnostic({
          kind: "host_failover",
          mode: "relay",
          action: "host_transfer",
          ok: false,
          httpStatus,
          ...(errorCode ? { errorCode } : {}),
          rttMs,
          requestId,
        });
        return false;
      }
      try {
        const data = (await res.json()) as { ok?: boolean; error?: unknown };
        if (!data?.ok) {
          emitDiagnostic({
            kind: "host_failover",
            mode: "relay",
            action: "host_transfer",
            ok: false,
            httpStatus,
            errorCode:
              typeof data?.error === "string"
                ? sanitizeDiagnosticCode(data.error)
                : "INVALID_RESPONSE",
            rttMs,
            requestId,
          });
          return false;
        }
      } catch {
        // benign-catch: invalid JSON transfer response treated as failure
        emitDiagnostic({
          kind: "host_failover",
          mode: "relay",
          action: "host_transfer",
          ok: false,
          httpStatus,
          errorCode: "INVALID_JSON",
          rttMs,
          requestId,
        });
        return false;
      }
      emitDiagnostic({
        kind: "host_failover",
        mode: "relay",
        action: "host_transfer",
        ok: true,
        httpStatus,
        rttMs,
        requestId,
      });
      // Clear relay session without sending host_close so the transferred room stays alive
      resetRelaySessionState(true);
      return true;
    },

    async leaveRoom(options?: { handoff?: boolean }): Promise<boolean> {
      if (disposed) return false;
      if (!options?.handoff || !relayActive || !currentCode || !relayHostToken) {
        return false;
      }
      const targetCode = currentCode;
      const targetToken = relayHostToken;
      resetRelaySessionState(true);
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
          action: "host_leave",
          code: targetCode,
          hostToken: targetToken,
        },
      );
      if (res) {
        emitDiagnostic({
          kind: "relay_rtt",
          mode: "relay",
          action: "host_leave",
          rttMs,
          ok: res.ok,
          httpStatus,
        });
      }
      if (!res) {
        emitDiagnostic({
          kind: "host_failover",
          mode: "relay",
          action: "host_leave",
          ok: false,
          errorCode: "NETWORK_ERROR",
          rttMs,
          requestId,
        });
        return false;
      }
      if (!res.ok) {
        emitDiagnostic({
          kind: "host_failover",
          mode: "relay",
          action: "host_leave",
          ok: false,
          httpStatus,
          ...(errorCode ? { errorCode } : {}),
          rttMs,
          requestId,
        });
        return false;
      }
      emitDiagnostic({
        kind: "host_failover",
        mode: "relay",
        action: "host_leave",
        ok: true,
        httpStatus,
        rttMs,
        requestId,
      });
      return true;
    },

    kickPeer(playerId: string, reason?: string, reasonCode?: KickReasonCode): void {
      playerReconnectTokens.delete(playerId);
      boundRoles.delete(playerId);
      reactionTimestampsByPlayer.delete(playerId);
      const kickMsg: Extract<HostToClientMessage, { type: "KICKED" }> = {
        type: "KICKED",
        playerId,
        reason,
      };
      if (reasonCode !== undefined) {
        kickMsg.reasonCode = reasonCode;
      }
      const peerConn = playerIdToConn.get(playerId);
      if (peerConn) {
        // Unbind immediately so subsequent packets are rejected and close doesn't emit disconnect
        playerIdToConn.delete(playerId);
        connToPlayerId.delete(peerConn);
        clearPeerRateLimitState(peerConn);
        safeSend(peerConn, kickMsg);
        scheduleTimer(() => {
          safeClose(peerConn);
        }, kickCloseDelayMs);
      }

      const localSender = localPlayerToSenderId.get(playerId);
      if (localSender) {
        localPlayerToSenderId.delete(playerId);
        senderIdToLocalPlayer.delete(localSender);
        postToLocalTab(localSender, kickMsg);
      }

      const removedPendingResume = pendingResumeRelaySenders.delete(playerId);
      const relaySender = relayPlayerToSender.get(playerId);
      if (relaySender) {
        relayPlayerToSender.delete(playerId);
        relaySenderToPlayer.delete(relaySender);
        clearRelaySenderLiveness(relaySender);
        syncRelayPollInterval();
        sendToRelaySender(relaySender, kickMsg);
      } else if (removedPendingResume) {
        syncRelayPollInterval();
      }
    },

    getDiagnostics(): readonly TransportDiagnosticEvent[] {
      return diagnostics.snapshot();
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      diagnostics.clear();
      latestRoom = null;
      latestSanitizer = null;
      batchBroadcastPending = false;
      batchRelayBroadcastPending = false;
      peerFallbackActive = false;
      isResumeMode = false;
      playerReconnectTokens.clear();
      boundRoles.clear();
      reactionTimestampsByPlayer.clear();
      clearAllTimers();
      closeRelayRoom(true);
      closeBroadcastChannel(true);
      closeAllConnections();
      destroyActivePeer();
      currentStatus = "idle";
    },
  };
}
