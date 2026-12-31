/**
 * Podium & Highlights Screen (`room.phase === "podium"`).
 *
 * - Responsive 3-column podium where 1st place is ALWAYS first on mobile (`order-1 sm:order-2`)
 *   and centered-tallest on desktop (`sm:order-2`, 2nd `order-2 sm:order-1`, 3rd `order-3`)!
 * - Confetti celebration respecting `prefers-reduced-motion`
 * - 3 Highlight cards: השם הכי נדיר 💎, השם הכי נפוץ 😅 (or collision fallback), הכי עקבי/ת 🎯
 * - 1-click Share / Copy WhatsApp summary (`formatShareSummary`)
 * - Play Again (same room) & Back to Home
 */

import {
  Calendar,
  ChartColumn,
  Check,
  ChevronDown,
  Clock,
  Crown,
  Download,
  Flame,
  Gem,
  House,
  Play,
  RotateCcw,
  Sparkles,
  Target,
  TriangleAlert,
  Trophy,
  Users,
  WifiOff,
  X,
} from "lucide";
import { CANONICAL_ORIGIN } from "@/config/site";
import { getCountryMeta } from "@/data/countryMeta";
import { getCountryCalibration } from "@/engine/calibration";
import { getConstraintById } from "@/engine/constraints";
import {
  formatDailyCountdown,
  getDailyTimezoneLabel,
  getMsUntilNextDailyReset,
} from "@/engine/dailyDate";
import type { DailyRoundOutcome } from "@/engine/dailyRarity";
import { buildRoomScorecardModel, shareOrDownloadScorecard } from "@/engine/scorecardImage";
import { computePodium, rankLeaderboard } from "@/engine/scoring";
import { formatShareSummary } from "@/engine/shareSummary";
import { formatRankOrdinal, getLocale, getLocaleDir, t, tLocale } from "@/i18n";
import {
  loadSingleKeyShortcutsEnabled,
  type SoloCareerStats,
  type SoloRarestNameRecord,
} from "@/network/storage";
import {
  buildCountryShareUrl,
  buildDailyChallengeUrl,
  type DailyChallengeDeepLink,
  sanitizeBaseUrl,
} from "@/network/url";
import {
  type AppRole,
  type AudioCue,
  type ConstraintId,
  DEFAULT_COUNTRY_CODE,
  type GameCountry,
  getOwnRecordValue,
  type NameHighlightRecord,
  type PodiumEntry,
  type ReactionEmoji,
  type RoomState,
  type RoundResult,
  type UiLocale,
} from "@/types";
import { announceAssertive, announcePolite } from "../announcer";
import {
  applyCountryNameAttributes,
  applyUiLocaleAttributes,
  isolateCountryNameText,
  renderCanonicalizedName,
} from "../bidi";
import { createPlayerAvatarBadge } from "../components/avatarBadge";
import { createDailyChallengeComparisonCard } from "../components/dailyChallengeComparison";
import { createDailyRarityGrid } from "../components/dailyRarityGrid";
import {
  createKickConfirmationController,
  createStandingsKickControls,
  KICK_ARMED_ROW_CLASS,
  reconcileStandingsKickRender,
} from "../components/kickPlayerButton";
import type {
  NameInsightCandidate,
  NameInsightsCardHandle,
} from "../components/nameInsights/nameInsightsCard";
import { createReactionTray } from "../components/reactions";
import {
  getNonValidStatusBadge,
  getRarityTierBadge,
  renderStatusBadgeContent,
  type StatusBadge,
} from "../components/roundBadges";
import { createScorecardShareButton } from "../components/scorecardShareButton";
import { createSoloCareerStrip } from "../components/soloCareerStrip";
import { createSpectatorSeatBanner } from "../components/spectatorSeatBanner";
import { triggerConfetti } from "../confetti";
import { isBrowserOffline } from "../connectivity";
import { createDailyRolloverController, type DailyRolloverController } from "../dailyRollover";
import {
  type DomChild,
  decorativeIcon,
  decorativeSeparator,
  el,
  focusFirstAvailable,
  formatCount,
  formatNumber,
  icon,
  isFocusWithin,
  isReducedMotion,
  shortcutKeycap,
  syncToggleButton,
  transferFocusIfContained,
} from "../dom";
import { mutateContainerPreservingFocus } from "../domFocus";
import { nameInsightsCardLoader } from "../loaders/componentLoaders";
import { nameInsightsDataLoader } from "../loaders/engineLoaders";
import type { DailyHubTab } from "../modals";
import { isIosInstallMode, type PwaInstallMode } from "../pwaInstall";
import {
  createShareActionRow,
  type ShareActionRowHandle,
  type ShareIntentPayload,
} from "../shareIntents";

interface PodiumCallbacks {
  onPlayAgain: () => void;
  onReturnHome: () => void;
  onNotify: (message: string) => void;
  onPlayCue: (cue: AudioCue) => void;
  onOpenDailyHub?: (initialTab: DailyHubTab) => void;
  onPlayTodayDaily?: () => void;
  onPlayNextUnplayed?: (dateKey: string) => void;
  onKickPlayer?: (playerId: string) => void;
  onToggleReady?: (ready: boolean) => void;
  onSendReaction?: (emoji: ReactionEmoji) => void;
  onInstallClick?: () => void;
  onDismissInstallPrompt?: () => void;
  onOpenBackup?: () => void;
  onClaimSeat?: () => boolean | undefined;
}

export interface PodiumDailyChallengeInfo {
  dateKey: string;
  puzzleNumber: number;
  score: number;
  streak: number;
  bestStreak: number;
  rounds: readonly DailyRoundOutcome[];
  challenger?: DailyChallengeDeepLink | null;
  isArchive?: boolean;
  nextUnplayedDateKey?: string | null;
}

interface PodiumOptions {
  soloMode?: boolean;
  locale?: UiLocale;
  soloCareerStats?: SoloCareerStats | null;
  isNewBestScore?: boolean;
  isNewRarestName?: boolean;
  soloMatchRarestName?: SoloRarestNameRecord | null;
  dailyChallenge?: PodiumDailyChallengeInfo | null;
  /** Suppress mount-time fanfare audio and confetti (e.g. during live UI language switch). */
  suppressCelebration?: boolean;
  installMode?: PwaInstallMode;
  showInstallPrompt?: boolean;
}

export interface PodiumView {
  element: HTMLElement;
  patch: (room: RoomState) => void;
  resetClaimPending?: () => void;
  setInstallPromptState: (mode: PwaInstallMode, show: boolean) => void;
  dispose?: () => void;
}

function getRecapStatusBadge(result: RoundResult): StatusBadge | null {
  if (result.status === "valid") {
    if (!result.rarityTier) return null;
    return getRarityTierBadge(result.rarityTier, {
      legendaryBorderClass: "border-violet-400/50",
    });
  }

  return getNonValidStatusBadge(result.status, {
    duplicate: {
      text: t("podium.duplicate"),
      glyph: "💥",
      iconPosition: "trailing",
      className: "border-rose-400/45 bg-rose-500/20 text-rose-200",
    },
  });
}

function formatRecapPopulation(count: number, country?: GameCountry, locale?: UiLocale): string {
  if (count <= 0) return "";
  const countryMeta = getCountryMeta(country, locale);
  if (count < 100) {
    return countryMeta.formatOnlyInCountry(formatNumber(count), locale);
  }
  return countryMeta.formatCountInCountry(formatNumber(count));
}

