/**
 * Results screen auto-advance countdown dock, host next-round/pause/extend
 * controls, guest countdown bar, and dirty-checked timer updates.
 */

import { AlertTriangle, Flag, Pause, Play, Shuffle, Sparkles, Trophy, Users } from "lucide";
import { canStartTeamGame } from "@/engine/teams";
import { t } from "@/i18n";
import { type RoomState, resolveResultsAutoAdvanceSec } from "@/types";
import { announcePolite } from "../../announcer";
import { el, icon, shortcutKeycap, syncActionButton } from "../../dom";

export type ResultsAutoAdvancePauseReason = "insights" | "kick" | "transfer";

interface AutoAdvanceDockOptions {
  initialRoom: RoomState;
  isHost: boolean;
  isSoloMode: boolean;
  isDailyChallenge: boolean;
  isFinalRound: boolean;
  initialSingleKeyShortcuts: boolean;
  isRevealComplete: () => boolean;
  getAutoAdvancePauseReason?: () => ResultsAutoAdvancePauseReason | null;
  getDisabledFocusFallback: () => HTMLElement;
  onNextRound: () => void;
  onAutoBalanceAndContinue?: () => void;
  onEndMatchEarly?: () => void;
  onTogglePauseAutoAdvance?: () => void;
  onExtendAutoAdvance?: () => void;
}

interface AutoAdvanceDockView {
  element: HTMLElement;
  recoveryBanner: HTMLElement;
  nextRoundHelper: HTMLElement | null;
  nextRoundBtn: HTMLButtonElement | null;
  syncRoom: (room: RoomState) => void;
  updateTimer: (remainingMs: number, totalMs: number, room: RoomState) => void;
}

