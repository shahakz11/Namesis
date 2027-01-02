/**
 * Room exit, history guard, transport teardown, and browser lifecycle hooks
 * (`beforeunload`, `pagehide`, `popstate`, connectivity changes).
 */

import { clearPlayerSession } from "@/network/storage/sessions";
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/bootBridge";
import type { PeerStatus } from "@/types";
import { openExitConfirmModal } from "../exitConfirmDialog";
import {
  clearJoinTimeout,
  clearSeatClaimTimeout,
  hasConnectedHumanGuests,
  isRelayFailoverActive,
  type LifecycleRuntimeState,
} from "./lifecycleRuntime";
import type {
  SessionDomRefs,
  SessionHomeBridge,
  SessionModalBridge,
  SessionProfileBridge,
  SessionServices,
  SessionState,
} from "./types";

interface RoomExitDeps {
  state: SessionState;
  runtime: LifecycleRuntimeState;
  dom: Pick<SessionDomRefs, "modalRoot">;
  services: Pick<SessionServices, "isDisposed">;
  profile: Pick<SessionProfileBridge, "updateUrlRoomParam">;
  home: Pick<SessionHomeBridge, "clearDeepLinkState" | "setHomeJoinState">;
  modals: Pick<
    SessionModalBridge,
    "closeActiveModal" | "setActiveModal" | "clearActiveModalState" | "bumpModalGeneration"
  >;
  overlays: {
    getEffectiveRoomPeerStatus: () => PeerStatus;
    syncHostStatusBanner: () => void;
    setReconnectOverlayVisible: (visible: boolean) => void;
  };
  persistence: {
    cancelPendingHostStorageSave: () => void;
    flushPendingHostStorageSave: () => void;
    clearHostSessionAndCancel: () => void;
    persistSoloDailyCheckpointNow: () => boolean;
    clearActiveSoloDailyCheckpoint: () => void;
    resetHostBatchPending: () => void;
  };
  bots: {
    clearBotTimeouts: () => void;
    clearPendingBotGuesses: () => void;
  };
  timer: {
    stopPhaseTimer: () => void;
    setRoundExtensionsUsed: (count: number) => void;
    setResultsRevealCompletedToken: (token: number) => void;
  };
  moderation: {
    clearKickBlocklist: () => void;
    clearModalRefs: () => void;
  };
  rounds: {
    clearPodiumRecords: () => void;
  };
  router: {
    syncScreenView: () => void;
  };
}

