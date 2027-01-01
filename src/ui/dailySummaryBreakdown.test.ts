import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ensureDeferredEnglishCatalog,
  ensureDeferredHebrewCatalog,
  resetI18nForTests,
  setLocale,
} from "@/i18n";
import type { DailyChallengeResult } from "@/network/storage/dailyHistory";
import type { DailyRoundDetail } from "@/types";
import { buildDailyScorecardModel } from "@/ui/share/scorecardModel";
import { formatDailyShareSummary } from "@/ui/share/shareSummary";
import { openDailySummaryModal } from "./modals";

const US_DETAILS: DailyRoundDetail[] = [
  {
    constraintId: "none",
    submittedName: "zephaniah",
    canonicalName: "Zephaniah",
    count: 42,
    status: "valid",
    points: 120,
    outcome: "legendary",
  },
  {
    constraintId: "starts_j",
    submittedName: "Jovanni",
    canonicalName: "Jovanni",
    count: 180,
    status: "valid",
    points: 100,
    outcome: "very_rare",
  },
  {
    constraintId: "long_7",
    submittedName: "Aurelius",
    canonicalName: "Aurelius",
    count: 1240,
    status: "valid",
    points: 100,
    outcome: "rare",
  },
  {
    constraintId: "ends_vowel",
    submittedName: "Evelyn",
    canonicalName: "Evelyn",
    count: 18450,
    status: "valid",
    points: 70,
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

const IL_DETAILS: DailyRoundDetail[] = [
  {
    constraintId: "none",
    submittedName: "בת שבע",
    canonicalName: "בת-שבע",
    count: 12,
    status: "valid",
    points: 120,
    outcome: "legendary",
  },
  {
    constraintId: "starts_yod",
    submittedName: "ירדן",
    canonicalName: "ירדן",
    count: 180,
    status: "valid",
    points: 100,
    outcome: "very_rare",
  },
  {
    constraintId: "long_5",
    submittedName: "אוריה",
    canonicalName: "אוריה",
    count: 1240,
    status: "duplicate",
    points: 0,
    outcome: "miss",
  },
  {
    constraintId: "ends_he",
    submittedName: "נועה",
    canonicalName: "נועה",
    count: 18450,
    status: "valid",
    points: 70,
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

describe("Daily Summary Modal collapsible round breakdown", () => {
  let root: HTMLElement;

  beforeEach(async () => {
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

  it("defaults to collapsed and expands/collapses the 5-round breakdown in EN/US with proper bidi attributes", async () => {
    await setLocale("en");
    const result: DailyChallengeResult = {
      dateKey: "2026-03-15",
      puzzleNumber: 364,
      score: 390,
      rank: 1,
      rounds: ["legendary", "very_rare", "rare", "familiar", "miss"],
      roundDetails: US_DETAILS,
      completedAt: Date.UTC(2026, 2, 15, 10, 0, 0),
    };

    const modal = openDailySummaryModal(root, {
      result,
      currentStreak: 5,
      bestStreak: 7,
      shareUrl: "https://namesis.netlify.app/?daily=2026-03-15&country=US&lang=en",
      country: "US",
      locale: "en",
      onNotify: vi.fn(),
    });

    const toggleBtn = modal.element.querySelector<HTMLButtonElement>(
      "#btn-daily-modal-review-toggle",
    );
    const panel = modal.element.querySelector<HTMLElement>("#daily-modal-review-panel");
    expect(toggleBtn).not.toBeNull();
    expect(panel).not.toBeNull();
    expect(toggleBtn?.getAttribute("aria-expanded")).toBe("false");
    expect(panel?.classList.contains("hidden")).toBe(true);

    toggleBtn?.click();
    expect(toggleBtn?.getAttribute("aria-expanded")).toBe("true");
    expect(panel?.classList.contains("hidden")).toBe(false);

    const rows = modal.element.querySelectorAll<HTMLLIElement>("#daily-modal-review-list > li");
    expect(rows).toHaveLength(5);

    // Row 1: canonicalized US name with LTR bidi attributes, population count, Legendary badge, +120 pts
    const row1 = rows[0];
    expect(row1?.textContent).toContain("R1");
    expect(row1?.textContent).toContain("zephaniah → Zephaniah");
    expect(row1?.textContent).toContain("42");
    expect(row1?.textContent).toContain("+120");
    const row1NameBdi = row1?.querySelector('bdi[dir="ltr"][lang="en"]');
    expect(row1NameBdi?.textContent).toBe("zephaniah → Zephaniah");

    // Row 2: constraint label + name + count
    expect(rows[1]?.textContent).toContain("Starts with J");
    expect(rows[1]?.textContent).toContain("Jovanni");
    expect(rows[1]?.textContent).toContain("180");

    // Row 5: no submission
    expect(rows[4]?.textContent).toContain("No submission");
    expect(rows[4]?.textContent).toContain("Miss");
    expect(rows[4]?.textContent).toContain("0 pts");

    // Collapse again
    toggleBtn?.click();
    expect(toggleBtn?.getAttribute("aria-expanded")).toBe("false");
    expect(panel?.classList.contains("hidden")).toBe(true);

    modal.close();
  });

  it("renders Hebrew RTL breakdown for IL dataset with RTL name bidi attributes and localized constraint labels", async () => {
    await setLocale("he");
    const result: DailyChallengeResult = {
      dateKey: "2026-03-15",
      puzzleNumber: 364,
      score: 290,
      rank: 2,
      rounds: ["legendary", "very_rare", "miss", "familiar", "miss"],
      roundDetails: IL_DETAILS,
      completedAt: Date.UTC(2026, 2, 15, 10, 0, 0),
    };

    const modal = openDailySummaryModal(root, {
      result,
      currentStreak: 3,
      bestStreak: 5,
      shareUrl: "https://namesis.netlify.app/?daily=2026-03-15",
      country: "IL",
      locale: "he",
      onNotify: vi.fn(),
    });

    const toggleBtn = modal.element.querySelector<HTMLButtonElement>(
      "#btn-daily-modal-review-toggle",
    );
    toggleBtn?.click();

    const rows = modal.element.querySelectorAll<HTMLLIElement>("#daily-modal-review-list > li");
    expect(rows).toHaveLength(5);

    // Row 1: IL Hebrew canonicalized name with RTL bidi attributes
    const row1NameBdi = rows[0]?.querySelector('bdi[dir="rtl"][lang="he"]');
    expect(row1NameBdi?.textContent).toBe("בת שבע ← בת-שבע");
    expect(rows[0]?.textContent).toContain("סיבוב 1");
    expect(rows[0]?.textContent).toContain("12");

    // Row 2: IL Hebrew constraint label
    expect(rows[1]?.textContent).toContain("מתחיל באות י");
    expect(rows[1]?.textContent).toContain("ירדן");

    // Row 3: duplicate status badge
    expect(rows[2]?.textContent).toContain("אוריה");
    expect(rows[2]?.textContent).toContain("0 נק׳");

    // Row 5: no submission in Hebrew
    expect(rows[4]?.textContent).toContain("ללא הגשה");
    expect(rows[4]?.textContent).toContain("החמצה");

    modal.close();
  });

  it("shows a localized fallback note when result.roundDetails is absent on legacy puzzles", async () => {
    await setLocale("en");
    const legacyResult: DailyChallengeResult = {
      dateKey: "2026-02-01",
      puzzleNumber: 32,
      score: 310,
      rank: 2,
      rounds: ["legendary", "rare", "familiar", "mainstream", "miss"],
      completedAt: Date.UTC(2026, 1, 1, 10, 0, 0),
    };

    const modal = openDailySummaryModal(root, {
      result: legacyResult,
      currentStreak: 0,
      bestStreak: 4,
      shareUrl: "https://namesis.netlify.app/?daily=2026-02-01&country=US&lang=en",
      country: "US",
      locale: "en",
      isArchive: true,
      onNotify: vi.fn(),
    });

    const toggleBtn = modal.element.querySelector<HTMLButtonElement>(
      "#btn-daily-modal-review-toggle",
    );
    toggleBtn?.click();

    expect(modal.element.querySelector("#daily-modal-review-list")).toBeNull();
    const fallback = modal.element.querySelector("#daily-modal-review-legacy");
    expect(fallback?.textContent).toContain("newly completed Daily Challenges");

    modal.close();
  });

  it("keeps formatDailyShareSummary and buildDailyScorecardModel strictly spoiler-free", () => {
    const shareText = formatDailyShareSummary(
      {
        puzzleNumber: 364,
        score: 390,
        streak: 5,
        rounds: ["legendary", "very_rare", "rare", "familiar", "miss"],
        shareUrl: "https://namesis.netlify.app/?daily=2026-03-15&country=US&lang=en",
      },
      "US",
      "en",
    );

    const scorecard = buildDailyScorecardModel(
      {
        puzzleNumber: 364,
        score: 390,
        streak: 5,
        rounds: ["legendary", "very_rare", "rare", "familiar", "miss"],
        shareUrl: "https://namesis.netlify.app/?daily=2026-03-15&country=US&lang=en",
        rank: 1,
      },
      "US",
      "en",
    );

    for (const detail of US_DETAILS) {
      if (detail.submittedName) {
        expect(shareText).not.toContain(detail.submittedName);
        expect(JSON.stringify(scorecard)).not.toContain(detail.submittedName);
      }
      if (detail.canonicalName) {
        expect(shareText).not.toContain(detail.canonicalName);
        expect(JSON.stringify(scorecard)).not.toContain(detail.canonicalName);
      }
    }
    expect(shareText).not.toContain("Starts with J");
    expect(JSON.stringify(scorecard)).not.toContain("Starts with J");
  });
});
