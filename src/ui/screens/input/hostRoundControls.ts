/**
 * Input screen host round controls (Pause/Resume, +15s Extension, Early-Finish
 * CTA + two-tap confirmation strip) and status/recovery banners (Paused,
 * Finalizing, Scoring Error + Skip Round confirmation).
 */

import { LoaderCircle, Pause, Play, Plus, RefreshCw, SkipForward, TriangleAlert } from "lucide";
import { getCountryMeta } from "@/data/countryMeta";
import { t } from "@/i18n";
import { loadSingleKeyShortcutsEnabled } from "@/network/storage/preferences";
import type { Player, RoomState } from "@/types";
import { announcePolite } from "../../announcer";
import { createRecoveryActionButton, createRecoveryBanner } from "../../components/recoveryBanner";
import {
  el,
  icon,
  setDisabledPreservingFocus,
  shortcutKeycap,
  syncActionButton,
  transferFocusIfContained,
} from "../../dom";

const ROUND_EXTENSION_MS = 15_000;
const MAX_ROUND_EXTENSIONS = 3;

function formatEarlyFinishLabel(humansPending: number, botsPending: number): string {
  if (humansPending > 0) {
    return humansPending === 1
      ? t("input.earlyFinishOneHuman")
      : t("input.earlyFinishManyHumans", { count: humansPending });
  }
  if (botsPending > 0) {
    return t("input.earlyFinishRushBots");
  }
  return t("input.earlyFinishNow");
}

function formatConfirmWarningText(humansPending: number, botsPending: number): string {
  const humanPart =
    humansPending === 1
      ? t("input.confirmWarnOneHuman")
      : t("input.confirmWarnManyHumans", { count: humansPending });
  return botsPending > 0 ? t("input.confirmWarnBotsSuffix", { humanPart }) : humanPart;
}

function formatConfirmButtonLabel(humansPending: number): string {
  return humansPending === 1
    ? t("input.confirmBtnOneHuman")
    : t("input.confirmBtnManyHumans", { count: humansPending });
}

interface HostRoundControlsOptions {
  initialRoom: RoomState;
  isHost: boolean;
  isSoloMode: boolean;
  allowHostTimerControls: boolean;
  showEarlyFinishControls: boolean;
  checkOffline: () => boolean;
  progressHeading: HTMLElement;
  getMainContentFallback: () => HTMLElement | null;
  isRoomFinalizing: () => boolean;
  isRoomPaused: () => boolean;
  getCurrentPhase: () => RoomState["phase"];
  getLatestRemainingMs: () => number;
  getLastElapsedMs: () => number;
  hasSubmittedLocally: () => boolean;
  onFinishRoundEarly: () => void;
  onTogglePause?: () => void;
  onExtendTimer?: () => void;
  onRetryScoring?: () => void;
  onSkipRound?: () => void;
}

interface HostRoundControlsView {
  hostControlsRow: HTMLElement | null;
  pausedBanner: HTMLElement;
  finalizingBanner: HTMLElement;
  scoringErrorBanner: HTMLElement;
  pauseToggleBtn: HTMLButtonElement | null;
  extendTimerBtn: HTMLButtonElement | null;
  earlyFinishBtn: HTMLButtonElement | null;
  earlyFinishCancelBtn: HTMLButtonElement | null;
  syncEarlyFinishAvailability: () => void;
  syncRoomState: (params: {
    room: RoomState;
    activePlayers: readonly Player[];
    submittedSet: ReadonlySet<string>;
    isFinalizing: boolean;
    hasScoringError: boolean;
    isPaused: boolean;
    effectiveTotalMs: number;
    activeCountryMeta: ReturnType<typeof getCountryMeta>;
  }) => void;
}

