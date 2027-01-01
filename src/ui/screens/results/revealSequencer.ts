/**
 * Results screen dramatic reveal sequencer: staggered card reveal timers,
 * skip-reveal button, reduced-motion instant reveal, and post-reveal unlocking.
 */

import { FastForward } from "lucide";
import { t } from "@/i18n";
import type { AudioCue, RoundResult } from "@/types";
import { triggerConfetti } from "../../confetti";
import { el, icon, isReducedMotion, shortcutKeycap } from "../../dom";

interface RevealSequencerOptions {
  isHost: boolean;
  initialSingleKeyShortcuts: boolean;
  skipRevealImmediately: boolean;
  results: readonly RoundResult[];
  validResults: readonly RoundResult[];
  duplicateBanner: HTMLElement | null;
  duplicateCalloutsCount: number;
  cardByPlayerId: ReadonlyMap<string, { card: HTMLElement; result: RoundResult }>;
  ultraRareThreshold: number;
  postRevealSection: HTMLElement;
  actionBar?: HTMLElement | null;
  onPostRevealUnlocked?: () => void;
  getPostRevealTargets: () => ReadonlyArray<HTMLElement | null>;
  unlockInspectButtons: () => void;
  nextRoundBtn: HTMLButtonElement | null;
  leaderboardCard: HTMLElement;
  onPlayCue: (cue: AudioCue, stepIndex?: number) => void;
  onRevealComplete?: () => void;
}

interface RevealSequencerView {
  skipBtn: HTMLButtonElement;
  revealPendingHint: HTMLElement;
  isComplete: () => boolean;
  start: () => void;
  skipReveal: () => boolean;
  dispose: () => void;
}

export function createRevealSequencer(options: RevealSequencerOptions): RevealSequencerView {
  const {
    isHost,
    initialSingleKeyShortcuts,
    results,
    validResults,
    duplicateBanner,
    duplicateCalloutsCount,
    cardByPlayerId,
    ultraRareThreshold,
    postRevealSection,
    actionBar,
    nextRoundBtn,
    leaderboardCard,
  } = options;

  const timers: number[] = [];
  let revealComplete = false;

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
    if (actionBar) {
      actionBar.hidden = false;
      actionBar.removeAttribute("aria-hidden");
      if (animate) {
        actionBar.classList.add("post-reveal-enter");
      }
    }
    options.unlockInspectButtons();
    for (const section of options.getPostRevealTargets()) {
      if (!section) continue;
      section.classList.add("reveal-card-visible");
      section.removeAttribute("aria-hidden");
    }
    options.onPostRevealUnlocked?.();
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
    options.onRevealComplete?.();
  };

  const clearTimers = (): void => {
    for (const timerId of timers) {
      window.clearTimeout(timerId);
    }
    timers.length = 0;
  };

  const revealAllNow = (): void => {
    clearTimers();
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

  const start = (): void => {
    if (options.skipRevealImmediately || isReducedMotion() || results.length === 0) {
      revealAllNow();
      return;
    }

    let delay = 120;

    // Beat 1: Duplicates & Disqualified
    const disqualified = results.filter((r) => r.status !== "valid");
    if (duplicateBanner || disqualified.length > 0) {
      timers.push(
        window.setTimeout(() => {
          duplicateBanner?.classList.add("reveal-card-visible");
          if (duplicateCalloutsCount > 0) {
            options.onPlayCue("duplicate_buzzer");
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
              options.onPlayCue("rare_hit");
              if (item.count > 0 && item.count < ultraRareThreshold) {
                triggerConfetti("gem");
              }
            }
          } else {
            options.onPlayCue("reveal_step", idx);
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
  };

  return {
    skipBtn,
    revealPendingHint,
    isComplete: () => revealComplete,
    start,
    skipReveal: () => {
      if (revealComplete) return false;
      revealAllNow();
      return true;
    },
    dispose: () => {
      clearTimers();
    },
  };
}
