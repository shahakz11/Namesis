/**
 * Pure, zero-gameplay-dependency calendar, timezone, and countdown helpers
 * for Daily Challenge date keys (`YYYY-MM-DD`).
 */

import { type CountryCode, DEFAULT_COUNTRY_CODE, type UiLocale } from "@/types";

const DAILY_TIMEZONE = "Asia/Jerusalem";
const DAILY_TIMEZONES: Readonly<Record<CountryCode, string>> = Object.freeze({
  IL: "Asia/Jerusalem",
  US: "America/New_York",
});
const DAILY_TIMEZONE_LABELS: Readonly<Record<CountryCode, Readonly<Record<UiLocale, string>>>> =
  Object.freeze({
    IL: Object.freeze({
      he: "שעון ישראל",
      en: "Israel Time (IST)",
    }),
    US: Object.freeze({
      he: "שעון החוף המזרחי (ארה״ב)",
      en: "ET (US Eastern)",
    }),
  });
export const DAILY_LAUNCH_DATE_KEY = "2026-01-01";
export const DAILY_ROUNDS_COUNT = 5 as const;

const MS_PER_DAY = 86_400_000;
const DATE_KEY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

const dateFormattersByTimezone = new Map<string, Intl.DateTimeFormat>();

function getDateFormatterForCountry(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): Intl.DateTimeFormat {
  const timeZone = getDailyTimezone(country);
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
  return formatter;
}

/**
 * Returns the IANA timezone used for daily puzzle rollovers in the given country.
 */
export function getDailyTimezone(country: CountryCode = DEFAULT_COUNTRY_CODE): string {
  return DAILY_TIMEZONES[country] ?? DAILY_TIMEZONE;
}

/**
 * Returns the human-readable reset timezone label for the given country and UI locale.
 * When `locale` is omitted, preserves country-default labels (`"he"` for `IL`, `"en"` for `US`).
 */
export function getDailyTimezoneLabel(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  locale?: UiLocale,
): string {
  const countryLabels = DAILY_TIMEZONE_LABELS[country] ?? DAILY_TIMEZONE_LABELS.IL;
  const resolvedLocale: UiLocale = locale ?? (country === "US" ? "en" : "he");
  return countryLabels[resolvedLocale] ?? countryLabels.he;
}

const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

/**
 * Validates that a string is a strict `YYYY-MM-DD` calendar date key.
 */
export function isValidDailyDateKey(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 10) return false;
  if (value.charCodeAt(4) !== 45 || value.charCodeAt(7) !== 45) return false;

  const y0 = value.charCodeAt(0) - 48;
  const y1 = value.charCodeAt(1) - 48;
  const y2 = value.charCodeAt(2) - 48;
  const y3 = value.charCodeAt(3) - 48;
  const m0 = value.charCodeAt(5) - 48;
  const m1 = value.charCodeAt(6) - 48;
  const d0 = value.charCodeAt(8) - 48;
  const d1 = value.charCodeAt(9) - 48;

  if (
    (y0 | y1 | y2 | y3 | m0 | m1 | d0 | d1) < 0 ||
    y0 > 9 ||
    y1 > 9 ||
    y2 > 9 ||
    y3 > 9 ||
    m0 > 9 ||
    m1 > 9 ||
    d0 > 9 ||
    d1 > 9
  ) {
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
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  return Date.UTC(year, month - 1, day);
}

function formatUtcMsToDateKey(utcMs: number): string {
  const dt = new Date(utcMs);
  const year = String(dt.getUTCFullYear()).padStart(4, "0");
  const month = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const day = String(dt.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

const LAUNCH_EPOCH_UTC_MS = parseDateKeyToUtcMs(DAILY_LAUNCH_DATE_KEY);

/**
 * Computes the `YYYY-MM-DD` calendar date key in the country's daily timezone.
 */
export function getDailyDateKey(
  now: Date | number = new Date(),
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): string {
  const date = typeof now === "number" ? new Date(now) : now;
  const parts = getDateFormatterForCountry(country).formatToParts(date);
  let year = "";
  let month = "";
  let day = "";
  for (const part of parts) {
    if (part.type === "year") year = part.value;
    else if (part.type === "month") month = part.value;
    else if (part.type === "day") day = part.value;
  }
  return `${year}-${month}-${day}`;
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
 * Uses binary search across a 26-hour window so DST spring-forward/fall-back days stay exact.
 */
export function getMsUntilNextDailyReset(
  now: Date | number = new Date(),
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): number {
  const nowMs = typeof now === "number" ? now : now.getTime();
  const todayKey = getDailyDateKey(nowMs, country);
  let low = nowMs;
  let high = nowMs + 26 * 3_600_000;

  while (high - low > 1_000) {
    const mid = Math.floor((low + high) / 2);
    if (getDailyDateKey(mid, country) === todayKey) {
      low = mid;
    } else {
      high = mid;
    }
  }

  return Math.max(0, high - nowMs);
}

/**
 * Formats milliseconds as a zero-padded `HH:MM:SS` countdown string.
 */
export function formatDailyCountdown(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1_000));
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}
