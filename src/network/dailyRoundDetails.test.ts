import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordDailyChallengeResult, saveDailyChallengeState } from "@/network/matchRecorder";
import {
  type DailyChallengeResult,
  getDailyResultForDate,
  loadDailyChallengeState,
  pruneDailyHistory,
  sanitizeDailyRoundDetails,
} from "@/network/storage/dailyHistory";
import type { DailyRoundDetail } from "@/types";
import { applyStatsBackup, collectLocalStatsBackup } from "./statsBackup";
import { DAILY_CHALLENGE_STORAGE_KEY, getDailyChallengeStorageKey } from "./storageKeys";

const SAMPLE_DETAILS: DailyRoundDetail[] = [
  {
    constraintId: "none",
    submittedName: "אבישג",
    canonicalName: "אבישג",
    count: 12,
    status: "valid",
    points: 120,
    outcome: "legendary",
  },
  {
    constraintId: "starts_yod",
    submittedName: "ירדן",
    canonicalName: "ירדן",
    count: 180,
    status: "valid",
    points: 100,
    outcome: "very_rare",
  },
  {
    constraintId: "long_5",
    submittedName: "אוריה",
    canonicalName: "אוריה",
    count: 1240,
    status: "valid",
    points: 70,
    outcome: "rare",
  },
  {
    constraintId: "ends_he",
    submittedName: "נועה",
    canonicalName: "נועה",
    count: 18450,
    status: "duplicate",
    points: 0,
    outcome: "miss",
  },
  {
    constraintId: "unisex",
    submittedName: "",
    canonicalName: "",
    count: 0,
    status: "no_submission",
    points: 0,
    outcome: "miss",
  },
];

