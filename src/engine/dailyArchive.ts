import {
  DAILY_LAUNCH_DATE_KEY,
  getDailyPuzzleNumber,
  getPreviousDateKey,
  isValidDailyDateKey,
} from "./dailyDate";

export const DAILY_ARCHIVE_WINDOW_DAYS = 30 as const;

const MONTH_KEY_PATTERN = /^(\d{4})-(\d{2})$/;

export interface DailyArchiveMonthBounds {
  minMonthKey: string;
  maxMonthKey: string;
}

export interface DailyArchiveCalendarDay {
  dateKey: string;
  dayOfMonth: number;
  puzzleNumber: number | null;
  inRange: boolean;
  isToday: boolean;
}

export interface DailyArchiveMonthGrid {
  monthKey: string;
  year: number;
  month: number;
  leadingBlankSlots: number;
  daysInMonth: number;
  days: DailyArchiveCalendarDay[];
  validDateKeys: string[];
  hasPrevMonth: boolean;
  hasNextMonth: boolean;
  prevMonthKey: string | null;
  nextMonthKey: string | null;
}

/**
 * Parses a strict `YYYY-MM` month key into `{ year, month }` (1-indexed month `1..12`),
 * or returns `null` if invalid.
 */
export function parseArchiveMonthKey(monthKey: unknown): { year: number; month: number } | null {
  if (typeof monthKey !== "string") return null;
  const match = MONTH_KEY_PATTERN.exec(monthKey);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    return null;
  }
  return { year, month };
}

/**
 * Formats a numeric `(year, month)` pair (`month` is 1..12) into a zero-padded `YYYY-MM` key.
 */
export function formatArchiveMonthKey(year: number, month: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;
}

/**
 * Extracts the `YYYY-MM` month key from a valid `YYYY-MM-DD` date key, or `null` if invalid.
 */
export function getMonthKeyFromDateKey(dateKey: string): string | null {
  if (!isValidDailyDateKey(dateKey)) return null;
  return dateKey.slice(0, 7);
}

/**
 * Shifts a valid `YYYY-MM` month key by `deltaMonths` (positive or negative) using UTC math.
 */
export function shiftArchiveMonthKey(monthKey: string, deltaMonths: number): string | null {
  const parsed = parseArchiveMonthKey(monthKey);
  if (!parsed || !Number.isFinite(deltaMonths)) return null;
  const dt = new Date(Date.UTC(parsed.year, parsed.month - 1 + Math.trunc(deltaMonths), 1));
  return formatArchiveMonthKey(dt.getUTCFullYear(), dt.getUTCMonth() + 1);
}

/**
 * Returns the inclusive `[minMonthKey, maxMonthKey]` bounds for the Daily Challenge archive,
 * starting at `DAILY_LAUNCH_DATE_KEY` (`2026-01-01`) through `todayDateKey`,
 * or `null` if `todayDateKey` is invalid or precedes launch.
 */
export function getDailyArchiveMonthBounds(todayDateKey: string): DailyArchiveMonthBounds | null {
  if (!isValidDailyDateKey(todayDateKey) || todayDateKey < DAILY_LAUNCH_DATE_KEY) {
    return null;
  }
  return {
    minMonthKey: DAILY_LAUNCH_DATE_KEY.slice(0, 7),
    maxMonthKey: todayDateKey.slice(0, 7),
  };
}

/**
 * Clamps a `YYYY-MM` month key inclusively between `DAILY_LAUNCH_DATE_KEY` and `todayDateKey`.
 */
export function clampArchiveMonthKey(monthKey: string, todayDateKey: string): string | null {
  const bounds = getDailyArchiveMonthBounds(todayDateKey);
  if (!bounds) return null;
  if (!parseArchiveMonthKey(monthKey)) return bounds.maxMonthKey;
  if (monthKey < bounds.minMonthKey) return bounds.minMonthKey;
  if (monthKey > bounds.maxMonthKey) return bounds.maxMonthKey;
  return monthKey;
}

/**
 * Returns all valid `YYYY-MM` archive month keys in descending order (most recent month first),
 * bounded inclusively between `DAILY_LAUNCH_DATE_KEY` and `todayDateKey`.
 */
