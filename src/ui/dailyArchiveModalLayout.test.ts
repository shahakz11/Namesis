import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetI18nForTests, setLocale } from "@/i18n";
import { recordDailyChallengeResult } from "@/network/matchRecorder";
import { loadDailyChallengeState } from "@/network/storage/dailyHistory";
import { openExitConfirmModal } from "./exitConfirmDialog";
import { openDailyHubModal, openHowToPlayModal } from "./modals";

vi.mock("canvas-confetti", () => ({ default: vi.fn() }));
vi.mock("qrcode", () => ({ default: { toCanvas: vi.fn() } }));

describe("Daily Archive modal pinned footer & compact dialog chrome", () => {
  let root: HTMLElement;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    resetI18nForTests();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    root.remove();
    vi.restoreAllMocks();
  });

  it("pins #daily-archive-selected-bar inside the non-scrolling modal footer on the Archive tab and toggles cleanly with the Stats footer strip", () => {
    recordDailyChallengeResult(
      {
        dateKey: "2026-12-29",
        puzzleNumber: 363,
        score: 310,
        rank: 1,
        rounds: ["legendary", "rare", "rare", "familiar", "very_rare"],
      },
      Date.parse("2026-12-29T18:00:00Z"),
      "IL",
    );
    const storage = loadDailyChallengeState(Date.parse("2026-12-30T12:00:00Z"), "IL");

    const handle = openDailyHubModal(root, {
      country: "IL",
      todayDateKey: "2026-12-30",
      storage,
      initialTab: "archive",
      onPlayDate: vi.fn(),
      onViewResult: vi.fn(),
    });

    const dialog = handle.element;
    const scrollBody = dialog.querySelector<HTMLElement>(".namesis-dialog-scroll-body");
    const footerWrapper = dialog.querySelector<HTMLElement>(".namesis-dialog-footer");
    const selectedBar = dialog.querySelector<HTMLElement>("#daily-archive-selected-bar");
    const actionBtn = dialog.querySelector<HTMLButtonElement>("#daily-archive-action-btn");
    const statsFooter = dialog.querySelector<HTMLElement>("#daily-hub-stats-footer");
    const streakCaption = dialog.querySelector<HTMLElement>("#daily-archive-streak-caption");
    const archivePanel = dialog.querySelector<HTMLElement>("#daily-hub-panel-archive");

    expect(scrollBody).not.toBeNull();
    expect(footerWrapper).not.toBeNull();
    expect(selectedBar).not.toBeNull();
    expect(actionBtn).not.toBeNull();
    expect(statsFooter).not.toBeNull();
    expect(streakCaption).not.toBeNull();

    // Selected-day bar is pinned in the non-scrolling footer, NOT inside the scrolling archive panel
    expect(footerWrapper?.contains(selectedBar)).toBe(true);
    expect(scrollBody?.contains(selectedBar)).toBe(false);
    expect(selectedBar?.hidden).toBe(false);
    expect(statsFooter?.hidden).toBe(true);

    // Compact streak disclaimer caption sits beneath the calendar grid inside archivePanel
    expect(archivePanel?.contains(streakCaption)).toBe(true);
    expect(streakCaption?.textContent?.trim().length).toBeGreaterThan(0);

    // Dataset attributes expose active tab and archive presence for landscape CSS grid
    expect(dialog.dataset["activeTab"]).toBe("archive");
    expect(dialog.dataset["hasArchive"]).toBe("true");

    // Switching to Stats tab restores the Stats footer strip and hides the selected-day bar
    dialog.querySelector<HTMLButtonElement>("#daily-hub-tab-stats")?.click();
    expect(dialog.dataset["activeTab"]).toBe("stats");
    expect(statsFooter?.hidden).toBe(false);
    expect(selectedBar?.hidden).toBe(true);
    expect(dialog.querySelector<HTMLButtonElement>("#btn-daily-hub-footer-switch")?.hidden).toBe(
      false,
    );

    // Switching back to Archive tab pins the selected-day bar again
    dialog.querySelector<HTMLButtonElement>("#daily-hub-tab-archive")?.click();
    expect(dialog.dataset["activeTab"]).toBe("archive");
    expect(statsFooter?.hidden).toBe(true);
    expect(selectedBar?.hidden).toBe(false);

    handle.close();
  });

  it("applies narrow-phone dialog margin, padding, calendar grid gap, and shared dialog compaction hook classes", () => {
    const storage = loadDailyChallengeState(Date.parse("2026-12-30T12:00:00Z"), "IL");
    const hubHandle = openDailyHubModal(root, {
      country: "IL",
      todayDateKey: "2026-12-30",
      storage,
      initialTab: "archive",
      onPlayDate: vi.fn(),
      onViewResult: vi.fn(),
    });

    const dialog = hubHandle.element;
    expect(dialog.className).toContain("w-[calc(100%-0.5rem)]");
    expect(dialog.className).toContain("sm:w-[calc(100%-2rem)]");
    expect(dialog.className).toContain("px-2.5");
    expect(dialog.className).toContain("sm:p-6");
    expect(dialog.querySelector(".namesis-dialog-header")).not.toBeNull();
    expect(dialog.querySelector(".namesis-dialog-scroll-wrapper")).not.toBeNull();
    expect(dialog.querySelector(".namesis-dialog-scroll-body")).not.toBeNull();
    expect(dialog.querySelector(".namesis-dialog-footer")).not.toBeNull();

    const grid = dialog.querySelector<HTMLElement>("#daily-hub-archive-grid");
    expect(grid?.className).toContain("gap-1");
    expect(grid?.className).toContain("sm:gap-1.5");
    hubHandle.close();

    // Shared dialogs (e.g. How-to-Play) also receive the same compaction hook classes
    const htpHandle = openHowToPlayModal(root);
    expect(htpHandle.element.querySelector(".namesis-dialog-header")).not.toBeNull();
    expect(htpHandle.element.querySelector(".namesis-dialog-scroll-wrapper")).not.toBeNull();
    expect(htpHandle.element.querySelector(".namesis-dialog-footer")).not.toBeNull();
    htpHandle.close();
  });

  it("preserves roving calendar keyboard navigation and pinned action button behavior in LTR and RTL", async () => {
    for (const locale of ["en", "he"] as const) {
      await setLocale(locale);
      const storage = loadDailyChallengeState(Date.parse("2026-12-30T12:00:00Z"), "IL");
      const onPlayDate = vi.fn();

      const handle = openDailyHubModal(root, {
        country: "IL",
        todayDateKey: "2026-12-30",
        storage,
        initialTab: "archive",
        onPlayDate,
        onViewResult: vi.fn(),
      });

      const grid = handle.element.querySelector<HTMLElement>("#daily-hub-archive-grid");
      const todayBtn = grid?.querySelector<HTMLButtonElement>('button[data-date-key="2026-12-30"]');
      expect(todayBtn).not.toBeNull();
      expect(todayBtn?.getAttribute("aria-pressed")).toBe("true");

      todayBtn?.focus();
      // In LTR ArrowLeft moves to previous day (Dec 29); in RTL ArrowRight moves to previous day
      const prevKey = locale === "he" ? "ArrowRight" : "ArrowLeft";
      todayBtn?.dispatchEvent(new KeyboardEvent("keydown", { key: prevKey, bubbles: true }));

      const prevDayBtn = grid?.querySelector<HTMLButtonElement>(
        'button[data-date-key="2026-12-29"]',
      );
      expect(prevDayBtn?.getAttribute("aria-pressed")).toBe("true");

      const actionBtn = handle.element.querySelector<HTMLButtonElement>(
        "#daily-archive-action-btn",
      );
      expect(actionBtn?.dataset["dateKey"]).toBe("2026-12-29");
      actionBtn?.click();
      expect(onPlayDate).toHaveBeenCalledWith("2026-12-29");
    }
  });

  it("defines short-viewport compaction and landscape two-column Daily Archive CSS rules in src/styles/main.css", () => {
    const css = readFileSync(resolve(process.cwd(), "src/styles/main.css"), "utf8");
    expect(css).toContain("@media (max-height: 500px)");
    expect(css).toContain("max-height: 96dvh");
    expect(css).toContain("@media (min-width: 640px) and (max-height: 500px)");
    expect(css).toContain(
      'dialog#daily-hub-modal[open][data-active-tab="archive"][data-has-archive="true"]',
    );
    expect(css).toContain("max-width: 48rem");
  });

  it("uses flexible min-height classes on active, blank, and disabled cells and scalable rem sizing on Today labels", async () => {
    await setLocale("en");
    // Use 2026-12-30 so Dec 2026 has leading blank slots (Dec 1 is Tuesday) AND a disabled future day (Dec 31)
    const storage = loadDailyChallengeState(Date.parse("2026-12-30T12:00:00Z"), "IL");
    const handle = openDailyHubModal(root, {
      country: "IL",
      todayDateKey: "2026-12-30",
      storage,
      initialTab: "archive",
      onPlayDate: vi.fn(),
      onViewResult: vi.fn(),
    });

    const grid = handle.element.querySelector<HTMLElement>("#daily-hub-archive-grid");
    expect(grid).not.toBeNull();

    const blankCells = Array.from(
      grid!.querySelectorAll<HTMLDivElement>('div[aria-hidden="true"]'),
    );
    const disabledBtns = Array.from(
      grid!.querySelectorAll<HTMLButtonElement>('button[data-archive-status="disabled"]'),
    );
    const activeBtns = Array.from(
      grid!.querySelectorAll<HTMLButtonElement>("button[data-date-key]"),
    );

    expect(blankCells.length).toBeGreaterThan(0);
    expect(disabledBtns.length).toBeGreaterThan(0);
    expect(activeBtns.length).toBeGreaterThan(0);

    for (const cell of [...blankCells, ...disabledBtns, ...activeBtns]) {
      const tokens = cell.className.split(/\s+/);
      expect(tokens).toContain("min-h-11");
      expect(tokens).toContain("sm:min-h-12");
      expect(tokens).not.toContain("h-11");
      expect(tokens).not.toContain("sm:h-12");
    }

    for (const btn of [...disabledBtns, ...activeBtns]) {
      expect(btn.className.split(/\s+/)).toContain("py-1");
    }

    const todayBtn = grid!.querySelector<HTMLButtonElement>('button[data-date-key="2026-12-30"]')!;
    const todayLabelSpan = Array.from(todayBtn.querySelectorAll("span")).find(
      (span) => span.textContent === "Today",
    );
    expect(todayLabelSpan).toBeDefined();
    expect(todayLabelSpan!.className).toContain("text-[0.625rem]");
    expect(todayLabelSpan!.className).not.toContain("text-[9px]");

    handle.close();
  });

  it("keeps the checkmark icon, scalable Today label, and SC 2.5.3 aria-label prefix on completed Today cells in en and he", async () => {
    for (const { locale, expectedToday } of [
      { locale: "en" as const, expectedToday: "Today" },
      { locale: "he" as const, expectedToday: "היום" },
    ]) {
      localStorage.clear();
      await setLocale(locale);
      recordDailyChallengeResult(
        {
          dateKey: "2026-12-30",
          puzzleNumber: 364,
          score: 410,
          rank: 1,
          rounds: ["legendary", "very_rare", "rare", "familiar", "rare"],
        },
        Date.parse("2026-12-30T18:00:00Z"),
        "IL",
      );
      const storage = loadDailyChallengeState(Date.parse("2026-12-30T18:30:00Z"), "IL");

      const handle = openDailyHubModal(root, {
        country: "IL",
        todayDateKey: "2026-12-30",
        storage,
        initialTab: "archive",
        onPlayDate: vi.fn(),
        onViewResult: vi.fn(),
      });

      const grid = handle.element.querySelector<HTMLElement>("#daily-hub-archive-grid")!;
      const todayBtn = grid.querySelector<HTMLButtonElement>('button[data-date-key="2026-12-30"]')!;
      expect(todayBtn).not.toBeNull();
      expect(todayBtn.dataset["archiveStatus"]).toBe("completed");
      expect(todayBtn.querySelector("svg")).not.toBeNull();

      const todayLabelSpan = Array.from(todayBtn.querySelectorAll("span")).find(
        (span) => span.children.length === 0 && span.textContent === expectedToday,
      );
      expect(todayLabelSpan).toBeDefined();
      expect(todayLabelSpan!.className).toContain("text-[0.625rem]");
      expect(todayLabelSpan!.className).not.toContain("text-[9px]");

      // Preserve PR #397 SC 2.5.3 visible label prefix in aria-label
      expect(todayBtn.textContent?.replace(/\s+/g, " ").trim()).toBe(`30 ${expectedToday}`);
      expect(todayBtn.getAttribute("aria-label")?.startsWith(`30 ${expectedToday} — `)).toBe(true);
      expect(todayBtn.getAttribute("aria-current")).toBe("date");

      handle.close();
    }
  });

  it('sets aria-current="date" exclusively on Today across unplayed/completed states, selection changes, past months, and Jump to Today', async () => {
    for (const completed of [false, true]) {
      localStorage.clear();
      await setLocale("en");
      if (completed) {
        recordDailyChallengeResult(
          {
            dateKey: "2026-12-30",
            puzzleNumber: 364,
            score: 380,
            rank: 1,
            rounds: ["legendary", "rare", "rare", "familiar", "very_rare"],
          },
          Date.parse("2026-12-30T15:00:00Z"),
          "IL",
        );
      }
      const storage = loadDailyChallengeState(Date.parse("2026-12-30T16:00:00Z"), "IL");

      const handle = openDailyHubModal(root, {
        country: "IL",
        todayDateKey: "2026-12-30",
        storage,
        initialTab: "archive",
        onPlayDate: vi.fn(),
        onViewResult: vi.fn(),
      });

      const dialog = handle.element;
      const grid = dialog.querySelector<HTMLElement>("#daily-hub-archive-grid")!;

      // Only Today has aria-current="date"
      const currentBtns = Array.from(grid.querySelectorAll<HTMLButtonElement>("[aria-current]"));
      expect(currentBtns).toHaveLength(1);
      expect(currentBtns[0]?.dataset["dateKey"]).toBe("2026-12-30");
      expect(currentBtns[0]?.getAttribute("aria-current")).toBe("date");
      expect(currentBtns[0]?.getAttribute("aria-pressed")).toBe("true");

      // Moving selection to another day updates aria-pressed only and keeps aria-current="date" on Today
      const prevDayBtn = grid.querySelector<HTMLButtonElement>(
        'button[data-date-key="2026-12-29"]',
      )!;
      prevDayBtn.click();
      expect(prevDayBtn.getAttribute("aria-pressed")).toBe("true");
      expect(prevDayBtn.getAttribute("aria-current")).toBeNull();
      const todayBtn = grid.querySelector<HTMLButtonElement>('button[data-date-key="2026-12-30"]')!;
      expect(todayBtn.getAttribute("aria-pressed")).toBe("false");
      expect(todayBtn.getAttribute("aria-current")).toBe("date");

      // Switching to a past month without Today must not set aria-current="date" on any button
      const monthSelect = dialog.querySelector<HTMLSelectElement>("#daily-archive-month-select")!;
      monthSelect.value = "2026-11";
      monthSelect.dispatchEvent(new Event("change", { bubbles: true }));
      expect(grid.querySelectorAll("[aria-current]")).toHaveLength(0);

      // Clicking Jump to Today restores aria-current="date" on Today and selects it
      const jumpTodayBtn = dialog.querySelector<HTMLButtonElement>("#daily-archive-jump-today")!;
      expect(jumpTodayBtn.hidden).toBe(false);
      jumpTodayBtn.click();
      const restoredCurrentBtns = Array.from(
        grid.querySelectorAll<HTMLButtonElement>("[aria-current]"),
      );
      expect(restoredCurrentBtns).toHaveLength(1);
      expect(restoredCurrentBtns[0]?.dataset["dateKey"]).toBe("2026-12-30");
      expect(restoredCurrentBtns[0]?.getAttribute("aria-current")).toBe("date");
      expect(restoredCurrentBtns[0]?.getAttribute("aria-pressed")).toBe("true");

      handle.close();
    }
  });

  it("mounts #daily-hub-tablist in the dialog header subbar, toggles pinned archive toolbars by tab, and marks weekday headers sticky", () => {
    const storage = loadDailyChallengeState(Date.parse("2026-12-30T12:00:00Z"), "IL");
    const handle = openDailyHubModal(root, {
      country: "IL",
      todayDateKey: "2026-12-30",
      storage,
      initialTab: "archive",
      onPlayDate: vi.fn(),
      onViewResult: vi.fn(),
    });

    const dialog = handle.element;
    const header = dialog.querySelector<HTMLElement>(".namesis-dialog-header");
    const headerSubbar = dialog.querySelector<HTMLElement>(".namesis-dialog-header-subbar");
    const scrollBody = dialog.querySelector<HTMLElement>(".namesis-dialog-scroll-body");
    const tabList = dialog.querySelector<HTMLElement>("#daily-hub-tablist");
    const navBar = dialog.querySelector<HTMLElement>("#daily-archive-nav-bar");
    const filterBar = dialog.querySelector<HTMLElement>("#daily-archive-filter-bar");
    const weekdays = dialog.querySelector<HTMLElement>("#daily-archive-weekdays");

    expect(header).not.toBeNull();
    expect(headerSubbar).not.toBeNull();
    expect(scrollBody).not.toBeNull();
    expect(tabList).not.toBeNull();
    expect(navBar).not.toBeNull();
    expect(filterBar).not.toBeNull();
    expect(weekdays).not.toBeNull();

    // Tab list is mounted in the dialog header slot, outside the scroll body
    expect(header?.contains(tabList)).toBe(true);
    expect(headerSubbar?.contains(tabList)).toBe(true);
    expect(scrollBody?.contains(tabList)).toBe(false);

    // Archive toolbars sit outside the scroll body and toggle with active tab
    expect(scrollBody?.contains(navBar)).toBe(false);
    expect(scrollBody?.contains(filterBar)).toBe(false);
    expect(navBar?.hidden).toBe(false);
    expect(filterBar?.hidden).toBe(false);

    // Weekday header row sits inside the scroll body with sticky class
    expect(scrollBody?.contains(weekdays)).toBe(true);
    expect(weekdays?.classList.contains("daily-archive-weekday-header")).toBe(true);

    // Switching to Stats hides archive toolbars while keeping tablist in header
    dialog.querySelector<HTMLButtonElement>("#daily-hub-tab-stats")?.click();
    expect(navBar?.hidden).toBe(true);
    expect(filterBar?.hidden).toBe(true);
    expect(headerSubbar?.contains(tabList)).toBe(true);

    // Switching back to Archive restores archive toolbars
    dialog.querySelector<HTMLButtonElement>("#daily-hub-tab-archive")?.click();
    expect(navBar?.hidden).toBe(false);
    expect(filterBar?.hidden).toBe(false);

    handle.close();
  });

  it("applies opaque .namesis-dialog-surface instead of .glass-card-highlight to shared dialogs and defines >=0.95 top opacity in main.css", () => {
    const storage = loadDailyChallengeState(Date.parse("2026-12-30T12:00:00Z"), "IL");
    const hubHandle = openDailyHubModal(root, {
      country: "IL",
      todayDateKey: "2026-12-30",
      storage,
      initialTab: "archive",
      onPlayDate: vi.fn(),
      onViewResult: vi.fn(),
    });
    expect(hubHandle.element.classList.contains("namesis-dialog-surface")).toBe(true);
    expect(hubHandle.element.classList.contains("glass-card-highlight")).toBe(false);
    hubHandle.close();

    const htpHandle = openHowToPlayModal(root);
    expect(htpHandle.element.classList.contains("namesis-dialog-surface")).toBe(true);
    expect(htpHandle.element.classList.contains("glass-card-highlight")).toBe(false);
    htpHandle.close();

    const exitHandle = openExitConfirmModal(root, {
      isHost: false,
      onConfirm: vi.fn(),
    });
    expect(exitHandle.element.classList.contains("namesis-dialog-surface")).toBe(true);
    expect(exitHandle.element.classList.contains("glass-card-highlight")).toBe(false);
    exitHandle.close();

    const css = readFileSync(resolve(process.cwd(), "src/styles/main.css"), "utf8");
    const surfaceRule = css.match(/\.namesis-dialog-surface\s*\{[\s\S]*?\}/);
    expect(surfaceRule).not.toBeNull();
    const topAlphaMatch = surfaceRule![0].match(
      /rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*([0-9.]+)\s*\)/,
    );
    expect(topAlphaMatch).not.toBeNull();
    expect(Number(topAlphaMatch![1])).toBeGreaterThanOrEqual(0.95);

    // Landscape rules inline the header subbar and place #daily-archive-filter-bar in column 2
    expect(css).toContain(".namesis-dialog-header--with-subbar");
    expect(css).toContain("> #daily-archive-filter-bar");
    expect(css).toContain(".daily-archive-weekday-header");
  });
});
