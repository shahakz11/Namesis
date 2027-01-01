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

  const databaseCache = createDatabaseCache({
    state,
    services,
    broadcastHostRoom: () => persistence.broadcastHostRoom(),
    getSelectedHomeCountry: profile.getSelectedHomeCountry,
  });

  const overlays = createRoomOverlays({
    state,
    dom,
    services,
    profile,
    leaveToHome: () => lifecycle.leaveToHome(),
  });

  const persistence = createSessionPersistence({
    state,
    services,
    computeCurrentRemainingMs: () => phaseTimer.computeCurrentRemainingMs(),
  });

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
    recordHostSubmission: (playerId, targetRound, rawGuess) =>
      roundOrchestrator.recordHostSubmission(playerId, targetRound, rawGuess),
  });

  const phaseTimer = createPhaseTimer({
    state,
    services,
    playCue,
    broadcastHostRoom: persistence.broadcastHostRoom,
    syncAmbientMusic: () => screenRouter.syncAmbientMusic(),
    beginInputPhase: (expectedToken) => roundOrchestrator.beginInputPhase(expectedToken),
    finalizeRound: () => roundOrchestrator.finalizeRound(),
    advanceFromResults: () => roundOrchestrator.advanceFromResults(),
    pauseBotTimeouts: botScheduler.pauseBotTimeouts,
    resumeBotTimeouts: botScheduler.resumeBotTimeouts,
    fastForwardPendingBots: botScheduler.fastForwardPendingBots,
    areAllActiveHumansSubmitted: botScheduler.areAllActiveHumansSubmitted,
    isBotsFastForwarding: botScheduler.isBotsFastForwarding,
  });

  const moderation = createModerationController({
    state,
    dom,
    services,
    profile,
    chrome,
    modals,
    getEffectiveRoomPeerStatus: overlays.getEffectiveRoomPeerStatus,
    broadcastHostRoom: persistence.broadcastHostRoom,
    patchActiveRoomView: () => screenRouter.patchActiveRoomView(),
    syncRoomHeaderChrome: () => screenRouter.syncRoomHeaderChrome(),
    deletePendingBotGuess: botScheduler.deletePendingBotGuess,
    stopResultsAutoAdvanceIfIneligible: phaseTimer.stopResultsAutoAdvanceIfIneligible,
    getResultsAutoAdvancePauseReason: phaseTimer.getResultsAutoAdvancePauseReason,
    clearResultsAutoAdvanceKickPauseReason: phaseTimer.clearResultsAutoAdvanceKickPauseReason,
    maybeAdvanceInputRound: () => roundOrchestrator.maybeAdvanceInputRound(),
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
    syncScreenView: () => screenRouter.syncScreenView(),
    patchActiveRoomView: () => screenRouter.patchActiveRoomView(),
    patchInputRoomView: () => screenRouter.patchInputRoomView(),
    leaveToHome: () => lifecycle.leaveToHome(),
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

  const lifecycle = createSessionLifecycle({
    state,
    dom,
    services,
    profile,
    home,
    chrome,
    modals,
    playCue,
    getSyncDb: databaseCache.getSyncDb,
    ensureHostDb: databaseCache.ensureHostDb,
    getNamesDbLoadErrToast: databaseCache.getNamesDbLoadErrToast,
    getEffectiveRoomPeerStatus: overlays.getEffectiveRoomPeerStatus,
    isHostAlertStatus: overlays.isHostAlertStatus,
    syncHostStatusBanner: overlays.syncHostStatusBanner,
    pushReactionBurst: overlays.pushReactionBurst,
    dispatchHostReactionBurst: overlays.dispatchHostReactionBurst,
    setReconnectOverlayVisible: overlays.setReconnectOverlayVisible,
    syncReconnectOverlay: overlays.syncReconnectOverlay,
    cancelPendingHostStorageSave: persistence.cancelPendingHostStorageSave,
    persistHostSessionNow: persistence.persistHostSessionNow,
    scheduleHostStorageSave: persistence.scheduleHostStorageSave,
    flushPendingHostStorageSave: persistence.flushPendingHostStorageSave,
    clearHostSessionAndCancel: persistence.clearHostSessionAndCancel,
    persistSoloDailyCheckpointNow: persistence.persistSoloDailyCheckpointNow,
    clearActiveSoloDailyCheckpoint: persistence.clearActiveSoloDailyCheckpoint,
    resetHostBatchPending: persistence.resetHostBatchPending,
    getHostBatchDepth: persistence.getHostBatchDepth,
    setHostBatchDepth: persistence.setHostBatchDepth,
    consumeHostBatchFlags: persistence.consumeHostBatchFlags,
    broadcastHostRoom: persistence.broadcastHostRoom,
    patchCurrentPlayerSession: persistence.patchCurrentPlayerSession,
    clearBotTimeouts: botScheduler.clearBotTimeouts,
    clearPendingBotGuesses: botScheduler.clearPendingBotGuesses,
    isAllActiveSubmitted: botScheduler.isAllActiveSubmitted,
    scheduleBotSubmissions: botScheduler.scheduleBotSubmissions,
    stopPhaseTimer: phaseTimer.stopPhaseTimer,
    setRoundExtensionsUsed: phaseTimer.setRoundExtensionsUsed,
    setResultsRevealCompletedToken: phaseTimer.setResultsRevealCompletedToken,
    getInputTotalDurationMs: phaseTimer.getInputTotalDurationMs,
    computeSyncedRemainingMs: phaseTimer.computeSyncedRemainingMs,
    startSyncedPhaseTimer: phaseTimer.startSyncedPhaseTimer,
    freezePausedInputTimer: phaseTimer.freezePausedInputTimer,
    syncIncomingResultsTimer: phaseTimer.syncIncomingResultsTimer,
    syncIncomingCountdownDrift: phaseTimer.syncIncomingCountdownDrift,
    syncIncomingInputDrift: phaseTimer.syncIncomingInputDrift,
    clearKickBlocklist: moderation.clearKickBlocklist,
    isPlayerBlockedFromRoom: moderation.isPlayerBlockedFromRoom,
    getHideRoomCode: moderation.getHideRoomCode,
    clearModerationModalRefs: moderation.clearModalRefs,
    clearPodiumRecords: roundOrchestrator.clearPodiumRecords,
    buildRankMap: roundOrchestrator.buildRankMap,
    ensureHostPlayer: roundOrchestrator.ensureHostPlayer,
    startRound: roundOrchestrator.startRound,
    beginInputPhase: roundOrchestrator.beginInputPhase,
    recordHostSubmission: roundOrchestrator.recordHostSubmission,
    returnPlayerFromAfk: roundOrchestrator.returnPlayerFromAfk,
    finalizeRound: roundOrchestrator.finalizeRound,
    syncHostAfterPlayerDeparture: roundOrchestrator.syncHostAfterPlayerDeparture,
    syncScreenView: () => screenRouter.syncScreenView(),
    applyActiveRoomViewPatch: () => screenRouter.applyActiveRoomViewPatch(),
    patchActiveRoomView: () => screenRouter.patchActiveRoomView(),
    showSessionLoadRecovery: (recoveryKey, onRetry) =>
      screenRouter.showSessionLoadRecovery(recoveryKey, onRetry),
  });

  const screenRouter = createScreenRouter({
    state,
    dom,
    services,
    profile,
    home,
    chrome,
    modals,
    playCue,
    ensureHostDb: databaseCache.ensureHostDb,
    getNamesDbLoadErrToast: databaseCache.getNamesDbLoadErrToast,
    relocalizeDefaultNickname: databaseCache.relocalizeDefaultNickname,
    syncStoredPlayerNicknames: databaseCache.syncStoredPlayerNicknames,
    relocalizeHostBots: databaseCache.relocalizeHostBots,
    getEffectiveRoomPeerStatus: overlays.getEffectiveRoomPeerStatus,
    handleHostReconnect: overlays.handleHostReconnect,
    syncHostStatusBanner: overlays.syncHostStatusBanner,
    sendLocalReaction: overlays.sendLocalReaction,
    clearReactionOverlay: overlays.clearReactionOverlay,
    hasReconnectOverlay: overlays.hasReconnectOverlay,
    rerenderReconnectOverlayForLocale: overlays.rerenderReconnectOverlayForLocale,
    isInHostBatch: persistence.isInHostBatch,
    markHostBatchViewPatch: persistence.markHostBatchViewPatch,
    broadcastHostRoom: persistence.broadcastHostRoom,
    patchCurrentPlayerSession: persistence.patchCurrentPlayerSession,
    addBotsToRoom: botScheduler.addBotsToRoom,
    flushPendingBotGuesses: botScheduler.flushPendingBotGuesses,
    hasActivePhaseTimer: phaseTimer.hasActivePhaseTimer,
    getRoundExtensionsUsed: phaseTimer.getRoundExtensionsUsed,
    getResultsRevealCompletedToken: phaseTimer.getResultsRevealCompletedToken,
    setResultsRevealCompletedToken: phaseTimer.setResultsRevealCompletedToken,
    getResultsAutoAdvancePauseReason: phaseTimer.getResultsAutoAdvancePauseReason,
    computeCurrentRemainingMs: phaseTimer.computeCurrentRemainingMs,
    getInputTotalDurationMs: phaseTimer.getInputTotalDurationMs,
    canAutoAdvanceFromResults: phaseTimer.canAutoAdvanceFromResults,
    togglePauseRound: phaseTimer.togglePauseRound,
    extendRoundTimer: phaseTimer.extendRoundTimer,
    startResultsAutoAdvanceIfEligible: phaseTimer.startResultsAutoAdvanceIfEligible,
    pauseResultsAutoAdvance: phaseTimer.pauseResultsAutoAdvance,
    clearResultsAutoAdvanceKickPauseReason: phaseTimer.clearResultsAutoAdvanceKickPauseReason,
    togglePauseResultsAutoAdvance: phaseTimer.togglePauseResultsAutoAdvance,
    extendResultsAutoAdvance: phaseTimer.extendResultsAutoAdvance,
    getHideRoomCode: moderation.getHideRoomCode,
    getActiveBlockedPlayers: moderation.getActiveBlockedPlayers,
    syncBlockedPlayersChrome: moderation.syncBlockedPlayersChrome,
    unblockPlayerFromRoom: moderation.unblockPlayerFromRoom,
    unblockAllPlayersFromRoom: moderation.unblockAllPlayersFromRoom,
    toggleRoomLock: moderation.toggleRoomLock,
    toggleHideRoomCode: moderation.toggleHideRoomCode,
    kickPlayerFromRoom: moderation.kickPlayerFromRoom,
    renamePlayerInRoom: moderation.renamePlayerInRoom,
    rerollPlayerNicknameInRoom: moderation.rerollPlayerNicknameInRoom,
    closeInviteModalIfInLobby: moderation.closeInviteModalIfInLobby,
    updateInviteModalSpectators: moderation.updateInviteModalSpectators,
    ensureHostPlayer: roundOrchestrator.ensureHostPlayer,
    startRound: roundOrchestrator.startRound,
    recordHostSubmission: roundOrchestrator.recordHostSubmission,
    returnPlayerFromAfk: roundOrchestrator.returnPlayerFromAfk,
    finalizeRound: roundOrchestrator.finalizeRound,
    retryFinalizeRound: roundOrchestrator.retryFinalizeRound,
    skipFailedRound: roundOrchestrator.skipFailedRound,
    advanceFromResults: roundOrchestrator.advanceFromResults,
    autoBalanceAndContinue: roundOrchestrator.autoBalanceAndContinue,
    endMatchEarly: roundOrchestrator.endMatchEarly,
    restartSameRoom: roundOrchestrator.restartSameRoom,
    clearSeatClaimTimeout: lifecycle.clearSeatClaimTimeout,
    pushRoomHistoryGuard: lifecycle.pushRoomHistoryGuard,
    isRelayFailoverActive: lifecycle.isRelayFailoverActive,
    leaveToHome: lifecycle.leaveToHome,
    exitRoomToHome: lifecycle.exitRoomToHome,
    requestRoomExit: lifecycle.requestRoomExit,
    handleManualHostTransfer: lifecycle.handleManualHostTransfer,
    claimOpenSeat: lifecycle.claimOpenSeat,
    createHostSession: lifecycle.createHostSession,
    startDailyChallengeSession: lifecycle.startDailyChallengeSession,
  });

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
