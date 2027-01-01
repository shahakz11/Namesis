/**
 * Dramatic Results Reveal Screen (`room.phase === "results"`).
 *
 * Thin coordinator composing sub-modules under `./results/`:
 * - `resultCards.ts`: ranked round cards, duplicate telepathy banner, gem bonus banner & inspect buttons
 * - `shadowEvaluationCard.ts`: async spectator/non-playing shadow guess evaluation card
 * - `leaderboardCard.ts`: signature-diffed cumulative standings with host kick moderation
 * - `autoAdvanceDock.ts`: host/guest auto-advance countdown dock & dirty-checked timer updates
 * - `revealSequencer.ts`: staggered card reveal timers, skip-reveal button & post-reveal unlocking
 */

import { Zap } from "lucide";
import { getCountryMeta } from "@/data/countryMeta";
import { getCountryCalibration } from "@/engine/calibration";
import { getConstraintById } from "@/engine/constraints";
import { formatLocalizedList, t } from "@/i18n";
import { loadSingleKeyShortcutsEnabled } from "@/network/storage/preferences";
import {
  type AppRole,
  type AudioCue,
  DEFAULT_COUNTRY_CODE,
  type ReactionEmoji,
  type RoomState,
  resolveRoundMultiplier,
  type UiLocale,
} from "@/types";
import { isolateUiLocaleText } from "../bidi";
import type {
  NameInsightCandidate,
  NameInsightsCardHandle,
} from "../components/nameInsights/nameInsightsCard";
import { createReactionTray } from "../components/reactions";
import { createSpectatorSeatBanner } from "../components/spectatorSeatBanner";
import { decorativeIcon, decorativeSeparator, el, icon, isReducedMotion } from "../dom";
import { nameInsightsCardLoader } from "../loaders/componentLoaders";
import { nameInsightsDataLoader } from "../loaders/engineLoaders";
import { createStickyOffsetObserver } from "../stickyOffsetObserver";
import {
  createAutoAdvanceDock,
  type ResultsAutoAdvancePauseReason,
} from "./results/autoAdvanceDock";
import { createLeaderboardCard } from "./results/leaderboardCard";
import { createResultCards } from "./results/resultCards";
import { createRevealSequencer } from "./results/revealSequencer";
import { createShadowEvaluationCard } from "./results/shadowEvaluationCard";

export type { ResultsAutoAdvancePauseReason } from "./results/autoAdvanceDock";

const SCROLL_PADDING_BOTTOM_VAR = "--namesis-sticky-bar-offset";
const SCROLL_PADDING_BOTTOM_BUFFER_PX = 16;
const SCROLL_PADDING_BOTTOM_FALLBACK = "calc(7.5rem + env(safe-area-inset-bottom, 0px))";

interface ResultsCallbacks {
  onNextRound: () => void;
  onAutoBalanceAndContinue?: () => void;
  onEndMatchEarly?: () => void;
  onPlayCue: (cue: AudioCue, stepIndex?: number) => void;
  onKickPlayer?: (playerId: string) => void;
  onTransferHost?: (playerId: string) => void;
  onSendReaction?: (emoji: ReactionEmoji) => void;
  onRevealComplete?: () => void;
  onTogglePauseAutoAdvance?: () => void;
  onExtendAutoAdvance?: () => void;
  onSmartPauseAutoAdvance?: (reason: ResultsAutoAdvancePauseReason) => void;
  onClearAutoAdvanceKickPause?: () => void;
  onClaimSeat?: () => boolean | undefined;
  onNotify?: (message: string) => void;
}

interface ResultsOptions {
  soloMode?: boolean;
  dailyChallenge?: boolean;
  getAutoAdvancePauseReason?: () => ResultsAutoAdvancePauseReason | null;
  locale?: UiLocale;
  skipReveal?: boolean;
  shareUrl?: string;
  relayFailoverActive?: boolean;
}

export interface ResultsView {
  element: HTMLElement;
  patch: (room: RoomState) => void;
  resetClaimPending?: () => void;
  updateAutoAdvanceTimer: (remainingMs: number, totalMs: number) => void;
  skipReveal: () => boolean;
  dispose: () => void;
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
  const canHostTransfer =
    isHost &&
    !isSoloMode &&
    !isDailyChallenge &&
    Boolean(options.relayFailoverActive) &&
    Boolean(callbacks.onTransferHost);
  const isFinalRound = room.round >= room.settings.roundsCount;
  const countryMeta = getCountryMeta(room.settings.country);
  const country = countryMeta.code;
  const calibration = getCountryCalibration(country);
  const constraint = getConstraintById(room.constraint, country, options.locale);
  const results = room.roundResults[room.round] ?? [];
  const validResults = results.filter((r) => r.status === "valid");
  const isSkippedRound = Boolean(room.skippedRounds?.includes(room.round));
  const roundMultiplier = results.some((r) => (r.multiplier ?? 1) > 1)
    ? 2
    : results.length === 0
      ? resolveRoundMultiplier(room, { dailyChallenge: isDailyChallenge })
      : 1;
  const isDoublePointsRound = roundMultiplier > 1;
  const initialSingleKeyShortcuts = loadSingleKeyShortcutsEnabled();

