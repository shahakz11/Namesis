import type { HostErrorCode, HostToClientMessage, RoomState } from "@/types";
import { isValidClientMessage } from "@/types";
import { postRelayJsonWithTiming } from "../protocol";
import { createRelayStreamController } from "../relayStream";
import {
  createRelayPollController,
  pruneAcknowledgedRelayIds,
  sanitizeDiagnosticCode,
  trackRelayMessageId,
} from "../transportHelpers";
import type {
  HostRelayChannelDeps,
  HostRelayConfig,
  HostRelayState,
  RelayErrorMeta,
  RelayHttpMeta,
  RelayInboxMessage,
} from "./types";

interface HostRelayInboxCallbacks {
  hasRelayTargets: () => boolean;
  runInBatch: <T>(fn: () => T) => T;
  sendToSender: (targetSenderId: string, payload: HostToClientMessage) => void;
  touchRelaySenderActivity: (senderId: string, now?: number) => void;
  processRelayPresence: (presence: Record<string, number> | undefined, now?: number) => void;
  sweepExpiredRelaySenders: () => void;
  stopRelayLivenessSweeper: () => void;
  onHostSuperseded: (hostEpoch?: number, meta?: RelayHttpMeta) => void;
  onRelayPollFailure: (terminalStatus?: 403 | 404 | 410, meta?: RelayErrorMeta) => void;
}