export function createHostRoundControls(options: HostRoundControlsOptions): HostRoundControlsView {
  const {
    initialRoom,
    isHost,
    isSoloMode,
    allowHostTimerControls,
    showEarlyFinishControls,
    checkOffline,
    progressHeading,
    getMainContentFallback,
    isRoomFinalizing,
    isRoomPaused,
    getCurrentPhase,
    getLatestRemainingMs,
    getLastElapsedMs,
    hasSubmittedLocally,
    onFinishRoundEarly,
    onTogglePause,
    onExtendTimer,
    onRetryScoring,
    onSkipRound,
  } = options;

  const initialSingleKeyShortcuts = loadSingleKeyShortcutsEnabled();

  const pauseToggleBtn = allowHostTimerControls
    ? el(
        "button",
        {
          id: "btn-toggle-pause",
          className:
            "min-h-[44px] px-4 rounded-xl bg-slate-800/90 hover:bg-slate-700 disabled:opacity-40 disabled:pointer-events-none border border-slate-600/80 text-slate-100 text-sm font-bold inline-flex items-center justify-center gap-2 transition",
          attrs: {
            type: "button",
            "aria-keyshortcuts": initialSingleKeyShortcuts ? "P" : undefined,
          },
          dataset: { keyshortcutsEnabled: "P", keyshortcutsDisabled: "" },
          on: { click: () => onTogglePause?.() },
        },
        icon(Pause, "w-4 h-4 text-amber-300"),
        el("span", { text: t("input.pauseRound") }),
        shortcutKeycap("P", "subtle", { hidden: !initialSingleKeyShortcuts }),
      )
    : null;
  let lastPauseButtonState = false;

  const extendTimerBtn = allowHostTimerControls
    ? el(
        "button",
        {
          id: "btn-extend-timer",
          className:
            "min-h-[44px] px-4 rounded-xl btn-action-indigo disabled:opacity-40 disabled:pointer-events-none border border-indigo-400/60 text-white text-sm font-bold inline-flex items-center justify-center gap-1.5 transition",
          attrs: {
            type: "button",
            "aria-label": t("input.extend15sAria"),
            "aria-keyshortcuts": initialSingleKeyShortcuts ? "+ =" : undefined,
          },
          dataset: { keyshortcutsEnabled: "+ =", keyshortcutsDisabled: "" },
          on: { click: () => onExtendTimer?.() },
        },
        icon(Plus, "w-4 h-4 text-amber-300"),
        el("span", { text: t("input.extend15s") }),
        shortcutKeycap("+", "on-accent", { hidden: !initialSingleKeyShortcuts }),
      )
    : null;

  let pendingHumanCount = 0;
  let pendingBotCount = 0;
  let isConfirmingEarlyFinish = false;
  let lastEarlyFinishDisabled = true;

  const earlyFinishLabel = showEarlyFinishControls
    ? el("span", {
        text: t("input.earlyFinishNow"),
      })
    : null;

  const earlyFinishConfirmWarningText = showEarlyFinishControls ? el("span", { text: "" }) : null;
  const earlyFinishConfirmBtn = showEarlyFinishControls
    ? el("button", {
        id: "btn-confirm-finish-round-early",
        className:
          "flex-1 min-h-[44px] py-2.5 px-4 rounded-2xl btn-action-danger active:scale-[0.98] disabled:opacity-40 disabled:pointer-events-none text-white text-sm font-bold shadow-lg shadow-rose-900/30 transition",
        attrs: { type: "button" },
      })
    : null;

  const earlyFinishCancelBtn = showEarlyFinishControls
    ? el("button", {
        id: "btn-cancel-finish-round-early",
        className:
          "min-h-[44px] py-2.5 px-4 rounded-2xl bg-slate-800/90 hover:bg-slate-700 active:scale-[0.98] border border-white/10 text-slate-200 text-sm font-semibold transition shrink-0",
        attrs: { type: "button" },
        text: t("input.cancel"),
      })
    : null;

  const earlyFinishConfirmBar =
    showEarlyFinishControls &&
    earlyFinishConfirmWarningText &&
    earlyFinishConfirmBtn &&
    earlyFinishCancelBtn
      ? el(
          "div",
          {
            id: "early-finish-confirm-bar",
            className: "w-full flex flex-col gap-2.5 pt-1",
            attrs: { hidden: true },
          },
          el(
            "div",
            {
              className:
                "flex items-start gap-2 px-3.5 py-2.5 rounded-2xl bg-rose-500/10 border border-rose-400/25 text-rose-200 text-xs leading-relaxed",
            },
            icon(TriangleAlert, "w-4 h-4 text-rose-400 shrink-0 mt-0.5"),
            earlyFinishConfirmWarningText,
          ),
          el(
            "div",
            { className: "flex items-center gap-2.5" },
            earlyFinishConfirmBtn,
            earlyFinishCancelBtn,
          ),
        )
      : null;

  let earlyFinishBtn: HTMLButtonElement | null = null;

  const resetEarlyFinishConfirm = (): void => {
    isConfirmingEarlyFinish = false;
    if (earlyFinishBtn) {
      earlyFinishBtn.hidden = false;
    }
    if (earlyFinishConfirmBar) {
      transferFocusIfContained(
        earlyFinishConfirmBar,
        earlyFinishBtn,
        pauseToggleBtn,
        extendTimerBtn,
        progressHeading,
      );
      earlyFinishConfirmBar.hidden = true;
    }
  };

  const syncEarlyFinishCopy = (): void => {
    if (earlyFinishLabel) {
      earlyFinishLabel.textContent = formatEarlyFinishLabel(pendingHumanCount, pendingBotCount);
    }
    if (earlyFinishConfirmWarningText && pendingHumanCount > 0) {
      earlyFinishConfirmWarningText.textContent = formatConfirmWarningText(
        pendingHumanCount,
        pendingBotCount,
      );
    }
    if (earlyFinishConfirmBtn && pendingHumanCount > 0) {
      earlyFinishConfirmBtn.textContent = formatConfirmButtonLabel(pendingHumanCount);
    }
  };

  const enterEarlyFinishConfirm = (): void => {
    if (!earlyFinishBtn || !earlyFinishConfirmBar || isRoomFinalizing() || pendingHumanCount <= 0) {
      return;
    }
    isConfirmingEarlyFinish = true;
    syncEarlyFinishCopy();
    earlyFinishConfirmBar.hidden = false;
    if (earlyFinishConfirmWarningText?.textContent) {
      announcePolite(earlyFinishConfirmWarningText.textContent);
    }
    transferFocusIfContained(earlyFinishBtn, earlyFinishCancelBtn, earlyFinishConfirmBtn);
    earlyFinishBtn.hidden = true;
  };

  if (showEarlyFinishControls && earlyFinishLabel) {
    earlyFinishBtn = el(
      "button",
      {
        id: "btn-finish-round-early",
        className:
          "min-h-[44px] px-4 rounded-xl bg-slate-800/90 hover:bg-slate-700 disabled:opacity-40 disabled:pointer-events-none border border-slate-600/80 text-slate-100 text-sm font-bold inline-flex items-center justify-center gap-2 transition",
        attrs: { type: "button", disabled: true },
        on: {
          click: () => {
            if (isRoomFinalizing() || earlyFinishBtn?.disabled) return;
            if (pendingHumanCount > 0) {
              enterEarlyFinishConfirm();
            } else {
              onFinishRoundEarly();
            }
          },
        },
      },
      icon(SkipForward, "w-4 h-4 text-amber-300 rtl:scale-x-[-1] shrink-0"),
      earlyFinishLabel,
    );
  }

  if (earlyFinishConfirmBar) {
    earlyFinishConfirmBar.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && isConfirmingEarlyFinish) {
        ev.preventDefault();
        ev.stopPropagation();
        resetEarlyFinishConfirm();
      }
    });
  }

  if (earlyFinishCancelBtn) {
    earlyFinishCancelBtn.addEventListener("click", () => {
      resetEarlyFinishConfirm();
    });
  }

  if (earlyFinishConfirmBtn) {
    earlyFinishConfirmBtn.addEventListener("click", () => {
      if (isRoomFinalizing()) return;
      resetEarlyFinishConfirm();
      onFinishRoundEarly();
    });
  }

  const hasHostRoundControls = Boolean(
    pauseToggleBtn || extendTimerBtn || earlyFinishBtn || earlyFinishConfirmBar,
  );
  const hostControlsRow = hasHostRoundControls
    ? el(
        "div",
        { className: "pt-1 flex flex-col items-center w-full gap-2.5" },
        el(
          "div",
          { className: "flex flex-wrap items-center justify-center gap-2.5" },
          pauseToggleBtn,
          extendTimerBtn,
          earlyFinishBtn,
        ),
        earlyFinishConfirmBar,
      )
    : null;

  // Paused Banner (shown in-place on all screens when `room.isPaused && !isFinalizing`)
  const pausedBannerResumeBtn = isHost
    ? el(
        "button",
        {
          id: "btn-resume-paused-round",
          className:
            "min-h-[38px] px-3.5 py-1.5 rounded-xl btn-action-emerald border border-emerald-400/70 text-white text-xs sm:text-sm font-bold inline-flex items-center justify-center gap-1.5 shrink-0 transition",
          attrs: { type: "button" },
          on: { click: () => onTogglePause?.() },
        },
        icon(Play, "w-3.5 h-3.5 text-white shrink-0"),
        el("span", { text: t("input.resumeRound") }),
      )
    : null;

  const pausedBanner = el(
    "div",
    {
      id: "paused-banner",
      className:
        "w-full rounded-2xl border border-amber-400/50 bg-amber-500/15 px-4 py-3 text-sm font-bold text-amber-100 flex flex-wrap items-center justify-center gap-2.5",
      attrs: { hidden: true },
    },
    icon(Pause, "w-4 h-4 text-amber-300 shrink-0"),
    el("span", {
      text: isSoloMode
        ? t("input.pausedBannerSolo")
        : isHost
          ? t("input.pausedBannerHost")
          : t("input.pausedBannerGuest"),
    }),
    pausedBannerResumeBtn,
  );

  // Finalizing Banner (shown in-place when `phase === "finalizing"` and no active scoring error)
  const finalizingBannerTextEl = el("span", {
    text: getCountryMeta(initialRoom.settings.country).finalizingBannerText,
  });
  const finalizingBanner = el(
    "div",
    {
      id: "finalizing-banner",
      className:
        "w-full rounded-2xl border border-amber-400/45 bg-amber-500/15 px-4 py-3 text-sm font-bold text-amber-200 flex items-center justify-center gap-2.5",
      attrs: { hidden: true },
    },
    icon(LoaderCircle, "w-4 h-4 animate-spin text-amber-300"),
    finalizingBannerTextEl,
  );

  // Scoring Error Recovery Banner (shown in-place when `phase === "finalizing"` and `room.scoringError` is active)
  let isConfirmingSkipRound = false;
  let lastScoringErrorMessage = "";

  const scoringErrorDetail = el("p", {
    id: "scoring-error-detail",
    className: isHost
      ? "text-sm text-rose-100/85 mt-1 leading-relaxed"
      : "text-sm font-semibold text-rose-100/90 leading-relaxed",
    text: isHost ? t("se.zero", { reason: t("se.db") }) : t("se.gCalc"),
  });

  const retryScoringBtn = isHost
    ? createRecoveryActionButton({
        id: "btn-retry-scoring",
        label: t("se.retry"),
        variant: "primary",
        shape: "rounded",
        size: "md",
        iconNode: RefreshCw,
        className: "px-5 py-2.5 cursor-pointer",
      })
    : null;

  const skipRoundBtn = isHost
    ? createRecoveryActionButton({
        id: "btn-skip-round",
        label: t("se.skip"),
        variant: "neutral",
        shape: "rounded",
        size: "md",
        className: "py-2.5 cursor-pointer",
      })
    : null;

  const skipRoundConfirmBtn = isHost
    ? createRecoveryActionButton({
        id: "btn-confirm-skip-round",
        label: t("se.skipOk"),
        variant: "danger",
        shape: "rounded",
        size: "md",
        className: "flex-1 py-2.5 shadow-lg shadow-rose-950/35 cursor-pointer",
      })
    : null;

  const skipRoundCancelBtn = isHost
    ? createRecoveryActionButton({
        id: "btn-cancel-skip-round",
        label: t("se.cancel"),
        variant: "neutral",
        shape: "rounded",
        size: "md",
        className: "py-2.5 shrink-0 cursor-pointer",
      })
    : null;

  const skipRoundConfirmPromptText = t("se.skipMsg");

  const skipRoundConfirmBanner =
    isHost && skipRoundConfirmBtn && skipRoundCancelBtn
      ? createRecoveryBanner({
          id: "skip-round-confirm-bar",
          tag: "div",
          className: "w-full flex flex-col gap-2.5 mt-3 pt-3 border-t border-rose-500/25",
          hidden: true,
          politeness: "polite",
          children: [
            el("p", {
              className: "text-xs text-rose-100/90 leading-relaxed",
              text: skipRoundConfirmPromptText,
            }),
            el(
              "div",
              { className: "flex flex-wrap items-center gap-2.5" },
              skipRoundConfirmBtn,
              skipRoundCancelBtn,
            ),
          ],
        })
      : null;
  const skipRoundConfirmBar = skipRoundConfirmBanner?.element ?? null;

  const resetSkipRoundConfirm = (): void => {
    isConfirmingSkipRound = false;
    if (skipRoundBtn) {
      skipRoundBtn.hidden = false;
    }
    if (skipRoundConfirmBanner && skipRoundConfirmBar) {
      transferFocusIfContained(skipRoundConfirmBar, skipRoundBtn, retryScoringBtn, progressHeading);
      skipRoundConfirmBanner.setVisible(false);
    }
  };

  if (retryScoringBtn) {
    retryScoringBtn.addEventListener("click", () => {
      resetSkipRoundConfirm();
      onRetryScoring?.();
    });
  }

  if (skipRoundBtn && skipRoundConfirmBanner && skipRoundConfirmBar) {
    skipRoundBtn.addEventListener("click", () => {
      isConfirmingSkipRound = true;
      skipRoundConfirmBanner.setVisible(true);
      skipRoundConfirmBanner.announce(skipRoundConfirmPromptText, "polite");
      transferFocusIfContained(skipRoundBtn, skipRoundCancelBtn, skipRoundConfirmBtn);
      skipRoundBtn.hidden = true;
    });
  }

  if (skipRoundConfirmBar) {
    skipRoundConfirmBar.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && isConfirmingSkipRound) {
        ev.preventDefault();
        ev.stopPropagation();
        resetSkipRoundConfirm();
      }
    });
  }

  if (skipRoundCancelBtn) {
    skipRoundCancelBtn.addEventListener("click", () => {
      resetSkipRoundConfirm();
    });
  }

  if (skipRoundConfirmBtn) {
    skipRoundConfirmBtn.addEventListener("click", () => {
      resetSkipRoundConfirm();
      onSkipRound?.();
    });
  }

  const scoringErrorBannerView = createRecoveryBanner({
    id: "scoring-error-banner",
    tag: "section",
    className:
      "w-full rounded-2xl bg-rose-950/80 border border-rose-500/40 px-5 py-4 sm:px-6 sm:py-5 shadow-lg shadow-rose-950/25",
    hidden: true,
    politeness: isHost ? "assertive" : "polite",
    children: [
      el(
        "div",
        { className: "flex items-start gap-3.5" },
        el(
          "div",
          {
            className:
              "shrink-0 w-10 h-10 rounded-xl bg-rose-500/20 border border-rose-400/30 flex items-center justify-center text-rose-400 mt-0.5",
          },
          icon(TriangleAlert, "w-5 h-5"),
        ),
        isHost
          ? el(
              "div",
              { className: "flex-1 min-w-0" },
              el("p", {
                className: "text-base font-bold text-white",
                text: t("se.head"),
              }),
              scoringErrorDetail,
              el(
                "div",
                { className: "flex flex-wrap items-center gap-3 mt-4" },
                retryScoringBtn,
                skipRoundBtn,
              ),
              skipRoundConfirmBar,
            )
          : el("div", { className: "flex-1 min-w-0 py-1" }, scoringErrorDetail),
      ),
    ],
  });

  const syncEarlyFinishAvailability = (): void => {
    if (!earlyFinishBtn) return;
    const shouldDisable =
      isRoomFinalizing() ||
      getCurrentPhase() !== "input" ||
      getLatestRemainingMs() <= 0 ||
      !(
        isRoomPaused() ||
        getLastElapsedMs() >= 5000 ||
        (initialRoom.settings.hostPlays && hasSubmittedLocally())
      );
    if (shouldDisable !== lastEarlyFinishDisabled) {
      lastEarlyFinishDisabled = shouldDisable;
      setDisabledPreservingFocus(
        earlyFinishBtn,
        shouldDisable,
        pauseToggleBtn,
        extendTimerBtn,
        getMainContentFallback(),
        progressHeading,
      );
    }
  };

  return {
    hostControlsRow,
    pausedBanner,
    finalizingBanner,
    scoringErrorBanner: scoringErrorBannerView.element,
    pauseToggleBtn,
    extendTimerBtn,
    earlyFinishBtn,
    earlyFinishCancelBtn,
    syncEarlyFinishAvailability,
    syncRoomState: ({
      room,
      activePlayers,
      submittedSet,
      isFinalizing,
      hasScoringError,
      isPaused,
      effectiveTotalMs,
      activeCountryMeta,
    }) => {
      pendingHumanCount = activePlayers.filter(
        (p) => !p.isBot && p.connected && !p.isAfkBenched && !submittedSet.has(p.id),
      ).length;
      pendingBotCount = activePlayers.filter((p) => p.isBot && !submittedSet.has(p.id)).length;

      finalizingBanner.hidden = !isFinalizing || hasScoringError;
      scoringErrorBannerView.setVisible(hasScoringError);
      pausedBanner.hidden = !isPaused;

      if (hasScoringError && room.scoringError) {
        const submittedCount = activePlayers.filter((p) => submittedSet.has(p.id)).length;
        const baseReason =
          room.scoringError.kind === "db_load_failed"
            ? checkOffline()
              ? t("se.dbOffline")
              : t("se.db")
            : t("se.calc");
        const nextDetail = isHost
          ? submittedCount > 1
            ? t("se.many", { reason: baseReason, count: submittedCount })
            : submittedCount === 1
              ? t("se.one", { reason: baseReason })
              : t("se.zero", { reason: baseReason })
          : room.scoringError.kind === "db_load_failed"
            ? t("se.gDb")
            : t("se.gCalc");
        if (nextDetail !== lastScoringErrorMessage) {
          lastScoringErrorMessage = nextDetail;
          scoringErrorDetail.textContent = nextDetail;
        }
        scoringErrorBannerView.announce(
          isHost ? `${t("se.head")}. ${nextDetail}` : nextDetail,
          isHost ? "assertive" : "polite",
        );
      } else {
        lastScoringErrorMessage = "";
        if (isConfirmingSkipRound) {
          resetSkipRoundConfirm();
        }
      }

      if (pauseToggleBtn) {
        setDisabledPreservingFocus(
          pauseToggleBtn,
          isFinalizing,
          earlyFinishBtn,
          extendTimerBtn,
          getMainContentFallback(),
          progressHeading,
        );
        if (isPaused !== lastPauseButtonState) {
          lastPauseButtonState = isPaused;
          syncActionButton(pauseToggleBtn);
          const pauseKeycapHidden = !pauseToggleBtn.hasAttribute("aria-keyshortcuts");
          if (isPaused) {
            pauseToggleBtn.className =
              "min-h-[44px] px-4 rounded-xl btn-action-emerald disabled:opacity-40 disabled:pointer-events-none border border-emerald-400/70 text-white text-sm font-bold inline-flex items-center justify-center gap-2 transition";
            pauseToggleBtn.replaceChildren(
              icon(Play, "w-4 h-4 text-white"),
              el("span", { text: t("input.resumeRound") }),
              shortcutKeycap("P", "on-accent", { hidden: pauseKeycapHidden }),
            );
          } else {
            pauseToggleBtn.className =
              "min-h-[44px] px-4 rounded-xl bg-slate-800/90 hover:bg-slate-700 disabled:opacity-40 disabled:pointer-events-none border border-slate-600/80 text-slate-100 text-sm font-bold inline-flex items-center justify-center gap-2 transition";
            pauseToggleBtn.replaceChildren(
              icon(Pause, "w-4 h-4 text-amber-300"),
              el("span", { text: t("input.pauseRound") }),
              shortcutKeycap("P", "subtle", { hidden: pauseKeycapHidden }),
            );
          }
        }
      }

      const baseDurationMs = room.settings.roundDurationSec * 1000;
      const extensionsUsed = Math.floor(
        Math.max(0, effectiveTotalMs - baseDurationMs) / ROUND_EXTENSION_MS,
      );

      if (extendTimerBtn) {
        const maxedOut = extensionsUsed >= MAX_ROUND_EXTENSIONS;
        setDisabledPreservingFocus(
          extendTimerBtn,
          isFinalizing || maxedOut,
          pauseToggleBtn,
          earlyFinishBtn,
          getMainContentFallback(),
          progressHeading,
        );
        extendTimerBtn.title = maxedOut
          ? isSoloMode
            ? t("input.extendMaxedSolo")
            : t("input.extendMaxedHost")
          : t("input.extendTooltip");
      }

      if (earlyFinishConfirmBtn) {
        setDisabledPreservingFocus(
          earlyFinishConfirmBtn,
          isFinalizing,
          earlyFinishCancelBtn,
          pauseToggleBtn,
          earlyFinishBtn,
          getMainContentFallback(),
          progressHeading,
        );
      }

      syncEarlyFinishAvailability();

      if (isConfirmingEarlyFinish && (pendingHumanCount === 0 || isFinalizing)) {
        resetEarlyFinishConfirm();
      }
      syncEarlyFinishCopy();

      if (finalizingBannerTextEl.textContent !== activeCountryMeta.finalizingBannerText) {
        finalizingBannerTextEl.textContent = activeCountryMeta.finalizingBannerText;
      }
    },
  };
}
