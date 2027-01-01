/**
 * Podium & Highlights Screen (`room.phase === "podium"`).
 *
 * Thin coordinator composing podium sub-modules:
 * - Responsive 3-column podium stage & cumulative standings
 * - Daily summary & rollover countdown (`./podium/dailySummaryCard`)
 * - 3 Highlight cards (`./podium/highlightsGrid`) & lazy insights (`./podium/podiumInsightsController`)
 * - Round-by-round recap accordion (`./podium/roundRecapAccordion`)
 * - Share payload & scorecard image actions (`./podium/podiumShare`)
 * - Post-game PWA install prompt card (`./podium/installPromptCard`)
 */

import {
  Calendar,
  ChartColumn,
  Check,
  Crown,
  House,
  Play,
  RotateCcw,
  Sparkles,
  Trophy,
  Users,
  Zap,
} from "lucide";
import { getCountryMeta } from "@/data/countryMeta";
import { getCountryCalibration } from "@/engine/calibration";
import {
  computePodium,
  computeTeamPodium,
  rankLeaderboard,
  rankTeamLeaderboard,
} from "@/engine/scoring";
import { formatRankOrdinal, getLocale, t } from "@/i18n";
import { loadSingleKeyShortcutsEnabled } from "@/network/storage/preferences";
import type { SoloCareerStats } from "@/network/storage/soloStats";
import type { SoloRarestNameRecord } from "@/types";
import {
  type AppRole,
  type AudioCue,
  DEFAULT_COUNTRY_CODE,
  getOwnRecordValue,
  type PodiumEntry,
  type ReactionEmoji,
  type RoomState,
  type TeamPodiumEntry,
  type UiLocale,
} from "@/types";
import { announcePolite } from "../announcer";
import { createPlayerAvatarBadge } from "../components/avatarBadge";
import { createDailyChallengeComparisonCard } from "../components/dailyChallengeComparison";
import {
  createKickConfirmationController,
  createStandingsKickControls,
  KICK_ARMED_ROW_CLASS,
  reconcileStandingsKickRender,
} from "../components/kickPlayerButton";
import { createReactionTray } from "../components/reactions";
import { createSoloCareerStrip } from "../components/soloCareerStrip";
import { createSpectatorSeatBanner } from "../components/spectatorSeatBanner";
import { createTeamBadge, getTeamColorTokens } from "../components/teamBadge";
import {
  createStandingsTransferControls,
  createTransferConfirmPrompt,
  createTransferHostConfirmationController,
  isTransferEligiblePlayer,
  TRANSFER_ARMED_ROW_CLASS,
} from "../components/transferHostButton";
import { triggerConfetti } from "../confetti";
import { decorativeIcon, el, formatNumber, icon, shortcutKeycap, syncToggleButton } from "../dom";
import { mutateContainerPreservingFocus } from "../domFocus";
import type { DailyHubTab } from "../modals/dailySummaryModal";
import type { PwaInstallMode } from "../pwaInstall";
import { createDailySummaryCard, type PodiumDailyChallengeInfo } from "./podium/dailySummaryCard";
import { createHighlightsGrid } from "./podium/highlightsGrid";
import { createInstallPromptCard } from "./podium/installPromptCard";
import { createPodiumInsightsController } from "./podium/podiumInsightsController";
import { createPodiumShare, type PodiumSoloChallengeInfo } from "./podium/podiumShare";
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

function buildNewPersonalBestBadge(): HTMLElement {
  return el(
    "span",
    {
      id: "podium-new-best-badge",
      className:
        "inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-amber-400/20 border border-amber-300/60 text-amber-200 text-xs font-black shadow-sm",
    },
    icon(Sparkles, "w-3.5 h-3.5 text-amber-300 shrink-0"),
    el("span", { text: t("podium.newPersonalBest") }),
  );
}

