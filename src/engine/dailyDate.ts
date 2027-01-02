/**
 * Pure, zero-gameplay-dependency calendar, timezone, and countdown helpers
 * for Daily Challenge date keys (`YYYY-MM-DD`).
 */

import { type CountryCode, DEFAULT_COUNTRY_CODE, type UiLocale } from "@/types";
import {
  getDailyTimezoneForGameCountry,
  getDailyTimezoneLabelsForGameCountry,
  getDefaultLocaleForGameCountry,
} from "../../shared/countries";

export const DAILY_LAUNCH_DATE_KEY = "2026-01-01";
export const DAILY_ROUNDS_COUNT = 5 as const;

const MS_PER_DAY = 86_400_000;
const DATE_KEY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

interface CachedDailyWindow {
  dateKey: string;
  startMs: number;
  endMs: number;
}

const dateFormattersByTimezone = new Map<string, Intl.DateTimeFormat>();
const dailyWindowByTimezone = new Map<string, CachedDailyWindow>();

function formatDateKey(ms: number, formatter: Intl.DateTimeFormat): string {
  let year = "";
  let month = "";
  let day = "";
  for (const part of formatter.formatToParts(new Date(ms))) {
    if (part.type === "year") year = part.value;
    else if (part.type === "month") month = part.value;
    else if (part.type === "day") day = part.value;
  }
  return `${year}-${month}-${day}`;
}

function resolveDailyWindow(nowMs: number, country: CountryCode): CachedDailyWindow {
  const timeZone = getDailyTimezone(country);
  const cached = dailyWindowByTimezone.get(timeZone);
  if (cached && nowMs >= cached.startMs && nowMs < cached.endMs) {
    return cached;
  }

  let formatter = dateFormattersByTimezone.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    dateFormattersByTimezone.set(timeZone, formatter);
  }
  const base = Math.floor(nowMs);
  const dateKey = formatDateKey(base, formatter);
  const findBoundary = (low: number, high: number, isEnd: boolean): number => {
    while (high - low > 1) {
      const mid = Math.floor((low + high) / 2);
      if ((formatDateKey(mid, formatter) === dateKey) === isEnd) low = mid;
      else high = mid;
    }
    return high;
  };
  const span = 26 * 3_600_000;
  const window: CachedDailyWindow = {
    dateKey,
    startMs: findBoundary(base - span, base, false),
    endMs: findBoundary(base, base + span, true),
  };
  dailyWindowByTimezone.set(timeZone, window);
  return window;
}

/**
 * Returns the IANA timezone used for daily puzzle rollovers in the given country.
 */
export function getDailyTimezone(country: CountryCode = DEFAULT_COUNTRY_CODE): string {
  return getDailyTimezoneForGameCountry(country);
}

/**
 * Returns the human-readable reset timezone label for the given country and UI locale.
 * When `locale` is omitted, preserves country-default labels (`"he"` for `IL`, `"en"` for `US`).
 */
export function getDailyTimezoneLabel(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  locale?: UiLocale,
): string {
  const countryLabels = getDailyTimezoneLabelsForGameCountry(country);
  const resolvedLocale: UiLocale = locale ?? getDefaultLocaleForGameCountry(country);
  return countryLabels[resolvedLocale] ?? countryLabels.he;
}

const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

/**
 * Validates that a string is a strict `YYYY-MM-DD` calendar date key.
 */
export function isValidDailyDateKey(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 10) return false;
  if (value.charCodeAt(4) !== 45 || value.charCodeAt(7) !== 45) return false;

  const c = (i: number): number => value.charCodeAt(i) - 48;
  const y0 = c(0);
  const y1 = c(1);
  const y2 = c(2);
  const y3 = c(3);
  const m0 = c(5);
  const m1 = c(6);
  const d0 = c(8);
  const d1 = c(9);

  if ((y0 | y1 | y2 | y3 | m0 | m1 | d0 | d1) < 0 || Math.max(y0, y1, y2, y3, m0, m1, d0, d1) > 9) {
    return false;
  }

  const year = y0 * 1000 + y1 * 100 + y2 * 10 + y3;
  // Preserve historical Date.UTC(year, ...) behavior where years 0000-0099 map to 1900-1999.
  if (year < 100) return false;

  const month = m0 * 10 + m1;
  if (month < 1 || month > 12) return false;

  const day = d0 * 10 + d1;
  if (day < 1) return false;

  let maxDay: number = DAYS_IN_MONTH[month] ?? 0;
  if (month === 2 && year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)) {
    maxDay = 29;
  }
  return day <= maxDay;
}

