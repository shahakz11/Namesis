import { describe, expect, it } from "vitest";
import { CANONICAL_ORIGIN } from "@/config/site";
import {
  formatDailyCareerShareSummary,
  formatSoloCareerShareSummary,
} from "@/ui/share/shareSummary";
import { buildXShareUrl, measureXWeightedLength } from "@/ui/shareIntents";

describe("formatDailyCareerShareSummary", () => {
  it("formats Hebrew IL Daily career stats with canonical URL and stays <= 280 X weighted chars", () => {
    const text = formatDailyCareerShareSummary(
      {
        played: 24,
        winRate: 88,
        currentStreak: 7,
        bestStreak: 12,
        bestScore: 495,
        averageScore: 410,
      },
      "IL",
      "he",
    );

    expect(text).toContain("Namesis — סטטיסטיקת האתגר היומי");
    expect(text).toContain("24 משחקים");
    expect(text).toContain("88% ניצחונות");
    expect(text).toContain("שיא 495 נק׳");
    expect(text).toContain("רצף 7 ימים");
    expect(text).toContain(CANONICAL_ORIGIN);
    expect(text).not.toContain("country=IL");
    expect(text).not.toContain("lang=he");
    expect(measureXWeightedLength(text)).toBeLessThanOrEqual(280);
  });

  it("formats English US Daily career stats with country query param and <= 280 X weighted chars", () => {
    const text = formatDailyCareerShareSummary(
      {
        played: 1234,
        winRate: 92,
        currentStreak: 1,
        bestStreak: 45,
        bestScore: 1500,
      },
      "US",
      "en",
    );

    expect(text).toContain("Namesis — Daily Challenge Stats");
    expect(text).toContain("1,234 played");
    expect(text).toContain("92% wins");
    expect(text).toContain("Best 1,500 pts");
    expect(text).toContain("1-day streak");
    expect(text).toContain(`${CANONICAL_ORIGIN}/?country=US`);
    expect(measureXWeightedLength(text)).toBeLessThanOrEqual(280);
  });

  it("includes lang query param when UI locale differs from country default", () => {
    const enOnIl = formatDailyCareerShareSummary(
      { played: 5, winRate: 80, currentStreak: 2, bestStreak: 3, bestScore: 420 },
      "IL",
      "en",
    );
    expect(enOnIl).toContain(`${CANONICAL_ORIGIN}/?lang=en`);

    const heOnUs = formatDailyCareerShareSummary(
      { played: 5, winRate: 80, currentStreak: 2, bestStreak: 3, bestScore: 420 },
      "US",
      "he",
    );
    expect(heOnUs).toContain(`${CANONICAL_ORIGIN}/?country=US&lang=he`);
  });

  it("falls back to best streak when currentStreak is 0 and omits streak when both are 0", () => {
    const bestOnlyEn = formatDailyCareerShareSummary(
      { played: 10, winRate: 60, currentStreak: 0, bestStreak: 9, bestScore: 390 },
      "US",
      "en",
    );
    expect(bestOnlyEn).toContain("Best: 9-day streak");

    const bestOnlyHe = formatDailyCareerShareSummary(
      { played: 10, winRate: 60, currentStreak: 0, bestStreak: 9, bestScore: 390 },
      "IL",
      "he",
    );
    expect(bestOnlyHe).toContain("שיא: רצף 9 ימים");

    const noStreak = formatDailyCareerShareSummary(
      { played: 2, winRate: 0, currentStreak: 0, bestStreak: 0, bestScore: 180 },
      "US",
      "en",
    );
    expect(noStreak).not.toContain("streak");
  });

  it("produces an X intent URL within the 280 weighted-character limit even for large stats", () => {
    const summary = formatDailyCareerShareSummary(
      { played: 99999, winRate: 100, currentStreak: 9999, bestStreak: 9999, bestScore: 99999 },
      "US",
      "he",
    );
    expect(measureXWeightedLength(summary)).toBeLessThanOrEqual(280);
    const xUrl = new URL(buildXShareUrl(summary, `${CANONICAL_ORIGIN}/?country=US&lang=he`));
    expect(measureXWeightedLength(xUrl.searchParams.get("text") ?? "")).toBeLessThanOrEqual(256);
  });
});

describe("formatSoloCareerShareSummary", () => {
  it("formats Hebrew IL Solo career stats with bidi-isolated rarest name and canonical URL", () => {
    const text = formatSoloCareerShareSummary(
      {
        gamesPlayed: 18,
        wins: 15,
        currentStreak: 4,
        bestStreak: 7,
        bestScore: 520,
        rarestName: { name: "עתליה", count: 6 },
      },
      "IL",
      "he",
    );

    expect(text).toContain("Namesis — סטטיסטיקת סולו");
    expect(text).toContain("שיא 520 נק׳");
    expect(text).toContain("83% ניצחונות");
    expect(text).toContain("רצף 4 ימים");
    expect(text).toContain('"\u2068עתליה\u2069"');
    expect(text).toContain("6");
    expect(text).toContain(CANONICAL_ORIGIN);
    expect(measureXWeightedLength(text)).toBeLessThanOrEqual(280);
  });

  it("formats English US Solo career stats with country param and bidi-isolated rarest name", () => {
    const text = formatSoloCareerShareSummary(
      {
        gamesPlayed: 20,
        wins: 17,
        currentStreak: 3,
        bestStreak: 6,
        bestScore: 1450,
        rarestName: { name: "Aurelia", count: 12 },
      },
      "US",
      "en",
    );

    expect(text).toContain("Namesis — Solo Career Stats");
    expect(text).toContain("Best 1,450 pts");
    expect(text).toContain("85% wins");
    expect(text).toContain("3-day streak");
    expect(text).toContain('"\u2068Aurelia\u2069"');
    expect(text).toContain(`${CANONICAL_ORIGIN}/?country=US`);
    expect(measureXWeightedLength(text)).toBeLessThanOrEqual(280);
  });

  it("omits streak when currentStreak is 0 and omits rarest name when absent", () => {
    const text = formatSoloCareerShareSummary(
      {
        gamesPlayed: 5,
        wins: 2,
        currentStreak: 0,
        bestStreak: 2,
        bestScore: 310,
        rarestName: null,
      },
      "US",
      "en",
    );

    expect(text).not.toContain("streak");
    expect(text).not.toContain("Rarest name");
    expect(text).toContain("40% wins");
    expect(measureXWeightedLength(text)).toBeLessThanOrEqual(280);
  });

  it("truncates overly long rarest names to stay <= 280 X weighted chars in both locales", () => {
    const longName = "VeryLongRareCompoundFirstNameThatExceedsThirtyTwoCharactersEasily";
    for (const locale of ["en", "he"] as const) {
      const text = formatSoloCareerShareSummary(
        {
          gamesPlayed: 9999,
          wins: 9999,
          currentStreak: 999,
          bestStreak: 999,
          bestScore: 9999,
          rarestName: { name: longName, count: 999999 },
        },
        "US",
        locale,
      );
      expect(text).toContain("…");
      expect(measureXWeightedLength(text)).toBeLessThanOrEqual(280);
    }
  });
});