function buildPodiumColumn(
  entry: PodiumEntry,
  slot: 1 | 2 | 3,
  isMe: boolean,
  useCenterFirstOrder: boolean,
  showNewBestBadge = false,
): HTMLElement {
  const medal = entry.rank === 1 ? "🥇" : entry.rank === 2 ? "🥈" : "🥉";
  const rankClasses =
    entry.rank === 1
      ? "podium-first sm:min-h-[235px] sm:-mt-4"
      : entry.rank === 2
        ? "podium-second sm:min-h-[195px]"
        : "podium-third sm:min-h-[175px]";
  // Apply desktop center-first ordering only for 3 entries with a sole rank-1 winner;
  // otherwise keep natural rank order so tied co-winners sit side by side at equal height.
  const orderClasses = useCenterFirstOrder
    ? slot === 1
      ? "order-1 sm:order-2"
      : slot === 2
        ? "order-2 sm:order-1"
        : "order-3"
    : slot === 1
      ? "order-1"
      : slot === 2
        ? "order-2"
        : "order-3";

  return el(
    "article",
    {
      className: `rounded-3xl p-5 flex flex-col items-center justify-end text-center gap-2 ${orderClasses} ${rankClasses} ${isMe ? "ring-2 ring-indigo-400/70" : ""}`,
      dataset: { podiumSlot: String(slot), podiumRank: String(entry.rank) },
    },
    entry.rank === 1 ? el("span", { className: "text-amber-300" }, icon(Crown, "w-7 h-7")) : null,
    el("div", {
      className: "text-3xl leading-none",
      text: medal,
      attrs: { "aria-hidden": "true" },
    }),
    el("div", {
      className: "text-xs font-bold text-slate-300",
      text: t("podium.rankLabel", { rank: formatRankOrdinal(entry.rank) }),
    }),
    createPlayerAvatarBadge(entry.player, { size: "lg", className: "my-1" }),
    el("h2", {
      className: "text-xl font-black text-white break-words max-w-full",
      text: entry.player.nickname,
    }),
    el("div", {
      className:
        "px-3.5 py-1 rounded-full bg-slate-950/75 border border-slate-700/80 text-base font-black text-amber-300",
      text: t("count.points", { score: formatNumber(entry.player.score) }),
    }),
    showNewBestBadge ? buildNewPersonalBestBadge() : null,
  );
}

