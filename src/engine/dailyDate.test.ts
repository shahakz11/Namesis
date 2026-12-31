import { beforeEach, describe, expect, it } from "vitest";
import {
  DAILY_LAUNCH_DATE_KEY,
  isPlayableDailyDateKey,
  validateDailyDateKey,
} from "@/engine/dailyDate";
import { recordDailyChallengeResult } from "@/network/matchRecorder";
import { loadDailyChallengeState } from "@/network/storage";

describe("validateDailyDateKey & isPlayableDailyDateKey", () => {
  const fixedNow = Date.parse("2026-06-15T12:00:00Z"); // 2026-06-15 in both IL and US

  it("classifies valid dates within [DAILY_LAUNCH_DATE_KEY, today] as valid", () => {
    expect(validateDailyDateKey(DAILY_LAUNCH_DATE_KEY, fixedNow, "IL")).toBe("valid");
    expect(validateDailyDateKey("2026-03-10", fixedNow, "IL")).toBe("valid");
    expect(validateDailyDateKey("2026-06-15", fixedNow, "IL")).toBe("valid");
    expect(isPlayableDailyDateKey("2026-06-15", fixedNow, "IL")).toBe(true);
  });

  it("classifies dates before DAILY_LAUNCH_DATE_KEY as pre_launch", () => {
    expect(validateDailyDateKey("2025-12-31", fixedNow, "IL")).toBe("pre_launch");
    expect(validateDailyDateKey("2020-01-01", fixedNow, "US")).toBe("pre_launch");
    expect(isPlayableDailyDateKey("2025-12-31", fixedNow, "IL")).toBe(false);
  });

  it("classifies dates after today in the target country timezone as future", () => {
    expect(validateDailyDateKey("2026-06-16", fixedNow, "IL")).toBe("future");
    expect(validateDailyDateKey("2099-01-01", fixedNow, "US")).toBe("future");
    expect(isPlayableDailyDateKey("2026-06-16", fixedNow, "IL")).toBe(false);
  });

  it("classifies malformed values as malformed", () => {
    for (const bad of [
      "",
      "2026-2-5",
      "2026-02-30",
      "2026-13-01",
      "not-a-date",
      null,
      undefined,
      42,
    ]) {
      expect(validateDailyDateKey(bad, fixedNow, "IL")).toBe("malformed");
      expect(isPlayableDailyDateKey(bad, fixedNow, "IL")).toBe(false);
    }
  });

  it("enforces country-specific midnight timezone boundaries (IL vs US)", () => {
    // 2026-06-15T22:30:00Z is 2026-06-16 01:30 in Israel (UTC+3), but 2026-06-15 18:30 in US Eastern (UTC-4)
    const boundaryNow = Date.parse("2026-06-15T22:30:00Z");
    expect(validateDailyDateKey("2026-06-16", boundaryNow, "IL")).toBe("valid");
    expect(validateDailyDateKey("2026-06-16", boundaryNow, "US")).toBe("future");
  });
});

describe("recordDailyChallengeResult date-bound persistence guard", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("refuses to persist pre-launch, future, or malformed dates to localStorage", () => {
    const fixedNow = Date.parse("2026-06-15T12:00:00Z");

    for (const invalidDateKey of ["2025-12-31", "2026-06-16", "2099-01-01", "bad-date"]) {
      const output = recordDailyChallengeResult(
        {
          dateKey: invalidDateKey,
          puzzleNumber: 1,
          score: 350,
          rank: 1,
          rounds: ["legendary", "very_rare", "rare", "familiar", "rare"],
        },
        fixedNow,
        "IL",
      );
      expect(output.alreadyCompleted).toBe(false);
      expect(output.state.history[invalidDateKey]).toBeUndefined();
    }

    const stored = loadDailyChallengeState(fixedNow, "IL");
    expect(Object.keys(stored.history)).toHaveLength(0);
    expect(stored.currentStreak).toBe(0);
    expect(stored.bestStreak).toBe(0);
  });

  it("persists valid dates within bounds normally", () => {
    const fixedNow = Date.parse("2026-06-15T12:00:00Z");
    const output = recordDailyChallengeResult(
      {
        dateKey: "2026-06-15",
        puzzleNumber: 166,
        score: 410,
        rank: 1,
        rounds: ["legendary", "very_rare", "rare", "familiar", "rare"],
      },
      fixedNow,
      "IL",
    );
    expect(output.alreadyCompleted).toBe(false);
    expect(output.state.history["2026-06-15"]?.score).toBe(410);
    expect(loadDailyChallengeState(fixedNow, "IL").history["2026-06-15"]?.score).toBe(410);
  });
});