export function getDailyArchiveMonthKeys(todayDateKey: string): string[] {
  const bounds = getDailyArchiveMonthBounds(todayDateKey);
  if (!bounds) return [];

  const keys: string[] = [];
  let cursor: string | null = bounds.maxMonthKey;
  while (cursor && cursor >= bounds.minMonthKey) {
    keys.push(cursor);
    cursor = shiftArchiveMonthKey(cursor, -1);
  }
  return keys;
}

/**
 * Builds the deterministic 7-column (Sunday–Saturday) monthly calendar grid for `monthKey`,
 * marking days outside `[DAILY_LAUNCH_DATE_KEY, todayDateKey]` as out-of-range (`inRange: false`).
 */
export function buildDailyArchiveMonthGrid(
  monthKey: string,
  todayDateKey: string,
): DailyArchiveMonthGrid | null {
  const bounds = getDailyArchiveMonthBounds(todayDateKey);
  if (!bounds) return null;

  const clampedMonthKey = clampArchiveMonthKey(monthKey, todayDateKey);
  if (!clampedMonthKey) return null;

  const parsed = parseArchiveMonthKey(clampedMonthKey);
  if (!parsed) return null;

  const { year, month } = parsed;
  const leadingBlankSlots = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const monthPrefix = formatArchiveMonthKey(year, month);

  const days: DailyArchiveCalendarDay[] = [];
  const validDateKeys: string[] = [];

  for (let dayOfMonth = 1; dayOfMonth <= daysInMonth; dayOfMonth += 1) {
    const dateKey = `${monthPrefix}-${String(dayOfMonth).padStart(2, "0")}`;
    const inRange = dateKey >= DAILY_LAUNCH_DATE_KEY && dateKey <= todayDateKey;
    if (inRange) {
      validDateKeys.push(dateKey);
    }
    days.push({
      dateKey,
      dayOfMonth,
      puzzleNumber: inRange ? getDailyPuzzleNumber(dateKey) : null,
      inRange,
      isToday: inRange && dateKey === todayDateKey,
    });
  }

  const hasPrevMonth = clampedMonthKey > bounds.minMonthKey;
  const hasNextMonth = clampedMonthKey < bounds.maxMonthKey;

  return {
    monthKey: clampedMonthKey,
    year,
    month,
    leadingBlankSlots,
    daysInMonth,
    days,
    validDateKeys,
    hasPrevMonth,
    hasNextMonth,
    prevMonthKey: hasPrevMonth ? shiftArchiveMonthKey(clampedMonthKey, -1) : null,
    nextMonthKey: hasNextMonth ? shiftArchiveMonthKey(clampedMonthKey, 1) : null,
  };
}

export type DailyCompletedDateKeys = ReadonlySet<string> | Readonly<Record<string, unknown>>;

export interface FindUnplayedDailyOptions {
  excludeDateKey?: string | null;
}

export interface FindRandomUnplayedDailyOptions extends FindUnplayedDailyOptions {
  random?: () => number;
}

export interface NearestUnplayedMonthResult {
  monthKey: string;
  dateKey: string;
}

function isDateKeyCompleted(completedDateKeys: DailyCompletedDateKeys, dateKey: string): boolean {
  if (completedDateKeys instanceof Set) {
    return completedDateKeys.has(dateKey);
  }
  return (
    Object.hasOwn(completedDateKeys, dateKey) &&
    Boolean((completedDateKeys as Record<string, unknown>)[dateKey])
  );
}

/**
 * Scans `[DAILY_LAUNCH_DATE_KEY, todayDateKey]` in reverse chronological order
 * and returns the most recent unplayed date key not present in `completedDateKeys`
 * (and not matching `options.excludeDateKey`), or `null` if all archive days are completed.
 */
