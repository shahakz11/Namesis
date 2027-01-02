/**
 * RTL-aware roving keyboard navigation and unplayed-date scanning for the
 * Daily Hub Archive calendar grid.
 */

import { buildDailyArchiveMonthGrid, getMonthKeyFromDateKey } from "@/engine/dailyArchive";
import { DAILY_LAUNCH_DATE_KEY } from "@/engine/dailyDate";
import { getLocaleDir } from "@/i18n";
import { type DailyChallengeStorage, getDailyResultForDate } from "@/network/storage/dailyHistory";
import { shiftDateKeyByDays } from "./formatting";

export function findAdjacentUnplayedDateKey(
  startKey: string,
  step: 1 | -1,
  todayDateKey: string,
  storage: DailyChallengeStorage,
): string | null {
  let cursor = shiftDateKeyByDays(startKey, step);
  while (cursor >= DAILY_LAUNCH_DATE_KEY && cursor <= todayDateKey) {
    if (getDailyResultForDate(storage, cursor) === null) {
      return cursor;
    }
    cursor = shiftDateKeyByDays(cursor, step);
  }
  return null;
}

export function attachArchiveGridKeyboardNavigation(params: {
  calendarGridEl: HTMLElement;
  todayDateKey: string;
  storage: DailyChallengeStorage;
  getDisplayedMonthKey: () => string;
  getSelectedDateKey: () => string;
  isUnplayedOnly: () => boolean;
  navigateToMonth: (targetMonthKey: string, focusSelected?: boolean) => void;
  selectDateAcrossMonths: (nextDateKey: string, targetMonthKey: string) => void;
  selectDayInCurrentMonth: (nextDateKey: string, options?: { focusSelected?: boolean }) => void;
}): void {
  const {
    calendarGridEl,
    todayDateKey,
    storage,
    getDisplayedMonthKey,
    getSelectedDateKey,
    isUnplayedOnly,
    navigateToMonth,
    selectDateAcrossMonths,
    selectDayInCurrentMonth,
  } = params;

  calendarGridEl.addEventListener("keydown", (ev) => {
    const target =
      ev.target instanceof HTMLElement
        ? ev.target.closest<HTMLButtonElement>("button[data-date-key]")
        : null;
    if (!target) return;
    const currentKey = target.dataset["dateKey"];
    if (!currentKey) return;

    const displayedMonthKey = getDisplayedMonthKey();
    const grid = buildDailyArchiveMonthGrid(displayedMonthKey, todayDateKey);
    if (!grid) return;

    const unplayedOnly = isUnplayedOnly();
    const isRtl = getLocaleDir() === "rtl";
    let nextKey: string | null = null;

    if (ev.key === "ArrowRight") {
      const delta: 1 | -1 = isRtl ? -1 : 1;
      nextKey = unplayedOnly
        ? findAdjacentUnplayedDateKey(currentKey, delta, todayDateKey, storage)
        : shiftDateKeyByDays(currentKey, delta);
    } else if (ev.key === "ArrowLeft") {
      const delta: 1 | -1 = isRtl ? 1 : -1;
      nextKey = unplayedOnly
        ? findAdjacentUnplayedDateKey(currentKey, delta, todayDateKey, storage)
        : shiftDateKeyByDays(currentKey, delta);
    } else if (ev.key === "ArrowDown") {
      if (unplayedOnly) {
        let candidate = shiftDateKeyByDays(currentKey, 7);
        if (candidate > todayDateKey) candidate = todayDateKey;
        if (
          candidate >= DAILY_LAUNCH_DATE_KEY &&
          getDailyResultForDate(storage, candidate) === null
        ) {
          nextKey = candidate;
        } else {
          nextKey =
            findAdjacentUnplayedDateKey(candidate, 1, todayDateKey, storage) ??
            findAdjacentUnplayedDateKey(currentKey, 1, todayDateKey, storage);
        }
      } else {
        nextKey = shiftDateKeyByDays(currentKey, 7);
      }
    } else if (ev.key === "ArrowUp") {
      if (unplayedOnly) {
        let candidate = shiftDateKeyByDays(currentKey, -7);
        if (candidate < DAILY_LAUNCH_DATE_KEY) candidate = DAILY_LAUNCH_DATE_KEY;
        if (candidate <= todayDateKey && getDailyResultForDate(storage, candidate) === null) {
          nextKey = candidate;
        } else {
          nextKey =
            findAdjacentUnplayedDateKey(candidate, -1, todayDateKey, storage) ??
            findAdjacentUnplayedDateKey(currentKey, -1, todayDateKey, storage);
        }
      } else {
        nextKey = shiftDateKeyByDays(currentKey, -7);
      }
    } else if (ev.key === "Home") {
      if (unplayedOnly) {
        const firstUnplayed = grid.validDateKeys.find(
          (key) => getDailyResultForDate(storage, key) === null,
        );
        nextKey = firstUnplayed ?? currentKey;
      } else {
        nextKey = grid.validDateKeys[0] ?? currentKey;
      }
    } else if (ev.key === "End") {
      if (unplayedOnly) {
        const unplayedKeys = grid.validDateKeys.filter(
          (key) => getDailyResultForDate(storage, key) === null,
        );
        nextKey = unplayedKeys[unplayedKeys.length - 1] ?? currentKey;
      } else {
        nextKey = grid.validDateKeys[grid.validDateKeys.length - 1] ?? currentKey;
      }
    } else if (ev.key === "PageUp") {
      if (grid.prevMonthKey) {
        ev.preventDefault();
        navigateToMonth(grid.prevMonthKey, true);
      }
      return;
    } else if (ev.key === "PageDown") {
      if (grid.nextMonthKey) {
        ev.preventDefault();
        navigateToMonth(grid.nextMonthKey, true);
      }
      return;
    } else {
      return;
    }

    ev.preventDefault();
    if (!nextKey) return;

    // Clamp to valid inclusive archive range [DAILY_LAUNCH_DATE_KEY, todayDateKey]
    if (nextKey < DAILY_LAUNCH_DATE_KEY) {
      nextKey = DAILY_LAUNCH_DATE_KEY;
    } else if (nextKey > todayDateKey) {
      nextKey = todayDateKey;
    }

    if (nextKey === getSelectedDateKey()) return;

    const targetMonth = getMonthKeyFromDateKey(nextKey);
    if (targetMonth && targetMonth !== displayedMonthKey) {
      selectDateAcrossMonths(nextKey, targetMonth);
    } else {
      selectDayInCurrentMonth(nextKey, { focusSelected: true });
    }
  });
}
