import {
  createUniqueSenderId,
  type HostTransferResult,
  postRelayJson,
  type TransportFallbackReason,
} from "../protocol";
import { buildRelayPollFailedPayload, sanitizeDiagnosticCode } from "../transportHelpers";
import { leaveRelayRoom, transferRelayHost } from "./failoverRpc";
import {
  attemptCreateRelayRoom,
  attemptResumeRelayRoom,
  type OpenRoomHelpers,
} from "./openRoomRpc";
import type {
  HostRelayChannelDeps,
  HostRelayConfig,
  HostRelayState,
  RelayErrorMeta,
  RelayHttpMeta,
  RelayInboxMessage,
} from "./types";

interface HostRelayLifecycleCallbacks {
  runInBatch: <T>(fn: () => T) => T;
  stopRelayPolling: () => void;
  syncPollInterval: () => void;
  armRelayLobbyGraceWindow: () => void;
  startStream: () => void;
  pollRelayInbox: () => Promise<void>;
  processRelayInboxMessages: (messages: RelayInboxMessage[], now?: number) => void;
  getPendingAckIds: () => readonly string[];
  processRelayPresence: (presence: Record<string, number> | undefined, now?: number) => void;
  startRelayLivenessSweeper: () => void;
  publishLatestRoomToRelay: () => void;
  preserveActiveSendersForResume: () => void;
  resetSessionOutbound: () => void;
  resetSessionInbox: () => void;
  resetSessionBindings: (clearResumeState: boolean) => void;
}

