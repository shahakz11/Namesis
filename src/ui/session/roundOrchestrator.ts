/**
 * Host round progression state machine (mutex + token guarded):
 * round startup, input phase transition, submissions, scoring finalization,
 * retry/skip recovery, podium advancement, and same-room restart.
 */

import { findNextUnplayedDailyDateKey } from "@/engine/dailyArchive";
import { DAILY_ROUNDS_COUNT, getDailyDateKey, validateDailyDateKey } from "@/engine/dailyDate";
import type { NameDatabase } from "@/engine/database";
import {
  generateSoloConstraintsWithSelector,
  generateSoloSeed,
  isValidSoloChallengeConstraintMode,
} from "@/engine/soloSeedFormat";
import { canStartTeamGame, ensureRoomTeams, pickSmallestTeamId } from "@/engine/teams";
import { t } from "@/i18n";
import { clearDailyCheckpoint, clearSoloCheckpoint } from "@/network/storage/checkpoints";
import { getEffectiveDailyStreak, loadDailyChallengeState } from "@/network/storage/dailyHistory";
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/bootBridge";
import {
  type AudioCue,
  DEFAULT_COUNTRY_CODE,
  type GameCountry,
  getOwnRecordValue,
  isUntimedRound,
  type RoomState,
  type RoundResult,
  resolveGameCountry,
  resolveRoundMultiplier,
  type ScoringErrorKind,
} from "@/types";
import { announcePolite } from "../announcer";
import {
  constraintsLoader,
  dailyEngineLoader,
  databaseLoader,
  matchRecorderLoader,
  roomEngineLoader,
  scoringLoader,
} from "../loaders/engineLoaders";
import type { ResultsAutoAdvancePauseReason } from "../screens/results";
import {
  countActivePlayers,
  getDefaultHostNickname,
  hostPlayerIdFor,
  type SessionProfileBridge,
  type SessionServices,
  type SessionState,
} from "./types";

interface RoundOrchestratorDeps {
  state: Pick<
    SessionState,
    | "room"
    | "role"
    | "localPlayerId"
    | "hostNickname"
    | "isSoloSession"
    | "activeDailyChallenge"
    | "activeSoloChallenge"
    | "hasPersistedSoloDailyCheckpoint"
    | "restoredCheckpointOutcomes"
    | "lastDailyPodiumInfo"
    | "lastSoloPodiumRecord"
    | "lastSoloMatchRarest"
    | "previousRanks"
    | "mountedView"
    | "roundStartGuardGeneration"
    | "pendingFlushBotsOnRetry"
  >;
  services: Pick<
    SessionServices,
    "connectivity" | "toastController" | "isDisposed" | "getActiveUiLocale"
  >;
  profile: Pick<SessionProfileBridge, "getPreferredAvatar">;
  playCue: (cue: AudioCue, stepIndex?: number) => void;
  getSyncDb: (country?: GameCountry) => NameDatabase | null;
  ensureHostDb: (country?: GameCountry) => Promise<NameDatabase>;
  getNamesDbLoadErrToast: () => string;
  getActiveCountry: (activeDb?: NameDatabase | null) => GameCountry;
  getActiveNormalizer: (activeDb?: NameDatabase | null) => {
    country: GameCountry;
    normalize: (raw: string) => string;
    toDedupeKey: (raw: string) => string;
  };
  broadcastHostRoom: (options?: { immediateStorage?: boolean }) => void;
  syncScreenView: () => void;
  patchActiveRoomView: () => void;
  patchInputRoomView: () => void;
  leaveToHome: () => void;
  stopPhaseTimer: () => void;
  computeCurrentRemainingMs: () => number;
  startSyncedPhaseTimer: (
    phase: "countdown" | "input" | "results",
    remainingMs: number,
    totalMs: number,
    expectedToken: number,
  ) => void;
  setRoundExtensionsUsed: (count: number) => void;
  setResultsAutoAdvancePauseReason: (reason: ResultsAutoAdvancePauseReason | null) => void;
  resetResultsAutoAdvanceTracking: () => void;
  stopResultsAutoAdvanceIfIneligible: (targetRoom: RoomState) => boolean;
  clearBotTimeouts: () => void;
  clearPendingBotGuesses: () => void;
  deletePendingBotGuess: (playerId: string) => void;
  scheduleBotSubmissions: (expectedToken: number, overrideDurationSec?: number) => void;
  fastForwardPendingBots: () => void;
  flushPendingBotGuesses: (activeDb?: NameDatabase | null, allowDuringFinalizing?: boolean) => void;
  areAllActiveHumansSubmitted: (targetRoom: RoomState) => boolean;
}

