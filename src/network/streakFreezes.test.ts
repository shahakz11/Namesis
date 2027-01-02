import { beforeEach, describe, expect, it } from "vitest";
import { getDailyPuzzleNumber } from "@/engine/dailyDate";
import { computeDailyCareerStats } from "./dailyStats";
import { recordDailyChallengeResult, saveDailyChallengeState } from "./matchRecorder";
import {
  applyStatsBackup,
  collectLocalStatsBackup,
  mergeDailyChallengeStates,
  parseBackupEnvelope,
  recalculateDailyStreaksFromHistory,
} from "./statsBackup";
import {
  applyAutomaticStreakFreeze,
  type DailyChallengeResult,
  type DailyChallengeStorage,
  getEffectiveDailyStreak,
  invalidateDailyChallengeStateCache,
  loadDailyChallengeState,
  MAX_STREAK_FREEZES,
  parseDailyChallengeStorage,
  STREAK_FREEZE_EARN_DAYS,
} from "./storage/dailyHistory";
import { getDailyChallengeStorageKey } from "./storageKeys";

function noonUtcForDateKey(dateKey: string): number {
  return Date.parse(`${dateKey}T12:00:00Z`);
}

function makeResult(dateKey: string, score = 400): DailyChallengeResult {
  return {
    dateKey,
    puzzleNumber: getDailyPuzzleNumber(dateKey),
    score,
    rank: 1,
    rounds: ["legendary", "very_rare", "rare", "familiar", "mainstream"],
    completedAt: noonUtcForDateKey(dateKey),
  };
}

function recordLiveDay(dateKey: string, country: "IL" | "US" = "IL") {
  return recordDailyChallengeResult(
    {
      dateKey,
      puzzleNumber: getDailyPuzzleNumber(dateKey),
      score: 420,
      rank: 1,
      rounds: ["legendary", "very_rare", "rare", "familiar", "mainstream"],
    },
    noonUtcForDateKey(dateKey),
    country,
  );
}

