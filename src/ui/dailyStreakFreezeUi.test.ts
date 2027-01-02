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
    expect(pillHe?.textContent).toContain("2/2");
    expect(pillHe?.textContent).not.toContain("•");
    viewHe.dispose();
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