export function createRoundOrchestrator(deps: RoundOrchestratorDeps) {
  const {
    state,
    services,
    profile,
    playCue,
    getSyncDb,
    ensureHostDb,
    getNamesDbLoadErrToast,
    getActiveCountry,
    getActiveNormalizer,
    broadcastHostRoom,
    syncScreenView,
    patchActiveRoomView,
    patchInputRoomView,
    leaveToHome,
    stopPhaseTimer,
    computeCurrentRemainingMs,
    startSyncedPhaseTimer,
    setRoundExtensionsUsed,
    setResultsAutoAdvancePauseReason,
    resetResultsAutoAdvanceTracking,
    stopResultsAutoAdvanceIfIneligible,
    clearBotTimeouts,
    clearPendingBotGuesses,
    deletePendingBotGuess,
    scheduleBotSubmissions,
    fastForwardPendingBots,
    flushPendingBotGuesses,
    areAllActiveHumansSubmitted,
  } = deps;
  const showToast = services.toastController.showToast;

  const clearPodiumRecords = (): void => {
    state.lastDailyPodiumInfo = null;
    state.lastSoloPodiumRecord = null;
    state.lastSoloMatchRarest = null;
  };

  const buildRankMap = (targetRoom: RoomState): Map<string, number> => {
    const scoring = scoringLoader.get();
    if (!scoring) return new Map();
    return new Map(
      scoring
        .rankLeaderboard(Object.values(targetRoom.players), undefined, targetRoom.settings.country)
        .map((e) => [e.player.id, e.rank]),
    );
  };

  const ensureHostPlayer = (targetRoom: RoomState, enabled: boolean, rawNick: string): void => {
    const hId = hostPlayerIdFor(targetRoom.code);
    targetRoom.settings.hostPlays = enabled;

    if (enabled) {
      const existing = getOwnRecordValue(targetRoom.players, hId);
      const desired = rawNick.trim().slice(0, 18) || getDefaultHostNickname();
      state.hostNickname = desired;
      const roomEngine = roomEngineLoader.get();
      const safeNick = roomEngine
        ? roomEngine.disambiguateNickname(
            desired,
            targetRoom.players,
            hId,
            services.getActiveUiLocale(),
          )
        : desired;
      const preferredAvatar = profile.getPreferredAvatar();
      let hostTeamId = existing?.teamId;
      if (targetRoom.settings.teamMode === true) {
        ensureRoomTeams(targetRoom, services.getActiveUiLocale());
        if (!hostTeamId || !getOwnRecordValue(targetRoom.teams, hostTeamId)) {
          hostTeamId = pickSmallestTeamId(targetRoom);
        }
      }
      targetRoom.players[hId] = existing
        ? {
            ...existing,
            nickname: safeNick,
            avatarEmoji: existing.avatarEmoji ?? preferredAvatar.emoji,
            avatarColor: existing.avatarColor ?? preferredAvatar.color,
            connected: true,
            isHost: true,
            ...(hostTeamId ? { teamId: hostTeamId } : {}),
          }
        : {
            id: hId,
            nickname: safeNick,
            score: 0,
            isBot: false,
            isHost: true,
            avatarEmoji: preferredAvatar.emoji,
            avatarColor: preferredAvatar.color,
            connected: true,
            joinedMidRound: false,
            ...(hostTeamId ? { teamId: hostTeamId } : {}),
            streak: 0,
            validRounds: 0,
            firstPlaceCount: 0,
            bestRarityCount: null,
          };
      state.localPlayerId = hId;
    } else {
      delete targetRoom.players[hId];
      state.localPlayerId = null;
    }
  };

  const transitionRoomToResultsPhase = (targetRoom: RoomState): void => {
    targetRoom.isFinalizingRound = false;
    targetRoom.isPaused = false;
    targetRoom.roundRemainingMs = 0;
    targetRoom.roundTotalDurationMs = 0;
    targetRoom.roundEndsAt = null;
    setResultsAutoAdvancePauseReason(null);
    targetRoom.phase = "results";
    broadcastHostRoom({ immediateStorage: true });
    syncScreenView();
  };

  const finalizeRound = async (options?: {
    flushPendingBots?: boolean;
    allowRetry?: boolean;
  }): Promise<void> => {
    if (!state.room || state.role !== "host") return;
    if (state.room.isFinalizingRound) return;
    const canRetryFinalizing =
      state.room.phase === "finalizing" &&
      (Boolean(state.room.scoringError) || Boolean(options?.allowRetry));
    if (state.room.phase !== "input" && !canRetryFinalizing) return;

    const shouldFlushBots = Boolean(options?.flushPendingBots) || state.pendingFlushBotsOnRetry;
    state.pendingFlushBotsOnRetry = shouldFlushBots;

    // Immediate mutex lock & phase transition BEFORE any await
    state.room.isFinalizingRound = true;
    state.room.scoringError = null;
    state.room.isPaused = false;
    state.room.phase = "finalizing";
    state.room.roundRemainingMs = 0;
    state.room.roundEndsAt = null;
    setRoundExtensionsUsed(0);
    const token = state.room.roundToken;
    const targetRound = state.room.round;
    const roomCode = state.room.code;
    const isStaleFinalizingRound = (): boolean =>
      services.isDisposed() ||
      !state.room ||
      state.role !== "host" ||
      state.room.code !== roomCode ||
      state.room.roundToken !== token ||
      state.room.round !== targetRound;

    clearBotTimeouts();
    clearPendingBotGuesses();
    stopPhaseTimer();
    broadcastHostRoom({ immediateStorage: true });
    patchInputRoomView();

    const activePlayers = Object.values(state.room.players).filter((p) => !p.joinedMidRound);

    let results: RoundResult[] = [];
    let scoringModForApply: typeof import("@/engine/scoring") | null = null;
    let failureStage: ScoringErrorKind = "db_load_failed";
    try {
      const dbPromise = ensureHostDb(resolveGameCountry(state.room.settings.country));
      const scoringPromise = scoringLoader.load();
      const matchRecorderPromise = matchRecorderLoader.load();
      void scoringPromise.catch(() => {
        // benign-catch: handled when scoringPromise is awaited below
      });
      void matchRecorderPromise.catch(() => {
        // benign-catch: best-effort preload for podium match persistence
      });
      const activeDb = await dbPromise;
      if (isStaleFinalizingRound()) {
        return;
      }
      failureStage = "scoring_failed";
      const scoringMod = await scoringPromise;
      scoringModForApply = scoringMod;
      if (isStaleFinalizingRound() || !state.room) {
        return;
      }
      if (shouldFlushBots) {
        flushPendingBotGuesses(activeDb, true);
      }
      const submissions = state.room.submissions[targetRound] ?? {};
      const roundMultiplier = resolveRoundMultiplier(
        { round: targetRound, settings: state.room.settings },
        { dailyChallenge: Boolean(state.activeDailyChallenge) },
      );
      results = await scoringMod.scoreRound(
        activePlayers,
        submissions,
        state.room.constraint,
        activeDb,
        getActiveCountry(activeDb),
        { multiplier: roundMultiplier },
      );
    } catch (err) {
      reportDiagnostic("ui.round_scoring", err, {
        level: "error",
        failureStage,
        country: resolveGameCountry(state.room?.settings.country),
        phase: "room:finalizing",
        errorKind: classifyErrorKind(err),
      });
      if (isStaleFinalizingRound() || !state.room) {
        return;
      }
      // Hold in `finalizing` with preserved submissions and broadcast synced error state for recovery
      state.room.phase = "finalizing";
      state.room.isFinalizingRound = false;
      state.room.scoringError = {
        kind: failureStage,
        message:
          failureStage === "db_load_failed"
            ? services.connectivity.isOffline()
              ? t("se.dbOffline")
              : t("se.db")
            : t("se.calc"),
        occurredAt: Date.now(),
      };
      broadcastHostRoom({ immediateStorage: true });
      state.mountedView?.input?.patchRoom(state.room);
      return;
    }

    // Post-await guard: ensure host did not exit, reset, or start another round mid-await
    if (isStaleFinalizingRound() || !state.room) {
      return;
    }

    state.pendingFlushBotsOnRetry = false;
    state.room.scoringError = null;
    const newlyBenchedIds =
      scoringModForApply?.applyRoundResultsToRoom(state.room, targetRound, results, {
        skipAfkBenching: state.isSoloSession || Boolean(state.activeDailyChallenge),
      }) ?? [];
    transitionRoomToResultsPhase(state.room);
    if (newlyBenchedIds.length > 0 && state.room) {
      const benchedNames = newlyBenchedIds
        .map((id) => getOwnRecordValue(state.room?.players, id)?.nickname)
        .filter((name): name is string => Boolean(name));
      if (benchedNames.length === 1 && benchedNames[0]) {
        const msg = t("input.playerAutoBenched", { nickname: benchedNames[0] });
        showToast(msg);
        announcePolite(msg);
      } else if (benchedNames.length > 1) {
        const msg = t("input.playersAutoBenched", { names: benchedNames.join(", ") });
        showToast(msg);
        announcePolite(msg);
      }
    }
  };

  const maybeAdvanceInputRound = (): void => {
    if (!state.room) return;
    if (roomEngineLoader.get()?.areAllActiveSubmitted(state.room)) {
      void finalizeRound();
    } else if (areAllActiveHumansSubmitted(state.room)) {
      fastForwardPendingBots();
    }
  };

  const syncHostAfterPlayerDeparture = (): void => {
    if (
      state.room &&
      state.room.phase === "results" &&
      stopResultsAutoAdvanceIfIneligible(state.room)
    ) {
      return;
    }
    broadcastHostRoom();
    patchActiveRoomView();
    if (state.room && state.room.phase === "input" && !state.room.isPaused) {
      maybeAdvanceInputRound();
    }
  };

  const returnPlayerFromAfk = (playerId: string): boolean => {
    if (!state.room || state.role !== "host") return false;
    const player = getOwnRecordValue(state.room.players, playerId);
    if (!player || player.isBot || !player.isAfkBenched) return false;

    player.isAfkBenched = false;
    player.consecutiveMissedRounds = 0;

    broadcastHostRoom();
    patchActiveRoomView();
    const msg = t("input.playerReturnedFromAfk", { nickname: player.nickname });
    showToast(msg);
    announcePolite(msg);
    return true;
  };

  const UNTIMED_BOT_PACING_SEC = 20;

  const recordHostSubmission = (playerId: string, targetRound: number, rawGuess: string): void => {
    if (!state.room || state.role !== "host") return;
    const untimed = isUntimedRound(state.room.settings, {
      soloMode: state.isSoloSession,
      dailyChallenge: Boolean(state.activeDailyChallenge),
    });
    if (
      state.room.phase !== "input" ||
      state.room.isFinalizingRound ||
      state.room.isPaused ||
      state.room.round !== targetRound ||
      (!untimed && computeCurrentRemainingMs() <= 0)
    ) {
      return;
    }

    const player = getOwnRecordValue(state.room.players, playerId);
    if (!player || player.joinedMidRound) return;

    const roundSubs = state.room.submissions[targetRound] ?? {};

    const trimmed = String(rawGuess || "")
      .trim()
      .slice(0, 60);
    if (!trimmed) return;

    const wasAfkBenched = Boolean(player.isAfkBenched);
    player.consecutiveMissedRounds = 0;
    player.isAfkBenched = false;

    const normalizer = getActiveNormalizer();
    roundSubs[playerId] = {
      playerId,
      rawName: trimmed,
      normalizedName: normalizer.normalize(trimmed),
      submittedAt: Date.now(),
    };
    state.room.submissions[targetRound] = roundSubs;
    if (!state.room.submittedPlayerIds.includes(playerId)) {
      state.room.submittedPlayerIds = [...state.room.submittedPlayerIds, playerId];
    }
    deletePendingBotGuess(playerId);

    if (playerId === state.localPlayerId) {
      playCue("submit");
    }

    broadcastHostRoom();
    patchInputRoomView();

    if (wasAfkBenched) {
      const msg = t("input.playerReturnedFromAfk", { nickname: player.nickname });
      showToast(msg);
      announcePolite(msg);
    }

    maybeAdvanceInputRound();
  };

  const beginInputPhase = (expectedToken: number): void => {
    if (!state.room || state.role !== "host") return;
    if (state.room.phase !== "countdown" || state.room.roundToken !== expectedToken) return;

    const untimed = isUntimedRound(state.room.settings, {
      soloMode: state.isSoloSession,
      dailyChallenge: Boolean(state.activeDailyChallenge),
    });
    const durationMs = untimed ? 0 : state.room.settings.roundDurationSec * 1000;
    state.room.phase = "input";
    state.room.isPaused = false;
    setRoundExtensionsUsed(0);
    state.room.phaseStartedAt = Date.now();
    state.room.roundRemainingMs = durationMs;
    state.room.roundTotalDurationMs = durationMs;
    state.room.roundEndsAt = untimed ? null : state.room.phaseStartedAt + durationMs;

    playCue("round_start");
    broadcastHostRoom({ immediateStorage: true });
    syncScreenView();
    state.mountedView?.input?.focusInput();

    if (!untimed) {
      startSyncedPhaseTimer("input", durationMs, durationMs, expectedToken);
    }
    scheduleBotSubmissions(expectedToken, untimed ? UNTIMED_BOT_PACING_SEC : undefined);
  };

  const startRound = (targetRound?: number): void => {
    if (!state.room || state.role !== "host") return;

    const constraintsMod = constraintsLoader.get();
    if (!constraintsMod) {
      void constraintsLoader.load().then(() => {
        if (!services.isDisposed() && state.room && state.role === "host") {
          startRound(targetRound);
        }
      });
      return;
    }

    const roomEngineMod = roomEngineLoader.get();

    if (countActivePlayers(state.room) < 2) {
      showToast(t("app.minPlayersToStart"));
      return;
    }

    if (!canStartTeamGame(state.room).canStart) {
      showToast(t("lobby.teamNeedTwoSquads"));
      return;
    }

    if (!state.activeDailyChallenge && state.room.settings.constraintMode === "custom") {
      const roomCountry = resolveGameCountry(state.room.settings.country);
      const activeCustomPool = constraintsMod.normalizeCustomConstraintPool(
        state.room.settings.customConstraintPool,
        roomCountry,
      );
      if (activeCustomPool.length === 0) {
        showToast(t("app.customRuleRequired"));
        return;
      }
    }

    const guardCountry = resolveGameCountry(state.room.settings.country);
    if (services.connectivity.isOffline() && getSyncDb(guardCountry) === null) {
      const targetRoomCode = state.room.code;
      const targetPhase = state.room.phase;
      const targetRoundSnapshot = state.room.round;
      const startGen = ++state.roundStartGuardGeneration;
      void ensureHostDb(guardCountry).then(
        () => {
          if (
            services.isDisposed() ||
            startGen !== state.roundStartGuardGeneration ||
            !state.room ||
            state.role !== "host" ||
            state.room.code !== targetRoomCode ||
            state.room.phase !== targetPhase ||
            state.room.round !== targetRoundSnapshot ||
            resolveGameCountry(state.room.settings.country) !== guardCountry
          ) {
            return;
          }
          startRound(targetRound);
        },
        (err) => {
          if (
            services.isDisposed() ||
            startGen !== state.roundStartGuardGeneration ||
            !state.room ||
            state.role !== "host" ||
            state.room.code !== targetRoomCode ||
            resolveGameCountry(state.room.settings.country) !== guardCountry
          ) {
            return;
          }
          reportDiagnostic("ui.db_preload", err, {
            failureStage: "offline_round_start_guard",
            country: guardCountry,
            errorKind: classifyErrorKind(err),
          });
          if (state.activeDailyChallenge) {
            leaveToHome();
          }
          const msg = getNamesDbLoadErrToast();
          showToast(msg);
          announcePolite(msg);
        },
      );
      return;
    }

    clearBotTimeouts();
    clearPendingBotGuesses();
    stopPhaseTimer();

    if (typeof targetRound === "number") {
      state.room.round = targetRound;
    }

    // Snapshot ranks before this round for leaderboard arrows (skip Round 1 where all players start tied at 0)
    scoringLoader.prefetch();
    databaseLoader.prefetch();
    state.previousRanks = state.room.round <= 1 ? new Map() : buildRankMap(state.room);

    // Admit any mid-round joiners cleanly for the upcoming round and clear lobby readiness
    for (const p of Object.values(state.room.players)) {
      p.joinedMidRound = false;
      p.ready = false;
    }

    state.room.roundToken += 1;
    state.room.isFinalizingRound = false;
    state.room.scoringError = null;
    state.room.isPaused = false;
    setResultsAutoAdvancePauseReason(null);
    setRoundExtensionsUsed(0);
    state.pendingFlushBotsOnRetry = false;
    const token = state.room.roundToken;

    const roomCountry = resolveGameCountry(state.room.settings.country);
    let nextConstraint = state.activeDailyChallenge
      ? (state.activeDailyChallenge.constraints[state.room.round - 1] ??
        constraintsMod.selectNextConstraint(state.room, state.room.round, Math.random, roomCountry))
      : constraintsMod.selectNextConstraint(state.room, state.room.round, Math.random, roomCountry);
    if (
      state.isSoloSession &&
      !state.activeDailyChallenge &&
      isValidSoloChallengeConstraintMode(state.room.settings.constraintMode) &&
      roomEngineMod
    ) {
      const currentSolo = state.activeSoloChallenge;
      const matchesCurrentSettings =
        currentSolo &&
        currentSolo.country === roomCountry &&
        currentSolo.roundsCount === state.room.settings.roundsCount &&
        currentSolo.constraintMode === state.room.settings.constraintMode &&
        currentSolo.constraints.length === state.room.settings.roundsCount;
      if (!matchesCurrentSettings) {
        const seed = currentSolo?.seed ?? generateSoloSeed();
        const constraints = generateSoloConstraintsWithSelector(
          seed,
          {
            country: roomCountry,
            roundsCount: state.room.settings.roundsCount,
            constraintMode: state.room.settings.constraintMode,
          },
          constraintsMod.selectNextConstraint,
          roomEngineMod.createRoomState,
        );
        state.activeSoloChallenge = {
          seed,
          country: roomCountry,
          roundsCount: state.room.settings.roundsCount,
          constraintMode: state.room.settings.constraintMode,
          constraints,
          challenger: null,
        };
      }
      nextConstraint =
        state.activeSoloChallenge?.constraints[state.room.round - 1] ?? nextConstraint;
    } else if (state.isSoloSession && !state.activeDailyChallenge) {
      state.activeSoloChallenge = null;
    }
    state.room.constraint = nextConstraint;
    state.room.roundConstraints = {
      ...(state.room.roundConstraints ?? {}),
      [state.room.round]: nextConstraint,
    };
    if (nextConstraint !== "none" && !state.room.usedConstraints.includes(nextConstraint)) {
      state.room.usedConstraints = [...state.room.usedConstraints, nextConstraint];
    }

    state.room.submissions[state.room.round] = {};
    state.room.submittedPlayerIds = [];

    const countdownMs = Math.max(1, state.room.settings.countdownSec) * 1000;
    state.room.phase = "countdown";
    state.room.phaseStartedAt = Date.now();
    state.room.roundRemainingMs = countdownMs;
    state.room.roundTotalDurationMs = countdownMs;
    state.room.roundEndsAt = state.room.phaseStartedAt + countdownMs;

    broadcastHostRoom({ immediateStorage: true });
    syncScreenView();
    startSyncedPhaseTimer("countdown", countdownMs, countdownMs, token);
    const preloadCountry = resolveGameCountry(state.room.settings.country);
    void ensureHostDb(preloadCountry).catch((err) => {
      reportDiagnostic("ui.db_preload", err, {
        failureStage: "preload",
        country: preloadCountry,
        errorKind: classifyErrorKind(err),
      });
    });
  };

  const retryFinalizeRound = (): void => {
    if (!state.room || state.role !== "host") return;
    if (
      state.room.phase !== "finalizing" ||
      state.room.isFinalizingRound ||
      !state.room.scoringError
    ) {
      return;
    }
    void finalizeRound({ allowRetry: true, flushPendingBots: state.pendingFlushBotsOnRetry });
  };

  const skipFailedRound = (): void => {
    if (!state.room || state.role !== "host") return;
    if (
      state.room.phase !== "finalizing" ||
      state.room.isFinalizingRound ||
      !state.room.scoringError
    ) {
      return;
    }

    const targetRound = state.room.round;
    state.pendingFlushBotsOnRetry = false;
    state.room.scoringError = null;
    const existingSkipped = state.room.skippedRounds ?? [];
    if (!existingSkipped.includes(targetRound)) {
      state.room.skippedRounds = [...existingSkipped, targetRound];
    }
    const scoringForSkip = scoringLoader.get();
    if (scoringForSkip) {
      scoringForSkip.applyRoundResultsToRoom(state.room, targetRound, []);
    } else {
      state.room.roundResults[targetRound] = [];
    }
    transitionRoomToResultsPhase(state.room);
  };

  const advanceFromResults = (): void => {
    if (!state.room || state.role !== "host" || state.room.phase !== "results") return;
    stopPhaseTimer();
    state.room.isPaused = false;
    state.room.roundEndsAt = null;
    state.room.roundRemainingMs = 0;
    state.room.roundTotalDurationMs = 0;
    setResultsAutoAdvancePauseReason(null);
    if (state.room.round >= state.room.settings.roundsCount) {
      const activeCountry = state.room.settings.country ?? DEFAULT_COUNTRY_CODE;
      const scoringMod = scoringLoader.get();
      const targetRoom = state.room;
      const resolveLocalPodiumStanding = (playerId: string) => {
        const soloPlayer = getOwnRecordValue(targetRoom.players, playerId);
        if (!soloPlayer || !scoringMod) return null;
        const standings = scoringMod.rankLeaderboard(
          Object.values(targetRoom.players),
          undefined,
          targetRoom.settings.country,
        );
        const soloEntry = standings.find((entry) => entry.player.id === playerId);
        return { soloPlayer, soloEntry, scoringMod };
      };
      if (state.activeDailyChallenge && state.localPlayerId) {
        const standing = resolveLocalPodiumStanding(state.localPlayerId);
        if (standing) {
          const { soloPlayer, soloEntry, scoringMod: activeScoring } = standing;
          const rounds = activeScoring.extractDailyRoundOutcomes(
            state.room,
            state.localPlayerId,
            DAILY_ROUNDS_COUNT,
          );
          const roundDetails = activeScoring.extractDailyRoundDetails(
            state.room,
            state.localPlayerId,
            DAILY_ROUNDS_COUNT,
          );
          const todayDateKey = getDailyDateKey(undefined, activeCountry);
          const isPlayableDate =
            validateDailyDateKey(state.activeDailyChallenge.dateKey, undefined, activeCountry) ===
            "valid";
          const isArchive = state.activeDailyChallenge.dateKey !== todayDateKey;
          if (isPlayableDate) {
            const matchRecorder = matchRecorderLoader.get();
            const recorded = matchRecorder?.recordDailyChallengeResult(
              {
                dateKey: state.activeDailyChallenge.dateKey,
                puzzleNumber: state.activeDailyChallenge.puzzleNumber,
                score: soloPlayer.score,
                rank: soloEntry?.rank ?? 1,
                rounds,
                roundDetails,
              },
              undefined,
              activeCountry,
            );
            if (recorded) {
              state.lastDailyPodiumInfo = {
                dateKey: state.activeDailyChallenge.dateKey,
                puzzleNumber: state.activeDailyChallenge.puzzleNumber,
                score: recorded.result.score,
                streak: isArchive ? 0 : getEffectiveDailyStreak(recorded.state, todayDateKey),
                bestStreak: recorded.state.bestStreak,
                rounds: recorded.result.rounds,
                challenger: state.activeDailyChallenge.challenger ?? null,
                isArchive,
                nextUnplayedDateKey: isArchive
                  ? findNextUnplayedDailyDateKey(todayDateKey, recorded.state.history, {
                      excludeDateKey: state.activeDailyChallenge.dateKey,
                    })
                  : null,
              };
            }
          } else {
            const existingState = loadDailyChallengeState(undefined, activeCountry);
            state.lastDailyPodiumInfo = {
              dateKey: state.activeDailyChallenge.dateKey,
              puzzleNumber: state.activeDailyChallenge.puzzleNumber,
              score: soloPlayer.score,
              streak: 0,
              bestStreak: existingState.bestStreak,
              rounds,
              challenger: state.activeDailyChallenge.challenger ?? null,
              isArchive: true,
              nextUnplayedDateKey: findNextUnplayedDailyDateKey(
                todayDateKey,
                existingState.history,
                { excludeDateKey: state.activeDailyChallenge.dateKey },
              ),
            };
          }
        }
      } else if (state.isSoloSession && state.localPlayerId) {
        const standing = resolveLocalPodiumStanding(state.localPlayerId);
        if (standing) {
          const { soloPlayer, soloEntry, scoringMod: activeScoring } = standing;
          const matchRarest = activeScoring.findPlayerRarestValidName(
            state.room,
            state.localPlayerId,
          );
          state.lastSoloMatchRarest = matchRarest;
          state.lastSoloPodiumRecord =
            matchRecorderLoader.get()?.recordSoloGameResult(
              {
                won: soloEntry?.rank === 1,
                score: soloPlayer.score,
                rarestName: matchRarest,
              },
              undefined,
              activeCountry,
            ) ?? null;
        }
      }
      if (state.activeDailyChallenge) {
        clearDailyCheckpoint(activeCountry);
        state.hasPersistedSoloDailyCheckpoint = false;
        state.restoredCheckpointOutcomes = [];
      } else if (state.isSoloSession) {
        clearSoloCheckpoint(activeCountry);
        state.hasPersistedSoloDailyCheckpoint = false;
        state.restoredCheckpointOutcomes = [];
      }
      state.room.phase = "podium";
      state.room.roundRemainingMs = 0;
      broadcastHostRoom({ immediateStorage: true });
      syncScreenView();
      return;
    }
    startRound(state.room.round + 1);
  };

  const restartSameRoom = (): void => {
    if (!state.room || state.role !== "host") return;
    clearBotTimeouts();
    clearPendingBotGuesses();
    stopPhaseTimer();
    resetResultsAutoAdvanceTracking();
    state.activeDailyChallenge = null;
    if (
      state.isSoloSession &&
      isValidSoloChallengeConstraintMode(state.room.settings.constraintMode)
    ) {
      const restartCountry = resolveGameCountry(state.room.settings.country);
      const dailyEngine = dailyEngineLoader.get();
      if (dailyEngine) {
        const freshSeed = generateSoloSeed();
        state.activeSoloChallenge = {
          seed: freshSeed,
          country: restartCountry,
          roundsCount: state.room.settings.roundsCount,
          constraintMode: state.room.settings.constraintMode,
          constraints: dailyEngine.generateSoloConstraints(freshSeed, {
            country: restartCountry,
            roundsCount: state.room.settings.roundsCount,
            constraintMode: state.room.settings.constraintMode,
          }),
          challenger: null,
        };
      } else {
        state.activeSoloChallenge = null;
      }
    } else {
      state.activeSoloChallenge = null;
    }
    clearPodiumRecords();

    state.room.roundToken += 1;
    state.room.isFinalizingRound = false;
    state.room.scoringError = null;
    state.room.skippedRounds = [];
    state.room.isPaused = false;
    setRoundExtensionsUsed(0);
    state.pendingFlushBotsOnRetry = false;
    state.room.phase = "lobby";
    state.room.round = 1;
    state.room.constraint = "none";
    state.room.usedConstraints = [];
    state.room.roundConstraints = {};
    state.room.submissions = {};
    state.room.submittedPlayerIds = [];
    state.room.roundResults = {};
    state.room.rarestOverall = null;
    state.room.mostCommonOverall = null;
    state.room.mostConsistentPlayer = null;
    state.room.totalDuplicateCollisions = 0;
    state.room.roundRemainingMs = 0;
    state.room.roundTotalDurationMs = state.room.settings.roundDurationSec * 1000;
    state.room.roundEndsAt = null;
    state.room.phaseStartedAt = null;
    state.previousRanks = new Map();

    for (const [id, p] of Object.entries(state.room.players)) {
      if (!p.isHost && !p.isBot && !p.connected) {
        delete state.room.players[id];
        continue;
      }
      p.score = 0;
      p.streak = 0;
      p.validRounds = 0;
      p.firstPlaceCount = 0;
      p.bestRarityCount = null;
      p.joinedMidRound = false;
      p.ready = false;
      p.consecutiveMissedRounds = 0;
      p.isAfkBenched = false;
    }

    if (state.room.spectators) {
      for (const [id, spec] of Object.entries(state.room.spectators)) {
        if (!spec.connected) {
          delete state.room.spectators[id];
        }
      }
    }

    broadcastHostRoom({ immediateStorage: true });
    syncScreenView();
    showToast(state.isSoloSession ? t("app.readyNewGameSolo") : t("app.readyNewGameParty"));
  };

  return {
    clearPodiumRecords,
    buildRankMap,
    ensureHostPlayer,
    startRound,
    beginInputPhase,
    maybeAdvanceInputRound,
    syncHostAfterPlayerDeparture,
    returnPlayerFromAfk,
    recordHostSubmission,
    finalizeRound,
    retryFinalizeRound,
    skipFailedRound,
    advanceFromResults,
    restartSameRoom,
  };
}
