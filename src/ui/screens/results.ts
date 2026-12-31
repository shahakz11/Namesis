/**
 * Dramatic Results Reveal Screen (`room.phase === "results"`).
 *
 * Features:
 * - Staggered card reveal (Beat 1: Disqualified/Duplicates -> Beat 2: Common to Rarest -> Beat 3: Winner)
 * - Instant "דלג על האנימציה" (Skip Animation) button + automatic instant reveal under `prefers-reduced-motion`
 * - Duplicate collision banner ("💥 טלפתיה! ...") with `duplicate_buzzer` cue
 * - Logarithmic rarity meter bar + color-coded rarity tier badge
 * - Explicit points breakdown (`+100` / `+120` with `+20 💎`) and neutral `0` (never red `+0`!)
 * - Streak badge (`🔥 רצף ×2`), all-disqualified callout, and cumulative leaderboard with rank ties
 */

import {
  ArrowDown,
  ArrowUp,
  ChartColumn,
  Eye,
  FastForward,
  Flame,
  Gem,
  Minus,
  Pause,
  Play,
  Sparkles,
  Trophy,
  Users,
  Zap,
} from "lucide";
import { getCountryMeta } from "@/data/countryMeta";
import { getCountryCalibration } from "@/engine/calibration";
import { getConstraintById } from "@/engine/constraints";
import { loadNameDatabaseForCountry } from "@/engine/database";
import { rankLeaderboard } from "@/engine/scoring";
import { evaluateShadowGuess, type ShadowGuessEvaluation } from "@/engine/shadowGuess";
import { formatLocalizedList, formatRankOrdinal, t } from "@/i18n";
import { loadSingleKeyShortcutsEnabled } from "@/network/storage";
import {
  type AppRole,
  type AudioCue,
  DEFAULT_COUNTRY_CODE,
  getOwnRecordValue,
  type ReactionEmoji,
  type RoomState,
  type RoundResult,
  resolveResultsAutoAdvanceSec,
  resolveRoundMultiplier,
  type UiLocale,
} from "@/types";
import { announcePolite } from "../announcer";
import { isolateUiLocaleText, renderCanonicalizedName } from "../bidi";
import { createPlayerAvatarBadge } from "../components/avatarBadge";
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
  RARITY_TIER_META,
  renderStatusBadgeContent,
  type StatusBadge,
} from "../components/roundBadges";
import { createSpectatorSeatBanner } from "../components/spectatorSeatBanner";
import { triggerConfetti } from "../confetti";
import {
  decorativeIcon,
  decorativeSeparator,
  el,
  formatNumber,
  icon,
  isReducedMotion,
  shortcutKeycap,
  syncActionButton,
} from "../dom";
import { replaceChildrenPreservingFocus } from "../domFocus";
import { nameInsightsCardLoader } from "../loaders/componentLoaders";
import { nameInsightsDataLoader } from "../loaders/engineLoaders";
import { loadShadowGuess } from "../shadowGuessStore";

export type ResultsAutoAdvancePauseReason = "insights" | "kick";

interface ResultsCallbacks {
  onNextRound: () => void;
  onPlayCue: (cue: AudioCue, stepIndex?: number) => void;
  onKickPlayer?: (playerId: string) => void;
  onSendReaction?: (emoji: ReactionEmoji) => void;
  onRevealComplete?: () => void;
  onTogglePauseAutoAdvance?: () => void;
  onExtendAutoAdvance?: () => void;
  onSmartPauseAutoAdvance?: (reason: ResultsAutoAdvancePauseReason) => void;
  onClearAutoAdvanceKickPause?: () => void;
  onClaimSeat?: () => boolean | undefined;
}

interface ResultsOptions {
  soloMode?: boolean;
  dailyChallenge?: boolean;
  getAutoAdvancePauseReason?: () => ResultsAutoAdvancePauseReason | null;
  locale?: UiLocale;
  skipReveal?: boolean;
}

export interface ResultsView {
  element: HTMLElement;
  patch: (room: RoomState) => void;
  resetClaimPending?: () => void;
  updateAutoAdvanceTimer: (remainingMs: number, totalMs: number) => void;
  skipReveal: () => boolean;
  dispose: () => void;
}

function formatRankBadge(result: RoundResult): StatusBadge {
  if (result.status === "valid" && result.rank !== null) {
    if (result.rank === 1) {
      return {
        text: t("results.rank1"),
        glyph: "🥇",
        iconPosition: "leading",
        className: "border-amber-400/60 bg-amber-400/20 text-amber-200",
      };
    }
    if (result.rank === 2) {
      return {
        text: t("results.rank2"),
        glyph: "🥈",
        iconPosition: "leading",
        className: "border-slate-300/45 bg-slate-300/15 text-slate-100",
      };
    }
    if (result.rank === 3) {
      return {
        text: t("results.rank3"),
        glyph: "🥉",
        iconPosition: "leading",
        className: "border-orange-400/45 bg-orange-500/15 text-orange-200",
      };
    }
    return {
      text: t("results.rankN", { rank: formatRankOrdinal(result.rank) }),
      className: "border-indigo-400/40 bg-indigo-500/15 text-indigo-200",
    };
  }

  return getNonValidStatusBadge(result.status);
}

function formatShadowRankBadge(evaluation: ShadowGuessEvaluation): StatusBadge {
  if (evaluation.status === "valid" && evaluation.hypotheticalRank !== null) {
    if (evaluation.hypotheticalRank === 1) {
      return {
        text: t("results.shadowWouldRank1"),
        glyph: "🥇",
        iconPosition: "leading",
        className: "border-amber-400/60 bg-amber-400/20 text-amber-200",
      };
    }
    if (evaluation.hypotheticalRank === 2) {
      return {
        text: t("results.shadowWouldRank2"),
        glyph: "🥈",
        iconPosition: "leading",
        className: "border-slate-300/45 bg-slate-300/15 text-slate-100",
      };
    }
    if (evaluation.hypotheticalRank === 3) {
      return {
        text: t("results.shadowWouldRank3"),
        glyph: "🥉",
        iconPosition: "leading",
        className: "border-orange-400/45 bg-orange-500/15 text-orange-200",
      };
    }
    return {
      text: t("results.shadowWouldRankN", { rank: evaluation.hypotheticalRank }),
      className: "border-cyan-400/45 bg-cyan-500/15 text-cyan-200",
    };
  }
  return getNonValidStatusBadge(evaluation.status);
}

function buildDuplicateCallouts(results: readonly RoundResult[]): string[] {
  const byName = new Map<string, string[]>();
  for (const res of results) {
    if (res.status !== "duplicate") continue;
    const key = res.canonicalName || res.submittedName;
    const list = byName.get(key) ?? [];
    list.push(res.nickname);
    byName.set(key, list);
  }
  const messages: string[] = [];
  for (const [name, nicks] of byName) {
    if (nicks.length >= 2) {
      messages.push(t("results.telepathy", { names: formatLocalizedList(nicks), word: name }));
    }
  }
  return messages;
}

