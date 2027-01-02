/**
 * Pure formatting, date-shifting, and metadata helpers shared across the
 * Daily Hub modal panels. Kept as a leaf module with zero sibling imports.
 */

import type { DailyRoundOutcome } from "@/engine/dailyRarity";
import type { TranslationKey } from "@/i18n";
import type { UiLocale } from "@/types";
import { appendChildren, type DomChild, decorativeSeparator } from "../../dom";

export interface ArchiveInProgressInfo {
  dateKey: string | null;
  round: number;
  roundsCount: number;
  score: number;
  puzzleNumber: number;
}

export const DAILY_RARITY_ROWS: ReadonlyArray<{
  key: DailyRoundOutcome;
  labelKey: TranslationKey;
  labelClass: string;
  barClass: string;
}> = [
  {
    key: "legendary",
    labelKey: "modals.daily.tierLegendary",
    labelClass: "text-violet-300",
    barClass: "bg-gradient-to-l from-violet-400 to-purple-500",
  },
  {
    key: "very_rare",
    labelKey: "modals.daily.tierVeryRare",
    labelClass: "text-amber-300",
    barClass: "bg-gradient-to-l from-amber-400 to-yellow-500",
  },
  {
    key: "rare",
    labelKey: "modals.daily.tierRare",
    labelClass: "text-emerald-300",
    barClass: "bg-gradient-to-l from-emerald-400 to-teal-500",
  },
  {
    key: "familiar",
    labelKey: "modals.daily.tierFamiliar",
    labelClass: "text-sky-300",
    barClass: "bg-gradient-to-l from-sky-400 to-blue-500",
  },
  {
    key: "mainstream",
    labelKey: "modals.daily.tierCommon",
    labelClass: "text-slate-300",
    barClass: "bg-slate-400",
  },
  {
    key: "miss",
    labelKey: "modals.daily.tierMiss",
    labelClass: "text-rose-300",
    barClass: "bg-rose-400/90",
  },
];

export const ARCHIVE_WEEKDAY_KEYS: readonly TranslationKey[] = [
  "modals.daily.weekdaySun",
  "modals.daily.weekdayMon",
  "modals.daily.weekdayTue",
  "modals.daily.weekdayWed",
  "modals.daily.weekdayThu",
  "modals.daily.weekdayFri",
  "modals.daily.weekdaySat",
];

type ArchiveDateFormatKind = "month" | "date";

const archiveDateFormatters = new Map<string, Intl.DateTimeFormat>();

function getArchiveDateFormatter(
  locale: UiLocale,
  kind: ArchiveDateFormatKind,
): Intl.DateTimeFormat {
  const intlLocale = locale === "he" ? "he-IL" : "en-US";
  const cacheKey = `${intlLocale}:${kind}`;
  let formatter = archiveDateFormatters.get(cacheKey);
  if (!formatter) {
    formatter =
      kind === "month"
        ? new Intl.DateTimeFormat(intlLocale, {
            month: "long",
            year: "numeric",
            timeZone: "UTC",
          })
        : new Intl.DateTimeFormat(intlLocale, {
            month: "short",
            day: "numeric",
            year: "numeric",
            timeZone: "UTC",
          });
    archiveDateFormatters.set(cacheKey, formatter);
  }
  return formatter;
}

export function resetArchiveDateFormatterCacheForTests(): void {
  archiveDateFormatters.clear();
}

export function formatArchiveMonthLabel(year: number, month: number, locale: UiLocale): string {
  return getArchiveDateFormatter(locale, "month").format(new Date(Date.UTC(year, month - 1, 1)));
}

export function formatArchiveDateLabel(dateKey: string, locale: UiLocale): string {
  const parts = dateKey.split("-");
  if (parts.length !== 3) return dateKey;
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return dateKey;
  }
  return getArchiveDateFormatter(locale, "date").format(new Date(Date.UTC(year, month - 1, day)));
}

export function shiftDateKeyByDays(dateKey: string, deltaDays: number): string {
  const parts = dateKey.split("-");
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  const dt = new Date(Date.UTC(year, month - 1, day + deltaDays));
  const y = String(dt.getUTCFullYear()).padStart(4, "0");
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function setFooterHint(target: HTMLElement, text: string): void {
  const parts = text.split(" • ");
  if (parts.length <= 1) {
    target.textContent = text;
    return;
  }
  const children: DomChild[] = [];
  parts.forEach((part, idx) => {
    if (idx > 0) {
      children.push(" ", decorativeSeparator(""), " ");
    }
    children.push(part);
  });
  target.replaceChildren();
  appendChildren(target, children);
}
