import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_ORIGIN } from "@/config/site";
import type { Submission } from "@/types";
import {
  formatDailyShareSummary,
  formatShareSummary,
  formatStreakLabel,
  normalizeShareUrl,
} from "@/ui/share/shareSummary";
import { makePlayer } from "../../tests/helpers/roomFixtures";
import {
  COUNTRY_CALIBRATIONS,
  getCountryCalibration,
  IL_CALIBRATION,
  US_CALIBRATION,
} from "./calibration";
import { createNameDatabase } from "./database";
import { createRoomState } from "./room";
import {
  applyRoundResultsToRoom,
  computeMostConsistent,
  computeRarityPct,
  getRarityTier,
  rankLeaderboard,
  scoreRound,
} from "./scoring";

function makeSub(playerId: string, rawName: string, submittedAt = 1000): Submission {
  return {
    playerId,
    rawName,
    normalizedName: rawName.trim(),
    submittedAt,
  };
}

describe("scoring", () => {
  beforeEach(() => {
    // Guarantee hermetic execution: fail loudly if any test unexpectedly hits real network
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new Error("Unexpected unmocked fetch in unit test")),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("per-country calibration profiles (IL & US)", () => {
    it("defaults omitted calibration to IL and matches explicit IL profile identically", () => {
      expect(getCountryCalibration()).toBe(IL_CALIBRATION);
      expect(getCountryCalibration("IL")).toBe(COUNTRY_CALIBRATIONS.IL);
      expect(getCountryCalibration("US")).toBe(US_CALIBRATION);

      for (const count of [1, 5, 14, 15, 99, 100, 499, 500, 2499, 2500, 14999, 15000, 100000]) {
        expect(getRarityTier(count)).toBe(getRarityTier(count, "IL"));
        expect(computeRarityPct(count)).toBe(computeRarityPct(count, "IL"));
      }
    });

    it("maps US SSA counts across all five rarity tiers", () => {
      expect(getRarityTier(5, "US")).toBe("legendary");
      expect(getRarityTier(499, "US")).toBe("legendary");
      expect(getRarityTier(500, "US")).toBe("very_rare");
      expect(getRarityTier(2_499, "US")).toBe("very_rare");
      expect(getRarityTier(2_500, "US")).toBe("rare");
      expect(getRarityTier(14_999, "US")).toBe("rare");
      expect(getRarityTier(15_000, "US")).toBe("familiar");
      expect(getRarityTier(99_999, "US")).toBe("familiar");
      expect(getRarityTier(100_000, "US")).toBe("mainstream");
      expect(getRarityTier(5_274_520, "US")).toBe("mainstream");
    });

    it("computes distinct non-clamped rarity percentages for US counts from 100,000 to 5,000,000", () => {
      const pct100k = computeRarityPct(100_000, "US");
      const pct250k = computeRarityPct(250_000, "US");
      const pct500k = computeRarityPct(500_000, "US");
      const pct1m = computeRarityPct(1_000_000, "US");
      const pct5m = computeRarityPct(5_000_000, "US");

      expect(pct100k).toBeGreaterThan(pct250k);
      expect(pct250k).toBeGreaterThan(pct500k);
      expect(pct500k).toBeGreaterThan(pct1m);
      expect(pct1m).toBeGreaterThan(pct5m);
      expect(pct100k).toBeGreaterThan(8);
      expect(pct500k).toBeGreaterThan(8);
      expect(pct1m).toBeGreaterThan(8);
      expect(pct5m).toBe(8);
    });

    it("applies US ultraRareThreshold, rarity tiers, rarityPct, and en collation in scoreRound", async () => {
      const db = createNameDatabase(
        {
          Zephyrine: 49, // < 50 (US ultraRareThreshold) -> +20 bonus
          Calliope: 50, // === 50 -> no bonus
          James: 250_000, // US mainstream, non-clamped rarityPct
        },
        { country: "US" },
      );
      const players = [
        makePlayer({ id: "p1", nickname: "Zoe" }),
        makePlayer({ id: "p2", nickname: "Alice" }),
        makePlayer({ id: "p3", nickname: "Bob" }),
      ];
      const subs: Record<string, Submission> = {
        p1: makeSub("p1", "Zephyrine", 100),
        p2: makeSub("p2", "Calliope", 200),
        p3: makeSub("p3", "James", 300),
      };

      const usResults = await scoreRound(players, subs, "none", db, "US");
      const byId = new Map(usResults.map((r) => [r.playerId, r]));

      expect(byId.get("p1")).toMatchObject({
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: US_CALIBRATION.ultraRareBonusPoints,
        points: 120,
        rarityTier: "legendary",
      });
      expect(byId.get("p2")).toMatchObject({
        status: "valid",
        rank: 2,
        basePoints: 70,
        rarityBonus: 0,
        points: 70,
        rarityTier: "legendary",
      });
      expect(byId.get("p3")).toMatchObject({
        status: "valid",
        rank: 3,
        basePoints: 50,
        rarityBonus: 0,
        points: 50,
        rarityTier: "mainstream",
      });
      expect(byId.get("p3")!.rarityPct).toBeGreaterThan(8);
      expect(byId.get("p3")!.rarityPct).toBe(computeRarityPct(250_000, "US"));
    });

    it("uses he collation for IL and en collation for US in rankLeaderboard and computeMostConsistent", () => {
      const localeCompareSpy = vi.spyOn(String.prototype, "localeCompare");
      const tiedPlayers = [
        makePlayer({ id: "p1", nickname: "Beta", score: 100, validRounds: 2, firstPlaceCount: 1 }),
        makePlayer({ id: "p2", nickname: "Alpha", score: 100, validRounds: 2, firstPlaceCount: 1 }),
      ];

      try {
        rankLeaderboard(tiedPlayers, undefined, "IL");
        expect(localeCompareSpy).toHaveBeenCalledWith(expect.any(String), "he");

        localeCompareSpy.mockClear();
        const usRanked = rankLeaderboard(tiedPlayers, undefined, "US");
        expect(localeCompareSpy).toHaveBeenCalledWith(expect.any(String), "en");
        expect(usRanked[0]!.player.nickname).toBe("Alpha");

        const usRoom = createRoomState("US01", { country: "US" });
        usRoom.players = { p1: tiedPlayers[0]!, p2: tiedPlayers[1]! };
        localeCompareSpy.mockClear();
        const consistent = computeMostConsistent(usRoom);
        expect(localeCompareSpy).toHaveBeenCalledWith(expect.any(String), "en");
        expect(consistent?.nickname).toBe("Alpha");
      } finally {
        localeCompareSpy.mockRestore();
      }
    });

    it("formats share summaries with he-IL for IL and en-US for US", () => {
      const toLocaleSpy = vi.spyOn(Number.prototype, "toLocaleString");

      try {
        const usRoom = createRoomState("US99", { country: "US" });
        usRoom.players = {
          p1: makePlayer({ id: "p1", nickname: "Alex", score: 1250 }),
        };
        usRoom.rarestOverall = {
          name: "Zephyr",
          count: 12_345,
          playerId: "p1",
          nickname: "Alex",
          round: 1,
        };

        const partyText = formatShareSummary(usRoom, "https://namesis.app/");
        expect(toLocaleSpy).toHaveBeenCalledWith("en-US");
        expect(partyText).toContain((12_345).toLocaleString("en-US"));

        toLocaleSpy.mockClear();
        const dailyText = formatDailyShareSummary(
          {
            puzzleNumber: 12,
            score: 1250,
            streak: 1000,
            rounds: ["legendary", "rare", "mainstream"],
            shareUrl: "https://namesis.app/",
          },
          "US",
        );
        expect(toLocaleSpy).toHaveBeenCalledWith("en-US");
        expect(dailyText).toContain((1250).toLocaleString("en-US"));

        toLocaleSpy.mockClear();
        formatDailyShareSummary(
          {
            puzzleNumber: 12,
            score: 1250,
            streak: 1000,
            rounds: ["legendary"],
            shareUrl: "https://namesis.app/",
          },
          "IL",
        );
        expect(toLocaleSpy).toHaveBeenCalledWith("he-IL");
      } finally {
        toLocaleSpy.mockRestore();
      }
    });
  });

  describe("US country scoring", () => {
    it("scores US English names case-insensitively, detects duplicates, and evaluates US constraints", async () => {
      const players = [
        makePlayer({ id: "p1", nickname: "Alex" }),
        makePlayer({ id: "p2", nickname: "Sam" }),
        makePlayer({ id: "p3", nickname: "Taylor" }),
        makePlayer({ id: "p4", nickname: "Morgan" }),
        makePlayer({ id: "p5", nickname: "Jamie" }),
      ];

      const usDb = createNameDatabase(
        {
          Jordan: 500_000,
          Quinn: 95_000,
          Mary: 4_100_000,
        },
        { preNormalized: true, country: "US" },
      );

      const results = await scoreRound(
        players,
        {
          p1: makeSub("p1", "jordan"),
          p2: makeSub("p2", "JORDAN"),
          p3: makeSub("p3", "quinn"),
          p4: makeSub("p4", "Mary"),
          p5: makeSub("p5", "נועם"),
        },
        "unisex",
        usDb,
        "US",
      );

      const byId = new Map(results.map((r) => [r.playerId, r]));
      expect(byId.get("p1")?.status).toBe("duplicate");
      expect(byId.get("p2")?.status).toBe("duplicate");
      expect(byId.get("p3")?.status).toBe("valid");
      expect(byId.get("p3")?.canonicalName).toBe("Quinn");
      expect(byId.get("p3")?.rank).toBe(1);
      expect(byId.get("p4")?.status).toBe("invalid_constraint");
      expect(byId.get("p5")?.status).toBe("not_found");
    });

    it("resolves accented/punctuated US names and flags Mary-Ann vs maryann as duplicates", async () => {
      const usDb = createNameDatabase(
        {
          Jose: 580000,
          Maryann: 42100,
          Oconnor: 12,
        },
        { country: "US" },
      );

      const players = [
        makePlayer({ id: "p1", nickname: "Alice" }),
        makePlayer({ id: "p2", nickname: "Bob" }),
        makePlayer({ id: "p3", nickname: "Cara" }),
        makePlayer({ id: "p4", nickname: "Dan" }),
      ];

      const submissions: Record<string, Submission> = {
        p1: makeSub("p1", "Mary-Ann", 100),
        p2: makeSub("p2", "maryann", 110),
        p3: makeSub("p3", "José", 120),
        p4: makeSub("p4", "O'Connor", 130),
      };

      const results = await scoreRound(players, submissions, "none", usDb);
      const byId = new Map(results.map((r) => [r.playerId, r]));

      expect(byId.get("p1")?.status).toBe("duplicate");
      expect(byId.get("p1")?.canonicalName).toBe("Maryann");
      expect(byId.get("p1")?.points).toBe(0);

      expect(byId.get("p2")?.status).toBe("duplicate");
      expect(byId.get("p2")?.canonicalName).toBe("Maryann");
      expect(byId.get("p2")?.points).toBe(0);

      expect(byId.get("p4")?.status).toBe("valid");
      expect(byId.get("p4")?.canonicalName).toBe("Oconnor");
      expect(byId.get("p4")?.rank).toBe(1);
      expect(byId.get("p4")?.points).toBe(120); // 100 base + 20 ultra-rare bonus

      expect(byId.get("p3")?.status).toBe("valid");
      expect(byId.get("p3")?.canonicalName).toBe("Jose");
      expect(byId.get("p3")?.rank).toBe(2);
      expect(byId.get("p3")?.points).toBe(70);
    });

    it("rejects raw US inputs over 30 characters and Hebrew inputs during scoring", async () => {
      const usDb = createNameDatabase({ Maryann: 42100 }, { country: "US" });
      const players = [
        makePlayer({ id: "p1", nickname: "Alice" }),
        makePlayer({ id: "p2", nickname: "Bob" }),
      ];
      const submissions: Record<string, Submission> = {
        p1: makeSub("p1", `Mary${"-".repeat(25)}Ann`, 100),
        p2: makeSub("p2", "דוד", 110),
      };

      const results = await scoreRound(players, submissions, "none", usDb);
      expect(results.every((r) => r.status === "not_found" && r.points === 0)).toBe(true);
    });
  });

  describe("locale-decoupled share summaries ((IL | US) x (he | en))", () => {
    const HEBREW_CHAR_RE = /[\u0590-\u05FF]/;

    it("formats streak labels in Hebrew and English", () => {
      expect(formatStreakLabel(1)).toBe("רצף יום 1");
      expect(formatStreakLabel(5, "he")).toBe("רצף 5 ימים");
      expect(formatStreakLabel(0, "he")).toBe("רצף 0 ימים");

      expect(formatStreakLabel(1, "en")).toBe("1-day streak");
      expect(formatStreakLabel(5, "en")).toBe("5-day streak");
      expect(formatStreakLabel(0, "en")).toBe("0-day streak");
      expect(HEBREW_CHAR_RE.test(formatStreakLabel(12, "en"))).toBe(false);
    });

    it.each(["IL", "US"] as const)(
      "formats daily share summaries for %s in English with zero Hebrew characters and en-US numbers",
      (country) => {
        const spy = vi.spyOn(Number.prototype, "toLocaleString");
        try {
          const text = formatDailyShareSummary(
            {
              puzzleNumber: 42,
              score: 1250,
              streak: 7,
              rounds: ["legendary", "very_rare", "rare", "familiar", "miss"],
              shareUrl: "https://namesis.app/?room=ABC123",
            },
            country,
            "en",
          );

          expect(HEBREW_CHAR_RE.test(text)).toBe(false);
          expect(text).toContain("Namesis #42 📅");
          expect(text).toContain("🟪🟨🟩🟦⬛");
          expect(text).toContain("1,250 pts");
          expect(text).toContain("7-day streak");
          expect(text).toContain("Try to beat today's Daily Challenge:");
          expect(text).toContain("https://namesis.app/");
          expect(spy).toHaveBeenCalledWith("en-US");
        } finally {
          spy.mockRestore();
        }
      },
    );

    it.each(["IL", "US"] as const)(
      "formats daily share summaries for %s in Hebrew when locale is 'he'",
      (country) => {
        const spy = vi.spyOn(Number.prototype, "toLocaleString");
        try {
          const text = formatDailyShareSummary(
            {
              puzzleNumber: 42,
              score: 1250,
              streak: 1,
              rounds: ["legendary", "rare", "miss", "mainstream", "very_rare"],
              shareUrl: "https://namesis.app/",
            },
            country,
            "he",
          );

          expect(text).toContain("נק׳");
          expect(text).toContain("רצף יום 1");
          expect(text).toContain("נסו לנצח את האתגר היומי:");
          expect(spy).toHaveBeenCalledWith("he-IL");
        } finally {
          spy.mockRestore();
        }
      },
    );

    it.each([
      { country: "IL" as const, expectedOnlyIn: "only 9 in Israel" },
      { country: "US" as const, expectedOnlyIn: "only 9 in the US" },
    ])(
      "formats solo share summary for $country in English with zero Hebrew characters",
      ({ country, expectedOnlyIn }) => {
        const room = createRoomState("ROOM01", { country });
        room.players = {
          p1: makePlayer({ id: "p1", nickname: "Alice", score: 1350 }),
        };

        const spy = vi.spyOn(Number.prototype, "toLocaleString");
        try {
          const text = formatShareSummary(
            room,
            "https://namesis.app/",
            {
              soloMode: true,
              soloPlayerId: "p1",
              soloRarestName: { name: "Noga", count: 9 },
              isNewBestScore: true,
            },
            country,
            "en",
          );

          expect(HEBREW_CHAR_RE.test(text)).toBe(false);
          expect(text).toContain("🏆 Namesis — Solo Challenge!");
          expect(text).toContain("1,350 pts");
          expect(text).toContain("New personal best!");
          expect(text).toContain(`💎 My rarest name: "\u2068Noga\u2069" (${expectedOnlyIn})`);
          expect(text).toContain("Think you can beat my score? Play now:");
          expect(spy).toHaveBeenCalledWith("en-US");
        } finally {
          spy.mockRestore();
        }
      },
    );

    it.each([
      { country: "IL" as const, expectedOnlyIn: "רק 9 בישראל" },
      { country: "US" as const, expectedOnlyIn: "רק 9 בארה״ב" },
    ])(
      "formats solo share summary for $country in Hebrew when locale is 'he'",
      ({ country, expectedOnlyIn }) => {
        const room = createRoomState("ROOM01", { country });
        room.players = {
          p1: makePlayer({ id: "p1", nickname: "אליס", score: 1350 }),
        };

        const text = formatShareSummary(
          room,
          "https://namesis.app/",
          {
            soloMode: true,
            soloPlayerId: "p1",
            soloRarestName: { name: "נוגה", count: 9 },
            isNewBestScore: true,
          },
          country,
          "he",
        );

        expect(text).toContain("שיא אישי חדש!");
        expect(text).toContain(expectedOnlyIn);
        expect(text).toContain("חושבים שתצליחו לעקוף את השיא שלי? שחקו עכשיו:");
      },
    );

    it.each(["IL", "US"] as const)(
      "formats multiplayer and daily-via-formatShareSummary for %s in English with zero Hebrew characters",
      (country) => {
        const room = createRoomState("ROOM02", { country });
        room.players = {
          p1: makePlayer({ id: "p1", nickname: "Alice", score: 1420 }),
          p2: makePlayer({ id: "p2", nickname: "Bob", score: 1180 }),
        };

        const mpText = formatShareSummary(room, "https://namesis.app/", undefined, country, "en");
        expect(HEBREW_CHAR_RE.test(mpText)).toBe(false);
        expect(mpText).toContain("🏆 Namesis — Game Summary!");
        expect(mpText).toContain("🥇 #1: \u2068Alice\u2069 (1,420 pts)");
        expect(mpText).toContain("🥈 #2: \u2068Bob\u2069 (1,180 pts)");
        expect(mpText).toContain("Think you know rarer names? Play now:");

        const dailyViaOptions = formatShareSummary(
          room,
          "https://namesis.app/",
          {
            locale: "en",
            dailyChallenge: {
              puzzleNumber: 15,
              streak: 3,
              rounds: ["legendary", "rare", "rare", "familiar", "mainstream"],
              score: 1420,
            },
          },
          country,
        );
        expect(HEBREW_CHAR_RE.test(dailyViaOptions)).toBe(false);
        expect(dailyViaOptions).toContain("Namesis #15 📅");
        expect(dailyViaOptions).toContain("1,420 pts");
        expect(dailyViaOptions).toContain("3-day streak");
      },
    );

    it("emits lang in normalizeShareUrl, formatDailyShareSummary, and formatShareSummary only on country-locale mismatch", () => {
      // Incoming Daily Challenge lang is preserved when no explicit locale overrides it
      expect(
        normalizeShareUrl("https://namesis.app/?daily=2026-03-15&c=IL&target=420&lang=en&extra=1", {
          preserveDailyParams: true,
        }),
      ).toBe("https://namesis.app/?daily=2026-03-15&c=IL&target=420&lang=en");
      expect(
        normalizeShareUrl("https://namesis.app/?daily=2026-03-15&c=IL&target=420&lang=he", {
          preserveDailyParams: true,
        }),
      ).toBe("https://namesis.app/?daily=2026-03-15&c=IL&target=420");
      expect(
        normalizeShareUrl("https://namesis.app/?daily=2026-03-15&c=IL&target=420&lang=fr", {
          preserveDailyParams: true,
        }),
      ).toBe("https://namesis.app/?daily=2026-03-15&c=IL&target=420");

      // Explicit locale overrides incoming Daily Challenge lang
      expect(
        normalizeShareUrl("https://namesis.app/?daily=2026-03-15&c=IL&target=420&lang=en", {
          preserveDailyParams: true,
          locale: "he",
        }),
      ).toBe("https://namesis.app/?daily=2026-03-15&c=IL&target=420");
      expect(
        normalizeShareUrl("https://namesis.app/?daily=2026-03-15&c=US&target=420&lang=en", {
          preserveDailyParams: true,
          locale: "he",
        }),
      ).toBe("https://namesis.app/?daily=2026-03-15&c=US&target=420&lang=he");

      // Country & fallback URLs emit lang only on mismatch
      expect(normalizeShareUrl("https://namesis.app/", { country: "IL", locale: "en" })).toBe(
        "https://namesis.app/?lang=en",
      );
      expect(normalizeShareUrl("https://namesis.app/", { country: "IL", locale: "he" })).toBe(
        "https://namesis.app/",
      );
      expect(normalizeShareUrl("https://namesis.app/", { country: "US", locale: "he" })).toBe(
        "https://namesis.app/?country=US&lang=he",
      );
      expect(normalizeShareUrl("https://namesis.app/", { country: "US", locale: "en" })).toBe(
        "https://namesis.app/?country=US",
      );
      expect(normalizeShareUrl("javascript:alert(1)", { country: "IL", locale: "en" })).toBe(
        `${CANONICAL_ORIGIN}/?lang=en`,
      );
      expect(normalizeShareUrl("", { country: "US", locale: "he" })).toBe(
        `${CANONICAL_ORIGIN}/?country=US&lang=he`,
      );
      expect(normalizeShareUrl("", { country: "IL", locale: "he" })).toBe(CANONICAL_ORIGIN);

      // formatShareSummary emits lang on mismatch for Solo, Party, and Daily
      const ilRoom = createRoomState("ILEN1", { country: "IL" });
      ilRoom.players = { p1: makePlayer({ id: "p1", nickname: "Noa", score: 500 }) };
      expect(
        formatShareSummary(ilRoom, "https://namesis.app/", undefined, "IL", "en")
          .trim()
          .split("\n")
          .pop(),
      ).toBe("https://namesis.app/?lang=en");
      expect(
        formatShareSummary(
          ilRoom,
          "https://namesis.app/",
          { soloMode: true, soloPlayerId: "p1", locale: "he" },
          "IL",
        )
          .trim()
          .split("\n")
          .pop(),
      ).toBe("https://namesis.app/");

      const usRoom = createRoomState("USHE1", { country: "US" });
      usRoom.players = { p1: makePlayer({ id: "p1", nickname: "אלכס", score: 500 }) };
      expect(
        formatShareSummary(usRoom, "https://namesis.app/", undefined, "US", "he")
          .trim()
          .split("\n")
          .pop(),
      ).toBe("https://namesis.app/?country=US&lang=he");
      expect(
        formatShareSummary(
          usRoom,
          "https://namesis.app/",
          { soloMode: true, soloPlayerId: "p1", locale: "en" },
          "US",
        )
          .trim()
          .split("\n")
          .pop(),
      ).toBe("https://namesis.app/?country=US");

      const usDailyHe = formatDailyShareSummary(
        {
          puzzleNumber: 90,
          score: 500,
          streak: 2,
          rounds: ["legendary", "rare", "rare", "familiar", "mainstream"],
          shareUrl: "https://namesis.app/?daily=2026-03-15&c=US&target=500",
        },
        "US",
        "he",
      );
      expect(usDailyHe.trim().split("\n").pop()).toBe(
        "https://namesis.app/?daily=2026-03-15&c=US&target=500&lang=he",
      );
    });
  });

  describe("applyRoundResultsToRoom AFK benching", () => {
    const makeNoSubResult = (playerId: string, nickname: string) => ({
      playerId,
      nickname,
      submittedName: "",
      canonicalName: "",
      count: 0,
      status: "no_submission" as const,
      rank: null,
      basePoints: 0,
      rarityBonus: 0,
      points: 0,
      rarityTier: null,
      rarityPct: 0,
      source: "none" as const,
    });

    const makeSubmittedResult = (
      playerId: string,
      nickname: string,
      status: "valid" | "duplicate" | "invalid_constraint" | "not_found" = "valid",
    ) => ({
      playerId,
      nickname,
      submittedName: "נועה",
      canonicalName: status === "valid" ? "נועה" : "",
      count: status === "valid" ? 250 : 0,
      status,
      rank: status === "valid" ? 1 : null,
      basePoints: status === "valid" ? 100 : 0,
      rarityBonus: 0,
      points: status === "valid" ? 100 : 0,
      rarityTier: status === "valid" ? ("very_rare" as const) : null,
      rarityPct: status === "valid" ? 75 : 0,
      source: "local_db" as const,
    });

    it("increments consecutiveMissedRounds on no_submission, auto-benches at 2 misses, and resets on any submission", () => {
      const room = createRoomState("AFK01", { hostPlays: true });
      room.players = {
        p_active: makePlayer({ id: "p_active", nickname: "Maya", score: 100 }),
        p_idle: makePlayer({ id: "p_idle", nickname: "Dan", score: 420 }),
      };

      // Miss #1: consecutiveMissedRounds -> 1, not benched yet
      const benchedR1 = applyRoundResultsToRoom(room, 1, [
        makeSubmittedResult("p_active", "Maya", "valid"),
        makeNoSubResult("p_idle", "Dan"),
      ]);
      expect(benchedR1).toEqual([]);
      expect(room.players["p_idle"]?.consecutiveMissedRounds).toBe(1);
      expect(room.players["p_idle"]?.isAfkBenched).toBeFalsy();
      expect(room.players["p_idle"]?.score).toBe(420);

      // Miss #2: consecutiveMissedRounds -> 2, auto-benched and returned once
      const benchedR2 = applyRoundResultsToRoom(room, 2, [
        makeSubmittedResult("p_active", "Maya", "valid"),
        makeNoSubResult("p_idle", "Dan"),
      ]);
      expect(benchedR2).toEqual(["p_idle"]);
      expect(room.players["p_idle"]?.consecutiveMissedRounds).toBe(2);
      expect(room.players["p_idle"]?.isAfkBenched).toBe(true);
      expect(room.players["p_idle"]?.score).toBe(420);

      // Miss #3 while already benched: stays benched, not re-reported as newly benched
      const benchedR3 = applyRoundResultsToRoom(room, 3, [
        makeSubmittedResult("p_active", "Maya", "valid"),
        makeNoSubResult("p_idle", "Dan"),
      ]);
      expect(benchedR3).toEqual([]);
      expect(room.players["p_idle"]?.consecutiveMissedRounds).toBe(3);
      expect(room.players["p_idle"]?.isAfkBenched).toBe(true);

      // Submitting even a non-scoring guess (e.g. not_found) resets streak and unbenches
      const benchedR4 = applyRoundResultsToRoom(room, 4, [
        makeSubmittedResult("p_active", "Maya", "valid"),
        makeSubmittedResult("p_idle", "Dan", "not_found"),
      ]);
      expect(benchedR4).toEqual([]);
      expect(room.players["p_idle"]?.consecutiveMissedRounds).toBe(0);
      expect(room.players["p_idle"]?.isAfkBenched).toBe(false);
    });

    it("never auto-benches bots, disconnected players, non-playing hosts, or solo/Daily sessions", () => {
      const room = createRoomState("AFK02", { hostPlays: false });
      room.players = {
        bot_1: makePlayer({ id: "bot_1", nickname: "Bot", isBot: true }),
        p_dc: makePlayer({ id: "p_dc", nickname: "Offline", connected: false }),
        host_AFK02: makePlayer({ id: "host_AFK02", nickname: "Host", isHost: true }),
        p_human: makePlayer({ id: "p_human", nickname: "SoloHuman" }),
      };

      const roundRes = [
        makeNoSubResult("bot_1", "Bot"),
        makeNoSubResult("p_dc", "Offline"),
        makeNoSubResult("host_AFK02", "Host"),
        makeNoSubResult("p_human", "SoloHuman"),
      ];

      // Solo/Daily session skips AFK benching completely
      expect(applyRoundResultsToRoom(room, 1, roundRes, { skipAfkBenching: true })).toEqual([]);
      expect(applyRoundResultsToRoom(room, 2, roundRes, { skipAfkBenching: true })).toEqual([]);
      expect(room.players["p_human"]?.isAfkBenched).toBeFalsy();
      expect(room.players["p_human"]?.consecutiveMissedRounds).toBeUndefined();

      // Multiplayer mode benches connected human after 2 misses, never bot/dc/non-playing host
      expect(applyRoundResultsToRoom(room, 3, roundRes)).toEqual([]);
      expect(applyRoundResultsToRoom(room, 4, roundRes)).toEqual(["p_human"]);
      expect(room.players["p_human"]?.isAfkBenched).toBe(true);
      expect(room.players["bot_1"]?.isAfkBenched).toBeFalsy();
      expect(room.players["p_dc"]?.isAfkBenched).toBeFalsy();
      expect(room.players["host_AFK02"]?.isAfkBenched).toBeFalsy();
    });
  });
});
