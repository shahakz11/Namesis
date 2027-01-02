import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CANONICAL_ORIGIN } from "@/config/site";
import type { NameInsights } from "@/data/nameInsights";
import { createRoomState } from "@/engine/room";
import { ensureDeferredEnglishCatalog, resetI18nForTests, setLocale } from "@/i18n";
import { isolatePlainTextBidi } from "@/ui/bidi";
import {
  formatDailyCareerShareSummary,
  formatNameInsightsTrivia,
  formatShareSummary,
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

describe("isolatePlainTextBidi and cross-script share/trivia FSI/PDI isolation", () => {
  beforeEach(() => {
    resetI18nForTests();
  });

  afterEach(() => {
    resetI18nForTests();
  });

  it("wraps non-empty strings in FSI/PDI, returns empty string unchanged, and avoids double-wrapping", () => {
    expect(isolatePlainTextBidi("")).toBe("");
    expect(isolatePlainTextBidi("Maya")).toBe("\u2068Maya\u2069");
    expect(isolatePlainTextBidi("זוהר!")).toBe("\u2068זוהר!\u2069");
    expect(isolatePlainTextBidi("\u2068Maya\u2069")).toBe("\u2068Maya\u2069");
    expect(isolatePlainTextBidi(isolatePlainTextBidi("Alex (VIP)"))).toBe("\u2068Alex (VIP)\u2069");
    // Adjacent separate isolates are still wrapped as one outer unit
    expect(isolatePlainTextBidi("\u2068A\u2069 & \u2068B\u2069")).toBe(
      "\u2068\u2068A\u2069 & \u2068B\u2069\u2069",
    );
  });

  it("isolates cross-script names, squad names, and nicknames across Solo, Party, and Team Mode summaries", () => {
    // 1. Solo: Hebrew rarest name in English UI, English rarest name in Hebrew UI
    const soloRoom = createRoomState("BIDI1", { roundsCount: 5, country: "IL" });
    soloRoom.players = {
      p1: {
        id: "p1",
        nickname: "מאיה",
        score: 420,
        isBot: false,
        isHost: true,
        connected: true,
        joinedMidRound: false,
        streak: 2,
        validRounds: 5,
        firstPlaceCount: 3,
        bestRarityCount: 19,
      },
    };
    const enSolo = formatShareSummary(
      soloRoom,
      "https://namesis.app/",
      { soloMode: true, soloPlayerId: "p1", soloRarestName: { name: "זוהר!", count: 19 } },
      "IL",
      "en",
    );
    expect(enSolo).toContain('💎 My rarest name: "\u2068זוהר!\u2069"');

    const heSolo = formatShareSummary(
      soloRoom,
      "https://namesis.app/",
      { soloMode: true, soloPlayerId: "p1", soloRarestName: { name: "Aurelia!", count: 12 } },
      "US",
      "he",
    );
    expect(heSolo).toContain('💎 השם הכי נדיר שלי: "\u2068Aurelia!\u2069"');

    // 2. Party: Hebrew nicknames in English UI, English nicknames in Hebrew UI
    const partyRoom = createRoomState("BIDI2", { roundsCount: 5, country: "IL" });
    partyRoom.players = {
      p1: {
        id: "p1",
        nickname: "מאיה (אלופה)",
        score: 480,
        isBot: false,
        isHost: true,
        connected: true,
        joinedMidRound: false,
        streak: 3,
        validRounds: 5,
        firstPlaceCount: 3,
        bestRarityCount: 19,
      },
      p2: {
        id: "p2",
        nickname: "Alex (VIP)",
        score: 360,
        isBot: false,
        isHost: false,
        connected: true,
        joinedMidRound: false,
        streak: 1,
        validRounds: 4,
        firstPlaceCount: 1,
        bestRarityCount: 50,
      },
    };
    partyRoom.rarestOverall = {
      name: "זוהר!",
      count: 19,
      nickname: "מאיה (אלופה)",
      playerId: "p1",
      round: 2,
    };

    const enParty = formatShareSummary(partyRoom, "https://namesis.app/", undefined, "IL", "en");
    expect(enParty).toContain("🥇 #1: \u2068מאיה (אלופה)\u2069 (480 pts)");
    expect(enParty).toContain("🥈 #2: \u2068Alex (VIP)\u2069 (360 pts)");
    expect(enParty).toContain(
      '💎 Rarest name: "\u2068זוהר!\u2069" (only 19 in Israel — \u2068מאיה (אלופה)\u2069)',
    );

    const heParty = formatShareSummary(partyRoom, "https://namesis.app/", undefined, "IL", "he");
    expect(heParty).toContain("🥇 מקום 1: \u2068מאיה (אלופה)\u2069 (480 נק׳)");
    expect(heParty).toContain("🥈 מקום 2: \u2068Alex (VIP)\u2069 (360 נק׳)");
    expect(heParty).toContain(
      '💎 השם הכי נדיר: "\u2068זוהר!\u2069" (רק 19 בישראל — \u2068מאיה (אלופה)\u2069)',
    );

    // 3. Team Mode: cross-script squad names, MVP nickname, and rarest overall
    const teamRoom = createRoomState("BIDI3", { roundsCount: 5, teamMode: true, country: "US" });
    teamRoom.teams = {
      t1: { id: "t1", name: "Crimson Foxes!", color: "crimson" },
      t2: { id: "t2", name: "שועלי הארגמן!", color: "cobalt" },
    };
    teamRoom.players = {
      p1: {
        id: "p1",
        nickname: "Alex (VIP)",
        score: 500,
        isBot: false,
        isHost: true,
        connected: true,
        joinedMidRound: false,
        streak: 3,
        validRounds: 5,
        firstPlaceCount: 3,
        bestRarityCount: 12,
        teamId: "t1",
      },
      p2: {
        id: "p2",
        nickname: "מאיה (אלופה)",
        score: 410,
        isBot: false,
        isHost: false,
        connected: true,
        joinedMidRound: false,
        streak: 1,
        validRounds: 4,
        firstPlaceCount: 1,
        bestRarityCount: 40,
        teamId: "t2",
      },
    };
    teamRoom.rarestOverall = {
      name: "Aurelia!",
      count: 12,
      nickname: "Alex (VIP)",
      playerId: "p1",
      round: 3,
    };

    const heTeam = formatShareSummary(teamRoom, "https://namesis.app/", undefined, "US", "he");
    expect(heTeam).toContain("🥇 מקום 1: \u2068Crimson Foxes!\u2069 (500 נק׳ ממוצע)");
    expect(heTeam).toContain("🥈 מקום 2: \u2068שועלי הארגמן!\u2069 (410 נק׳ ממוצע)");
    expect(heTeam).toContain("⭐ מצטיין/ת המשחק: \u2068Alex (VIP)\u2069 (500 נק׳)");
    expect(heTeam).toContain(
      '💎 השם הכי נדיר: "\u2068Aurelia!\u2069" (רק 12 בארה״ב — \u2068Alex (VIP)\u2069)',
    );

    const enTeam = formatShareSummary(teamRoom, "https://namesis.app/", undefined, "US", "en");
    expect(enTeam).toContain("🥇 #1: \u2068Crimson Foxes!\u2069 (500 avg pts)");
    expect(enTeam).toContain("🥈 #2: \u2068שועלי הארגמן!\u2069 (410 avg pts)");
    expect(enTeam).toContain("⭐ MVP: \u2068Alex (VIP)\u2069 (500 pts)");
    expect(enTeam).toContain(
      '💎 Rarest name: "\u2068Aurelia!\u2069" (only 12 in the US — \u2068Alex (VIP)\u2069)',
    );
  });

  it("isolates trimmed cross-script names in formatNameInsightsTrivia body and title for both he and en", async () => {
    await setLocale("en");
    await ensureDeferredEnglishCatalog();

    const heNameInEn: NameInsights = {
      name: "  זוהר!  ",
      total: 12480,
      gender: { male: 6000, female: 6480 },
      peakYear: 2019,
      peakYearCount: 614,
      decades: [],
      country: "IL",
    };
    const enTrivia = formatNameInsightsTrivia(heNameInEn, {
      country: "IL",
      locale: "en",
      shareUrl: "https://namesis.app/",
    });
    expect(enTrivia.title).toBe("Namesis — \u2068זוהר!\u2069");
    expect(enTrivia.text).toContain("12,480 people in Israel are named \u2068זוהר!\u2069");
    expect(enTrivia.fallbackText).toBe(enTrivia.text);

    const enNameInHe: NameInsights = {
      name: "  Aurelia!  ",
      total: 4321,
      gender: { male: 0, female: 4321 },
      peakYear: 2021,
      peakYearCount: 318,
      decades: [],
      country: "US",
    };
    const heTrivia = formatNameInsightsTrivia(enNameInHe, {
      country: "US",
      locale: "he",
      shareUrl: "https://namesis.app/",
    });
    expect(heTrivia.title).toBe("Namesis — \u2068Aurelia!\u2069");
    expect(heTrivia.text).toContain("\u2068Aurelia!\u2069");
    expect(heTrivia.fallbackText).toBe(heTrivia.text);
  });
});
