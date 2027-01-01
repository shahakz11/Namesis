import type {
  ClientToHostMessage,
  HostErrorCode,
  HostToClientMessage,
  PeerStatus,
  RoomState,
  SanitizedRoomState,
} from "@/types";
import { getOwnRecordValue, isValidClientMessage } from "@/types";
import type { HostMessageTransportContext } from "./hostMessageRouter";
import {
  createUniqueSenderId,
  DEFAULT_HOST_RECONNECT_BASE_DELAY_MS,
  DEFAULT_RELAY_CLIENT_TIMEOUT_MS,
  DEFAULT_RELAY_IDLE_POLL_INTERVAL_MS,
  DEFAULT_RELAY_LIVENESS_SWEEP_INTERVAL_MS,
  DEFAULT_RELAY_LOBBY_GRACE_MS,
  DEFAULT_RELAY_LOBBY_POLL_INTERVAL_MS,
  DEFAULT_RELAY_MAX_CONSECUTIVE_ERRORS,
  DEFAULT_RELAY_RECONNECTING_ERRORS,
  type FetchLike,
  MAX_HOST_RECONNECT_ATTEMPTS,
  postRelayJson,
  postRelayJsonWithTiming,
  type TransportFallbackReason,
} from "./protocol";
import { createRelayStreamController } from "./relayStream";
import {
  buildRelayPollFailedPayload,
  createRelayPollController,
  pruneAcknowledgedRelayIds,
  resolveBoundPlayerForSender,
  sanitizeDiagnosticCode,
  type TransportDiagnosticPayload,
  trackRelayMessageId,
  withOptionalAckIds,
} from "./transportHelpers";

type RoomSanitizer = (room: RoomState, peerPlayerId: string | null) => SanitizedRoomState;

const MAX_PENDING_RELAY_REACTIONS = 50;

export interface HostRelayChannelOptions {
  eagerPeerFallback?: boolean;
  relayIdlePollIntervalMs?: number;
  relayLobbyPollIntervalMs?: number;
  relayLobbyGraceMs?: number;
  relayClientTimeoutMs?: number;
  relayLivenessSweepIntervalMs?: number;
  relayReconnectingErrors?: number;
  relayMaxConsecutiveErrors?: number;
  relayMaxConcurrentSends?: number;
  maxRelayRehydrateAttempts?: number;
  relayRehydrateBaseDelayMs?: number;
}

interface HostRelayChannelDeps extends HostRelayChannelOptions {
  relayFetch: FetchLike | null;
  relayEndpoint: string;
  relayStreamEndpoint: string;
  relayPollIntervalMs: number;
  hasExplicitRelayPollInterval?: boolean;
  relayStreamHeartbeatPollIntervalMs: number;
  relayHiddenPollIntervalMs: number;
  maxHostReconnectAttempts?: number;
  hostReconnectBaseDelayMs?: number;
  isDisposed: () => boolean;
  getRoomCode: () => string;
  getStatus: () => PeerStatus;
  setStatus: (next: PeerStatus) => void;
  isPeerReady: () => boolean;
  hasActivePeer: () => boolean;
  getLatestRoom: () => RoomState | null;
  getLatestSanitizer: () => RoomSanitizer | null;
  setIsResumeMode: (value: boolean) => void;
  onRelayActivated: () => void;
  onFallbackToPeer: (reportFailure: boolean) => void;
  onFlushBroadcast: (room: RoomState, sanitize: RoomSanitizer) => void;
  tryRotateRoomCode: (meta: { httpStatus?: number; rttMs?: number }) => boolean;
  onTerminalRelayConflict: () => void;
  onRelayConflictRotated: () => void;
  onBatchStart?: () => void;
  onBatchEnd?: () => void;
  onClientMessage: (msg: ClientToHostMessage, senderId: string) => void;
  onPeerDisconnected: (playerId: string) => void;
  onHostSuperseded?: (hostEpoch?: number) => void;
  emitDiagnostic: (payload: TransportDiagnosticPayload) => void;
}

