import { afterEach, describe, expect, it, vi } from "vitest";
import { DAILY_LAUNCH_DATE_KEY } from "@/engine/dailyDate";
import { resetI18nForTests, setLocale } from "@/i18n";
import type { DailyChallengeStorage } from "@/network/storage/dailyHistory";
import {
  attachArchiveGridKeyboardNavigation,
  findAdjacentUnplayedDateKey,
} from "./archiveKeyboard";
import { shiftDateKeyByDays } from "./formatting";

function makeStorage(completedDateKeys: string[]): DailyChallengeStorage {
  const history: DailyChallengeStorage["history"] = {};
  for (const dateKey of completedDateKeys) {
    history[dateKey] = {
      dateKey,
      puzzleNumber: 1,
      score: 400,
      rank: 1,
      rounds: ["legendary", "very_rare", "rare", "familiar", "mainstream"],
      completedAt: Date.parse(`${dateKey}T12:00:00Z`),
    };
  }
  return {
    version: 1,
    currentStreak: 0,
    bestStreak: 0,
    lastCompletedDateKey: completedDateKeys[completedDateKeys.length - 1] ?? null,
    streakFreezes: 0,
    streakFreezeProgress: 0,
    frozenDateKeys: [],
    history,
    updatedAt: 0,
  };
}

function createGridWithButton(dateKey: string): {
  grid: HTMLDivElement;
  button: HTMLButtonElement;
} {
  const grid = document.createElement("div");
  const button = document.createElement("button");
  button.type = "button";
  button.dataset["dateKey"] = dateKey;
  grid.appendChild(button);
  return { grid, button };
}

describe("dailyHub/archiveKeyboard", () => {
  afterEach(() => {
    resetI18nForTests();
    vi.restoreAllMocks();
  });

  describe("findAdjacentUnplayedDateKey", () => {
    it("skips completed dates forward and backward within [DAILY_LAUNCH_DATE_KEY, todayDateKey]", () => {
      const day0 = DAILY_LAUNCH_DATE_KEY;
      const day1 = shiftDateKeyByDays(day0, 1);
      const day2 = shiftDateKeyByDays(day0, 2);
      const day3 = shiftDateKeyByDays(day0, 3);
      const day4 = shiftDateKeyByDays(day0, 4);
      const storage = makeStorage([day1, day2]);

      expect(findAdjacentUnplayedDateKey(day0, 1, day4, storage)).toBe(day3);
      expect(findAdjacentUnplayedDateKey(day3, -1, day4, storage)).toBe(day0);
      expect(findAdjacentUnplayedDateKey(day0, -1, day4, storage)).toBeNull();
      expect(findAdjacentUnplayedDateKey(day4, 1, day4, storage)).toBeNull();
    });

    it("returns null when all remaining dates in the scan direction are completed", () => {
      const day0 = DAILY_LAUNCH_DATE_KEY;
      const day1 = shiftDateKeyByDays(day0, 1);
      const day2 = shiftDateKeyByDays(day0, 2);
      const storage = makeStorage([day1, day2]);

      expect(findAdjacentUnplayedDateKey(day0, 1, day2, storage)).toBeNull();
    });
  });

  describe("attachArchiveGridKeyboardNavigation", () => {
    it("mirrors ArrowLeft and ArrowRight between LTR (en) and RTL (he)", async () => {
      const todayDateKey = "2026-05-20";
      const startKey = "2026-05-10";
      const storage = makeStorage([]);
      const selectDayInCurrentMonth = vi.fn();
      const { grid, button } = createGridWithButton(startKey);

      attachArchiveGridKeyboardNavigation({
        calendarGridEl: grid,
        todayDateKey,
        storage,
        getDisplayedMonthKey: () => "2026-05",
        getSelectedDateKey: () => startKey,
        isUnplayedOnly: () => false,
        navigateToMonth: vi.fn(),
        selectDateAcrossMonths: vi.fn(),
        selectDayInCurrentMonth,
      });

      await setLocale("en");
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      expect(selectDayInCurrentMonth).toHaveBeenLastCalledWith("2026-05-11", {
        focusSelected: true,
      });

      button.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      expect(selectDayInCurrentMonth).toHaveBeenLastCalledWith("2026-05-09", {
        focusSelected: true,
      });

      await setLocale("he");
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      expect(selectDayInCurrentMonth).toHaveBeenLastCalledWith("2026-05-09", {
        focusSelected: true,
      });

      button.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      expect(selectDayInCurrentMonth).toHaveBeenLastCalledWith("2026-05-11", {
        focusSelected: true,
      });
    });

    it("skips completed days in unplayed-only mode and handles ArrowUp/ArrowDown", async () => {
      await setLocale("en");
      const todayDateKey = "2026-05-25";
      const startKey = "2026-05-10";
      const storage = makeStorage(["2026-05-11", "2026-05-17"]);
      const selectDayInCurrentMonth = vi.fn();
      const { grid, button } = createGridWithButton(startKey);

      attachArchiveGridKeyboardNavigation({
        calendarGridEl: grid,
        todayDateKey,
        storage,
        getDisplayedMonthKey: () => "2026-05",
        getSelectedDateKey: () => startKey,
        isUnplayedOnly: () => true,
        navigateToMonth: vi.fn(),
        selectDateAcrossMonths: vi.fn(),
        selectDayInCurrentMonth,
      });

      button.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      expect(selectDayInCurrentMonth).toHaveBeenLastCalledWith("2026-05-12", {
        focusSelected: true,
      });

      // +7 lands on 2026-05-17 (completed), so it advances to next unplayed 2026-05-18
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      expect(selectDayInCurrentMonth).toHaveBeenLastCalledWith("2026-05-18", {
        focusSelected: true,
      });
    });

    it("clamps navigation to DAILY_LAUNCH_DATE_KEY and todayDateKey and crosses months cleanly", async () => {
      await setLocale("en");
      const launchMonth = DAILY_LAUNCH_DATE_KEY.slice(0, 7);
      const dayAfterLaunch = shiftDateKeyByDays(DAILY_LAUNCH_DATE_KEY, 1);
      const todayDateKey = shiftDateKeyByDays(DAILY_LAUNCH_DATE_KEY, 45);
      const storage = makeStorage([]);
      const selectDayInCurrentMonth = vi.fn();
      const selectDateAcrossMonths = vi.fn();
      const navigateToMonth = vi.fn();

      const { grid, button } = createGridWithButton(dayAfterLaunch);
      attachArchiveGridKeyboardNavigation({
        calendarGridEl: grid,
        todayDateKey,
        storage,
        getDisplayedMonthKey: () => launchMonth,
        getSelectedDateKey: () => dayAfterLaunch,
        isUnplayedOnly: () => false,
        navigateToMonth,
        selectDateAcrossMonths,
        selectDayInCurrentMonth,
      });

      // ArrowUp (-7 days) clamps to DAILY_LAUNCH_DATE_KEY
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
      expect(selectDayInCurrentMonth).toHaveBeenLastCalledWith(DAILY_LAUNCH_DATE_KEY, {
        focusSelected: true,
      });

      // PageDown navigates to next month
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown", bubbles: true }));
      expect(navigateToMonth).toHaveBeenCalledTimes(1);
    });
  });
});
