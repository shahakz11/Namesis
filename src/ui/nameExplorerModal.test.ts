import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NameInsights } from "@/data/nameInsights";
import { getDailyDateKey } from "@/engine/dailyDate";
import { createNameDatabase, type NameDatabase } from "@/engine/database";
import {
  ensureDeferredEnglishCatalog,
  ensureDeferredHebrewCatalog,
  resetI18nForTests,
  setLocale,
} from "@/i18n";
import { recordDailyChallengeResult } from "@/network/matchRecorder";
import type { DailyChallengeResult } from "@/network/storage/dailyHistory";
import { markHowToPlaySeen } from "@/network/storage/preferences";
import type { DailyRoundDetail, GameCountry } from "@/types";
import { mountNamesisApp } from "./app";
import { openDailySummaryModal } from "./modals/dailySummaryModal";
import { openNameExplorerModal, searchNameDatabaseSuggestions } from "./modals/nameExplorerModal";

vi.mock("qrcode", () => ({
  default: { toDataURL: vi.fn().mockResolvedValue("data:image/png;base64,mock") },
  toDataURL: vi.fn().mockResolvedValue("data:image/png;base64,mock"),
}));

vi.mock("canvas-confetti", () => ({
  default: vi.fn(),
}));

const MOCK_IL_DB: NameDatabase = createNameDatabase(
  {
    נועם: 42810,
    נועה: 58420,
    נוי: 14310,
    נוגה: 18900,
    נורית: 11200,
    נדב: 29400,
    נטע: 24500,
    ניב: 16200,
    ניצן: 15800,
    ניר: 22100,
    דניאל: 62100,
    אביגיל: 38200,
  },
  { country: "IL" },
);

const MOCK_US_DB: NameDatabase = createNameDatabase(
  {
    Olivia: 420000,
    Oliver: 280000,
    Noah: 510000,
    Noam: 4200,
    Nolan: 120000,
    Nora: 195000,
    Natalie: 310000,
    Nathan: 410000,
    Naomi: 160000,
    Nicole: 390000,
    Liam: 490000,
  },
  { country: "US" },
);