export function createHostRelayChannel(deps: HostRelayChannelDeps) {
  const eagerPeerFallback = deps.eagerPeerFallback ?? false;
  const relayIdlePollIntervalMs =
    deps.relayIdlePollIntervalMs ??
    (deps.hasExplicitRelayPollInterval
      ? deps.relayPollIntervalMs
      : DEFAULT_RELAY_IDLE_POLL_INTERVAL_MS);
  const relayLobbyPollIntervalMs =
    deps.relayLobbyPollIntervalMs ??
    Math.min(
      DEFAULT_RELAY_LOBBY_POLL_INTERVAL_MS,
      deps.relayPollIntervalMs,
      relayIdlePollIntervalMs,
    );
  const relayLobbyGraceMs = deps.relayLobbyGraceMs ?? DEFAULT_RELAY_LOBBY_GRACE_MS;
  const relayClientTimeoutMs = deps.relayClientTimeoutMs ?? DEFAULT_RELAY_CLIENT_TIMEOUT_MS;
  const relayLivenessSweepIntervalMs =
    deps.relayLivenessSweepIntervalMs ??
    Math.min(
      DEFAULT_RELAY_LIVENESS_SWEEP_INTERVAL_MS,
      Math.max(100, Math.floor(relayClientTimeoutMs / 4)),
    );
  const relayReconnectingErrors = deps.relayReconnectingErrors ?? DEFAULT_RELAY_RECONNECTING_ERRORS;
  const relayMaxConsecutiveErrors =
    deps.relayMaxConsecutiveErrors ?? DEFAULT_RELAY_MAX_CONSECUTIVE_ERRORS;
  const relayMaxConcurrentSends =
    typeof deps.relayMaxConcurrentSends === "number" &&
    Number.isFinite(deps.relayMaxConcurrentSends)
      ? Math.max(1, Math.floor(deps.relayMaxConcurrentSends))
      : 6;
  const maxRelayRehydrateAttempts =
    deps.maxRelayRehydrateAttempts ?? deps.maxHostReconnectAttempts ?? MAX_HOST_RECONNECT_ATTEMPTS;
  const relayRehydrateBaseDelayMs =
    deps.relayRehydrateBaseDelayMs ??
    deps.hostReconnectBaseDelayMs ??
    DEFAULT_HOST_RECONNECT_BASE_DELAY_MS;

  let relayActive = false;
  let relaySessionId = 0;
  let relayOpening = false;
  let relayHostToken = "";
  let relayLastInboxSeq = 0;
  const relayPoll = createRelayPollController();
  let relayPollIntervalActiveMs: number | null = null;
  let relayStreamActive = false;
  let relayLivenessTimer: ReturnType<typeof setInterval> | null = null;
  let relayBroadcastInFlight = false;
  let pendingRelayBroadcast: { room: RoomState; sanitize: RoomSanitizer } | null = null;
  let batchDepth = 0;
  let batchBroadcastPending = false;
  let batchRelayBroadcastPending = false;

  function runInBatch<T>(fn: () => T): T {
    const isOutermost = batchDepth === 0;
    batchDepth += 1;
    let notified = false;
    try {
      if (isOutermost && !deps.isDisposed()) {
        notified = true;
        deps.onBatchStart?.();
      }
      return fn();
    } finally {
      batchDepth = Math.max(0, batchDepth - 1);
      if (isOutermost) {
        const shouldBroadcast = batchBroadcastPending;
        batchBroadcastPending = false;
        try {
          if (!deps.isDisposed()) {
            const room = deps.getLatestRoom();
            const sanitize = deps.getLatestSanitizer();
            if (shouldBroadcast && room && sanitize) {
              batchRelayBroadcastPending = false;
              deps.onFlushBroadcast(room, sanitize);
            } else if (
              batchRelayBroadcastPending &&
              pendingRelayBroadcast &&
              !relayBroadcastInFlight &&
              isRelayBroadcastReady()
            ) {
              batchRelayBroadcastPending = false;
              void flushRelayBroadcastQueue();
            } else {
              batchRelayBroadcastPending = false;
            }
          }
        } finally {
          if (notified) deps.onBatchEnd?.();
        }
      }
    }
  }
  let relayReactionInFlight = false;
  let pendingRelayReactions: Array<Extract<HostToClientMessage, { type: "REACTION_BURST" }>> = [];
  let relayConsecutiveErrors = 0;
  let relayRehydrateAttempts = 0;
  let relayRehydrateTimer: ReturnType<typeof setTimeout> | null = null;
  let relayPendingAckIds: string[] = [];
  const relaySeenMessageIds = new Set<string>();
  const relaySenderToPlayer = new Map<string, string>();
  const relayPlayerToSender = new Map<string, string>();
  const pendingResumeRelaySenders = new Map<string, string>();
  const relaySenderLastSeen = new Map<string, number>();
  const relaySenderLastServerPresence = new Map<string, number>();

  const relaySendChains = new Map<string, Promise<void>>();
  let relaySendInFlight = 0;
  const relaySendWaiters: Array<() => void> = [];

  let relayLobbyGraceUntilMs: number | null = null;
  let relayLobbyGraceTimer: ReturnType<typeof setTimeout> | null = null;

  function clearRelayRehydrateTimer(): void {
    if (relayRehydrateTimer !== null) {
      clearTimeout(relayRehydrateTimer);
      relayRehydrateTimer = null;
    }
  }

  function clearRelayLobbyGraceTimer(): void {
    if (relayLobbyGraceTimer !== null) {
      clearTimeout(relayLobbyGraceTimer);
      relayLobbyGraceTimer = null;
    }
  }

  function wakeNextRelaySendWaiter(): void {
    if (relaySendInFlight < relayMaxConcurrentSends) {
      const nextWaiter = relaySendWaiters.shift();
      if (nextWaiter) {
        nextWaiter();
      }
    }
  }

  async function acquireRelaySendSlot(sessionId: number): Promise<boolean> {
    if (deps.isDisposed() || sessionId !== relaySessionId) {
      return false;
    }
    while (relaySendInFlight >= relayMaxConcurrentSends) {
      await new Promise<void>((resolve) => {
        relaySendWaiters.push(resolve);
      });
      if (deps.isDisposed() || sessionId !== relaySessionId) {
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
    if (deps.isDisposed() || !relayActive || relayClientTimeoutMs <= 0) return;
    const now = Date.now();
    const expired: Array<{ senderId: string; playerId: string }> = [];

    for (const [senderId, playerId] of relaySenderToPlayer.entries()) {
      const lastSeen = relaySenderLastSeen.get(senderId);
      if (lastSeen !== undefined && now - lastSeen >= relayClientTimeoutMs) {
        expired.push({ senderId, playerId });
      }
    }

    if (expired.length === 0) return;

    runInBatch(() => {
      for (const { senderId, playerId } of expired) {
        relaySenderToPlayer.delete(senderId);
        clearRelaySenderLiveness(senderId);
        if (relayPlayerToSender.get(playerId) === senderId) {
          relayPlayerToSender.delete(playerId);
          if (!deps.isDisposed()) {
            deps.onPeerDisconnected(playerId);
          }
        }
      }
      syncPollInterval();
    });
  }

  function startRelayLivenessSweeper(): void {
    stopRelayLivenessSweeper();
    if (relayClientTimeoutMs <= 0 || relayLivenessSweepIntervalMs <= 0) return;
    relayLivenessTimer = setInterval(() => {
      sweepExpiredRelaySenders();
    }, relayLivenessSweepIntervalMs);
  }

  function sendToSender(targetSenderId: string, payload: HostToClientMessage): void {
    const code = deps.getRoomCode();
    if (deps.isDisposed() || !relayActive || !code || !relayHostToken) return;
    const hostToken = relayHostToken;
    const sessionId = relaySessionId;
    const prev = relaySendChains.get(targetSenderId) ?? Promise.resolve();
    const next: Promise<void> = prev
      .then(async () => {
        const acquired = await acquireRelaySendSlot(sessionId);
        if (!acquired) return;
        try {
          const { response, rttMs, httpStatus, requestId, errorCode } =
            await postRelayJsonWithTiming(deps.relayFetch, deps.relayEndpoint, {
              action: "host_send",
              code,
              hostToken,
              targetSenderId,
              payload,
            });
          if (deps.isDisposed() || sessionId !== relaySessionId) return;
          if (response) {
            deps.emitDiagnostic({
              kind: "relay_rtt",
              mode: "relay",
              action: "host_send",
              rttMs,
              ok: response.ok,
              httpStatus,
            });
          }
          if (!response) {
            deps.emitDiagnostic({
              kind: "relay_write_failed",
              mode: "relay",
              action: "host_send",
              errorCode: "NETWORK_ERROR",
              rttMs,
              requestId,
            });
          } else if (!response.ok) {
            deps.emitDiagnostic({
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
    if (
      deps.isDisposed() ||
      !relayActive ||
      relayLobbyGraceMs <= 0 ||
      relayLobbyPollIntervalMs <= 0
    ) {
      relayLobbyGraceUntilMs = null;
      return;
    }
    relayLobbyGraceUntilMs = Date.now() + relayLobbyGraceMs;
    relayLobbyGraceTimer = setTimeout(() => {
      relayLobbyGraceTimer = null;
      if (deps.isDisposed() || !relayActive) return;
      syncPollInterval();
    }, relayLobbyGraceMs);
  }

  function hasRelayTargets(): boolean {
    return relayPlayerToSender.size > 0 || pendingResumeRelaySenders.size > 0;
  }

  function getDesiredRelayPollIntervalMs(): number {
    if (deps.relayPollIntervalMs <= 0) return 0;
    if (relayStreamActive) {
      return deps.relayStreamHeartbeatPollIntervalMs;
    }
    const latestRoom = deps.getLatestRoom();
    if (hasRelayTargets()) {
      if (latestRoom?.phase === "lobby" && isRelayLobbyGraceActive()) {
        return relayLobbyPollIntervalMs;
      }
      return deps.relayPollIntervalMs;
    }
    const isOpenLobby = latestRoom === null || latestRoom.phase === "lobby";
    if (isOpenLobby && isRelayLobbyGraceActive()) {
      return relayLobbyPollIntervalMs;
    }
    return relayIdlePollIntervalMs;
  }

  function stopRelayPolling(): void {
    clearRelayLobbyGraceTimer();
    relayLobbyGraceUntilMs = null;
    relayStream.stop();
    relayStreamActive = false;
    relayPoll.stop();
    relayPollIntervalActiveMs = null;
    stopRelayLivenessSweeper();
  }

  function syncPollInterval(): void {
    if (deps.isDisposed() || !relayActive) {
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
      ? Math.max(deps.relayHiddenPollIntervalMs, desired)
      : deps.relayHiddenPollIntervalMs;
    relayPoll.start(pollRelayInbox, desired, false, hiddenIntervalMs);
  }

  function isRelayBroadcastReady(): boolean {
    return (
      !deps.isDisposed() &&
      relayActive &&
      Boolean(deps.getRoomCode()) &&
      Boolean(relayHostToken) &&
      hasRelayTargets()
    );
  }

  function enqueueBroadcast(room: RoomState, sanitize: RoomSanitizer): void {
    if (!isRelayBroadcastReady()) return;
    pendingRelayBroadcast = { room, sanitize };
    if (batchDepth > 0) {
      batchRelayBroadcastPending = true;
      return;
    }
    if (relayBroadcastInFlight) return;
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

        const targetCode = deps.getRoomCode();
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
        } = await postRelayJsonWithTiming(deps.relayFetch, deps.relayEndpoint, {
          action: "host_broadcast",
          code: targetCode,
          hostToken: targetToken,
          serverNow: Date.now(),
          baseRoom,
          playerCurrentSubmissions,
          senderToPlayerId,
        });
        if (deps.isDisposed() || sessionId !== relaySessionId) {
          return;
        }
        if (broadcastRes) {
          deps.emitDiagnostic({
            kind: "relay_rtt",
            mode: "relay",
            action: "host_broadcast",
            rttMs,
            ok: broadcastRes.ok,
            httpStatus,
          });
        }
        if (!broadcastRes) {
          deps.emitDiagnostic({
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
          deps.emitDiagnostic({
            kind: "relay_write_failed",
            mode: "relay",
            action: "host_broadcast",
            httpStatus: 403,
            ...(resolvedErrorCode ? { errorCode: resolvedErrorCode } : {}),
            rttMs,
            requestId,
          });
        } else if (!broadcastRes.ok) {
          deps.emitDiagnostic({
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

  function enqueueReaction(msg: Extract<HostToClientMessage, { type: "REACTION_BURST" }>): void {
    if (
      deps.isDisposed() ||
      !relayActive ||
      !deps.getRoomCode() ||
      !relayHostToken ||
      relayPlayerToSender.size === 0
    ) {
      return;
    }
    pendingRelayReactions.push(msg);
    if (pendingRelayReactions.length > MAX_PENDING_RELAY_REACTIONS) {
      pendingRelayReactions.splice(0, pendingRelayReactions.length - MAX_PENDING_RELAY_REACTIONS);
    }
    if (relayReactionInFlight) return;
    void flushRelayReactionQueue();
  }

  async function flushRelayReactionQueue(): Promise<void> {
    if (relayReactionInFlight) return;
    relayReactionInFlight = true;
    const sessionId = relaySessionId;
    try {
      while (
        pendingRelayReactions.length > 0 &&
        !deps.isDisposed() &&
        relayActive &&
        sessionId === relaySessionId &&
        deps.getRoomCode() &&
        relayHostToken &&
        relayPlayerToSender.size > 0
      ) {
        const batch = pendingRelayReactions.splice(0, MAX_PENDING_RELAY_REACTIONS);
        const targetCode = deps.getRoomCode();
        const targetToken = relayHostToken;

        const {
          response: reactionRes,
          rttMs,
          httpStatus,
          requestId,
          errorCode,
        } = await postRelayJsonWithTiming(deps.relayFetch, deps.relayEndpoint, {
          action: "host_broadcast_reaction",
          code: targetCode,
          hostToken: targetToken,
          reactions: batch,
        });
        if (deps.isDisposed() || sessionId !== relaySessionId) {
          return;
        }
        if (reactionRes) {
          deps.emitDiagnostic({
            kind: "relay_rtt",
            mode: "relay",
            action: "host_broadcast_reaction",
            rttMs,
            ok: reactionRes.ok,
            httpStatus,
          });
        }
        if (!reactionRes) {
          deps.emitDiagnostic({
            kind: "relay_write_failed",
            mode: "relay",
            action: "host_broadcast_reaction",
            errorCode: "NETWORK_ERROR",
            rttMs,
            requestId,
          });
        } else if (!reactionRes.ok) {
          deps.emitDiagnostic({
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
          !deps.isDisposed() &&
          relayActive &&
          deps.getRoomCode() &&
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
          sendToSender(item.senderId, {
            type: "ERROR",
            code: "INVALID_MESSAGE" satisfies HostErrorCode,
            message: "Invalid message",
          });
          continue;
        }
        deps.onClientMessage(item.payload, item.senderId);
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
    const latestRoom = deps.getLatestRoom();
    const latestSanitizer = deps.getLatestSanitizer();
    if (!latestRoom || !latestSanitizer) return;
    enqueueBroadcast(latestRoom, latestSanitizer);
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

  function handleHostSuperseded(
    hostEpoch?: number,
    meta?: { httpStatus?: number; rttMs?: number; requestId?: string },
  ): void {
    if (deps.isDisposed() || !relayActive) return;
    deps.emitDiagnostic({
      kind: "offline",
      mode: "relay",
      reason: "host_superseded",
      httpStatus: meta?.httpStatus ?? 403,
      errorCode: "HOST_SUPERSEDED",
      rttMs: meta?.rttMs,
      requestId: meta?.requestId,
    });
    resetRelaySessionState(true);
    deps.setStatus("offline");
    deps.onHostSuperseded?.(hostEpoch);
  }

  function scheduleRelayRehydration(meta?: {
    httpStatus?: number;
    errorCode?: string;
    rttMs?: number;
    requestId?: string;
  }): void {
    const currentCode = deps.getRoomCode();
    if (deps.isDisposed() || !currentCode || !relayHostToken) return;
    const rehydrateCode = currentCode;
    const rehydrateToken = relayHostToken;

    for (const [playerId, senderId] of relayPlayerToSender.entries()) {
      pendingResumeRelaySenders.set(playerId, senderId);
    }

    relayActive = false;
    relayOpening = false;
    relayConsecutiveErrors = 0;
    stopRelayPolling();
    clearRelayRehydrateTimer();

    if (relayRehydrateAttempts >= maxRelayRehydrateAttempts) {
      if (!deps.isPeerReady()) {
        deps.emitDiagnostic({
          kind: "offline",
          mode: "relay",
          reason: "relay_room_not_found",
          httpStatus: meta?.httpStatus ?? 404,
          errorCode: meta?.errorCode ?? "ROOM_NOT_FOUND",
          rttMs: meta?.rttMs,
          requestId: meta?.requestId,
        });
        deps.setStatus("offline");
      }
      return;
    }

    relayRehydrateAttempts += 1;
    const delayMs = relayRehydrateBaseDelayMs * 2 ** (relayRehydrateAttempts - 1);
    deps.emitDiagnostic({
      kind: "reconnect_attempt",
      mode: "relay",
      attempt: relayRehydrateAttempts,
      maxAttempts: maxRelayRehydrateAttempts,
      delayMs,
    });
    if (!deps.isPeerReady() && deps.getStatus() !== "reconnecting") {
      deps.setStatus("reconnecting");
    }

    relayRehydrateTimer = setTimeout(() => {
      relayRehydrateTimer = null;
      if (
        deps.isDisposed() ||
        deps.getRoomCode() !== rehydrateCode ||
        relayHostToken !== rehydrateToken
      ) {
        return;
      }
      deps.setIsResumeMode(true);
      openRoom(rehydrateToken, { reportFailure: true, isRehydration: true });
    }, delayMs);
  }

  function handleRelayPollFailure(
    terminalStatus?: 403 | 404 | 410,
    meta?: { httpStatus?: number; errorCode?: string; rttMs?: number; requestId?: string },
  ): void {
    if (deps.isDisposed()) return;
    if (terminalStatus === 404) {
      const nextConsecutive = relayConsecutiveErrors + 1;
      deps.emitDiagnostic(buildRelayPollFailedPayload(nextConsecutive, meta, 404));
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
      const pollTerminalStatus =
        terminalStatus === 403 && !deps.isPeerReady() ? "error" : undefined;
      deps.emitDiagnostic(
        buildRelayPollFailedPayload(nextConsecutive, meta, terminalStatus, pollTerminalStatus),
      );
      relayActive = false;
      relayConsecutiveErrors = 0;
      clearRelayRehydrateTimer();
      stopRelayPolling();
      if (!deps.isPeerReady()) {
        if (terminalStatus === 410) {
          deps.emitDiagnostic({
            kind: "offline",
            mode: "relay",
            reason: "room_closed",
            httpStatus: 410,
            errorCode: meta?.errorCode ?? "ROOM_CLOSED",
            rttMs: meta?.rttMs,
            requestId: meta?.requestId,
          });
        }
        deps.setStatus(terminalStatus === 403 ? "error" : "offline");
      }
      return;
    }

    relayConsecutiveErrors += 1;
    deps.emitDiagnostic(buildRelayPollFailedPayload(relayConsecutiveErrors, meta));
    if (!deps.isPeerReady()) {
      if (relayConsecutiveErrors >= relayMaxConsecutiveErrors) {
        if (deps.getStatus() !== "offline") {
          deps.emitDiagnostic({
            kind: "offline",
            mode: "relay",
            reason: "relay_poll_failed",
            httpStatus: meta?.httpStatus,
            errorCode: meta?.errorCode,
            rttMs: meta?.rttMs,
            requestId: meta?.requestId,
          });
          deps.setStatus("offline");
        }
      } else if (relayConsecutiveErrors >= relayReconnectingErrors) {
        if (deps.getStatus() !== "reconnecting") {
          deps.setStatus("reconnecting");
        }
      }
    }
  }

  const relayStream = createRelayStreamController({
    fetchFn: deps.relayFetch,
    endpoint: deps.relayStreamEndpoint,
    getRequestBody: () => {
      const currentCode = deps.getRoomCode();
      if (deps.isDisposed() || !relayActive || !currentCode || !relayHostToken) return null;
      return {
        role: "host",
        code: currentCode,
        hostToken: relayHostToken,
        afterSeq: relayLastInboxSeq,
      };
    },
    onOpen: () => {
      if (deps.isDisposed() || !relayActive) return;
      relayStreamActive = true;
      relayConsecutiveErrors = 0;
      if (deps.getStatus() !== "ready") {
        deps.setStatus("ready");
      }
      syncPollInterval();
    },
    onClose: () => {
      if (!relayStreamActive) return;
      relayStreamActive = false;
      if (!deps.isDisposed() && relayActive) {
        syncPollInterval();
      }
    },
    onEvent: (eventName, rawData) => {
      if (deps.isDisposed() || !relayActive || !rawData || typeof rawData !== "object") return;
      const data = rawData as Record<string, unknown>;
      switch (eventName) {
        case "inbox": {
          relayConsecutiveErrors = 0;
          if (deps.getStatus() !== "ready") {
            deps.setStatus("ready");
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
      if (deps.isDisposed() || !relayActive) return;
      if (err.status === 403 && err.error === "HOST_SUPERSEDED") {
        handleHostSuperseded(err.hostEpoch, { httpStatus: 403 });
      } else if (err.status === 403 || err.status === 404 || err.status === 410) {
        handleRelayPollFailure(err.status, { httpStatus: err.status, errorCode: err.error });
      }
    },
  });

  async function pollRelayInbox(): Promise<void> {
    const pollCode = deps.getRoomCode();
    if (deps.isDisposed() || !relayActive || relayPoll.isInFlight || !pollCode || !relayHostToken) {
      return;
    }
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
        } = await postRelayJsonWithTiming(deps.relayFetch, deps.relayEndpoint, {
          action: "host_poll",
          code: pollCode,
          hostToken: pollToken,
          afterSeq: relayLastInboxSeq,
          ackIds: ackBatch.length > 0 ? ackBatch : undefined,
        });
        pollRequestId = requestId;
        if (
          deps.isDisposed() ||
          pollCode !== deps.getRoomCode() ||
          pollToken !== relayHostToken ||
          !relayActive
        ) {
          return;
        }
        if (!res) {
          handleRelayPollFailure(undefined, { rttMs, errorCode: "NETWORK_ERROR", requestId });
          return;
        }
        deps.emitDiagnostic({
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
        if (
          deps.isDisposed() ||
          pollCode !== deps.getRoomCode() ||
          pollToken !== relayHostToken ||
          !relayActive
        ) {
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
        if (deps.getStatus() !== "ready") {
          deps.setStatus("ready");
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
        if (
          !deps.isDisposed() &&
          pollCode === deps.getRoomCode() &&
          pollToken === relayHostToken &&
          relayActive
        ) {
          handleRelayPollFailure(undefined, {
            errorCode: "POLL_EXCEPTION",
            requestId: pollRequestId,
          });
        }
      }
    });
  }

  function openRoom(
    persistedToken?: string,
    options: { reportFailure?: boolean; isRehydration?: boolean } = {},
  ): void {
    const sessionId = resetRelaySessionState(false);
    const targetCode = deps.getRoomCode();
    if (!deps.relayFetch || !targetCode) return;

    const trimmedPersisted = typeof persistedToken === "string" ? persistedToken.trim() : "";
    const resumingExisting = trimmedPersisted.length > 0;
    const token = resumingExisting ? trimmedPersisted : `host_${createUniqueSenderId()}`;
    relayHostToken = token;
    relayOpening = true;

    const isStaleSession = (): boolean =>
      deps.isDisposed() ||
      sessionId !== relaySessionId ||
      deps.getRoomCode() !== targetCode ||
      relayHostToken !== token;

    const canFallbackToPeer = (): boolean =>
      !resumingExisting && !eagerPeerFallback && !deps.hasActivePeer();

    const fallbackToPeer = (
      reason: TransportFallbackReason,
      meta?: { httpStatus?: number; rttMs?: number; requestId?: string },
    ): void => {
      if (isStaleSession()) return;
      deps.emitDiagnostic({
        kind: "fallback_to_peer",
        mode: "relay",
        reason,
        httpStatus: meta?.httpStatus,
        rttMs: meta?.rttMs,
        requestId: meta?.requestId,
      });
      relayHostToken = "";
      relayOpening = false;
      deps.onFallbackToPeer(Boolean(options.reportFailure));
    };

    const reportRelayOpenFailure = (
      status: "offline" | "error" = "offline",
      meta?: { httpStatus?: number; errorCode?: string; rttMs?: number; requestId?: string },
      terminal = false,
    ): void => {
      if (isStaleSession()) return;
      const safeErrorCode = meta?.errorCode ? sanitizeDiagnosticCode(meta.errorCode) : undefined;
      deps.emitDiagnostic({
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
      if (!options.reportFailure && (eagerPeerFallback || deps.hasActivePeer())) return;
      if (!deps.isPeerReady() && !relayActive) {
        if (status === "offline") {
          deps.emitDiagnostic({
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
        deps.setStatus(status);
      }
    };

    const activateRelay = (
      initialMessages?: Array<{ id?: string; seq: number; senderId: string; payload: unknown }>,
      initialPresence?: Record<string, number>,
    ): void => {
      runInBatch(() => {
        relayOpening = false;
        deps.onRelayActivated();
        relayActive = true;
        relayConsecutiveErrors = 0;
        deps.setStatus("ready");
        const now = Date.now();
        if (initialMessages && initialMessages.length > 0) {
          processRelayInboxMessages(initialMessages, now);
        }
        if (initialPresence) {
          processRelayPresence(initialPresence, now);
        }
        const latestRoom = deps.getLatestRoom();
        if (latestRoom === null || latestRoom.phase === "lobby") {
          armRelayLobbyGraceWindow();
        }
        publishLatestRoomToRelay();
        syncPollInterval();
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
          } = await postRelayJsonWithTiming(deps.relayFetch, deps.relayEndpoint, {
            action: "host_poll",
            code: targetCode,
            hostToken: token,
            afterSeq: 0,
          });
          if (isStaleSession()) return;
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
            deps.emitDiagnostic({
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

          if (pollRes.status !== 404 && pollData?.error !== "ROOM_NOT_FOUND") {
            if (pollRes.status === 403 && pollData?.error === "HOST_SUPERSEDED") {
              deps.emitDiagnostic({
                kind: "offline",
                mode: "relay",
                reason: "host_superseded",
                httpStatus: pollHttpStatus ?? 403,
                errorCode: "HOST_SUPERSEDED",
                rttMs: pollRttMs,
                requestId: pollRequestId,
              });
              resetRelaySessionState(true);
              deps.setStatus("offline");
              deps.onHostSuperseded?.(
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
        } = await postRelayJsonWithTiming(deps.relayFetch, deps.relayEndpoint, {
          action: "host_open",
          code: targetCode,
          hostToken: token,
        });
        if (isStaleSession()) return;
        if (!res) {
          if (canFallbackToPeer()) {
            fallbackToPeer("relay_network_error", { rttMs, requestId });
          } else {
            reportRelayOpenFailure("offline", { rttMs, errorCode: "NETWORK_ERROR", requestId });
          }
          return;
        }
        if (res.status === 409) {
          if (!options.isRehydration && deps.tryRotateRoomCode({ httpStatus, rttMs })) {
            deps.setIsResumeMode(false);
            openRoom();
            deps.onRelayConflictRotated();
          } else if (!deps.isPeerReady()) {
            clearRelayRehydrateTimer();
            deps.emitDiagnostic({
              kind: "relay_open_failed",
              mode: "relay",
              httpStatus: 409,
              errorCode: "ROOM_CONFLICT",
              rttMs,
              requestId,
              terminalStatus: "error",
            });
            deps.onTerminalRelayConflict();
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
            deps.emitDiagnostic({
              kind: "offline",
              mode: "relay",
              reason: "host_superseded",
              httpStatus: httpStatus ?? 403,
              errorCode: "HOST_SUPERSEDED",
              rttMs,
              requestId,
            });
            resetRelaySessionState(true);
            deps.setStatus("offline");
            deps.onHostSuperseded?.(parsedHostEpoch);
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

        deps.emitDiagnostic({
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

  function closeRoom(notifyServer: boolean): void {
    const wasActive = relayActive;
    const oldCode = deps.getRoomCode();
    const oldToken = relayHostToken;
    resetRelaySessionState(true);

    if (notifyServer && wasActive && oldCode && oldToken) {
      void postRelayJson(deps.relayFetch, deps.relayEndpoint, {
        action: "host_close",
        code: oldCode,
        hostToken: oldToken,
      });
    }
  }

  async function transferHost(targetPlayerId: string): Promise<boolean> {
    const targetCode = deps.getRoomCode();
    if (deps.isDisposed() || !relayActive || !targetCode || !relayHostToken) {
      return false;
    }
    const transferPayload = withOptionalAckIds(
      { action: "host_transfer", code: targetCode, hostToken: relayHostToken, targetPlayerId },
      relayPendingAckIds,
    );
    const {
      response: res,
      rttMs,
      httpStatus,
      requestId,
      errorCode,
    } = await postRelayJsonWithTiming(deps.relayFetch, deps.relayEndpoint, transferPayload);
    if (res) {
      deps.emitDiagnostic({
        kind: "relay_rtt",
        mode: "relay",
        action: "host_transfer",
        rttMs,
        ok: res.ok,
        httpStatus,
      });
    }
    if (!res) {
      deps.emitDiagnostic({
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
      deps.emitDiagnostic({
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
        deps.emitDiagnostic({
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
      deps.emitDiagnostic({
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
    deps.emitDiagnostic({
      kind: "host_failover",
      mode: "relay",
      action: "host_transfer",
      ok: true,
      httpStatus,
      rttMs,
      requestId,
    });
    resetRelaySessionState(true);
    return true;
  }

  async function leaveRoom(options?: { handoff?: boolean }): Promise<boolean> {
    const targetCode = deps.getRoomCode();
    if (deps.isDisposed()) return false;
    if (!options?.handoff || !relayActive || !targetCode || !relayHostToken) {
      return false;
    }
    const leavePayload = withOptionalAckIds(
      { action: "host_leave", code: targetCode, hostToken: relayHostToken },
      relayPendingAckIds,
    );
    resetRelaySessionState(true);
    const {
      response: res,
      rttMs,
      httpStatus,
      requestId,
      errorCode,
    } = await postRelayJsonWithTiming(deps.relayFetch, deps.relayEndpoint, leavePayload);
    if (res) {
      deps.emitDiagnostic({
        kind: "relay_rtt",
        mode: "relay",
        action: "host_leave",
        rttMs,
        ok: res.ok,
        httpStatus,
      });
    }
    if (!res) {
      deps.emitDiagnostic({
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
      deps.emitDiagnostic({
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
    deps.emitDiagnostic({
      kind: "host_failover",
      mode: "relay",
      action: "host_leave",
      ok: true,
      httpStatus,
      rttMs,
      requestId,
    });
    return true;
  }

  function bindPlayer(playerId: string, senderId: string): boolean {
    pendingResumeRelaySenders.delete(playerId);
    const wasRelayEmpty = relayPlayerToSender.size === 0;
    const oldSender = relayPlayerToSender.get(playerId);
    if (oldSender && oldSender !== senderId) {
      relaySenderToPlayer.delete(oldSender);
      relayPlayerToSender.delete(playerId);
      clearRelaySenderLiveness(oldSender);
    }
    relaySenderToPlayer.set(senderId, playerId);
    relayPlayerToSender.set(playerId, senderId);
    const firstRelayPlayerJoined = wasRelayEmpty && relayPlayerToSender.size > 0;
    touchRelaySenderActivity(senderId);
    syncPollInterval();
    return firstRelayPlayerJoined;
  }

  function unbindPlayer(playerId: string): void {
    pendingResumeRelaySenders.delete(playerId);
    const existing = relayPlayerToSender.get(playerId);
    if (existing === undefined) return;
    relayPlayerToSender.delete(playerId);
    if (relaySenderToPlayer.get(existing) === playerId) {
      relaySenderToPlayer.delete(existing);
    }
    clearRelaySenderLiveness(existing);
  }

  return {
    get isActive(): boolean {
      return relayActive;
    },
    get isOpening(): boolean {
      return relayOpening;
    },
    get hostToken(): string {
      return relayHostToken;
    },
    get pendingSendQueueCount(): number {
      return relaySendChains.size;
    },
    get hasFetch(): boolean {
      return Boolean(deps.relayFetch);
    },

    openRoom,
    closeRoom,
    sendToSender,
    enqueueBroadcast,
    enqueueReaction,
    syncPollInterval,
    bindPlayer,
    unbindPlayer,
    transferHost,
    leaveRoom,
    clearRelayRehydrateTimer,

    deferBroadcastIfBatching(): boolean {
      if (batchDepth > 0) {
        batchBroadcastPending = true;
        return true;
      }
      return false;
    },

    onRoomPhaseChanged(
      previousPhase: RoomState["phase"] | null,
      nextPhase: RoomState["phase"],
    ): void {
      if (previousPhase === nextPhase) return;
      if (nextPhase === "lobby" && previousPhase !== null) {
        armRelayLobbyGraceWindow();
      } else if (nextPhase !== "lobby") {
        clearRelayLobbyGraceTimer();
        relayLobbyGraceUntilMs = null;
      }
      syncPollInterval();
    },

    getPlayerSendersSnapshot(): Record<string, string> {
      const snapshot: Record<string, string> = {};
      for (const [playerId, senderId] of pendingResumeRelaySenders.entries()) {
        snapshot[playerId] = senderId;
      }
      for (const [playerId, senderId] of relayPlayerToSender.entries()) {
        snapshot[playerId] = senderId;
      }
      return snapshot;
    },

    seedPendingResumeSenders(senders?: Record<string, string>): void {
      pendingResumeRelaySenders.clear();
      if (!senders) return;
      for (const [playerId, senderId] of Object.entries(senders)) {
        if (
          typeof playerId === "string" &&
          playerId.trim().length > 0 &&
          typeof senderId === "string" &&
          senderId.trim().length > 0
        ) {
          pendingResumeRelaySenders.set(playerId.trim(), senderId.trim());
        }
      }
    },

    preserveActiveSendersForResume(): void {
      for (const [playerId, senderId] of relayPlayerToSender.entries()) {
        pendingResumeRelaySenders.set(playerId, senderId);
      }
    },

    getPlayerForSender(senderId: string): string | undefined {
      return resolveBoundPlayerForSender(relaySenderToPlayer, pendingResumeRelaySenders, senderId);
    },

    getSenderForPlayer(playerId: string): string | undefined {
      return relayPlayerToSender.get(playerId);
    },

    getBoundPlayerIds(): IterableIterator<string> {
      return relayPlayerToSender.keys();
    },

    unbindSender(senderId: string, playerId: string): void {
      relaySenderToPlayer.delete(senderId);
      clearRelaySenderLiveness(senderId);
      if (relayPlayerToSender.get(playerId) === senderId) {
        relayPlayerToSender.delete(playerId);
      }
      pendingResumeRelaySenders.delete(playerId);
      syncPollInterval();
    },

    createMessageContext(
      senderId: string,
      helpers: {
        isHijackingPlayer: (playerId: string) => boolean;
        onBeforeBind: (playerId: string) => void;
      },
    ): HostMessageTransportContext {
      let firstRelayPlayerJoined = false;
      return {
        sendReply: (reply) => sendToSender(senderId, reply),
        getBoundPlayerId: () =>
          resolveBoundPlayerForSender(relaySenderToPlayer, pendingResumeRelaySenders, senderId),
        isHijackingPlayer: helpers.isHijackingPlayer,
        bindPlayer: (playerId) => {
          helpers.onBeforeBind(playerId);
          firstRelayPlayerJoined = bindPlayer(playerId, senderId);
        },
        afterJoinAccepted: () => {
          const room = deps.getLatestRoom();
          const sanitize = deps.getLatestSanitizer();
          if (firstRelayPlayerJoined && room && sanitize) {
            enqueueBroadcast(room, sanitize);
          }
        },
        unbindLeavingPlayer: (playerId) => {
          relaySenderToPlayer.delete(senderId);
          clearRelaySenderLiveness(senderId);
          if (relayPlayerToSender.get(playerId) === senderId) {
            relayPlayerToSender.delete(playerId);
          }
          pendingResumeRelaySenders.delete(playerId);
          syncPollInterval();
        },
      };
    },

    kickPlayer(playerId: string, kickMsg: Extract<HostToClientMessage, { type: "KICKED" }>): void {
      const removedPendingResume = pendingResumeRelaySenders.delete(playerId);
      const relaySender = relayPlayerToSender.get(playerId);
      if (relaySender) {
        relayPlayerToSender.delete(playerId);
        relaySenderToPlayer.delete(relaySender);
        clearRelaySenderLiveness(relaySender);
        syncPollInterval();
        sendToSender(relaySender, kickMsg);
      } else if (removedPendingResume) {
        syncPollInterval();
      }
    },

    resetCountersForReconnect(): void {
      relayConsecutiveErrors = 0;
      relayRehydrateAttempts = 0;
    },

    clearTimers(): void {
      clearRelayLobbyGraceTimer();
      clearRelayRehydrateTimer();
    },

    dispose(): void {
      clearRelayLobbyGraceTimer();
      clearRelayRehydrateTimer();
      closeRoom(true);
    },
  };
}
