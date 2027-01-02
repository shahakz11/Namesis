/**
 * Active match screen mount builders:
 * countdown, input, results, and podium screens.
 */

import { CANONICAL_ORIGIN } from "@/config/site";
import { getCountryMeta } from "@/data/countryMeta";
import { findNextUnplayedDailyDateKey } from "@/engine/dailyArchive";
import { getDailyDateKey } from "@/engine/dailyDate";
import type { NameDatabase } from "@/engine/database";
import { t } from "@/i18n";
import { loadDailyChallengeState } from "@/network/storage/dailyHistory";
import { loadSoloCareerStats } from "@/network/storage/soloStats";
import { sanitizeBaseUrl } from "@/network/url";
import {
  type AudioCue,
  DEFAULT_COUNTRY_CODE,
  type GameCountry,
  type PlayerAvatar,
  type ReactionEmoji,
  type RoomState,
  resolveGameCountry,
} from "@/types";
import { runDeferredModule } from "../lazyLoader";
import { nameInsightsCardLoader } from "../loaders/componentLoaders";
import { nameInsightsDataLoader } from "../loaders/engineLoaders";
import {
  countdownScreenLoader,
  inputScreenLoader,
  podiumScreenLoader,
  resultsScreenLoader,
} from "../loaders/screenLoaders";
import type { PodiumDailyChallengeInfo } from "../screens/podium";
import type { ResultsAutoAdvancePauseReason } from "../screens/results";
import { clearShadowGuess } from "../shadowGuessStore";
import type {
  CreateHostSessionOptions,
  PhaseMountContext,
  SessionChromeBridge,
  SessionHomeBridge,
  SessionModalBridge,
  SessionServices,
  SessionState,
} from "./types";

interface MatchScreenMountsDeps {
  state: SessionState;
  services: Pick<
    SessionServices,
    | "toastController"
    | "connectivity"
    | "sound"
    | "pwaInstall"
    | "publicBaseUrl"
    | "isDisposed"
    | "getActiveUiLocale"
  >;
  home: Pick<SessionHomeBridge, "isLocaleRerender">;
  chrome: Pick<SessionChromeBridge, "handleInstallAction">;
  modals: Pick<SessionModalBridge, "openDailyHubModalForCountry" | "openStatsBackupModal">;
  playCue: (cue: AudioCue, stepIndex?: number) => void;
  overlays: {
    sendLocalReaction: (emoji: ReactionEmoji) => void;
  };
  bots: {
    flushPendingBotGuesses: (
      activeDb?: NameDatabase | null,
      allowDuringFinalizing?: boolean,
    ) => void;
  };
  timer: {
    setResultsRevealCompletedToken: (token: number) => void;
    getResultsAutoAdvancePauseReason: () => ResultsAutoAdvancePauseReason | null;
    computeCurrentRemainingMs: () => number;
    getInputTotalDurationMs: (target: RoomState) => number;
    togglePauseRound: () => void;
    extendRoundTimer: () => void;
    startResultsAutoAdvanceIfEligible: () => void;
    pauseResultsAutoAdvance: (reason?: ResultsAutoAdvancePauseReason) => void;
    clearResultsAutoAdvanceKickPauseReason: () => void;
    togglePauseResultsAutoAdvance: () => void;
    extendResultsAutoAdvance: () => void;
  };
  moderation: {
    kickPlayerFromRoom: (playerId: string) => void;
  };
  rounds: {
    recordHostSubmission: (playerId: string, targetRound: number, rawGuess: string) => void;
    returnPlayerFromAfk?: (playerId: string) => boolean;
    finalizeRound: (options?: {
      flushPendingBots?: boolean;
      allowRetry?: boolean;
    }) => Promise<void>;
    retryFinalizeRound: () => void;
    skipFailedRound: () => void;
    advanceFromResults: () => void;
    autoBalanceAndContinue?: () => void;
    endMatchEarly?: () => void;
    restartSameRoom: () => void;
  };
  lifecycle: {
    isRelayFailoverActive: () => boolean;
    requestRoomExit: () => void;
    handleManualHostTransfer: (targetPlayerId: string) => void;
    claimOpenSeat: (nextNickname?: string, nextAvatar?: PlayerAvatar) => boolean;
    createHostSession: (options: CreateHostSessionOptions) => void;
    startDailyChallengeSession: (country?: GameCountry, targetDateKey?: string) => void;
  };
}