export function createHostRelayLifecycle(
  deps: HostRelayChannelDeps,
  config: HostRelayConfig,
  state: HostRelayState,
  callbacks: HostRelayLifecycleCallbacks,
) {
  let relayRehydrateTimer: ReturnType<typeof setTimeout> | null = null;

  function clearRelayRehydrateTimer(): void {
    if (relayRehydrateTimer !== null) {
      clearTimeout(relayRehydrateTimer);
      relayRehydrateTimer = null;
    }
  }

  function resetRelaySessionState(clearResumeState: boolean): number {
    callbacks.stopRelayPolling();
    state.relaySessionId += 1;
    callbacks.resetSessionOutbound();
    state.relayActive = false;
    state.relayOpening = false;
    state.relayLastInboxSeq = 0;
    state.relayConsecutiveErrors = 0;
    callbacks.resetSessionInbox();
    callbacks.resetSessionBindings(clearResumeState);
    if (clearResumeState) {
      clearRelayRehydrateTimer();
      state.relayRehydrateAttempts = 0;
      state.relayHostToken = "";
    }
    return state.relaySessionId;
  }

  function applyHostSuperseded(hostEpoch: number | undefined, meta?: RelayHttpMeta): void {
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

  function handleHostSuperseded(hostEpoch?: number, meta?: RelayHttpMeta): void {
    if (deps.isDisposed() || !state.relayActive) return;
    applyHostSuperseded(hostEpoch, meta);
  }

  function scheduleRelayRehydration(meta?: RelayErrorMeta): void {
    const currentCode = deps.getRoomCode();
    if (deps.isDisposed() || !currentCode || !state.relayHostToken) return;
    const rehydrateCode = currentCode;
    const rehydrateToken = state.relayHostToken;

    callbacks.preserveActiveSendersForResume();

    state.relayActive = false;
    state.relayOpening = false;
    state.relayConsecutiveErrors = 0;
    callbacks.stopRelayPolling();
    clearRelayRehydrateTimer();

    if (state.relayRehydrateAttempts >= config.maxRelayRehydrateAttempts) {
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

    state.relayRehydrateAttempts += 1;
    const delayMs = config.relayRehydrateBaseDelayMs * 2 ** (state.relayRehydrateAttempts - 1);
    deps.emitDiagnostic({
      kind: "reconnect_attempt",
      mode: "relay",
      attempt: state.relayRehydrateAttempts,
      maxAttempts: config.maxRelayRehydrateAttempts,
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
        state.relayHostToken !== rehydrateToken
      ) {
        return;
      }
      deps.setIsResumeMode(true);
      openRoom(rehydrateToken, { reportFailure: true, isRehydration: true });
    }, delayMs);
  }

  function handleRelayPollFailure(terminalStatus?: 403 | 404 | 410, meta?: RelayErrorMeta): void {
    if (deps.isDisposed()) return;
    if (terminalStatus === 404) {
      const nextConsecutive = state.relayConsecutiveErrors + 1;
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
      const nextConsecutive = state.relayConsecutiveErrors + 1;
      const pollTerminalStatus =
        terminalStatus === 403 && !deps.isPeerReady() ? "error" : undefined;
      deps.emitDiagnostic(
        buildRelayPollFailedPayload(nextConsecutive, meta, terminalStatus, pollTerminalStatus),
      );
      state.relayActive = false;
      state.relayConsecutiveErrors = 0;
      clearRelayRehydrateTimer();
      callbacks.stopRelayPolling();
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

    state.relayConsecutiveErrors += 1;
    deps.emitDiagnostic(buildRelayPollFailedPayload(state.relayConsecutiveErrors, meta));
    if (!deps.isPeerReady()) {
      if (state.relayConsecutiveErrors >= config.relayMaxConsecutiveErrors) {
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
      } else if (state.relayConsecutiveErrors >= config.relayReconnectingErrors) {
        if (deps.getStatus() !== "reconnecting") {
          deps.setStatus("reconnecting");
        }
      }
    }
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
    state.relayHostToken = token;
    state.relayOpening = true;

    const isStaleSession = (): boolean =>
      deps.isDisposed() ||
      sessionId !== state.relaySessionId ||
      deps.getRoomCode() !== targetCode ||
      state.relayHostToken !== token;

    const canFallbackToPeer = (): boolean =>
      !resumingExisting && !config.eagerPeerFallback && !deps.hasActivePeer();

    const fallbackToPeer = (reason: TransportFallbackReason, meta?: RelayHttpMeta): void => {
      if (isStaleSession()) return;
      deps.emitDiagnostic({
        kind: "fallback_to_peer",
        mode: "relay",
        reason,
        httpStatus: meta?.httpStatus,
        rttMs: meta?.rttMs,
        requestId: meta?.requestId,
      });
      state.relayHostToken = "";
      state.relayOpening = false;
      deps.onFallbackToPeer(Boolean(options.reportFailure));
    };

    const reportRelayOpenFailure = (
      status: "offline" | "error" = "offline",
      meta?: RelayErrorMeta,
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
      if (!options.reportFailure && (config.eagerPeerFallback || deps.hasActivePeer())) return;
      if (!deps.isPeerReady() && !state.relayActive) {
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
      initialMessages?: RelayInboxMessage[],
      initialPresence?: Record<string, number>,
    ): void => {
      callbacks.runInBatch(() => {
        state.relayOpening = false;
        deps.onRelayActivated();
        state.relayActive = true;
        state.relayConsecutiveErrors = 0;
        deps.setStatus("ready");
        const now = Date.now();
        if (initialMessages && initialMessages.length > 0) {
          callbacks.processRelayInboxMessages(initialMessages, now);
        }
        if (initialPresence) {
          callbacks.processRelayPresence(initialPresence, now);
        }
        const latestRoom = deps.getLatestRoom();
        if (latestRoom === null || latestRoom.phase === "lobby") {
          callbacks.armRelayLobbyGraceWindow();
        }
        callbacks.publishLatestRoomToRelay();
        callbacks.syncPollInterval();
        callbacks.startStream();
        callbacks.startRelayLivenessSweeper();
      });
    };

    const openHelpers: OpenRoomHelpers = {
      targetCode,
      token,
      isRehydration: Boolean(options.isRehydration),
      isStaleSession,
      canFallbackToPeer,
      fallbackToPeer,
      reportRelayOpenFailure,
      applyHostSuperseded,
      activateRelay,
      clearRelayRehydrateTimer,
      reopenOnConflict: () => openRoom(),
      pollRelayInbox: callbacks.pollRelayInbox,
    };

    void (async () => {
      try {
        if (resumingExisting) {
          const handled = await attemptResumeRelayRoom(deps, state, openHelpers);
          if (handled) return;
        }
        await attemptCreateRelayRoom(deps, openHelpers);
      } finally {
        if (sessionId === state.relaySessionId) {
          state.relayOpening = false;
        }
      }
    })();
  }

  function closeRoom(notifyServer: boolean): void {
    const wasActive = state.relayActive;
    const oldCode = deps.getRoomCode();
    const oldToken = state.relayHostToken;
    resetRelaySessionState(true);

    if (notifyServer && wasActive && oldCode && oldToken) {
      void postRelayJson(deps.relayFetch, deps.relayEndpoint, {
        action: "host_close",
        code: oldCode,
        hostToken: oldToken,
      });
    }
  }

  function transferHost(targetPlayerId: string): Promise<HostTransferResult> {
    return transferRelayHost(
      deps,
      state,
      targetPlayerId,
      callbacks.getPendingAckIds,
      resetRelaySessionState,
    );
  }

  function leaveRoom(options?: { handoff?: boolean }): Promise<boolean> {
    return leaveRelayRoom(deps, state, options, callbacks.getPendingAckIds, resetRelaySessionState);
  }

  function resetCountersForReconnect(): void {
    state.relayConsecutiveErrors = 0;
    state.relayRehydrateAttempts = 0;
  }

  return {
    clearRelayRehydrateTimer,
    handleHostSuperseded,
    handleRelayPollFailure,
    openRoom,
    closeRoom,
    transferHost,
    leaveRoom,
    resetCountersForReconnect,
  };
}