function buildTeamPodiumColumn(
  entry: TeamPodiumEntry,
  slot: 1 | 2 | 3,
  isMyTeam: boolean,
  useCenterFirstOrder: boolean,
): HTMLElement {
  const medal = entry.rank === 1 ? "🥇" : entry.rank === 2 ? "🥈" : "🥉";
  const tokens = getTeamColorTokens(entry.team.color);
  const rankClasses =
    entry.rank === 1
      ? "podium-first sm:min-h-[250px] sm:-mt-4"
      : entry.rank === 2
        ? "podium-second sm:min-h-[210px]"
        : "podium-third sm:min-h-[190px]";
  const orderClasses = useCenterFirstOrder
    ? slot === 1
      ? "order-1 sm:order-2"
      : slot === 2
        ? "order-2 sm:order-1"
        : "order-3"
    : slot === 1
      ? "order-1"
      : slot === 2
        ? "order-2"
        : "order-3";

  return el(
    "article",
    {
      className: `rounded-3xl p-5 flex flex-col items-center justify-end text-center gap-2 border ${tokens.card} ${orderClasses} ${rankClasses} ${
        isMyTeam ? "ring-2 ring-indigo-400/70" : ""
      }`,
      dataset: {
        podiumSlot: String(slot),
        podiumRank: String(entry.rank),
        podiumTeamId: entry.team.id,
      },
    },
    entry.rank === 1 ? el("span", { className: "text-amber-300" }, icon(Crown, "w-7 h-7")) : null,
    el("div", {
      className: "text-3xl leading-none",
      text: medal,
      attrs: { "aria-hidden": "true" },
    }),
    el("div", {
      className: "text-xs font-bold text-slate-300",
      text: t("podium.rankLabel", { rank: formatRankOrdinal(entry.rank) }),
    }),
    el(
      "div",
      { className: "flex items-center justify-center gap-1.5 flex-wrap my-1" },
      ...entry.members.map((member) => createPlayerAvatarBadge(member, { size: "md" })),
    ),
    el(
      "h2",
      { className: `text-xl font-black break-words max-w-full ${tokens.headerText}` },
      entry.team.name,
    ),
    el("p", {
      className: "text-xs font-semibold text-slate-300 max-w-full truncate",
      text: entry.members.map((m) => m.nickname).join(" · "),
    }),
    el("div", {
      className:
        "px-3.5 py-1 rounded-full bg-slate-950/75 border border-slate-700/80 text-base font-black text-amber-300 tabular-nums",
      text: t("podium.avgScore", { score: formatNumber(entry.averageScore) }),
    }),
  );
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
  const isArchiveDaily = Boolean(dailyChallenge?.isArchive);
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
  let activePodiumTab: "team" | "individual" = isTeamMode ? "team" : "individual";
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

  const podiumGrid = el("section", {
    id: "podium-grid",
    className: "",
    attrs: { "aria-label": t("podium.topThreeAria") },
  });

  const renderPodiumGrid = (): void => {
    if (isTeamMode && activePodiumTab === "team") {
      const teamFirstCount = teamPodiumEntries.filter((entry) => entry.rank === 1).length;
      const useTeamCenterFirst = teamPodiumEntries.length === 3 && teamFirstCount === 1;
      podiumGrid.className =
        teamPodiumEntries.length <= 1
          ? "grid grid-cols-1 max-w-sm mx-auto w-full gap-4 items-end pt-3"
          : teamPodiumEntries.length === 2
            ? "grid grid-cols-1 sm:grid-cols-2 max-w-2xl mx-auto w-full gap-4 items-end pt-3"
            : "grid grid-cols-1 sm:grid-cols-3 gap-4 items-end pt-3";
      podiumGrid.replaceChildren(
        ...teamPodiumEntries.map((entry, idx) =>
          buildTeamPodiumColumn(
            entry,
            (idx + 1) as 1 | 2 | 3,
            Boolean(localTeamId && entry.team.id === localTeamId),
            useTeamCenterFirst,
          ),
        ),
      );
      return;
    }

    const firstPlaceCount = podiumEntries.filter((entry) => entry.rank === 1).length;
    const useCenterFirstOrder = podiumEntries.length === 3 && firstPlaceCount === 1;
    podiumGrid.className =
      podiumEntries.length <= 1
        ? "grid grid-cols-1 max-w-sm mx-auto w-full gap-4 items-end pt-3"
        : podiumEntries.length === 2
          ? "grid grid-cols-1 sm:grid-cols-2 max-w-2xl mx-auto w-full gap-4 items-end pt-3"
          : "grid grid-cols-1 sm:grid-cols-3 gap-4 items-end pt-3";
    podiumGrid.replaceChildren(
      ...podiumEntries.map((entry, idx) => {
        const isMe = entry.player.id === localPlayerId;
        return buildPodiumColumn(
          entry,
          (idx + 1) as 1 | 2 | 3,
          isMe,
          useCenterFirstOrder,
          soloMode && isMe && Boolean(options.isNewBestScore),
        );
      }),
    );
  };

  renderPodiumGrid();

  const podiumTabBtnClass = (selected: boolean): string =>
    selected
      ? "min-h-[40px] px-4 rounded-xl bg-amber-400 text-slate-950 font-black text-xs sm:text-sm inline-flex items-center gap-1.5 transition"
      : "min-h-[40px] px-4 rounded-xl bg-slate-900/80 hover:bg-slate-800 border border-slate-700/80 text-slate-200 font-bold text-xs sm:text-sm inline-flex items-center gap-1.5 transition";

  let podiumTeamTabBtn: HTMLButtonElement | null = null;
  let podiumIndividualTabBtn: HTMLButtonElement | null = null;
  let podiumTabBar: HTMLElement | null = null;

  if (isTeamMode) {
    const syncPodiumTabs = (): void => {
      if (podiumTeamTabBtn) {
        podiumTeamTabBtn.className = podiumTabBtnClass(activePodiumTab === "team");
        podiumTeamTabBtn.setAttribute("aria-selected", String(activePodiumTab === "team"));
      }
      if (podiumIndividualTabBtn) {
        podiumIndividualTabBtn.className = podiumTabBtnClass(activePodiumTab === "individual");
        podiumIndividualTabBtn.setAttribute(
          "aria-selected",
          String(activePodiumTab === "individual"),
        );
      }
      renderPodiumGrid();
      lastStandingsSignature = null;
      renderStandings(latestRoom);
    };

    podiumTeamTabBtn = el(
      "button",
      {
        id: "btn-podium-tab-team",
        className: podiumTabBtnClass(true),
        attrs: { type: "button", role: "tab", "aria-selected": "true" },
        on: {
          click: () => {
            if (activePodiumTab === "team") return;
            activePodiumTab = "team";
            syncPodiumTabs();
          },
        },
      },
      icon(Users, "w-4 h-4 shrink-0"),
      el("span", { text: t("podium.teamTab") }),
    );

    podiumIndividualTabBtn = el(
      "button",
      {
        id: "btn-podium-tab-individual",
        className: podiumTabBtnClass(false),
        attrs: { type: "button", role: "tab", "aria-selected": "false" },
        on: {
          click: () => {
            if (activePodiumTab === "individual") return;
            activePodiumTab = "individual";
            syncPodiumTabs();
          },
        },
      },
      el("span", { text: t("podium.individualTab") }),
    );

    podiumTabBar = el(
      "div",
      {
        id: "podium-view-tabs",
        className: "flex items-center justify-center gap-2",
        attrs: { role: "tablist", "aria-label": t("podium.viewToggleAria") },
      },
      podiumTeamTabBtn,
      podiumIndividualTabBtn,
    );
  }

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

  // Full Standings (always shown for 4+ players, or for host moderation when kickable players exist)
  const extraStandingsList = el("ol", { className: "space-y-1.5" });
  const extraStandingsHeading = el("h2", {
    className: "text-sm font-black text-slate-200",
    text: isTeamMode ? t("podium.teamStandingsTitle") : t("podium.fullStandings"),
  });
  let latestRoom = room;
  const extraStandings = el(
    "section",
    {
      id: "podium-standings-card",
      className: "glass-card rounded-3xl p-4 space-y-2",
    },
    extraStandingsHeading,
    extraStandingsList,
  );

  const canHostTransfer =
    isHost &&
    !soloMode &&
    !dailyChallenge &&
    Boolean(options.relayFailoverActive) &&
    Boolean(callbacks.onTransferHost);

  const transferConfirmController = createTransferHostConfirmationController({
    enabled: canHostTransfer,
    container: extraStandingsList,
    getArmedRow: (playerId) =>
      extraStandingsList.querySelector(`[data-podium-standing-player-id="${playerId}"]`),
    onStateChange: (change) => {
      if (change.reason === "arm") {
        kickConfirmController.reset();
      }
      renderStandings(
        latestRoom,
        undefined,
        undefined,
        change.focusConfirmForId,
        change.focusTriggerForId,
      );
    },
  });

  const kickConfirmController = createKickConfirmationController({
    enabled: isHost && !soloMode && Boolean(callbacks.onKickPlayer),
    container: extraStandingsList,
    getArmedRow: (playerId) =>
      extraStandingsList.querySelector(`[data-podium-standing-player-id="${playerId}"]`),
    onStateChange: (change) => {
      if (change.reason === "arm") {
        transferConfirmController.reset();
      }
      renderStandings(latestRoom, change.focusConfirmForId, change.focusKickForId);
    },
  });

  let lastStandingsSignature: string | null = null;

  const renderStandings = (
    targetRoom: RoomState,
    focusConfirmForId?: string,
    focusKickForId?: string,
    focusTransferConfirmForId?: string,
    focusTransferTriggerForId?: string,
  ): void => {
    latestRoom = targetRoom;
    const currentPlayers = Object.values(targetRoom.players);
    transferConfirmController.reconcile(currentPlayers);
    const { signature } = reconcileStandingsKickRender({
      players: currentPlayers,
      controller: kickConfirmController,
      lastSignature: lastStandingsSignature,
      focusConfirmForId,
      focusKickForId,
    });
    const fullStandingsSig = `${activePodiumTab}|${canHostTransfer ? 1 : 0}|${transferConfirmController.getArmedPlayerId() ?? ""}|${signature}`;
    const needsFocus =
      Boolean(focusConfirmForId) ||
      Boolean(focusKickForId) ||
      Boolean(focusTransferConfirmForId) ||
      Boolean(focusTransferTriggerForId);
    if (!needsFocus && fullStandingsSig === lastStandingsSignature) return;
    lastStandingsSignature = fullStandingsSig;

    extraStandingsHeading.textContent =
      isTeamMode && activePodiumTab === "team"
        ? t("podium.teamStandingsTitle")
        : t("podium.fullStandings");

    if (isTeamMode && activePodiumTab === "team" && targetRoom.teams) {
      const teamStandings = rankTeamLeaderboard(targetRoom.teams, currentPlayers, {
        roundResults: targetRoom.roundResults,
        calibration: getCountryCalibration(targetRoom.settings.country),
      });
      const fragment = document.createDocumentFragment();
      for (const entry of teamStandings) {
        const tokens = getTeamColorTokens(entry.team.color);
        fragment.appendChild(
          el(
            "li",
            {
              className: `flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2 text-sm ${tokens.card}`,
              dataset: { podiumStandingTeamId: entry.team.id },
            },
            el(
              "span",
              {
                className: "inline-flex items-center gap-2 font-bold text-white min-w-0 flex-wrap",
              },
              el("bdi", { attrs: { dir: "ltr" }, text: `#${entry.rank}` }),
              createTeamBadge(entry.team),
              el("span", {
                className: "text-xs font-semibold text-slate-300",
                text: entry.members.map((m) => m.nickname).join(" · "),
              }),
            ),
            el("span", {
              className: "font-black text-amber-300 tabular-nums shrink-0 ms-auto",
              text: t("podium.avgScore", { score: formatNumber(entry.averageScore) }),
            }),
          ),
        );
      }
      extraStandings.hidden = teamStandings.length === 0;
      extraStandingsList.replaceChildren(fragment);
      return;
    }

    const standings = rankLeaderboard(
      currentPlayers,
      undefined,
      getCountryCalibration(targetRoom.settings.country),
    );
    const canHostKick = isHost && !soloMode && Boolean(callbacks.onKickPlayer);
    const hasKickable = canHostKick && standings.some((entry) => !entry.player.isHost);
    const hasTransferable =
      canHostTransfer && standings.some((entry) => isTransferEligiblePlayer(entry.player));
    const hasReadyGuest =
      !soloMode &&
      !dailyChallenge &&
      standings.some(
        (entry) =>
          Boolean(entry.player.ready) &&
          entry.player.connected &&
          !entry.player.isHost &&
          !entry.player.isBot,
      );
    const rows =
      hasKickable || hasTransferable || hasReadyGuest
        ? standings
        : standings.length > 3
          ? standings.slice(3)
          : [];

    const fragment = document.createDocumentFragment();
    for (const entry of rows) {
      const showExtraNewBest =
        soloMode && entry.player.id === localPlayerId && Boolean(options.isNewBestScore);
      const showReadyBadge =
        !soloMode &&
        !dailyChallenge &&
        Boolean(entry.player.ready) &&
        entry.player.connected &&
        !entry.player.isHost &&
        !entry.player.isBot;
      const { isArmed: isTransferArmed, controls: rawTransferControls } =
        createStandingsTransferControls({
          player: entry.player,
          canHostTransfer,
          controller: transferConfirmController,
          onTransferHost: (id) => callbacks.onTransferHost?.(id),
        });
      const { isArmed, controls: rawKickControls } = createStandingsKickControls({
        player: entry.player,
        canHostKick,
        controller: kickConfirmController,
        onKick: (id) => callbacks.onKickPlayer?.(id),
      });
      const transferControls = isArmed ? null : rawTransferControls;
      const kickControls = isTransferArmed ? null : rawKickControls;

      const entryTeam =
        isTeamMode && entry.player.teamId
          ? getOwnRecordValue(targetRoom.teams, entry.player.teamId)
          : undefined;

      fragment.appendChild(
        el(
          "li",
          {
            className: `flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2 text-sm transition ${
              isArmed
                ? KICK_ARMED_ROW_CLASS
                : isTransferArmed
                  ? TRANSFER_ARMED_ROW_CLASS
                  : "bg-slate-900/60 border-slate-700/60"
            }`,
            dataset: {
              podiumStandingPlayerId: entry.player.id,
              ...(isArmed ? { kickArmed: "true" } : {}),
              ...(isTransferArmed ? { transferArmed: "true" } : {}),
            },
          },
          el(
            "div",
            { className: "min-w-0 flex-1" },
            el(
              "span",
              {
                className: "inline-flex items-center gap-2 font-bold text-white min-w-0 flex-wrap",
              },
              el("bdi", { attrs: { dir: "ltr" }, text: `#${entry.rank}` }),
              createPlayerAvatarBadge(entry.player, { size: "xs" }),
              el("bdi", { className: "truncate", text: entry.player.nickname }),
              entryTeam ? createTeamBadge(entryTeam, { compact: true }) : null,
              showReadyBadge
                ? el(
                    "span",
                    {
                      className:
                        "inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-emerald-500/20 border border-emerald-500/35 text-emerald-300 text-[11px] font-bold shrink-0",
                      dataset: { readyBadge: "true" },
                    },
                    decorativeIcon("✓"),
                    " ",
                    el("span", { text: t("podium.badge.ready") }),
                  )
                : null,
              showExtraNewBest ? buildNewPersonalBestBadge() : null,
            ),
            isTransferArmed ? createTransferConfirmPrompt(entry.player.nickname) : null,
          ),
          el(
            "div",
            { className: "flex items-center gap-1.5 shrink-0 ms-auto" },
            el("span", {
              className: "font-black text-amber-300 tabular-nums",
              text: t("count.points", { score: formatNumber(entry.player.score) }),
            }),
            transferControls,
            kickControls,
          ),
        ),
      );
    }
    mutateContainerPreservingFocus(
      extraStandings,
      () => {
        extraStandings.hidden = rows.length === 0;
        extraStandingsList.replaceChildren(fragment);
      },
      {
        itemSelector: 'button[data-kick-btn="true"], button[data-transfer-host-btn="true"]',
        fallbacks: [
          playAgainOrWaiting,
          ...(podiumShare.shareRow
            ? [podiumShare.shareRow.primaryButton ?? podiumShare.shareRow.whatsappButton]
            : []),
          ...(playNextUnplayedBtn ? [playNextUnplayedBtn] : []),
          ...(dailyHubBtn ? [dailyHubBtn] : []),
          homeBtn,
        ],
      },
    );
    kickConfirmController.applyFocus(extraStandingsList, focusConfirmForId, focusKickForId);
    transferConfirmController.applyFocus(
      extraStandingsList,
      focusTransferConfirmForId,
      focusTransferTriggerForId,
    );
  };

  const roundRecapAccordion = buildRoundRecapAccordion(room, localPlayerId, activeUiLocale);

  const nextUnplayedDateKey =
    isArchiveDaily && dailyChallenge?.nextUnplayedDateKey
      ? dailyChallenge.nextUnplayedDateKey
      : null;

  const playNextUnplayedBtn =
    nextUnplayedDateKey && callbacks.onPlayNextUnplayed
      ? el(
          "button",
          {
            id: "btn-podium-play-next-unplayed",
            className:
              "w-full min-h-[52px] rounded-2xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-black text-base px-5 inline-flex items-center justify-center gap-2 transition shadow-[0_0_24px_rgba(251,191,36,0.28)]",
            attrs: { type: "button" },
            dataset: { nextUnplayedDateKey },
            on: {
              click: () => {
                callbacks.onPlayNextUnplayed?.(nextUnplayedDateKey);
              },
            },
          },
          icon(Play, "w-5 h-5 fill-current shrink-0"),
          el("span", { text: t("podium.playNextUnplayed") }),
        )
      : null;

  const dailyHubBtn =
    dailyChallenge && callbacks.onOpenDailyHub
      ? el(
          "button",
          {
            id: "btn-podium-daily-hub",
            className:
              "w-full min-h-[52px] rounded-2xl bg-slate-900/75 hover:bg-slate-800/90 border border-amber-400/35 hover:border-amber-400/55 text-slate-100 font-black text-base px-5 inline-flex items-center justify-center gap-2 transition",
            attrs: { type: "button" },
            on: {
              click: () => {
                callbacks.onOpenDailyHub?.(isArchiveDaily ? "archive" : "stats");
              },
            },
          },
          icon(isArchiveDaily ? Calendar : ChartColumn, "w-5 h-5 text-amber-300 shrink-0"),
          el("span", {
            text: isArchiveDaily ? t("modals.daily.openArchiveBtn") : t("podium.dailyHubBtn"),
          }),
        )
      : null;

  const initialSingleKeyShortcuts = loadSingleKeyShortcutsEnabled();
  const playAgainOrWaiting = isHost
    ? el(
        "button",
        {
          id: "btn-play-again",
          className:
            "flex-1 min-h-[52px] rounded-2xl btn-primary-glow text-white font-black text-base px-5 inline-flex items-center justify-center gap-2",
          attrs: {
            type: "button",
            "aria-keyshortcuts": initialSingleKeyShortcuts ? "Space Enter" : "Enter",
          },
          dataset: { keyshortcutsEnabled: "Space Enter", keyshortcutsDisabled: "Enter" },
          on: { click: () => callbacks.onPlayAgain() },
        },
        icon(RotateCcw, "w-5 h-5"),
        el("span", {
          text: dailyChallenge
            ? t("podium.freeSoloGame")
            : soloMode
              ? t("podium.newGame")
              : t("podium.newGameSameRoom"),
        }),
        shortcutKeycap("Space", "on-accent", { hidden: !initialSingleKeyShortcuts }),
      )
    : el(
        "div",
        {
          id: "podium-guest-waiting",
          className:
            "glass-card rounded-2xl px-4 py-3.5 text-center text-sm font-bold text-slate-200 flex items-center justify-center gap-2 border border-indigo-400/30",
          attrs: { role: "status" },
        },
        icon(Users, "w-4 h-4 text-indigo-300 shrink-0"),
        el("span", {
          text: t("podium.waitingHostRematch"),
        }),
      );

  const homeBtn = el(
    "button",
    {
      id: "btn-podium-home",
      className: isHost
        ? "flex-1 min-h-[52px] rounded-2xl bg-slate-800/90 hover:bg-slate-700 border border-slate-600/80 text-white font-bold text-base px-5 inline-flex items-center justify-center gap-2 transition"
        : "min-h-[44px] rounded-xl bg-slate-900/60 hover:bg-slate-800/80 border border-slate-700/70 text-slate-300 hover:text-white font-semibold text-sm px-4 inline-flex items-center justify-center gap-2 transition",
      attrs: { type: "button" },
      on: { click: () => callbacks.onReturnHome() },
    },
    icon(House, isHost ? "w-5 h-5" : "w-4 h-4"),
    el("span", { text: isHost ? t("podium.returnHome") : t("podium.exitHome") }),
  );

  const readyCounterText = el("span", {
    text: t("podium.readyCounter", { ready: 0, total: 0 }),
    dataset: { readyCounterText: "true" },
  });

  const readyCounterPill = el(
    "div",
    {
      id: "podium-ready-counter",
      className:
        "hidden inline-flex items-center justify-center gap-2 px-4 min-h-[52px] rounded-full bg-emerald-950/90 border border-emerald-500/40 text-emerald-300 text-sm font-bold whitespace-nowrap shadow-md shrink-0 tabular-nums",
      dataset: { readyCounter: "true" },
    },
    icon(Check, "w-4 h-4 text-emerald-400 shrink-0"),
    readyCounterText,
  );
  readyCounterPill.hidden = true;

  const guestReadyBtn = isGuestPlayer
    ? el("button", {
        id: "btn-podium-ready",
        className:
          "flex-1 min-h-[52px] rounded-2xl border font-black text-base px-5 inline-flex items-center justify-center gap-2 transition active:scale-[0.99]",
        text: t("podium.readyForRematch"),
        attrs: {
          type: "button",
          "aria-pressed": "false",
        },
        on: {
          click: () => {
            const self = localPlayerId
              ? getOwnRecordValue(latestRoom.players, localPlayerId)
              : undefined;
            const nextReady = !(self?.ready === true);
            callbacks.onToggleReady?.(nextReady);
          },
        },
      })
    : null;

  let lastReadyCounterKey: string | null = null;

  const syncReadyState = (targetRoom: RoomState): void => {
    const playersList = Object.values(targetRoom.players);
    const humanGuests = playersList.filter((p) => !p.isHost && !p.isBot && p.connected);
    const readyGuestsCount = humanGuests.filter((p) => p.ready === true).length;
    const showReadyCounter =
      !soloMode && !dailyChallenge && humanGuests.length > 0 && (isHost || isGuestPlayer);
    const readyCounterKey = showReadyCounter ? `${readyGuestsCount}/${humanGuests.length}` : "";
    readyCounterPill.hidden = !showReadyCounter;
    readyCounterPill.classList.toggle("hidden", !showReadyCounter);
    if (showReadyCounter) {
      const readyLabel = t("podium.readyCounter", {
        ready: readyGuestsCount,
        total: humanGuests.length,
      });
      readyCounterText.textContent = readyLabel;
      if (lastReadyCounterKey !== null && lastReadyCounterKey !== readyCounterKey) {
        announcePolite(readyLabel);
      }
    }
    lastReadyCounterKey = readyCounterKey;
    if (guestReadyBtn) {
      const selfPlayer = localPlayerId
        ? getOwnRecordValue(targetRoom.players, localPlayerId)
        : undefined;
      const isReady = Boolean(selfPlayer?.ready);
      syncToggleButton(guestReadyBtn, { pressed: isReady });
      guestReadyBtn.replaceChildren(
        el("span", { text: t("podium.readyForRematch") }),
        ...(isReady ? [icon(Check, "w-4 h-4 text-emerald-300 shrink-0")] : []),
      );
      guestReadyBtn.className = isReady
        ? "flex-1 min-h-[52px] rounded-2xl border border-emerald-400/50 bg-emerald-500/20 hover:bg-emerald-500/25 text-emerald-200 font-black text-base px-5 inline-flex items-center justify-center gap-2 transition active:scale-[0.99] shadow-[0_0_20px_rgba(16,185,129,0.2)]"
        : "flex-1 min-h-[52px] rounded-2xl border border-emerald-500/35 bg-emerald-950/50 hover:bg-emerald-900/60 text-emerald-100 font-black text-base px-5 inline-flex items-center justify-center gap-2 transition active:scale-[0.99]";
    }
  };

  renderStandings(room);
  syncReadyState(room);

  const reactionTray = callbacks.onSendReaction
    ? createReactionTray(callbacks.onSendReaction, {
        id: "podium-reaction-tray",
      })
    : null;

  const soloChallengeShareCard =
    soloChallenge && podiumShare.shareRow
      ? el(
          "section",
          {
            id: "podium-solo-challenge-card",
            className: "glass-card rounded-3xl p-4 sm:p-5 space-y-3 border border-indigo-400/25",
            attrs: { "aria-label": t("podium.soloShareHeading") },
            dataset: {
              soloSeed: soloChallenge.seed,
              soloTargetScore: String(localPlayerInitial?.score ?? 0),
            },
          },
          el(
            "div",
            { className: "flex flex-col sm:flex-row sm:items-center justify-between gap-2" },
            el(
              "div",
              { className: "space-y-0.5 text-start" },
              el("h2", {
                className: "text-base sm:text-lg font-black text-white",
                text: t("podium.soloShareHeading"),
              }),
              el("p", {
                className: "text-xs sm:text-sm text-slate-300",
                text: t("podium.soloShareSubtitle", { count: room.settings.roundsCount }),
              }),
            ),
            el(
              "div",
              {
                id: "podium-solo-challenge-meta-pill",
                className:
                  "inline-flex items-center gap-1.5 self-start sm:self-center px-3 py-1 rounded-full bg-amber-400/15 border border-amber-400/35 text-amber-200 text-xs font-bold tabular-nums shrink-0",
              },
              el("span", { text: t("podium.soloSeedPillPrefix") }),
              el("bdi", {
                className: "font-mono",
                attrs: { dir: "ltr" },
                text: `#${soloChallenge.seed}`,
              }),
              el("span", {
                className: "text-amber-300/60",
                attrs: { "aria-hidden": "true" },
                text: "•",
              }),
              el("span", {
                text: t("podium.soloTargetPill", {
                  score: formatNumber(localPlayerInitial?.score ?? 0),
                }),
              }),
            ),
          ),
          podiumShare.shareRow.element,
          podiumShare.shareImageBtnWrapper,
        )
      : null;

  const actionsCard = isHost
    ? el(
        "section",
        { className: "space-y-3 pt-1" },
        reactionTray?.element ?? null,
        soloChallengeShareCard ?? podiumShare.shareImageBtnWrapper,
        soloChallengeShareCard ? null : (podiumShare.shareRow?.element ?? null),
        playNextUnplayedBtn,
        dailyHubBtn,
        el(
          "div",
          { className: "flex flex-col sm:flex-row sm:items-center gap-3" },
          playAgainOrWaiting,
          readyCounterPill,
          homeBtn,
        ),
      )
    : el(
        "section",
        { className: "space-y-3 pt-1" },
        podiumShare.shareImageBtnWrapper,
        podiumShare.shareRow?.element ?? null,
        playNextUnplayedBtn,
        dailyHubBtn,
        reactionTray?.element ?? null,
        guestReadyBtn
          ? el(
              "div",
              { className: "flex flex-col sm:flex-row sm:items-center gap-3" },
              guestReadyBtn,
              readyCounterPill,
            )
          : null,
        playAgainOrWaiting,
        el("div", { className: "flex justify-center pt-1" }, homeBtn),
      );

  const installPrompt = createInstallPromptCard({
    initialInstallMode: options.installMode,
    initialShowInstallPrompt: options.showInstallPrompt,
    getDismissFocusFallback: () => homeBtn,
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
          getFocusFallback: () => homeBtn,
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
    podiumTabBar,
    podiumGrid,
    soloChallengeComparisonCard,
    highlightsGrid,
    podiumInsights.slot,
    soloCareerStrip,
    extraStandings,
    roundRecapAccordion,
    actionsCard,
    installPrompt.element,
  );

  return {
    element: main,
    patch: (nextRoom: RoomState) => {
      spectatorSeatBanner?.sync(nextRoom);
      renderStandings(nextRoom);
      syncReadyState(nextRoom);
    },
    resetClaimPending: () => {
      spectatorSeatBanner?.resetPending();
    },
    setInstallPromptState: installPrompt.setInstallPromptState,
    dispose: () => {
      kickConfirmController.dispose();
      transferConfirmController.dispose();
      dailySummary.dispose();
      podiumInsights.dispose();
      reactionTray?.dispose();
      podiumShare.dispose();
    },
  };
}
