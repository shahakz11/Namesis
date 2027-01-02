/**
 * Solo and Daily Challenge checkpoint restore, deep-link acceptance, and session launch.
 */

import {
  getDailyDateKey,
  getDailyPuzzleNumber,
  isValidDailyDateKey,
  validateDailyDateKey,
} from "@/engine/dailyDate";
import type { NameDatabase } from "@/engine/database";
import { t } from "@/i18n";
import {
  clearDailyCheckpoint,
  clearSoloCheckpoint,
  loadDailyCheckpoint,
  loadSoloCheckpoint,
  type SavedSoloDailyCheckpoint,
} from "@/network/storage/checkpoints";
import { getDailyResultForDate, loadDailyChallengeState } from "@/network/storage/dailyHistory";
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/bootBridge";
import {
  type DailyChallengeDeepLink,
  DEFAULT_COUNTRY_CODE,
  type GameCountry,
  getOwnRecordValue,
  isUntimedRound,
  type RoomState,
  resolveGameCountry,
  type SoloChallengeDeepLink,
} from "@/types";
import { announcePolite } from "../announcer";
import {
  botsLoader,
  constraintsLoader,
  matchRecorderLoader,
  roomEngineLoader,
  scoringLoader,
} from "../loaders/engineLoaders";
import { openDailyOverwriteConfirmModal } from "../modals/dailyOverwriteConfirm";
import { openSoloOverwriteConfirmModal } from "../modals/soloOverwriteConfirm";
import { type LifecycleRuntimeState, resetHostSessionTransientState } from "./lifecycleRuntime";
import {
  attachSoloChallengerToCheckpoint,
  isMatchingSoloCheckpoint,
  restoreSoloChallengeFromCheckpoint,
} from "./soloChallengeHelpers";
import {
  type CreateHostSessionOptions,
  hostPlayerIdFor,
  MAX_ROUND_EXTENSIONS,
  ROUND_EXTENSION_MS,
  type SessionDomRefs,
  type SessionModalBridge,
  type SessionProfileBridge,
  type SessionServices,
  type SessionState,
} from "./types";

interface SoloDailySessionDeps {
  state: SessionState;
  runtime: LifecycleRuntimeState;
  dom: Pick<SessionDomRefs, "modalRoot">;
  services: Pick<SessionServices, "connectivity" | "sound" | "toastController" | "isDisposed">;
  profile: Pick<
    SessionProfileBridge,
    | "setSelectedHomeCountry"
    | "clearPendingDailyChallenge"
    | "clearPendingSoloChallenge"
    | "prefetchDeferredEnglishIfNeeded"
    | "clearUrlDailyParams"
  >;
  modals: Pick<SessionModalBridge, "openTodayDailySummaryModal">;
  database: {
    getSyncDb: (country?: GameCountry) => NameDatabase | null;
    ensureHostDb: (country?: GameCountry) => Promise<NameDatabase>;
    getNamesDbLoadErrToast: () => string;
  };
  persistence: {
    persistSoloDailyCheckpointNow: () => boolean;
  };
  bots: {
    scheduleBotSubmissions: (expectedToken: number, overrideDurationSec?: number) => void;
  };
  timer: {
    setRoundExtensionsUsed: (count: number) => void;
    startSyncedPhaseTimer: (
      phase: "countdown" | "input" | "results",
      remainingMs: number,
      totalMs: number,
      expectedToken: number,
    ) => void;
  };
  moderation: {
    clearKickBlocklist: () => void;
  };
  rounds: {
    clearPodiumRecords: () => void;
    buildRankMap: (targetRoom: RoomState) => Map<string, number>;
    finalizeRound: (options?: {
      flushPendingBots?: boolean;
      allowRetry?: boolean;
    }) => Promise<void>;
  };
  router: {
    syncScreenView: () => void;
    showSessionLoadRecovery: (recoveryKey: string, onRetry: () => void) => void;
  };
  teardownTransports: () => void;
  leaveToHome: () => void;
  createHostSession: (options: CreateHostSessionOptions) => void;
}

