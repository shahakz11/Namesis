import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type DailyRoundDetail,
  getDailyResultForDate,
  loadDailyChallengeState,
  recordDailyChallengeResult,
  sanitizeDailyRoundDetails,
  saveDailyChallengeState,
} from "./storage";
import { getDailyChallengeStorageKey } from "./storageKeys";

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
