/**
 * Synced phase timer engine (countdown, input, results auto-advance),
 * pause/resume, timer extensions, and incoming guest timer synchronization.
 */

import { canStartTeamGame } from "@/engine/teams";
import { t } from "@/i18n";
import {
  type AudioCue,
  type GameSettings,
  isUntimedRound,
  type RoomState,
  resolveResultsAutoAdvanceSec,
} from "@/types";
import { announcePolite } from "../announcer";
import { roomEngineLoader } from "../loaders/engineLoaders";
import type { ResultsAutoAdvancePauseReason } from "../screens/results";
import {
  countActivePlayers,
  MAX_ROUND_EXTENSIONS,
  ROUND_EXTENSION_MS,
  type SessionServices,
  type SessionState,
} from "./types";

const RESULTS_AUTO_ADVANCE_EXTENSION_MS = 10_000;

interface PhaseTimerDeps {
  state: Pick<
    SessionState,
    "room" | "role" | "isSoloSession" | "activeDailyChallenge" | "mountedView"
  >;
  services: Pick<SessionServices, "isDisposed">;
  playCue: (cue: AudioCue, stepIndex?: number) => void;
  broadcastHostRoom: (options?: { immediateStorage?: boolean }) => void;
  syncAmbientMusic: () => void;
  beginInputPhase: (expectedToken: number) => void;
  finalizeRound: () => Promise<void>;
  advanceFromResults: () => void;
  pauseBotTimeouts: () => void;
  resumeBotTimeouts: () => void;
  fastForwardPendingBots: () => void;
  areAllActiveHumansSubmitted: (targetRoom: RoomState) => boolean;
  isBotsFastForwarding: () => boolean;
}

