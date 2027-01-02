/**
 * Monthly Archive Calendar tab panel for the Daily Hub modal.
 * Coordinates checkpoint guards, month navigation, unplayed filtering,
 * calendar cell rendering, selected-day details, and keyboard navigation.
 */

import {
  buildDailyArchiveMonthGrid,
  findNearestMonthWithUnplayedDaily,
  findNextUnplayedDailyDateKey,
  getDailyArchiveMonthBounds,
  getDailyArchiveMonthKeys,
  getMonthKeyFromDateKey,
  parseArchiveMonthKey,
} from "@/engine/dailyArchive";
import { getDailyPuzzleNumber } from "@/engine/dailyDate";
import { t } from "@/i18n";
import {
  clearDailyCheckpoint,
  loadDailyCheckpoint,
  type SavedSoloDailyCheckpoint,
} from "@/network/storage/checkpoints";
import { type DailyChallengeStorage, getDailyResultForDate } from "@/network/storage/dailyHistory";
import type { CountryCode, UiLocale } from "@/types";
import { announcePolite } from "../../announcer";
import { type DomChild, el, formatNumber, setDisabledPreservingFocus } from "../../dom";
import { openDailyOverwriteConfirmModal } from "../dailyOverwriteConfirm";
import { createArchiveControls, getUnplayedToggleClass } from "./archiveControls";
import { createArchiveDayDetail } from "./archiveDayDetail";
import {
  applyDaySelectionState,
  buildArchiveMonthCells,
  type RenderedDayEntry,
} from "./archiveGridCells";
import { attachArchiveGridKeyboardNavigation } from "./archiveKeyboard";
import { type ArchiveInProgressInfo, formatArchiveMonthLabel, setFooterHint } from "./formatting";
import { createStreakFreezeStrip } from "./streakFreezeStrip";

