import type { HostToClientMessage, RoomState } from "@/types";
import { getOwnRecordValue } from "@/types";
import { postRelayJsonWithTiming } from "../protocol";
import { sanitizeDiagnosticCode } from "../transportHelpers";
import type {
  HostRelayChannelDeps,
  HostRelayConfig,
  HostRelayState,
  RelayHttpMeta,
  RoomSanitizer,
} from "./types";

const MAX_PENDING_RELAY_REACTIONS = 50;

interface HostRelayOutboundCallbacks {
  hasRelayTargets: () => boolean;
  onHostSuperseded: (hostEpoch?: number, meta?: RelayHttpMeta) => void;
}

export function createHostRelayOutbound(
  deps: HostRelayChannelDeps,
  config: HostRelayConfig,
  state: HostRelayState,
  callbacks: HostRelayOutboundCallbacks,
) {
  let relayBroadcastInFlight = false;
  let pendingRelayBroadcast: { room: RoomState; sanitize: RoomSanitizer } | null = null;
  let batchDepth = 0;
  let batchBroadcastPending = false;
  let batchRelayBroadcastPending = false;
  let relayReactionInFlight = false;
  let pendingRelayReactions: Array<Extract<HostToClientMessage, { type: "REACTION_BURST" }>> = [];
  const relaySendChains = new Map<string, Promise<void>>();
  let relaySendInFlight = 0;
  const relaySendWaiters: Array<() => void> = [];

  function wakeNextRelaySendWaiter(): void {
    if (relaySendInFlight < config.relayMaxConcurrentSends) {
      const nextWaiter = relaySendWaiters.shift();
      if (nextWaiter) {
        nextWaiter();
      }
    }
  }

  async function acquireRelaySendSlot(sessionId: number): Promise<boolean> {
    if (deps.isDisposed() || sessionId !== state.relaySessionId) {
      return false;
    }
    while (relaySendInFlight >= config.relayMaxConcurrentSends) {
      await new Promise<void>((resolve) => {
        relaySendWaiters.push(resolve);
      });
      if (deps.isDisposed() || sessionId !== state.relaySessionId) {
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

  function isRelayBroadcastReady(): boolean {
    return (
      !deps.isDisposed() &&
      state.relayActive &&
      Boolean(deps.getRoomCode()) &&
      Boolean(state.relayHostToken) &&
      callbacks.hasRelayTargets()
    );
  }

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

  function deferBroadcastIfBatching(): boolean {
    if (batchDepth > 0) {
      batchBroadcastPending = true;
      return true;
    }
    return false;
  }

  function sendToSender(targetSenderId: string, payload: HostToClientMessage): void {
    const code = deps.getRoomCode();
    if (deps.isDisposed() || !state.relayActive || !code || !state.relayHostToken) return;
    const hostToken = state.relayHostToken;
    const sessionId = state.relaySessionId;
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
          if (deps.isDisposed() || sessionId !== state.relaySessionId) return;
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
    const sessionId = state.relaySessionId;
    try {
      while (
        pendingRelayBroadcast &&
        sessionId === state.relaySessionId &&
        isRelayBroadcastReady()
      ) {
        const next = pendingRelayBroadcast;
        pendingRelayBroadcast = null;

        const targetCode = deps.getRoomCode();
        const targetToken = state.relayHostToken;
        const baseRoom = next.sanitize(next.room, null);
        const isSecretPhase =
          next.room.phase === "countdown" ||
          next.room.phase === "input" ||
          next.room.phase === "finalizing";
        const playerCurrentSubmissions = isSecretPhase
          ? { ...(next.room.submissions[next.room.round] ?? {}) }
          : {};
        const senderToPlayerId: Record<string, string> = {};
        for (const [playerId, senderId] of state.relayPlayerToSender.entries()) {
          senderToPlayerId[senderId] = playerId;
        }
        for (const [playerId, senderId] of state.pendingResumeRelaySenders.entries()) {
          if (state.relayPlayerToSender.has(playerId)) continue;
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
        if (deps.isDisposed() || sessionId !== state.relaySessionId) {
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
              callbacks.onHostSuperseded(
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
      if (sessionId === state.relaySessionId) {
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
      !state.relayActive ||
      !deps.getRoomCode() ||
      !state.relayHostToken ||
      state.relayPlayerToSender.size === 0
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
    const sessionId = state.relaySessionId;
    try {
      while (
        pendingRelayReactions.length > 0 &&
        !deps.isDisposed() &&
        state.relayActive &&
        sessionId === state.relaySessionId &&
        deps.getRoomCode() &&
        state.relayHostToken &&
        state.relayPlayerToSender.size > 0
      ) {
        const batch = pendingRelayReactions.splice(0, MAX_PENDING_RELAY_REACTIONS);
        const targetCode = deps.getRoomCode();
        const targetToken = state.relayHostToken;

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
        if (deps.isDisposed() || sessionId !== state.relaySessionId) {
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
      if (sessionId === state.relaySessionId) {
        relayReactionInFlight = false;
        if (
          pendingRelayReactions.length > 0 &&
          !deps.isDisposed() &&
          state.relayActive &&
          deps.getRoomCode() &&
          state.relayHostToken &&
          state.relayPlayerToSender.size > 0
        ) {
          void flushRelayReactionQueue();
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

  function resetSessionOutbound(): void {
    clearRelaySendQueue();
    relayBroadcastInFlight = false;
    pendingRelayBroadcast = null;
    relayReactionInFlight = false;
    pendingRelayReactions = [];
    batchBroadcastPending = false;
    batchRelayBroadcastPending = false;
  }

  return {
    get pendingSendQueueCount(): number {
      return relaySendChains.size;
    },
    runInBatch,
    deferBroadcastIfBatching,
    sendToSender,
    enqueueBroadcast,
    enqueueReaction,
    publishLatestRoomToRelay,
    resetSessionOutbound,
  };
}
