import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DAILY_LAUNCH_DATE_KEY,
  getDailyDateKey,
  getDailyPuzzleNumber,
  getPreviousDateKey,
} from "@/engine/dailyDate";
import { resetI18nForTests, setLocale } from "@/i18n";
import { recordDailyChallengeResult } from "@/network/matchRecorder";
import { loadDailyChallengeState } from "@/network/storage/dailyHistory";
import { mountNamesisApp } from "./app";
import { createDailyRarityGrid } from "./components/dailyRarityGrid";
import {
  openDailyHubModal,
  openDailySummaryModal,
  resetArchiveDateFormatterCacheForTests,
} from "./modals";

vi.mock("canvas-confetti", () => ({ default: vi.fn() }));

describe("Daily Challenge UI", () => {
  let root: HTMLElement;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    resetI18nForTests();
    localStorage.clear();
    window.history.replaceState(null, "", "/");
    root.remove();
    vi.restoreAllMocks();
  });

  it("opens the Daily Hub modal from #home-daily-card even when today's puzzle is unplayed and displays empty state", async () => {
    const dispose = mountNamesisApp(root);

    const hubBtn = root.querySelector<HTMLButtonElement>("#btn-daily-hub");
    expect(hubBtn).not.toBeNull();
    expect(hubBtn?.textContent).toContain("ארכיון וסטטיסטיקה");
    hubBtn?.click();

    await vi.waitFor(() => {
      expect(root.querySelector("#daily-hub-modal")).not.toBeNull();
    });

    const modal = root.querySelector<HTMLDialogElement>("#daily-hub-modal");
    expect(modal?.getAttribute("aria-modal")).toBe("true");
    expect(modal?.querySelector("#daily-hub-tablist")?.getAttribute("role")).toBe("tablist");
    expect(modal?.querySelector("#daily-hub-tab-stats")?.getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(modal?.querySelector("#daily-hub-stats-empty")).not.toBeNull();
    expect(modal?.querySelector<HTMLElement>("#daily-hub-panel-archive")?.hidden).toBe(true);

    dispose();
  });

  it("supports keyboard tab navigation, renders career stats + 6-tier rarity bars, and handles archive interactions", () => {
    const todayKey = "2026-05-12";
    const yesterdayKey = getPreviousDateKey(todayKey);
    const twoDaysAgoKey = getPreviousDateKey(yesterdayKey);

    recordDailyChallengeResult(
      {
        dateKey: twoDaysAgoKey,
        puzzleNumber: getDailyPuzzleNumber(twoDaysAgoKey),
        score: 340,
        rank: 2,
        rounds: ["very_rare", "rare", "familiar", "mainstream", "miss"],
      },
      Date.parse("2026-05-10T12:00:00Z"),
      "IL",
    );
    recordDailyChallengeResult(
      {
        dateKey: yesterdayKey,
        puzzleNumber: getDailyPuzzleNumber(yesterdayKey),
        score: 460,
        rank: 1,
        rounds: ["legendary", "legendary", "very_rare", "rare", "familiar"],
      },
      Date.parse("2026-05-11T12:00:00Z"),
      "IL",
    );

    const storage = loadDailyChallengeState(Date.parse("2026-05-12T12:00:00Z"), "IL");
    const onPlayDate = vi.fn();
    const onViewResult = vi.fn();

    const handle = openDailyHubModal(root, {
      country: "IL",
      todayDateKey: todayKey,
      storage,
      onPlayDate,
      onViewResult,
    });

    const modal = handle.element;
    expect(modal.querySelector("#daily-stat-played")?.textContent).toContain("2");
    expect(modal.querySelector("#daily-stat-winrate")?.textContent).toContain("50%");
    expect(modal.querySelector("#daily-stat-current-streak")?.textContent).toContain("2");
    expect(modal.querySelector("#daily-stat-best-streak")?.textContent).toContain("2");
    expect(modal.querySelector("#daily-stat-avg-score")?.textContent).toContain("400");
    expect(modal.querySelector("#daily-stat-best-score")?.textContent).toContain("460");

    // Verify all 6 rarity tiers are rendered with accurate counts
    const expectedCounts: Record<string, string> = {
      legendary: "2",
      very_rare: "2",
      rare: "2",
      familiar: "2",
      mainstream: "1",
      miss: "1",
    };
    for (const [tier, expected] of Object.entries(expectedCounts)) {
      const row = modal.querySelector<HTMLElement>(`[data-rarity-tier="${tier}"]`);
      expect(row).not.toBeNull();
      expect(row?.dataset["rarityCount"]).toBe(expected);
    }

    // Keyboard switch to Archive tab using ArrowLeft
    const tabList = modal.querySelector<HTMLElement>("#daily-hub-tablist")!;
    const statsTab = modal.querySelector<HTMLButtonElement>("#daily-hub-tab-stats")!;
    const archiveTab = modal.querySelector<HTMLButtonElement>("#daily-hub-tab-archive")!;
    statsTab.focus();
    tabList.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));

    expect(archiveTab.getAttribute("aria-selected")).toBe("true");
    expect(statsTab.getAttribute("aria-selected")).toBe("false");
    expect(document.activeElement).toBe(archiveTab);
    expect(modal.querySelector<HTMLElement>("#daily-hub-panel-stats")?.hidden).toBe(true);
    expect(modal.querySelector<HTMLElement>("#daily-hub-panel-archive")?.hidden).toBe(false);

    // Archive grid shows the current month bounded between launch and today
    const archiveBtns = Array.from(
      modal.querySelectorAll<HTMLButtonElement>("#daily-hub-archive-grid button[data-date-key]"),
    );
    expect(archiveBtns.length).toBeGreaterThan(0);
    expect(
      archiveBtns.every((btn) => {
        const key = btn.dataset["dateKey"] ?? "";
        return key >= DAILY_LAUNCH_DATE_KEY && key <= todayKey;
      }),
    ).toBe(true);

    // Select a completed date and click View Result in the selected-day action bar
    const completedBtn = modal.querySelector<HTMLButtonElement>(
      `#daily-hub-archive-grid button[data-date-key="${yesterdayKey}"]`,
    )!;
    expect(completedBtn.dataset["archiveStatus"]).toBe("completed");
    completedBtn.click();
    const actionBtn = modal.querySelector<HTMLButtonElement>("#daily-archive-action-btn")!;
    expect(actionBtn.dataset["dateKey"]).toBe(yesterdayKey);
    expect(actionBtn.dataset["action"]).toBe("view");
    actionBtn.click();
    expect(onViewResult).toHaveBeenCalledWith(yesterdayKey);
    expect(onPlayDate).not.toHaveBeenCalled();

    // Reopen on Archive tab, select an unplayed date, and click Play in the action bar
    const handle2 = openDailyHubModal(root, {
      country: "IL",
      todayDateKey: todayKey,
      storage,
      initialTab: "archive",
      onPlayDate,
      onViewResult,
    });
    const unplayedDate = getPreviousDateKey(twoDaysAgoKey);
    const unplayedBtn = handle2.element.querySelector<HTMLButtonElement>(
      `#daily-hub-archive-grid button[data-date-key="${unplayedDate}"]`,
    )!;
    expect(unplayedBtn.dataset["archiveStatus"]).toBe("unplayed");
    unplayedBtn.click();
    const actionBtn2 = handle2.element.querySelector<HTMLButtonElement>(
      "#daily-archive-action-btn",
    )!;
    expect(actionBtn2.dataset["dateKey"]).toBe(unplayedDate);
    expect(actionBtn2.dataset["action"]).toBe("play");
    actionBtn2.click();
    expect(onPlayDate).toHaveBeenCalledWith(unplayedDate);
  });

  it("navigates across months back to launch, disables out-of-range dates, and supports RTL/LTR keyboard navigation", async () => {
    const todayKey = "2026-12-30";
    recordDailyChallengeResult(
      {
        dateKey: "2026-01-01",
        puzzleNumber: 1,
        score: 410,
        rank: 1,
        rounds: ["legendary", "very_rare", "rare", "familiar", "rare"],
      },
      Date.parse("2026-12-30T12:00:00Z"),
      "IL",
    );
    const storage = loadDailyChallengeState(Date.parse("2026-12-30T12:00:00Z"), "IL");
    const onPlayDate = vi.fn();
    const onViewResult = vi.fn();

    // Hebrew (RTL) calendar navigation
    const handleHe = openDailyHubModal(root, {
      country: "IL",
      todayDateKey: todayKey,
      storage,
      initialTab: "archive",
      onPlayDate,
      onViewResult,
    });
    const modalHe = handleHe.element;

    const prevBtn = modalHe.querySelector<HTMLButtonElement>("#daily-archive-prev-month")!;
    const nextBtn = modalHe.querySelector<HTMLButtonElement>("#daily-archive-next-month")!;
    const monthSelect = modalHe.querySelector<HTMLSelectElement>("#daily-archive-month-select")!;
    const jumpTodayBtn = modalHe.querySelector<HTMLButtonElement>("#daily-archive-jump-today")!;
    const gridHe = modalHe.querySelector<HTMLElement>("#daily-hub-archive-grid")!;

    expect(monthSelect.value).toBe("2026-12");
    expect(prevBtn.disabled).toBe(false);
    expect(nextBtn.disabled).toBe(true);
    expect(jumpTodayBtn.hidden).toBe(true);

    // Future date Dec 31 is rendered disabled
    const futureBtn = modalHe.querySelector<HTMLButtonElement>(
      '#daily-hub-archive-grid button[data-calendar-date="2026-12-31"]',
    )!;
    expect(futureBtn.disabled).toBe(true);
    expect(futureBtn.getAttribute("aria-disabled")).toBe("true");

    // RTL keyboard navigation: ArrowRight moves to previous day (-1), ArrowLeft moves forward (+1)
    const todayTileHe = modalHe.querySelector<HTMLButtonElement>(
      '#daily-hub-archive-grid button[data-date-key="2026-12-30"]',
    )!;
    todayTileHe.focus();
    todayTileHe.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(
      modalHe.querySelector<HTMLButtonElement>("#daily-archive-action-btn")?.dataset["dateKey"],
    ).toBe("2026-12-29");
    const day29He = modalHe.querySelector<HTMLButtonElement>(
      '#daily-hub-archive-grid button[data-date-key="2026-12-29"]',
    )!;
    day29He.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    expect(
      modalHe.querySelector<HTMLButtonElement>("#daily-archive-action-btn")?.dataset["dateKey"],
    ).toBe("2026-12-22");
    expect(gridHe.querySelector('button[aria-pressed="true"]')?.getAttribute("data-date-key")).toBe(
      "2026-12-22",
    );

    // Jump to January 2026 via month selector -> disables previous-month button at launch boundary
    monthSelect.value = "2026-01";
    monthSelect.dispatchEvent(new Event("change", { bubbles: true }));
    expect(prevBtn.disabled).toBe(true);
    expect(nextBtn.disabled).toBe(false);
    expect(jumpTodayBtn.hidden).toBe(false);
    expect(modalHe.querySelector("#daily-archive-month-counter")?.textContent).toContain("1/31");

    // Select Jan 1 (completed) -> View Result triggers onViewResult("2026-01-01")
    modalHe
      .querySelector<HTMLButtonElement>(
        '#daily-hub-archive-grid button[data-date-key="2026-01-01"]',
      )
      ?.click();
    expect(modalHe.querySelector("#daily-archive-selected-title")?.textContent).toContain("#1");
    expect(modalHe.querySelector("#daily-archive-selected-subtitle")?.textContent).toContain("410");

    // Jump to Today returns to Dec 2026 with Dec 30 selected
    jumpTodayBtn.click();
    expect(monthSelect.value).toBe("2026-12");
    expect(jumpTodayBtn.hidden).toBe(true);
    expect(
      modalHe.querySelector<HTMLButtonElement>("#daily-archive-action-btn")?.dataset["dateKey"],
    ).toBe("2026-12-30");
    handleHe.close();

    // English (LTR) calendar rendering & ArrowLeft / ArrowRight direction
    await setLocale("en");
    const handleEn = openDailyHubModal(root, {
      country: "IL",
      todayDateKey: todayKey,
      storage,
      initialTab: "archive",
      onPlayDate,
      onViewResult,
    });
    const modalEn = handleEn.element;
    expect(modalEn.textContent).toContain("Sun");
    expect(modalEn.textContent).toContain("December 2026");

    const todayTileEn = modalEn.querySelector<HTMLButtonElement>(
      '#daily-hub-archive-grid button[data-date-key="2026-12-30"]',
    )!;
    todayTileEn.focus();
    // In LTR, ArrowLeft moves backward to Dec 29
    todayTileEn.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    expect(
      modalEn.querySelector<HTMLButtonElement>("#daily-archive-action-btn")?.dataset["dateKey"],
    ).toBe("2026-12-29");
    handleEn.close();
  });

  it("opens the Daily Hub via the Daily Summary modal shortcut and isolates IL vs US stats", async () => {
    const todayIl = getDailyDateKey(undefined, "IL");
    recordDailyChallengeResult(
      {
        dateKey: todayIl,
        puzzleNumber: getDailyPuzzleNumber(todayIl),
        score: 480,
        rank: 1,
        rounds: ["legendary", "legendary", "very_rare", "rare", "familiar"],
      },
      undefined,
      "IL",
    );

    const dispose = mountNamesisApp(root);

    // Open today's IL summary modal, then jump to Daily Hub via shortcut
    root.querySelector<HTMLButtonElement>("#btn-daily-challenge")?.click();
    await vi.waitFor(() => {
      expect(root.querySelector("#daily-summary-modal")).not.toBeNull();
    });
    const summaryHubBtn = root.querySelector<HTMLButtonElement>("#btn-daily-summary-hub");
    expect(summaryHubBtn).not.toBeNull();
    summaryHubBtn?.click();

    await vi.waitFor(() => {
      expect(root.querySelector("#daily-hub-modal")).not.toBeNull();
    });
    expect(root.querySelector("#daily-stat-played")?.textContent).toContain("1");
    expect(root.querySelector("#daily-hub-modal-title")?.textContent).toContain("ישראל");

    // Close modal, switch country to US, and reopen Daily Hub -> shows empty US namespace
    root.querySelector<HTMLButtonElement>('#daily-hub-modal button[aria-label*="סגירת"]')?.click();
    root.querySelector<HTMLButtonElement>("#btn-home-country-US")?.click();
    root.querySelector<HTMLButtonElement>("#btn-daily-hub")?.click();

    await vi.waitFor(() => {
      expect(root.querySelector("#daily-hub-modal")).not.toBeNull();
    });
    expect(root.querySelector("#daily-hub-modal-title")?.textContent).toContain("ארה״ב");
    expect(root.querySelector("#daily-hub-stats-empty")).not.toBeNull();

    // Launch an unplayed archive puzzle from the Archive tab
    root.querySelector<HTMLButtonElement>("#daily-hub-tab-archive")?.click();
    const unplayedPastBtn = root.querySelector<HTMLButtonElement>(
      '#daily-hub-archive-grid button[data-archive-status="unplayed"]',
    );
    expect(unplayedPastBtn).not.toBeNull();
    unplayedPastBtn?.click();
    const playArchiveBtn = root.querySelector<HTMLButtonElement>("#daily-archive-action-btn");
    expect(playArchiveBtn).not.toBeNull();
    playArchiveBtn?.click();

    // Verify daily session started (left home screen)
    expect(root.querySelector("#home-daily-card")).toBeNull();

    dispose();
  });
  it("renders createDailyRarityGrid with role=img, emoji-free aria-label, aria-hidden emoji span, and preserved textContent", () => {
    const grid = createDailyRarityGrid({
      id: "custom-grid",
      className: "select-all",
      rounds: ["legendary", "miss", "mainstream"],
      labelPrefix: "תוצאות",
    });

    expect(grid.tagName).toBe("DIV");
    expect(grid.id).toBe("custom-grid");
    expect(grid.className).toBe("select-all");
    expect(grid.getAttribute("role")).toBe("img");
    expect(grid.getAttribute("dir")).toBe("ltr");
    expect(grid.getAttribute("aria-label")).toBe(
      "תוצאות: סיבוב 1 אגדי, סיבוב 2 החמצה, סיבוב 3 נפוץ",
    );
    expect(grid.textContent).toBe("🟪⬛⬜");
    expect(grid.children).toHaveLength(1);
    expect(grid.firstElementChild?.tagName).toBe("SPAN");
    expect(grid.firstElementChild?.getAttribute("aria-hidden")).toBe("true");
    expect(grid.firstElementChild?.textContent).toBe("🟪⬛⬜");

    const emptyGrid = createDailyRarityGrid({
      tag: "span",
      rounds: [],
    });
    expect(emptyGrid.tagName).toBe("SPAN");
    expect(emptyGrid.getAttribute("role")).toBe("img");
    expect(emptyGrid.getAttribute("aria-label")).toBe("טבלת נדירות: ללא סיבובים");
    expect(emptyGrid.textContent).toBe("");
  });

  it("renders English ordinal rank vs. bots in the Daily Summary modal while keeping Hebrew unchanged", async () => {
    const baseResult = {
      dateKey: "2026-02-11",
      puzzleNumber: 42,
      score: 360,
      rank: 2,
      rounds: ["legendary", "very_rare", "rare", "familiar", "mainstream"] as const,
      completedAt: 1770811200000,
    };

    // English LTR
    await setLocale("en");
    const enModal = openDailySummaryModal(root, {
      result: { ...baseResult, rounds: [...baseResult.rounds] },
      currentStreak: 2,
      bestStreak: 3,
      shareUrl: "https://namesis.app",
      onNotify: vi.fn(),
      country: "US",
    });
    expect(enModal.element.textContent).toContain("2nd Place vs. bots");
    expect(enModal.element.textContent).not.toContain("Place #2");
    enModal.close();

    const enRank4Modal = openDailySummaryModal(root, {
      result: { ...baseResult, rank: 4, rounds: [...baseResult.rounds] },
      currentStreak: 2,
      bestStreak: 3,
      shareUrl: "https://namesis.app",
      onNotify: vi.fn(),
      country: "US",
    });
    expect(enRank4Modal.element.textContent).toContain("4th Place vs. bots");
    enRank4Modal.close();

    // Hebrew RTL remains unchanged
    await setLocale("he");
    const heModal = openDailySummaryModal(root, {
      result: { ...baseResult, rounds: [...baseResult.rounds] },
      currentStreak: 2,
      bestStreak: 3,
      shareUrl: "https://namesis.app",
      onNotify: vi.fn(),
      country: "IL",
    });
    expect(heModal.element.textContent).toContain("מקום 2 מול הבוטים");
    heModal.close();
  });

  it("updates same-month archive day selection in place on click and keyboard navigation (RTL/LTR) without rebuilding grid DOM nodes", async () => {
    const todayKey = "2026-12-30";
    recordDailyChallengeResult(
      {
        dateKey: "2026-12-15",
        puzzleNumber: getDailyPuzzleNumber("2026-12-15"),
        score: 430,
        rank: 1,
        rounds: ["legendary", "very_rare", "rare", "familiar", "rare"],
      },
      Date.parse("2026-12-30T12:00:00Z"),
      "IL",
    );
    const storage = loadDailyChallengeState(Date.parse("2026-12-30T12:00:00Z"), "IL");

    const getPoliteAnnouncementText = (container: HTMLElement): string =>
      Array.from(container.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]'))
        .map((slot) => slot.textContent?.trim() ?? "")
        .filter((text) => text.length > 0)
        .join(" ");

    // Hebrew (RTL) same-month click + ArrowRight / ArrowLeft / Home / End
    const handleHe = openDailyHubModal(root, {
      country: "IL",
      todayDateKey: todayKey,
      storage,
      initialTab: "archive",
      onPlayDate: vi.fn(),
      onViewResult: vi.fn(),
    });
    const modalHe = handleHe.element;
    const gridHe = modalHe.querySelector<HTMLElement>("#daily-hub-archive-grid")!;
    const initialButtonsHe = new Map<string, HTMLButtonElement>(
      Array.from(gridHe.querySelectorAll<HTMLButtonElement>("button[data-date-key]")).map((btn) => [
        btn.dataset["dateKey"]!,
        btn,
      ]),
    );
    const replaceChildrenSpyHe = vi.spyOn(gridHe, "replaceChildren");

    // Click an unplayed day (2026-12-16)
    const todayBtnHe = initialButtonsHe.get("2026-12-30")!;
    const unplayedBtnHe = initialButtonsHe.get("2026-12-16")!;
    const completedBtnHe = initialButtonsHe.get("2026-12-15")!;
    const firstDayBtnHe = initialButtonsHe.get("2026-12-01")!;

    unplayedBtnHe.click();

    expect(replaceChildrenSpyHe).not.toHaveBeenCalled();
    expect(gridHe.querySelector('button[data-date-key="2026-12-16"]')).toBe(unplayedBtnHe);
    expect(gridHe.querySelector('button[data-date-key="2026-12-30"]')).toBe(todayBtnHe);
    expect(todayBtnHe.getAttribute("aria-pressed")).toBe("false");
    expect(todayBtnHe.getAttribute("tabindex")).toBe("-1");
    expect(todayBtnHe.className).toContain("border-amber-400/75");
    expect(todayBtnHe.querySelector("span")?.className).toContain("font-bold text-white");
    expect(unplayedBtnHe.getAttribute("aria-pressed")).toBe("true");
    expect(unplayedBtnHe.getAttribute("tabindex")).toBe("0");
    expect(unplayedBtnHe.className).toContain("bg-amber-400/15 border-2 border-amber-400");
    expect(unplayedBtnHe.querySelector("span")?.className).toContain("font-bold text-white");
    expect(document.activeElement).toBe(unplayedBtnHe);
    expect(modalHe.querySelector("#daily-archive-selected-title")?.textContent).toContain(
      `#${getDailyPuzzleNumber("2026-12-16")}`,
    );
    expect(
      modalHe.querySelector<HTMLButtonElement>("#daily-archive-action-btn")?.dataset["dateKey"],
    ).toBe("2026-12-16");
    expect(getPoliteAnnouncementText(modalHe)).toContain(
      String(getDailyPuzzleNumber("2026-12-16")),
    );

    // Clicking already-selected day is a no-op
    unplayedBtnHe.click();
    expect(replaceChildrenSpyHe).not.toHaveBeenCalled();
    expect(unplayedBtnHe.getAttribute("aria-pressed")).toBe("true");

    // RTL ArrowRight moves to previous day (2026-12-15, completed) in place
    unplayedBtnHe.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));

    expect(replaceChildrenSpyHe).not.toHaveBeenCalled();
    expect(gridHe.querySelector('button[data-date-key="2026-12-15"]')).toBe(completedBtnHe);
    expect(unplayedBtnHe.getAttribute("aria-pressed")).toBe("false");
    expect(unplayedBtnHe.getAttribute("tabindex")).toBe("-1");
    expect(unplayedBtnHe.className).toContain("bg-white/[0.04]");
    expect(unplayedBtnHe.querySelector("span")?.className).toContain("font-medium text-slate-200");
    expect(completedBtnHe.getAttribute("aria-pressed")).toBe("true");
    expect(completedBtnHe.getAttribute("tabindex")).toBe("0");
    expect(completedBtnHe.className).toContain("bg-emerald-500/25 border-2 border-amber-400");
    expect(completedBtnHe.querySelector("span")?.className).toContain("font-bold text-white");
    expect(document.activeElement).toBe(completedBtnHe);
    expect(
      modalHe.querySelector<HTMLButtonElement>("#daily-archive-action-btn")?.dataset["action"],
    ).toBe("view");
    expect(getPoliteAnnouncementText(modalHe)).toContain(
      String(getDailyPuzzleNumber("2026-12-15")),
    );

    // Home and End move within same month without rebuilding grid
    completedBtnHe.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    expect(replaceChildrenSpyHe).not.toHaveBeenCalled();
    expect(gridHe.querySelector('button[data-date-key="2026-12-01"]')).toBe(firstDayBtnHe);
    expect(firstDayBtnHe.getAttribute("aria-pressed")).toBe("true");
    expect(firstDayBtnHe.getAttribute("tabindex")).toBe("0");
    expect(document.activeElement).toBe(firstDayBtnHe);

    firstDayBtnHe.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    expect(replaceChildrenSpyHe).not.toHaveBeenCalled();
    expect(gridHe.querySelector('button[data-date-key="2026-12-30"]')).toBe(todayBtnHe);
    expect(todayBtnHe.getAttribute("aria-pressed")).toBe("true");
    expect(todayBtnHe.getAttribute("tabindex")).toBe("0");
    expect(document.activeElement).toBe(todayBtnHe);

    // Every single in-range button node reference is still identical
    for (const [dateKey, btn] of initialButtonsHe) {
      expect(gridHe.querySelector(`button[data-date-key="${dateKey}"]`)).toBe(btn);
    }
    handleHe.close();

    // English (LTR) same-month ArrowLeft / ArrowRight / Home / End
    await setLocale("en");
    const handleEn = openDailyHubModal(root, {
      country: "IL",
      todayDateKey: todayKey,
      storage,
      initialTab: "archive",
      onPlayDate: vi.fn(),
      onViewResult: vi.fn(),
    });
    const modalEn = handleEn.element;
    const gridEn = modalEn.querySelector<HTMLElement>("#daily-hub-archive-grid")!;
    const initialButtonsEn = new Map<string, HTMLButtonElement>(
      Array.from(gridEn.querySelectorAll<HTMLButtonElement>("button[data-date-key]")).map((btn) => [
        btn.dataset["dateKey"]!,
        btn,
      ]),
    );
    const replaceChildrenSpyEn = vi.spyOn(gridEn, "replaceChildren");

    const todayBtnEn = initialButtonsEn.get("2026-12-30")!;
    const dec29BtnEn = initialButtonsEn.get("2026-12-29")!;
    const dec01BtnEn = initialButtonsEn.get("2026-12-01")!;

    todayBtnEn.focus();
    todayBtnEn.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    expect(replaceChildrenSpyEn).not.toHaveBeenCalled();
    expect(dec29BtnEn.getAttribute("aria-pressed")).toBe("true");
    expect(dec29BtnEn.getAttribute("tabindex")).toBe("0");
    expect(todayBtnEn.getAttribute("aria-pressed")).toBe("false");
    expect(document.activeElement).toBe(dec29BtnEn);
    expect(modalEn.querySelector("#daily-archive-selected-title")?.textContent).toContain(
      "Dec 29, 2026",
    );

    dec29BtnEn.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(replaceChildrenSpyEn).not.toHaveBeenCalled();
    expect(todayBtnEn.getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement).toBe(todayBtnEn);

    todayBtnEn.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    expect(replaceChildrenSpyEn).not.toHaveBeenCalled();
    expect(dec01BtnEn.getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement).toBe(dec01BtnEn);

    dec01BtnEn.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    expect(replaceChildrenSpyEn).not.toHaveBeenCalled();
    expect(todayBtnEn.getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement).toBe(todayBtnEn);

    for (const [dateKey, btn] of initialButtonsEn) {
      expect(gridEn.querySelector(`button[data-date-key="${dateKey}"]`)).toBe(btn);
    }
    handleEn.close();
  });

  it("caches Intl.DateTimeFormat instances by locale and format kind across archive renders and navigation", async () => {
    resetArchiveDateFormatterCacheForTests();
    const RealDateTimeFormat = Intl.DateTimeFormat;
    const archiveFormatterCalls: Array<{
      locale: string | undefined;
      month: string | undefined;
      day: string | undefined;
    }> = [];

    const spy = vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (
      this: unknown,
      locales?: Intl.LocalesArgument,
      options?: Intl.DateTimeFormatOptions,
    ) {
      if (options?.timeZone === "UTC" && (locales === "he-IL" || locales === "en-US")) {
        archiveFormatterCalls.push({
          locale: locales,
          month: options.month,
          day: options.day,
        });
      }
      return new RealDateTimeFormat(locales, options);
    } as unknown as typeof Intl.DateTimeFormat);

    try {
      const storage = loadDailyChallengeState(Date.parse("2026-12-30T12:00:00Z"), "IL");

      // Hebrew (he-IL): initial render + same-month click + month switch + jump to today
      const handleHe = openDailyHubModal(root, {
        country: "IL",
        todayDateKey: "2026-12-30",
        storage,
        initialTab: "archive",
        onPlayDate: vi.fn(),
        onViewResult: vi.fn(),
      });
      handleHe.element
        .querySelector<HTMLButtonElement>(
          '#daily-hub-archive-grid button[data-date-key="2026-12-15"]',
        )
        ?.click();
      handleHe.element.querySelector<HTMLButtonElement>("#daily-archive-prev-month")?.click();
      handleHe.element.querySelector<HTMLButtonElement>("#daily-archive-jump-today")?.click();
      handleHe.close();

      expect(archiveFormatterCalls).toEqual([
        { locale: "he-IL", month: "long", day: undefined },
        { locale: "he-IL", month: "short", day: "numeric" },
      ]);

      // English (en-US): initial render + same-month click + month switch
      await setLocale("en");
      const handleEn = openDailyHubModal(root, {
        country: "IL",
        todayDateKey: "2026-12-30",
        storage,
        initialTab: "archive",
        onPlayDate: vi.fn(),
        onViewResult: vi.fn(),
      });
      handleEn.element
        .querySelector<HTMLButtonElement>(
          '#daily-hub-archive-grid button[data-date-key="2026-12-10"]',
        )
        ?.click();
      handleEn.element.querySelector<HTMLButtonElement>("#daily-archive-prev-month")?.click();
      handleEn.close();

      expect(archiveFormatterCalls).toEqual([
        { locale: "he-IL", month: "long", day: undefined },
        { locale: "he-IL", month: "short", day: "numeric" },
        { locale: "en-US", month: "long", day: undefined },
        { locale: "en-US", month: "short", day: "numeric" },
      ]);

      // Re-opening in Hebrew and English triggers zero additional formatter instantiations
      const handleEnAgain = openDailyHubModal(root, {
        country: "IL",
        todayDateKey: "2026-12-30",
        storage,
        initialTab: "archive",
        onPlayDate: vi.fn(),
        onViewResult: vi.fn(),
      });
      handleEnAgain.close();

      await setLocale("he");
      const handleHeAgain = openDailyHubModal(root, {
        country: "IL",
        todayDateKey: "2026-12-30",
        storage,
        initialTab: "archive",
        onPlayDate: vi.fn(),
        onViewResult: vi.fn(),
      });
      handleHeAgain.close();

      expect(archiveFormatterCalls).toHaveLength(4);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      resetArchiveDateFormatterCacheForTests();
    }
  });
});
