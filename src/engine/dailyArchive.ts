import { DAILY_LAUNCH_DATE_KEY, getPreviousDateKey, isValidDailyDateKey } from "./dailyDate";

export const DAILY_ARCHIVE_WINDOW_DAYS = 30 as const;

/**
 * Returns up to `maxDays` recent valid daily date keys in descending order (most recent first),
 * bounded inclusively between `DAILY_LAUNCH_DATE_KEY` (`2026-01-01`) and `todayDateKey`.
 */
export function getDailyArchiveDateKeys(
  todayDateKey: string,
  maxDays: number = DAILY_ARCHIVE_WINDOW_DAYS,
): string[] {
  if (!isValidDailyDateKey(todayDateKey)) return [];
  const limit = Number.isFinite(maxDays) ? Math.max(0, Math.floor(maxDays)) : 0;
  if (limit === 0) return [];

  if (todayDateKey < DAILY_LAUNCH_DATE_KEY) return [];

  const keys: string[] = [];
  let cursor = todayDateKey;
  for (let i = 0; i < limit && cursor >= DAILY_LAUNCH_DATE_KEY; i += 1) {
    keys.push(cursor);
    cursor = getPreviousDateKey(cursor);
  }
  return keys;
}
