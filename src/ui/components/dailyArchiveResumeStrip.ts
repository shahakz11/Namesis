/**
 * Deferred Home Daily card strip for resuming a paused archive Daily Challenge
 * (when a checkpoint exists for a past dateKey, even if today's Daily is complete).
 */

import { Clock, RotateCcw } from "lucide";
import { getCountryDescriptor } from "@/data/countryRegistry";
import type { DailyRoundOutcome } from "@/engine/dailyRarity";
import { getLocale, type TranslationKey, t } from "@/i18n";
import type { GameCountry, RoomState } from "@/types";
import {
  decorativeSeparator,
  el,
  formatNumber,
  icon,
  renderCountryLabel,
  transferFocusIfContained,
} from "../dom";

export interface HomeSoloCheckpointInfo {
  country: GameCountry;
  phase: RoomState["phase"];
  round: number;
  roundsCount: number;
  score: number;
  roundRemainingMs: number;
}

interface SoloResumeStripOptions {
  soloCheckpointInfo: HomeSoloCheckpointInfo;
  getFocusFallbacks: () => ReadonlyArray<HTMLElement | null>;
  onResume?: () => void;
  onDiscard?: () => void;
}

function getArchivePauseStatusKey(phase?: RoomState["phase"]): TranslationKey {
  switch (phase) {
    case "countdown":
      return "home.checkpointPausedCountdown";
    case "finalizing":
      return "home.checkpointPausedFinalizing";
    case "results":
      return "home.checkpointPausedResults";
    default:
      return "home.dailyTimerPaused";
  }
}

export interface HomeArchiveDailyInProgressInfo {
  dateKey: string;
  puzzleNumber: number;
  round: number;
  roundsCount: number;
  score: number;
  completedOutcomes: readonly DailyRoundOutcome[];
  roundRemainingMs: number;
  phase?: RoomState["phase"];
}

interface DailyArchiveResumeStripOptions {
  archiveInProgress: HomeArchiveDailyInProgressInfo;
  getFocusFallbacks: () => ReadonlyArray<HTMLElement | null>;
  onResume?: (dateKey: string) => void;
  onDiscard?: () => void;
}

const OUTCOME_SQUARE_CLASS: Record<DailyRoundOutcome, string> = {
  legendary: "bg-violet-400 shadow-[0_0_8px_rgba(167,139,250,0.45)]",
  very_rare: "bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.45)]",
  rare: "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.45)]",
  familiar: "bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.45)]",
  mainstream: "bg-slate-200 shadow-[0_0_8px_rgba(226,232,240,0.35)]",
  miss: "bg-slate-700 border border-slate-500/60",
};

export function createDailyArchiveResumeStrip(
  options: DailyArchiveResumeStripOptions,
): HTMLElement {
  const { archiveInProgress } = options;
  const archiveSquares = Array.from({ length: archiveInProgress.roundsCount }, (_, idx) => {
    const outcome = archiveInProgress.completedOutcomes[idx];
    return el("span", {
      className: outcome
        ? `w-2.5 h-2.5 rounded-[3px] ${OUTCOME_SQUARE_CLASS[outcome]}`
        : "w-2.5 h-2.5 rounded-[3px] border border-white/25 bg-white/5",
      dataset: { roundSquareState: outcome ?? "remaining" },
    });
  });

  const stripEl = el(
    "div",
    {
      id: "home-daily-archive-resume-strip",
      className:
        "rounded-2xl bg-slate-950/60 border border-amber-400/35 px-3.5 py-3 flex flex-col gap-2.5",
      dataset: {
        archiveDateKey: archiveInProgress.dateKey,
        archivePuzzleNumber: String(archiveInProgress.puzzleNumber),
      },
    },
    el(
      "div",
      { className: "flex flex-wrap items-center justify-between gap-2" },
      el(
        "div",
        { className: "flex items-center gap-2 min-w-0 flex-wrap" },
        el("span", {
          id: "home-daily-archive-resume-heading",
          className: "text-xs font-extrabold text-amber-200",
          text: t("home.dailyArchiveResumeHeading", {
            number: archiveInProgress.puzzleNumber,
          }),
        }),
        el("span", {
          id: "home-daily-archive-round-badge",
          className:
            "inline-flex items-center px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/35 text-amber-200 text-[11px] font-bold tabular-nums shrink-0",
          text: t("home.dailyRoundBadge", {
            round: archiveInProgress.round,
            total: archiveInProgress.roundsCount,
          }),
        }),
      ),
      el(
        "div",
        { className: "flex items-center gap-1.5 text-xs shrink-0 flex-wrap" },
        el(
          "div",
          {
            id: "home-daily-archive-progress-squares",
            className: "flex items-center gap-1",
            attrs: {
              role: "img",
              dir: "ltr",
              "aria-label": t("home.dailyProgressAria", {
                completed: archiveInProgress.completedOutcomes.length,
                total: archiveInProgress.roundsCount,
              }),
            },
          },
          ...archiveSquares,
        ),
        el("span", {
          id: "home-daily-archive-score",
          className: "font-black text-amber-300 tabular-nums",
          text: t("count.points", { score: formatNumber(archiveInProgress.score) }),
        }),
        decorativeSeparator(""),
        el(
          "span",
          {
            className: "inline-flex items-center gap-1 text-[11px] font-medium text-slate-300",
          },
          icon(Clock, "w-3 h-3 text-slate-400 shrink-0"),
          el("span", {
            id: "home-daily-archive-paused-label",
            text: t(getArchivePauseStatusKey(archiveInProgress.phase)),
          }),
        ),
      ),
    ),
    el(
      "div",
      { className: "flex items-center gap-2" },
      el(
        "button",
        {
          id: "btn-resume-archive-daily",
          className:
            "flex-1 min-h-[44px] rounded-xl bg-emerald-400 hover:bg-emerald-300 text-slate-950 font-black text-xs sm:text-sm px-3.5 inline-flex items-center justify-center gap-1.5 transition",
          attrs: { type: "button" },
          on: {
            click: () => {
              options.onResume?.(archiveInProgress.dateKey);
            },
          },
        },
        icon(RotateCcw, "w-4 h-4 shrink-0"),
        el("span", { text: t("home.dailyArchiveResumeBtn") }),
      ),
      el(
        "button",
        {
          id: "btn-discard-archive-daily-checkpoint",
          className:
            "min-h-[44px] px-3.5 rounded-xl bg-slate-900/80 hover:bg-slate-800 border border-white/15 text-slate-200 hover:text-white text-xs font-bold inline-flex items-center justify-center transition",
          attrs: {
            type: "button",
            "aria-label": t("home.dailyDiscardBtn"),
          },
          on: {
            click: () => {
              transferFocusIfContained(stripEl, ...options.getFocusFallbacks());
              options.onDiscard?.();
            },
          },
        },
        el("span", { text: t("home.soloDiscardBtn") }),
      ),
    ),
  );

  return stripEl;
}

