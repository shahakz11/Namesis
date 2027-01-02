import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDailyPuzzleNumber } from "@/engine/dailyDate";
import { setLocale } from "@/i18n";
import type { DailyChallengeStorage } from "@/network/storage/dailyHistory";
import { openDailyHubModal } from "./modals/dailyHubModal";
import { createHomeDailyCard } from "./screens/home/dailyCard";

function makeProtectedStorage(): DailyChallengeStorage {
  const history: DailyChallengeStorage["history"] = {};
  const completedKeys = [
    "2026-12-01",
    "2026-12-02",
    "2026-12-03",
    "2026-12-04",
    "2026-12-05",
    "2026-12-06",
    "2026-12-07",
    "2026-12-08",
    "2026-12-09",
    "2026-12-10",
    "2026-12-12",
    "2026-12-13",
  ];
  for (const dateKey of completedKeys) {
    history[dateKey] = {
      dateKey,
      puzzleNumber: getDailyPuzzleNumber(dateKey),
      score: 420,
      rank: 1,
      rounds: ["legendary", "very_rare", "rare", "familiar", "mainstream"],
      completedAt: Date.parse(`${dateKey}T12:00:00Z`),
    };
  }
  return {
    version: 1,
    currentStreak: 12,
    bestStreak: 12,
    lastCompletedDateKey: "2026-12-13",
    streakFreezes: 1,
    streakFreezeProgress: 4,
    frozenDateKeys: ["2026-12-11"],
    history,
    updatedAt: Date.parse("2026-12-13T12:00:00Z"),
  };
}

