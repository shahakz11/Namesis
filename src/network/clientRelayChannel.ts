import type { ClientToHostMessage, SanitizedRoomState } from "@/types";
import { isValidClientMessage } from "@/types";
import type { ClientDisconnectDiagnosticMeta } from "./clientPeerChannel";
import {
  DEFAULT_RELAY_HANDSHAKE_FAST_WINDOW_MS,
  DEFAULT_RELAY_HANDSHAKE_POLL_INTERVAL_MS,
  type FetchLike,
  type HostPromotionPayload,
  postRelayJsonWithTiming,
  type TransportFallbackReason,
} from "./protocol";
import { createRelayStreamController } from "./relayStream";
import {
  buildRelayPollFailedPayload,
  createRelayPollController,
  pruneAcknowledgedRelayIds,
  rememberBoundedId,
  type TransportDiagnosticPayloadWithOptionalMode,
  trackRelayMessageId,
} from "./transportHelpers";

interface RelayReconnectState {
  readonly state: "idle" | "reconnecting" | "migrating" | "offline";
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly reason: "connection_lost" | "room_closed" | null;
}

export interface ClientRelayChannelOptions {
  relayHandshakePollIntervalMs?: number;
}

interface ClientRelayChannelDeps extends ClientRelayChannelOptions {
  relayFetch: FetchLike | null;
  relayEndpoint: string;
  relayStreamEndpoint: string;
  relayPollIntervalMs: number;
  relayStreamHeartbeatPollIntervalMs: number;
  relayHiddenPollIntervalMs: number;
  maxReconnectAttempts: number;
  isInactive: () => boolean;
  getRoomCode: () => string;
  getTabSenderId: () => string;
  hasJoinedOnce: () => boolean;
  getLastSyncVersion: () => number;
  getReconnectState: () => RelayReconnectState;
  setReconnectState: (next: RelayReconnectState) => void;
  emitDiagnostic: (payload: TransportDiagnosticPayloadWithOptionalMode) => void;
  armConnectTimeout: () => void;
  clearConnectTimeout: () => void;
  buildHandshakeMessage: (useRejoin: boolean) => ClientToHostMessage;
  onRelayActivated: () => void;
  onHostMessage: (payload: unknown) => void;
  onHostPromotion?: (promotion: HostPromotionPayload) => void;
  onInvalidJoinPayload: () => void;
  onRoomFull: () => void;
  onRoomClosed: (meta: { httpStatus: number; rttMs?: number; requestId?: string }) => void;
  onRoomNotFound: (meta: { httpStatus: number; rttMs?: number; requestId?: string }) => void;
  onUnexpectedDisconnect: (meta?: ClientDisconnectDiagnosticMeta) => void;
  onFallbackToPeer: (useRejoin: boolean) => void;
}

