/**
 * Pinned modal header subbar showing active round timer state inside in-game
 * help and shortcuts dialogs:
 * - Solo (or manually paused) `input` round: "Round paused" badge with frozen seconds.
 * - Daily Challenge / Multiplayer `input` round: live countdown badge (urgent at <=5s)
 *   plus "Timer still running" warning strip.
 * - Transitions cleanly to a neutral "Round ended" state and stops ticking if the
 *   round leaves `input` while the modal remains open.
 */

import { Clock, Pause, TriangleAlert } from "lucide";
import { t } from "@/i18n";
import { announcePolite } from "../announcer";
import { el, icon } from "../dom";
import type { ActiveRoundTimerState } from "../sessionTypes";

export interface ModalRoundTimerSource {
  getState: () => ActiveRoundTimerState | null;
  announceAutoPause?: boolean;
}

interface ModalRoundTimerSubbar {
  element: HTMLElement;
  announceAutoPauseIfNeeded: () => void;
  dispose: () => void;
}

type ModalTimerVisualState = "paused" | "running" | "urgent" | "ended";

const STRIP_BASE_CLASS =
  "flex items-center justify-between gap-2.5 rounded-xl border px-3 py-2 text-xs sm:text-sm font-bold transition-colors";
const STRIP_PAUSED_CLASS = `${STRIP_BASE_CLASS} border-amber-400/50 bg-amber-500/15 text-amber-100`;
const STRIP_RUNNING_CLASS = `${STRIP_BASE_CLASS} border-amber-400/45 bg-amber-500/10 text-amber-100`;
const STRIP_URGENT_CLASS = `timer-urgent ${STRIP_BASE_CLASS} border-rose-400/70 bg-rose-500/20 text-rose-100`;
const STRIP_ENDED_CLASS = `${STRIP_BASE_CLASS} border-slate-600/70 bg-slate-800/80 text-slate-200`;

const BADGE_BASE_CLASS =
  "inline-flex items-center gap-1 rounded-lg border px-2.5 py-0.5 text-xs sm:text-sm font-black tabular-nums shrink-0 transition-colors";
const BADGE_PAUSED_CLASS = `${BADGE_BASE_CLASS} border-amber-400/50 bg-amber-500/20 text-amber-100`;
const BADGE_RUNNING_CLASS = `${BADGE_BASE_CLASS} border-indigo-400/45 bg-slate-900/75 text-white`;
const BADGE_URGENT_CLASS = `${BADGE_BASE_CLASS} border-rose-400/70 bg-rose-500/30 text-white`;

const POLL_INTERVAL_MS = 200;

function toWholeSeconds(remainingMs: number): number {
  return Math.max(0, Math.ceil(remainingMs / 1000));
}

function resolveVisualState(state: ActiveRoundTimerState | null): ModalTimerVisualState {
  if (state?.phase !== "input" || state.isFinalizing) {
    return "ended";
  }
  if (state.isPaused) {
    return "paused";
  }
  const secs = toWholeSeconds(state.remainingMs);
  return secs <= 5 && secs > 0 ? "urgent" : "running";
}

export function createModalRoundTimerSubbar(
  source: ModalRoundTimerSource | undefined,
): ModalRoundTimerSubbar | null {
  const initialState = source?.getState() ?? null;
  if (initialState?.phase !== "input" || initialState.isFinalizing) {
    return null;
  }

  let disposed = false;
  let pollIntervalId: number | null = null;
  let lastVisualState: ModalTimerVisualState | null = null;
  let lastWholeSec = -1;

  const iconSlot = el("span", {
    className: "inline-flex items-center justify-center shrink-0",
    attrs: { "aria-hidden": "true" },
  });
  const labelEl = el("span", {
    id: "modal-round-timer-label",
    className: "leading-snug min-w-0",
  });
  const secondsEl = el("span", {
    id: "modal-round-timer-seconds",
    className: "tabular-nums",
  });
  const badgeEl = el(
    "span",
    {
      id: "modal-round-timer-badge",
      className: BADGE_RUNNING_CLASS,
    },
    icon(Clock, "w-3.5 h-3.5 shrink-0 opacity-90"),
    secondsEl,
    el("span", {
      className: "text-[11px] font-bold opacity-85",
      text: t("modals.timer.secShort"),
    }),
  );

  const stripEl = el(
    "div",
    {
      id: "modal-round-timer-strip",
      className: STRIP_RUNNING_CLASS,
      attrs: { "aria-live": "off" },
    },
    el("div", { className: "flex items-center gap-2 min-w-0" }, iconSlot, labelEl),
    badgeEl,
  );

  const stopPolling = (): void => {
    if (pollIntervalId !== null) {
      window.clearInterval(pollIntervalId);
      pollIntervalId = null;
    }
  };

  const renderState = (state: ActiveRoundTimerState | null): void => {
    if (disposed) return;
    const visualState = resolveVisualState(state);
    const secs = state && visualState !== "ended" ? toWholeSeconds(state.remainingMs) : 0;

    if (visualState !== lastVisualState) {
      lastVisualState = visualState;
      stripEl.dataset.timerState = visualState;

      if (visualState === "paused") {
        stripEl.className = STRIP_PAUSED_CLASS;
        badgeEl.className = BADGE_PAUSED_CLASS;
        badgeEl.hidden = false;
        iconSlot.replaceChildren(icon(Pause, "w-4 h-4 text-amber-300"));
        labelEl.textContent = t("modals.timer.pausedLabel");
      } else if (visualState === "urgent") {
        stripEl.className = STRIP_URGENT_CLASS;
        badgeEl.className = BADGE_URGENT_CLASS;
        badgeEl.hidden = false;
        iconSlot.replaceChildren(icon(TriangleAlert, "w-4 h-4 text-rose-300"));
        labelEl.textContent = t("modals.timer.runningWarning");
      } else if (visualState === "running") {
        stripEl.className = STRIP_RUNNING_CLASS;
        badgeEl.className = BADGE_RUNNING_CLASS;
        badgeEl.hidden = false;
        iconSlot.replaceChildren(icon(TriangleAlert, "w-4 h-4 text-amber-300"));
        labelEl.textContent = t("modals.timer.runningWarning");
      } else {
        stripEl.className = STRIP_ENDED_CLASS;
        badgeEl.hidden = true;
        iconSlot.replaceChildren(icon(Clock, "w-4 h-4 text-slate-300"));
        labelEl.textContent = t("modals.timer.endedLabel");
        stopPolling();
      }
    }

    if (visualState !== "ended" && secs !== lastWholeSec) {
      lastWholeSec = secs;
      secondsEl.textContent = String(secs);
    }
  };

  renderState(initialState);

  const isFrozenSoloPause =
    initialState.isSoloSession && !initialState.isDailyChallenge && initialState.isPaused;
  if (!isFrozenSoloPause && source) {
    pollIntervalId = window.setInterval(() => {
      if (disposed) {
        stopPolling();
        return;
      }
      renderState(source.getState());
    }, POLL_INTERVAL_MS);
  }

  return {
    element: stripEl,
    announceAutoPauseIfNeeded: () => {
      if (disposed || !source?.announceAutoPause || !initialState.isPaused) return;
      announcePolite(
        t("modals.timer.pausedSr", { secs: toWholeSeconds(initialState.remainingMs) }),
      );
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      stopPolling();
    },
  };
}