export function createSoloResumeStrip(options: SoloResumeStripOptions): HTMLElement {
  const { soloCheckpointInfo } = options;
  const stripEl = el(
    "div",
    {
      id: "home-solo-resume-strip",
      className:
        "rounded-2xl bg-slate-950/55 border border-fuchsia-400/35 px-3.5 py-3 flex flex-col gap-2.5",
      dataset: {
        soloCountry: soloCheckpointInfo.country,
        soloPhase: soloCheckpointInfo.phase,
      },
    },
    el(
      "div",
      { className: "flex flex-wrap items-center justify-between gap-2" },
      el(
        "div",
        { className: "flex items-center gap-1.5 min-w-0 flex-wrap" },
        el("span", {
          className: "text-xs font-extrabold text-fuchsia-200",
          text: t("home.soloResumeHeading"),
        }),
        el(
          "span",
          {
            id: "home-solo-resume-country-badge",
            className:
              "inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white/5 border border-white/15 text-slate-200 text-[11px] font-bold shrink-0",
          },
          renderCountryLabel({
            flag: getCountryDescriptor(soloCheckpointInfo.country).ui.flag,
            shortLabel: getCountryDescriptor(soloCheckpointInfo.country).ui.copy[getLocale()].short,
          }),
        ),
        el("span", {
          id: "home-solo-resume-round",
          className:
            "inline-flex items-center px-2 py-0.5 rounded-full bg-fuchsia-500/15 border border-fuchsia-400/35 text-fuchsia-200 text-[11px] font-bold tabular-nums shrink-0",
          text: t("home.dailyRoundBadge", {
            round: soloCheckpointInfo.round,
            total: soloCheckpointInfo.roundsCount,
          }),
        }),
      ),
      el(
        "div",
        { className: "flex items-center gap-1.5 text-xs shrink-0" },
        el("span", {
          id: "home-solo-resume-score",
          className: "font-black text-amber-300 tabular-nums",
          text: t("count.points", { score: formatNumber(soloCheckpointInfo.score) }),
        }),
        decorativeSeparator(""),
        el(
          "span",
          {
            className: "inline-flex items-center gap-1 text-[11px] font-medium text-slate-300",
          },
          icon(Clock, "w-3 h-3 text-slate-400 shrink-0"),
          el("span", {
            id: "home-solo-paused-label",
            text: t(getArchivePauseStatusKey(soloCheckpointInfo.phase)),
          }),
        ),
      ),
    ),
    el(
      "div",
      { className: "flex items-center gap-2" },
      el(
        "button",
        {
          id: "btn-resume-solo",
          className:
            "flex-1 min-h-[44px] rounded-xl bg-emerald-400 hover:bg-emerald-300 text-slate-950 font-black text-xs sm:text-sm px-3.5 inline-flex items-center justify-center gap-1.5 transition",
          attrs: { type: "button" },
          on: {
            click: () => {
              options.onResume?.();
            },
          },
        },
        icon(RotateCcw, "w-4 h-4 shrink-0"),
        el("span", { text: t("home.soloResumeBtn") }),
      ),
      el(
        "button",
        {
          id: "btn-discard-solo-checkpoint",
          className:
            "min-h-[44px] px-3.5 rounded-xl bg-slate-900/80 hover:bg-slate-800 border border-white/15 text-slate-200 hover:text-white text-xs font-bold inline-flex items-center justify-center transition",
          attrs: {
            type: "button",
            "aria-label": t("home.soloDiscardAria"),
          },
          on: {
            click: () => {
              transferFocusIfContained(stripEl, ...options.getFocusFallbacks());
              options.onDiscard?.();
            },
          },
        },
        el("span", { text: t("home.soloDiscardBtn") }),
      ),
    ),
  );
  return stripEl;
}
