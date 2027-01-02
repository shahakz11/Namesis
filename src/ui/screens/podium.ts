/**
 * Podium & Highlights Screen (`room.phase === "podium"`).
 *
 * Thin coordinator composing podium sub-modules:
 * - Responsive 3-column podium stage & tab switcher (`./podium/podiumStage`)
 * - Full standings & host moderation (`./podium/podiumStandingsCard`)
 * - Rematch, ready state, reactions, and share actions (`./podium/podiumActionsDock`)
 * - Daily summary & rollover countdown (`./podium/dailySummaryCard`)
 * - 3 Highlight cards (`./podium/highlightsGrid`) & lazy insights (`./podium/podiumInsightsController`)
 * - Round-by-round recap accordion (`./podium/roundRecapAccordion`)
 * - Share payload & scorecard image actions (`./podium/podiumShare`)
 * - Post-game PWA install prompt card (`./podium/installPromptCard`)
 */

import { Calendar, Trophy, Zap } from "lucide";
import { getCountryMeta } from "@/data/countryMeta";
import { getCountryCalibration } from "@/engine/calibration";
import { computePodium, computeTeamPodium } from "@/engine/scoring";
import { getLocale, t } from "@/i18n";
import type { SoloCareerStats } from "@/network/storage/soloStats";
import type { SoloRarestNameRecord } from "@/types";
import {
  type AppRole,
  type AudioCue,
  DEFAULT_COUNTRY_CODE,
  getOwnRecordValue,
  type ReactionEmoji,
  type RoomState,
  type UiLocale,
} from "@/types";
import { createDailyChallengeComparisonCard } from "../components/dailyChallengeComparison";
import { createSoloCareerStrip } from "../components/soloCareerStrip";
import { createSpectatorSeatBanner } from "../components/spectatorSeatBanner";
import { triggerConfetti } from "../confetti";
import { el, icon } from "../dom";
import type { DailyHubTab } from "../modals/dailySummaryModal";
import type { PwaInstallMode } from "../pwaInstall";
import { createDailySummaryCard, type PodiumDailyChallengeInfo } from "./podium/dailySummaryCard";
import { createHighlightsGrid } from "./podium/highlightsGrid";
import { createInstallPromptCard } from "./podium/installPromptCard";
import { createPodiumActionsDock } from "./podium/podiumActionsDock";
import { createPodiumInsightsController } from "./podium/podiumInsightsController";
import { createPodiumShare, type PodiumSoloChallengeInfo } from "./podium/podiumShare";
import { createPodiumStage } from "./podium/podiumStage";
import { createPodiumStandingsCard } from "./podium/podiumStandingsCard";
import { buildRoundRecapAccordion } from "./podium/roundRecapAccordion";

export type { PodiumDailyChallengeInfo };

interface PodiumCallbacks {
  onPlayAgain: () => void;
  onReturnHome: () => void;
  onNotify: (message: string) => void;
  onPlayCue: (cue: AudioCue) => void;
  onOpenDailyHub?: (initialTab: DailyHubTab) => void;
  onPlayTodayDaily?: () => void;
  onPlayNextUnplayed?: (dateKey: string) => void;
  onKickPlayer?: (playerId: string) => void;
  onTransferHost?: (playerId: string) => void;
  onToggleReady?: (ready: boolean) => void;
  onSendReaction?: (emoji: ReactionEmoji) => void;
  onInstallClick?: () => void;
  onDismissInstallPrompt?: () => void;
  onOpenBackup?: () => void;
  onClaimSeat?: () => boolean | undefined;
}

interface PodiumOptions {
  soloMode?: boolean;
  locale?: UiLocale;
  soloCareerStats?: SoloCareerStats | null;
  isNewBestScore?: boolean;
  isNewRarestName?: boolean;
  soloMatchRarestName?: SoloRarestNameRecord | null;
  dailyChallenge?: PodiumDailyChallengeInfo | null;
  soloChallenge?: PodiumSoloChallengeInfo | null;
  /** Suppress mount-time fanfare audio and confetti (e.g. during live UI language switch). */
  suppressCelebration?: boolean;
  installMode?: PwaInstallMode;
  showInstallPrompt?: boolean;
  relayFailoverActive?: boolean;
}

export interface PodiumView {
  element: HTMLElement;
  patch: (room: RoomState) => void;
  resetClaimPending?: () => void;
  setInstallPromptState: (mode: PwaInstallMode, show: boolean) => void;
  dispose?: () => void;
}