describe("Daily Challenge Streak Freezes", () => {
  beforeEach(() => {
    localStorage.clear();
    invalidateDailyChallengeStateCache(getDailyChallengeStorageKey("IL"));
    invalidateDailyChallengeStateCache(getDailyChallengeStorageKey("US"));
  });

  it("loads legacy DailyChallengeStorage records safely with 0 freezes, 0 progress, and empty frozenDateKeys", () => {
    const legacyRaw = JSON.stringify({
      version: 1,
      currentStreak: 5,
      bestStreak: 8,
      lastCompletedDateKey: "2026-06-10",
      history: {
        "2026-06-10": makeResult("2026-06-10"),
      },
      updatedAt: noonUtcForDateKey("2026-06-10"),
    });

    const parsed = parseDailyChallengeStorage(legacyRaw);
    expect(parsed).not.toBeNull();
    expect(parsed?.streakFreezes).toBe(0);
    expect(parsed?.streakFreezeProgress).toBe(0);
    expect(parsed?.frozenDateKeys).toEqual([]);

    localStorage.setItem(getDailyChallengeStorageKey("IL"), legacyRaw);
    const loaded = loadDailyChallengeState(noonUtcForDateKey("2026-06-10"), "IL");
    expect(loaded.streakFreezes).toBe(0);
    expect(loaded.streakFreezeProgress).toBe(0);
    expect(loaded.frozenDateKeys).toEqual([]);
  });

  it("awards 1 Streak Freeze after 7 consecutive live completions and caps stored freezes at 2 after 14", () => {
    const days = [
      "2026-07-01",
      "2026-07-02",
      "2026-07-03",
      "2026-07-04",
      "2026-07-05",
      "2026-07-06",
      "2026-07-07",
      "2026-07-08",
      "2026-07-09",
      "2026-07-10",
      "2026-07-11",
      "2026-07-12",
      "2026-07-13",
      "2026-07-14",
      "2026-07-15",
    ];

    for (let i = 0; i < 6; i += 1) {
      const out = recordLiveDay(days[i]!);
      expect(out.state.streakFreezes).toBe(0);
      expect(out.state.streakFreezeProgress).toBe(i + 1);
    }

    const day7 = recordLiveDay(days[6]!);
    expect(day7.state.currentStreak).toBe(7);
    expect(day7.state.streakFreezes).toBe(1);
    expect(day7.state.streakFreezeProgress).toBe(0);

    for (let i = 7; i < 13; i += 1) {
      const out = recordLiveDay(days[i]!);
      expect(out.state.streakFreezes).toBe(1);
      expect(out.state.streakFreezeProgress).toBe(i - 6);
    }

    const day14 = recordLiveDay(days[13]!);
    expect(day14.state.currentStreak).toBe(14);
    expect(day14.state.streakFreezes).toBe(MAX_STREAK_FREEZES);
    expect(day14.state.streakFreezeProgress).toBe(0);

    // 15th consecutive day stays capped at 2 stored freezes
    const day15 = recordLiveDay(days[14]!);
    expect(day15.state.currentStreak).toBe(15);
    expect(day15.state.streakFreezes).toBe(MAX_STREAK_FREEZES);
    expect(day15.state.streakFreezeProgress).toBe(0);
  });

  it("does not allow Archive completions to earn freezes or extend a broken streak", () => {
    const initial: DailyChallengeStorage = {
      version: 1,
      currentStreak: 6,
      bestStreak: 6,
      lastCompletedDateKey: "2026-07-06",
      streakFreezes: 0,
      streakFreezeProgress: 6,
      frozenDateKeys: [],
      history: {
        "2026-07-06": makeResult("2026-07-06"),
      },
      updatedAt: noonUtcForDateKey("2026-07-06"),
    };
    saveDailyChallengeState(initial, "IL");

    // Play an archive puzzle (2026-07-05) on 2026-07-09 (after a multi-day break)
    const archiveOut = recordDailyChallengeResult(
      {
        dateKey: "2026-07-05",
        puzzleNumber: getDailyPuzzleNumber("2026-07-05"),
        score: 500,
        rank: 1,
        rounds: ["legendary", "legendary", "legendary", "legendary", "legendary"],
      },
      noonUtcForDateKey("2026-07-09"),
      "IL",
    );

    expect(archiveOut.state.streakFreezes).toBe(0);
    expect(archiveOut.state.streakFreezeProgress).toBe(6);
    expect(archiveOut.state.lastCompletedDateKey).toBe("2026-07-06");
    expect(getEffectiveDailyStreak(archiveOut.state, "2026-07-09")).toBe(0);
  });

  it("automatically consumes 1 freeze when 1 day is missed, without incrementing streak for the frozen day", () => {
    const seeded: DailyChallengeStorage = {
      version: 1,
      currentStreak: 7,
      bestStreak: 7,
      lastCompletedDateKey: "2026-07-07",
      streakFreezes: 1,
      streakFreezeProgress: 2,
      frozenDateKeys: [],
      history: {
        "2026-07-07": makeResult("2026-07-07"),
      },
      updatedAt: noonUtcForDateKey("2026-07-07"),
    };
    saveDailyChallengeState(seeded, "IL");

    // Before loading, getEffectiveDailyStreak sees the unconsumed freeze as active protection
    expect(getEffectiveDailyStreak(seeded, "2026-07-09")).toBe(7);

    // Loading on 2026-07-09 (missed 2026-07-08) consumes 1 freeze and records 2026-07-08
    const loaded = loadDailyChallengeState(noonUtcForDateKey("2026-07-09"), "IL");
    expect(loaded.streakFreezes).toBe(0);
    expect(loaded.frozenDateKeys).toEqual(["2026-07-08"]);
    expect(loaded.currentStreak).toBe(7);
    expect(loaded.bestStreak).toBe(7);
    expect(getEffectiveDailyStreak(loaded, "2026-07-09")).toBe(7);

    // Reloading again on the same day is idempotent (does not deduct a second freeze)
    const reloaded = loadDailyChallengeState(noonUtcForDateKey("2026-07-09") + 60_000, "IL");
    expect(reloaded.streakFreezes).toBe(0);
    expect(reloaded.frozenDateKeys).toEqual(["2026-07-08"]);

    // Completing 2026-07-09 continues streak from 7 -> 8 (not 9!)
    const completed = recordLiveDay("2026-07-09");
    expect(completed.state.currentStreak).toBe(8);
    expect(completed.state.bestStreak).toBe(8);
    expect(completed.state.streakFreezes).toBe(0);
    expect(completed.state.streakFreezeProgress).toBe(3);
    expect(completed.state.frozenDateKeys).toEqual(["2026-07-08"]);

    // Career stats reflect active streak across the frozen bridge
    const stats = computeDailyCareerStats(completed.state, "2026-07-09");
    expect(stats.currentStreak).toBe(8);
    expect(stats.bestStreak).toBe(8);
  });

  it("resets streak to 0 without consuming freezes when 2+ consecutive days are missed", () => {
    const seeded: DailyChallengeStorage = {
      version: 1,
      currentStreak: 14,
      bestStreak: 14,
      lastCompletedDateKey: "2026-07-14",
      streakFreezes: 2,
      streakFreezeProgress: 0,
      frozenDateKeys: [],
      history: {
        "2026-07-14": makeResult("2026-07-14"),
      },
      updatedAt: noonUtcForDateKey("2026-07-14"),
    };
    saveDailyChallengeState(seeded, "IL");

    // Missed 2026-07-15 and 2026-07-16; returning on 2026-07-17
    expect(applyAutomaticStreakFreeze(seeded, "2026-07-17")).toBe(seeded);
    expect(getEffectiveDailyStreak(seeded, "2026-07-17")).toBe(0);

    const loaded = loadDailyChallengeState(noonUtcForDateKey("2026-07-17"), "IL");
    expect(loaded.streakFreezes).toBe(2);
    expect(loaded.frozenDateKeys).toEqual([]);
    expect(getEffectiveDailyStreak(loaded, "2026-07-17")).toBe(0);

    // Completing on 2026-07-17 starts a new 1-day streak while preserving the 2 stored freezes
    const completed = recordLiveDay("2026-07-17");
    expect(completed.state.currentStreak).toBe(1);
    expect(completed.state.bestStreak).toBe(14);
    expect(completed.state.streakFreezes).toBe(2);
    expect(completed.state.streakFreezeProgress).toBe(0);
  });

  it("deterministically round-trips and merges Streak Freeze fields and bridged streaks in statsBackup", () => {
    const local: DailyChallengeStorage = {
      version: 1,
      currentStreak: 3,
      bestStreak: 3,
      lastCompletedDateKey: "2026-08-04",
      streakFreezes: 1,
      streakFreezeProgress: 4,
      frozenDateKeys: ["2026-08-03"],
      history: {
        "2026-08-01": makeResult("2026-08-01", 300),
        "2026-08-02": makeResult("2026-08-02", 350),
        "2026-08-04": makeResult("2026-08-04", 410),
      },
      updatedAt: noonUtcForDateKey("2026-08-04"),
    };

    const incoming: DailyChallengeStorage = {
      version: 1,
      currentStreak: 2,
      bestStreak: 5,
      lastCompletedDateKey: "2026-08-05",
      streakFreezes: 1,
      streakFreezeProgress: 5,
      frozenDateKeys: ["2026-08-03"],
      history: {
        "2026-08-04": makeResult("2026-08-04", 450),
        "2026-08-05": makeResult("2026-08-05", 390),
      },
      updatedAt: noonUtcForDateKey("2026-08-05"),
    };

    // Frozen 2026-08-03 bridges 08-02 -> 08-04 without adding +1 (08-01, 08-02, [frozen 08-03], 08-04, 08-05 = 4)
    const recalc = recalculateDailyStreaksFromHistory({ ...local.history, ...incoming.history }, [
      "2026-08-03",
    ]);
    expect(recalc).toEqual({
      currentStreak: 4,
      bestStreak: 4,
      lastCompletedDateKey: "2026-08-05",
    });

    const mergedAB = mergeDailyChallengeStates(local, incoming, noonUtcForDateKey("2026-08-05"));
    const mergedBA = mergeDailyChallengeStates(incoming, local, noonUtcForDateKey("2026-08-05"));
    expect(mergedAB).toEqual(mergedBA);
    expect(mergedAB.currentStreak).toBe(4);
    expect(mergedAB.bestStreak).toBe(5);
    expect(mergedAB.streakFreezes).toBe(1);
    expect(mergedAB.streakFreezeProgress).toBe(5);
    expect(mergedAB.frozenDateKeys).toEqual(["2026-08-03"]);

    // Full backup export -> parse -> apply round-trip
    saveDailyChallengeState(mergedAB, "IL");
    const exported = collectLocalStatsBackup(noonUtcForDateKey("2026-08-05"));
    const parsed = parseBackupEnvelope(JSON.stringify(exported));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    localStorage.clear();
    invalidateDailyChallengeStateCache(getDailyChallengeStorageKey("IL"));
    const applied = applyStatsBackup(parsed.envelope, "replace", noonUtcForDateKey("2026-08-05"));
    expect(applied.ok).toBe(true);

    const restored = loadDailyChallengeState(noonUtcForDateKey("2026-08-05"), "IL");
    expect(restored.streakFreezes).toBe(1);
    expect(restored.streakFreezeProgress).toBe(5);
    expect(restored.frozenDateKeys).toEqual(["2026-08-03"]);
    expect(restored.currentStreak).toBe(4);
    expect(STREAK_FREEZE_EARN_DAYS).toBe(7);
  });
});
