import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_ORIGIN } from "@/config/site";
import type { Player, Submission } from "@/types";
import {
  formatDailyShareSummary,
  formatShareSummary,
  formatStreakLabel,
  normalizeShareUrl,
} from "@/ui/share/shareSummary";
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
  computePodium,
  computeRarityPct,
  getRarityTier,
  rankLeaderboard,
  scoreRound,
} from "./scoring";

function makePlayer(overrides: Partial<Player> & { id: string; nickname: string }): Player {
  return {
    score: 0,
    isBot: false,
    isHost: false,
    connected: true,
    joinedMidRound: false,
    streak: 0,
    validRounds: 0,
    firstPlaceCount: 0,
    bestRarityCount: null,
    ...overrides,
  };
}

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

  describe("getRarityTier & computeRarityPct", () => {
    it("classifies exact CBS population-count rarity tier thresholds", () => {
      expect(getRarityTier(1)).toBe("legendary");
      expect(getRarityTier(5)).toBe("legendary");
      expect(getRarityTier(99)).toBe("legendary");
      expect(getRarityTier(100)).toBe("very_rare");
      expect(getRarityTier(499)).toBe("very_rare");
      expect(getRarityTier(500)).toBe("rare");
      expect(getRarityTier(2499)).toBe("rare");
      expect(getRarityTier(2500)).toBe("familiar");
      expect(getRarityTier(14999)).toBe("familiar");
      expect(getRarityTier(15000)).toBe("mainstream");
      expect(getRarityTier(94200)).toBe("mainstream");
      expect(getRarityTier(130529)).toBe("mainstream");
    });

    it("computes bounded monotonic logarithmic rarity percentages", () => {
      const pct1 = computeRarityPct(1);
      const pct9 = computeRarityPct(9);
      const pct42 = computeRarityPct(42);
      const pct500 = computeRarityPct(500);
      const pct94200 = computeRarityPct(94200);

      expect(pct1).toBe(100);
      expect(pct9).toBeGreaterThan(pct42);
      expect(pct42).toBeGreaterThan(pct500);
      expect(pct500).toBeGreaterThan(pct94200);
      expect(pct94200).toBe(8);
    });
  });

  describe("scoreRound", () => {
    it("applies competition ranking (1, 1, 3, 4), base points [100, 70, 50, 25], and +20 uniqueness bonus (<15)", async () => {
      const db = createNameDatabase({
        אחיתופל: 14, // < 15 -> +20 uniqueness bonus
        אלישבע: 14, // < 15 -> +20 uniqueness bonus
        אליעזר: 15, // exactly 15 -> NO uniqueness bonus
        אברהם: 5000,
        אורי: 46500,
      });

      const players = [
        makePlayer({ id: "p1", nickname: "יעל" }),
        makePlayer({ id: "p2", nickname: "תומר" }),
        makePlayer({ id: "p3", nickname: "דנה" }),
        makePlayer({ id: "p4", nickname: "איתי" }),
        makePlayer({ id: "p5", nickname: "רוני" }),
      ];

      const subs: Record<string, Submission> = {
        p1: makeSub("p1", "אחיתופל", 100),
        p2: makeSub("p2", "אלישבע", 200),
        p3: makeSub("p3", "אליעזר", 300),
        p4: makeSub("p4", "אברהם", 400),
        p5: makeSub("p5", "אורי", 500),
      };

      const results = await scoreRound(players, subs, "starts_alef", db);
      const byId = new Map(results.map((r) => [r.playerId, r]));

      // Two-way tie for #1 at count 14 -> both rank 1, 100 + 20 = 120
      expect(byId.get("p1")).toMatchObject({
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        points: 120,
        rarityTier: "legendary",
      });
      expect(byId.get("p2")).toMatchObject({
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        points: 120,
        rarityTier: "legendary",
      });

      // Competition ranking skips rank 2 -> p3 gets rank 3 (50 pts, no bonus at count 15)
      expect(byId.get("p3")).toMatchObject({
        status: "valid",
        rank: 3,
        basePoints: 50,
        rarityBonus: 0,
        points: 50,
        rarityTier: "legendary",
      });

      // Rank 4 and 5 both get 25 base points
      expect(byId.get("p4")).toMatchObject({
        status: "valid",
        rank: 4,
        basePoints: 25,
        rarityBonus: 0,
        points: 25,
      });
      expect(byId.get("p5")).toMatchObject({
        status: "valid",
        rank: 5,
        basePoints: 25,
        rarityBonus: 0,
        points: 25,
      });
    });

    it("supports optional round multiplier (1x default, 2x final round with ultra-rare bonus, duplicates stay 0)", async () => {
      const db = createNameDatabase({
        אחיתופל: 9, // < 15 -> +20 ultra-rare bonus
        אליעזר: 1420,
        אברהם: 8910,
        אורי: 5000,
      });

      const players = [
        makePlayer({ id: "p1", nickname: "מיה" }),
        makePlayer({ id: "p2", nickname: "נועם" }),
        makePlayer({ id: "p3", nickname: "דן" }),
        makePlayer({ id: "p4", nickname: "תמר" }),
        makePlayer({ id: "p5", nickname: "גיל" }),
        makePlayer({ id: "p6", nickname: "יעל" }),
      ];

      const subs: Record<string, Submission> = {
        p1: makeSub("p1", "אחיתופל", 100),
        p2: makeSub("p2", "אליעזר", 200),
        p3: makeSub("p3", "אברהם", 300),
        p4: makeSub("p4", "אורי", 400),
        p5: makeSub("p5", "אורי", 450), // duplicate with p4
        // p6: no submission
      };

      // Omitted options defaults to multiplier = 1
      const defaultResults = await scoreRound(players, subs, "none", db);
      const defaultById = new Map(defaultResults.map((r) => [r.playerId, r]));
      expect(defaultById.get("p1")).toMatchObject({
        basePoints: 100,
        rarityBonus: 20,
        multiplier: 1,
        points: 120,
      });
      expect(defaultById.get("p2")).toMatchObject({
        basePoints: 70,
        rarityBonus: 0,
        multiplier: 1,
        points: 70,
      });

      // Explicit multiplier: 1 matches default
      const explicit1x = await scoreRound(players, subs, "none", db, undefined, { multiplier: 1 });
      const byId1x = new Map(explicit1x.map((r) => [r.playerId, r]));
      expect(byId1x.get("p1")?.points).toBe(120);
      expect(byId1x.get("p1")?.multiplier).toBe(1);

      // Final round multiplier: 2 doubles (basePoints + rarityBonus), keeps duplicates & misses at 0
      const doubleResults = await scoreRound(players, subs, "none", db, undefined, {
        multiplier: 2,
      });
      const doubleById = new Map(doubleResults.map((r) => [r.playerId, r]));

      expect(doubleById.get("p1")).toMatchObject({
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        multiplier: 2,
        points: 240,
      });
      expect(doubleById.get("p2")).toMatchObject({
        status: "valid",
        rank: 2,
        basePoints: 70,
        rarityBonus: 0,
        multiplier: 2,
        points: 140,
      });
      expect(doubleById.get("p3")).toMatchObject({
        status: "valid",
        rank: 3,
        basePoints: 50,
        rarityBonus: 0,
        multiplier: 2,
        points: 100,
      });
      expect(doubleById.get("p4")).toMatchObject({
        status: "duplicate",
        basePoints: 0,
        rarityBonus: 0,
        multiplier: 2,
        points: 0,
      });
      expect(doubleById.get("p5")).toMatchObject({
        status: "duplicate",
        basePoints: 0,
        rarityBonus: 0,
        multiplier: 2,
        points: 0,
      });
      expect(doubleById.get("p6")).toMatchObject({
        status: "no_submission",
        basePoints: 0,
        rarityBonus: 0,
        multiplier: 2,
        points: 0,
      });
    });

    it("awards +20 uniqueness bonus strictly for valid unique count < 15 (14 -> +20, 15 -> 0, duplicate count 10 -> 0)", async () => {
      const db = createNameDatabase({
        אחיתופל: 14,
        אליעזר: 15,
        אבנר: 10,
      });

      const players = [
        makePlayer({ id: "p1", nickname: "יעל" }),
        makePlayer({ id: "p2", nickname: "תומר" }),
        makePlayer({ id: "p3", nickname: "דנה" }),
        makePlayer({ id: "p4", nickname: "איתי" }),
      ];

      const subs: Record<string, Submission> = {
        p1: makeSub("p1", "אחיתופל", 100),
        p2: makeSub("p2", "אליעזר", 200),
        p3: makeSub("p3", "אבנר", 300),
        p4: makeSub("p4", "אבנר", 400), // duplicate with count 10
      };

      const results = await scoreRound(players, subs, "starts_alef", db);
      const byId = new Map(results.map((r) => [r.playerId, r]));

      expect(byId.get("p1")).toMatchObject({
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        points: 120,
      });
      expect(byId.get("p2")).toMatchObject({
        status: "valid",
        rank: 2,
        basePoints: 70,
        rarityBonus: 0,
        points: 70,
      });
      expect(byId.get("p3")).toMatchObject({
        status: "duplicate",
        rarityBonus: 0,
        points: 0,
      });
      expect(byId.get("p4")).toMatchObject({
        status: "duplicate",
        rarityBonus: 0,
        points: 0,
      });
    });

    it("detects duplicates via canonical final-letter-unified key & space-to-hyphen normalization", async () => {
      const db = createNameDatabase({
        אברהם: 50,
        "בת-שבע": 80,
        תמר: 49200,
      });

      const players = [
        makePlayer({ id: "p1", nickname: "נועה" }),
        makePlayer({ id: "p2", nickname: "עידו" }),
        makePlayer({ id: "p3", nickname: "שירה" }),
        makePlayer({ id: "p4", nickname: "גיא" }),
        makePlayer({ id: "p5", nickname: "מאיה" }),
      ];

      const subs: Record<string, Submission> = {
        p1: makeSub("p1", "אברהם"),
        p2: makeSub("p2", "אברהמ"), // final-letter collision with p1
        p3: makeSub("p3", "בת שבע"), // space-to-hyphen collision with p4
        p4: makeSub("p4", "בת־שבע"),
        p5: makeSub("p5", "תמר"),
      };

      const results = await scoreRound(players, subs, "none", db);
      const byId = new Map(results.map((r) => [r.playerId, r]));

      expect(byId.get("p1")).toMatchObject({
        status: "duplicate",
        points: 0,
        rank: null,
        rarityBonus: 0,
      });
      expect(byId.get("p2")).toMatchObject({
        status: "duplicate",
        points: 0,
      });
      expect(byId.get("p3")).toMatchObject({
        status: "duplicate",
        points: 0,
      });
      expect(byId.get("p4")).toMatchObject({
        status: "duplicate",
        points: 0,
      });

      // Only p5 survived -> Rank 1 (100 pts)
      expect(byId.get("p5")).toMatchObject({
        status: "valid",
        rank: 1,
        points: 100,
      });
    });

    it("NEVER calls data.gov.il fetch when a submission fails the round constraint first", async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      const db = createNameDatabase({ אברהם: 74300 });
      const players = [makePlayer({ id: "p1", nickname: "יעל" })];
      // "בבבבב" is NOT in DB, AND fails "starts_alef" -> MUST fail constraint without fetch!
      const subs: Record<string, Submission> = {
        p1: makeSub("p1", "בבבבב"),
      };

      const results = await scoreRound(players, subs, "starts_alef", db);
      expect(results[0]).toMatchObject({
        status: "invalid_constraint",
        points: 0,
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("handles no_submission, not_found, mid-round joiners, and all-disqualified rounds cleanly", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ result: { records: [] } }),
      });
      vi.stubGlobal("fetch", fetchMock);

      const db = createNameDatabase({ דוד: 94200 });
      const players = [
        makePlayer({ id: "p1", nickname: "יעל" }),
        makePlayer({ id: "p2", nickname: "תומר" }),
        makePlayer({ id: "p3", nickname: "מצטרף", joinedMidRound: true }),
      ];

      const subs: Record<string, Submission> = {
        p2: makeSub("p2", "שםמומצא"),
      };

      const results = await scoreRound(players, subs, "none", db);
      expect(results).toHaveLength(2); // mid-round joiner excluded
      const byId = new Map(results.map((r) => [r.playerId, r]));
      expect(byId.get("p1")?.status).toBe("no_submission");
      expect(byId.get("p2")?.status).toBe("not_found");
      expect(byId.get("p1")?.points).toBe(0);
      expect(byId.get("p2")?.points).toBe(0);
      expect(byId.get("p1")?.rarityTier).toBeNull();
      expect(byId.get("p2")?.rarityTier).toBeNull();
    });

    it("assigns rarityTier strictly from fixed CBS population count regardless of rank or duplicates", async () => {
      const db = createNameDatabase({
        אחיתופל: 12, // legendary (< 100)
        אלישבע: 42, // legendary (< 100)
        אבנר: 42, // legendary (< 100)
        אורי: 25_000, // mainstream (>= 15,000)
        אדם: 80_000, // mainstream (>= 15,000)
        איתן: 800, // rare (500..2,499)
        בנימין: 3_200, // familiar (2,500..14,999)
      });

      // Scenario 1: Mainstream name wins 1st place -> MUST still be "mainstream"
      const mainstreamPlayers = [
        makePlayer({ id: "m1", nickname: "יעל" }),
        makePlayer({ id: "m2", nickname: "תומר" }),
      ];
      const mainstreamResults = await scoreRound(
        mainstreamPlayers,
        {
          m1: makeSub("m1", "אורי"),
          m2: makeSub("m2", "אדם"),
        },
        "none",
        db,
      );
      const mainstreamById = new Map(mainstreamResults.map((r) => [r.playerId, r]));
      expect(mainstreamById.get("m1")).toMatchObject({
        rank: 1,
        rarityTier: "mainstream",
      });
      expect(mainstreamById.get("m2")).toMatchObject({
        rank: 2,
        rarityTier: "mainstream",
      });

      // Scenario 2: Legendary name finishes last (rank 2 behind count 12) -> MUST still be "legendary",
      // and duplicate / constraint-failed CBS names STILL receive their exact CBS rarityTier
      const mixedPlayers = [
        makePlayer({ id: "p1", nickname: "נועה" }),
        makePlayer({ id: "p2", nickname: "עידו" }),
        makePlayer({ id: "p3", nickname: "שירה" }),
        makePlayer({ id: "p4", nickname: "גיא" }),
        makePlayer({ id: "p5", nickname: "מאיה" }),
      ];
      const mixedResults = await scoreRound(
        mixedPlayers,
        {
          p1: makeSub("p1", "אחיתופל"), // count 12 -> rank 1, legendary
          p2: makeSub("p2", "אלישבע"), // count 42 -> rank 2 (last valid), STILL legendary
          p3: makeSub("p3", "איתן"), // duplicate count 800 -> rare
          p4: makeSub("p4", "איתן"), // duplicate count 800 -> rare (same tier!)
          p5: makeSub("p5", "בנימין"), // fails starts_alef, count 3200 -> familiar
        },
        "starts_alef",
        db,
      );
      const mixedById = new Map(mixedResults.map((r) => [r.playerId, r]));

      expect(mixedById.get("p1")).toMatchObject({
        status: "valid",
        rank: 1,
        rarityTier: "legendary",
      });
      expect(mixedById.get("p2")).toMatchObject({
        status: "valid",
        rank: 2,
        rarityTier: "legendary",
      });
      expect(mixedById.get("p3")).toMatchObject({
        status: "duplicate",
        count: 800,
        rarityTier: "rare",
      });
      expect(mixedById.get("p4")).toMatchObject({
        status: "duplicate",
        count: 800,
        rarityTier: "rare",
      });
      expect(mixedById.get("p5")).toMatchObject({
        status: "invalid_constraint",
        count: 3_200,
        rarityTier: "familiar",
      });

      // Two different names with the exact same count (42) in separate positions get identical rarityTier
      const tieResults = await scoreRound(
        [makePlayer({ id: "t1", nickname: "א" }), makePlayer({ id: "t2", nickname: "ב" })],
        {
          t1: makeSub("t1", "אלישבע"),
          t2: makeSub("t2", "אבנר"),
        },
        "none",
        db,
      );
      expect(tieResults[0]!.rarityTier).toBe("legendary");
      expect(tieResults[1]!.rarityTier).toBe("legendary");
    });

    it("sanitizes invisible BiDi and zero-width marks during IL and US round scoring", async () => {
      const ilDb = createNameDatabase({
        אברהם: 5000,
        אלישבע: 42,
        דוד: 94200,
      });

      const ilPlayers = [
        makePlayer({ id: "p1", nickname: "יעל" }),
        makePlayer({ id: "p2", nickname: "תומר" }),
        makePlayer({ id: "p3", nickname: "דנה" }),
        makePlayer({ id: "p4", nickname: "איתי" }),
      ];

      const ilSubs: Record<string, Submission> = {
        p1: makeSub("p1", "\u200Fאלישבע\u200E", 100),
        p2: makeSub("p2", "\u2067אב\u200Bרהם\u2069", 200),
        p3: makeSub("p3", "\uFEFFאברהם", 250), // duplicate of p2 after stripping marks
        p4: makeSub("p4", "\u200F\u200B\u2066\u2069", 300), // invisible-only -> no_submission
      };

      const ilResults = await scoreRound(ilPlayers, ilSubs, "starts_alef", ilDb);
      const ilById = new Map(ilResults.map((r) => [r.playerId, r]));

      expect(ilById.get("p1")).toMatchObject({
        status: "valid",
        rank: 1,
        submittedName: "אלישבע",
        canonicalName: "אלישבע",
        count: 42,
      });
      expect(ilById.get("p2")).toMatchObject({
        status: "duplicate",
        submittedName: "אברהם",
        canonicalName: "אברהם",
      });
      expect(ilById.get("p3")).toMatchObject({
        status: "duplicate",
        submittedName: "אברהם",
        canonicalName: "אברהם",
      });
      expect(ilById.get("p4")).toMatchObject({
        status: "no_submission",
        submittedName: "",
        canonicalName: "",
      });

      const usDb = createNameDatabase(
        {
          Alice: 1200,
          Arthur: 450,
        },
        { country: "US" },
      );

      const usPlayers = [
        makePlayer({ id: "u1", nickname: "Sam" }),
        makePlayer({ id: "u2", nickname: "Alex" }),
        makePlayer({ id: "u3", nickname: "Pat" }),
      ];

      const usSubs: Record<string, Submission> = {
        u1: makeSub("u1", "\u2066Ar\u200Bthur\u2069", 100),
        u2: makeSub("u2", "\uFEFF\u200EAlice\u200F", 200),
        u3: makeSub("u3", "\u200E\u200F\u200B", 300),
      };

      const usResults = await scoreRound(usPlayers, usSubs, "starts_a", usDb, "US");
      const usById = new Map(usResults.map((r) => [r.playerId, r]));

      expect(usById.get("u1")).toMatchObject({
        status: "valid",
        rank: 1,
        submittedName: "Arthur",
        canonicalName: "Arthur",
        count: 450,
      });
      expect(usById.get("u2")).toMatchObject({
        status: "valid",
        rank: 2,
        submittedName: "Alice",
        canonicalName: "Alice",
        count: 1200,
      });
      expect(usById.get("u3")).toMatchObject({
        status: "no_submission",
        submittedName: "",
        canonicalName: "",
      });
    });
  });

  describe("rankLeaderboard, computePodium & computeMostConsistent", () => {
    it("breaks ties by bestRarityCount asc then firstPlaceCount desc, and shares rank on exact ties", () => {
      const p1 = makePlayer({
        id: "p1",
        nickname: "א",
        score: 200,
        bestRarityCount: 50,
        firstPlaceCount: 1,
      });
      const p2 = makePlayer({
        id: "p2",
        nickname: "ב",
        score: 200,
        bestRarityCount: 12, // rarer gem wins tie over p1!
        firstPlaceCount: 0,
      });
      const p3 = makePlayer({
        id: "p3",
        nickname: "ג",
        score: 200,
        bestRarityCount: 50,
        firstPlaceCount: 1, // exact tie with p1!
      });
      const p4 = makePlayer({
        id: "p4",
        nickname: "ד",
        score: 100,
        bestRarityCount: 100,
        firstPlaceCount: 0,
      });

      const prevRanks = new Map<string, number>([
        ["p1", 1],
        ["p2", 3],
        ["p3", 2],
        ["p4", 4],
      ]);

      const ranked = rankLeaderboard([p1, p2, p3, p4], prevRanks);
      expect(ranked.map((e) => [e.player.id, e.rank, e.rankDelta])).toEqual([
        ["p2", 1, 2], // moved from 3 -> 1 (+2)
        ["p1", 2, -1], // moved from 1 -> 2 (-1)
        ["p3", 2, 0], // tied with p1 at rank 2
        ["p4", 4, 0], // competition rank skips 3 -> 4
      ]);

      const podium = computePodium([p1, p2, p3, p4]);
      expect(podium.map((p) => [p.player.id, p.rank])).toEqual([
        ["p2", 1],
        ["p1", 2],
        ["p3", 2],
      ]);
    });

    it("computes mostConsistentPlayer accurately and returns null when zero valid rounds exist", () => {
      const room = createRoomState("ABCDE");
      room.players = {
        p1: makePlayer({
          id: "p1",
          nickname: "יעל",
          validRounds: 4,
          firstPlaceCount: 1,
          bestRarityCount: 200,
        }),
        p2: makePlayer({
          id: "p2",
          nickname: "תומר",
          validRounds: 4,
          firstPlaceCount: 2,
          bestRarityCount: 500,
        }),
      };

      expect(computeMostConsistent(room)).toEqual({
        playerId: "p2",
        nickname: "תומר",
        validRounds: 4,
        firstPlaceCount: 2,
        bestRarityCount: 500,
      });

      const emptyRoom = createRoomState("EMPTY");
      emptyRoom.players = {
        p1: makePlayer({ id: "p1", nickname: "יעל" }),
      };
      expect(computeMostConsistent(emptyRoom)).toBeNull();
    });
  });

  describe("formatShareSummary", () => {
    it("formats a crisp Hebrew WhatsApp/Telegram summary with podium and rarest gem", () => {
      const room = createRoomState("K7P2M");
      room.players = {
        p1: makePlayer({ id: "p1", nickname: "יעל", score: 340, bestRarityCount: 9 }),
        p2: makePlayer({ id: "p2", nickname: "תומר", score: 270, bestRarityCount: 42 }),
        p3: makePlayer({ id: "p3", nickname: "דנה", score: 150, bestRarityCount: 800 }),
      };
      room.rarestOverall = {
        name: "אחיתופל",
        count: 9,
        playerId: "p1",
        nickname: "יעל",
        round: 2,
      };

      const text = formatShareSummary(room, "https://namesis.app/?room=K7P2M");
      expect(text).toContain("🏆 Namesis — סיכום משחק!");
      expect(text).toContain("🥇 מקום 1: יעל (340 נק׳)");
      expect(text).toContain("🥈 מקום 2: תומר (270 נק׳)");
      expect(text).toContain("🥉 מקום 3: דנה (150 נק׳)");
      expect(text).toContain('💎 השם הכי נדיר: "אחיתופל" (רק 9 בישראל — יעל)');
      expect(text).toContain("https://namesis.app/");
      expect(text).not.toContain("?room=");
    });

    it("strips query params and hash fragments while preserving subpath deployments", () => {
      const room = createRoomState("SUB12");
      room.players = {
        p1: makePlayer({ id: "p1", nickname: "יעל", score: 200 }),
      };

      const partyText = formatShareSummary(room, "https://example.com/namesis/?room=SUB12#podium");
      expect(partyText.trim().split("\n").pop()).toBe("https://example.com/namesis");
      expect(partyText).not.toContain("?room=");
      expect(partyText).not.toContain("#podium");

      const soloText = formatShareSummary(room, "https://example.com/namesis/?room=SUB12#top", {
        soloMode: true,
        soloPlayerId: "p1",
      });
      expect(soloText.trim().split("\n").pop()).toBe("https://example.com/namesis");
      expect(soloText).not.toContain("?room=");
      expect(soloText).not.toContain("#top");
    });

    it("falls back to CANONICAL_ORIGIN when shareUrl is empty, malformed, or non-http(s)", () => {
      const room = createRoomState("FALL1");
      room.players = {
        p1: makePlayer({ id: "p1", nickname: "יעל", score: 100 }),
      };

      for (const badUrl of [
        "",
        "   ",
        "not-a-url",
        "file:///index.html",
        "about:blank",
        "javascript:alert(1)",
      ]) {
        const text = formatShareSummary(room, badUrl);
        expect(text.trim().split("\n").pop()).toBe(CANONICAL_ORIGIN);
      }
    });

    it("omits 3rd place in 2-player games and omits rarest line when no valid names exist", () => {
      const room = createRoomState("AB12C");
      room.players = {
        p1: makePlayer({ id: "p1", nickname: "נועה", score: 0 }),
        p2: makePlayer({ id: "p2", nickname: "עומר", score: 0 }),
      };
      const text = formatShareSummary(room, "https://namesis.app/");
      expect(text).not.toContain("🥉");
      expect(text).not.toContain("💎");
    });

    it("formats rarestOverall.count using he-IL locale", () => {
      const localeSpy = vi.spyOn(Number.prototype, "toLocaleString");
      try {
        const room = createRoomState("HEIL1");
        room.players = {
          p1: makePlayer({ id: "p1", nickname: "יעל", score: 100 }),
        };
        room.rarestOverall = {
          name: "עתליה",
          count: 12345,
          playerId: "p1",
          nickname: "יעל",
          round: 1,
        };
        const text = formatShareSummary(room, "https://namesis.app/");
        expect(localeSpy).toHaveBeenCalledWith("he-IL");
        expect(localeSpy).not.toHaveBeenCalledWith("en-US");
        expect(text).toContain((12345).toLocaleString("he-IL"));
      } finally {
        localeSpy.mockRestore();
      }
    });

    it("formats Hebrew party podium scores >= 1,000 with he-IL locale separators", () => {
      const room = createRoomState("HESC1");
      room.players = {
        p1: makePlayer({ id: "p1", nickname: "יעל", score: 1250 }),
        p2: makePlayer({ id: "p2", nickname: "תומר", score: 1040 }),
        p3: makePlayer({ id: "p3", nickname: "דנה", score: 980 }),
      };

      const text = formatShareSummary(room, "https://namesis.app/");
      expect(text).toContain(`🥇 מקום 1: יעל (${(1250).toLocaleString("he-IL")} נק׳)`);
      expect(text).toContain(`🥈 מקום 2: תומר (${(1040).toLocaleString("he-IL")} נק׳)`);
      expect(text).toContain(`🥉 מקום 3: דנה (${(980).toLocaleString("he-IL")} נק׳)`);
    });

    it("formats a solo-challenge summary with clean URL, personal best callout, and solo rarest name", () => {
      const room = createRoomState("SOLO1");
      room.players = {
        host_SOLO1: makePlayer({
          id: "host_SOLO1",
          nickname: "שחקן",
          score: 1250,
          isHost: true,
          isBot: false,
        }),
        bot_1: makePlayer({
          id: "bot_1",
          nickname: "בוט אלון",
          score: 900,
          isBot: true,
        }),
      };
      room.rarestOverall = {
        name: "שםבוט",
        count: 3,
        playerId: "bot_1",
        nickname: "בוט אלון",
        round: 1,
      };

      const text = formatShareSummary(room, "https://namesis.app/", {
        soloMode: true,
        soloPlayerId: "host_SOLO1",
        soloRarestName: { name: "אביגילון", count: 14 },
        isNewBestScore: true,
      });

      expect(text).toContain("🏆 Namesis — אתגר סולו!");
      expect(text).toContain("🥇 סיימתי במקום 1 מול הבוטים");
      expect(text).toContain((1250).toLocaleString("he-IL"));
      expect(text).toContain("(שיא אישי חדש!)");
      expect(text).toContain('💎 השם הכי נדיר שלי: "אביגילון" (רק 14 בישראל)');
      expect(text).not.toContain("שםבוט");
      expect(text).toContain("https://namesis.app/");
      expect(text).not.toContain("?room=");
    });

    it("omits rarest line in solo-challenge summary when player had no valid names", () => {
      const room = createRoomState("SOLO2");
      room.players = {
        host_SOLO2: makePlayer({
          id: "host_SOLO2",
          nickname: "שחקן",
          score: 0,
          isHost: true,
          isBot: false,
        }),
      };

      const text = formatShareSummary(room, "https://namesis.app/", {
        soloMode: true,
        soloPlayerId: "host_SOLO2",
        soloRarestName: null,
        isNewBestScore: false,
      });

      expect(text).toContain("🏆 Namesis — אתגר סולו!");
      expect(text).not.toContain("(שיא אישי חדש!)");
      expect(text).not.toContain("💎");
      expect(text).toContain("https://namesis.app/");
      expect(text).not.toContain("?room=");
    });

    it("preserves validated Daily Challenge deep-link query params while stripping invalid params and keeping Solo/Party bare", () => {
      const dailyUrl =
        "https://namesis.app/?daily=2026-03-15&c=IL&target=440&by=%D7%A0%D7%95%D7%A2%D7%94&extra=drop#frag";
      const dailyText = formatDailyShareSummary({
        puzzleNumber: 74,
        score: 440,
        streak: 3,
        rounds: ["legendary", "very_rare", "rare", "familiar", "mainstream"],
        shareUrl: dailyUrl,
      });
      expect(dailyText.trim().split("\n").pop()).toBe(
        "https://namesis.app/?daily=2026-03-15&c=IL&target=440&by=%D7%A0%D7%95%D7%A2%D7%94",
      );

      const badDailyText = formatDailyShareSummary({
        puzzleNumber: 74,
        score: 440,
        streak: 1,
        rounds: ["legendary"],
        shareUrl: "https://namesis.app/?daily=invalid&c=XX&target=-5",
      });
      expect(badDailyText.trim().split("\n").pop()).toBe("https://namesis.app/");

      const room = createRoomState("DAILY");
      room.players = {
        p1: makePlayer({ id: "p1", nickname: "נועה", score: 440 }),
      };

      const dailyViaFormatShare = formatShareSummary(room, dailyUrl, {
        soloMode: true,
        soloPlayerId: "p1",
        dailyChallenge: {
          puzzleNumber: 74,
          streak: 3,
          rounds: ["legendary", "very_rare", "rare", "familiar", "mainstream"],
          score: 440,
        },
      });
      expect(dailyViaFormatShare.trim().split("\n").pop()).toBe(
        "https://namesis.app/?daily=2026-03-15&c=IL&target=440&by=%D7%A0%D7%95%D7%A2%D7%94",
      );

      // Solo and Party modes remain bare homepage URLs even if query params are passed
      const soloText = formatShareSummary(room, dailyUrl, {
        soloMode: true,
        soloPlayerId: "p1",
      });
      expect(soloText.trim().split("\n").pop()).toBe("https://namesis.app/");

      const partyText = formatShareSummary(room, dailyUrl);
      expect(partyText.trim().split("\n").pop()).toBe("https://namesis.app/");
    });

    it("appends ?country=US to Solo and Party share URLs while keeping IL bare and US Daily links unchanged", () => {
      const usRoom = createRoomState("US123", { country: "US" });
      usRoom.players = {
        p1: makePlayer({ id: "p1", nickname: "Alex", score: 420 }),
        p2: makePlayer({ id: "p2", nickname: "Sam", score: 310 }),
      };

      const usPartyRoot = formatShareSummary(usRoom, "https://namesis.app/");
      expect(usPartyRoot.trim().split("\n").pop()).toBe("https://namesis.app/?country=US");

      const usSoloRoot = formatShareSummary(usRoom, "https://namesis.app/", {
        soloMode: true,
        soloPlayerId: "p1",
      });
      expect(usSoloRoot.trim().split("\n").pop()).toBe("https://namesis.app/?country=US");

      // Subpath deployments append ?country=US without adding a duplicate slash
      const usPartySubpath = formatShareSummary(
        usRoom,
        "https://example.com/namesis/?room=US123&extra=drop#podium",
      );
      expect(usPartySubpath.trim().split("\n").pop()).toBe(
        "https://example.com/namesis?country=US",
      );
      expect(usPartySubpath).not.toContain("room=");
      expect(usPartySubpath).not.toContain("extra=");
      expect(usPartySubpath).not.toContain("#podium");

      // Untrusted query params (including ?daily=... and arbitrary keys) are stripped before appending ?country=US
      const usDailyUrl =
        "https://namesis.app/?daily=2026-03-15&c=US&target=420&by=Alex&extra=drop#frag";
      const usSoloFromDirtyUrl = formatShareSummary(usRoom, usDailyUrl, {
        soloMode: true,
        soloPlayerId: "p1",
      });
      expect(usSoloFromDirtyUrl.trim().split("\n").pop()).toBe("https://namesis.app/?country=US");
      expect(usSoloFromDirtyUrl).not.toContain("daily=");
      expect(usSoloFromDirtyUrl).not.toContain("extra=");

      // Invalid, empty, or non-http(s) share URLs fall back to CANONICAL_ORIGIN with ?country=US
      for (const badUrl of [
        "",
        "   ",
        "not-a-url",
        "file:///index.html",
        "about:blank",
        "javascript:alert(1)",
      ]) {
        const partyFallback = formatShareSummary(usRoom, badUrl);
        expect(partyFallback.trim().split("\n").pop()).toBe(`${CANONICAL_ORIGIN}/?country=US`);

        const soloFallback = formatShareSummary(usRoom, badUrl, {
          soloMode: true,
          soloPlayerId: "p1",
        });
        expect(soloFallback.trim().split("\n").pop()).toBe(`${CANONICAL_ORIGIN}/?country=US`);
      }

      // Daily Challenge shares keep validated ?daily=...&c=US&target=... unchanged
      const usDailyShare = formatShareSummary(usRoom, usDailyUrl, {
        soloMode: true,
        soloPlayerId: "p1",
        dailyChallenge: {
          puzzleNumber: 74,
          streak: 2,
          rounds: ["legendary", "rare", "familiar", "mainstream", "miss"],
          score: 420,
        },
      });
      expect(usDailyShare.trim().split("\n").pop()).toBe(
        "https://namesis.app/?daily=2026-03-15&c=US&target=420&by=Alex",
      );
      expect(usDailyShare).not.toContain("country=US");

      // IL Solo and Party recaps remain bare (default country omitted)
      const ilRoom = createRoomState("IL123", { country: "IL" });
      ilRoom.players = {
        p1: makePlayer({ id: "p1", nickname: "יעל", score: 300 }),
      };
      expect(
        formatShareSummary(ilRoom, "https://namesis.app/?country=US&room=IL123#top")
          .trim()
          .split("\n")
          .pop(),
      ).toBe("https://namesis.app/");
      expect(
        formatShareSummary(ilRoom, "https://namesis.app/?country=US&room=IL123#top", {
          soloMode: true,
          soloPlayerId: "p1",
        })
          .trim()
          .split("\n")
          .pop(),
      ).toBe("https://namesis.app/");
    });
  });

  describe("spectator exclusion from scoring", () => {
    it("only scores active room.players and ignores spectators even if a stray submission exists", async () => {
      const room = createRoomState("SPEC4");
      room.players = {
        p1: makePlayer({ id: "p1", nickname: "יעל" }),
      };
      room.spectators = {
        spec_1: { id: "spec_1", nickname: "צופה", connected: true, joinedAt: 100 },
      };

      const db = createNameDatabase({
        דוד: 1200,
        אחיתופל: 5,
      });

      const results = await scoreRound(
        Object.values(room.players),
        {
          p1: makeSub("p1", "דוד"),
          spec_1: makeSub("spec_1", "אחיתופל"),
        },
        "none",
        db,
      );

      expect(results).toHaveLength(1);
      expect(results[0]!.playerId).toBe("p1");
      expect(results[0]!.status).toBe("valid");
      expect(results.some((r) => r.playerId === "spec_1")).toBe(false);
    });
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
          expect(text).toContain(`💎 My rarest name: "Noga" (${expectedOnlyIn})`);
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
        expect(mpText).toContain("🥇 #1: Alice (1,420 pts)");
        expect(mpText).toContain("🥈 #2: Bob (1,180 pts)");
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