export function createRoomExitController(deps: RoomExitDeps) {
  const {
    state,
    runtime,
    dom,
    services,
    profile,
    home,
    modals,
    overlays,
    persistence,
    bots,
    timer,
    moderation,
    rounds,
    router,
  } = deps;

  const pushRoomHistoryGuard = (): void => {
    try {
      const currentState =
        window.history.state && typeof window.history.state === "object"
          ? (window.history.state as Record<string, unknown>)
          : {};
      window.history.pushState(
        { ...currentState, __namesisRoomGuard: true },
        "",
        window.location.href,
      );
      state.hasRoomHistoryGuard = true;
    } catch {
      // benign-catch: ignore history API restrictions
    }
  };

  const teardownTransports = (): void => {
    runtime.transportGeneration += 1;
    runtime.hostSessionGeneration += 1;
    state.roundStartGuardGeneration += 1;
    bots.clearBotTimeouts();
    bots.clearPendingBotGuesses();
    state.guestUiLocales.clear();
    timer.stopPhaseTimer();
    clearJoinTimeout(runtime);
    clearSeatClaimTimeout(runtime);
    persistence.cancelPendingHostStorageSave();
    persistence.resetHostBatchPending();
    overlays.setReconnectOverlayVisible(false);

    if (state.hostTransport) {
      state.hostTransport.dispose();
      state.hostTransport = null;
    }
    if (state.clientTransport) {
      state.clientTransport.dispose();
      state.clientTransport = null;
    }
  };

  const leaveToHome = (): void => {
    modals.bumpModalGeneration();
    modals.closeActiveModal();
    moderation.clearModalRefs();
    moderation.clearKickBlocklist();
    if ((state.role === "player" || state.role === "spectator") && state.clientTransport) {
      state.clientTransport.leave();
    }
    teardownTransports();
    state.room = null;
    timer.setRoundExtensionsUsed(0);
    timer.setResultsRevealCompletedToken(-1);
    state.screen = "home";
    state.hasRoomHistoryGuard = false;
    state.isSoloSession = false;
    state.activeDailyChallenge = null;
    state.activeSoloChallenge = null;
    state.hasPersistedSoloDailyCheckpoint = false;
    state.restoredCheckpointOutcomes = [];
    rounds.clearPodiumRecords();
    state.peerStatus = "idle";
    state.hostHadConnectionDrop = false;
    home.setHomeJoinState({
      isJoining: false,
      error: null,
      errorField: null,
      canSpectate: false,
      spectatorCount: 0,
    });
    state.localPlayerId = null;
    state.previousRanks = new Map();
    router.syncScreenView();
  };

  const exitRoomToHome = (): void => {
    if (state.role === "player" || state.role === "spectator") {
      clearPlayerSession();
    }
    if (state.role === "host" && state.isSoloSession) {
      persistence.clearActiveSoloDailyCheckpoint();
    } else if (state.role === "host" && !state.isSoloSession) {
      if (isRelayFailoverActive(state) && hasConnectedHumanGuests(state.room)) {
        const leavePromise = state.hostTransport?.leaveRoom?.({ handoff: true });
        if (leavePromise) {
          void leavePromise
            .then((ok) => {
              if (!ok) {
                reportDiagnostic("ui.host_failover", new Error("Host handoff leave failed"), {
                  level: "warn",
                  failureStage: "host_leave",
                  transportMode: "relay",
                  action: "host_leave",
                  recoverable: true,
                });
              }
            })
            .catch((err) => {
              reportDiagnostic("ui.host_failover", err, {
                level: "warn",
                failureStage: "host_leave",
                transportMode: "relay",
                action: "host_leave",
                errorKind: classifyErrorKind(err),
                recoverable: true,
              });
            });
        }
      }
      persistence.clearHostSessionAndCancel();
    }
    profile.updateUrlRoomParam(null);
    home.clearDeepLinkState();
    leaveToHome();
  };

  const requestRoomExit = (): void => {
    if (
      !state.room ||
      (state.isSoloSession && (state.room.phase === "lobby" || state.room.phase === "podium"))
    ) {
      exitRoomToHome();
      return;
    }
    if (
      services.isDisposed() ||
      state.screen !== "room" ||
      dom.modalRoot.querySelector("#modal-exit-confirm")
    ) {
      return;
    }
    const willTransferHost = isRelayFailoverActive(state) && hasConnectedHumanGuests(state.room);
    modals.bumpModalGeneration();
    modals.closeActiveModal();
    const modal = openExitConfirmModal(dom.modalRoot, {
      isHost: state.role === "host",
      soloMode: state.isSoloSession,
      willTransferHost,
      onConfirm: () => {
        modals.setActiveModal(null, null);
        exitRoomToHome();
      },
      onCancel: modals.clearActiveModalState,
    });
    modals.setActiveModal(modal, () => requestRoomExit());
  };

  const handleBeforeUnload = (ev: BeforeUnloadEvent): void => {
    persistence.flushPendingHostStorageSave();
    if (state.isSoloSession) {
      persistence.persistSoloDailyCheckpointNow();
    }
    if (
      state.screen === "room" &&
      state.room !== null &&
      state.room.phase !== "lobby" &&
      state.room.phase !== "podium"
    ) {
      ev.preventDefault();
    }
  };

  const handlePageHide = (): void => {
    persistence.flushPendingHostStorageSave();
    if (state.isSoloSession) {
      persistence.persistSoloDailyCheckpointNow();
    }
  };

  const handlePopState = (): void => {
    if (services.isDisposed() || state.screen !== "room" || !state.hasRoomHistoryGuard) {
      return;
    }
    if (
      !state.room ||
      (state.isSoloSession && (state.room.phase === "lobby" || state.room.phase === "podium"))
    ) {
      state.hasRoomHistoryGuard = false;
      exitRoomToHome();
      return;
    }
    pushRoomHistoryGuard();
    if (!dom.modalRoot.querySelector("#modal-exit-confirm")) {
      requestRoomExit();
    }
  };

  const handleConnectivityChange = (online: boolean): void => {
    if (state.screen === "room" && state.room !== null && !state.isSoloSession) {
      if (!online && state.role === "host") {
        state.hostHadConnectionDrop = true;
      } else if (online && state.role === "host" && state.hostTransport) {
        state.hostHadConnectionDrop = true;
        state.hostTransport.reconnect();
      } else if (
        online &&
        (state.role === "player" || state.role === "spectator") &&
        state.clientTransport
      ) {
        const { state: reconnectState, reason } = state.clientTransport.reconnectState;
        if (
          reconnectState === "reconnecting" ||
          (reconnectState === "offline" && reason !== "room_closed")
        ) {
          state.clientTransport.reconnect();
        }
      }
      state.mountedView?.lobby?.patch(state.room, overlays.getEffectiveRoomPeerStatus());
      overlays.syncHostStatusBanner();
    }
  };

  return {
    pushRoomHistoryGuard,
    teardownTransports,
    leaveToHome,
    exitRoomToHome,
    requestRoomExit,
    handleBeforeUnload,
    handlePageHide,
    handlePopState,
    handleConnectivityChange,
  };
}