function buildRecapPlayerRow(
  result: RoundResult,
  isMe: boolean,
  country?: GameCountry,
  locale?: UiLocale,
): HTMLElement {
  const statusBadge = getRecapStatusBadge(result);
  const nameDisplay = renderCanonicalizedName(
    result.submittedName,
    result.canonicalName,
    result.status,
    country,
  );
  const populationText = formatRecapPopulation(result.count, country, locale);
  const pointsClass =
    result.points > 0
      ? result.rank === 1
        ? "text-amber-300"
        : "text-indigo-300"
      : "text-slate-400";

  return el(
    "li",
    {
      className: `flex flex-wrap sm:flex-nowrap items-center justify-between gap-2.5 rounded-xl bg-slate-900/75 border px-3.5 py-2.5 ${
        isMe ? "border-indigo-400/50" : "border-slate-800/80"
      }`,
      dataset: { recapPlayerId: result.playerId, recapStatus: result.status },
    },
    el(
      "div",
      { className: "flex flex-wrap items-center gap-x-3 gap-y-1 min-w-0 flex-1" },
      el(
        "span",
        { className: "font-bold text-sm text-white inline-flex items-center gap-1.5 shrink-0" },
        el("bdi", { text: result.nickname }),
        isMe
          ? el("span", {
              className:
                "px-1.5 py-0.5 rounded-full bg-indigo-500/25 text-indigo-200 text-[10px] font-bold",
              text: t("results.you"),
            })
          : null,
      ),
      result.status === "no_submission"
        ? el("span", { className: "text-sm font-semibold text-amber-200 break-words" }, nameDisplay)
        : applyCountryNameAttributes(
            el(
              "span",
              { className: "text-sm font-semibold text-amber-200 break-words" },
              nameDisplay,
            ),
            country,
          ),
      populationText
        ? el("span", {
            className: "text-xs text-slate-400",
            text: populationText,
          })
        : null,
    ),
    el(
      "div",
      { className: "flex items-center gap-2 shrink-0 ms-auto" },
      statusBadge
        ? el(
            "span",
            {
              className: `px-2.5 py-0.5 rounded-full border text-xs font-bold whitespace-nowrap ${statusBadge.className}`,
            },
            renderStatusBadgeContent(statusBadge),
          )
        : null,
      result.points > 0
        ? el(
            "span",
            {
              className: `text-sm font-black tabular-nums whitespace-nowrap ${pointsClass}`,
            },
            el("bdi", {
              attrs: { dir: "ltr" },
              text: `+${formatNumber(result.points)}`,
            }),
            t("podium.pointsSuffix"),
          )
        : el("span", {
            className: `text-sm font-black tabular-nums whitespace-nowrap ${pointsClass}`,
            text: t("podium.zeroPoints"),
          }),
    ),
  );
}

function buildRoundRecapAccordion(
  room: RoomState,
  localPlayerId: string | null,
  locale?: UiLocale,
): HTMLElement | null {
  const roundNumberSet = new Set<number>();
  for (const key of Object.keys(room.roundResults)) {
    const num = Number(key);
    if (
      Number.isInteger(num) &&
      num >= 1 &&
      Array.isArray(
        getOwnRecordValue(room.roundResults as Record<string, RoundResult[]>, String(num)),
      )
    ) {
      roundNumberSet.add(num);
    }
  }
  if (Array.isArray(room.skippedRounds)) {
    for (const num of room.skippedRounds) {
      if (Number.isInteger(num) && num >= 1) {
        roundNumberSet.add(num);
      }
    }
  }
  const roundNumbers = Array.from(roundNumberSet).sort((a, b) => a - b);

  if (roundNumbers.length === 0) {
    return null;
  }

  const itemsContainer = el("div", {
    id: "podium-recap-list",
    className: "space-y-2.5",
  });

  const country = room.settings.country ?? DEFAULT_COUNTRY_CODE;

  for (const roundNum of roundNumbers) {
    const results =
      getOwnRecordValue(room.roundResults as Record<string, RoundResult[]>, String(roundNum)) ?? [];
    const constraintId = room.roundConstraints
      ? getOwnRecordValue(room.roundConstraints as Record<string, ConstraintId>, String(roundNum))
      : undefined;
    const constraintLabel = constraintId
      ? getConstraintById(constraintId, country, locale).label
      : t("podium.normalRound");

    const validResults = results.filter((r) => r.status === "valid");
    const winners = validResults.filter((r) => r.rank === 1);
    const rarestValid = validResults
      .filter((r) => r.count > 0)
      .reduce<RoundResult | null>((best, curr) => {
        if (!best || curr.count < best.count) return curr;
        return best;
      }, null);

    const duplicateGroups = new Set<string>();
    for (const res of results) {
      if (res.status === "duplicate") {
        duplicateGroups.add(res.canonicalName || res.submittedName || res.playerId);
      }
    }
    const collisionCount = duplicateGroups.size;

    const triggerId = `recap-round-trigger-${roundNum}`;
    const panelId = `recap-round-panel-${roundNum}`;

    const roundBadge = el("span", {
      className:
        "px-2.5 py-1 rounded-full bg-slate-800 border border-slate-700/80 text-slate-100 text-xs font-black shrink-0",
      text: t("podium.roundLabel", { round: roundNum }),
    });

    const constraintBadge = el("span", {
      className:
        "px-2.5 py-1 rounded-full bg-indigo-500/15 border border-indigo-400/30 text-indigo-200 text-xs font-bold",
      text: constraintLabel,
    });
    if (constraintId) {
      applyUiLocaleAttributes(constraintBadge, locale);
    }

    const isSkippedRound = Boolean(room.skippedRounds?.includes(roundNum));

    const winnerSummary = isSkippedRound
      ? el("span", {
          className:
            "px-2.5 py-0.5 rounded-full bg-amber-500/20 border border-amber-400/40 text-amber-200 text-xs font-bold whitespace-nowrap",
          text: t("podium.roundSkippedShort"),
          dataset: { recapSkipped: "true" },
        })
      : winners.length > 0
        ? el(
            "span",
            { className: "text-xs sm:text-sm text-slate-200" },
            winners.length === 1 ? t("podium.winnerSinglePrefix") : t("podium.winnerPluralPrefix"),
            el(
              "strong",
              {
                className: "font-black text-white",
              },
              ...winners.flatMap((winner, index) =>
                index > 0
                  ? [", ", el("bdi", { text: winner.nickname })]
                  : [el("bdi", { text: winner.nickname })],
              ),
            ),
          )
        : el("span", {
            className: "text-xs sm:text-sm text-slate-400",
            text: t("podium.noWinner"),
          });

    const rarestName =
      !isSkippedRound && rarestValid ? rarestValid.canonicalName || rarestValid.submittedName : "";
    const rarestChip = rarestName
      ? el(
          "span",
          {
            className: "text-xs sm:text-sm font-bold text-violet-300",
          },
          decorativeIcon("💎"),
          " ",
          isolateCountryNameText(rarestName, country),
        )
      : null;

    const collisionBadge =
      !isSkippedRound && collisionCount > 0
        ? el(
            "span",
            {
              className:
                "px-2.5 py-0.5 rounded-full bg-rose-500/20 border border-rose-400/40 text-rose-200 text-xs font-bold whitespace-nowrap",
              dataset: { recapCollision: String(collisionCount) },
            },
            decorativeIcon("💥"),
            " ",
            collisionCount === 1
              ? t("podium.telepathySingle")
              : t("podium.telepathyMany", { count: formatNumber(collisionCount) }),
          )
        : null;

    const chevron = el(
      "span",
      {
        className: "text-slate-400 transition-transform duration-200 shrink-0",
        attrs: { "aria-hidden": "true" },
      },
      icon(ChevronDown, "w-5 h-5"),
    );

    const panel = el(
      "div",
      {
        id: panelId,
        className: "px-3.5 pb-3.5 pt-2.5 border-t border-slate-700/60",
        attrs: {
          role: "region",
          "aria-labelledby": triggerId,
          hidden: true,
        },
      },
      isSkippedRound
        ? el(
            "div",
            {
              className:
                "rounded-xl border border-amber-400/45 bg-amber-500/15 px-4 py-3 text-center space-y-1",
              dataset: { recapSkippedNotice: String(roundNum) },
            },
            el("p", {
              className: "text-sm font-black text-amber-100",
              text: t("results.skippedTitle"),
            }),
            el("p", {
              className: "text-xs font-medium text-amber-200/85",
              text: t("podium.roundSkippedDesc"),
            }),
          )
        : results.length > 0
          ? el(
              "ul",
              { className: "space-y-2" },
              ...results.map((res) =>
                buildRecapPlayerRow(
                  res,
                  res.playerId === localPlayerId,
                  room.settings.country,
                  locale,
                ),
              ),
            )
          : el("p", {
              className: "text-xs text-slate-400 text-center py-2",
              text: t("podium.noSubmissions"),
            }),
    );

    const itemWrapper = el("div", {
      className:
        "rounded-2xl bg-slate-900/60 border border-slate-700/65 overflow-hidden transition-colors",
      dataset: { recapRound: String(roundNum) },
    });

    const trigger = el(
      "button",
      {
        id: triggerId,
        className:
          "w-full min-h-[44px] flex items-center justify-between gap-3 px-3.5 py-3 text-start hover:bg-slate-800/60 transition-colors",
        attrs: {
          type: "button",
          "aria-expanded": "false",
          "aria-controls": panelId,
        },
        on: {
          click: () => {
            const willExpand = trigger.getAttribute("aria-expanded") !== "true";
            trigger.setAttribute("aria-expanded", willExpand ? "true" : "false");
            panel.hidden = !willExpand;
            chevron.classList.toggle("rotate-180", willExpand);
            chevron.classList.toggle("text-indigo-300", willExpand);
            chevron.classList.toggle("text-slate-400", !willExpand);
            itemWrapper.classList.toggle("border-indigo-400/55", willExpand);
            itemWrapper.classList.toggle("bg-slate-800/65", willExpand);
            itemWrapper.classList.toggle("border-slate-700/65", !willExpand);
            itemWrapper.classList.toggle("bg-slate-900/60", !willExpand);
            roundBadge.classList.toggle("bg-indigo-500/30", willExpand);
            roundBadge.classList.toggle("border-indigo-400/50", willExpand);
            roundBadge.classList.toggle("text-indigo-100", willExpand);
            roundBadge.classList.toggle("bg-slate-800", !willExpand);
            roundBadge.classList.toggle("border-slate-700/80", !willExpand);
            roundBadge.classList.toggle("text-slate-100", !willExpand);
          },
        },
      },
      el(
        "div",
        { className: "flex items-center gap-2 flex-wrap min-w-0 flex-1" },
        roundBadge,
        constraintBadge,
        winnerSummary,
        rarestChip,
        collisionBadge,
      ),
      chevron,
    );

    itemWrapper.appendChild(trigger);
    itemWrapper.appendChild(panel);
    itemsContainer.appendChild(itemWrapper);
  }

  return el(
    "section",
    {
      id: "podium-round-recap",
      className: "glass-card rounded-3xl p-4 sm:p-5 space-y-3",
      attrs: { "aria-label": t("podium.roundHistoryAria") },
    },
    el(
      "div",
      { className: "flex items-center justify-between gap-2 flex-wrap" },
      el("h2", {
        className: "text-base sm:text-lg font-black text-white",
        text: t("podium.roundHistoryTitle"),
      }),
      el("span", {
        className: "text-xs text-slate-400",
        text: t("podium.roundHistoryHint"),
      }),
    ),
    itemsContainer,
  );
}