export function findNextUnplayedDailyDateKey(
  todayDateKey: string,
  completedDateKeys: DailyCompletedDateKeys,
  options: FindUnplayedDailyOptions = {},
): string | null {
  if (!isValidDailyDateKey(todayDateKey) || todayDateKey < DAILY_LAUNCH_DATE_KEY) {
    return null;
  }

  const excludeDateKey = options.excludeDateKey ?? null;
  let cursor = todayDateKey;
  while (cursor >= DAILY_LAUNCH_DATE_KEY) {
    if (cursor !== excludeDateKey && !isDateKeyCompleted(completedDateKeys, cursor)) {
      return cursor;
    }
    if (cursor === DAILY_LAUNCH_DATE_KEY) {
      break;
    }
    cursor = getPreviousDateKey(cursor);
  }
  return null;
}

/**
 * Collects all unplayed archive date keys in `[DAILY_LAUNCH_DATE_KEY, todayDateKey]`
 * (in reverse chronological order, skipping `options.excludeDateKey`) and picks one
 * uniformly using `options.random` (defaults to `Math.random`), or returns `null`
 * when every archive day in the window is completed.
 */
export function findRandomUnplayedDailyDateKey(
  todayDateKey: string,
  completedDateKeys: DailyCompletedDateKeys,
  options: FindRandomUnplayedDailyOptions = {},
): string | null {
  if (!isValidDailyDateKey(todayDateKey) || todayDateKey < DAILY_LAUNCH_DATE_KEY) {
    return null;
  }

  const excludeDateKey = options.excludeDateKey ?? null;
  const unplayed: string[] = [];
  let cursor = todayDateKey;
  while (cursor >= DAILY_LAUNCH_DATE_KEY) {
    if (cursor !== excludeDateKey && !isDateKeyCompleted(completedDateKeys, cursor)) {
      unplayed.push(cursor);
    }
    if (cursor === DAILY_LAUNCH_DATE_KEY) {
      break;
    }
    cursor = getPreviousDateKey(cursor);
  }

  if (unplayed.length === 0) {
    return null;
  }

  const rng = options.random ?? Math.random;
  const raw = rng();
  const normalized = Number.isFinite(raw) ? Math.min(0.999999999999, Math.max(0, raw)) : 0;
  const index = Math.floor(normalized * unplayed.length);
  return unplayed[index] ?? unplayed[0] ?? null;
}

/**
 * Finds the nearest archive month to `activeMonthKey` that contains at least one unplayed
 * puzzle within `[DAILY_LAUNCH_DATE_KEY, todayDateKey]`, returning `{ monthKey, dateKey }`
 * where `dateKey` is the most recent unplayed puzzle in that month.
 * Ties in month distance prefer the more recent month. Returns `null` when all puzzles are completed.
 */
export function findNearestMonthWithUnplayedDaily(
  activeMonthKey: string,
  todayDateKey: string,
  completedDateKeys: DailyCompletedDateKeys,
  options: FindUnplayedDailyOptions = {},
): NearestUnplayedMonthResult | null {
  const clampedActive = clampArchiveMonthKey(activeMonthKey, todayDateKey);
  if (!clampedActive) return null;
  const activeParsed = parseArchiveMonthKey(clampedActive);
  if (!activeParsed) return null;

  const excludeDateKey = options.excludeDateKey ?? null;
  const newestUnplayedByMonth = new Map<string, string>();
  let cursor = todayDateKey;
  while (cursor >= DAILY_LAUNCH_DATE_KEY) {
    if (cursor !== excludeDateKey && !isDateKeyCompleted(completedDateKeys, cursor)) {
      const mk = cursor.slice(0, 7);
      if (!newestUnplayedByMonth.has(mk)) {
        newestUnplayedByMonth.set(mk, cursor);
      }
    }
    if (cursor === DAILY_LAUNCH_DATE_KEY) {
      break;
    }
    cursor = getPreviousDateKey(cursor);
  }

  if (newestUnplayedByMonth.size === 0) {
    return null;
  }

  const activeTotalMonths = activeParsed.year * 12 + activeParsed.month;
  let best: NearestUnplayedMonthResult | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const [monthKey, dateKey] of newestUnplayedByMonth) {
    const parsed = parseArchiveMonthKey(monthKey);
    if (!parsed) continue;
    const distance = Math.abs(parsed.year * 12 + parsed.month - activeTotalMonths);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = { monthKey, dateKey };
    }
  }

  return best;
}