function buildMockInsights(name: string, country: GameCountry, total: number): NameInsights {
  return {
    name,
    country,
    total,
    gender: { male: Math.round(total * 0.55), female: Math.round(total * 0.45) },
    peakYear: country === "US" ? 2018 : 2016,
    peakYearCount: Math.max(10, Math.round(total * 0.05)),
    decades: [
      {
        label: "1990s",
        shortLabel: "90s",
        startYear: 1990,
        endYear: 1999,
        count: Math.round(total * 0.2),
      },
      {
        label: "2000s",
        shortLabel: "00s",
        startYear: 2000,
        endYear: 2009,
        count: Math.round(total * 0.3),
      },
      {
        label: "2010s",
        shortLabel: "10s",
        startYear: 2010,
        endYear: 2019,
        count: Math.round(total * 0.35),
      },
      {
        label: "2020+",
        shortLabel: "20+",
        startYear: 2020,
        endYear: 2024,
        count: Math.round(total * 0.15),
      },
    ],
    sectors:
      country === "IL"
        ? {
            jewish: Math.round(total * 0.9),
            muslim: Math.round(total * 0.1),
            christian: 0,
            druze: 0,
          }
        : undefined,
  };
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

describe("searchNameDatabaseSuggestions", () => {
  it("returns up to 8 top-count suggestions when query is empty", () => {
    const suggestions = searchNameDatabaseSuggestions(MOCK_IL_DB, "");
    expect(suggestions).toHaveLength(8);
    expect(suggestions[0]?.name).toBe("דניאל");
    expect(suggestions[1]?.name).toBe("נועה");
    for (let i = 1; i < suggestions.length; i += 1) {
      expect(suggestions[i - 1]?.count).toBeGreaterThanOrEqual(suggestions[i]?.count ?? 0);
    }
  });

  it("ranks exact normalized Hebrew match first and caps prefix suggestions at 8", () => {
    const suggestions = searchNameDatabaseSuggestions(MOCK_IL_DB, "נ");
    expect(suggestions).toHaveLength(8);
    expect(suggestions.every((s) => s.name.startsWith("נ"))).toBe(true);
    expect(suggestions[0]?.name).toBe("נועה");

    const exact = searchNameDatabaseSuggestions(MOCK_IL_DB, "נועמ");
    expect(exact[0]?.name).toBe("נועם");
    expect(exact[0]?.count).toBe(42810);
  });

  it("supports case-insensitive US prefix and exact normalized search", () => {
    const suggestions = searchNameDatabaseSuggestions(MOCK_US_DB, "no");
    expect(suggestions.map((s) => s.name)).toEqual(["Noah", "Nora", "Nolan", "Noam"]);

    const exact = searchNameDatabaseSuggestions(MOCK_US_DB, "noam");
    expect(exact[0]).toEqual({ name: "Noam", count: 4200 });
  });
});

describe("Name Explorer modal", () => {
  let root: HTMLElement;

  beforeEach(async () => {
    history.replaceState({}, "", "/");
    localStorage.clear();
    await ensureDeferredHebrewCatalog();
    await ensureDeferredEnglishCatalog();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    resetI18nForTests();
    localStorage.clear();
    root.remove();
    vi.restoreAllMocks();
  });

  it("focuses search input, renders up to 8 suggestions with counts, and mounts NameInsightsCard with share enabled", async () => {
    await setLocale("en");
    const mockInsightsLoader = vi.fn(async (rawName: string, country: GameCountry) => {
      const db = country === "US" ? MOCK_US_DB : MOCK_IL_DB;
      const count = db.getCountForKey(rawName) ?? 0;
      return count > 0 ? buildMockInsights(rawName, country, count) : null;
    });

    const handle = openNameExplorerModal(root, {
      country: "IL",
      loadDatabase: async (country) => (country === "US" ? MOCK_US_DB : MOCK_IL_DB),
      insightsLoader: mockInsightsLoader,
      shareUrl: "https://namesis.app/",
    });

    const searchInput = handle.element.querySelector<HTMLInputElement>("#inp-name-explorer-search");
    expect(searchInput).not.toBeNull();
    expect(document.activeElement).toBe(searchInput);

    await flushMicrotasks();

    // Default suggestions capped at 8 with population counts
    const pills = handle.element.querySelectorAll<HTMLButtonElement>("[data-explorer-suggestion]");
    expect(pills).toHaveLength(8);
    expect(pills[0]?.dataset.explorerSuggestion).toBe("דניאל");
    expect(pills[0]?.querySelector('bdi[dir="rtl"][lang="he"]')?.textContent).toBe("דניאל");
    expect(pills[0]?.textContent).toContain("62,100");

    // Typing filters suggestions
    if (searchInput) {
      searchInput.value = "נו";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    const filteredPills = handle.element.querySelectorAll<HTMLButtonElement>(
      "[data-explorer-suggestion]",
    );
    expect(filteredPills.length).toBeGreaterThan(0);
    expect(filteredPills.length).toBeLessThanOrEqual(8);

    // Clicking a suggestion mounts insights card with share footer visible
    const noamBtn = handle.element.querySelector<HTMLButtonElement>(
      '[data-explorer-suggestion="נועם"]',
    );
    expect(noamBtn).not.toBeNull();
    noamBtn?.click();
    await flushMicrotasks();

    const card = handle.element.querySelector("#name-explorer-insights-card");
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain("נועם");
    const shareFooter = card?.querySelector<HTMLElement>('[data-insights-share-footer="true"]');
    expect(shareFooter).not.toBeNull();
    expect(shareFooter?.hidden).toBe(false);

    handle.close();
  });

  it("switches between Israel (CBS) and USA (SSA) datasets, updates bidi attributes, and supports Surprise Me", async () => {
    await setLocale("en");
    const mockInsightsLoader = vi.fn(async (rawName: string, country: GameCountry) => {
      const db = country === "US" ? MOCK_US_DB : MOCK_IL_DB;
      const count = db.getCountForKey(rawName) ?? 0;
      return count > 0 ? buildMockInsights(rawName, country, count) : null;
    });

    const handle = openNameExplorerModal(root, {
      country: "IL",
      loadDatabase: async (country) => (country === "US" ? MOCK_US_DB : MOCK_IL_DB),
      insightsLoader: mockInsightsLoader,
      random: () => 0.45,
    });
    await flushMicrotasks();

    const ilBtn = handle.element.querySelector<HTMLButtonElement>("#btn-name-explorer-country-IL");
    const usBtn = handle.element.querySelector<HTMLButtonElement>("#btn-name-explorer-country-US");
    expect(ilBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(usBtn?.getAttribute("aria-pressed")).toBe("false");

    // Switch to USA
    usBtn?.click();
    await flushMicrotasks();

    expect(usBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(ilBtn?.getAttribute("aria-pressed")).toBe("false");
    const card = handle.element.querySelector("#name-explorer-insights-card");
    expect(card?.textContent).toContain("SSA");
    const usPill = handle.element.querySelector<HTMLButtonElement>("[data-explorer-suggestion]");
    expect(usPill?.querySelector('bdi[dir="ltr"][lang="en"]')).not.toBeNull();

    // Surprise Me picks a valid US name and updates search input
    const surpriseBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-name-explorer-surprise",
    );
    const searchInput = handle.element.querySelector<HTMLInputElement>("#inp-name-explorer-search");
    surpriseBtn?.click();
    await flushMicrotasks();

    expect(searchInput?.value.length).toBeGreaterThan(0);
    expect(MOCK_US_DB.getCountForKey(searchInput?.value ?? "")).toBeGreaterThan(0);
    expect(searchInput?.getAttribute("dir")).toBe("ltr");
    expect(searchInput?.getAttribute("lang")).toBe("en");

    handle.close();
  });

  it("shows empty state for unmatched names via showEmptyStateForSingleCandidate and supports retry on DB load failure", async () => {
    await setLocale("he");
    let shouldFail = true;
    const handle = openNameExplorerModal(root, {
      country: "IL",
      loadDatabase: async () => {
        if (shouldFail) {
          throw new Error("network down");
        }
        return MOCK_IL_DB;
      },
      insightsLoader: async () => null,
    });
    await flushMicrotasks();

    expect(handle.element.querySelector("#name-explorer-error")).not.toBeNull();
    shouldFail = false;
    handle.element.querySelector<HTMLButtonElement>("#btn-name-explorer-retry")?.click();
    await flushMicrotasks();

    expect(handle.element.querySelector("#name-explorer-error")).toBeNull();

    const searchInput = handle.element.querySelector<HTMLInputElement>("#inp-name-explorer-search");
    if (searchInput) {
      searchInput.value = "שםלאקיים";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    }
    await flushMicrotasks();

    const card = handle.element.querySelector<HTMLElement>("#name-explorer-insights-card");
    expect(card).not.toBeNull();
    expect(card?.hidden).toBe(false);

    handle.close();
  });
});

describe("Daily Summary clickable answers and Home/Header integration", () => {
  let root: HTMLElement;

  beforeEach(async () => {
    history.replaceState({}, "", "/");
    localStorage.clear();
    markHowToPlaySeen();
    await ensureDeferredHebrewCatalog();
    await ensureDeferredEnglishCatalog();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    resetI18nForTests();
    localStorage.clear();
    root.remove();
    vi.restoreAllMocks();
  });

  it("renders submitted answers in openDailySummaryModal as buttons (excluding no_submission) and invokes onInspectName", async () => {
    await setLocale("en");
    const details: DailyRoundDetail[] = [
      {
        constraintId: "none",
        submittedName: "נועם",
        canonicalName: "נועם",
        count: 42810,
        status: "valid",
        points: 100,
        outcome: "familiar",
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
    const result: DailyChallengeResult = {
      dateKey: "2026-03-15",
      puzzleNumber: 364,
      score: 100,
      rank: 2,
      rounds: ["familiar", "miss"],
      roundDetails: details,
      completedAt: Date.UTC(2026, 2, 15, 10, 0, 0),
    };
    const onInspectName = vi.fn();

    const modal = openDailySummaryModal(root, {
      result,
      currentStreak: 1,
      bestStreak: 1,
      shareUrl: "https://namesis.app/",
      country: "IL",
      locale: "en",
      onNotify: vi.fn(),
      onInspectName,
    });

    modal.element.querySelector<HTMLButtonElement>("#btn-daily-modal-review-toggle")?.click();

    const row1Btn = modal.element.querySelector<HTMLButtonElement>(
      '[data-daily-review-round="1"] button[data-daily-review-inspect-name]',
    );
    const row2Btn = modal.element.querySelector<HTMLButtonElement>(
      '[data-daily-review-round="2"] button[data-daily-review-inspect-name]',
    );
    expect(row1Btn).not.toBeNull();
    expect(row1Btn?.dataset.dailyReviewInspectName).toBe("נועם");
    expect(row2Btn).toBeNull();

    row1Btn?.click();
    expect(onInspectName).toHaveBeenCalledWith("נועם", "IL", 1);

    modal.close();
  });

  it("shows Explore Names on Home/Header, hides it inside an active Solo match, and restores Daily Summary focus on close", async () => {
    await setLocale("en");
    const todayKey = getDailyDateKey(undefined, "IL");
    recordDailyChallengeResult(
      {
        dateKey: todayKey,
        puzzleNumber: 366,
        score: 220,
        rank: 1,
        rounds: ["very_rare", "miss"],
        roundDetails: [
          {
            constraintId: "none",
            submittedName: "נועם",
            canonicalName: "נועם",
            count: 42810,
            status: "valid",
            points: 220,
            outcome: "very_rare",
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
        ],
      },
      undefined,
      "IL",
    );

    const dispose = mountNamesisApp(root);
    try {
      const headerExploreBtn = root.querySelector<HTMLButtonElement>("#btn-explore-names");
      const homeExploreBtn = root.querySelector<HTMLButtonElement>("#btn-home-explore-names");
      expect(headerExploreBtn).not.toBeNull();
      expect(headerExploreBtn?.hidden).toBe(false);
      expect(homeExploreBtn).not.toBeNull();
      expect(homeExploreBtn?.hidden).toBe(false);

      // Opening from Home button launches Name Explorer modal
      homeExploreBtn?.click();
      await flushMicrotasks();
      const explorerDialog = root.querySelector<HTMLDialogElement>("#name-explorer-modal");
      expect(explorerDialog).not.toBeNull();
      explorerDialog?.querySelector<HTMLButtonElement>(".namesis-dialog-close-btn")?.click();
      expect(root.querySelector("#name-explorer-modal")).toBeNull();

      // Opening Daily Summary -> clicking submitted answer -> opens Name Explorer pre-loaded -> closing restores Daily Summary & focus
      root.querySelector<HTMLButtonElement>("#btn-daily-challenge")?.click();
      await flushMicrotasks();
      const summaryModal = root.querySelector<HTMLDialogElement>("#daily-summary-modal");
      expect(summaryModal).not.toBeNull();
      summaryModal?.querySelector<HTMLButtonElement>("#btn-daily-modal-review-toggle")?.click();
      const answerBtn = summaryModal?.querySelector<HTMLButtonElement>(
        '[data-daily-review-round="1"] button[data-daily-review-inspect-name="נועם"]',
      );
      expect(answerBtn).not.toBeNull();
      answerBtn?.click();
      await flushMicrotasks();

      const preloadedExplorer = root.querySelector<HTMLDialogElement>("#name-explorer-modal");
      expect(preloadedExplorer).not.toBeNull();
      expect(
        preloadedExplorer?.querySelector<HTMLInputElement>("#inp-name-explorer-search")?.value,
      ).toBe("נועם");

      // Closing via close button restores Daily Summary with review expanded and focus on round 1 answer button
      preloadedExplorer?.querySelector<HTMLButtonElement>(".namesis-dialog-close-btn")?.click();
      await flushMicrotasks();

      const reopenedSummary = root.querySelector<HTMLDialogElement>("#daily-summary-modal");
      expect(reopenedSummary).not.toBeNull();
      const reopenedPanel = reopenedSummary?.querySelector<HTMLElement>(
        "#daily-modal-review-panel",
      );
      expect(reopenedPanel?.classList.contains("hidden")).toBe(false);
      const restoredBtn = reopenedSummary?.querySelector<HTMLButtonElement>(
        '[data-daily-review-round="1"] button[data-daily-review-inspect-name="נועם"]',
      );
      expect(document.activeElement).toBe(restoredBtn);

      reopenedSummary?.querySelector<HTMLButtonElement>(".namesis-dialog-close-btn")?.click();

      // Entering a Solo match hides header Explore Names button and blocks modal launch
      root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
      await flushMicrotasks(10);

      expect(headerExploreBtn?.hidden).toBe(true);
      // Even if clicked programmatically while in a room, modal does not open
      headerExploreBtn?.click();
      await flushMicrotasks();
      expect(root.querySelector("#name-explorer-modal")).toBeNull();
    } finally {
      dispose();
    }
  });
});