function buildNameHighlightBody(
  record: NameHighlightRecord,
  subtitle: DomChild | readonly DomChild[],
  country?: GameCountry,
): HTMLElement {
  const subtitleChildren = Array.isArray(subtitle) ? subtitle : [subtitle];
  return el(
    "div",
    { className: "space-y-0.5" },
    el(
      "div",
      { className: "text-xl font-black text-white" },
      isolateCountryNameText(record.name, country),
    ),
    el(
      "div",
      {
        className: "text-xs text-slate-300",
      },
      ...subtitleChildren,
    ),
  );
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
  let dailyRolloverController: DailyRolloverController | null = null;

  const header = el(
    "header",
    { className: "text-center space-y-2 pt-2" },
    el(
      "div",
      {
        className:
          "inline-flex items-center gap-2 px-4 py-1.5 rounded-full bg-amber-400/15 border border-amber-400/40 text-amber-200 text-xs font-bold",
      },
      icon(dailyChallenge ? Calendar : Trophy, "w-4 h-4 text-amber-300"),
      dailyChallenge
        ? el(
            "span",
            {},
            t("podium.dailyPrefix"),
            el("bdi", { attrs: { dir: "ltr" }, text: `#${dailyChallenge.puzzleNumber}` }),
            t("podium.roundsBullet", { count: room.settings.roundsCount }),
          )
        : el("span", { text: t("podium.gameOverRounds", { count: room.settings.roundsCount }) }),
    ),
    el("h1", {
      className: "text-3xl sm:text-4xl font-black brand-wordmark",
      text: dailyChallenge ? t("podium.dailyHeading") : t("podium.heading"),
    }),
  );

  const buildPodiumShareContext = () => {
    const cleanShareUrl = sanitizeBaseUrl(shareUrl) ?? CANONICAL_ORIGIN;
    const localPlayerNickname = localPlayerId
      ? getOwnRecordValue(room.players, localPlayerId)?.nickname?.trim()
      : undefined;
    const defaultPlayerNick = t("app.defaultPlayerNick");
    const heDefaultPlayerNick = tLocale("he", "app.defaultPlayerNick");
    const challengerName =
      localPlayerNickname &&
      localPlayerNickname !== defaultPlayerNick &&
      localPlayerNickname !== heDefaultPlayerNick &&
      localPlayerNickname !== "Player"
        ? localPlayerNickname
        : undefined;
    const activeLocale = options.locale ?? getLocale();
    const dailyDeepLinkUrl = dailyChallenge
      ? buildDailyChallengeUrl(cleanShareUrl, {
          dateKey: dailyChallenge.dateKey,
          country,
          targetScore: dailyChallenge.score,
          challengerName,
          locale: activeLocale,
        })
      : null;
    const countryShareUrl =
      buildCountryShareUrl(cleanShareUrl, country, activeLocale) ?? cleanShareUrl;
    const targetUrl = dailyChallenge ? (dailyDeepLinkUrl ?? countryShareUrl) : countryShareUrl;
    const scorecardShareUrl = dailyChallenge ? (dailyDeepLinkUrl ?? cleanShareUrl) : cleanShareUrl;
    const isArchiveDaily = Boolean(dailyChallenge?.isArchive);

    const baseDailyOptions = dailyChallenge
      ? {
          puzzleNumber: dailyChallenge.puzzleNumber,
          streak: isArchiveDaily ? 0 : dailyChallenge.streak,
          rounds: dailyChallenge.rounds,
          score: dailyChallenge.score,
          isArchive: isArchiveDaily,
        }
      : null;

    const soloOptions = soloMode
      ? {
          soloMode: true,
          soloPlayerId: localPlayerId,
          soloRarestName: options.soloMatchRarestName,
          isNewBestScore: options.isNewBestScore,
        }
      : undefined;

    const summaryOptions = baseDailyOptions
      ? {
          soloMode: true,
          soloPlayerId: localPlayerId,
          dailyChallenge: baseDailyOptions,
        }
      : soloOptions;

    const scorecardOptions = baseDailyOptions
      ? {
          soloMode: true,
          soloPlayerId: localPlayerId,
          dailyChallenge: baseDailyOptions,
        }
      : soloOptions;

    return {
      activeLocale,
      cleanShareUrl,
      targetUrl,
      scorecardShareUrl,
      summaryOptions,
      scorecardOptions,
    };
  };

  const getPodiumSharePayload = (): ShareIntentPayload => {
    const { activeLocale, cleanShareUrl, targetUrl, summaryOptions } = buildPodiumShareContext();
    const summaryUrl = dailyChallenge ? targetUrl : cleanShareUrl;
    const summary = formatShareSummary(room, summaryUrl, summaryOptions, calibration, activeLocale);

    return {
      title: dailyChallenge
        ? `Namesis #${dailyChallenge.puzzleNumber}`
        : soloMode
          ? t("podium.shareTitleSolo")
          : t("podium.shareTitleGame"),
      text: summary,
      url: targetUrl,
      fallbackText: summary,
    };
  };

  const shareScorecardImageAction = async (): Promise<void> => {
    const { activeLocale, scorecardShareUrl, scorecardOptions } = buildPodiumShareContext();
    const model = buildRoomScorecardModel(
      room,
      scorecardShareUrl,
      scorecardOptions,
      calibration,
      activeLocale,
    );

    const outcome = await shareOrDownloadScorecard(model);
    if (outcome === "shared" || outcome === "aborted") {
      return;
    }
    callbacks.onNotify(
      outcome === "downloaded" ? t("podium.scorecardDownloaded") : t("podium.scorecardFailed"),
    );
  };

  const activeUiLocale = options.locale ?? getLocale();
  const country = room.settings.country ?? DEFAULT_COUNTRY_CODE;
  const timezoneLabel = getDailyTimezoneLabel(country, activeUiLocale);
  const isArchiveDaily = Boolean(dailyChallenge?.isArchive);

  let dailySummaryCard: HTMLElement | null = null;
  let dailyShareRow: ShareActionRowHandle | null = null;
  if (dailyChallenge) {
    const streakText =
      dailyChallenge.streak === 1
        ? t("home.dailyStreakOne")
        : t("home.dailyStreakMany", { count: formatNumber(dailyChallenge.streak) });

    let countdownRow: HTMLElement | null = null;
    if (!isArchiveDaily) {
      const countdownEl = el("bdi", {
        id: "podium-daily-countdown",
        className: "font-black text-amber-200 tabular-nums",
        attrs: { dir: "ltr" },
        text: formatDailyCountdown(getMsUntilNextDailyReset(undefined, country)),
      });

      countdownRow = el(
        "span",
        {
          className:
            "inline-flex flex-wrap items-center justify-center gap-1.5 text-slate-300 leading-snug",
        },
        icon(Clock, "w-3.5 h-3.5 text-amber-300 shrink-0"),
        el("span", { text: t("home.dailyNextIn") }),
        countdownEl,
        el("span", {
          className: "text-slate-400",
          text: timezoneLabel,
          attrs: { lang: activeUiLocale, dir: getLocaleDir(activeUiLocale) },
        }),
      );

      const initialCountdownRow = countdownRow;
      dailyRolloverController = createDailyRolloverController({
        renderedDateKey: dailyChallenge.dateKey,
        country,
        onTick: (formatted) => {
          countdownEl.textContent = formatted;
        },
        onRollover: () => {
          const rolloverBtn = el(
            "button",
            {
              id: "btn-podium-daily-rollover",
              className:
                "inline-flex items-center justify-center gap-2 min-h-[44px] px-4 py-2 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-black text-sm shadow-lg shadow-amber-500/20 transition cursor-pointer",
              attrs: { type: "button" },
              on: {
                click: () => {
                  if (callbacks.onPlayTodayDaily) {
                    callbacks.onPlayTodayDaily();
                  } else {
                    callbacks.onReturnHome();
                  }
                },
              },
            },
            icon(Sparkles, "w-4 h-4 shrink-0"),
            el("span", { text: t("modals.daily.rolloverPlayBtn") }),
          );
          initialCountdownRow.replaceWith(rolloverBtn);
        },
      });
    }

    const dailyStatusPill = isArchiveDaily
      ? el(
          "span",
          {
            id: "podium-daily-archive-pill",
            className:
              "inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-400/40 text-emerald-300 text-xs font-bold",
          },
          el("span", { text: t("modals.daily.archiveCompleted") }),
          " ",
          decorativeIcon("✓"),
        )
      : dailyChallenge.streak > 0
        ? el(
            "span",
            {
              id: "podium-daily-streak-pill",
              className:
                "inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/40 text-amber-300 text-xs font-bold",
            },
            icon(Flame, "w-3.5 h-3.5 text-amber-400 shrink-0"),
            el("span", { text: streakText }),
          )
        : null;

    dailyShareRow = createShareActionRow({
      getPayload: getPodiumSharePayload,
      onCopied: () => {
        callbacks.onNotify(t("podium.copiedDaily"));
      },
      onPopupBlockedCopied: (message) => {
        callbacks.onNotify(message);
      },
      onFailed: () => {
        callbacks.onNotify(t("podium.copyFailed"));
      },
      compact: true,
      columns: "auto",
      ariaLabel: t("podium.shareDailySpoilerFree"),
      ids: {
        container: "daily-podium-share-row",
        whatsapp: "btn-daily-podium-share-whatsapp",
        telegram: "btn-daily-podium-share-telegram",
        x: "btn-daily-podium-share-x",
        primary: "btn-daily-podium-share",
      },
    });

    dailySummaryCard = el(
      "section",
      {
        id: "podium-daily-summary-card",
        className: "glass-card-daily rounded-3xl p-4 sm:p-5 space-y-3.5 text-center",
        attrs: {
          "aria-label": t("podium.dailySummaryAria", { number: dailyChallenge.puzzleNumber }),
        },
      },
      el(
        "div",
        { className: "flex items-center justify-between gap-2 flex-wrap" },
        el(
          "div",
          {
            className: "inline-flex items-center gap-2 font-black text-white text-base sm:text-lg",
          },
          icon(Calendar, "w-4 h-4 text-amber-300 shrink-0"),
          el(
            "span",
            {},
            "Namesis ",
            el("bdi", { attrs: { dir: "ltr" }, text: `#${dailyChallenge.puzzleNumber}` }),
          ),
        ),
        dailyStatusPill,
      ),
      el(
        "div",
        { className: "rounded-2xl bg-slate-950/55 border border-amber-400/25 p-3.5 space-y-2.5" },
        createDailyRarityGrid({
          tag: "div",
          id: "podium-daily-rarity-grid",
          className: "text-3xl tracking-[0.2em] select-all leading-none py-0.5",
          rounds: dailyChallenge.rounds,
          labelPrefix: t("podium.spoilerFreeGrid"),
        }),
        el(
          "div",
          { className: "flex flex-col items-center justify-center gap-1.5 text-xs sm:text-sm" },
          el(
            "span",
            { className: "font-black text-amber-300 tabular-nums" },
            decorativeIcon("🏆"),
            " ",
            t("podium.trophyScore", { score: formatNumber(dailyChallenge.score) }),
          ),
          countdownRow,
        ),
      ),
      dailyChallenge.challenger
        ? createDailyChallengeComparisonCard({
            id: "podium-daily-challenge-comparison",
            playerScore: dailyChallenge.score,
            targetScore: dailyChallenge.challenger.targetScore,
            challengerName: dailyChallenge.challenger.challengerName,
          })
        : null,
      el(
        "div",
        { className: "flex flex-col gap-2.5" },
        createScorecardShareButton({
          id: "btn-daily-podium-share-image",
          label: t("podium.shareDailyImage"),
          variant: "daily",
          compact: true,
          onClick: shareScorecardImageAction,
        }).wrapper,
        dailyShareRow.element,
      ),
    );
  }

  // Adaptive podium grid: centered 1-col, centered 2-col, or 3-col
  const firstPlaceCount = podiumEntries.filter((entry) => entry.rank === 1).length;
  const useCenterFirstOrder = podiumEntries.length === 3 && firstPlaceCount === 1;
  const podiumGridClass =
    podiumEntries.length <= 1
      ? "grid grid-cols-1 max-w-sm mx-auto w-full gap-4 items-end pt-3"
      : podiumEntries.length === 2
        ? "grid grid-cols-1 sm:grid-cols-2 max-w-2xl mx-auto w-full gap-4 items-end pt-3"
        : "grid grid-cols-1 sm:grid-cols-3 gap-4 items-end pt-3";

  const podiumGrid = el(
    "section",
    {
      id: "podium-grid",
      className: podiumGridClass,
      attrs: { "aria-label": t("podium.topThreeAria") },
    },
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

  // 3 Highlight Cards
  const countryMeta = getCountryMeta(room.settings.country, activeUiLocale);
  const highlightCards: HTMLElement[] = [];
  const hasBigBlunder = Boolean(
    room.mostCommonOverall && room.mostCommonOverall.count >= calibration.bigBlunderThreshold,
  );
  const showDuplicateTelepathy = !hasBigBlunder && room.totalDuplicateCollisions > 0;

  // Build lazy podium highlight insight candidates (zero shard fetches until first click)
  const podiumInsightCandidates: NameInsightCandidate[] = [];
  const seenHighlightNames = new Set<string>();
  const rarestName =
    room.rarestOverall && room.rarestOverall.count > 0 ? room.rarestOverall.name.trim() : "";
  const renderInlineBullets = (text: string): DomChild[] => {
    const parts = text.split(" • ");
    if (parts.length <= 1) return [text];
    const children: DomChild[] = [];
    parts.forEach((part, idx) => {
      if (idx > 0) {
        children.push(" ", decorativeSeparator(""), " ");
      }
      children.push(part);
    });
    return children;
  };

  if (rarestName && room.rarestOverall) {
    seenHighlightNames.add(rarestName);
    podiumInsightCandidates.push({
      name: rarestName,
      playerNames: [room.rarestOverall.nickname],
      chipPrefix: [decorativeIcon("💎"), " "],
      subtitleDetail: renderInlineBullets(
        t("podium.rarestOverallDetail", { nickname: room.rarestOverall.nickname }),
      ),
    });
  }
  const mostCommonName =
    !showDuplicateTelepathy && room.mostCommonOverall && room.mostCommonOverall.count > 0
      ? room.mostCommonOverall.name.trim()
      : "";
  if (mostCommonName && room.mostCommonOverall && !seenHighlightNames.has(mostCommonName)) {
    seenHighlightNames.add(mostCommonName);
    podiumInsightCandidates.push({
      name: mostCommonName,
      playerNames: [room.mostCommonOverall.nickname],
      chipPrefix: [decorativeIcon("😅"), " "],
      subtitleDetail: renderInlineBullets(
        t("podium.mostCommonOverallDetail", {
          nickname: room.mostCommonOverall.nickname,
        }),
      ),
    });
  }

  let podiumDisposed = false;
  let podiumInsightsHandle: NameInsightsCardHandle | null = null;
  let activeHighlightName: string | null = null;
  let pendingHighlightName: string | null = null;
  let offlineFailedHighlightName: string | null = null;
  let insightsLoadToken = 0;
  const highlightInspectButtons: Array<{ name: string; button: HTMLButtonElement }> = [];
  const isUs = country === "US";
  const getInsightsErrorSource = (): string => (isUs ? t("iUsN") : t("iIlN"));

  const podiumInsightsSlot = el("div", {
    id: "podium-insights-slot",
    className: "space-y-2",
    attrs: { hidden: true, tabindex: "-1" },
  });

  const getHighlightInspectButton = (name: string): HTMLButtonElement | null =>
    highlightInspectButtons.find((entry) => entry.name === name)?.button ?? null;

  const scrollPodiumInsightsIntoView = (): void => {
    if (typeof podiumInsightsSlot.scrollIntoView === "function") {
      podiumInsightsSlot.scrollIntoView({
        behavior: isReducedMotion() ? "auto" : "smooth",
        block: "nearest",
      });
    }
  };

  const renderPodiumInsightsLoading = (): void => {
    const switcherPlaceholder =
      podiumInsightCandidates.length > 1
        ? el(
            "div",
            {
              className:
                "flex flex-wrap items-center gap-2 animate-pulse motion-reduce:animate-none",
              attrs: { "aria-hidden": "true" },
              dataset: { podiumInsightsSkeletonSwitcher: "true" },
            },
            ...podiumInsightCandidates.map((_candidate, idx) =>
              el("div", {
                className:
                  idx === 0
                    ? "min-h-[44px] w-28 rounded-full bg-slate-700/60 border border-slate-600/40"
                    : "min-h-[44px] w-24 rounded-full bg-slate-800/75 border border-slate-700/50",
              }),
            ),
          )
        : null;

    const loadingCard = el(
      "section",
      {
        className:
          "glass-card-highlight rounded-3xl p-4 sm:p-5 space-y-4 overflow-hidden border border-indigo-400/25",
        attrs: {
          "aria-busy": "true",
          dir: getLocaleDir(),
          lang: getLocale(),
        },
        dataset: { podiumInsightsLoading: "true" },
      },
      el(
        "div",
        { className: "flex items-center gap-3" },
        el(
          "div",
          {
            className:
              "w-10 h-10 rounded-xl bg-indigo-500/15 border border-indigo-400/30 flex items-center justify-center shrink-0",
            attrs: { "aria-hidden": "true" },
          },
          icon(ChartColumn, "w-5 h-5 text-indigo-300"),
        ),
        el(
          "div",
          { className: "min-w-0 flex-1 space-y-1.5" },
          el("p", {
            className: "text-sm font-bold text-indigo-100 leading-snug",
            text: t("podium.insightsLoading"),
          }),
          el("div", {
            className:
              "h-2.5 w-36 rounded-full bg-slate-700/60 animate-pulse motion-reduce:animate-none",
            attrs: { "aria-hidden": "true" },
          }),
        ),
      ),
      switcherPlaceholder,
      el(
        "div",
        {
          className:
            "min-h-[420px] flex flex-col justify-between gap-4 animate-pulse motion-reduce:animate-none",
          attrs: { "aria-hidden": "true" },
          dataset: { podiumInsightsSkeletonBody: "true" },
        },
        // Two header badge placeholders
        el(
          "div",
          { className: "flex flex-wrap items-center gap-2" },
          el("div", {
            className: "h-7 w-36 rounded-full bg-slate-700/60 border border-slate-600/35",
          }),
          el("div", {
            className: "h-7 w-44 rounded-full bg-slate-700/50 border border-slate-600/35",
          }),
        ),
        // Gender bar placeholder
        el(
          "div",
          { className: "space-y-2" },
          el("div", { className: "h-3 w-28 rounded bg-slate-700/55" }),
          el("div", { className: "h-3 w-full rounded-full bg-slate-700/65" }),
          el(
            "div",
            { className: "flex items-center justify-between gap-2" },
            el("div", { className: "h-3 w-24 rounded bg-slate-700/45" }),
            el("div", { className: "h-3 w-24 rounded bg-slate-700/45" }),
          ),
        ),
        // Sector bar placeholder (IL only)
        isUs
          ? null
          : el(
              "div",
              {
                className: "space-y-2",
                dataset: { podiumInsightsSkeletonSector: "true" },
              },
              el("div", { className: "h-3 w-32 rounded bg-slate-700/55" }),
              el("div", { className: "h-3 w-full rounded-full bg-slate-700/65" }),
              el(
                "div",
                { className: "flex flex-wrap items-center gap-1.5" },
                el("div", { className: "h-6 w-28 rounded-full bg-slate-700/45" }),
                el("div", { className: "h-6 w-24 rounded-full bg-slate-700/40" }),
              ),
            ),
        // 160px trend chart area placeholder
        el(
          "div",
          { className: "space-y-2" },
          el(
            "div",
            { className: "flex items-center justify-between gap-2" },
            el("div", { className: "h-3 w-44 rounded bg-slate-700/55" }),
            el("div", { className: "h-3 w-24 rounded bg-slate-700/40" }),
          ),
          el("div", {
            className: "h-[160px] w-full rounded-2xl bg-slate-800/60 border border-slate-700/50",
            dataset: { podiumInsightsSkeletonChart: "true" },
          }),
        ),
      ),
    );
    podiumInsightsSlot.replaceChildren(loadingCard);
    announcePolite(t("podium.insightsLoading"));
  };

  const renderPodiumInsightsError = (
    failedName: string,
    restoreFocusAnchor: HTMLElement | null = null,
    offline = false,
  ): void => {
    const shouldRestoreFocus = Boolean(
      restoreFocusAnchor &&
        typeof document !== "undefined" &&
        document.activeElement === restoreFocusAnchor,
    );
    const source = getInsightsErrorSource();
    const retryBtn = el(
      "button",
      {
        className:
          "min-h-[44px] px-6 rounded-full bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-sm shadow-[0_4px_16px_rgba(251,191,36,0.25)] inline-flex items-center justify-center gap-2 transition active:scale-[0.98]",
        attrs: { type: "button" },
        dataset: { podiumInsightsRetry: "true" },
        on: {
          click: () => {
            offlineFailedHighlightName = null;
            inspectHighlightName(failedName, { forceRetry: true });
          },
        },
      },
      icon(RotateCcw, "w-4 h-4 shrink-0"),
      el("span", { text: t("podium.insightsRetry") }),
    );

    const errorDataset: Record<string, string> = offline
      ? { podiumInsightsError: "true", podiumInsightsOfflineError: "true" }
      : { podiumInsightsError: "true" };

    const errorCard = el(
      "section",
      {
        className:
          "glass-card-highlight rounded-3xl p-4 sm:p-5 border border-amber-400/30 flex flex-col items-center text-center gap-3 overflow-hidden",
        attrs: {
          dir: getLocaleDir(),
          lang: getLocale(),
        },
        dataset: errorDataset,
      },
      el(
        "div",
        {
          className:
            "w-11 h-11 rounded-2xl bg-amber-500/15 border border-amber-400/25 flex items-center justify-center",
          attrs: { "aria-hidden": "true" },
        },
        icon(offline ? WifiOff : TriangleAlert, "w-5 h-5 text-amber-400"),
      ),
      el("p", {
        className: "text-sm font-bold text-white leading-snug max-w-sm",
        text: offline ? t("iOffErr", { source }) : t("podium.insightsLoadError"),
      }),
      offline
        ? el("p", {
            className: "text-xs text-slate-400 leading-relaxed max-w-xs",
            text: t("iOffErrS"),
          })
        : null,
      retryBtn,
    );
    podiumInsightsSlot.replaceChildren(errorCard);
    if (shouldRestoreFocus) {
      focusFirstAvailable(retryBtn, podiumInsightsSlot);
    }
    announceAssertive(
      offline ? t("iOffErrA", { source, name: failedName }) : t("podium.insightsLoadError"),
    );
  };

  const syncHighlightInspectButtons = (): void => {
    const isPanelOpen = !podiumInsightsSlot.hidden;
    for (const { name, button } of highlightInspectButtons) {
      const active = isPanelOpen && activeHighlightName === name;
      button.setAttribute("aria-expanded", String(active));
      button.className = active
        ? "mt-2 min-h-[44px] px-3 rounded-full bg-amber-400/20 border border-amber-400 text-amber-200 font-bold text-xs shadow-[0_0_12px_rgba(251,191,36,0.25)] inline-flex items-center gap-1.5 transition active:scale-[0.98]"
        : "mt-2 min-h-[44px] px-3 rounded-full bg-slate-800/80 hover:bg-slate-700/90 border border-slate-600/75 hover:border-amber-400/45 text-slate-200 hover:text-white font-bold text-xs inline-flex items-center gap-1.5 transition active:scale-[0.98]";
    }
  };

  const mountOrSelectPodiumInsights = (
    name: string,
    createCard: typeof import("../components/nameInsights/nameInsightsCard").createNameInsightsCard,
    restoreFocusAnchor: HTMLElement | null = null,
  ): void => {
    const shouldRestoreFocus = Boolean(
      restoreFocusAnchor &&
        typeof document !== "undefined" &&
        document.activeElement === restoreFocusAnchor,
    );
    if (!podiumInsightsHandle) {
      podiumInsightsHandle = createCard({
        candidates: podiumInsightCandidates,
        country,
        id: "podium-insights-card",
        initialSelectedName: name,
        switcherAriaLabel: countryMeta.podiumInsightsSwitcherAriaLabel,
        showEmptyStateForSingleCandidate: true,
        onSelectName: (selectedName) => {
          activeHighlightName = selectedName;
          syncHighlightInspectButtons();
        },
      });
      podiumInsightsSlot.replaceChildren(podiumInsightsHandle.element);
    } else {
      podiumInsightsHandle.selectName(name);
    }

    activeHighlightName = podiumInsightsHandle.getSelectedName() ?? name;
    podiumInsightsSlot.hidden = false;
    syncHighlightInspectButtons();
    if (shouldRestoreFocus) {
      const activeSwitcherBtn = podiumInsightsHandle.element.querySelector<HTMLButtonElement>(
        '[data-winner-switch-index][aria-pressed="true"]',
      );
      const cardHeading = podiumInsightsHandle.element.querySelector<HTMLElement>("h2");
      focusFirstAvailable(activeSwitcherBtn, cardHeading, podiumInsightsSlot);
    }
    scrollPodiumInsightsIntoView();
  };

  const inspectHighlightName = (name: string, options?: { forceRetry?: boolean }): void => {
    if (!options?.forceRetry && !podiumInsightsSlot.hidden && activeHighlightName === name) {
      insightsLoadToken += 1;
      transferFocusIfContained(podiumInsightsSlot, getHighlightInspectButton(name));
      podiumInsightsSlot.hidden = true;
      activeHighlightName = null;
      pendingHighlightName = null;
      offlineFailedHighlightName = null;
      if (!podiumInsightsHandle) {
        podiumInsightsSlot.replaceChildren();
      }
      syncHighlightInspectButtons();
      return;
    }

    offlineFailedHighlightName = null;
    const focusStartedInSlot = isFocusWithin(podiumInsightsSlot);
    const temporaryFocusAnchor = focusStartedInSlot
      ? transferFocusIfContained(
          podiumInsightsSlot,
          getHighlightInspectButton(name),
          podiumInsightsSlot,
        )
      : null;

    const loadedCard = nameInsightsCardLoader.get();
    if (loadedCard) {
      insightsLoadToken += 1;
      pendingHighlightName = null;
      mountOrSelectPodiumInsights(name, loadedCard.createNameInsightsCard, temporaryFocusAnchor);
      return;
    }

    insightsLoadToken += 1;
    const requestToken = insightsLoadToken;
    pendingHighlightName = name;
    activeHighlightName = name;
    renderPodiumInsightsLoading();
    podiumInsightsSlot.hidden = false;
    syncHighlightInspectButtons();
    scrollPodiumInsightsIntoView();

    // Start shard preloading concurrently with the insights card chunk on uncached clicks
    const preloadTargetShard = (dataMod: typeof import("../../data/nameInsights")): void => {
      if (country === DEFAULT_COUNTRY_CODE) {
        dataMod.preloadNameInsights(name);
      } else {
        dataMod.preloadNameInsights(name, country);
      }
    };
    const loadedInsightsData = nameInsightsDataLoader.get();
    if (loadedInsightsData) {
      preloadTargetShard(loadedInsightsData);
    } else {
      void nameInsightsDataLoader
        .load()
        .then((dataMod) => {
          if (podiumDisposed || requestToken !== insightsLoadToken) return;
          preloadTargetShard(dataMod);
        })
        .catch(() => {
          // benign-catch: best-effort shard preload; insights card handles explicit loadNameInsights errors
        });
    }

    void nameInsightsCardLoader
      .load()
      .then((mod) => {
        if (
          podiumDisposed ||
          requestToken !== insightsLoadToken ||
          podiumInsightsSlot.hidden ||
          !pendingHighlightName
        ) {
          return;
        }
        const targetName = pendingHighlightName;
        pendingHighlightName = null;
        offlineFailedHighlightName = null;
        mountOrSelectPodiumInsights(targetName, mod.createNameInsightsCard, temporaryFocusAnchor);
      })
      .catch(() => {
        // benign-catch: podium insights card load failure handled via inline error state
        if (
          podiumDisposed ||
          requestToken !== insightsLoadToken ||
          podiumInsightsSlot.hidden ||
          !pendingHighlightName
        ) {
          return;
        }
        const failedName = pendingHighlightName;
        pendingHighlightName = null;
        activeHighlightName = failedName;
        const offline = isBrowserOffline();
        offlineFailedHighlightName = offline ? failedName : null;
        renderPodiumInsightsError(failedName, temporaryFocusAnchor, offline);
        syncHighlightInspectButtons();
      });
  };

  const handleWindowOnline = (): void => {
    if (
      podiumDisposed ||
      podiumInsightsSlot.hidden ||
      !offlineFailedHighlightName ||
      offlineFailedHighlightName !== activeHighlightName
    ) {
      return;
    }
    const failedName = offlineFailedHighlightName;
    offlineFailedHighlightName = null;
    inspectHighlightName(failedName, { forceRetry: true });
  };

  if (typeof window !== "undefined") {
    window.addEventListener("online", handleWindowOnline);
  }

  const buildHighlightInspectButton = (
    name: string,
    kind: "rarest" | "most_common",
  ): HTMLButtonElement => {
    const btn = el(
      "button",
      {
        className: "",
        attrs: {
          type: "button",
          "aria-expanded": "false",
          "aria-controls": "podium-insights-slot",
          "aria-label": countryMeta.formatInsightsButtonAriaLabel(name),
        },
        dataset: {
          podiumInspectName: name,
          podiumHighlightInspect: kind,
        },
        on: {
          click: () => {
            inspectHighlightName(name);
          },
        },
      },
      icon(ChartColumn, "w-3.5 h-3.5 shrink-0"),
      el("span", { text: countryMeta.insightsButtonLabel }),
    );
    highlightInspectButtons.push({ name, button: btn });
    return btn;
  };

  // 1. Rarest Overall
  highlightCards.push(
    el(
      "article",
      {
        className:
          "glass-card rounded-2xl p-4 flex flex-col justify-between gap-2 border border-violet-400/35",
      },
      el(
        "div",
        { className: "space-y-1.5" },
        el(
          "div",
          { className: "flex items-center gap-1.5 text-xs font-bold text-violet-300" },
          icon(Gem, "w-4 h-4"),
          el("span", { text: t("podium.rarestTitle") }),
        ),
        room.rarestOverall
          ? buildNameHighlightBody(
              room.rarestOverall,
              [
                countryMeta.formatOnlyInCountry(formatNumber(room.rarestOverall.count)),
                " ",
                decorativeSeparator(""),
                " ",
                room.rarestOverall.nickname,
              ],
              country,
            )
          : el("div", {
              className: "text-sm text-slate-400",
              text: t("podium.noValidName"),
            }),
      ),
      countryMeta.hasInsightsData && rarestName
        ? el("div", {}, buildHighlightInspectButton(rarestName, "rarest"))
        : null,
    ),
  );

  // 2. Most Common Blunder (or Duplicate Telepathy fallback if none >= 5,000)
  highlightCards.push(
    el(
      "article",
      {
        className:
          "glass-card rounded-2xl p-4 flex flex-col justify-between gap-2 border border-rose-400/30",
      },
      el(
        "div",
        { className: "space-y-1.5" },
        el(
          "div",
          { className: "flex items-center gap-1.5 text-xs font-bold text-rose-300" },
          icon(Sparkles, "w-4 h-4"),
          el("span", {
            text: showDuplicateTelepathy ? t("podium.telepathyTitle") : t("podium.mostCommonTitle"),
          }),
        ),
        showDuplicateTelepathy
          ? el(
              "div",
              { className: "space-y-0.5" },
              el("div", {
                className: "text-xl font-black text-white",
                text: formatCount(
                  room.totalDuplicateCollisions,
                  t("podium.collisionOne"),
                  t("podium.collisionOther"),
                ),
              }),
              el("div", {
                className: "text-xs text-slate-300",
                text: t("podium.sameNamesNote"),
              }),
            )
          : room.mostCommonOverall
            ? buildNameHighlightBody(
                room.mostCommonOverall,
                [
                  countryMeta.formatCountInCountry(formatNumber(room.mostCommonOverall.count)),
                  " ",
                  decorativeSeparator(""),
                  " ",
                  room.mostCommonOverall.nickname,
                ],
                country,
              )
            : el("div", {
                className: "text-sm text-slate-400",
                text: t("podium.cleanGame"),
              }),
      ),
      countryMeta.hasInsightsData && mostCommonName
        ? el("div", {}, buildHighlightInspectButton(mostCommonName, "most_common"))
        : null,
    ),
  );

  syncHighlightInspectButtons();

  // 3. Most Consistent Player
  highlightCards.push(
    el(
      "article",
      {
        className: "glass-card rounded-2xl p-4 space-y-1.5 border border-emerald-400/35",
      },
      el(
        "div",
        { className: "flex items-center gap-1.5 text-xs font-bold text-emerald-300" },
        icon(Target, "w-4 h-4"),
        el("span", { text: t("podium.mostConsistentTitle") }),
      ),
      room.mostConsistentPlayer
        ? el(
            "div",
            { className: "space-y-0.5" },
            el("div", {
              className: "text-xl font-black text-white",
              text: room.mostConsistentPlayer.nickname,
            }),
            el(
              "div",
              {
                className: "text-xs text-slate-300",
              },
              formatCount(
                room.mostConsistentPlayer.validRounds,
                t("podium.validRoundOne"),
                t("podium.validRoundOther"),
              ),
              " ",
              decorativeSeparator(""),
              " ",
              formatCount(
                room.mostConsistentPlayer.firstPlaceCount,
                t("podium.winOne"),
                t("podium.winOther"),
              ),
            ),
          )
        : el("div", {
            className: "text-sm text-slate-400",
            text: t("podium.noDataYet"),
          }),
    ),
  );

  const highlightsGrid = el(
    "section",
    {
      className: "grid grid-cols-1 sm:grid-cols-3 gap-3",
      attrs: { "aria-label": t("podium.highlightsAria") },
    },
    ...highlightCards,
  );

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
  let latestRoom = room;
  const extraStandings = el(
    "section",
    {
      id: "podium-standings-card",
      className: "glass-card rounded-3xl p-4 space-y-2",
    },
    el("h2", {
      className: "text-sm font-black text-slate-200",
      text: t("podium.fullStandings"),
    }),
    extraStandingsList,
  );

  const kickConfirmController = createKickConfirmationController({
    enabled: isHost && !soloMode && Boolean(callbacks.onKickPlayer),
    container: extraStandingsList,
    getArmedRow: (playerId) =>
      extraStandingsList.querySelector(`[data-podium-standing-player-id="${playerId}"]`),
    onStateChange: (change) => {
      renderStandings(latestRoom, change.focusConfirmForId, change.focusKickForId);
    },
  });

  let lastStandingsSignature: string | null = null;

  const renderStandings = (
    targetRoom: RoomState,
    focusConfirmForId?: string,
    focusKickForId?: string,
  ): void => {
    latestRoom = targetRoom;
    const players = Object.values(targetRoom.players);
    const { shouldRender, signature } = reconcileStandingsKickRender({
      players,
      controller: kickConfirmController,
      lastSignature: lastStandingsSignature,
      focusConfirmForId,
      focusKickForId,
    });
    if (!shouldRender) return;
    lastStandingsSignature = signature;

    const standings = rankLeaderboard(
      players,
      undefined,
      getCountryCalibration(targetRoom.settings.country),
    );
    const canHostKick = isHost && !soloMode && Boolean(callbacks.onKickPlayer);
    const hasKickable = canHostKick && standings.some((entry) => !entry.player.isHost);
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
      hasKickable || hasReadyGuest ? standings : standings.length > 3 ? standings.slice(3) : [];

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
      const { isArmed, controls: kickControls } = createStandingsKickControls({
        player: entry.player,
        canHostKick,
        controller: kickConfirmController,
        onKick: (id) => callbacks.onKickPlayer?.(id),
      });

      fragment.appendChild(
        el(
          "li",
          {
            className: `flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2 text-sm transition ${
              isArmed ? KICK_ARMED_ROW_CLASS : "bg-slate-900/60 border-slate-700/60"
            }`,
            dataset: {
              podiumStandingPlayerId: entry.player.id,
              ...(isArmed ? { kickArmed: "true" } : {}),
            },
          },
          el(
            "span",
            {
              className: "inline-flex items-center gap-2 font-bold text-white min-w-0 flex-wrap",
            },
            el("bdi", { attrs: { dir: "ltr" }, text: `#${entry.rank}` }),
            createPlayerAvatarBadge(entry.player, { size: "xs" }),
            el("bdi", { className: "truncate", text: entry.player.nickname }),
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
          el(
            "div",
            { className: "flex items-center gap-1.5 shrink-0 ms-auto" },
            el("span", {
              className: "font-black text-amber-300 tabular-nums",
              text: t("count.points", { score: formatNumber(entry.player.score) }),
            }),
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
        itemSelector: 'button[data-kick-btn="true"]',
        fallbacks: [
          playAgainOrWaiting,
          ...(shareRow ? [shareRow.primaryButton ?? shareRow.whatsappButton] : []),
          ...(playNextUnplayedBtn ? [playNextUnplayedBtn] : []),
          ...(dailyHubBtn ? [dailyHubBtn] : []),
          homeBtn,
        ],
      },
    );
    kickConfirmController.applyFocus(extraStandingsList, focusConfirmForId, focusKickForId);
  };

  const roundRecapAccordion = buildRoundRecapAccordion(room, localPlayerId, activeUiLocale);

  // Share Scorecard Image + Multi-Channel Direct Share Row (non-daily modes only; Daily mode renders #btn-daily-podium-share-image & #daily-podium-share-row inside #podium-daily-summary-card)
  const shareImageBtn = dailyChallenge
    ? null
    : createScorecardShareButton({
        id: "btn-share-scorecard-image",
        label: t("podium.shareScorecardImage"),
        variant: "podium",
        onClick: shareScorecardImageAction,
      });

  const shareRow = dailyChallenge
    ? null
    : createShareActionRow({
        getPayload: getPodiumSharePayload,
        onCopied: () => {
          callbacks.onNotify(t("podium.copiedGame"));
        },
        onPopupBlockedCopied: (message) => {
          callbacks.onNotify(message);
        },
        onFailed: () => {
          callbacks.onNotify(t("podium.copyFailed"));
        },
        ids: {
          container: "podium-share-row",
          whatsapp: "btn-share-summary-whatsapp",
          telegram: "btn-share-summary-telegram",
          x: "btn-share-summary-x",
          primary: "btn-share-summary",
        },
      });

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

  const actionsCard = isHost
    ? el(
        "section",
        { className: "space-y-3 pt-1" },
        reactionTray?.element ?? null,
        shareImageBtn?.wrapper ?? null,
        shareRow?.element ?? null,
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
        shareImageBtn?.wrapper ?? null,
        shareRow?.element ?? null,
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

  const initialInstallMode: PwaInstallMode = options.installMode ?? "none";
  const initialShowInstall = Boolean(options.showInstallPrompt) && initialInstallMode !== "none";

  const podiumInstallBtnLabel = el("span", {
    text: isIosInstallMode(initialInstallMode) ? t("pwa.podiumIosBtn") : t("pwa.podiumInstallBtn"),
  });

  const podiumInstallBtn = el(
    "button",
    {
      id: "btn-podium-install",
      className:
        "min-h-[44px] min-w-[44px] px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 border border-indigo-300/40 text-white font-bold text-sm inline-flex items-center justify-center gap-2 transition shrink-0",
      attrs: { type: "button" },
      dataset: { installMode: initialInstallMode },
      on: {
        click: () => {
          callbacks.onInstallClick?.();
        },
      },
    },
    icon(Download, "w-4 h-4 shrink-0"),
    podiumInstallBtnLabel,
  );

  const podiumInstallDismissBtn = el(
    "button",
    {
      id: "btn-podium-install-dismiss",
      className:
        "min-h-[44px] min-w-[44px] px-3.5 py-2 rounded-xl bg-slate-900/70 hover:bg-slate-800 border border-slate-700/70 text-slate-300 hover:text-white font-semibold text-sm inline-flex items-center justify-center gap-1.5 transition shrink-0",
      attrs: {
        type: "button",
        "aria-label": t("pwa.podiumDismissAria"),
      },
      on: {
        click: () => {
          transferFocusIfContained(podiumInstallCard, homeBtn);
          podiumInstallCard.hidden = true;
          callbacks.onDismissInstallPrompt?.();
          announcePolite(t("pwa.podiumDismissedAnnounce"));
        },
      },
    },
    icon(X, "w-4 h-4 shrink-0"),
    el("span", { text: t("pwa.podiumDismissBtn") }),
  );

  const podiumIosBackupBtn = el(
    "button",
    {
      id: "btn-podium-ios-backup",
      className:
        "min-h-[44px] min-w-[44px] px-3.5 py-2 rounded-xl bg-amber-400/15 hover:bg-amber-400/25 border border-amber-400/40 text-amber-200 hover:text-amber-100 font-bold text-xs sm:text-sm inline-flex items-center justify-center gap-1.5 transition shrink-0",
      attrs: {
        type: "button",
        hidden: !isIosInstallMode(initialInstallMode) || !callbacks.onOpenBackup,
      },
      on: {
        click: () => {
          callbacks.onOpenBackup?.();
        },
      },
    },
    el("span", { text: t("pwa.podiumIosBackupBtn") }),
  );

  const podiumIosStorageHint = el("p", {
    id: "podium-ios-storage-hint",
    className:
      "text-xs text-amber-200/90 leading-snug bg-amber-500/10 border border-amber-400/25 rounded-xl px-3 py-2 mt-2",
    attrs: {
      hidden: !isIosInstallMode(initialInstallMode),
    },
    text: t("pwa.podiumIosStorageHint"),
  });

  const podiumInstallCard = el(
    "section",
    {
      id: "podium-install-card",
      className:
        "glass-card rounded-3xl p-4 sm:p-5 border border-indigo-400/35 bg-indigo-950/25 flex flex-col sm:flex-row sm:items-center justify-between gap-4",
      attrs: {
        "aria-label": t("pwa.podiumCardAria"),
        hidden: !initialShowInstall,
      },
      dataset: { installMode: initialInstallMode },
    },
    el(
      "div",
      { className: "flex items-start gap-3 min-w-0" },
      el(
        "span",
        {
          className:
            "w-10 h-10 rounded-xl bg-indigo-500/20 border border-indigo-400/40 text-indigo-300 flex items-center justify-center shrink-0 mt-0.5",
          attrs: { "aria-hidden": "true" },
        },
        icon(Download, "w-5 h-5"),
      ),
      el(
        "div",
        { className: "space-y-1 min-w-0" },
        el(
          "h3",
          { className: "text-sm sm:text-base font-black text-white leading-snug" },
          t("pwa.podiumTitlePrefix"),
          el("bdi", { attrs: { dir: "ltr" }, text: "Namesis" }),
          t("pwa.podiumTitleSuffix"),
        ),
        el("p", {
          className: "text-xs sm:text-sm text-slate-300 leading-snug",
          text: t("pwa.podiumDesc"),
        }),
        podiumIosStorageHint,
      ),
    ),
    el(
      "div",
      { className: "flex flex-wrap items-center gap-2 shrink-0" },
      podiumInstallBtn,
      podiumIosBackupBtn,
      podiumInstallDismissBtn,
    ),
  );

  const setInstallPromptState = (mode: PwaInstallMode, show: boolean): void => {
    const visible = show && mode !== "none";
    if (!visible) {
      transferFocusIfContained(podiumInstallCard, homeBtn);
    }
    podiumInstallCard.hidden = !visible;
    podiumInstallCard.dataset.installMode = mode;
    podiumInstallBtn.dataset.installMode = mode;
    const isIos = isIosInstallMode(mode);
    podiumInstallBtnLabel.textContent = isIos ? t("pwa.podiumIosBtn") : t("pwa.podiumInstallBtn");
    podiumIosStorageHint.hidden = !isIos;
    podiumIosBackupBtn.hidden = !isIos || !callbacks.onOpenBackup;
  };

  const spectatorSeatBanner =
    role === "spectator" && !soloMode && !dailyChallenge && callbacks.onClaimSeat
      ? createSpectatorSeatBanner(room, {
          layout: "compact",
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
    dailySummaryCard,
    podiumGrid,
    highlightsGrid,
    podiumInsightsSlot,
    soloCareerStrip,
    extraStandings,
    roundRecapAccordion,
    actionsCard,
    podiumInstallCard,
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
    setInstallPromptState,
    dispose: () => {
      podiumDisposed = true;
      offlineFailedHighlightName = null;
      insightsLoadToken += 1;
      if (typeof window !== "undefined") {
        window.removeEventListener("online", handleWindowOnline);
      }
      kickConfirmController.dispose();
      dailyRolloverController?.dispose();
      dailyRolloverController = null;
      podiumInsightsHandle?.dispose();
      podiumInsightsHandle = null;
      reactionTray?.dispose();
      dailyShareRow?.dispose();
      dailyShareRow = null;
      shareRow?.dispose();
    },
  };
}