export function createResultsScreen(
  room: RoomState,
  role: AppRole,
  localPlayerId: string | null,
  previousRanks: ReadonlyMap<string, number>,
  callbacks: ResultsCallbacks,
  options: ResultsOptions = {},
): ResultsView {
  const isHost = role === "host";
  const isSoloMode = Boolean(options.soloMode);
  const isDailyChallenge = Boolean(options.dailyChallenge);
  const canHostKick = isHost && !isSoloMode && Boolean(callbacks.onKickPlayer);
  const triggerSmartPause = (reason: ResultsAutoAdvancePauseReason): void => {
    if (!isHost || !revealComplete) return;
    callbacks.onSmartPauseAutoAdvance?.(reason);
  };
  const isFinalRound = room.round >= room.settings.roundsCount;
  const countryMeta = getCountryMeta(room.settings.country);
  const country = countryMeta.code;
  const calibration = getCountryCalibration(country);
  const constraint = getConstraintById(room.constraint, country, options.locale);
  const results = room.roundResults[room.round] ?? [];
  const validResults = results.filter((r) => r.status === "valid");
  const roundMultiplier = results.some((r) => (r.multiplier ?? 1) > 1)
    ? 2
    : results.length === 0
      ? resolveRoundMultiplier(room, { dailyChallenge: isDailyChallenge })
      : 1;
  const isDoublePointsRound = roundMultiplier > 1;
  const duplicateCallouts = buildDuplicateCallouts(results);

  // Extract deduplicated CBS-backed round names (count > 0), ordered:
  // Rank 1 winners first, then local player name, then other unique names by rarity (ascending count).
  interface RoundInsightEntry {
    name: string;
    playerNames: string[];
    isWinner: boolean;
    isLocalPlayer: boolean;
    minCount: number;
    firstIndex: number;
  }

  const insightEntries: RoundInsightEntry[] = [];
  const insightByName = new Map<string, RoundInsightEntry>();
  results.forEach((res, idx) => {
    if (res.count <= 0) return;
    const roundName = (res.canonicalName || res.submittedName).trim();
    if (!roundName) return;
    const isWinner = res.status === "valid" && res.rank === 1;
    const isLocalPlayer = localPlayerId !== null && res.playerId === localPlayerId;
    const displayNick = isLocalPlayer
      ? t("results.nickYou", { nickname: res.nickname })
      : res.nickname;
    const existing = insightByName.get(roundName);
    if (existing) {
      if (!existing.playerNames.includes(displayNick)) {
        existing.playerNames.push(displayNick);
      }
      if (isWinner) existing.isWinner = true;
      if (isLocalPlayer) existing.isLocalPlayer = true;
      if (res.count < existing.minCount) existing.minCount = res.count;
    } else {
      const entry: RoundInsightEntry = {
        name: roundName,
        playerNames: [displayNick],
        isWinner,
        isLocalPlayer,
        minCount: res.count,
        firstIndex: idx,
      };
      insightByName.set(roundName, entry);
      insightEntries.push(entry);
    }
  });

  insightEntries.sort((a, b) => {
    const groupA = a.isWinner ? 0 : a.isLocalPlayer ? 1 : 2;
    const groupB = b.isWinner ? 0 : b.isLocalPlayer ? 1 : 2;
    if (groupA !== groupB) return groupA - groupB;
    if (a.minCount !== b.minCount) return a.minCount - b.minCount;
    return a.firstIndex - b.firstIndex;
  });

  const roundCandidates: NameInsightCandidate[] = insightEntries.map((entry) => ({
    name: entry.name,
    playerNames: entry.playerNames,
    isWinner: entry.isWinner,
    chipPrefix: entry.isWinner
      ? [decorativeIcon("🥇"), " "]
      : entry.isLocalPlayer
        ? [t("results.you"), " ", decorativeSeparator(""), " "]
        : undefined,
    subtitleDetail:
      entry.playerNames.length > 0
        ? t("results.submittedBy", { names: formatLocalizedList(entry.playerNames) })
        : undefined,
  }));

  let resultsDisposed = false;
  let pendingInspectName: string | null = null;

  // Softly preload shards only for Rank 1 winners and the local player name when country has insights
  const preloadTargets = countryMeta.hasInsightsData
    ? insightEntries
        .filter((entry) => entry.isWinner || entry.isLocalPlayer)
        .map((entry) => entry.name)
    : [];
  if (preloadTargets.length > 0) {
    const preloadForCountry = (
      mod: typeof import("../../data/nameInsights"),
      name: string,
    ): void => {
      if (country === DEFAULT_COUNTRY_CODE) {
        mod.preloadNameInsights(name);
      } else {
        mod.preloadNameInsights(name, country);
      }
    };
    const loadedInsights = nameInsightsDataLoader.get();
    if (loadedInsights) {
      for (const name of preloadTargets) {
        preloadForCountry(loadedInsights, name);
      }
    } else {
      void nameInsightsDataLoader
        .load()
        .then((mod) => {
          if (resultsDisposed) return;
          for (const name of preloadTargets) {
            preloadForCountry(mod, name);
          }
        })
        .catch(() => {
          // benign-catch: best-effort shard preload
        });
    }
  }

  const inspectButtons: Array<{ name: string; button: HTMLButtonElement }> = [];
  const syncInspectButtonStyles = (activeName: string | null): void => {
    for (const { name, button } of inspectButtons) {
      const active = activeName !== null && name === activeName;
      button.setAttribute("aria-pressed", String(active));
      button.className = active
        ? "min-h-[44px] px-3 rounded-full bg-amber-400/20 border border-amber-400 text-amber-200 font-bold text-xs shadow-[0_0_12px_rgba(251,191,36,0.25)] inline-flex items-center gap-1.5 shrink-0 transition active:scale-[0.98]"
        : "min-h-[44px] px-3 rounded-full bg-slate-800/80 hover:bg-slate-700/90 border border-slate-600/75 hover:border-amber-400/45 text-slate-200 hover:text-white font-bold text-xs inline-flex items-center gap-1.5 shrink-0 transition active:scale-[0.98]";
    }
  };

  let winnerInsights: NameInsightsCardHandle | null = null;
  let winnerInsightsNode: HTMLElement | null = null;

  if (countryMeta.hasInsightsData && roundCandidates.length > 0) {
    const loadedCard = nameInsightsCardLoader.get();
    if (loadedCard) {
      winnerInsights = loadedCard.createNameInsightsCard({
        candidates: roundCandidates,
        country,
        id: "winner-insights-card",
        switcherAriaLabel: countryMeta.roundInsightsSwitcherAriaLabel,
        onSelectName: (selectedName) => {
          syncInspectButtonStyles(selectedName);
          triggerSmartPause("insights");
        },
      });
      winnerInsightsNode = winnerInsights.element;
    } else {
      const placeholder = el("div", {
        className: "reveal-card",
        attrs: { "aria-hidden": "true" },
      });
      winnerInsightsNode = placeholder;
      void nameInsightsCardLoader
        .load()
        .then((mod) => {
          if (resultsDisposed) return;
          winnerInsights = mod.createNameInsightsCard({
            candidates: roundCandidates,
            country,
            id: "winner-insights-card",
            initialSelectedName: pendingInspectName ?? undefined,
            switcherAriaLabel: countryMeta.roundInsightsSwitcherAriaLabel,
            onSelectName: (selectedName) => {
              syncInspectButtonStyles(selectedName);
              triggerSmartPause("insights");
            },
          });
          winnerInsights.element.classList.add("reveal-card");
          if (revealComplete) {
            winnerInsights.element.classList.add("reveal-card-visible");
            winnerInsights.element.removeAttribute("aria-hidden");
          } else {
            winnerInsights.element.setAttribute("aria-hidden", "true");
          }
          placeholder.replaceWith(winnerInsights.element);
          winnerInsightsNode = winnerInsights.element;
          syncInspectButtonStyles(winnerInsights.getSelectedName());
        })
        .catch(() => {
          // benign-catch: non-fatal insights card load failure; results remain playable
        });
    }
  }

  const timers: number[] = [];
  let revealComplete = false;

  const initialSingleKeyShortcuts = loadSingleKeyShortcutsEnabled();
  const skipBtn = el(
    "button",
    {
      id: "btn-skip-reveal",
      className:
        "min-h-[44px] px-3.5 rounded-xl bg-slate-800/85 hover:bg-slate-700 border border-slate-600/70 text-xs font-bold text-slate-200 inline-flex items-center gap-1.5 transition",
      attrs: {
        type: "button",
        "aria-keyshortcuts": isHost
          ? initialSingleKeyShortcuts
            ? "Space Enter"
            : "Enter"
          : undefined,
      },
      dataset: isHost
        ? { keyshortcutsEnabled: "Space Enter", keyshortcutsDisabled: "Enter" }
        : undefined,
    },
    icon(FastForward, "w-4 h-4 text-amber-300 rtl:scale-x-[-1]"),
    el("span", { text: t("results.skipReveal") }),
    isHost ? shortcutKeycap("Space", "subtle", { hidden: !initialSingleKeyShortcuts }) : null,
  );

  // Duplicate Callout Banner
  const duplicateBanner =
    duplicateCallouts.length > 0
      ? el(
          "div",
          {
            id: "duplicate-callout-banner",
            className:
              "reveal-card rounded-2xl border border-pink-400/50 bg-pink-500/15 px-4 py-3 text-center space-y-1",
          },
          ...duplicateCallouts.map((msg) =>
            el(
              "p",
              { className: "text-sm sm:text-base font-black text-pink-100" },
              decorativeIcon("💥"),
              " ",
              msg,
            ),
          ),
        )
      : null;

  if (duplicateCallouts.length > 0) {
    announcePolite(duplicateCallouts.join(" "));
  }

  // Build result cards in ranked display order, while animating in dramatic order (disqualified -> common -> rarest)
  const cardByPlayerId = new Map<string, { card: HTMLElement; result: RoundResult }>();
  const cardsList = el("div", { className: "space-y-3" });

  const isSkippedRound = Boolean(room.skippedRounds?.includes(room.round));
  if (isSkippedRound) {
    const skippedTitle = t("results.skippedTitle");
    const skippedSubtitle = isFinalRound
      ? t("results.skippedDescFinal")
      : t("results.skippedDescNext");
    cardsList.appendChild(
      el(
        "div",
        {
          id: "skipped-round-notice",
          className:
            "rounded-2xl border border-amber-400/45 bg-amber-500/15 px-5 py-4 text-center space-y-1",
        },
        el("p", {
          className: "text-base font-black text-amber-100",
          text: skippedTitle,
        }),
        el("p", {
          className: "text-sm font-medium text-amber-200/85",
          text: skippedSubtitle,
        }),
      ),
    );
    announcePolite(`${skippedTitle}. ${skippedSubtitle}`);
  } else if (results.length === 0 || validResults.length === 0) {
    cardsList.appendChild(
      el(
        "div",
        {
          className:
            "rounded-2xl border border-slate-700/70 bg-slate-900/70 px-5 py-4 text-center text-base font-bold text-slate-200",
        },
        decorativeIcon("😅"),
        " ",
        isFinalRound ? t("results.noValidFinal") : t("results.noValidNext"),
      ),
    );
  }

  for (const res of results) {
    const player = getOwnRecordValue(room.players, res.playerId);
    const isMe = res.playerId === localPlayerId;
    const rankBadge = formatRankBadge(res);
    const tierMeta = res.rarityTier ? RARITY_TIER_META[res.rarityTier] : null;
    const isWinner = res.status === "valid" && res.rank === 1;

    const nameDisplay = renderCanonicalizedName(
      res.submittedName,
      res.canonicalName,
      res.status,
      country,
    );

    // Points display: positive gets emerald/amber `+N` (with rarity & multiplier math), zero gets neutral slate `0` (NEVER red `+0`!)
    const cardMultiplier = res.multiplier ?? 1;
    const pointsBreakdown =
      cardMultiplier > 1
        ? res.rarityBonus > 0
          ? el(
              "div",
              {
                className: "text-[11px] font-bold text-violet-200 tabular-nums",
                dataset: { multiplierBreakdown: "true" },
              },
              el(
                "bdi",
                { attrs: { dir: "ltr" } },
                `(${res.basePoints} + ${res.rarityBonus} `,
                decorativeIcon("💎"),
                ") ",
                el("span", { className: "text-amber-300 font-black", text: `× ${cardMultiplier}` }),
              ),
            )
          : el(
              "div",
              {
                className: "text-[11px] font-bold text-slate-300 tabular-nums",
                dataset: { multiplierBreakdown: "true" },
              },
              el(
                "bdi",
                { attrs: { dir: "ltr" } },
                `${res.basePoints} `,
                el("span", { className: "text-amber-300 font-black", text: `× ${cardMultiplier}` }),
              ),
            )
        : res.rarityBonus > 0
          ? el(
              "div",
              {
                className: "text-[11px] font-bold text-violet-200 tabular-nums",
                attrs: { dir: "ltr" },
              },
              `${res.basePoints} + ${res.rarityBonus} `,
              decorativeIcon("💎"),
            )
          : null;

    const pointsBlock =
      res.points > 0
        ? el(
            "div",
            { className: "text-end shrink-0 space-y-0.5" },
            el("div", {
              className: `text-xl sm:text-2xl font-black tabular-nums ${isWinner ? "text-amber-300" : "text-emerald-300"}`,
              text: `+${res.points}`,
              attrs: { dir: "ltr" },
            }),
            pointsBreakdown,
          )
        : el("div", {
            className: "text-xl font-black text-slate-400 shrink-0 tabular-nums",
            text: "0",
            attrs: { dir: "ltr" },
          });

    const inspectName = res.count > 0 ? (res.canonicalName || res.submittedName).trim() : "";
    const inspectBtn =
      countryMeta.hasInsightsData && inspectName && roundCandidates.length > 0
        ? el(
            "button",
            {
              className: "",
              attrs: {
                type: "button",
                hidden: true,
                disabled: true,
                "aria-hidden": "true",
                "aria-pressed": "false",
                "aria-controls": "winner-insights-card",
                "aria-label": countryMeta.formatInsightsButtonAriaLabel(inspectName),
              },
              dataset: {
                inspectName,
                resultInspectBtn: "true",
              },
              on: {
                click: () => {
                  if (!revealComplete) return;
                  triggerSmartPause("insights");
                  if (!winnerInsights) {
                    pendingInspectName = inspectName;
                    syncInspectButtonStyles(inspectName);
                    return;
                  }
                  winnerInsights.selectName(inspectName);
                  syncInspectButtonStyles(winnerInsights.getSelectedName());
                  if (typeof winnerInsights.element.scrollIntoView === "function") {
                    winnerInsights.element.scrollIntoView({
                      behavior: isReducedMotion() ? "auto" : "smooth",
                      block: "nearest",
                    });
                  }
                },
              },
            },
            icon(ChartColumn, "w-3.5 h-3.5 shrink-0"),
            el("span", { text: countryMeta.insightsButtonLabel }),
          )
        : null;

    if (inspectBtn) {
      inspectButtons.push({ name: inspectName, button: inspectBtn });
    }

    const rarityRow =
      res.count > 0
        ? el(
            "div",
            {
              className: "flex flex-wrap items-center justify-between gap-3 pt-1",
              dataset: { cbsRarityRow: "true" },
            },
            el(
              "div",
              { className: "flex-1 min-w-[min(100%,240px)] space-y-1.5" },
              el(
                "div",
                {
                  className: "flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs",
                },
                el("span", {
                  className: "min-w-0 font-semibold text-slate-200 whitespace-nowrap",
                  text: countryMeta.formatPeopleInCountry(formatNumber(res.count)),
                }),
                tierMeta && res.rarityTier
                  ? el(
                      "span",
                      {
                        className: `px-2 py-0.5 rounded-full border font-bold whitespace-nowrap shrink-0 ${tierMeta.badgeClass}`,
                        dataset: { rarityTier: res.rarityTier },
                      },
                      renderStatusBadgeContent({
                        text: tierMeta.label,
                        glyph: tierMeta.glyph,
                        iconPosition: "trailing",
                      }),
                    )
                  : null,
              ),
              el(
                "div",
                {
                  className: "w-full h-2 rounded-full bg-slate-950/90 overflow-hidden",
                },
                el("div", {
                  className: `rarity-bar-fill h-full rounded-full ${tierMeta?.barClass ?? "bg-indigo-400"}`,
                  attrs: { style: `width: ${Math.max(8, Math.min(100, res.rarityPct))}%` },
                }),
              ),
            ),
            inspectBtn,
          )
        : null;

    const card = el(
      "article",
      {
        className: `reveal-card glass-card rounded-2xl p-4 space-y-2 ${isMe ? "ring-1 ring-indigo-400/50" : ""}`,
        dataset: { resultPlayerId: res.playerId },
      },
      el(
        "div",
        { className: "flex items-start justify-between gap-3" },
        el(
          "div",
          { className: "min-w-0 space-y-1" },
          el(
            "div",
            { className: "flex items-center gap-1.5 flex-wrap" },
            el(
              "span",
              {
                className: `px-2.5 py-0.5 rounded-full border text-xs font-black ${rankBadge.className}`,
                dataset: { rankBadge: "true" },
              },
              renderStatusBadgeContent(rankBadge),
            ),
            createPlayerAvatarBadge(player ?? { id: res.playerId, isBot: false }, { size: "sm" }),
            el("span", {
              className: "font-black text-white text-base truncate max-w-[170px]",
              text: res.nickname,
            }),
            isMe
              ? el("span", {
                  className:
                    "px-2 py-0.5 rounded-full bg-indigo-500/25 text-indigo-200 text-[11px] font-bold",
                  text: t("results.you"),
                })
              : null,
            player && player.streak >= 2
              ? el(
                  "span",
                  {
                    className:
                      "inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-orange-500/20 border border-orange-400/40 text-orange-200 text-[11px] font-bold",
                  },
                  icon(Flame, "w-3 h-3"),
                  el(
                    "span",
                    {},
                    t("results.streakPrefix"),
                    el("bdi", { attrs: { dir: "ltr" }, text: `×${player.streak}` }),
                  ),
                )
              : null,
          ),
          el(
            "div",
            { className: "text-lg sm:text-xl font-black text-amber-200 break-words" },
            nameDisplay,
          ),
        ),
        pointsBlock,
      ),
      rarityRow,
    );

    cardByPlayerId.set(res.playerId, { card, result: res });
    cardsList.appendChild(card);
  }

  syncInspectButtonStyles(winnerInsights?.getSelectedName() ?? null);

  // Post-reveal sections (gated behind revealComplete to prevent spoiling the winner & standings early)
  const localHasOfficialResult =
    localPlayerId !== null && results.some((r) => r.playerId === localPlayerId);
  const savedShadowGuess =
    !localHasOfficialResult && !isSkippedRound ? loadShadowGuess(room.code, room.round) : null;

  const shadowResultsCard: HTMLElement | null = savedShadowGuess
    ? el(
        "section",
        {
          id: "shadow-results-card",
          className:
            "reveal-card glass-card rounded-2xl p-4 sm:p-5 space-y-2.5 border border-cyan-400/45 bg-gradient-to-b from-cyan-500/10 to-indigo-500/5 shadow-[0_0_24px_-8px_rgba(34,211,238,0.2)]",
          attrs: { "aria-hidden": "true" },
          dataset: { shadowResults: "true" },
        },
        el(
          "div",
          { className: "flex items-center gap-1.5" },
          el(
            "span",
            {
              className:
                "inline-flex items-center gap-1.5 px-3 py-0.5 rounded-full bg-cyan-500/15 border border-cyan-400/35 text-cyan-200 text-xs font-bold",
            },
            icon(Eye, "w-3.5 h-3.5 text-cyan-300 shrink-0"),
            el("span", { text: t("results.shadowBadge") }),
          ),
        ),
        el("p", {
          className: "text-sm font-medium text-slate-300",
          text: t("results.shadowEvaluating"),
        }),
      )
    : null;

  if (shadowResultsCard && savedShadowGuess) {
    const renderShadowEvaluation = (evaluation: ShadowGuessEvaluation): void => {
      const rankBadge = formatShadowRankBadge(evaluation);
      const tierMeta = evaluation.rarityTier ? RARITY_TIER_META[evaluation.rarityTier] : null;
      const nameDisplay = renderCanonicalizedName(
        evaluation.submittedName,
        evaluation.canonicalName,
        evaluation.status,
        country,
      );

      const shadowMultiplier = evaluation.multiplier ?? 1;
      const shadowPointsBreakdown =
        shadowMultiplier > 1
          ? evaluation.rarityBonus > 0
            ? el(
                "div",
                {
                  className: "text-[11px] font-bold text-violet-200 tabular-nums",
                  dataset: { multiplierBreakdown: "true" },
                },
                el(
                  "bdi",
                  { attrs: { dir: "ltr" } },
                  `(${evaluation.basePoints} + ${evaluation.rarityBonus} `,
                  decorativeIcon("💎"),
                  ") ",
                  el("span", {
                    className: "text-amber-300 font-black",
                    text: `× ${shadowMultiplier}`,
                  }),
                ),
              )
            : el(
                "div",
                {
                  className: "text-[11px] font-bold text-slate-300 tabular-nums",
                  dataset: { multiplierBreakdown: "true" },
                },
                el(
                  "bdi",
                  { attrs: { dir: "ltr" } },
                  `${evaluation.basePoints} `,
                  el("span", {
                    className: "text-amber-300 font-black",
                    text: `× ${shadowMultiplier}`,
                  }),
                ),
              )
          : evaluation.rarityBonus > 0
            ? el(
                "div",
                {
                  className: "text-[11px] font-bold text-violet-200 tabular-nums",
                  attrs: { dir: "ltr" },
                },
                `${evaluation.basePoints} + ${evaluation.rarityBonus} `,
                decorativeIcon("💎"),
              )
            : null;

      const pointsBlock =
        evaluation.points > 0
          ? el(
              "div",
              { className: "text-end shrink-0 space-y-0.5" },
              el("div", {
                className: `text-xl sm:text-2xl font-black tabular-nums ${
                  evaluation.hypotheticalRank === 1 ? "text-amber-300" : "text-cyan-300"
                }`,
                text: `+${evaluation.points}`,
                attrs: { dir: "ltr" },
                dataset: { shadowPoints: String(evaluation.points) },
              }),
              shadowPointsBreakdown,
              el("div", {
                className: "text-[11px] font-semibold text-slate-300",
                text: t("results.shadowHypotheticalPts"),
              }),
            )
          : el("div", {
              className: "text-xl font-black text-slate-400 shrink-0 tabular-nums",
              text: "0",
              attrs: { dir: "ltr" },
              dataset: { shadowPoints: "0" },
            });

      const duplicateNotice =
        evaluation.status === "duplicate" && evaluation.duplicateWithNicknames.length > 0
          ? el(
              "p",
              {
                id: "shadow-duplicate-notice",
                className:
                  "rounded-xl border border-pink-400/40 bg-pink-500/15 px-3 py-2 text-xs sm:text-sm font-bold text-pink-100",
              },
              decorativeIcon("💥"),
              " ",
              t("results.shadowDuplicateNotice", {
                names: formatLocalizedList(evaluation.duplicateWithNicknames),
              }),
            )
          : null;

      const rarityRow =
        evaluation.count > 0
          ? el(
              "div",
              { className: "space-y-1.5 pt-1", dataset: { shadowRarityRow: "true" } },
              el(
                "div",
                { className: "flex items-center justify-between gap-2 text-xs" },
                el("span", {
                  className: "font-semibold text-slate-200",
                  text: countryMeta.formatPeopleInCountry(formatNumber(evaluation.count)),
                }),
                tierMeta && evaluation.rarityTier
                  ? el(
                      "span",
                      {
                        className: `px-2 py-0.5 rounded-full border font-bold ${tierMeta.badgeClass}`,
                        dataset: { shadowRarityTier: evaluation.rarityTier },
                      },
                      renderStatusBadgeContent({
                        text: tierMeta.label,
                        glyph: tierMeta.glyph,
                        iconPosition: "trailing",
                      }),
                    )
                  : null,
              ),
              el(
                "div",
                { className: "w-full h-2 rounded-full bg-slate-950/90 overflow-hidden" },
                el("div", {
                  className: `rarity-bar-fill h-full rounded-full ${tierMeta?.barClass ?? "bg-cyan-400"}`,
                  attrs: { style: `width: ${Math.max(8, Math.min(100, evaluation.rarityPct))}%` },
                }),
              ),
            )
          : null;

      shadowResultsCard.dataset["shadowStatus"] = evaluation.status;
      if (evaluation.hypotheticalRank !== null) {
        shadowResultsCard.dataset["shadowRank"] = String(evaluation.hypotheticalRank);
      }

      const children: HTMLElement[] = [
        el(
          "div",
          { className: "flex items-start justify-between gap-3" },
          el(
            "div",
            { className: "min-w-0 space-y-1.5" },
            el(
              "div",
              { className: "flex items-center gap-1.5 flex-wrap" },
              el(
                "span",
                {
                  className:
                    "inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-cyan-500/15 border border-cyan-400/35 text-cyan-200 text-xs font-bold",
                },
                icon(Eye, "w-3.5 h-3.5 text-cyan-300 shrink-0"),
                el("span", { text: t("results.shadowBadge") }),
              ),
              el(
                "span",
                {
                  className: `px-2.5 py-0.5 rounded-full border text-xs font-black ${rankBadge.className}`,
                  dataset: { shadowRankBadge: "true" },
                },
                renderStatusBadgeContent(rankBadge),
              ),
            ),
            el(
              "div",
              {
                id: "shadow-results-name",
                className: "text-lg sm:text-xl font-black text-cyan-100 break-words",
              },
              nameDisplay,
            ),
          ),
          pointsBlock,
        ),
      ];
      if (duplicateNotice) children.push(duplicateNotice);
      if (rarityRow) children.push(rarityRow);
      children.push(
        el("p", {
          className: "text-[11px] font-medium text-slate-400",
          text: t("results.shadowLocalOnlyNote"),
        }),
      );
      shadowResultsCard.replaceChildren(...children);
    };

    void loadNameDatabaseForCountry(country)
      .then((db) =>
        evaluateShadowGuess(savedShadowGuess, room.constraint, results, db, calibration, {
          multiplier: roundMultiplier,
        }),
      )
      .then((evaluation) => {
        if (resultsDisposed) return;
        renderShadowEvaluation(evaluation);
      })
      .catch(() => {
        // benign-catch: shadow guess DB load failure handled via inline unavailable notice
        if (resultsDisposed) return;
        shadowResultsCard.replaceChildren(
          el(
            "span",
            {
              className:
                "inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-cyan-500/15 border border-cyan-400/35 text-cyan-200 text-xs font-bold",
            },
            icon(Eye, "w-3.5 h-3.5 text-cyan-300 shrink-0"),
            el("span", { text: t("results.shadowBadge") }),
          ),
          el("p", {
            className: "text-sm font-medium text-slate-300",
            text: t("results.shadowEvalUnavailable"),
          }),
        );
      });
  }

  const roundGems = validResults.filter((r) => r.rarityBonus > 0);
  const gemBanner =
    roundGems.length > 0
      ? el(
          "div",
          {
            id: "gem-bonus-banner",
            className:
              "reveal-card rounded-2xl border border-violet-400/45 bg-violet-500/15 px-4 py-2.5 text-xs sm:text-sm font-bold text-violet-100 flex items-center justify-center gap-2",
            attrs: { "aria-hidden": "true" },
          },
          icon(Gem, "w-4 h-4 text-violet-300 shrink-0"),
          el("span", {
            text: countryMeta.formatUltraRareBonus(
              calibration.ultraRareBonusPoints,
              calibration.ultraRareThreshold,
              formatLocalizedList(roundGems.map((g) => g.nickname)),
            ),
          }),
        )
      : null;

  if (winnerInsightsNode) {
    winnerInsightsNode.classList.add("reveal-card");
    winnerInsightsNode.setAttribute("aria-hidden", "true");
  }

  // Cumulative Leaderboard
  const leaderboardList = el("ol", { className: "space-y-2" });
  let latestRoom = room;

  const kickConfirmController = createKickConfirmationController({
    enabled: canHostKick,
    container: leaderboardList,
    getArmedRow: (playerId) =>
      leaderboardList.querySelector(`[data-leaderboard-player-id="${playerId}"]`),
    onStateChange: (change) => {
      if (change.reason === "arm") {
        triggerSmartPause("kick");
      } else {
        callbacks.onClearAutoAdvanceKickPause?.();
      }
      renderLeaderboard(latestRoom, change.focusConfirmForId, change.focusKickForId);
    },
  });

  let lastLeaderboardSignature: string | null = null;

  const renderLeaderboard = (
    targetRoom: RoomState,
    focusConfirmForId?: string,
    focusKickForId?: string,
  ): void => {
    latestRoom = targetRoom;
    const players = Object.values(targetRoom.players);
    if (kickConfirmController.reconcile(players)) {
      callbacks.onClearAutoAdvanceKickPause?.();
    }
    const { shouldRender, signature } = reconcileStandingsKickRender({
      players,
      controller: kickConfirmController,
      lastSignature: lastLeaderboardSignature,
      focusConfirmForId,
      focusKickForId,
    });
    if (!shouldRender) return;
    lastLeaderboardSignature = signature;

    const standings = rankLeaderboard(
      players,
      previousRanks,
      getCountryCalibration(targetRoom.settings.country),
    );
    const fragment = document.createDocumentFragment();

    for (const entry of standings) {
      const isMe = entry.player.id === localPlayerId;
      const { isArmed, controls: kickControls } = createStandingsKickControls({
        player: entry.player,
        canHostKick,
        controller: kickConfirmController,
        onKick: (id) => {
          callbacks.onKickPlayer?.(id);
          callbacks.onClearAutoAdvanceKickPause?.();
        },
      });
      const absRankDelta = Math.abs(entry.rankDelta);
      const deltaNode =
        entry.rankDelta > 0
          ? el(
              "span",
              { className: "inline-flex items-center text-emerald-300 text-xs font-bold shrink-0" },
              icon(ArrowUp, "w-3.5 h-3.5"),
              el("span", {
                attrs: { "aria-hidden": "true" },
                text: String(entry.rankDelta),
              }),
              el("span", {
                className: "sr-only",
                text:
                  entry.rankDelta === 1
                    ? t("results.rankUpOne")
                    : t("results.rankUpMany", { delta: entry.rankDelta }),
              }),
            )
          : entry.rankDelta < 0
            ? el(
                "span",
                { className: "inline-flex items-center text-rose-300 text-xs font-bold shrink-0" },
                icon(ArrowDown, "w-3.5 h-3.5"),
                el("span", {
                  attrs: { "aria-hidden": "true" },
                  text: String(absRankDelta),
                }),
                el("span", {
                  className: "sr-only",
                  text:
                    absRankDelta === 1
                      ? t("results.rankDownOne")
                      : t("results.rankDownMany", { delta: absRankDelta }),
                }),
              )
            : el(
                "span",
                { className: "inline-flex items-center text-slate-500 text-xs shrink-0" },
                icon(Minus, "w-3.5 h-3.5"),
                el("span", {
                  className: "sr-only",
                  text: t("results.rankSame"),
                }),
              );

      fragment.appendChild(
        el(
          "li",
          {
            className: `flex ${isArmed ? "flex-wrap" : "flex-nowrap"} items-center justify-between gap-2 rounded-2xl px-3.5 py-2.5 border transition ${
              isArmed
                ? KICK_ARMED_ROW_CLASS
                : isMe
                  ? "border-indigo-400/50 bg-indigo-500/15"
                  : "border-slate-700/60 bg-slate-900/60"
            }`,
            dataset: {
              leaderboardPlayerId: entry.player.id,
              ...(isArmed ? { kickArmed: "true" } : {}),
            },
          },
          el(
            "div",
            { className: "flex-1 flex items-center gap-2.5 min-w-0" },
            el("span", {
              className:
                "w-8 h-8 rounded-xl bg-slate-800 border border-slate-700 flex items-center justify-center font-black text-sm text-amber-300 shrink-0",
              text: `#${entry.rank}`,
              attrs: { dir: "ltr" },
            }),
            createPlayerAvatarBadge(entry.player, { size: "sm" }),
            el("span", {
              className: "font-bold text-white truncate",
              text: entry.player.nickname,
            }),
            deltaNode,
          ),
          el(
            "div",
            { className: "flex items-center gap-1.5 shrink-0 ms-auto" },
            el("span", {
              className: "font-black text-base text-amber-200 shrink-0 tabular-nums",
              text: t("count.points", { score: formatNumber(entry.player.score) }),
            }),
            kickControls,
          ),
        ),
      );
    }

    replaceChildrenPreservingFocus(leaderboardList, fragment, {
      itemSelector: 'button[data-kick-btn="true"]',
      fallbacks: [advanceSection, leaderboardCard],
    });
    kickConfirmController.applyFocus(leaderboardList, focusConfirmForId, focusKickForId);
  };

  const leaderboardCard = el(
    "section",
    {
      id: "leaderboard-card",
      className: "reveal-card glass-card rounded-3xl p-5 space-y-3",
      attrs: { "aria-hidden": "true", tabindex: "-1" },
    },
    el(
      "div",
      { className: "flex items-center gap-2" },
      icon(Trophy, "w-5 h-5 text-amber-300"),
      el("h2", { className: "text-lg font-black text-white", text: t("results.cumulativeTitle") }),
    ),
    leaderboardList,
  );

  // Advance CTA (gated inside postRevealSection so it cannot be tapped or shift during reveal)
  const nextRoundHelper = isHost
    ? el("p", {
        id: "next-round-helper",
        className: "reveal-card text-xs text-center text-slate-300",
        text: isSoloMode ? t("results.needBotToStart") : t("results.needPlayersToStart"),
        attrs: { "aria-hidden": "true" },
      })
    : null;

  const manualNextRoundLabel = isFinalRound
    ? t("results.toPodium")
    : t("results.toNextRound", {
        nextRound: room.round + 1,
        roundsCount: room.settings.roundsCount,
      });
  const dockNextRoundLabel = isFinalRound
    ? t("results.dockToPodium")
    : t("results.dockToNextRound");
  const manualNextRoundBtnClass =
    "reveal-card w-full min-h-[56px] rounded-2xl btn-primary-glow disabled:opacity-45 disabled:pointer-events-none text-white font-black text-lg px-6 inline-flex items-center justify-center gap-2.5";
  const dockNextRoundBtnClass =
    "reveal-card min-h-[44px] px-5 rounded-full btn-primary-glow disabled:opacity-45 disabled:pointer-events-none text-white font-black text-sm sm:text-base inline-flex items-center justify-center gap-2 shrink-0";

  const nextRoundBtnLabel = el("span", { text: manualNextRoundLabel });
  const nextRoundBtn = isHost
    ? el(
        "button",
        {
          id: "btn-next-round",
          className: manualNextRoundBtnClass,
          attrs: {
            type: "button",
            "aria-hidden": "true",
            "aria-keyshortcuts": initialSingleKeyShortcuts ? "Space Enter" : "Enter",
          },
          dataset: { keyshortcutsEnabled: "Space Enter", keyshortcutsDisabled: "Enter" },
          on: {
            click: () => {
              if (!revealComplete || nextRoundBtn?.disabled) return;
              callbacks.onNextRound();
            },
          },
        },
        icon(isFinalRound ? Trophy : Sparkles, "w-5 h-5"),
        nextRoundBtnLabel,
        shortcutKeycap("Space", "on-accent", { hidden: !initialSingleKeyShortcuts }),
      )
    : null;

  const autoAdvanceBarFill = el("div", {
    id: "results-auto-advance-bar",
    className: "h-full w-full origin-left rtl:origin-right results-auto-advance-bar",
    attrs: { style: "transform: scaleX(1);" },
  });
  const autoAdvanceBarTrack = el(
    "div",
    {
      className: "w-full h-1.5 bg-slate-800/90 overflow-hidden",
      attrs: { hidden: true },
    },
    autoAdvanceBarFill,
  );

  const autoAdvanceLabel = el("div", {
    id: "results-auto-advance-label",
    className: isHost ? "text-base sm:text-lg font-black text-white tabular-nums" : "tabular-nums",
    text: isHost
      ? ""
      : isFinalRound
        ? t("results.waitingHostPodium")
        : t("results.waitingHostNext"),
  });

  const autoAdvanceCaption = isHost
    ? el("p", {
        id: "results-auto-advance-caption",
        className: "text-xs font-medium text-slate-300 mt-0.5",
        text: t("results.autoAdvanceHint"),
      })
    : null;

  const pauseBtnIconSlot = el(
    "span",
    { className: "inline-flex items-center" },
    icon(Pause, "w-4 h-4"),
  );
  const pauseBtnText = el("span", { text: t("results.pause") });
  const pauseAutoAdvanceBtn = isHost
    ? el(
        "button",
        {
          id: "btn-results-pause-auto-advance",
          className:
            "min-h-[44px] px-4 rounded-full bg-white/10 hover:bg-white/15 border border-slate-500/40 text-sm font-bold text-white inline-flex items-center justify-center gap-1.5 transition active:scale-[0.98]",
          attrs: {
            type: "button",
            hidden: true,
            "aria-keyshortcuts": initialSingleKeyShortcuts ? "P" : undefined,
          },
          dataset: { keyshortcutsEnabled: "P", keyshortcutsDisabled: "" },
          on: {
            click: () => {
              if (!revealComplete) return;
              callbacks.onTogglePauseAutoAdvance?.();
            },
          },
        },
        pauseBtnIconSlot,
        pauseBtnText,
        shortcutKeycap("P", "subtle", { hidden: !initialSingleKeyShortcuts }),
      )
    : null;

  const extendAutoAdvanceBtn = isHost
    ? el(
        "button",
        {
          id: "btn-results-extend-auto-advance",
          className:
            "min-h-[44px] px-4 rounded-full bg-white/10 hover:bg-white/15 border border-slate-500/40 text-sm font-bold text-white tabular-nums inline-flex items-center justify-center gap-1.5 transition active:scale-[0.98]",
          attrs: {
            type: "button",
            hidden: true,
            "aria-keyshortcuts": initialSingleKeyShortcuts ? "+ =" : undefined,
          },
          dataset: { keyshortcutsEnabled: "+ =", keyshortcutsDisabled: "" },
          on: {
            click: () => {
              if (!revealComplete) return;
              callbacks.onExtendAutoAdvance?.();
            },
          },
        },
        el("span", { text: t("results.extend10s") }),
        shortcutKeycap("+", "subtle", { hidden: !initialSingleKeyShortcuts }),
      )
    : null;

  const hostAutoAdvanceMeta = isHost
    ? el(
        "div",
        { className: "min-w-0", attrs: { hidden: true } },
        autoAdvanceLabel,
        autoAdvanceCaption,
      )
    : null;

  const hostDockActions = isHost
    ? el("div", { className: "w-full" }, pauseAutoAdvanceBtn, extendAutoAdvanceBtn, nextRoundBtn)
    : null;

  const hostDockBody = isHost ? el("div", {}, hostAutoAdvanceMeta, hostDockActions) : null;

  const advanceSection: HTMLElement = isHost
    ? el(
        "section",
        {
          id: "results-auto-advance-dock",
          className: "reveal-card",
          attrs: { "aria-hidden": "true" },
        },
        autoAdvanceBarTrack,
        hostDockBody,
      )
    : el(
        "div",
        {
          id: "results-auto-advance-dock",
          className:
            "reveal-card glass-card rounded-2xl overflow-hidden text-center text-sm font-bold text-slate-200",
          attrs: { "aria-hidden": "true" },
        },
        autoAdvanceBarTrack,
        el(
          "div",
          { className: "px-4 py-3.5 flex items-center justify-center gap-2" },
          icon(Users, "w-4 h-4 text-indigo-300 shrink-0"),
          autoAdvanceLabel,
        ),
      );

  let lastTimerRemainingMs = Math.max(0, room.roundRemainingMs);
  let lastTimerTotalMs = Math.max(0, room.roundTotalDurationMs);
  let lastCanAdvance = true;
  let lastBarScale = Number.NaN;
  let lastBarPaused: boolean | null = null;
  let lastDockActive: boolean | null = null;
  let lastNextRoundBtnClass: string | null = null;
  let lastNextRoundLabel: string | null = null;
  let lastAutoAdvanceLabel: string | null = null;
  let lastAutoAdvanceCaption: string | null = null;
  let lastPauseBtnPaused: boolean | null = null;
  let lastShowPlayerCountdown: boolean | null = null;
  let lastAnnouncedPlayerPaused: boolean | null = null;

  const formatCountdownText = (sec: number): string =>
    isFinalRound ? t("results.autoPodiumIn", { sec }) : t("results.autoNextIn", { sec });

  const syncAutoAdvanceUI = (targetRoom: RoomState): void => {
    const autoAdvanceSec = resolveResultsAutoAdvanceSec(targetRoom.settings, {
      soloMode: isSoloMode,
      dailyChallenge: isDailyChallenge,
    });
    const isPaused = Boolean(targetRoom.isPaused);
    const hasSyncedTimer =
      lastTimerRemainingMs > 0 ||
      targetRoom.roundRemainingMs > 0 ||
      targetRoom.roundEndsAt !== null ||
      (isPaused && (lastTimerTotalMs > 0 || targetRoom.roundTotalDurationMs > 0));

    const effectiveTotalMs = hasSyncedTimer
      ? lastTimerTotalMs > 0
        ? lastTimerTotalMs
        : targetRoom.roundTotalDurationMs > 0
          ? targetRoom.roundTotalDurationMs
          : autoAdvanceSec * 1000
      : autoAdvanceSec * 1000;
    const effectiveRemainingMs = hasSyncedTimer
      ? lastTimerTotalMs > 0 || lastTimerRemainingMs > 0
        ? lastTimerRemainingMs
        : Math.max(0, targetRoom.roundRemainingMs)
      : autoAdvanceSec * 1000;
    const secondsLeft = Math.max(0, Math.ceil(effectiveRemainingMs / 1000));
    const rawScale =
      effectiveTotalMs > 0 ? Math.max(0, Math.min(1, effectiveRemainingMs / effectiveTotalMs)) : 0;
    const roundedScale = Math.round(rawScale * 1000) / 1000;

    if (roundedScale !== lastBarScale) {
      lastBarScale = roundedScale;
      autoAdvanceBarFill.style.transform = `scaleX(${roundedScale})`;
    }
    if (isPaused !== lastBarPaused) {
      lastBarPaused = isPaused;
      autoAdvanceBarFill.dataset["paused"] = String(isPaused);
    }

    if (isHost) {
      const dockActive = autoAdvanceSec > 0 && lastCanAdvance && !targetRoom.scoringError;
      if (dockActive !== lastDockActive) {
        lastDockActive = dockActive;
        advanceSection.classList.toggle("glass-card", dockActive);
        advanceSection.classList.toggle("rounded-3xl", dockActive);
        advanceSection.classList.toggle("overflow-hidden", dockActive);
        autoAdvanceBarTrack.hidden = !dockActive;
        if (hostAutoAdvanceMeta) hostAutoAdvanceMeta.hidden = !dockActive;
        if (pauseAutoAdvanceBtn) pauseAutoAdvanceBtn.hidden = !dockActive;
        if (extendAutoAdvanceBtn) extendAutoAdvanceBtn.hidden = !dockActive;

        if (hostDockBody) {
          hostDockBody.className = dockActive
            ? "px-5 py-4 flex items-center justify-between gap-4 flex-wrap"
            : "";
        }
        if (hostDockActions) {
          hostDockActions.className = dockActive
            ? "flex items-center gap-2.5 flex-wrap shrink-0"
            : "w-full";
        }
      }
      if (nextRoundBtn) {
        const baseBtnClass = dockActive ? dockNextRoundBtnClass : manualNextRoundBtnClass;
        const nextBtnClass = revealComplete ? `${baseBtnClass} reveal-card-visible` : baseBtnClass;
        if (nextBtnClass !== lastNextRoundBtnClass) {
          lastNextRoundBtnClass = nextBtnClass;
          nextRoundBtn.className = nextBtnClass;
        }
        const nextLabel = dockActive ? dockNextRoundLabel : manualNextRoundLabel;
        if (nextLabel !== lastNextRoundLabel) {
          lastNextRoundLabel = nextLabel;
          nextRoundBtnLabel.textContent = nextLabel;
        }
      }

      if (dockActive) {
        const nextAutoLabel = isPaused
          ? t("results.pausedWithSec", { sec: secondsLeft })
          : formatCountdownText(secondsLeft);
        if (nextAutoLabel !== lastAutoAdvanceLabel) {
          lastAutoAdvanceLabel = nextAutoLabel;
          autoAdvanceLabel.textContent = nextAutoLabel;
        }
        if (autoAdvanceCaption) {
          let nextCaption: string;
          if (isPaused) {
            const reason = options?.getAutoAdvancePauseReason?.() ?? null;
            nextCaption =
              reason === "insights"
                ? t("results.pausedForInsights")
                : reason === "kick"
                  ? t("results.pausedForKick")
                  : t("results.pausedManual");
          } else {
            nextCaption = t("results.autoAdvanceHint");
          }
          if (nextCaption !== lastAutoAdvanceCaption) {
            lastAutoAdvanceCaption = nextCaption;
            autoAdvanceCaption.textContent = nextCaption;
          }
        }
        if (pauseAutoAdvanceBtn && isPaused !== lastPauseBtnPaused) {
          lastPauseBtnPaused = isPaused;
          syncActionButton(pauseAutoAdvanceBtn);
          pauseBtnIconSlot.replaceChildren(icon(isPaused ? Play : Pause, "w-4 h-4"));
          pauseBtnText.textContent = isPaused ? t("results.resume") : t("results.pause");
        }
      }
      return;
    }

    // Non-host player phone countdown
    const showPlayerCountdown = autoAdvanceSec > 0 && hasSyncedTimer;
    if (showPlayerCountdown !== lastShowPlayerCountdown) {
      lastShowPlayerCountdown = showPlayerCountdown;
      autoAdvanceBarTrack.hidden = !showPlayerCountdown;
    }
    const nextPlayerLabel = showPlayerCountdown
      ? isPaused
        ? t("results.hostPausedWithSec", { sec: secondsLeft })
        : formatCountdownText(secondsLeft)
      : isFinalRound
        ? t("results.waitingHostPodium")
        : t("results.waitingHostNext");
    if (nextPlayerLabel !== lastAutoAdvanceLabel) {
      lastAutoAdvanceLabel = nextPlayerLabel;
      autoAdvanceLabel.textContent = nextPlayerLabel;
    }
    if (showPlayerCountdown) {
      if (lastAnnouncedPlayerPaused === null) {
        lastAnnouncedPlayerPaused = isPaused;
      } else if (lastAnnouncedPlayerPaused !== isPaused) {
        lastAnnouncedPlayerPaused = isPaused;
        announcePolite(
          isPaused
            ? t("results.srHostPaused", { sec: secondsLeft })
            : t("results.srHostResumed", { sec: secondsLeft }),
        );
      }
    } else {
      lastAnnouncedPlayerPaused = null;
    }
  };

  const syncNextRoundAvailability = (targetRoom: RoomState): void => {
    const activeCount = Object.values(targetRoom.players).filter(
      (p) => p.connected || p.isBot,
    ).length;
    const canAdvance = isFinalRound || activeCount >= 2;
    lastCanAdvance = canAdvance;
    if (!nextRoundBtn || !nextRoundHelper) return;
    const wasFocused = document.activeElement === nextRoundBtn;
    nextRoundBtn.disabled = !canAdvance;
    if (canAdvance) {
      nextRoundBtn.removeAttribute("aria-describedby");
    } else {
      nextRoundBtn.setAttribute("aria-describedby", "next-round-helper");
    }
    nextRoundHelper.textContent = isSoloMode
      ? t("results.needBotToStart")
      : t("results.needPlayersToStart");
    nextRoundHelper.hidden = canAdvance;
    if (!canAdvance && wasFocused) {
      leaderboardCard.focus();
    }
  };

  syncNextRoundAvailability(room);
  syncAutoAdvanceUI(room);
  renderLeaderboard(room);

  const reactionTray = callbacks.onSendReaction
    ? createReactionTray(callbacks.onSendReaction, {
        id: "results-reaction-tray",
        className: "reveal-card",
        hiddenUntilReveal: true,
      })
    : null;

  const postRevealSection = el(
    "div",
    {
      id: "post-reveal-sections",
      className: "space-y-5",
      attrs: { hidden: true, "aria-hidden": "true" },
    },
    shadowResultsCard,
    gemBanner,
    winnerInsightsNode,
    leaderboardCard,
    reactionTray?.element ?? null,
    nextRoundHelper,
    advanceSection,
  );

  const revealPendingHint = el(
    "div",
    {
      id: "reveal-pending-hint",
      className:
        "rounded-2xl border border-slate-700/45 bg-slate-900/55 px-4 py-2.5 text-center text-xs font-semibold text-slate-400",
    },
    isHost ? t("results.revealPendingHost") : t("results.revealPendingGuest"),
  );

  const unlockPostReveal = (animate: boolean): void => {
    revealPendingHint.hidden = true;
    postRevealSection.hidden = false;
    postRevealSection.removeAttribute("aria-hidden");
    if (animate) {
      postRevealSection.classList.add("post-reveal-enter");
    }
    for (const { button } of inspectButtons) {
      button.hidden = false;
      button.disabled = false;
      button.removeAttribute("aria-hidden");
    }
    for (const section of [
      shadowResultsCard,
      gemBanner,
      winnerInsightsNode,
      leaderboardCard,
      reactionTray?.element ?? null,
      nextRoundHelper,
      advanceSection,
      nextRoundBtn,
    ]) {
      if (!section) continue;
      section.classList.add("reveal-card-visible");
      section.removeAttribute("aria-hidden");
    }
  };

  const finishReveal = (animate: boolean): void => {
    if (revealComplete) return;
    const skipHadFocus = document.activeElement === skipBtn;
    revealComplete = true;
    skipBtn.hidden = true;
    unlockPostReveal(animate);
    if (skipHadFocus) {
      if (isHost && nextRoundBtn && !nextRoundBtn.disabled) {
        nextRoundBtn.focus();
      } else {
        leaderboardCard.focus();
      }
    }
    callbacks.onRevealComplete?.();
  };

  // Reveal all cards immediately helper
  const revealAllNow = (): void => {
    for (const t of timers) {
      window.clearTimeout(t);
    }
    timers.length = 0;
    duplicateBanner?.classList.add("reveal-card-visible");
    for (const { card, result } of cardByPlayerId.values()) {
      card.classList.add("reveal-card-visible");
      if (result.status === "valid" && result.rank === 1) {
        card.classList.add("winner-card-glow");
      }
    }
    finishReveal(false);
  };

  skipBtn.addEventListener("click", revealAllNow);

  // Schedule dramatic reveal sequence
  if (options.skipReveal || isReducedMotion() || results.length === 0) {
    revealAllNow();
  } else {
    let delay = 120;

    // Beat 1: Duplicates & Disqualified
    const disqualified = results.filter((r) => r.status !== "valid");
    if (duplicateBanner || disqualified.length > 0) {
      timers.push(
        window.setTimeout(() => {
          duplicateBanner?.classList.add("reveal-card-visible");
          if (duplicateCallouts.length > 0) {
            callbacks.onPlayCue("duplicate_buzzer");
          }
          for (const item of disqualified) {
            cardByPlayerId.get(item.playerId)?.card.classList.add("reveal-card-visible");
          }
        }, delay),
      );
      delay += 480;
    }

    // Beat 2: Valid submissions revealed from most common -> rarest (building suspense!)
    const validCommonToRare = [...validResults].sort((a, b) => b.count - a.count);
    let winnerFanfarePlayed = false;
    validCommonToRare.forEach((item, idx) => {
      const isTopWinner = item.rank === 1;
      timers.push(
        window.setTimeout(() => {
          const entry = cardByPlayerId.get(item.playerId);
          if (!entry) return;
          entry.card.classList.add("reveal-card-visible");
          if (isTopWinner) {
            entry.card.classList.add("winner-card-glow");
            if (!winnerFanfarePlayed) {
              winnerFanfarePlayed = true;
              callbacks.onPlayCue("rare_hit");
              if (item.count > 0 && item.count < calibration.ultraRareThreshold) {
                triggerConfetti("gem");
              }
            }
          } else {
            callbacks.onPlayCue("reveal_step", idx);
          }

          if (idx === validCommonToRare.length - 1) {
            finishReveal(true);
          }
        }, delay),
      );
      delay += 340;
    });

    if (validCommonToRare.length === 0) {
      timers.push(
        window.setTimeout(() => {
          finishReveal(true);
        }, delay),
      );
    }
  }

  const headerRow = el(
    "div",
    { className: "flex items-center justify-between gap-3 flex-wrap" },
    el(
      "div",
      { className: "space-y-1" },
      el(
        "div",
        { className: "flex items-center gap-2 flex-wrap" },
        el(
          "div",
          { className: "text-xs font-bold text-amber-300" },
          t("results.headerRoundPrefix", {
            round: room.round,
            roundsCount: room.settings.roundsCount,
          }),
          isolateUiLocaleText(constraint.label, options.locale),
        ),
        isDoublePointsRound
          ? el(
              "span",
              {
                id: "results-double-points-badge",
                className:
                  "inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-amber-400 text-slate-950 text-[11px] font-black shadow-[0_0_16px_rgba(245,158,11,0.4)]",
                dataset: { doublePoints: "true" },
              },
              icon(Zap, "w-3 h-3 shrink-0"),
              el(
                "span",
                {},
                el("bdi", { attrs: { dir: "ltr" }, text: `${roundMultiplier}×` }),
                t("results.finalRoundDoubleSuffix"),
              ),
            )
          : null,
      ),
      el("h1", {
        className: "text-2xl sm:text-3xl font-black text-white flex items-center gap-2",
        text: t("results.revealTitle"),
      }),
    ),
    !revealComplete ? skipBtn : null,
  );

  // Clicking on the results card container can also reveal all if user taps impatiently
  cardsList.addEventListener("dblclick", () => {
    if (!revealComplete) revealAllNow();
  });

  const spectatorSeatBanner =
    role === "spectator" && callbacks.onClaimSeat
      ? createSpectatorSeatBanner(room, {
          layout: "compact",
          onClaimSeat: callbacks.onClaimSeat,
          getFocusFallback: () => leaderboardCard,
        })
      : null;

  const main = el(
    "div",
    {
      className: "relative z-10 flex-1 w-full max-w-3xl mx-auto px-4 pb-10 pt-2 space-y-5",
    },
    headerRow,
    spectatorSeatBanner?.element ?? null,
    duplicateBanner,
    cardsList,
    revealPendingHint,
    postRevealSection,
  );

  return {
    element: main,
    patch: (nextRoom: RoomState) => {
      latestRoom = nextRoom;
      spectatorSeatBanner?.sync(nextRoom);
      syncNextRoundAvailability(nextRoom);
      syncAutoAdvanceUI(nextRoom);
      renderLeaderboard(nextRoom);
    },
    resetClaimPending: () => {
      spectatorSeatBanner?.resetPending();
    },
    updateAutoAdvanceTimer: (remainingMs: number, totalMs: number) => {
      lastTimerRemainingMs = Math.max(0, remainingMs);
      lastTimerTotalMs = Math.max(0, totalMs);
      syncAutoAdvanceUI(latestRoom);
    },
    skipReveal: () => {
      if (revealComplete) return false;
      revealAllNow();
      return true;
    },
    dispose: () => {
      resultsDisposed = true;
      kickConfirmController.dispose();
      winnerInsights?.dispose();
      reactionTray?.dispose();
      for (const t of timers) {
        window.clearTimeout(t);
      }
      timers.length = 0;
    },
  };
}