  let latestRoom = room;
  let resultsDisposed = false;
  let pendingInspectName: string | null = null;
  let revealSequencerRef: ReturnType<typeof createRevealSequencer> | null = null;

  const isRevealComplete = (): boolean => revealSequencerRef?.isComplete() ?? false;

  const triggerSmartPause = (reason: ResultsAutoAdvancePauseReason): void => {
    if (!isHost || !isRevealComplete()) return;
    callbacks.onSmartPauseAutoAdvance?.(reason);
  };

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

  let winnerInsights: NameInsightsCardHandle | null = null;
  let winnerInsightsNode: HTMLElement | null = null;

  const resultCards = createResultCards({
    room,
    results,
    validResults,
    localPlayerId,
    isFinalRound,
    isSkippedRound,
    countryMeta,
    calibration,
    hasInsightsCandidates: roundCandidates.length > 0,
    onInspectName: (inspectName) => {
      if (!isRevealComplete()) return;
      triggerSmartPause("insights");
      if (!winnerInsights) {
        pendingInspectName = inspectName;
        resultCards.syncInspectButtonStyles(inspectName);
        return;
      }
      winnerInsights.selectName(inspectName);
      resultCards.syncInspectButtonStyles(winnerInsights.getSelectedName());
      if (typeof winnerInsights.element.scrollIntoView === "function") {
        winnerInsights.element.scrollIntoView({
          behavior: isReducedMotion() ? "auto" : "smooth",
          block: "nearest",
        });
      }
    },
  });

