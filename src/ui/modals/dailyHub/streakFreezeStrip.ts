/**
 * Compact icy-blue Streak Freezes status strip shared by the Daily Hub Stats
 * and Archive panels, displaying stored freeze inventory and 7-day earning progress.
 */

import { Shield } from "lucide";
import { t } from "@/i18n";
import { MAX_STREAK_FREEZES, STREAK_FREEZE_EARN_DAYS } from "@/network/storage/dailyHistory";
import { decorativeSeparator, el, formatNumber, icon } from "../../dom";

export function createStreakFreezeStrip(params: {
  id: string;
  streakFreezes: number;
  streakFreezeProgress: number;
}): HTMLElement {
  const freezes = Math.max(0, Math.min(MAX_STREAK_FREEZES, Math.floor(params.streakFreezes)));
  const isMaxed = freezes >= MAX_STREAK_FREEZES;
  const progress = isMaxed
    ? STREAK_FREEZE_EARN_DAYS
    : Math.max(0, Math.min(STREAK_FREEZE_EARN_DAYS - 1, Math.floor(params.streakFreezeProgress)));
  const remaining = Math.max(0, STREAK_FREEZE_EARN_DAYS - progress);

  const progressText = isMaxed
    ? t("modals.daily.freezesMaxReady")
    : remaining === 1
      ? t("modals.daily.freezesOneDayToNext")
      : t("modals.daily.freezesDaysToNext", { count: formatNumber(remaining) });

  const segments = Array.from({ length: STREAK_FREEZE_EARN_DAYS }, (_, idx) =>
    el("span", {
      className:
        idx < progress
          ? "w-2.5 h-1.5 rounded-full bg-amber-400"
          : "w-2.5 h-1.5 rounded-full bg-white/15",
      dataset: { segmentFilled: idx < progress ? "true" : "false" },
    }),
  );

  return el(
    "div",
    {
      id: params.id,
      className:
        "px-3 py-2 rounded-xl bg-sky-500/15 border border-sky-400/40 flex flex-wrap items-center justify-between gap-2",
      dataset: {
        purpose: "streak-freezes-strip",
        streakFreezes: String(freezes),
        streakFreezeProgress: String(isMaxed ? 0 : progress),
      },
    },
    el(
      "div",
      { className: "flex items-center gap-1.5 min-w-0" },
      icon(Shield, "w-4 h-4 text-sky-300 shrink-0"),
      el(
        "span",
        { className: "text-[11px] font-semibold text-sky-200 leading-tight" },
        t("modals.daily.freezesTitle"),
        " ",
        decorativeSeparator("text-sky-300"),
        " ",
        el("span", {
          className: "text-sky-300 font-bold tabular-nums",
          text: t("modals.daily.freezesReady", {
            count: formatNumber(freezes),
            max: formatNumber(MAX_STREAK_FREEZES),
          }),
        }),
      ),
    ),
    el(
      "div",
      { className: "flex items-center gap-2 shrink-0" },
      el(
        "div",
        {
          className: "flex items-center gap-0.5",
          attrs: {
            role: "img",
            dir: "ltr",
            "aria-label": t("modals.daily.freezesProgressAria", {
              progress: formatNumber(isMaxed ? STREAK_FREEZE_EARN_DAYS : progress),
              total: formatNumber(STREAK_FREEZE_EARN_DAYS),
            }),
          },
        },
        ...segments,
      ),
      el("span", {
        className: "text-[10px] font-medium text-slate-300 tabular-nums whitespace-nowrap",
        text: progressText,
      }),
    ),
  );
}