export function createPhaseTimer(deps: PhaseTimerDeps) {
  const {
    state,
    services,
    playCue,
    broadcastHostRoom,
    syncAmbientMusic,
    beginInputPhase,
    finalizeRound,
    advanceFromResults,
    pauseBotTimeouts,
    resumeBotTimeouts,
    fastForwardPendingBots,
    areAllActiveHumansSubmitted,
    isBotsFastForwarding,
  } = deps;

  let phaseTimerInterval: number | null = null;
  let timerAnchorPerfMs = 0;
  let timerAnchorRemainingMs = 0;
  let timerTotalDurationMs = 0;
  let lastTickWholeSec = -1;
  let roundExtensionsUsed = 0;
  let resultsAutoAdvanceStartedToken = -1;
  let resultsRevealCompletedToken = -1;
  let resultsAutoAdvancePauseReason: ResultsAutoAdvancePauseReason | null = null;

  const stopPhaseTimer = (): void => {
    if (phaseTimerInterval !== null) {
      window.clearInterval(phaseTimerInterval);
      phaseTimerInterval = null;
    }
    lastTickWholeSec = -1;
  };

  const hasActivePhaseTimer = (): boolean => phaseTimerInterval !== null;

  const getRoundExtensionsUsed = (): number => roundExtensionsUsed;
  const setRoundExtensionsUsed = (count: number): void => {
    roundExtensionsUsed = count;
  };

  const getResultsRevealCompletedToken = (): number => resultsRevealCompletedToken;
  const setResultsRevealCompletedToken = (token: number): void => {
    resultsRevealCompletedToken = token;
  };

  const getResultsAutoAdvancePauseReason = (): ResultsAutoAdvancePauseReason | null =>
    resultsAutoAdvancePauseReason;
  const setResultsAutoAdvancePauseReason = (reason: ResultsAutoAdvancePauseReason | null): void => {
    resultsAutoAdvancePauseReason = reason;
  };

  const resetResultsAutoAdvanceTracking = (): void => {
    resultsAutoAdvanceStartedToken = -1;
    resultsRevealCompletedToken = -1;
    resultsAutoAdvancePauseReason = null;
  };

  const computeCurrentRemainingMs = (): number => {
    if (!state.room) return 0;
    if (
      state.room.phase !== "countdown" &&
      state.room.phase !== "input" &&
      state.room.phase !== "results"
    ) {
      return 0;
    }
    if (phaseTimerInterval !== null) {
      return Math.max(
        0,
        Math.round(timerAnchorRemainingMs - (performance.now() - timerAnchorPerfMs)),
      );
    }
    return Math.max(0, state.room.roundRemainingMs);
  };

  const getInputTotalDurationMs = (target: RoomState): number =>
    target.roundTotalDurationMs > 0
      ? target.roundTotalDurationMs
      : target.settings.roundDurationSec * 1000;

  const computeSyncedRemainingMs = (incoming: RoomState, serverNow?: number): number => {
    if (incoming.isPaused) {
      return Math.max(0, incoming.roundRemainingMs);
    }
    if (typeof incoming.roundEndsAt === "number" && Number.isFinite(incoming.roundEndsAt)) {
      const now =
        typeof serverNow === "number" && Number.isFinite(serverNow) ? serverNow : Date.now();
      return Math.max(0, incoming.roundEndsAt - now);
    }
    return Math.max(0, incoming.roundRemainingMs);
  };

  const getEffectiveResultsAutoAdvanceSec = (settings: GameSettings): number =>
    resolveResultsAutoAdvanceSec(settings, {
      soloMode: state.isSoloSession,
      dailyChallenge: Boolean(state.activeDailyChallenge),
    });

  const canAutoAdvanceFromResults = (targetRoom: RoomState): boolean => {
    if (state.isSoloSession || state.activeDailyChallenge) return false;
    if (targetRoom.phase !== "results" || targetRoom.scoringError) return false;
    const autoAdvanceSec = getEffectiveResultsAutoAdvanceSec(targetRoom.settings);
    if (autoAdvanceSec <= 0) return false;
    const isFinalRound = targetRoom.round >= targetRoom.settings.roundsCount;
    if (isFinalRound) return true;
    return countActivePlayers(targetRoom) >= 2 && canStartTeamGame(targetRoom).canStart;
  };

  const syncResultsAutoAdvanceView = (remainingMs: number, totalMs: number): void => {
    if (!state.room) return;
    broadcastHostRoom();
    state.mountedView?.results?.patch(state.room);
    state.mountedView?.results?.updateAutoAdvanceTimer(remainingMs, totalMs);
  };

  const stopResultsAutoAdvance = (): void => {
    stopPhaseTimer();
    resultsAutoAdvancePauseReason = null;
    if (!state.room || state.role !== "host") return;
    state.room.isPaused = false;
    state.room.roundRemainingMs = 0;
    state.room.roundTotalDurationMs = 0;
    state.room.roundEndsAt = null;
    syncResultsAutoAdvanceView(0, 0);
  };

  const startSyncedPhaseTimer = (
    phase: "countdown" | "input" | "results",
    remainingMs: number,
    totalMs: number,
    expectedToken: number,
  ): void => {
    stopPhaseTimer();
    timerAnchorPerfMs = performance.now();
    timerAnchorRemainingMs = Math.max(0, remainingMs);
    timerTotalDurationMs = Math.max(1000, totalMs);
    lastTickWholeSec = Math.ceil(timerAnchorRemainingMs / 1000);

    const tick = (): void => {
      if (services.isDisposed() || !state.room) {
        stopPhaseTimer();
        return;
      }
      if (
        state.room.phase !== phase ||
        ((phase === "input" || phase === "results") && state.room.isPaused)
      ) {
        stopPhaseTimer();
        return;
      }

      const elapsed = performance.now() - timerAnchorPerfMs;
      const leftMs = Math.max(0, timerAnchorRemainingMs - elapsed);
      const wholeSec = Math.ceil(leftMs / 1000);

      if (phase === "countdown") {
        state.mountedView?.countdown?.updateSeconds(Math.max(1, wholeSec));
        if (wholeSec < lastTickWholeSec && wholeSec >= 1) {
          playCue("countdown_tick");
        }
        lastTickWholeSec = wholeSec;
        if (leftMs <= 0) {
          stopPhaseTimer();
          if (state.role === "host") {
            beginInputPhase(expectedToken);
          }
        }
      } else if (phase === "input") {
        state.mountedView?.input?.updateTimer(leftMs, timerTotalDurationMs);
        if (wholeSec < lastTickWholeSec && wholeSec <= 5 && wholeSec >= 1) {
          playCue("timer_urgent");
        }
        lastTickWholeSec = wholeSec;
        if (leftMs <= 0) {
          stopPhaseTimer();
          if (state.role === "host") {
            void finalizeRound();
          }
        }
      } else {
        if (state.role === "host" && !canAutoAdvanceFromResults(state.room)) {
          stopResultsAutoAdvance();
          return;
        }
        state.mountedView?.results?.updateAutoAdvanceTimer(leftMs, timerTotalDurationMs);
        lastTickWholeSec = wholeSec;
        if (leftMs <= 0) {
          stopPhaseTimer();
          if (
            state.role === "host" &&
            state.room.roundToken === expectedToken &&
            state.room.phase === "results" &&
            canAutoAdvanceFromResults(state.room)
          ) {
            advanceFromResults();
          }
        }
      }
    };

    // Initial paint
    if (phase === "countdown") {
      state.mountedView?.countdown?.updateSeconds(Math.max(1, lastTickWholeSec));
      playCue("countdown_tick");
    } else if (phase === "input") {
      state.mountedView?.input?.updateTimer(timerAnchorRemainingMs, timerTotalDurationMs);
    } else {
      state.mountedView?.results?.updateAutoAdvanceTimer(
        timerAnchorRemainingMs,
        timerTotalDurationMs,
      );
    }

    phaseTimerInterval = window.setInterval(tick, 100);
  };

  const isActiveUntimedRound = (): boolean =>
    Boolean(
      state.room &&
        isUntimedRound(state.room.settings, {
          soloMode: state.isSoloSession,
          dailyChallenge: Boolean(state.activeDailyChallenge),
        }),
    );

  const pauseRound = (): void => {
    if (!state.room || state.role !== "host" || isActiveUntimedRound()) return;
    if (state.room.phase !== "input" || state.room.isFinalizingRound || state.room.isPaused) return;

    const remainingMs = computeCurrentRemainingMs();
    stopPhaseTimer();
    pauseBotTimeouts();

    state.room.isPaused = true;
    state.room.roundRemainingMs = remainingMs;
    state.room.roundEndsAt = null;

    broadcastHostRoom();
    syncAmbientMusic();
    state.mountedView?.input?.patchRoom(state.room);
    state.mountedView?.input?.updateTimer(
      state.room.roundRemainingMs,
      state.room.roundTotalDurationMs || state.room.settings.roundDurationSec * 1000,
    );
    announcePolite(t("input.roundPausedSr"));
  };

  const resumeRound = (): void => {
    if (!state.room || state.role !== "host" || isActiveUntimedRound()) return;
    if (state.room.phase !== "input" || state.room.isFinalizingRound || !state.room.isPaused)
      return;

    const remainingMs = Math.max(0, state.room.roundRemainingMs);
    const totalMs = Math.max(
      1000,
      state.room.roundTotalDurationMs || state.room.settings.roundDurationSec * 1000,
    );

    state.room.isPaused = false;
    state.room.roundEndsAt = Date.now() + remainingMs;

    if (roomEngineLoader.get()?.areAllActiveSubmitted(state.room) || remainingMs <= 0) {
      void finalizeRound();
      return;
    }

    startSyncedPhaseTimer("input", remainingMs, totalMs, state.room.roundToken);
    if (areAllActiveHumansSubmitted(state.room) && !isBotsFastForwarding()) {
      fastForwardPendingBots();
    } else {
      resumeBotTimeouts();
    }
    broadcastHostRoom();
    syncAmbientMusic();
    state.mountedView?.input?.patchRoom(state.room);
    state.mountedView?.input?.updateTimer(remainingMs, totalMs);
    state.mountedView?.input?.focusInput();
    announcePolite(t("input.roundResumedSr"));
  };

  const togglePauseRound = (): void => {
    if (!state.room || state.role !== "host" || isActiveUntimedRound()) return;
    if (state.room.isPaused) {
      resumeRound();
    } else if (!state.activeDailyChallenge) {
      pauseRound();
    }
  };

  const applyExtendedPhaseTimer = (
    phase: "input" | "results",
    nextRemainingMs: number,
    nextTotalMs: number,
  ): void => {
    if (!state.room) return;
    state.room.roundRemainingMs = nextRemainingMs;
    state.room.roundTotalDurationMs = nextTotalMs;

    if (!state.room.isPaused) {
      state.room.roundEndsAt = Date.now() + nextRemainingMs;
      if (phaseTimerInterval !== null) {
        timerAnchorPerfMs = performance.now();
        timerAnchorRemainingMs = nextRemainingMs;
        timerTotalDurationMs = Math.max(1000, nextTotalMs);
        lastTickWholeSec = Math.ceil(nextRemainingMs / 1000);
      } else {
        startSyncedPhaseTimer(phase, nextRemainingMs, nextTotalMs, state.room.roundToken);
      }
    } else {
      state.room.roundEndsAt = null;
      timerTotalDurationMs = Math.max(1000, nextTotalMs);
    }
  };

  const extendRoundTimer = (): void => {
    if (
      !state.room ||
      state.role !== "host" ||
      state.activeDailyChallenge ||
      isActiveUntimedRound()
    ) {
      return;
    }
    if (state.room.phase !== "input" || state.room.isFinalizingRound) return;
    if (roundExtensionsUsed >= MAX_ROUND_EXTENSIONS) return;

    roundExtensionsUsed += 1;
    const currentRemainingMs = computeCurrentRemainingMs();
    const nextRemainingMs = currentRemainingMs + ROUND_EXTENSION_MS;
    const baseTotalMs =
      state.room.roundTotalDurationMs > 0
        ? state.room.roundTotalDurationMs
        : state.room.settings.roundDurationSec * 1000;
    const nextTotalMs = baseTotalMs + ROUND_EXTENSION_MS;

    applyExtendedPhaseTimer("input", nextRemainingMs, nextTotalMs);

    broadcastHostRoom();
    state.mountedView?.input?.patchRoom(state.room);
    state.mountedView?.input?.updateTimer(nextRemainingMs, nextTotalMs);
  };

  const startResultsAutoAdvanceIfEligible = (): void => {
    if (!state.room || state.role !== "host") return;
    if (!canAutoAdvanceFromResults(state.room)) return;
    if (resultsAutoAdvanceStartedToken === state.room.roundToken) return;

    const autoAdvanceSec = getEffectiveResultsAutoAdvanceSec(state.room.settings);
    const durationMs = autoAdvanceSec * 1000;
    if (durationMs <= 0) return;

    resultsAutoAdvanceStartedToken = state.room.roundToken;
    resultsAutoAdvancePauseReason = null;
    state.room.isPaused = false;
    state.room.roundRemainingMs = durationMs;
    state.room.roundTotalDurationMs = durationMs;
    state.room.roundEndsAt = Date.now() + durationMs;

    startSyncedPhaseTimer("results", durationMs, durationMs, state.room.roundToken);
    syncResultsAutoAdvanceView(durationMs, durationMs);
  };

  const pauseResultsAutoAdvance = (reason?: ResultsAutoAdvancePauseReason): void => {
    if (!state.room || state.role !== "host" || state.room.phase !== "results") return;
    if (state.room.isPaused) {
      if (
        (reason === "kick" || reason === "transfer") &&
        (resultsAutoAdvancePauseReason === "kick" ||
          resultsAutoAdvancePauseReason === "transfer") &&
        resultsAutoAdvancePauseReason !== reason
      ) {
        resultsAutoAdvancePauseReason = reason;
        syncResultsAutoAdvanceView(state.room.roundRemainingMs, state.room.roundTotalDurationMs);
      }
      return;
    }
    if (!canAutoAdvanceFromResults(state.room)) return;
    if (state.room.roundTotalDurationMs <= 0 && phaseTimerInterval === null) return;

    const remainingMs = computeCurrentRemainingMs();
    stopPhaseTimer();

    state.room.isPaused = true;
    state.room.roundRemainingMs = remainingMs;
    state.room.roundEndsAt = null;
    resultsAutoAdvancePauseReason = reason ?? null;

    syncResultsAutoAdvanceView(remainingMs, state.room.roundTotalDurationMs);
    const remainingSec = Math.max(0, Math.ceil(remainingMs / 1000));
    announcePolite(
      reason === "insights"
        ? t("results.srPausedInsights")
        : reason === "kick"
          ? t("results.srPausedKick")
          : reason === "transfer"
            ? t("results.srPausedTransfer")
            : t("results.srPausedManual", { sec: remainingSec }),
    );
  };

  const clearResultsAutoAdvanceKickPauseReason = (): void => {
    if (resultsAutoAdvancePauseReason !== "kick" && resultsAutoAdvancePauseReason !== "transfer") {
      return;
    }
    resultsAutoAdvancePauseReason = null;
    if (state.room && state.role === "host" && state.room.phase === "results") {
      state.mountedView?.results?.patch(state.room);
    }
  };

  const resumeResultsAutoAdvance = (): void => {
    if (
      !state.room ||
      state.role !== "host" ||
      state.room.phase !== "results" ||
      !state.room.isPaused
    ) {
      return;
    }
    if (!canAutoAdvanceFromResults(state.room)) return;

    const remainingMs = Math.max(0, state.room.roundRemainingMs);
    const autoAdvanceSec = getEffectiveResultsAutoAdvanceSec(state.room.settings);
    const totalMs = Math.max(1000, state.room.roundTotalDurationMs || autoAdvanceSec * 1000);

    state.room.isPaused = false;
    resultsAutoAdvancePauseReason = null;

    if (remainingMs <= 0) {
      advanceFromResults();
      return;
    }

    state.room.roundEndsAt = Date.now() + remainingMs;
    startSyncedPhaseTimer("results", remainingMs, totalMs, state.room.roundToken);
    syncResultsAutoAdvanceView(remainingMs, totalMs);
    const remainingSec = Math.max(0, Math.ceil(remainingMs / 1000));
    announcePolite(t("results.srResumed", { sec: remainingSec }));
  };

  const togglePauseResultsAutoAdvance = (): void => {
    if (!state.room || state.role !== "host" || state.room.phase !== "results") return;
    if (state.room.isPaused) {
      resumeResultsAutoAdvance();
    } else {
      pauseResultsAutoAdvance();
    }
  };

  const extendResultsAutoAdvance = (): void => {
    if (!state.room || state.role !== "host" || state.room.phase !== "results") return;
    if (!canAutoAdvanceFromResults(state.room)) return;
    if (state.room.roundTotalDurationMs <= 0 && phaseTimerInterval === null) return;

    const currentRemainingMs = computeCurrentRemainingMs();
    const nextRemainingMs = currentRemainingMs + RESULTS_AUTO_ADVANCE_EXTENSION_MS;
    const autoAdvanceSec = getEffectiveResultsAutoAdvanceSec(state.room.settings);
    const baseTotalMs =
      state.room.roundTotalDurationMs > 0 ? state.room.roundTotalDurationMs : autoAdvanceSec * 1000;
    const nextTotalMs = baseTotalMs + RESULTS_AUTO_ADVANCE_EXTENSION_MS;

    applyExtendedPhaseTimer("results", nextRemainingMs, nextTotalMs);
    syncResultsAutoAdvanceView(nextRemainingMs, nextTotalMs);
    const remainingSec = Math.max(0, Math.ceil(nextRemainingMs / 1000));
    announcePolite(t("results.srExtended10s", { sec: remainingSec }));
  };

  const stopResultsAutoAdvanceIfIneligible = (targetRoom: RoomState): boolean => {
    if (
      !canAutoAdvanceFromResults(targetRoom) &&
      (phaseTimerInterval !== null || targetRoom.roundTotalDurationMs > 0 || targetRoom.isPaused)
    ) {
      stopResultsAutoAdvance();
      return true;
    }
    return false;
  };

  const freezePausedInputTimer = (incoming: RoomState, totalMs: number): void => {
    stopPhaseTimer();
    const frozenRemainingMs = Math.min(totalMs, Math.max(0, incoming.roundRemainingMs));
    timerTotalDurationMs = Math.max(1000, totalMs);
    state.mountedView?.input?.updateTimer(frozenRemainingMs, totalMs);
  };

  const syncIncomingResultsTimer = (incoming: RoomState, serverNow?: number): void => {
    const autoAdvanceSec = resolveResultsAutoAdvanceSec(incoming.settings);
    const hasSyncedTimer =
      autoAdvanceSec > 0 &&
      (incoming.roundRemainingMs > 0 ||
        incoming.roundEndsAt !== null ||
        (incoming.isPaused && incoming.roundTotalDurationMs > 0));

    if (!hasSyncedTimer) {
      stopPhaseTimer();
      state.mountedView?.results?.updateAutoAdvanceTimer(0, 0);
      return;
    }

    const totalMs = Math.max(1000, incoming.roundTotalDurationMs || autoAdvanceSec * 1000);
    if (incoming.isPaused) {
      stopPhaseTimer();
      const frozenRemainingMs = Math.min(totalMs, Math.max(0, incoming.roundRemainingMs));
      timerTotalDurationMs = totalMs;
      state.mountedView?.results?.updateAutoAdvanceTimer(frozenRemainingMs, totalMs);
      return;
    }

    const syncedRemainingMs = Math.min(totalMs, computeSyncedRemainingMs(incoming, serverNow));
    if (phaseTimerInterval === null) {
      startSyncedPhaseTimer("results", syncedRemainingMs, totalMs, incoming.roundToken);
    } else {
      const currentLocalRemainingMs = computeCurrentRemainingMs();
      if (
        totalMs !== timerTotalDurationMs ||
        Math.abs(syncedRemainingMs - currentLocalRemainingMs) > 1500
      ) {
        timerAnchorPerfMs = performance.now();
        timerAnchorRemainingMs = syncedRemainingMs;
        timerTotalDurationMs = totalMs;
        lastTickWholeSec = Math.ceil(syncedRemainingMs / 1000);
        state.mountedView?.results?.updateAutoAdvanceTimer(syncedRemainingMs, timerTotalDurationMs);
      }
    }
  };

  const syncIncomingCountdownDrift = (incoming: RoomState, serverNow?: number): void => {
    const totalMs = Math.max(1, incoming.settings.countdownSec) * 1000;
    const syncedRemainingMs = Math.min(totalMs, computeSyncedRemainingMs(incoming, serverNow));

    if (phaseTimerInterval === null) {
      startSyncedPhaseTimer("countdown", syncedRemainingMs, totalMs, incoming.roundToken);
    } else {
      const currentLocalRemainingMs = computeCurrentRemainingMs();
      if (Math.abs(syncedRemainingMs - currentLocalRemainingMs) > 1500) {
        timerAnchorPerfMs = performance.now();
        timerAnchorRemainingMs = syncedRemainingMs;
      }
    }
  };

  const syncIncomingInputDrift = (incoming: RoomState, serverNow?: number): void => {
    const totalMs = getInputTotalDurationMs(incoming);
    if (incoming.isPaused) {
      freezePausedInputTimer(incoming, totalMs);
      return;
    }
    const syncedRemainingMs = Math.min(totalMs, computeSyncedRemainingMs(incoming, serverNow));

    if (phaseTimerInterval === null) {
      startSyncedPhaseTimer("input", syncedRemainingMs, totalMs, incoming.roundToken);
    } else {
      const currentLocalRemainingMs = computeCurrentRemainingMs();
      const normalizedTotalMs = Math.max(1000, totalMs);
      if (
        normalizedTotalMs !== timerTotalDurationMs ||
        Math.abs(syncedRemainingMs - currentLocalRemainingMs) > 1500
      ) {
        timerAnchorPerfMs = performance.now();
        timerAnchorRemainingMs = syncedRemainingMs;
        timerTotalDurationMs = normalizedTotalMs;
        lastTickWholeSec = Math.ceil(syncedRemainingMs / 1000);
        state.mountedView?.input?.updateTimer(syncedRemainingMs, timerTotalDurationMs);
      }
    }
  };

  return {
    stopPhaseTimer,
    hasActivePhaseTimer,
    getRoundExtensionsUsed,
    setRoundExtensionsUsed,
    getResultsRevealCompletedToken,
    setResultsRevealCompletedToken,
    getResultsAutoAdvancePauseReason,
    setResultsAutoAdvancePauseReason,
    resetResultsAutoAdvanceTracking,
    computeCurrentRemainingMs,
    getInputTotalDurationMs,
    computeSyncedRemainingMs,
    canAutoAdvanceFromResults,
    startSyncedPhaseTimer,
    pauseRound,
    resumeRound,
    togglePauseRound,
    extendRoundTimer,
    startResultsAutoAdvanceIfEligible,
    pauseResultsAutoAdvance,
    clearResultsAutoAdvanceKickPauseReason,
    togglePauseResultsAutoAdvance,
    extendResultsAutoAdvance,
    stopResultsAutoAdvanceIfIneligible,
    freezePausedInputTimer,
    syncIncomingResultsTimer,
    syncIncomingCountdownDrift,
    syncIncomingInputDrift,
  };
}