describe("Streak Freeze UI (Home Daily Card, Daily Hub Stats, and Archive Calendar)", () => {
  let root: HTMLDivElement;

  beforeEach(async () => {
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.appendChild(root);
    await setLocale("en");
  });

  afterEach(async () => {
    document.body.innerHTML = "";
    await setLocale("he");
  });

  it("renders the compact Streak Freeze status pill on Home Daily card in EN and HE", async () => {
    const viewEn = createHomeDailyCard({
      deepLinked: false,
      dailyChallenge: {
        country: "IL",
        dateKey: "2026-12-14",
        puzzleNumber: getDailyPuzzleNumber("2026-12-14"),
        currentStreak: 12,
        bestStreak: 12,
        streakFreezes: 1,
        streakFreezeProgress: 4,
        todayResult: null,
      },
      getFocusFallbacks: () => [],
    });

    const pillEn = viewEn.element?.querySelector<HTMLElement>("#home-daily-freeze-pill");
    expect(pillEn).not.toBeNull();
    expect(pillEn?.textContent).toContain("Freeze 1/2");
    expect(pillEn?.textContent).toContain("3d");
    viewEn.dispose();

    await setLocale("he");
    const viewHe = createHomeDailyCard({
      deepLinked: false,
      dailyChallenge: {
        country: "IL",
        dateKey: "2026-12-14",
        puzzleNumber: getDailyPuzzleNumber("2026-12-14"),
        currentStreak: 12,
        bestStreak: 12,
        streakFreezes: 2,
        streakFreezeProgress: 0,
        todayResult: null,
      },
      getFocusFallbacks: () => [],
    });

    const pillHe = viewHe.element?.querySelector<HTMLElement>("#home-daily-freeze-pill");
    expect(pillHe).not.toBeNull();
    expect(pillHe?.textContent).toBe("הקפאה 2/2");
    expect(pillHe?.textContent).not.toContain("•");
    viewHe.dispose();
  });

  it("renders Hebrew and English freeze pills for multi-day, 1-day, max-capacity, and clamped progress", async () => {
    const makeView = (streakFreezes: number, streakFreezeProgress: number) =>
      createHomeDailyCard({
        deepLinked: false,
        dailyChallenge: {
          country: "IL",
          dateKey: "2026-12-14",
          puzzleNumber: getDailyPuzzleNumber("2026-12-14"),
          currentStreak: 5,
          bestStreak: 5,
          streakFreezes,
          streakFreezeProgress,
          todayResult: null,
        },
        getFocusFallbacks: () => [],
      });

    await setLocale("he");

    const heMulti = makeView(1, 4);
    expect(heMulti.element?.querySelector("#home-daily-freeze-pill")?.textContent).toBe(
      "הקפאה 1/2 • עוד 3 ימים",
    );
    heMulti.dispose();

    const heOneDay = makeView(1, 6);
    expect(heOneDay.element?.querySelector("#home-daily-freeze-pill")?.textContent).toBe(
      "הקפאה 1/2 • עוד יום 1",
    );
    heOneDay.dispose();

    const heClamped = makeView(1, 99);
    const heClampedText = heClamped.element?.querySelector("#home-daily-freeze-pill")?.textContent;
    expect(heClampedText).toBe("הקפאה 1/2 • עוד יום 1");
    expect(heClampedText).not.toContain("0");
    expect(heClampedText).not.toContain("-");
    heClamped.dispose();

    const heFull = makeView(2, 0);
    const heFullText = heFull.element?.querySelector("#home-daily-freeze-pill")?.textContent;
    expect(heFullText).toBe("הקפאה 2/2");
    expect(heFullText).not.toContain("•");
    heFull.dispose();

    await setLocale("en");

    const enOneDay = makeView(1, 6);
    expect(enOneDay.element?.querySelector("#home-daily-freeze-pill")?.textContent).toBe(
      "Freeze 1/2 • 1d",
    );
    enOneDay.dispose();

    const enFull = makeView(2, 0);
    const enFullText = enFull.element?.querySelector("#home-daily-freeze-pill")?.textContent;
    expect(enFullText).toBe("Freeze 2/2");
    expect(enFullText).not.toContain("•");
    enFull.dispose();
  });

  it("renders singular 1-day protected streak copy in Hebrew and English archive detail bar", async () => {
    const oneDayStorage: DailyChallengeStorage = {
      version: 1,
      currentStreak: 1,
      bestStreak: 1,
      lastCompletedDateKey: "2026-12-12",
      streakFreezes: 1,
      streakFreezeProgress: 1,
      frozenDateKeys: ["2026-12-13"],
      history: {
        "2026-12-12": {
          dateKey: "2026-12-12",
          puzzleNumber: getDailyPuzzleNumber("2026-12-12"),
          score: 420,
          rank: 1,
          rounds: ["legendary", "very_rare", "rare", "familiar", "mainstream"],
          completedAt: Date.parse("2026-12-12T12:00:00Z"),
        },
      },
      updatedAt: Date.parse("2026-12-13T12:00:00Z"),
    };

    await setLocale("he");
    const handleHe = openDailyHubModal(root, {
      country: "IL",
      todayDateKey: "2026-12-14",
      storage: oneDayStorage,
      initialTab: "archive",
      onPlayDate: vi.fn(),
      onViewResult: vi.fn(),
    });
    try {
      const frozenBtn = handleHe.element.querySelector<HTMLButtonElement>(
        '#daily-hub-archive-grid button[data-date-key="2026-12-13"]',
      );
      expect(frozenBtn).not.toBeNull();
      frozenBtn?.click();
      const detail = handleHe.element.querySelector<HTMLElement>("#daily-archive-frozen-detail");
      expect(detail?.textContent).toBe("הקפאת רצף הופעלה • רצף של יום 1 נשמר");
      expect(detail?.textContent).not.toContain("1 ימים");
    } finally {
      handleHe.close();
    }

    await setLocale("en");
    const handleEn = openDailyHubModal(root, {
      country: "IL",
      todayDateKey: "2026-12-14",
      storage: oneDayStorage,
      initialTab: "archive",
      onPlayDate: vi.fn(),
      onViewResult: vi.fn(),
    });
    try {
      const frozenBtn = handleEn.element.querySelector<HTMLButtonElement>(
        '#daily-hub-archive-grid button[data-date-key="2026-12-13"]',
      );
      expect(frozenBtn).not.toBeNull();
      frozenBtn?.click();
      const detail = handleEn.element.querySelector<HTMLElement>("#daily-archive-frozen-detail");
      expect(detail?.textContent).toBe("Streak Freeze used • 1-day streak protected");
    } finally {
      handleEn.close();
    }
  });

  it("renders Streak Freezes strip in Stats tab and frosted-shield marker + detail explanation in Archive calendar", () => {
    const storage = makeProtectedStorage();
    const handle = openDailyHubModal(root, {
      country: "IL",
      todayDateKey: "2026-12-14",
      storage,
      initialTab: "stats",
      onPlayDate: vi.fn(),
      onViewResult: vi.fn(),
    });

    try {
      const dialog = handle.element;
      const statsFreezeStrip = dialog.querySelector<HTMLElement>("#daily-stats-freeze-pill");
      expect(statsFreezeStrip).not.toBeNull();
      expect(statsFreezeStrip?.textContent).toContain("1/2 ready");
      expect(statsFreezeStrip?.textContent).toContain("3 days to next");

      // Switch to Archive tab
      dialog.querySelector<HTMLButtonElement>("#daily-hub-tab-archive")?.click();

      const archiveFreezeStrip = dialog.querySelector<HTMLElement>("#daily-archive-freeze-strip");
      expect(archiveFreezeStrip).not.toBeNull();
      expect(archiveFreezeStrip?.textContent).toContain("1/2 ready");

      const frozenDayBtn = dialog.querySelector<HTMLButtonElement>(
        '#daily-hub-archive-grid button[data-date-key="2026-12-11"]',
      );
      expect(frozenDayBtn).not.toBeNull();
      expect(frozenDayBtn?.dataset["archiveStatus"]).toBe("frozen");
      expect(frozenDayBtn?.dataset["archiveFrozen"]).toBe("true");
      expect(frozenDayBtn?.getAttribute("aria-label")).toContain("Streak Freeze used");
      expect(frozenDayBtn?.querySelector("svg")).not.toBeNull();

      // Clicking the frozen day updates the selected-day detail bar with protected streak explanation
      frozenDayBtn?.click();
      const frozenDetail = dialog.querySelector<HTMLElement>("#daily-archive-frozen-detail");
      expect(frozenDetail?.textContent).toContain("Streak Freeze used");
      expect(frozenDetail?.textContent).toContain("12-day streak protected");
      expect(dialog.querySelector<HTMLElement>("#daily-archive-frozen-badge")?.hidden).toBe(false);
    } finally {
      handle.close();
    }
  });
});
