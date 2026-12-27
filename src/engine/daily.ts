/**
 * Deterministic client-side Daily Challenge engine.
 *
 * - Uses `Asia/Jerusalem` calendar dates (`YYYY-MM-DD`) via `Intl.DateTimeFormat`.
 * - Seeds a pure Mulberry32 PRNG from the date key so every player on the same
 *   Israeli calendar date gets the exact same 5 non-repeating constraints.
 * - Zero network requests, zero backend dependencies.
 */

import { type ConstraintId, type CountryCode, DEFAULT_COUNTRY_CODE } from "@/types";
import { selectNextConstraint } from "./constraints";
import { createRoomState } from "./room";

export const DAILY_TIMEZONE = "Asia/Jerusalem";
export const DAILY_LAUNCH_DATE_KEY = "2026-01-01";
export const DAILY_ROUNDS_COUNT = 5 as const;

const MS_PER_DAY = 86_400_000;
const DATE_KEY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

const jerusalemDateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: DAILY_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/**
 * Validates that a string is a strict `YYYY-MM-DD` calendar date key.
 */
export function isValidDailyDateKey(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = DATE_KEY_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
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
 * Computes the `YYYY-MM-DD` calendar date key in the `Asia/Jerusalem` timezone.
 */
export function getDailyDateKey(now: Date | number = new Date()): string {
  const date = typeof now === "number" ? new Date(now) : now;
  const parts = jerusalemDateFormatter.formatToParts(date);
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
 * Computes exact milliseconds remaining until the next `00:00:00` midnight in `Asia/Jerusalem`.
 * Uses binary search across a 26-hour window so DST spring-forward/fall-back days stay exact.
 */
export function getMsUntilNextDailyReset(now: Date | number = new Date()): number {
  const nowMs = typeof now === "number" ? now : now.getTime();
  const todayKey = getDailyDateKey(nowMs);
  let low = nowMs;
  let high = nowMs + 26 * 3_600_000;

  while (high - low > 1_000) {
    const mid = Math.floor((low + high) / 2);
    if (getDailyDateKey(mid) === todayKey) {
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

/**
 * Hashes a daily date key into an unsigned 32-bit integer seed (FNV-1a).
 */
export function hashDailySeed(dateKey: string): number {
  const input = `namesis-daily:${dateKey}`;
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Pure client-side Mulberry32 PRNG returning deterministic floats in `[0, 1)`.
 */
export function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Creates a deterministic PRNG seeded from an `Asia/Jerusalem` `YYYY-MM-DD` date key.
 */
export function createDailyRng(dateKey: string): () => number {
  return createMulberry32(hashDailySeed(dateKey));
}

/**
 * Generates the exact 5 deterministic, non-repeating round constraints for a given `YYYY-MM-DD` date key.
 * Round 1 is the classic warm-up (`none`), followed by 4 unique constraints chosen via `selectNextConstraint`.
 */
export function generateDailyConstraints(
  dateKey: string,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): readonly ConstraintId[] {
  const rng = createDailyRng(dateKey);
  const room = createRoomState("DAILY", {
    country,
    roundsCount: DAILY_ROUNDS_COUNT,
    constraintMode: "classic",
  });
  const sequence: ConstraintId[] = [];

  for (let roundNum = 1; roundNum <= DAILY_ROUNDS_COUNT; roundNum += 1) {
    const next = selectNextConstraint(room, roundNum, rng, country);
    sequence.push(next);
    if (next !== "none" && !room.usedConstraints.includes(next)) {
      room.usedConstraints = [...room.usedConstraints, next];
    }
  }

  return sequence;
}
