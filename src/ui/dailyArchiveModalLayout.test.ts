import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetI18nForTests, setLocale } from "@/i18n";
import { loadDailyChallengeState, recordDailyChallengeResult } from "@/network/storage";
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
});