export function createPodiumScreen(
  room: RoomState,
  role: AppRole,
  localPlayerId: string | null,
  shareUrl: string,
  callbacks: PodiumCallbacks,
  options: PodiumOptions = {},
): PodiumView {
  const isHost = role === "host";
  const soloMode = Boolean(options.soloMode);
  const isGuestPlayer = role === "player" && !soloMode;
  const calibration = getCountryCalibration(room.settings.country);
  const players = Object.values(room.players);
  const podiumEntries = computePodium(players, calibration);

  // Trigger podium celebration audio + reduced-motion-safe confetti (skipped on live locale re-render)
  if (!options.suppressCelebration) {
    callbacks.onPlayCue("podium_fanfare");
    triggerConfetti("podium");
  }

  const dailyChallenge = options.dailyChallenge ?? null;
  const soloChallenge = soloMode && !dailyChallenge ? (options.soloChallenge ?? null) : null;
  const activeUiLocale = options.locale ?? getLocale();
  const country = room.settings.country ?? DEFAULT_COUNTRY_CODE;
  const isTeamMode =
    !soloMode &&
    !dailyChallenge &&
    room.settings.teamMode === true &&
    Boolean(room.teams && Object.keys(room.teams).length > 0);
  const teamPodiumEntries =
    isTeamMode && room.teams
      ? computeTeamPodium(room.teams, players, {
          roundResults: room.roundResults,
          calibration,
        })
      : [];
  const localPlayerInitial = localPlayerId
    ? getOwnRecordValue(room.players, localPlayerId)
    : undefined;
  const localTeamId = localPlayerInitial?.teamId ?? null;

  const headerHeading = el("h1", {
    className: "text-3xl sm:text-4xl font-black brand-wordmark",
    text: dailyChallenge
      ? t("podium.dailyHeading")
      : isTeamMode
        ? t("podium.teamHeading")
        : t("podium.heading"),
  });

  const header = el(
    "header",
    { className: "text-center space-y-2 pt-2" },
    el(
      "div",
      {
        id: soloChallenge ? "podium-solo-seed-badge" : undefined,
        className:
          "inline-flex items-center gap-2 px-4 py-1.5 rounded-full bg-amber-400/15 border border-amber-400/40 text-amber-200 text-xs font-bold",
        dataset: soloChallenge ? { soloSeed: soloChallenge.seed } : undefined,
      },
      icon(dailyChallenge ? Calendar : soloChallenge ? Zap : Trophy, "w-4 h-4 text-amber-300"),
      dailyChallenge
        ? el(
            "span",
            {},
            t("podium.dailyPrefix"),
            el("bdi", { attrs: { dir: "ltr" }, text: `#${dailyChallenge.puzzleNumber}` }),
            t("podium.roundsBullet", { count: room.settings.roundsCount }),
          )
        : soloChallenge
          ? el(
              "span",
              {},
              t("podium.soloSeedPrefix", { count: room.settings.roundsCount }),
              el("bdi", {
                className: "font-mono",
                attrs: { dir: "ltr" },
                text: `#${soloChallenge.seed}`,
              }),
            )
          : el("span", { text: t("podium.gameOverRounds", { count: room.settings.roundsCount }) }),
    ),
    headerHeading,
  );

  const podiumShare = createPodiumShare({
    room,
    country,
    calibration,
    localPlayerId,
    shareUrl,
    soloMode,
    locale: options.locale,
    isNewBestScore: options.isNewBestScore,
    soloMatchRarestName: options.soloMatchRarestName,
    dailyChallenge,
    soloChallenge,
    onNotify: callbacks.onNotify,
  });

  const soloChallengeComparisonCard = soloChallenge?.challenger
    ? createDailyChallengeComparisonCard({
        id: "podium-solo-challenge-comparison",
        playerScore: localPlayerInitial?.score ?? 0,
        targetScore: soloChallenge.challenger.targetScore,
        challengerName: soloChallenge.challenger.challengerName,
      })
    : null;

  const dailySummary = createDailySummaryCard({
    dailyChallenge,
    country,
    activeUiLocale,
    getSharePayload: podiumShare.getSharePayload,
    shareScorecardImage: podiumShare.shareScorecardImage,
    onNotify: callbacks.onNotify,
    onPlayTodayDaily: callbacks.onPlayTodayDaily,
    onReturnHome: callbacks.onReturnHome,
  });

  const podiumStage = createPodiumStage({
    isTeamMode,
    podiumEntries,
    teamPodiumEntries,
    localPlayerId,
    localTeamId,
    soloMode,
    isNewBestScore: options.isNewBestScore,
    onTabChange: () => {
      podiumStandingsCard.resetAndRender();
    },
  });

  // 3 Highlight Cards & lazy NameInsightsCard controller
  const countryMeta = getCountryMeta(room.settings.country, activeUiLocale);
  const hasBigBlunder = Boolean(
    room.mostCommonOverall && room.mostCommonOverall.count >= calibration.bigBlunderThreshold,
  );
  const showDuplicateTelepathy = !hasBigBlunder && room.totalDuplicateCollisions > 0;

  const podiumInsights = createPodiumInsightsController({
    room,
    country,
    countryMeta,
    showDuplicateTelepathy,
    allowShare: !dailyChallenge,
    shareUrl,
    onNotify: callbacks.onNotify,
  });

  const highlightsGrid = createHighlightsGrid({
    room,
    country,
    countryMeta,
    showDuplicateTelepathy,
    insightsController: podiumInsights,
  });

  const soloCareerStrip =
    soloMode && options.soloCareerStats && options.soloCareerStats.gamesPlayed >= 1
      ? createSoloCareerStrip(options.soloCareerStats, {
          id: "podium-solo-stats-strip",
          country,
          isNewBestScore: options.isNewBestScore,
          isNewRarestName: options.isNewRarestName,
        })
      : null;

  const roundRecapAccordion = buildRoundRecapAccordion(room, localPlayerId, activeUiLocale);

  const podiumActionsDock = createPodiumActionsDock({
    initialRoom: room,
    isHost,
    soloMode,
    isGuestPlayer,
    localPlayerId,
    localPlayerInitialScore: localPlayerInitial?.score ?? 0,
    dailyChallenge,
    soloChallenge,
    shareRow: podiumShare.shareRow,
    shareImageBtnWrapper: podiumShare.shareImageBtnWrapper,
    onPlayAgain: callbacks.onPlayAgain,
    onReturnHome: callbacks.onReturnHome,
    onOpenDailyHub: callbacks.onOpenDailyHub,
    onPlayNextUnplayed: callbacks.onPlayNextUnplayed,
    onToggleReady: callbacks.onToggleReady,
    onSendReaction: callbacks.onSendReaction,
  });

  const podiumStandingsCard = createPodiumStandingsCard({
    initialRoom: room,
    isHost,
    soloMode,
    hasDailyChallenge: Boolean(dailyChallenge),
    isTeamMode,
    localPlayerId,
    isNewBestScore: options.isNewBestScore,
    relayFailoverActive: options.relayFailoverActive,
    getActiveTab: podiumStage.getActiveTab,
    getFallbackFocusTargets: podiumActionsDock.getStandingsFocusFallbacks,
    onKickPlayer: callbacks.onKickPlayer,
    onTransferHost: callbacks.onTransferHost,
  });

  podiumStandingsCard.render(room);

  const installPrompt = createInstallPromptCard({
    initialInstallMode: options.installMode,
    initialShowInstallPrompt: options.showInstallPrompt,
    getDismissFocusFallback: () => podiumActionsDock.homeButton,
    onInstallClick: callbacks.onInstallClick,
    onDismissInstallPrompt: callbacks.onDismissInstallPrompt,
    onOpenBackup: callbacks.onOpenBackup,
  });

  const spectatorSeatBanner =
    role === "spectator" && !soloMode && !dailyChallenge && callbacks.onClaimSeat
      ? createSpectatorSeatBanner(room, {
          layout: "compact",
          copyVariant: "nextRematch",
          onClaimSeat: callbacks.onClaimSeat,
          getFocusFallback: () => podiumActionsDock.homeButton,
        })
      : null;

  const main = el(
    "div",
    {
      className: "relative z-10 flex-1 w-full max-w-4xl mx-auto px-4 pb-10 pt-2 space-y-6",
    },
    header,
    spectatorSeatBanner?.element ?? null,
    dailySummary.element,
    podiumStage.tabBar,
    podiumStage.grid,
    soloChallengeComparisonCard,
    highlightsGrid,
    podiumInsights.slot,
    soloCareerStrip,
    podiumStandingsCard.element,
    roundRecapAccordion,
    podiumActionsDock.element,
    installPrompt.element,
  );

  return {
    element: main,
    patch: (nextRoom: RoomState) => {
      spectatorSeatBanner?.sync(nextRoom);
      podiumStandingsCard.render(nextRoom);
      podiumActionsDock.sync(nextRoom);
    },
    resetClaimPending: () => {
      spectatorSeatBanner?.resetPending();
    },
    setInstallPromptState: installPrompt.setInstallPromptState,
    dispose: () => {
      podiumStandingsCard.dispose();
      dailySummary.dispose();
      podiumInsights.dispose();
      podiumActionsDock.dispose();
      podiumShare.dispose();
    },
  };
}