export function createHostRelayInbox(
  deps: HostRelayChannelDeps,
  config: HostRelayConfig,
  state: HostRelayState,
  callbacks: HostRelayInboxCallbacks,
) {
  const relayPoll = createRelayPollController();
  let relayPollIntervalActiveMs: number | null = null;
  let relayStreamActive = false;
  let relayPendingAckIds: string[] = [];
  const relaySeenMessageIds = new Set<string>();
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
      config.relayLobbyGraceMs > 0 &&
      config.relayLobbyPollIntervalMs > 0 &&
      relayLobbyGraceUntilMs !== null &&
      now < relayLobbyGraceUntilMs
    );
  }

  function armRelayLobbyGraceWindow(): void {
    clearRelayLobbyGraceTimer();
    if (
      deps.isDisposed() ||
      !state.relayActive ||
      config.relayLobbyGraceMs <= 0 ||
      config.relayLobbyPollIntervalMs <= 0
    ) {
      relayLobbyGraceUntilMs = null;
      return;
    }
    relayLobbyGraceUntilMs = Date.now() + config.relayLobbyGraceMs;
    relayLobbyGraceTimer = setTimeout(() => {
      relayLobbyGraceTimer = null;
      if (deps.isDisposed() || !state.relayActive) return;
      syncPollInterval();
    }, config.relayLobbyGraceMs);
  }

  function getDesiredRelayPollIntervalMs(): number {
    if (deps.relayPollIntervalMs <= 0) return 0;
    if (relayStreamActive) {
      return deps.relayStreamHeartbeatPollIntervalMs;
    }
    const latestRoom = deps.getLatestRoom();
    if (callbacks.hasRelayTargets()) {
      if (latestRoom?.phase === "lobby" && isRelayLobbyGraceActive()) {
        return config.relayLobbyPollIntervalMs;
      }
      return deps.relayPollIntervalMs;
    }
    const isOpenLobby = latestRoom === null || latestRoom.phase === "lobby";
    if (isOpenLobby && isRelayLobbyGraceActive()) {
      return config.relayLobbyPollIntervalMs;
    }
    return config.relayIdlePollIntervalMs;
  }

  function stopRelayPolling(): void {
    clearRelayLobbyGraceTimer();
    relayLobbyGraceUntilMs = null;
    relayStream.stop();
    relayStreamActive = false;
    relayPoll.stop();
    relayPollIntervalActiveMs = null;
    callbacks.stopRelayLivenessSweeper();
  }

  function syncPollInterval(): void {
    if (deps.isDisposed() || !state.relayActive) {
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

  function processRelayInboxMessages(messages: RelayInboxMessage[], now = Date.now()): void {
    if (messages.length === 0) return;
    callbacks.runInBatch(() => {
      for (const item of messages) {
        if (!trackRelayMessageId(item.id, relayPendingAckIds, relaySeenMessageIds)) {
          continue;
        }
        if (typeof item.seq === "number" && item.seq > state.relayLastInboxSeq) {
          state.relayLastInboxSeq = item.seq;
        }
        if (typeof item.senderId !== "string") continue;
        if (!isValidClientMessage(item.payload)) {
          callbacks.sendToSender(item.senderId, {
            type: "ERROR",
            code: "INVALID_MESSAGE" satisfies HostErrorCode,
            message: "Invalid message",
          });
          continue;
        }
        deps.onClientMessage(item.payload, item.senderId);
        if (state.relaySenderToPlayer.has(item.senderId)) {
          callbacks.touchRelaySenderActivity(item.senderId, now);
        }
      }
    });
  }

  const relayStream = createRelayStreamController({
    fetchFn: deps.relayFetch,
    endpoint: deps.relayStreamEndpoint,
    getRequestBody: () => {
      const currentCode = deps.getRoomCode();
      if (deps.isDisposed() || !state.relayActive || !currentCode || !state.relayHostToken) {
        return null;
      }
      return {
        role: "host",
        code: currentCode,
        hostToken: state.relayHostToken,
        afterSeq: state.relayLastInboxSeq,
      };
    },
    onOpen: () => {
      if (deps.isDisposed() || !state.relayActive) return;
      relayStreamActive = true;
      state.relayConsecutiveErrors = 0;
      if (deps.getStatus() !== "ready") {
        deps.setStatus("ready");
      }
      syncPollInterval();
    },
    onClose: () => {
      if (!relayStreamActive) return;
      relayStreamActive = false;
      if (!deps.isDisposed() && state.relayActive) {
        syncPollInterval();
      }
    },
    onEvent: (eventName, rawData) => {
      if (deps.isDisposed() || !state.relayActive || !rawData || typeof rawData !== "object") {
        return;
      }
      const data = rawData as Record<string, unknown>;
      switch (eventName) {
        case "inbox": {
          state.relayConsecutiveErrors = 0;
          if (deps.getStatus() !== "ready") {
            deps.setStatus("ready");
          }
          const messages = Array.isArray(data["messages"])
            ? (data["messages"] as RelayInboxMessage[])
            : [];
          const presence =
            data["presence"] && typeof data["presence"] === "object"
              ? (data["presence"] as Record<string, number>)
              : undefined;
          const now = Date.now();
          if (messages.length > 0) {
            callbacks.runInBatch(() => {
              processRelayInboxMessages(messages, now);
              callbacks.processRelayPresence(presence, now);
            });
          } else if (presence) {
            callbacks.processRelayPresence(presence, now);
          }
          return;
        }
        case "presence":
          if (data["presence"] && typeof data["presence"] === "object") {
            callbacks.processRelayPresence(data["presence"] as Record<string, number>, Date.now());
          }
          return;
        case "host_superseded":
          callbacks.onHostSuperseded(
            typeof data["hostEpoch"] === "number" && Number.isFinite(data["hostEpoch"])
              ? data["hostEpoch"]
              : undefined,
            { httpStatus: 403 },
          );
          return;
        case "reconnect":
          state.relayConsecutiveErrors = 0;
          return;
        case "room_closed":
          callbacks.onRelayPollFailure(410, { httpStatus: 410, errorCode: "ROOM_CLOSED" });
          return;
        default:
          return;
      }
    },
    onTerminalError: (err) => {
      if (deps.isDisposed() || !state.relayActive) return;
      if (err.status === 403 && err.error === "HOST_SUPERSEDED") {
        callbacks.onHostSuperseded(err.hostEpoch, { httpStatus: 403 });
      } else if (err.status === 403 || err.status === 404 || err.status === 410) {
        callbacks.onRelayPollFailure(err.status, { httpStatus: err.status, errorCode: err.error });
      }
    },
  });

  async function pollRelayInbox(): Promise<void> {
    const pollCode = deps.getRoomCode();
    if (
      deps.isDisposed() ||
      !state.relayActive ||
      relayPoll.isInFlight ||
      !pollCode ||
      !state.relayHostToken
    ) {
      return;
    }
    const pollToken = state.relayHostToken;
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
          afterSeq: state.relayLastInboxSeq,
          ackIds: ackBatch.length > 0 ? ackBatch : undefined,
        });
        pollRequestId = requestId;
        if (
          deps.isDisposed() ||
          pollCode !== deps.getRoomCode() ||
          pollToken !== state.relayHostToken ||
          !state.relayActive
        ) {
          return;
        }
        if (!res) {
          callbacks.onRelayPollFailure(undefined, {
            rttMs,
            errorCode: "NETWORK_ERROR",
            requestId,
          });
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
              callbacks.onHostSuperseded(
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
          callbacks.onRelayPollFailure(res.status, {
            httpStatus: res.status,
            errorCode: parsedErrorCode,
            rttMs,
            requestId,
          });
          return;
        }
        if (!res.ok) {
          callbacks.onRelayPollFailure(undefined, { httpStatus, errorCode, rttMs, requestId });
          return;
        }
        const data = (await res.json()) as {
          ok?: boolean;
          messages?: RelayInboxMessage[];
          presence?: Record<string, number>;
        };
        if (
          deps.isDisposed() ||
          pollCode !== deps.getRoomCode() ||
          pollToken !== state.relayHostToken ||
          !state.relayActive
        ) {
          return;
        }
        if (!data?.ok || !Array.isArray(data.messages)) {
          callbacks.onRelayPollFailure(undefined, {
            httpStatus,
            rttMs,
            errorCode: "INVALID_RESPONSE",
            requestId,
          });
          return;
        }

        relayPendingAckIds = pruneAcknowledgedRelayIds(relayPendingAckIds, ackBatch);
        state.relayConsecutiveErrors = 0;
        state.relayRehydrateAttempts = 0;
        if (deps.getStatus() !== "ready") {
          deps.setStatus("ready");
        }

        const now = Date.now();
        if (data.messages.length > 0) {
          callbacks.runInBatch(() => {
            processRelayInboxMessages(data.messages ?? [], now);
            callbacks.processRelayPresence(data.presence, now);
            callbacks.sweepExpiredRelaySenders();
          });
        } else {
          callbacks.processRelayPresence(data.presence, now);
          callbacks.sweepExpiredRelaySenders();
        }
      } catch {
        // benign-catch: surfaced via typed relay_poll_failed diagnostic
        if (
          !deps.isDisposed() &&
          pollCode === deps.getRoomCode() &&
          pollToken === state.relayHostToken &&
          state.relayActive
        ) {
          callbacks.onRelayPollFailure(undefined, {
            errorCode: "POLL_EXCEPTION",
            requestId: pollRequestId,
          });
        }
      }
    });
  }

  function onRoomPhaseChanged(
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
  }

  function resetSessionInbox(): void {
    relayPendingAckIds = [];
    relaySeenMessageIds.clear();
  }

  return {
    clearRelayLobbyGraceTimer,
    armRelayLobbyGraceWindow,
    stopRelayPolling,
    syncPollInterval,
    startStream: () => relayStream.start(),
    pollRelayInbox,
    processRelayInboxMessages,
    getPendingAckIds: (): readonly string[] => relayPendingAckIds,
    onRoomPhaseChanged,
    resetSessionInbox,
  };
}