type DailyDateValidationStatus = "valid" | "malformed" | "pre_launch" | "future";

/**
 * Validates whether a daily date key is strictly well-formed and within the playable
 * `[DAILY_LAUNCH_DATE_KEY, getDailyDateKey(now, country)]` inclusive range.
 */
export function validateDailyDateKey(
  dateKey: unknown,
  now: Date | number = new Date(),
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): DailyDateValidationStatus {
  if (!isValidDailyDateKey(dateKey)) {
    return "malformed";
  }
  if (dateKey < DAILY_LAUNCH_DATE_KEY) {
    return "pre_launch";
  }
  const todayDateKey = getDailyDateKey(now, country);
  if (dateKey > todayDateKey) {
    return "future";
  }
  return "valid";
}

/**
 * Type-guard convenience helper returning `true` iff `dateKey` is valid and playable for `country` at `now`.
 */
export function isPlayableDailyDateKey(
  dateKey: unknown,
  now: Date | number = new Date(),
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): dateKey is string {
  return validateDailyDateKey(dateKey, now, country) === "valid";
}

function parseDateKeyToUtcMs(dateKey: string): number {
  const match = DATE_KEY_PATTERN.exec(dateKey);
  if (!match) {
    throw new Error(`Invalid daily date key: ${dateKey}`);
  }
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

function formatUtcMsToDateKey(utcMs: number): string {
  return new Date(utcMs).toISOString().slice(0, 10);
}

const LAUNCH_EPOCH_UTC_MS = parseDateKeyToUtcMs(DAILY_LAUNCH_DATE_KEY);

/**
 * Computes the `YYYY-MM-DD` calendar date key in the country's daily timezone.
 */
export function getDailyDateKey(
  now: Date | number = new Date(),
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): string {
  const nowMs = typeof now === "number" ? now : now.getTime();
  return resolveDailyWindow(nowMs, country).dateKey;
}

/**
 * Computes the 1-indexed daily puzzle number (`#N`) from `DAILY_LAUNCH_DATE_KEY`.
 * Clamps to at least `1` if the clock precedes the launch epoch.
 */
export function getDailyPuzzleNumber(dateKey: string): number {
  if (!isValidDailyDateKey(dateKey)) {
    return 1;
  }
  const diffDays = Math.floor((parseDateKeyToUtcMs(dateKey) - LAUNCH_EPOCH_UTC_MS) / MS_PER_DAY);
  return Math.max(1, diffDays + 1);
}

/**
 * Returns the calendar date key (`YYYY-MM-DD`) immediately preceding `dateKey`.
 */
export function getPreviousDateKey(dateKey: string): string {
  return formatUtcMsToDateKey(parseDateKeyToUtcMs(dateKey) - MS_PER_DAY);
}

/**
 * Returns the calendar date key (`YYYY-MM-DD`) immediately following `dateKey`.
 */
export function getNextDateKey(dateKey: string): string {
  return formatUtcMsToDateKey(parseDateKeyToUtcMs(dateKey) + MS_PER_DAY);
}

/**
 * Computes exact milliseconds remaining until the next `00:00:00` midnight in the country's timezone.
 * Resolves and caches the local `[startMs, endMs)` day window per timezone so steady-state ticks
 * avoid repeated `Intl.DateTimeFormat.formatToParts()` calls while keeping DST days exact.
 */
export function getMsUntilNextDailyReset(
  now: Date | number = new Date(),
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): number {
  const nowMs = typeof now === "number" ? now : now.getTime();
  const window = resolveDailyWindow(nowMs, country);
  return Math.max(0, window.endMs - nowMs);
}

/**
 * Formats milliseconds as a zero-padded `HH:MM:SS` countdown string.
 */
export function formatDailyCountdown(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1_000));
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${pad(Math.floor(totalSeconds / 3_600))}:${pad(Math.floor((totalSeconds % 3_600) / 60))}:${pad(totalSeconds % 60)}`;
}
