/**
 * Lazy-loaded room session controller facade.
 * Wires focused domain sub-controllers under src/ui/session/ while preserving
 * the public AppShellContext / SessionController contract for app.ts and loaders.
 */

import { Eye, QrCode, TriangleAlert } from "lucide";
import { type AudioCue, isUntimedRound, resolveGameCountry } from "@/types";
import { stopActiveConfetti } from "./confettiStop";
import { icon } from "./dom";
import { createBotScheduler } from "./session/botScheduler";
import { createDatabaseCache } from "./session/databaseCache";
import { resolveHomeErrorMessage } from "./session/errorMessages";
import { createSessionLifecycle } from "./session/lifecycle";
import { createModerationController } from "./session/moderationController";
import { createPhaseTimer } from "./session/phaseTimer";
import { createRoomOverlays } from "./session/roomOverlays";
import { createRoundOrchestrator } from "./session/roundOrchestrator";
import { createScreenRouter } from "./session/screenRouter";
import { createSessionPersistence } from "./session/sessionPersistence";
import {
  type AppShellContext,
  type CreateHostSessionOptions,
  createInitialSessionState,
  type HomeErrorDescriptor,
  type HomeJoinRejectDescriptor,
  type RoomSnapshot,
  type SessionController,
  sliceAppShellContext,
} from "./session/types";
import type { ActiveRoundTimerState } from "./sessionTypes";

export type {
  AppShellContext,
  CreateHostSessionOptions,
  HomeErrorDescriptor,
  HomeJoinRejectDescriptor,
  RoomSnapshot,
  SessionController,
};