export function renderDailyHubArchivePanel(params: {
  container: HTMLElement;
  country: CountryCode;
  todayDateKey: string;
  storage: DailyChallengeStorage;
  locale: UiLocale;
  onPlayDate: (dateKey: string) => void;
  onViewResult: (dateKey: string) => void;
  closeDialog: () => void;
}): {
  archivePanel: HTMLElement;
  archiveNavBar: HTMLElement | null;
  archiveFilterBar: HTMLElement | null;
  selectedDayBar: HTMLElement | null;
} {
  const {
    container,
    country,
    todayDateKey,
    storage,
    locale,
    onPlayDate,
    onViewResult,
    closeDialog,
  } = params;

  const rawDailyCheckpoint = loadDailyCheckpoint(country);
  const activeDailyCheckpoint: SavedSoloDailyCheckpoint | null =
    rawDailyCheckpoint?.dailyChallenge &&
    getDailyResultForDate(storage, rawDailyCheckpoint.dailyChallenge.dateKey) === null
      ? rawDailyCheckpoint
      : null;

  const inProgress: ArchiveInProgressInfo = {
    dateKey: activeDailyCheckpoint?.dailyChallenge?.dateKey ?? null,
    round: activeDailyCheckpoint ? Math.max(1, activeDailyCheckpoint.room.round) : 0,
    roundsCount: activeDailyCheckpoint?.room.settings.roundsCount ?? 5,
    score: activeDailyCheckpoint
      ? (activeDailyCheckpoint.room.players[activeDailyCheckpoint.localPlayerId]?.score ?? 0)
      : 0,
    puzzleNumber: activeDailyCheckpoint?.dailyChallenge?.puzzleNumber ?? 0,
  };

  const monthBounds = getDailyArchiveMonthBounds(todayDateKey);
  const availableMonthKeys = getDailyArchiveMonthKeys(todayDateKey);
  const todayMonthKey = getMonthKeyFromDateKey(todayDateKey);

  let archivePanelChildren: DomChild[];
  let selectedDayBar: HTMLElement | null = null;
  let archiveNavBar: HTMLElement | null = null;
  let archiveFilterBar: HTMLElement | null = null;

  if (!monthBounds || !todayMonthKey || availableMonthKeys.length === 0) {
    archivePanelChildren = [
      el("p", {
        className: "text-xs text-slate-400 text-center py-6",
        text: t("modals.daily.noArchiveAvailable"),
      }),
    ];
  } else {
    let displayedMonthKey = todayMonthKey;
    let selectedDateKey = todayDateKey;
    let unplayedOnly = false;
    let nearestUnplayedMonth: { monthKey: string; dateKey: string } | null = null;
    const nextUnplayedDateKey = findNextUnplayedDailyDateKey(todayDateKey, storage.history);
    const isAllCaughtUp = nextUnplayedDateKey === null;

    const launchDateWithGuard = (targetDateKey: string): void => {
      if (activeDailyCheckpoint && inProgress.dateKey && targetDateKey !== inProgress.dateKey) {
        const resumeDateKey = inProgress.dateKey;
        openDailyOverwriteConfirmModal(container, {
          savedPuzzleNumber: inProgress.puzzleNumber,
          savedRound: inProgress.round,
          savedRoundsCount: inProgress.roundsCount,
          targetPuzzleNumber: getDailyPuzzleNumber(targetDateKey),
          onResumeSaved: () => {
            closeDialog();
            onPlayDate(resumeDateKey);
          },
          onConfirmReplace: () => {
            clearDailyCheckpoint(country);
            closeDialog();
            onPlayDate(targetDateKey);
          },
        });
        return;
      }
      closeDialog();
      onPlayDate(targetDateKey);
    };

    const controls = createArchiveControls({
      availableMonthKeys,
      locale,
      inProgressDateKey: inProgress.dateKey,
      nextUnplayedDateKey,
      isAllCaughtUp,
      onPlayNextUnplayed: () => {
        if (!nextUnplayedDateKey) return;
        launchDateWithGuard(nextUnplayedDateKey);
      },
      onJumpToNearestUnplayedMonth: () => {
        if (!nearestUnplayedMonth) return;
        displayedMonthKey = nearestUnplayedMonth.monthKey;
        selectedDateKey = nearestUnplayedMonth.dateKey;
        renderMonth({ announceMonth: true, focusSelected: true });
      },
    });

    const calendarGridEl = el("div", {
      id: "daily-hub-archive-grid",
      className: "grid grid-cols-7 gap-1 sm:gap-1.5",
      attrs: { role: "group" },
    });

    const dayDetail = createArchiveDayDetail({
      storage,
      todayDateKey,
      locale,
      inProgress,
      getSelectedDateKey: () => selectedDateKey,
      onViewSelected: (dateKey) => {
        closeDialog();
        onViewResult(dateKey);
      },
      onLaunchSelected: launchDateWithGuard,
    });
    selectedDayBar = dayDetail.selectedDayBar;

    const renderedDayEntries = new Map<string, RenderedDayEntry>();

    const selectDayInCurrentMonth = (
      nextDateKey: string,
      selectOptions: { focusSelected?: boolean } = {},
    ): void => {
      const previousDateKey = selectedDateKey;
      if (previousDateKey === nextDateKey) return;

      const prevEntry = renderedDayEntries.get(previousDateKey);
      const nextEntry = renderedDayEntries.get(nextDateKey);
      selectedDateKey = nextDateKey;

      if (!prevEntry || !nextEntry) {
        renderMonth({ focusSelected: selectOptions.focusSelected });
        dayDetail.announceSelectedDay(nextDateKey);
        return;
      }

      applyDaySelectionState(prevEntry, false, unplayedOnly);
      applyDaySelectionState(nextEntry, true, unplayedOnly);
      dayDetail.renderSelectedDayBar();

      if (selectOptions.focusSelected) {
        nextEntry.button.focus();
      }
      dayDetail.announceSelectedDay(nextDateKey);
    };

    const renderMonth = (
      renderOptions: {
        announceMonth?: boolean;
        focusSelected?: boolean;
        statusPrefix?: string;
      } = {},
    ): void => {
      const grid = buildDailyArchiveMonthGrid(displayedMonthKey, todayDateKey);
      if (!grid) return;

      renderedDayEntries.clear();

      displayedMonthKey = grid.monthKey;
      controls.monthSelect.value = grid.monthKey;
      controls.jumpTodayBtn.hidden = grid.monthKey === todayMonthKey;

      const unplayedInMonth = grid.validDateKeys.filter(
        (key) => getDailyResultForDate(storage, key) === null,
      );

      if (!grid.validDateKeys.includes(selectedDateKey)) {
        selectedDateKey =
          unplayedOnly && unplayedInMonth.length > 0
            ? (unplayedInMonth[unplayedInMonth.length - 1] ?? todayDateKey)
            : grid.monthKey === todayMonthKey
              ? todayDateKey
              : (grid.validDateKeys[grid.validDateKeys.length - 1] ?? todayDateKey);
      } else if (
        unplayedOnly &&
        unplayedInMonth.length > 0 &&
        getDailyResultForDate(storage, selectedDateKey) !== null
      ) {
        selectedDateKey = unplayedInMonth[unplayedInMonth.length - 1] ?? selectedDateKey;
      }

      const wasMonthEmptyHidden = controls.monthEmptyBannerEl.hidden;
      if (unplayedOnly && unplayedInMonth.length === 0 && !isAllCaughtUp) {
        nearestUnplayedMonth = findNearestMonthWithUnplayedDaily(
          grid.monthKey,
          todayDateKey,
          storage.history,
        );
        if (nearestUnplayedMonth) {
          const parsedNearest = parseArchiveMonthKey(nearestUnplayedMonth.monthKey);
          const nearestLabel = parsedNearest
            ? formatArchiveMonthLabel(parsedNearest.year, parsedNearest.month, locale)
            : nearestUnplayedMonth.monthKey;
          controls.monthEmptyJumpBtn.textContent = t("modals.daily.jumpToUnplayedMonth", {
            monthLabel: nearestLabel,
          });
          controls.monthEmptyJumpBtn.dataset["targetMonthKey"] = nearestUnplayedMonth.monthKey;
          controls.monthEmptyJumpBtn.dataset["targetDateKey"] = nearestUnplayedMonth.dateKey;
          controls.monthEmptyBannerEl.hidden = false;
        } else {
          controls.monthEmptyBannerEl.hidden = true;
        }
      } else {
        nearestUnplayedMonth = null;
        controls.monthEmptyBannerEl.hidden = true;
      }
      const monthEmptyBecameVisible = wasMonthEmptyHidden && !controls.monthEmptyBannerEl.hidden;

      calendarGridEl.dataset["unplayedFilter"] = unplayedOnly ? "true" : "false";

      const monthLabel = formatArchiveMonthLabel(grid.year, grid.month, locale);
      const monthCompleted = grid.validDateKeys.filter(
        (key) => getDailyResultForDate(storage, key) !== null,
      ).length;
      const monthTotal = grid.validDateKeys.length;

      controls.monthCounterBadge.textContent = t("modals.daily.archiveCompletedCount", {
        completed: formatNumber(monthCompleted),
        total: formatNumber(monthTotal),
      });
      calendarGridEl.setAttribute("aria-label", t("modals.daily.calendarGridAria", { monthLabel }));

      const { cells, selectedButtonEl } = buildArchiveMonthCells({
        grid,
        storage,
        locale,
        selectedDateKey,
        unplayedOnly,
        inProgress,
        renderedDayEntries,
        onSelectDay: (dateKey) => selectDayInCurrentMonth(dateKey, { focusSelected: true }),
      });

      calendarGridEl.replaceChildren(...cells);
      dayDetail.renderSelectedDayBar();

      // Re-enable any newly available month button first so boundary navigation
      // (including 2-month archives) can transfer focus to the opposite enabled button.
      if (grid.hasPrevMonth) {
        controls.prevMonthBtn.disabled = false;
      }
      if (grid.hasNextMonth) {
        controls.nextMonthBtn.disabled = false;
      }
      setDisabledPreservingFocus(
        controls.prevMonthBtn,
        !grid.hasPrevMonth,
        controls.nextMonthBtn,
        controls.monthSelect,
        selectedButtonEl,
      );
      setDisabledPreservingFocus(
        controls.nextMonthBtn,
        !grid.hasNextMonth,
        controls.prevMonthBtn,
        controls.monthSelect,
        selectedButtonEl,
      );

      const announcements: string[] = [];
      if (renderOptions.statusPrefix) {
        announcements.push(renderOptions.statusPrefix);
      }
      if (renderOptions.announceMonth) {
        announcements.push(
          t("modals.daily.monthChangedSr", {
            monthLabel,
            completed: formatNumber(monthCompleted),
            total: formatNumber(monthTotal),
          }),
        );
      }
      if (monthEmptyBecameVisible) {
        announcements.push(t("modals.daily.noUnplayedInMonth"));
      }
      if (announcements.length > 0) {
        announcePolite(announcements.join(" "));
      }

      if (renderOptions.focusSelected && selectedButtonEl) {
        selectedButtonEl.focus();
      }
    };

    const navigateToMonth = (targetMonthKey: string, focusSelected = false): void => {
      if (targetMonthKey === displayedMonthKey) return;
      displayedMonthKey = targetMonthKey;
      renderMonth({ announceMonth: true, focusSelected });
    };

    controls.prevMonthBtn.addEventListener("click", () => {
      const grid = buildDailyArchiveMonthGrid(displayedMonthKey, todayDateKey);
      if (grid?.prevMonthKey) {
        navigateToMonth(grid.prevMonthKey);
      }
    });

    controls.nextMonthBtn.addEventListener("click", () => {
      const grid = buildDailyArchiveMonthGrid(displayedMonthKey, todayDateKey);
      if (grid?.nextMonthKey) {
        navigateToMonth(grid.nextMonthKey);
      }
    });

    controls.monthSelect.addEventListener("change", () => {
      navigateToMonth(controls.monthSelect.value);
    });

    controls.jumpTodayBtn.addEventListener("click", () => {
      displayedMonthKey = todayMonthKey;
      selectedDateKey = todayDateKey;
      renderMonth({ announceMonth: true, focusSelected: true });
    });

    controls.unplayedToggleBtn.addEventListener("click", () => {
      unplayedOnly = !unplayedOnly;
      controls.unplayedToggleBtn.setAttribute("aria-pressed", unplayedOnly ? "true" : "false");
      controls.unplayedToggleBtn.className = getUnplayedToggleClass(unplayedOnly);
      renderMonth({
        statusPrefix: t(
          unplayedOnly ? "modals.daily.filterEnabledSr" : "modals.daily.filterDisabledSr",
        ),
      });
    });

    attachArchiveGridKeyboardNavigation({
      calendarGridEl,
      todayDateKey,
      storage,
      getDisplayedMonthKey: () => displayedMonthKey,
      getSelectedDateKey: () => selectedDateKey,
      isUnplayedOnly: () => unplayedOnly,
      navigateToMonth,
      selectDateAcrossMonths: (nextDateKey, targetMonthKey) => {
        selectedDateKey = nextDateKey;
        displayedMonthKey = targetMonthKey;
        renderMonth({ announceMonth: true, focusSelected: true });
      },
      selectDayInCurrentMonth,
    });

    renderMonth();

    archiveNavBar = controls.navBar;
    archiveFilterBar = controls.filterBar;

    const streakCaptionEl = el("p", {
      id: "daily-archive-streak-caption",
      className: "text-center text-[11px] leading-snug text-slate-400 pt-0.5",
    });
    setFooterHint(streakCaptionEl, t("modals.daily.footerArchiveHint"));

    const freezeStripEl = createStreakFreezeStrip({
      id: "daily-archive-freeze-strip",
      streakFreezes: storage.streakFreezes,
      streakFreezeProgress: storage.streakFreezeProgress,
    });

    archivePanelChildren = [
      el(
        "section",
        {
          className: "flex flex-col gap-1.5 sm:gap-2",
          attrs: { "aria-label": t("modals.daily.calendarRegionAria") },
        },
        freezeStripEl,
        controls.monthEmptyBannerEl,
        controls.weekdayHeaderRow,
        calendarGridEl,
        streakCaptionEl,
      ),
    ];
  }

  const archivePanel = el(
    "div",
    {
      id: "daily-hub-panel-archive",
      className: "flex flex-col gap-2",
      attrs: {
        role: "tabpanel",
        "aria-labelledby": "daily-hub-tab-archive",
      },
    },
    ...archivePanelChildren,
  );

  return { archivePanel, archiveNavBar, archiveFilterBar, selectedDayBar };
}