  if (countryMeta.hasInsightsData && roundCandidates.length > 0) {
    const loadedCard = nameInsightsCardLoader.get();
    if (loadedCard) {
      winnerInsights = loadedCard.createNameInsightsCard({
        candidates: roundCandidates,
        country,
        id: "winner-insights-card",
        switcherAriaLabel: countryMeta.roundInsightsSwitcherAriaLabel,
        allowShare: !isDailyChallenge,
        shareUrl: options.shareUrl,
        onNotify: callbacks.onNotify,
        onShareAction: () => {
          triggerSmartPause("insights");
        },
        onSelectName: (selectedName) => {
          resultCards.syncInspectButtonStyles(selectedName);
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
            allowShare: !isDailyChallenge,
            shareUrl: options.shareUrl,
            onNotify: callbacks.onNotify,
            onShareAction: () => {
              triggerSmartPause("insights");
            },
            onSelectName: (selectedName) => {
              resultCards.syncInspectButtonStyles(selectedName);
              triggerSmartPause("insights");
            },
          });
          winnerInsights.element.classList.add("reveal-card");
          if (isRevealComplete()) {
            winnerInsights.element.classList.add("reveal-card-visible");
            winnerInsights.element.removeAttribute("aria-hidden");
          } else {
            winnerInsights.element.setAttribute("aria-hidden", "true");
          }
          placeholder.replaceWith(winnerInsights.element);
          winnerInsightsNode = winnerInsights.element;
          resultCards.syncInspectButtonStyles(winnerInsights.getSelectedName());
        })
        .catch(() => {
          // benign-catch: non-fatal insights card load failure; results remain playable
        });
    }
  }

  resultCards.syncInspectButtonStyles(winnerInsights?.getSelectedName() ?? null);

  if (winnerInsightsNode) {
    winnerInsightsNode.classList.add("reveal-card");
    winnerInsightsNode.setAttribute("aria-hidden", "true");
  }

  const shadowEvaluation = createShadowEvaluationCard({
    room,
    results,
    localPlayerId,
    isSkippedRound,
    countryMeta,
    calibration,
    roundMultiplier,
  });

  let advanceSectionRef: HTMLElement | null = null;
  const leaderboard = createLeaderboardCard({
    initialRoom: room,
    localPlayerId,
    previousRanks,
    canHostKick,
    canHostTransfer,
    getFallbackFocusTarget: () => advanceSectionRef,
    onKickPlayer: callbacks.onKickPlayer,
    onTransferHost: callbacks.onTransferHost,
    onArmKick: () => triggerSmartPause("kick"),
    onClearKickPause: callbacks.onClearAutoAdvanceKickPause,
    onArmTransfer: () => triggerSmartPause("transfer"),
    onClearTransferPause: callbacks.onClearAutoAdvanceKickPause,
  });

  const autoAdvanceDock = createAutoAdvanceDock({
    initialRoom: room,
    isHost,
    isSoloMode,
    isDailyChallenge,
    isFinalRound,
    initialSingleKeyShortcuts,
    isRevealComplete,
    getAutoAdvancePauseReason: options.getAutoAdvancePauseReason,
    getDisabledFocusFallback: () => leaderboard.element,
    onNextRound: callbacks.onNextRound,
    onAutoBalanceAndContinue: callbacks.onAutoBalanceAndContinue,
    onEndMatchEarly: callbacks.onEndMatchEarly,
    onTogglePauseAutoAdvance: callbacks.onTogglePauseAutoAdvance,
    onExtendAutoAdvance: callbacks.onExtendAutoAdvance,
  });
  advanceSectionRef = autoAdvanceDock.element;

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
    shadowEvaluation.element,
    resultCards.gemBanner,
    winnerInsightsNode,
    leaderboard.element,
    reactionTray?.element ?? null,
  );

  const actionBar = el(
    "footer",
    {
      id: "results-action-bar",
      className:
        "fixed bottom-0 inset-x-0 z-30 bg-slate-950/85 backdrop-blur-xl border-t border-white/10 px-4 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))]",
      attrs: { hidden: true, "aria-hidden": "true" },
    },
    el(
      "div",
      { className: "w-full max-w-3xl mx-auto space-y-1.5" },
      autoAdvanceDock.recoveryBanner,
      autoAdvanceDock.nextRoundHelper,
      autoAdvanceDock.element,
    ),
  );

  const stickyBarObserver = createStickyOffsetObserver({
    target: actionBar,
    cssVar: SCROLL_PADDING_BOTTOM_VAR,
    bufferPx: SCROLL_PADDING_BOTTOM_BUFFER_PX,
    fallbackValue: SCROLL_PADDING_BOTTOM_FALLBACK,
  });
  stickyBarObserver.attach();

  const revealSequencer = createRevealSequencer({
    isHost,
    initialSingleKeyShortcuts,
    skipRevealImmediately: Boolean(options.skipReveal),
    results,
    validResults,
    duplicateBanner: resultCards.duplicateBanner,
    duplicateCalloutsCount: resultCards.duplicateCallouts.length,
    cardByPlayerId: resultCards.cardByPlayerId,
    ultraRareThreshold: calibration.ultraRareThreshold,
    postRevealSection,
    actionBar,
    onPostRevealUnlocked: () => {
      stickyBarObserver.sync();
      stickyBarObserver.scheduleSync();
    },
    getPostRevealTargets: () => [
      shadowEvaluation.element,
      resultCards.gemBanner,
      winnerInsightsNode,
      leaderboard.element,
      reactionTray?.element ?? null,
      autoAdvanceDock.recoveryBanner,
      autoAdvanceDock.nextRoundHelper,
      autoAdvanceDock.element,
      autoAdvanceDock.nextRoundBtn,
    ],
    unlockInspectButtons: resultCards.unlockInspectButtons,
    nextRoundBtn: autoAdvanceDock.nextRoundBtn,
    leaderboardCard: leaderboard.element,
    onPlayCue: callbacks.onPlayCue,
    onRevealComplete: callbacks.onRevealComplete,
  });
  revealSequencerRef = revealSequencer;
  revealSequencer.start();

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
    !revealSequencer.isComplete() ? revealSequencer.skipBtn : null,
  );

  // Clicking on the results card container can also reveal all if user taps impatiently
  resultCards.cardsList.addEventListener("dblclick", () => {
    revealSequencer.skipReveal();
  });

  const spectatorSeatBanner =
    role === "spectator" && callbacks.onClaimSeat
      ? createSpectatorSeatBanner(room, {
          layout: "compact",
          copyVariant: isFinalRound ? "nextRematch" : "nextRound",
          onClaimSeat: callbacks.onClaimSeat,
          getFocusFallback: () => leaderboard.element,
        })
      : null;

  const main = el(
    "div",
    {
      className:
        "relative z-10 flex-1 w-full max-w-3xl mx-auto px-4 pb-[calc(var(--namesis-scroll-padding-bottom,7.5rem)_+_1rem)] pt-2 space-y-5",
    },
    headerRow,
    spectatorSeatBanner?.element ?? null,
    resultCards.duplicateBanner,
    resultCards.cardsList,
    revealSequencer.revealPendingHint,
    postRevealSection,
    actionBar,
  );

  return {
    element: main,
    patch: (nextRoom: RoomState) => {
      latestRoom = nextRoom;
      spectatorSeatBanner?.sync(nextRoom);
      autoAdvanceDock.syncRoom(nextRoom);
      leaderboard.render(nextRoom);
      stickyBarObserver.scheduleSync();
    },
    resetClaimPending: () => {
      spectatorSeatBanner?.resetPending();
    },
    updateAutoAdvanceTimer: (remainingMs: number, totalMs: number) => {
      autoAdvanceDock.updateTimer(remainingMs, totalMs, latestRoom);
    },
    skipReveal: () => revealSequencer.skipReveal(),
    dispose: () => {
      resultsDisposed = true;
      stickyBarObserver.dispose();
      shadowEvaluation.dispose();
      leaderboard.dispose();
      winnerInsights?.dispose();
      reactionTray?.dispose();
      revealSequencer.dispose();
    },
  };
}