export function createSoloDailySession(deps: SoloDailySessionDeps) {
  const {
    state,
    runtime,
    dom,
    services,
    profile,
    modals,
    database,
    persistence,
    bots,
    timer,
    moderation,
    rounds,
    router,
    teardownTransports,
    leaveToHome,
    createHostSession,
  } = deps;
  const showToast = services.toastController.showToast;

  const resumeSoloDailyCheckpoint = (saved: SavedSoloDailyCheckpoint): void => {
    services.sound.unlock();
    teardownTransports();
    moderation.clearKickBlocklist();
    profile.prefetchDeferredEnglishIfNeeded();

    const finishResumeSoloDaily = (): void => {
      const roomEngine = roomEngineLoader.get();
      if (!roomEngine) return;

      const restoredRoom = roomEngine.cloneSavedHostRoomForResume(saved.room);
      const sessionCountry = resolveGameCountry(restoredRoom.settings.country);
      void database.ensureHostDb(sessionCountry).catch((err) => {
        reportDiagnostic("ui.db_preload", err, {
          failureStage: "session_restore",
          country: sessionCountry,
          errorKind: classifyErrorKind(err),
        });
        if (!services.isDisposed() && state.screen === "room" && state.role === "host") {
          showToast(database.getNamesDbLoadErrToast());
        }
      });

      state.role = "host";
      state.room = restoredRoom;
      state.screen = "room";
      state.isSoloSession = true;
      state.activeDailyChallenge =
        saved.kind === "daily" && saved.dailyChallenge
          ? {
              dateKey: saved.dailyChallenge.dateKey,
              puzzleNumber: saved.dailyChallenge.puzzleNumber,
              constraints: [...saved.dailyChallenge.constraints],
              challenger: saved.dailyChallenge.challenger ?? null,
            }
          : null;
      state.activeSoloChallenge = restoreSoloChallengeFromCheckpoint(saved, restoredRoom);
      state.restoredCheckpointOutcomes = [...saved.completedRoundOutcomes];
      state.hasPersistedSoloDailyCheckpoint = true;
      resetHostSessionTransientState(state, rounds.clearPodiumRecords);
      state.peerStatus = "offline";
      state.hostNickname = saved.hostNickname || t("app.defaultPlayerNick");
      const defaultHostId = hostPlayerIdFor(restoredRoom.code);
      if (getOwnRecordValue(restoredRoom.players, saved.localPlayerId)) {
        state.localPlayerId = saved.localPlayerId;
      } else if (getOwnRecordValue(restoredRoom.players, defaultHostId)) {
        state.localPlayerId = defaultHostId;
      } else {
        state.localPlayerId = Object.values(restoredRoom.players).find((p) => !p.isBot)?.id ?? null;
      }

      scoringLoader.prefetch();
      botsLoader.prefetch();
      state.previousRanks = restoredRoom.round <= 1 ? new Map() : rounds.buildRankMap(restoredRoom);

      if (restoredRoom.phase === "finalizing") {
        restoredRoom.isFinalizingRound = false;
        restoredRoom.scoringError = null;
        restoredRoom.isPaused = false;
        restoredRoom.roundRemainingMs = 0;
        timer.setRoundExtensionsUsed(0);
        state.pendingFlushBotsOnRetry = false;
        persistence.persistSoloDailyCheckpointNow();
        router.syncScreenView();
        void rounds.finalizeRound({ allowRetry: true });
        return;
      }

      if (restoredRoom.phase === "countdown") {
        const totalMs = Math.max(1, restoredRoom.settings.countdownSec) * 1000;
        const remainingMs = Math.max(
          1000,
          Math.min(totalMs, saved.roundRemainingMs > 0 ? saved.roundRemainingMs : totalMs),
        );
        restoredRoom.isPaused = false;
        restoredRoom.roundRemainingMs = remainingMs;
        restoredRoom.roundTotalDurationMs = totalMs;
        restoredRoom.roundEndsAt = Date.now() + remainingMs;
        timer.setRoundExtensionsUsed(0);
        persistence.persistSoloDailyCheckpointNow();
        router.syncScreenView();
        timer.startSyncedPhaseTimer("countdown", remainingMs, totalMs, restoredRoom.roundToken);
        return;
      }

      if (restoredRoom.phase === "input") {
        if (
          isUntimedRound(restoredRoom.settings, {
            soloMode: state.isSoloSession,
            dailyChallenge: Boolean(state.activeDailyChallenge),
          })
        ) {
          restoredRoom.isPaused = false;
          restoredRoom.roundRemainingMs = 0;
          restoredRoom.roundTotalDurationMs = 0;
          restoredRoom.roundEndsAt = null;
          timer.setRoundExtensionsUsed(0);
          persistence.persistSoloDailyCheckpointNow();
          router.syncScreenView();
          state.mountedView?.input?.focusInput();
          bots.scheduleBotSubmissions(restoredRoom.roundToken, 20);
          return;
        }
        const baseDurationMs = restoredRoom.settings.roundDurationSec * 1000;
        const totalMs = Math.max(baseDurationMs, restoredRoom.roundTotalDurationMs);
        restoredRoom.roundTotalDurationMs = totalMs;
        timer.setRoundExtensionsUsed(
          Math.max(
            0,
            Math.min(
              MAX_ROUND_EXTENSIONS,
              Math.round(Math.max(0, totalMs - baseDurationMs) / ROUND_EXTENSION_MS),
            ),
          ),
        );
        const savedRemaining =
          saved.roundRemainingMs > 0
            ? saved.roundRemainingMs
            : restoredRoom.roundRemainingMs > 0
              ? restoredRoom.roundRemainingMs
              : totalMs;
        const remainingMs = Math.max(1000, Math.min(totalMs, savedRemaining));
        // Freeze the round timer on checkpoint restore so background/eviction time never expires the round
        restoredRoom.isPaused = true;
        restoredRoom.roundRemainingMs = remainingMs;
        restoredRoom.roundEndsAt = null;
        persistence.persistSoloDailyCheckpointNow();
        router.syncScreenView();
        state.mountedView?.input?.updateTimer(remainingMs, totalMs);
        const botWindowSec = Math.min(
          Math.ceil(totalMs / 1000),
          Math.max(2, Math.ceil(remainingMs / 1000)),
        );
        bots.scheduleBotSubmissions(restoredRoom.roundToken, botWindowSec);
        return;
      }

      // results phase
      restoredRoom.isPaused = false;
      restoredRoom.roundRemainingMs = 0;
      restoredRoom.roundEndsAt = null;
      timer.setRoundExtensionsUsed(0);
      persistence.persistSoloDailyCheckpointNow();
      router.syncScreenView();
    };

    const proceedResumeSoloDaily = (): void => {
      matchRecorderLoader.prefetch();
      if (roomEngineLoader.get() && constraintsLoader.get()) {
        finishResumeSoloDaily();
        return;
      }
      const sessionGen = ++runtime.hostSessionGeneration;
      scoringLoader.prefetch();
      botsLoader.prefetch();
      void database.ensureHostDb(saved.country).catch(() => {
        // benign-catch: best-effort DB preload; finishResumeSoloDaily attaches diagnostics & toast
      });
      void Promise.all([roomEngineLoader.load(), constraintsLoader.load()]).then(
        () => {
          if (services.isDisposed() || sessionGen !== runtime.hostSessionGeneration) return;
          finishResumeSoloDaily();
        },
        () => {
          if (services.isDisposed() || sessionGen !== runtime.hostSessionGeneration) return;
          router.showSessionLoadRecovery("recovery:session:resume", () => {
            resumeSoloDailyCheckpoint(saved);
          });
        },
      );
    };

    if (services.connectivity.isOffline() && database.getSyncDb(saved.country) === null) {
      const sessionGen = ++runtime.hostSessionGeneration;
      void database.ensureHostDb(saved.country).then(
        () => {
          if (services.isDisposed() || sessionGen !== runtime.hostSessionGeneration) return;
          proceedResumeSoloDaily();
        },
        (err) => {
          if (services.isDisposed() || sessionGen !== runtime.hostSessionGeneration) return;
          reportDiagnostic("ui.db_preload", err, {
            failureStage: "offline_startup_guard",
            country: saved.country,
            errorKind: classifyErrorKind(err),
          });
          if (state.screen !== "home" || state.room !== null) {
            leaveToHome();
          }
          const msg = database.getNamesDbLoadErrToast();
          showToast(msg);
          announcePolite(msg);
        },
      );
      return;
    }

    proceedResumeSoloDaily();
  };

  const acceptDailyChallenge = (challenge: DailyChallengeDeepLink): void => {
    const dateStatus = validateDailyDateKey(challenge.dateKey, undefined, challenge.country);
    if (dateStatus !== "valid") {
      profile.clearPendingDailyChallenge();
      profile.clearUrlDailyParams();
      showToast(t(dateStatus === "future" ? "app.dailyDateFuture" : "app.dailyDatePreLaunch"));
      return;
    }
    profile.setSelectedHomeCountry(challenge.country);
    const dailyStorage = loadDailyChallengeState(undefined, challenge.country);
    if (getDailyResultForDate(dailyStorage, challenge.dateKey)) {
      modals.openTodayDailySummaryModal(challenge.country, {
        dateKey: challenge.dateKey,
        challenger: challenge,
      });
      return;
    }
    profile.clearPendingDailyChallenge();
    profile.clearUrlDailyParams();
    const savedDaily = loadDailyCheckpoint(challenge.country);
    if (savedDaily && savedDaily.dailyChallenge?.dateKey === challenge.dateKey) {
      resumeSoloDailyCheckpoint({
        ...savedDaily,
        dailyChallenge: {
          ...savedDaily.dailyChallenge,
          challenger: savedDaily.dailyChallenge.challenger ?? challenge,
        },
      });
      return;
    }
    const launchAcceptedDaily = (): void => {
      createHostSession({
        soloMode: true,
        dailyChallenge: {
          dateKey: challenge.dateKey,
          puzzleNumber: getDailyPuzzleNumber(challenge.dateKey),
          country: challenge.country,
          challenger: challenge,
        },
      });
    };
    if (savedDaily?.dailyChallenge && savedDaily.dailyChallenge.dateKey !== challenge.dateKey) {
      openDailyOverwriteConfirmModal(dom.modalRoot, {
        savedPuzzleNumber: savedDaily.dailyChallenge.puzzleNumber,
        savedRound: Math.max(1, savedDaily.room.round),
        savedRoundsCount: savedDaily.room.settings.roundsCount,
        targetPuzzleNumber: getDailyPuzzleNumber(challenge.dateKey),
        onResumeSaved: () => resumeSoloDailyCheckpoint(savedDaily),
        onConfirmReplace: () => {
          clearDailyCheckpoint(challenge.country);
          launchAcceptedDaily();
        },
      });
      return;
    }
    launchAcceptedDaily();
  };

  const acceptSoloChallenge = (challenge: SoloChallengeDeepLink): void => {
    profile.setSelectedHomeCountry(challenge.country);
    const savedSolo = loadSoloCheckpoint(challenge.country);
    if (savedSolo && isMatchingSoloCheckpoint(savedSolo, challenge)) {
      profile.clearPendingSoloChallenge();
      resumeSoloDailyCheckpoint(attachSoloChallengerToCheckpoint(savedSolo, challenge));
      return;
    }
    const launchAcceptedSolo = (): void => {
      profile.clearPendingSoloChallenge();
      clearSoloCheckpoint(challenge.country);
      createHostSession({ soloMode: true, soloChallenge: challenge });
    };
    if (savedSolo) {
      const savedScore =
        getOwnRecordValue(savedSolo.room.players, savedSolo.localPlayerId)?.score ?? 0;
      openSoloOverwriteConfirmModal(dom.modalRoot, {
        savedRound: Math.max(1, savedSolo.room.round),
        savedRoundsCount: savedSolo.room.settings.roundsCount,
        savedScore,
        targetSeed: challenge.seed,
        onResumeSaved: () => {
          profile.clearPendingSoloChallenge();
          resumeSoloDailyCheckpoint(savedSolo);
        },
        onConfirmReplace: launchAcceptedSolo,
      });
      return;
    }
    launchAcceptedSolo();
  };

  const startDailyChallengeSession = (
    country: GameCountry = DEFAULT_COUNTRY_CODE,
    targetDateKey?: string,
  ): void => {
    const todayDateKey = getDailyDateKey(undefined, country);
    const dateKey =
      targetDateKey && isValidDailyDateKey(targetDateKey) ? targetDateKey : todayDateKey;
    const dateStatus = validateDailyDateKey(dateKey, undefined, country);
    if (dateStatus !== "valid") {
      showToast(t(dateStatus === "future" ? "app.dailyDateFuture" : "app.dailyDatePreLaunch"));
      return;
    }
    const dailyStorage = loadDailyChallengeState(undefined, country);
    if (getDailyResultForDate(dailyStorage, dateKey)) {
      modals.openTodayDailySummaryModal(country, dateKey);
      return;
    }
    const savedDaily = loadDailyCheckpoint(country);
    if (savedDaily && savedDaily.dailyChallenge?.dateKey === dateKey) {
      resumeSoloDailyCheckpoint(savedDaily);
      return;
    }
    const launchFreshDaily = (): void => {
      createHostSession({
        soloMode: true,
        dailyChallenge: {
          dateKey,
          puzzleNumber: getDailyPuzzleNumber(dateKey),
          country,
        },
      });
    };
    if (savedDaily?.dailyChallenge && savedDaily.dailyChallenge.dateKey !== dateKey) {
      openDailyOverwriteConfirmModal(dom.modalRoot, {
        savedPuzzleNumber: savedDaily.dailyChallenge.puzzleNumber,
        savedRound: Math.max(1, savedDaily.room.round),
        savedRoundsCount: savedDaily.room.settings.roundsCount,
        targetPuzzleNumber: getDailyPuzzleNumber(dateKey),
        onResumeSaved: () => resumeSoloDailyCheckpoint(savedDaily),
        onConfirmReplace: () => {
          clearDailyCheckpoint(country);
          launchFreshDaily();
        },
      });
      return;
    }
    launchFreshDaily();
  };

  return {
    resumeSoloDailyCheckpoint,
    acceptDailyChallenge,
    acceptSoloChallenge,
    startDailyChallengeSession,
  };
}