export function createSessionController(shell: AppShellContext): SessionController {
  const { dom, services, profile, home, chrome, modals } = sliceAppShellContext(shell);
  const state = createInitialSessionState();

  // Hydrate room-only icons on persistent header placeholders (idempotent)
  if (!dom.headerRoomPill.querySelector("svg")) {
    dom.headerRoomPill.prepend(icon(QrCode, "w-4 h-4 shrink-0"));
  }
  if (!dom.headerSpectatorPill.querySelector("svg")) {
    dom.headerSpectatorPill.prepend(icon(Eye, "w-3.5 h-3.5 text-cyan-300 shrink-0"));
  }
  if (!dom.headerBlockedPlayersBtn.querySelector("svg")) {
    dom.headerBlockedPlayersBtn.prepend(icon(TriangleAlert, "w-3.5 h-3.5 text-amber-300 shrink-0"));
  }

  const playCue = (cue: AudioCue, stepIndex?: number): void => {
    services.sound.play(cue, stepIndex !== undefined ? { stepIndex } : undefined);
  };

  // Single late-bound port for cross-controller callbacks (bound once sub-controllers initialize)
  const lateRefs: {
    persistence?: ReturnType<typeof createSessionPersistence>;
    phaseTimer?: ReturnType<typeof createPhaseTimer>;
    roundOrchestrator?: ReturnType<typeof createRoundOrchestrator>;
    lifecycle?: ReturnType<typeof createSessionLifecycle>;
    screenRouter?: ReturnType<typeof createScreenRouter>;
  } = {};

  const routerPort = {
    syncScreenView: () => lateRefs.screenRouter?.syncScreenView(),
    applyActiveRoomViewPatch: () => lateRefs.screenRouter?.applyActiveRoomViewPatch(),
    patchActiveRoomView: () => lateRefs.screenRouter?.patchActiveRoomView(),
    patchInputRoomView: () => lateRefs.screenRouter?.patchInputRoomView(),
    syncRoomHeaderChrome: () => lateRefs.screenRouter?.syncRoomHeaderChrome(),
    syncAmbientMusic: () => lateRefs.screenRouter?.syncAmbientMusic(),
    showSessionLoadRecovery: (recoveryKey: string, onRetry: () => void) =>
      lateRefs.screenRouter?.showSessionLoadRecovery(recoveryKey, onRetry),
  };

  const latePort = {
    broadcastHostRoom: () => lateRefs.persistence?.broadcastHostRoom(),
    computeCurrentRemainingMs: () => lateRefs.phaseTimer?.computeCurrentRemainingMs() ?? 0,
    recordHostSubmission: (playerId: string, targetRound: number, rawGuess: string) =>
      lateRefs.roundOrchestrator?.recordHostSubmission(playerId, targetRound, rawGuess),
    beginInputPhase: (expectedToken: number) =>
      lateRefs.roundOrchestrator?.beginInputPhase(expectedToken),
    finalizeRound: () => lateRefs.roundOrchestrator?.finalizeRound() ?? Promise.resolve(),
    advanceFromResults: () => lateRefs.roundOrchestrator?.advanceFromResults(),
    maybeAdvanceInputRound: () => lateRefs.roundOrchestrator?.maybeAdvanceInputRound(),
    leaveToHome: () => lateRefs.lifecycle?.leaveToHome(),
    router: routerPort,
  };

  const databaseCache = createDatabaseCache({
    state,
    services,
    broadcastHostRoom: latePort.broadcastHostRoom,
    getSelectedHomeCountry: profile.getSelectedHomeCountry,
  });

  const overlays = createRoomOverlays({
    state,
    dom,
    services,
    profile,
    leaveToHome: latePort.leaveToHome,
  });

  const persistence = createSessionPersistence({
    state,
    services,
    computeCurrentRemainingMs: latePort.computeCurrentRemainingMs,
  });
  lateRefs.persistence = persistence;

  const botScheduler = createBotScheduler({
    state,
    services,
    getSyncDb: databaseCache.getSyncDb,
    ensureHostDb: databaseCache.ensureHostDb,
    getNamesDbLoadErrToast: databaseCache.getNamesDbLoadErrToast,
    getActiveNormalizer: databaseCache.getActiveNormalizer,
    getEffectiveRoomPeerStatus: overlays.getEffectiveRoomPeerStatus,
    playCue,
    broadcastHostRoom: persistence.broadcastHostRoom,
    recordHostSubmission: latePort.recordHostSubmission,
  });

  const phaseTimer = createPhaseTimer({
    state,
    services,
    playCue,
    broadcastHostRoom: persistence.broadcastHostRoom,
    syncAmbientMusic: latePort.router.syncAmbientMusic,
    beginInputPhase: latePort.beginInputPhase,
    finalizeRound: latePort.finalizeRound,
    advanceFromResults: latePort.advanceFromResults,
    pauseBotTimeouts: botScheduler.pauseBotTimeouts,
    resumeBotTimeouts: botScheduler.resumeBotTimeouts,
    fastForwardPendingBots: botScheduler.fastForwardPendingBots,
    areAllActiveHumansSubmitted: botScheduler.areAllActiveHumansSubmitted,
    isBotsFastForwarding: botScheduler.isBotsFastForwarding,
  });
  lateRefs.phaseTimer = phaseTimer;

  const moderation = createModerationController({
    state,
    dom,
    services,
    profile,
    chrome,
    modals,
    getEffectiveRoomPeerStatus: overlays.getEffectiveRoomPeerStatus,
    broadcastHostRoom: persistence.broadcastHostRoom,
    patchActiveRoomView: latePort.router.patchActiveRoomView,
    syncRoomHeaderChrome: latePort.router.syncRoomHeaderChrome,
    deletePendingBotGuess: botScheduler.deletePendingBotGuess,
    stopResultsAutoAdvanceIfIneligible: phaseTimer.stopResultsAutoAdvanceIfIneligible,
    getResultsAutoAdvancePauseReason: phaseTimer.getResultsAutoAdvancePauseReason,
    clearResultsAutoAdvanceKickPauseReason: phaseTimer.clearResultsAutoAdvanceKickPauseReason,
    maybeAdvanceInputRound: latePort.maybeAdvanceInputRound,
  });

  const roundOrchestrator = createRoundOrchestrator({
    state,
    services,
    profile,
    playCue,
    getSyncDb: databaseCache.getSyncDb,
    ensureHostDb: databaseCache.ensureHostDb,
    getNamesDbLoadErrToast: databaseCache.getNamesDbLoadErrToast,
    getActiveCountry: databaseCache.getActiveCountry,
    getActiveNormalizer: databaseCache.getActiveNormalizer,
    broadcastHostRoom: persistence.broadcastHostRoom,
    syncScreenView: latePort.router.syncScreenView,
    patchActiveRoomView: latePort.router.patchActiveRoomView,
    patchInputRoomView: latePort.router.patchInputRoomView,
    leaveToHome: latePort.leaveToHome,
    stopPhaseTimer: phaseTimer.stopPhaseTimer,
    computeCurrentRemainingMs: phaseTimer.computeCurrentRemainingMs,
    startSyncedPhaseTimer: phaseTimer.startSyncedPhaseTimer,
    setRoundExtensionsUsed: phaseTimer.setRoundExtensionsUsed,
    setResultsAutoAdvancePauseReason: phaseTimer.setResultsAutoAdvancePauseReason,
    resetResultsAutoAdvanceTracking: phaseTimer.resetResultsAutoAdvanceTracking,
    stopResultsAutoAdvanceIfIneligible: phaseTimer.stopResultsAutoAdvanceIfIneligible,
    clearBotTimeouts: botScheduler.clearBotTimeouts,
    clearPendingBotGuesses: botScheduler.clearPendingBotGuesses,
    deletePendingBotGuess: botScheduler.deletePendingBotGuess,
    scheduleBotSubmissions: botScheduler.scheduleBotSubmissions,
    fastForwardPendingBots: botScheduler.fastForwardPendingBots,
    flushPendingBotGuesses: botScheduler.flushPendingBotGuesses,
    areAllActiveHumansSubmitted: botScheduler.areAllActiveHumansSubmitted,
  });
  lateRefs.roundOrchestrator = roundOrchestrator;

  const lifecycle = createSessionLifecycle({
    state,
    dom,
    services,
    profile,
    home,
    chrome,
    modals,
    playCue,
    database: databaseCache,
    overlays,
    persistence,
    bots: botScheduler,
    timer: phaseTimer,
    moderation,
    rounds: roundOrchestrator,
    router: latePort.router,
  });
  lateRefs.lifecycle = lifecycle;

  const screenRouter = createScreenRouter({
    state,
    dom,
    services,
    profile,
    home,
    chrome,
    modals,
    playCue,
    database: databaseCache,
    overlays,
    persistence,
    bots: botScheduler,
    timer: phaseTimer,
    moderation,
    rounds: roundOrchestrator,
    lifecycle,
  });
  lateRefs.screenRouter = screenRouter;

  const hasActiveUnpersistedSession = (): boolean =>
    !services.isDisposed() &&
    state.screen === "room" &&
    state.room !== null &&
    (state.isSoloSession || state.activeDailyChallenge !== null) &&
    !state.hasPersistedSoloDailyCheckpoint;

  const hasActiveRoomSession = (): boolean =>
    !services.isDisposed() && state.screen === "room" && state.room !== null;

  const isActiveUntimedRound = (): boolean =>
    Boolean(
      state.room &&
        isUntimedRound(state.room.settings, {
          soloMode: state.isSoloSession,
          dailyChallenge: state.activeDailyChallenge !== null,
        }),
    );

  const getActiveRoundTimerState = (): ActiveRoundTimerState | null => {
    if (services.isDisposed() || state.screen !== "room" || !state.room || isActiveUntimedRound()) {
      return null;
    }
    return {
      phase: state.room.phase,
      isPaused: Boolean(state.room.isPaused),
      isFinalizing: state.room.phase === "finalizing" || Boolean(state.room.isFinalizingRound),
      remainingMs: phaseTimer.computeCurrentRemainingMs(),
      totalDurationMs: phaseTimer.getInputTotalDurationMs(state.room),
      isSoloSession: state.isSoloSession,
      isDailyChallenge: state.activeDailyChallenge !== null,
      role: state.role,
    };
  };

  const canAutoPauseSoloRound = (): boolean =>
    !services.isDisposed() &&
    state.screen === "room" &&
    state.room !== null &&
    state.role === "host" &&
    state.isSoloSession &&
    state.activeDailyChallenge === null &&
    state.room.phase === "input" &&
    !state.room.isFinalizingRound &&
    !isActiveUntimedRound();

  const pauseSoloRoundForModal = (): boolean => {
    if (!canAutoPauseSoloRound() || !state.room || state.room.isPaused) {
      return false;
    }
    phaseTimer.pauseRound();
    return Boolean(state.room?.isPaused);
  };

  const resumeSoloRoundFromModal = (): boolean => {
    if (!canAutoPauseSoloRound() || !state.room?.isPaused) {
      return false;
    }
    phaseTimer.resumeRound();
    return !state.room?.isPaused;
  };

  const dispose = (): void => {
    screenRouter.bumpScreenMountGeneration();
    persistence.cancelPendingHostStorageSave();
    moderation.clearBlockedPlayersExpiryTimer();
    stopActiveConfetti();
    services.sound.stopMusic();
    moderation.clearModalRefs();
    screenRouter.unmountCurrentView();
    overlays.dispose();
    lifecycle.teardownTransports();
  };

  return {
    createHostSession: lifecycle.createHostSession,
    resumeHostSession: lifecycle.resumeHostSession,
    resumeSoloDailyCheckpoint: lifecycle.resumeSoloDailyCheckpoint,
    joinExistingRoom: lifecycle.joinExistingRoom,
    startDailyChallengeSession: lifecycle.startDailyChallengeSession,
    acceptDailyChallenge: lifecycle.acceptDailyChallenge,
    acceptSoloChallenge: lifecycle.acceptSoloChallenge,
    requestRoomExit: lifecycle.requestRoomExit,
    openInviteModalForCurrentRoom: moderation.openInviteModalForCurrentRoom,
    openBlockedPlayersModalForCurrentRoom: moderation.openBlockedPlayersModalForCurrentRoom,
    toggleRoomLock: moderation.toggleRoomLock,
    clearHostSessionAndCancel: persistence.clearHostSessionAndCancel,
    isInRoom: () => state.screen === "room" && state.room !== null,
    getRoomSnapshot: () => ({
      phase: state.room?.phase ?? null,
      round: state.room?.round ?? 0,
      roundsCount: state.room?.settings.roundsCount ?? 0,
      isSoloSession: state.isSoloSession,
      isDailyChallenge: state.activeDailyChallenge !== null,
      country: state.room ? resolveGameCountry(state.room.settings.country) : null,
      role: state.screen === "room" && state.room !== null ? state.role : null,
    }),
    getActiveRoundTimerState,
    pauseSoloRoundForModal,
    resumeSoloRoundFromModal,
    getDefaultDbCount: databaseCache.getDefaultDbCount,
    hasReconnectOverlay: overlays.hasReconnectOverlay,
    hasRecoveryView: () => Boolean(state.mountedView?.recovery),
    hasActiveUnpersistedSession,
    hasActiveRoomSession,
    resolveHomeErrorMessage: (error) => resolveHomeErrorMessage(error),
    syncRoomHeaderChrome: screenRouter.syncRoomHeaderChrome,
    syncRoomView: screenRouter.syncScreenView,
    handleGlobalKeyDown: screenRouter.handleGlobalKeyDown,
    handleBeforeUnload: lifecycle.handleBeforeUnload,
    handlePageHide: lifecycle.handlePageHide,
    handlePopState: lifecycle.handlePopState,
    handleConnectivityChange: (online) => {
      state.mountedView?.lobby?.setOfflineStatus?.({
        offline: !online,
        readiness: services.getOfflinePackReadiness?.(),
      });
      lifecycle.handleConnectivityChange(online);
    },
    setOfflinePackReadiness: (readiness) => {
      state.mountedView?.lobby?.setOfflineStatus?.({
        offline: services.connectivity.isOffline(),
        readiness,
      });
    },
    handlePwaInstallChange: screenRouter.handlePwaInstallChange,
    handleLocaleChange: screenRouter.handleLocaleChange,
    dispose,
  };
}