export function createClientRelayChannel(deps: ClientRelayChannelDeps) {
  const relayHandshakePollIntervalMs =
    deps.relayHandshakePollIntervalMs ??
    (deps.relayPollIntervalMs > 0
      ? Math.min(DEFAULT_RELAY_HANDSHAKE_POLL_INTERVAL_MS, deps.relayPollIntervalMs)
      : 0);
  let relayMode = false;
  let relayClientToken: string | null = null;
  let relayLastOutboxSeq = 0;
  let relayLastReactionSeq = 0;
  const relayPoll = createRelayPollController();
  let relayPollIntervalActiveMs: number | null = null;
  let relayStreamActive = false;
  let relayHandshakePending = false;
  let relayHandshakeStepDownTimer: ReturnType<typeof setTimeout> | null = null;
  let relayConsecutiveErrors = 0;
  let relayPendingAckIds: string[] = [];
  const relaySeenMessageIds = new Set<string>();

  function clearHandshakeStepDownTimer(): void {
    if (relayHandshakeStepDownTimer !== null) {
      clearTimeout(relayHandshakeStepDownTimer);
      relayHandshakeStepDownTimer = null;
    }
  }

  function syncRelayPollInterval(): void {
    if (deps.isInactive() || !relayMode) {
      relayPoll.stop();
      relayPollIntervalActiveMs = null;
      return;
    }
    if (deps.relayPollIntervalMs <= 0) {
      relayPoll.start(pollOutbox, 0, false);
      relayPollIntervalActiveMs = null;
      return;
    }
    const desired = relayStreamActive
      ? deps.relayStreamHeartbeatPollIntervalMs
      : relayHandshakePending
        ? relayHandshakePollIntervalMs
        : deps.relayPollIntervalMs;
    if (relayPollIntervalActiveMs === desired) {
      return;
    }
    relayPollIntervalActiveMs = desired;
    const hiddenIntervalMs = relayStreamActive
      ? Math.max(deps.relayHiddenPollIntervalMs, desired)
      : deps.relayHiddenPollIntervalMs;
    relayPoll.start(pollOutbox, desired, false, hiddenIntervalMs);
  }

  const relayStream = createRelayStreamController({
    fetchFn: deps.relayFetch,
    endpoint: deps.relayStreamEndpoint,
    getRequestBody: () => {
      const roomCode = deps.getRoomCode();
      if (deps.isInactive() || !relayMode || !roomCode || !relayClientToken) {
        return null;
      }
      const lastSyncVersion = deps.getLastSyncVersion();
      return {
        role: "client",
        code: roomCode,
        senderId: deps.getTabSenderId(),
        clientToken: relayClientToken,
        afterSeq: relayLastOutboxSeq,
        afterReactionSeq: relayLastReactionSeq,
        ...(deps.hasJoinedOnce() && lastSyncVersion >= 0 ? { sinceVersion: lastSyncVersion } : {}),
      };
    },
    onOpen: () => {
      if (deps.isInactive() || !relayMode) return;
      relayStreamActive = true;
      relayConsecutiveErrors = 0;
      syncRelayPollInterval();
    },
    onClose: () => {
      if (!relayStreamActive) return;
      relayStreamActive = false;
      if (!deps.isInactive() && relayMode) {
        syncRelayPollInterval();
      }
    },
    onEvent: (eventName, rawData) => {
      if (deps.isInactive() || !relayMode || !rawData) return;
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
            deps.onHostMessage(item.payload);
          }
          return;
        }
        case "room_sync": {
          const roomSync = data["roomSync"] as
            | { room?: SanitizedRoomState; serverNow?: number }
            | null
            | undefined;
          if (!roomSync || typeof roomSync !== "object" || !roomSync.room) return;
          if (deps.getReconnectState().state === "migrating") {
            deps.emitDiagnostic({
              kind: "host_failover",
              mode: "relay",
              action: "host_migration_resolved",
              ok: true,
            });
            deps.setReconnectState({
              state: "idle",
              attempt: 0,
              maxAttempts: deps.maxReconnectAttempts,
              reason: null,
            });
          }
          deps.onHostMessage({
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
          if (!deps.hasJoinedOnce()) return;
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
            deps.onHostMessage(item.payload);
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
            deps.emitDiagnostic({
              kind: "host_failover",
              mode: "relay",
              action: "host_promotion",
              ok: true,
            });
            stopPolling();
            relayMode = false;
            deps.setReconnectState({
              state: "idle",
              attempt: 0,
              maxAttempts: deps.maxReconnectAttempts,
              reason: null,
            });
            deps.onHostPromotion?.(hostPromotion);
          }
          return;
        }
        case "host_migrating": {
          if (deps.getReconnectState().state !== "migrating") {
            deps.emitDiagnostic({
              kind: "host_failover",
              mode: "relay",
              action: "host_migrating",
              ok: true,
            });
          }
          deps.setReconnectState({
            state: "migrating",
            attempt: 0,
            maxAttempts: deps.maxReconnectAttempts,
            reason: null,
          });
          return;
        }
        case "room_closed": {
          deps.onRoomClosed({ httpStatus: 410 });
          return;
        }
        default:
          return;
      }
    },
    onTerminalError: (err) => {
      if (deps.isInactive() || !relayMode) return;
      if (err.status === 410 && (!err.error || err.error === "ROOM_CLOSED")) {
        deps.onRoomClosed({ httpStatus: 410 });
        return;
      }
      if (err.status === 404 && err.error === "ROOM_NOT_FOUND") {
        deps.onRoomNotFound({ httpStatus: 404 });
      }
    },
  });

  function stopPolling(): void {
    clearHandshakeStepDownTimer();
    relayHandshakePending = false;
    relayStream.stop();
    relayStreamActive = false;
    relayPoll.stop();
    relayPollIntervalActiveMs = null;
    relayConsecutiveErrors = 0;
    relayPendingAckIds = [];
    relaySeenMessageIds.clear();
  }

  function recordRelayPollFailure(meta?: {
    httpStatus?: number;
    errorCode?: string;
    rttMs?: number;
    requestId?: string;
  }): void {
    relayConsecutiveErrors += 1;
    deps.emitDiagnostic(buildRelayPollFailedPayload(relayConsecutiveErrors, meta));
    if (relayConsecutiveErrors >= 5) {
      deps.onUnexpectedDisconnect({
        mode: "relay",
        httpStatus: meta?.httpStatus,
        errorCode: meta?.errorCode,
        rttMs: meta?.rttMs,
        requestId: meta?.requestId,
      });
    }
  }

  async function pollOutbox(): Promise<void> {
    const targetCode = deps.getRoomCode();
    if (
      deps.isInactive() ||
      !relayMode ||
      relayPoll.isInFlight ||
      !targetCode ||
      !relayClientToken
    ) {
      return;
    }
    const token = relayClientToken;
    const ackBatch = relayPendingAckIds.slice();
    await relayPoll.run(async () => {
      let pollRequestId: string | undefined;
      try {
        const lastSyncVersion = deps.getLastSyncVersion();
        const {
          response: res,
          rttMs,
          httpStatus,
          requestId,
          errorCode,
        } = await postRelayJsonWithTiming(deps.relayFetch, deps.relayEndpoint, {
          action: "client_poll",
          code: targetCode,
          senderId: deps.getTabSenderId(),
          clientToken: token,
          afterSeq: relayLastOutboxSeq,
          afterReactionSeq: relayLastReactionSeq,
          ackIds: ackBatch.length > 0 ? ackBatch : undefined,
          ...(deps.hasJoinedOnce() && lastSyncVersion >= 0
            ? { sinceVersion: lastSyncVersion }
            : {}),
        });
        pollRequestId = requestId;

        if (deps.isInactive() || !relayMode || targetCode !== deps.getRoomCode()) {
          return;
        }

        if (!res) {
          recordRelayPollFailure({ rttMs, errorCode: "NETWORK_ERROR", requestId });
          return;
        }

        deps.emitDiagnostic({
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
            deps.onRoomClosed({ httpStatus: 410, rttMs, requestId });
            return;
          }
        }

        if (res.status === 404) {
          try {
            const errBody = (await res.json()) as { ok?: boolean; error?: string };
            if (errBody?.error === "ROOM_NOT_FOUND") {
              deps.onRoomNotFound({ httpStatus: 404, rttMs, requestId });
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
          deps.emitDiagnostic({
            kind: "host_failover",
            mode: "relay",
            action: "host_promotion",
            ok: true,
            httpStatus,
            rttMs,
            requestId,
          });
          stopPolling();
          relayMode = false;
          deps.setReconnectState({
            state: "idle",
            attempt: 0,
            maxAttempts: deps.maxReconnectAttempts,
            reason: null,
          });
          deps.onHostPromotion?.(data.hostPromotion);
          return;
        }

        if (data.hostMigrating === true) {
          if (deps.getReconnectState().state !== "migrating") {
            deps.emitDiagnostic({
              kind: "host_failover",
              mode: "relay",
              action: "host_migrating",
              ok: true,
              httpStatus,
              rttMs,
              requestId,
            });
          }
          deps.setReconnectState({
            state: "migrating",
            attempt: 0,
            maxAttempts: deps.maxReconnectAttempts,
            reason: null,
          });
        } else if (deps.getReconnectState().state === "migrating" && data.roomSync?.room) {
          deps.emitDiagnostic({
            kind: "host_failover",
            mode: "relay",
            action: "host_migration_resolved",
            ok: true,
            httpStatus,
            rttMs,
            requestId,
          });
          deps.setReconnectState({
            state: "idle",
            attempt: 0,
            maxAttempts: deps.maxReconnectAttempts,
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
            deps.onHostMessage(item.payload);
          }
        }

        if (!deps.isInactive() && relayMode && deps.hasJoinedOnce()) {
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
              deps.onHostMessage(item.payload);
            }
          }
        }

        if (
          !deps.isInactive() &&
          relayMode &&
          data.roomSync &&
          typeof data.roomSync === "object" &&
          data.roomSync.room
        ) {
          deps.onHostMessage({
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
    if (deps.isInactive()) return;
    if (!deps.relayFetch) {
      if (relayOnly) {
        deps.onUnexpectedDisconnect({ mode: "relay", errorCode: "RELAY_UNAVAILABLE" });
        return;
      }
      deps.onFallbackToPeer(useRejoin);
      return;
    }

    const msg = deps.buildHandshakeMessage(useRejoin);

    if (!isValidClientMessage(msg)) {
      deps.onInvalidJoinPayload();
      return;
    }

    const targetCode = deps.getRoomCode();
    deps.armConnectTimeout();

    void (async () => {
      const {
        response: res,
        rttMs,
        httpStatus,
        requestId,
      } = await postRelayJsonWithTiming(deps.relayFetch, deps.relayEndpoint, {
        action: "client_send",
        code: targetCode,
        senderId: deps.getTabSenderId(),
        payload: msg,
      });

      if (deps.isInactive() || targetCode !== deps.getRoomCode()) {
        return;
      }

      if (res?.ok) {
        try {
          const data = (await res.json()) as { ok?: boolean; clientToken?: unknown };
          if (data?.ok && typeof data.clientToken === "string" && data.clientToken.length > 0) {
            relayClientToken = data.clientToken;
            relayMode = true;
            deps.onRelayActivated();
            relayLastOutboxSeq = 0;
            relayLastReactionSeq = 0;
            relayConsecutiveErrors = 0;
            relayPendingAckIds = [];
            relaySeenMessageIds.clear();
            deps.emitDiagnostic({
              kind: "relay_rtt",
              mode: "relay",
              action: "client_send",
              rttMs,
              ok: true,
              httpStatus,
            });
            relayHandshakePending = true;
            clearHandshakeStepDownTimer();
            syncRelayPollInterval();
            relayStream.start();
            if (
              relayHandshakePollIntervalMs > 0 &&
              relayHandshakePollIntervalMs < deps.relayPollIntervalMs
            ) {
              relayHandshakeStepDownTimer = setTimeout(() => {
                relayHandshakeStepDownTimer = null;
                if (deps.isInactive() || !relayMode || !relayHandshakePending) {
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
            deps.emitDiagnostic({
              kind: "relay_open_failed",
              mode: "relay",
              httpStatus: 429,
              errorCode: "ROOM_FULL",
              rttMs,
              requestId,
              terminalStatus: "error",
            });
            deps.clearConnectTimeout();
            deps.onRoomFull();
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
            deps.onRoomClosed({ httpStatus: 410, rttMs, requestId });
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
            deps.onRoomNotFound({ httpStatus: 404, rttMs, requestId });
            return;
          }
        } catch {
          // benign-catch: non-JSON 404 (e.g. static host) falls back to PeerJS when not relayOnly
        }
      }

      if (relayOnly) {
        deps.onUnexpectedDisconnect({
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

      deps.emitDiagnostic({
        kind: "fallback_to_peer",
        mode: "relay",
        reason: fallbackReason,
        httpStatus,
        rttMs,
        requestId,
      });

      // Relay unavailable on this host -> seamlessly fall back to PeerJS P2P
      deps.clearConnectTimeout();
      deps.onFallbackToPeer(useRejoin);
    })();
  }

  function send(msg: ClientToHostMessage): boolean {
    const targetCode = deps.getRoomCode();
    if (!deps.relayFetch || !targetCode || !relayClientToken) return false;
    void postRelayJsonWithTiming(deps.relayFetch, deps.relayEndpoint, {
      action: "client_send",
      code: targetCode,
      senderId: deps.getTabSenderId(),
      clientToken: relayClientToken,
      payload: msg,
    }).then(({ response, rttMs, httpStatus, requestId, errorCode }) => {
      if (deps.isInactive() || targetCode !== deps.getRoomCode()) return;
      if (response) {
        deps.emitDiagnostic({
          kind: "relay_rtt",
          mode: "relay",
          action: "client_send",
          rttMs,
          ok: response.ok,
          httpStatus,
        });
      }
      if (!response) {
        deps.emitDiagnostic({
          kind: "relay_write_failed",
          mode: "relay",
          action: "client_send",
          errorCode: "NETWORK_ERROR",
          rttMs,
          requestId,
        });
      } else if (!response.ok) {
        deps.emitDiagnostic({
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

  async function submitGuess(msg: ClientToHostMessage): Promise<boolean> {
    const targetCode = deps.getRoomCode();
    if (!deps.relayFetch || !targetCode || !relayClientToken) return false;
    const {
      response: res,
      rttMs,
      httpStatus,
      requestId,
      errorCode,
    } = await postRelayJsonWithTiming(deps.relayFetch, deps.relayEndpoint, {
      action: "client_send",
      code: targetCode,
      senderId: deps.getTabSenderId(),
      clientToken: relayClientToken,
      payload: msg,
    });
    const isStillActiveRoom = !deps.isInactive() && targetCode === deps.getRoomCode();
    if (!res) {
      if (isStillActiveRoom) {
        deps.emitDiagnostic({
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
      deps.emitDiagnostic({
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
          deps.onRoomClosed({ httpStatus: 410, rttMs, requestId });
        }
        return false;
      }
    }
    if (res.status === 404) {
      try {
        const errBody = (await res.json()) as { ok?: boolean; error?: string };
        if (errBody?.error === "ROOM_NOT_FOUND") {
          if (isStillActiveRoom && relayMode) {
            deps.onRoomNotFound({ httpStatus: 404, rttMs, requestId });
          }
          return false;
        }
      } catch {
        // benign-catch: non-JSON 404 body falls through to res.ok return
      }
    }
    if (!res.ok) {
      if (isStillActiveRoom) {
        deps.emitDiagnostic({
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

  return {
    get isActive(): boolean {
      return relayMode;
    },

    get hasFetch(): boolean {
      return Boolean(deps.relayFetch);
    },

    tryRelayOrFallbackToPeer,
    pollOutbox,
    send,
    submitGuess,
    stopPolling,

    completeHandshakeFastPolling(): void {
      if (relayMode && relayHandshakePending) {
        relayHandshakePending = false;
        clearHandshakeStepDownTimer();
        syncRelayPollInterval();
      }
    },

    clearActiveSession(): void {
      relayMode = false;
      relayClientToken = null;
    },

    resetCursors(): void {
      relayLastOutboxSeq = 0;
      relayLastReactionSeq = 0;
      relayConsecutiveErrors = 0;
    },

    dispose(): void {
      stopPolling();
      relayMode = false;
      relayClientToken = null;
    },
  };
}