describe("Daily Challenge roundDetails storage & sanitization", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("persists and reloads roundDetails under DailyChallengeStorage version 1", () => {
    const now = Date.UTC(2026, 2, 15, 10, 0, 0);
    const recorded = recordDailyChallengeResult(
      {
        dateKey: "2026-03-15",
        puzzleNumber: 74,
        score: 290,
        rank: 1,
        rounds: ["legendary", "very_rare", "rare", "miss", "miss"],
        roundDetails: SAMPLE_DETAILS,
      },
      now,
      "IL",
    );

    expect(recorded.alreadyCompleted).toBe(false);
    expect(recorded.state.version).toBe(1);
    expect(recorded.result.roundDetails).toEqual(SAMPLE_DETAILS);

    const reloaded = loadDailyChallengeState(now, "IL");
    expect(reloaded.version).toBe(1);
    const loadedResult = getDailyResultForDate(reloaded, "2026-03-15");
    expect(loadedResult?.roundDetails).toEqual(SAMPLE_DETAILS);
  });

  it("loads legacy version 1 DailyChallengeResult entries without roundDetails cleanly", () => {
    const key = getDailyChallengeStorageKey("IL");
    const legacyPayload = {
      version: 1,
      currentStreak: 3,
      bestStreak: 5,
      lastCompletedDateKey: "2026-03-10",
      updatedAt: 1773100000000,
      history: {
        "2026-03-10": {
          dateKey: "2026-03-10",
          puzzleNumber: 69,
          score: 345,
          rank: 2,
          rounds: ["legendary", "rare", "familiar", "mainstream", "miss"],
          completedAt: 1773100000000,
        },
      },
    };
    localStorage.setItem(key, JSON.stringify(legacyPayload));

    const loaded = loadDailyChallengeState(1773100000000, "IL");
    const entry = getDailyResultForDate(loaded, "2026-03-10");
    expect(entry).not.toBeNull();
    expect(entry?.score).toBe(345);
    expect(entry?.rounds).toEqual(["legendary", "rare", "familiar", "mainstream", "miss"]);
    expect(entry?.roundDetails).toBeUndefined();
  });

  it("discards corrupt or mismatched roundDetails without dropping the parent DailyChallengeResult", () => {
    const key = getDailyChallengeStorageKey("US");
    const corruptDetailsPayload = {
      version: 1,
      currentStreak: 1,
      bestStreak: 1,
      lastCompletedDateKey: "2026-03-12",
      updatedAt: 1773300000000,
      history: {
        "2026-03-12": {
          dateKey: "2026-03-12",
          puzzleNumber: 71,
          score: 410,
          rank: 1,
          rounds: ["legendary", "very_rare", "rare", "familiar", "miss"],
          roundDetails: [
            {
              constraintId: "__proto__",
              submittedName: "Zephaniah",
              canonicalName: "Zephaniah",
              count: 42,
              status: "valid",
              points: 120,
              outcome: "legendary",
            },
          ],
          completedAt: 1773300000000,
        },
      },
    };
    localStorage.setItem(key, JSON.stringify(corruptDetailsPayload));

    const loaded = loadDailyChallengeState(1773300000000, "US");
    const entry = getDailyResultForDate(loaded, "2026-03-12");
    expect(entry).not.toBeNull();
    expect(entry?.score).toBe(410);
    expect(entry?.roundDetails).toBeUndefined();

    expect(
      sanitizeDailyRoundDetails(
        [
          {
            constraintId: "starts_j",
            submittedName: "Jovanni",
            canonicalName: "Jovanni",
            count: -5,
            status: "valid",
            points: 100,
            outcome: "very_rare",
          },
        ],
        1,
      ),
    ).toBeUndefined();

    expect(
      sanitizeDailyRoundDetails(
        [
          {
            constraintId: "starts_j",
            submittedName: "Jovanni",
            canonicalName: "Jovanni",
            count: 180,
            status: "bogus_status",
            points: 100,
            outcome: "very_rare",
          },
        ],
        1,
      ),
    ).toBeUndefined();
  });

  it("preserves quota-exceeded progressive history pruning in saveDailyChallengeState", () => {
    const originalSetItem = Storage.prototype.setItem;
    let calls = 0;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      v: string,
    ) {
      calls += 1;
      if (calls === 1) {
        const err = new Error("Quota exceeded");
        err.name = "QuotaExceededError";
        throw err;
      }
      return originalSetItem.call(this, k, v);
    });

    const now = Date.UTC(2026, 2, 20, 12, 0, 0);
    saveDailyChallengeState(
      {
        version: 1,
        currentStreak: 2,
        bestStreak: 2,
        lastCompletedDateKey: "2026-03-20",
        streakFreezes: 0,
        streakFreezeProgress: 0,
        frozenDateKeys: [],
        updatedAt: now,
        history: {
          "2026-03-19": {
            dateKey: "2026-03-19",
            puzzleNumber: 78,
            score: 250,
            rank: 2,
            rounds: ["rare", "rare", "familiar", "miss", "miss"],
            roundDetails: SAMPLE_DETAILS,
            completedAt: now - 86_400_000,
          },
          "2026-03-20": {
            dateKey: "2026-03-20",
            puzzleNumber: 79,
            score: 290,
            rank: 1,
            rounds: ["legendary", "very_rare", "rare", "miss", "miss"],
            roundDetails: SAMPLE_DETAILS,
            completedAt: now,
          },
        },
      },
      "IL",
    );

    expect(calls).toBe(2);
    const reloaded = loadDailyChallengeState(now, "IL");
    expect(Object.keys(reloaded.history)).toEqual(["2026-03-20"]);
    expect(reloaded.history["2026-03-20"]?.roundDetails).toEqual(SAMPLE_DETAILS);
  });
});

function makeDailyResult(dateKey: string, score: number, puzzleNumber = 1): DailyChallengeResult {
  return {
    dateKey,
    puzzleNumber,
    score,
    rank: 1,
    rounds: ["legendary", "very_rare", "rare", "familiar", "miss"],
    completedAt: Date.UTC(2026, 2, 15, 12, 0, 0),
  };
}

