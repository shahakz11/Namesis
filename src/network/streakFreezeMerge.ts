import { isValidDailyDateKey } from "@/engine/dailyDate";
import {
  type DailyChallengeStorage,
  MAX_DAILY_HISTORY_ENTRIES,
  MAX_STREAK_FREEZES,
  STREAK_FREEZE_EARN_DAYS,
} from "./storage/dailyHistory";

export function mergeStreakFreezeInventory(
  a: Pick<DailyChallengeStorage, "streakFreezes" | "streakFreezeProgress" | "frozenDateKeys">,
  b?: Pick<
    DailyChallengeStorage,
    "streakFreezes" | "streakFreezeProgress" | "frozenDateKeys"
  > | null,
): Pick<DailyChallengeStorage, "streakFreezes" | "streakFreezeProgress" | "frozenDateKeys"> {
  const streakFreezes = Math.min(
    MAX_STREAK_FREEZES,
    Math.max(0, a.streakFreezes, b?.streakFreezes ?? 0),
  );
  const streakFreezeProgress =
    streakFreezes >= MAX_STREAK_FREEZES
      ? 0
      : Math.min(
          STREAK_FREEZE_EARN_DAYS - 1,
          Math.max(0, a.streakFreezeProgress, b?.streakFreezeProgress ?? 0),
        );
  const unique = new Set<string>();
  for (const item of b ? [...a.frozenDateKeys, ...b.frozenDateKeys] : a.frozenDateKeys) {
    if (isValidDailyDateKey(item)) unique.add(item);
  }
  const sorted = Array.from(unique).sort();
  const frozenDateKeys =
    sorted.length > MAX_DAILY_HISTORY_ENTRIES
      ? sorted.slice(sorted.length - MAX_DAILY_HISTORY_ENTRIES)
      : sorted;
  return { streakFreezes, streakFreezeProgress, frozenDateKeys };
}