export function createAutoAdvanceDock(options: AutoAdvanceDockOptions): AutoAdvanceDockView {
  const {
    initialRoom,
    isHost,
    isSoloMode,
    isDailyChallenge,
    isFinalRound,
    initialSingleKeyShortcuts,
  } = options;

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
        nextRound: initialRoom.round + 1,
        roundsCount: initialRoom.settings.roundsCount,
      });
  const dockNextRoundLabel = isFinalRound
    ? t("results.dockToPodium")
    : t("results.dockToNextRound");
  const manualNextRoundBtnClass =
    "reveal-card w-full min-h-[56px] rounded-2xl btn-primary-glow disabled:opacity-45 disabled:pointer-events-none text-white font-black text-base sm:text-lg px-4 sm:px-6 inline-flex items-center justify-center gap-2.5";
  const dockNextRoundBtnClass =
    "reveal-card min-h-[44px] px-4 sm:px-5 rounded-full btn-primary-glow disabled:opacity-45 disabled:pointer-events-none text-white font-black text-sm sm:text-base inline-flex items-center justify-center gap-2 shrink-0";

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
              if (!options.isRevealComplete() || nextRoundBtn?.disabled) return;
              options.onNextRound();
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
            "min-h-[44px] px-3 sm:px-4 rounded-full bg-white/10 hover:bg-white/15 border border-slate-500/40 text-sm font-bold text-white inline-flex items-center justify-center gap-1.5 transition active:scale-[0.98]",
          attrs: {
            type: "button",
            hidden: true,
            "aria-keyshortcuts": initialSingleKeyShortcuts ? "P" : undefined,
          },
          dataset: { keyshortcutsEnabled: "P", keyshortcutsDisabled: "" },
          on: {
            click: () => {
              if (!options.isRevealComplete()) return;
              options.onTogglePauseAutoAdvance?.();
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
            "min-h-[44px] px-3 sm:px-4 rounded-full bg-white/10 hover:bg-white/15 border border-slate-500/40 text-sm font-bold text-white tabular-nums inline-flex items-center justify-center gap-1.5 transition active:scale-[0.98]",
          attrs: {
            type: "button",
            hidden: true,
            "aria-keyshortcuts": initialSingleKeyShortcuts ? "+ =" : undefined,
          },
          dataset: { keyshortcutsEnabled: "+ =", keyshortcutsDisabled: "" },
          on: {
            click: () => {
              if (!options.isRevealComplete()) return;
              options.onExtendAutoAdvance?.();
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

  const autoBalanceBtn = isHost
    ? el(
        "button",
        {
          id: "btn-results-auto-balance",
          className:
            "min-h-[44px] px-4 rounded-full btn-primary-glow text-white font-black text-sm inline-flex items-center justify-center gap-1.5 transition active:scale-[0.98]",
          attrs: { type: "button" },
          on: {
            click: () => {
              if (!options.isRevealComplete()) return;
              options.onAutoBalanceAndContinue?.();
            },
          },
        },
        icon(Shuffle, "w-4 h-4 shrink-0"),
        el("span", { text: t("results.autoBalanceAndContinue") }),
      )
    : null;

  const endMatchBtn = isHost
    ? el(
        "button",
        {
          id: "btn-results-end-match",
          className:
            "min-h-[44px] px-4 rounded-full bg-white/10 hover:bg-white/15 border border-slate-500/50 text-sm font-bold text-white inline-flex items-center justify-center gap-1.5 transition active:scale-[0.98]",
          attrs: { type: "button" },
          on: {
            click: () => {
              if (!options.isRevealComplete()) return;
              options.onEndMatchEarly?.();
            },
          },
        },
        icon(Flag, "w-4 h-4 shrink-0"),
        el("span", { text: t("results.endMatchNow") }),
      )
    : null;

  const recoveryBanner: HTMLElement = isHost
    ? el(
        "section",
        {
          id: "results-squad-loss-banner",
          className:
            "reveal-card glass-card rounded-2xl border border-amber-400/45 bg-amber-500/10 px-4 py-3.5",
          attrs: { role: "status", "aria-live": "polite", hidden: true, "aria-hidden": "true" },
        },
        el(
          "div",
          { className: "flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3" },
          el(
            "div",
            { className: "flex items-start gap-2.5 min-w-0" },
            icon(AlertTriangle, "w-5 h-5 text-amber-300 shrink-0 mt-0.5"),
            el(
              "div",
              { className: "min-w-0" },
              el("p", {
                className: "text-sm sm:text-base font-black text-amber-100",
                text: t("results.squadLossTitle"),
              }),
              el("p", {
                className: "text-xs font-medium text-slate-200 mt-0.5",
                text: t("results.squadLossHostDesc"),
              }),
            ),
          ),
          el(
            "div",
            { className: "flex items-center gap-2 flex-wrap shrink-0" },
            autoBalanceBtn,
            endMatchBtn,
          ),
        ),
      )
    : el(
        "div",
        {
          id: "results-squad-loss-banner",
          className:
            "reveal-card glass-card rounded-2xl border border-amber-400/45 bg-amber-500/10 px-4 py-3.5",
          attrs: { role: "status", "aria-live": "polite", hidden: true, "aria-hidden": "true" },
        },
        el(
          "div",
          { className: "flex items-center justify-center gap-2.5 text-start sm:text-center" },
          icon(AlertTriangle, "w-4 h-4 text-amber-300 shrink-0"),
          el("p", {
            className: "text-sm font-bold text-amber-100",
            text: t("results.squadLossGuestDesc"),
          }),
        ),
      );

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

  let lastTimerRemainingMs = Math.max(0, initialRoom.roundRemainingMs);
  let lastTimerTotalMs = Math.max(0, initialRoom.roundTotalDurationMs);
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
            ? "px-3.5 py-2.5 sm:px-5 sm:py-3.5 flex items-center justify-between gap-2.5 sm:gap-4 flex-wrap"
            : "";
        }
        if (hostDockActions) {
          hostDockActions.className = dockActive
            ? "flex items-center gap-2 sm:gap-2.5 flex-wrap min-w-0 max-w-full"
            : "w-full";
        }
      }
      if (nextRoundBtn) {
        const baseBtnClass = dockActive ? dockNextRoundBtnClass : manualNextRoundBtnClass;
        const nextBtnClass = options.isRevealComplete()
          ? `${baseBtnClass} reveal-card-visible`
          : baseBtnClass;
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
            const reason = options.getAutoAdvancePauseReason?.() ?? null;
            nextCaption =
              reason === "insights"
                ? t("results.pausedForInsights")
                : reason === "kick"
                  ? t("results.pausedForKick")
                  : reason === "transfer"
                    ? t("results.pausedForTransfer")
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
    const teamCheck = canStartTeamGame(targetRoom);
    const isSquadLossRecovery =
      !isFinalRound &&
      Boolean(targetRoom.settings.teamMode) &&
      teamCheck.activePlayers >= 2 &&
      teamCheck.nonEmptySquads < 2;
    const canAdvance = isFinalRound || (teamCheck.activePlayers >= 2 && teamCheck.canStart);
    lastCanAdvance = canAdvance;

    const wasRecoveryFocused =
      document.activeElement !== null && recoveryBanner.contains(document.activeElement);
    recoveryBanner.hidden = !isSquadLossRecovery;
    advanceSection.hidden = isSquadLossRecovery;

    if (!nextRoundBtn || !nextRoundHelper) {
      if (!isSquadLossRecovery && wasRecoveryFocused) {
        options.getDisabledFocusFallback().focus();
      }
      return;
    }

    const wasFocused = document.activeElement === nextRoundBtn;
    nextRoundBtn.disabled = !canAdvance;
    if (canAdvance || isSquadLossRecovery) {
      nextRoundBtn.removeAttribute("aria-describedby");
    } else {
      nextRoundBtn.setAttribute("aria-describedby", "next-round-helper");
    }
    nextRoundHelper.textContent = isSoloMode
      ? t("results.needBotToStart")
      : t("results.needPlayersToStart");
    nextRoundHelper.hidden = canAdvance || isSquadLossRecovery;
    if (!canAdvance && wasFocused) {
      if (isSquadLossRecovery && autoBalanceBtn && options.isRevealComplete()) {
        autoBalanceBtn.focus();
      } else {
        options.getDisabledFocusFallback().focus();
      }
    } else if (!isSquadLossRecovery && wasRecoveryFocused) {
      if (canAdvance && !nextRoundBtn.disabled && options.isRevealComplete()) {
        nextRoundBtn.focus();
      } else {
        options.getDisabledFocusFallback().focus();
      }
    }
  };

  syncNextRoundAvailability(initialRoom);
  syncAutoAdvanceUI(initialRoom);

  return {
    element: advanceSection,
    recoveryBanner,
    nextRoundHelper,
    nextRoundBtn,
    syncRoom: (room: RoomState) => {
      syncNextRoundAvailability(room);
      syncAutoAdvanceUI(room);
    },
    updateTimer: (remainingMs: number, totalMs: number, room: RoomState) => {
      lastTimerRemainingMs = Math.max(0, remainingMs);
      lastTimerTotalMs = Math.max(0, totalMs);
      syncAutoAdvanceUI(room);
    },
  };
}