describe("Daily Challenge state caching & parse fast paths", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("caches parsed state by raw JSON string, freezes cached objects, and avoids re-parsing on warm reads", () => {
    const key = getDailyChallengeStorageKey("IL");
    const payload = {
      version: 1,
      currentStreak: 2,
      bestStreak: 4,
      lastCompletedDateKey: "2026-03-15",
      updatedAt: 1773576000000,
      history: {
        "2026-03-15": makeDailyResult("2026-03-15", 320, 74),
      },
    };
    localStorage.setItem(key, JSON.stringify(payload));

    const parseSpy = vi.spyOn(JSON, "parse");
    const first = loadDailyChallengeState(1773576000000, "IL");
    const second = loadDailyChallengeState(1773576000000, "IL");

    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.history)).toBe(true);
    expect(() => {
      (first as { currentStreak: number }).currentStreak = 999;
    }).toThrow(TypeError);
    expect(() => {
      (first.history as Record<string, DailyChallengeResult>)["2026-03-16"] = makeDailyResult(
        "2026-03-16",
        100,
        75,
      );
    }).toThrow(TypeError);
  });

  it("invalidates cached state immediately on saveDailyChallengeState, recordDailyChallengeResult, statsBackup restore, setItem, removeItem, and clear", () => {
    const now = Date.UTC(2026, 2, 16, 12, 0, 0);
    const key = getDailyChallengeStorageKey("IL");

    // 1. Seed via saveDailyChallengeState and warm cache
    saveDailyChallengeState(
      {
        version: 1,
        currentStreak: 1,
        bestStreak: 1,
        lastCompletedDateKey: "2026-03-15",
        streakFreezes: 0,
        streakFreezeProgress: 0,
        frozenDateKeys: [],
        updatedAt: now - 86_400_000,
        history: {
          "2026-03-15": makeDailyResult("2026-03-15", 250, 74),
        },
      },
      "IL",
    );
    const initial = loadDailyChallengeState(now, "IL");
    expect(initial.currentStreak).toBe(1);
    expect(Object.keys(initial.history)).toEqual(["2026-03-15"]);

    // 2. recordDailyChallengeResult invalidates cache
    recordDailyChallengeResult(
      {
        dateKey: "2026-03-16",
        puzzleNumber: 75,
        score: 410,
        rank: 1,
        rounds: ["legendary", "legendary", "very_rare", "rare", "familiar"],
      },
      now,
      "IL",
    );
    const afterRecord = loadDailyChallengeState(now, "IL");
    expect(afterRecord.currentStreak).toBe(2);
    expect(afterRecord.history["2026-03-16"]?.score).toBe(410);

    // 3. Export backup, then mutate via direct localStorage.setItem
    const backup = collectLocalStatsBackup(now);
    localStorage.setItem(
      key,
      JSON.stringify({
        version: 1,
        currentStreak: 9,
        bestStreak: 9,
        lastCompletedDateKey: "2026-03-16",
        updatedAt: now + 1000,
        history: {
          "2026-03-16": makeDailyResult("2026-03-16", 999, 75),
        },
      }),
    );
    const afterSetItem = loadDailyChallengeState(now, "IL");
    expect(afterSetItem.currentStreak).toBe(9);
    expect(afterSetItem.history["2026-03-16"]?.score).toBe(999);

    // 4. statsBackup restore ("replace") invalidates cache
    applyStatsBackup(backup, "replace", now + 2000);
    const afterRestore = loadDailyChallengeState(now, "IL");
    expect(afterRestore.currentStreak).toBe(2);
    expect(afterRestore.history["2026-03-16"]?.score).toBe(410);

    // 5. localStorage.removeItem invalidates cache
    localStorage.removeItem(key);
    const afterRemove = loadDailyChallengeState(now + 3000, "IL");
    expect(afterRemove.history).toEqual({});
    expect(afterRemove.updatedAt).toBe(now + 3000);

    // 6. localStorage.clear invalidates cache
    saveDailyChallengeState(
      {
        version: 1,
        currentStreak: 3,
        bestStreak: 3,
        lastCompletedDateKey: "2026-03-16",
        streakFreezes: 0,
        streakFreezeProgress: 0,
        frozenDateKeys: [],
        updatedAt: now,
        history: { "2026-03-16": makeDailyResult("2026-03-16", 300, 75) },
      },
      "IL",
    );
    expect(loadDailyChallengeState(now, "IL").currentStreak).toBe(3);
    localStorage.clear();
    const afterClear = loadDailyChallengeState(now + 4000, "IL");
    expect(afterClear.history).toEqual({});
    expect(afterClear.updatedAt).toBe(now + 4000);
  });

  it("does not cache empty fallback objects and clears cached state when stored JSON becomes corrupt", () => {
    const key = getDailyChallengeStorageKey("IL");
    localStorage.setItem(
      key,
      JSON.stringify({
        version: 1,
        currentStreak: 1,
        bestStreak: 1,
        lastCompletedDateKey: "2026-03-15",
        updatedAt: 1000,
        history: { "2026-03-15": makeDailyResult("2026-03-15", 200, 74) },
      }),
    );
    expect(loadDailyChallengeState(1000, "IL").currentStreak).toBe(1);

    // Corrupt storage clears cached entry and returns fresh uncached fallback per `now`
    localStorage.setItem(key, "{not-valid-json");
    const parseSpy = vi.spyOn(JSON, "parse");
    const fallbackA = loadDailyChallengeState(5000, "IL");
    const fallbackB = loadDailyChallengeState(6000, "IL");

    expect(fallbackA.history).toEqual({});
    expect(fallbackA.updatedAt).toBe(5000);
    expect(fallbackB.updatedAt).toBe(6000);
    expect(fallbackA).not.toBe(fallbackB);
    expect(parseSpy).toHaveBeenCalledTimes(2);
  });

  it("caches migrated legacy IL state so the immediate subsequent read is a cache hit", () => {
    const legacyPayload = {
      version: 1,
      currentStreak: 2,
      bestStreak: 2,
      lastCompletedDateKey: "2026-03-15",
      updatedAt: 1773576000000,
      history: {
        "2026-03-15": makeDailyResult("2026-03-15", 310, 74),
      },
    };
    localStorage.setItem(DAILY_CHALLENGE_STORAGE_KEY, JSON.stringify(legacyPayload));

    const parseSpy = vi.spyOn(JSON, "parse");
    const migrated = loadDailyChallengeState(1773576000000, "IL");
    const cachedHit = loadDailyChallengeState(1773576000000, "IL");

    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(cachedHit).toBe(migrated);
    expect(localStorage.getItem(DAILY_CHALLENGE_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(getDailyChallengeStorageKey("IL"))).not.toBeNull();
  });

  it("skips sorting in pruneDailyHistory when entry count is within limit and keeps newest keys in chronological order when pruning", () => {
    const history: Record<string, DailyChallengeResult> = {
      "2026-03-18": makeDailyResult("2026-03-18", 300, 77),
      "2026-03-15": makeDailyResult("2026-03-15", 200, 74),
      "2026-03-17": makeDailyResult("2026-03-17", 280, 76),
      "2026-03-16": makeDailyResult("2026-03-16", 250, 75),
    };

    const sortSpy = vi.spyOn(Array.prototype, "sort");
    const unpruned = pruneDailyHistory(history, 4);
    expect(unpruned).toBe(history);
    expect(sortSpy).not.toHaveBeenCalled();

    const zeroPruned = pruneDailyHistory(history, 0);
    expect(zeroPruned).toEqual({});
    expect(sortSpy).not.toHaveBeenCalled();

    const pruned = pruneDailyHistory(history, 2);
    expect(sortSpy).toHaveBeenCalledTimes(1);
    expect(Object.keys(pruned)).toEqual(["2026-03-17", "2026-03-18"]);
  });
});