export function createMatchScreenMounts(deps: MatchScreenMountsDeps) {
  const {
    state,
    services,
    home,
    chrome,
    modals,
    playCue,
    overlays,
    bots,
    timer,
    moderation,
    rounds,
    lifecycle,
  } = deps;
  const showToast = services.toastController.showToast;

  const mountCountdownScreen = (ctx: PhaseMountContext): void => {
    clearShadowGuess();
    const mountCountdown = (mod: typeof import("../screens/countdown")): void => {
      if (!ctx.isMountCurrent() || !state.room) return;
      const countdownView = mod.createCountdownScreen(
        state.room,
        Math.max(
          1,
          Math.ceil(state.room.roundRemainingMs / 1000) || state.room.settings.countdownSec,
        ),
        {
          locale: services.getActiveUiLocale(),
          dailyChallenge: Boolean(state.activeDailyChallenge),
        },
      );
      ctx.finishRoomMount(
        {
          key: ctx.viewKey,
          screen: "room",
          phase: "countdown",
          round: state.room.round,
          countdown: countdownView,
        },
        countdownView.element,
      );
      inputScreenLoader.prefetch();
    };

    runDeferredModule(countdownScreenLoader, mountCountdown, ctx.handleScreenLoadError);
  };

  const mountInputScreen = (ctx: PhaseMountContext): void => {
    const mountInput = (mod: typeof import("../screens/input"), isAsync: boolean): void => {
      if (!ctx.isMountCurrent() || !state.room) return;
      const inputView = mod.createInputScreen(
        state.room,
        state.role,
        state.localPlayerId,
        {
          onSubmitGuess: (guess) => {
            if (!state.room) return false;
            const targetRound = state.room.round;
            if (state.role === "host" && state.localPlayerId) {
              rounds.recordHostSubmission(state.localPlayerId, targetRound, guess);
              return true;
            }
            if (state.role === "player" && state.clientTransport) {
              const wasAlreadySoundedThisRound = state.submittedSoundRound === targetRound;
              if (!wasAlreadySoundedThisRound) {
                state.pendingPlayerSubmitRound = targetRound;
              }
              return state.clientTransport.submitGuess(targetRound, guess).then((delivered) => {
                const playedDuringSync =
                  !wasAlreadySoundedThisRound && state.submittedSoundRound === targetRound;
                if (state.pendingPlayerSubmitRound === targetRound) {
                  state.pendingPlayerSubmitRound = null;
                }
                if (
                  delivered &&
                  !services.isDisposed() &&
                  state.room &&
                  state.room.round === targetRound &&
                  !playedDuringSync
                ) {
                  state.submittedSoundRound = targetRound;
                  playCue("submit");
                }
                return delivered;
              });
            }
            return false;
          },
          onFinishRoundEarly: () => {
            bots.flushPendingBotGuesses();
            void rounds.finalizeRound({ flushPendingBots: true });
          },
          onTogglePause: () => {
            timer.togglePauseRound();
          },
          onExtendTimer: () => {
            timer.extendRoundTimer();
          },
          onRetryScoring: () => {
            rounds.retryFinalizeRound();
          },
          onSkipRound: () => {
            rounds.skipFailedRound();
          },
          onClaimSeat: () => lifecycle.claimOpenSeat(),
          onReturnFromAfk: () => {
            if (!state.room) return false;
            if (state.role === "host" && state.localPlayerId) {
              return rounds.returnPlayerFromAfk?.(state.localPlayerId) ?? false;
            }
            if (state.role === "player" && state.clientTransport) {
              const sent = state.clientTransport.returnFromAfk?.() ?? false;
              if (!sent) {
                showToast(t("input.awayReturnFailed"));
              }
              return sent;
            }
            return false;
          },
          onKickPlayer: (pid) => moderation.kickPlayerFromRoom(pid),
          onTransferHost: (pid) => lifecycle.handleManualHostTransfer(pid),
        },
        {
          soloMode: state.isSoloSession,
          dailyChallenge: state.activeDailyChallenge
            ? {
                dateKey: state.activeDailyChallenge.dateKey,
                puzzleNumber: state.activeDailyChallenge.puzzleNumber,
                isArchive:
                  state.activeDailyChallenge.dateKey !==
                  getDailyDateKey(undefined, resolveGameCountry(state.room.settings.country)),
              }
            : false,
          locale: services.getActiveUiLocale(),
          isOffline: () => services.connectivity.isOffline(),
          relayFailoverActive: lifecycle.isRelayFailoverActive(),
        },
      );
      ctx.finishRoomMount(
        {
          key: ctx.viewKey,
          screen: "room",
          phase: "input",
          round: state.room.round,
          input: inputView,
        },
        inputView.element,
      );
      if (isAsync && state.room.phase === "input") {
        const totalMs = timer.getInputTotalDurationMs(state.room);
        inputView.updateTimer(timer.computeCurrentRemainingMs(), totalMs);
        if (!state.room.isPaused) {
          inputView.focusInput();
        }
      }
      resultsScreenLoader.prefetch();
      if (getCountryMeta(resolveGameCountry(state.room.settings.country)).hasInsightsData) {
        nameInsightsDataLoader.prefetch();
        nameInsightsCardLoader.prefetch();
      }
    };

    runDeferredModule(inputScreenLoader, mountInput, ctx.handleScreenLoadError);
  };

  const mountResultsScreen = (ctx: PhaseMountContext): void => {
    const shouldSkipReveal = home.isLocaleRerender() || ctx.isSeatClaimRemount;
    const mountResults = (mod: typeof import("../screens/results")): void => {
      if (!ctx.isMountCurrent() || !state.room) return;
      const resultsView = mod.createResultsScreen(
        state.room,
        state.role,
        state.localPlayerId,
        state.previousRanks,
        {
          onNextRound: () => rounds.advanceFromResults(),
          onAutoBalanceAndContinue: rounds.autoBalanceAndContinue,
          onEndMatchEarly: rounds.endMatchEarly,
          onPlayCue: playCue,
          onKickPlayer: (pid) => moderation.kickPlayerFromRoom(pid),
          onTransferHost: (pid) => lifecycle.handleManualHostTransfer(pid),
          onSendReaction: state.isSoloSession
            ? undefined
            : (emoji) => overlays.sendLocalReaction(emoji),
          onRevealComplete: () => {
            if (state.room) {
              timer.setResultsRevealCompletedToken(state.room.roundToken);
            }
            timer.startResultsAutoAdvanceIfEligible();
          },
          onTogglePauseAutoAdvance: () => timer.togglePauseResultsAutoAdvance(),
          onExtendAutoAdvance: () => timer.extendResultsAutoAdvance(),
          onSmartPauseAutoAdvance: (reason) => timer.pauseResultsAutoAdvance(reason),
          onClearAutoAdvanceKickPause: () => timer.clearResultsAutoAdvanceKickPauseReason(),
          onClaimSeat: () => lifecycle.claimOpenSeat(),
          onNotify: showToast,
        },
        {
          soloMode: state.isSoloSession,
          dailyChallenge: Boolean(state.activeDailyChallenge),
          getAutoAdvancePauseReason: () => timer.getResultsAutoAdvancePauseReason(),
          locale: services.getActiveUiLocale(),
          skipReveal: shouldSkipReveal,
          shareUrl: sanitizeBaseUrl(services.publicBaseUrl) || CANONICAL_ORIGIN,
          relayFailoverActive: lifecycle.isRelayFailoverActive(),
        },
      );
      ctx.finishRoomMount(
        {
          key: ctx.viewKey,
          screen: "room",
          phase: "results",
          round: state.room.round,
          results: resultsView,
        },
        resultsView.element,
      );
      if (state.room.phase === "results") {
        const totalMs = state.room.roundTotalDurationMs;
        const remainingMs = timer.computeCurrentRemainingMs();
        if (totalMs > 0 || remainingMs > 0 || state.room.isPaused) {
          resultsView.patch(state.room);
          resultsView.updateAutoAdvanceTimer(remainingMs, totalMs);
        }
      }
      if (state.room.round >= state.room.settings.roundsCount) {
        podiumScreenLoader.prefetch();
      }
    };

    runDeferredModule(resultsScreenLoader, mountResults, ctx.handleScreenLoadError);
  };

  const mountPodiumScreen = (ctx: PhaseMountContext): void => {
    clearShadowGuess();
    const shouldSuppressCelebration = home.isLocaleRerender() || ctx.isSeatClaimRemount;
    const mountPodium = (mod: typeof import("../screens/podium")): void => {
      if (!ctx.isMountCurrent() || !state.room) return;
      const shareUrl = sanitizeBaseUrl(services.publicBaseUrl) || CANONICAL_ORIGIN;
      const podiumCountry = state.room.settings.country ?? DEFAULT_COUNTRY_CODE;
      const soloCareerStats = state.isSoloSession
        ? (state.lastSoloPodiumRecord?.stats ?? loadSoloCareerStats(podiumCountry))
        : null;
      const resolvedDailyPodiumInfo: PodiumDailyChallengeInfo | null = state.lastDailyPodiumInfo
        ? state.lastDailyPodiumInfo.isArchive
          ? {
              ...state.lastDailyPodiumInfo,
              nextUnplayedDateKey: findNextUnplayedDailyDateKey(
                getDailyDateKey(undefined, podiumCountry),
                loadDailyChallengeState(undefined, podiumCountry).history,
                { excludeDateKey: state.lastDailyPodiumInfo.dateKey },
              ),
            }
          : state.lastDailyPodiumInfo
        : null;
      const podiumView = mod.createPodiumScreen(
        state.room,
        state.role,
        state.localPlayerId,
        shareUrl,
        {
          onPlayAgain: () => {
            if (state.activeDailyChallenge) {
              lifecycle.createHostSession({ soloMode: true });
            } else {
              rounds.restartSameRoom();
            }
          },
          onReturnHome: () => {
            services.sound.unlock();
            lifecycle.requestRoomExit();
          },
          onOpenDailyHub: state.activeDailyChallenge
            ? (initialTab) =>
                modals.openDailyHubModalForCountry(
                  state.room?.settings.country ?? DEFAULT_COUNTRY_CODE,
                  initialTab,
                )
            : undefined,
          onPlayTodayDaily: state.activeDailyChallenge
            ? () => lifecycle.startDailyChallengeSession(podiumCountry)
            : undefined,
          onPlayNextUnplayed: state.activeDailyChallenge
            ? (dateKey) => lifecycle.startDailyChallengeSession(podiumCountry, dateKey)
            : undefined,
          onNotify: showToast,
          onPlayCue: (cue) => playCue(cue),
          onKickPlayer: (pid) => moderation.kickPlayerFromRoom(pid),
          onTransferHost: (pid) => lifecycle.handleManualHostTransfer(pid),
          onToggleReady: (ready) =>
            ctx.toggleLocalPlayerReady("podium", ready, (nextRoom) => podiumView.patch(nextRoom)),
          onSendReaction: state.isSoloSession
            ? undefined
            : (emoji) => overlays.sendLocalReaction(emoji),
          onInstallClick: () => {
            chrome.handleInstallAction();
          },
          onDismissInstallPrompt: () => {
            services.pwaInstall.dismissPodiumPrompt();
          },
          onOpenBackup: modals.openStatsBackupModal
            ? () => {
                modals.openStatsBackupModal?.();
              }
            : undefined,
          onClaimSeat: () => lifecycle.claimOpenSeat(),
        },
        {
          soloMode: state.isSoloSession,
          locale: services.getActiveUiLocale(),
          soloCareerStats: state.activeDailyChallenge ? null : soloCareerStats,
          isNewBestScore:
            state.isSoloSession && !state.activeDailyChallenge
              ? Boolean(state.lastSoloPodiumRecord?.isNewBestScore)
              : false,
          isNewRarestName:
            state.isSoloSession && !state.activeDailyChallenge
              ? Boolean(state.lastSoloPodiumRecord?.isNewRarestName)
              : false,
          soloMatchRarestName:
            state.isSoloSession && !state.activeDailyChallenge
              ? state.lastSoloMatchRarest
              : undefined,
          dailyChallenge: resolvedDailyPodiumInfo,
          soloChallenge:
            state.isSoloSession && !state.activeDailyChallenge && state.activeSoloChallenge
              ? {
                  seed: state.activeSoloChallenge.seed,
                  roundsCount: state.activeSoloChallenge.roundsCount,
                  constraintMode: state.activeSoloChallenge.constraintMode,
                  challenger: state.activeSoloChallenge.challenger ?? null,
                }
              : null,
          suppressCelebration: shouldSuppressCelebration,
          installMode: services.pwaInstall.getState().mode,
          showInstallPrompt: services.pwaInstall.getState().canShowPodiumPrompt,
          relayFailoverActive: lifecycle.isRelayFailoverActive(),
        },
      );
      ctx.finishRoomMount(
        {
          key: ctx.viewKey,
          screen: "room",
          phase: "podium",
          round: state.room.round,
          podium: podiumView,
        },
        podiumView.element,
      );
    };

    runDeferredModule(podiumScreenLoader, mountPodium, ctx.handleScreenLoadError);
  };

  return {
    mountCountdownScreen,
    mountInputScreen,
    mountResultsScreen,
    mountPodiumScreen,
  };
}
