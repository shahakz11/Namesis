import { describe, expect, it } from "vitest";
import type { Player, RoomState, RoundResult } from "@/types";
import {
  extractDailySummaryData,
  resolveSoloRarestName,
  resolveSoloStanding,
} from "./matchSummaryData";
import { createRoomState } from "./room";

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

function makeRoom(
  players: readonly Player[],
  settings?: Partial<RoomState["settings"]>,
): RoomState {
  const room = createRoomState("ROOM1", {
    roundsCount: 3,
    ...settings,
  });
  for (const player of players) {
    room.players[player.id] = player;
  }
  return room;
}

function makeRoundResult(overrides: Partial<RoundResult> & { playerId: string }): RoundResult {
  return {
    nickname: "Player",
    submittedName: "זוהר",
    canonicalName: "זוהר",
    count: 10,
    status: "valid",
    rank: 1,
    basePoints: 100,
    rarityBonus: 20,
    points: 120,
    rarityTier: "legendary",
    rarityPct: 99,
    source: "local_db",
    ...overrides,
  };
}

describe("matchSummaryData", () => {
  describe("resolveSoloStanding", () => {
    it("resolves explicit soloPlayerId even when higher-ranked players or other humans exist", () => {
      const room = makeRoom([
        makePlayer({ id: "bot-1", nickname: "Bot Alpha", isBot: true, score: 350 }),
        makePlayer({ id: "human-1", nickname: "Maya", isBot: false, score: 300 }),
        makePlayer({ id: "human-2", nickname: "Noam", isBot: false, score: 200 }),
      ]);

      const { standings, soloEntry } = resolveSoloStanding(room, "human-2");

      expect(standings.map((entry) => entry.player.id)).toEqual(["bot-1", "human-1", "human-2"]);
      expect(soloEntry?.player.id).toBe("human-2");
      expect(soloEntry?.rank).toBe(3);
    });

    it("falls back to the first non-bot standing when soloPlayerId is omitted or not found", () => {
      const room = makeRoom([
        makePlayer({ id: "bot-1", nickname: "Bot Alpha", isBot: true, score: 400 }),
        makePlayer({ id: "human-1", nickname: "Maya", isBot: false, score: 280 }),
        makePlayer({ id: "bot-2", nickname: "Bot Beta", isBot: true, score: 150 }),
      ]);

      const fromOmitted = resolveSoloStanding(room);
      expect(fromOmitted.soloEntry?.player.id).toBe("human-1");
      expect(fromOmitted.soloEntry?.rank).toBe(2);

      const fromUnknown = resolveSoloStanding(room, "missing-id");
      expect(fromUnknown.soloEntry?.player.id).toBe("human-1");
      expect(fromUnknown.soloEntry?.rank).toBe(2);
    });

    it("falls back to the first standing when all players are bots", () => {
      const room = makeRoom([
        makePlayer({ id: "bot-low", nickname: "Bot Low", isBot: true, score: 120 }),
        makePlayer({ id: "bot-top", nickname: "Bot Top", isBot: true, score: 340 }),
      ]);

      const { standings, soloEntry } = resolveSoloStanding(room);

      expect(standings[0]?.player.id).toBe("bot-top");
      expect(soloEntry?.player.id).toBe("bot-top");
      expect(soloEntry?.rank).toBe(1);
    });

    it("returns empty standings and undefined soloEntry when room has no players", () => {
      const room = makeRoom([]);
      const { standings, soloEntry } = resolveSoloStanding(room);

      expect(standings).toEqual([]);
      expect(soloEntry).toBeUndefined();
    });
  });

  describe("extractDailySummaryData", () => {
    it("prefers explicit dailyChallenge.rounds and dailyChallenge.score when provided", () => {
      const room = makeRoom([
        makePlayer({ id: "p1", nickname: "Maya", score: 210 }),
        makePlayer({ id: "bot-1", nickname: "Bot", isBot: true, score: 300 }),
      ]);
      room.roundResults[1] = [makeRoundResult({ playerId: "p1", count: 5 })];

      const extracted = extractDailySummaryData(
        room,
        {
          puzzleNumber: 42,
          streak: 4,
          rounds: ["legendary", "rare", "miss"],
          score: 450,
        },
        "p1",
      );

      expect(extracted.resolvedPlayerId).toBe("p1");
      expect(extracted.soloEntry?.rank).toBe(2);
      expect(extracted.rounds).toEqual(["legendary", "rare", "miss"]);
      expect(extracted.score).toBe(450);
    });

    it("falls back to extracting rounds from room.roundResults and solo player score", () => {
      const room = makeRoom(
        [
          makePlayer({ id: "bot-1", nickname: "Bot", isBot: true, score: 180 }),
          makePlayer({ id: "p1", nickname: "Maya", score: 260 }),
        ],
        { roundsCount: 3, country: "IL" },
      );
      room.roundResults[1] = [makeRoundResult({ playerId: "p1", count: 10, status: "valid" })];
      room.roundResults[2] = [makeRoundResult({ playerId: "p1", count: 150, status: "valid" })];
      room.roundResults[3] = [makeRoundResult({ playerId: "p1", count: 0, status: "not_found" })];

      const extracted = extractDailySummaryData(room, {
        puzzleNumber: 12,
        streak: 2,
      });

      expect(extracted.resolvedPlayerId).toBe("p1");
      expect(extracted.soloEntry?.player.id).toBe("p1");
      expect(extracted.soloEntry?.rank).toBe(1);
      expect(extracted.score).toBe(260);
      expect(extracted.rounds).toEqual(["legendary", "very_rare", "miss"]);
    });

    it("returns empty rounds and zero score when no player can be resolved", () => {
      const room = makeRoom([], { roundsCount: 5 });

      const extracted = extractDailySummaryData(room, {
        puzzleNumber: 7,
        streak: 0,
      });

      expect(extracted.soloEntry).toBeUndefined();
      expect(extracted.resolvedPlayerId).toBe("");
      expect(extracted.rounds).toEqual([]);
      expect(extracted.score).toBe(0);
    });

    it("uses country calibration when falling back to room.roundResults", () => {
      const room = makeRoom([makePlayer({ id: "p1", nickname: "Alex", score: 100 })], {
        roundsCount: 3,
        country: "US",
      });
      // Count 400 is "legendary" in US calibration (< 500) vs "very_rare" in IL calibration (< 500)
      room.roundResults[1] = [makeRoundResult({ playerId: "p1", count: 400, status: "valid" })];

      const usExtracted = extractDailySummaryData(room, { puzzleNumber: 5, streak: 1 }, "p1", "US");
      const ilExtracted = extractDailySummaryData(room, { puzzleNumber: 5, streak: 1 }, "p1", "IL");

      expect(usExtracted.rounds).toEqual(["legendary", "miss", "miss"]);
      expect(ilExtracted.rounds).toEqual(["very_rare", "miss", "miss"]);
    });
  });

  describe("resolveSoloRarestName", () => {
    it("returns explicit soloRarestName override over room.rarestOverall", () => {
      const room = makeRoom([makePlayer({ id: "p1", nickname: "Maya", score: 200 })]);
      room.rarestOverall = {
        name: "זוהר",
        count: 15,
        playerId: "p1",
        nickname: "Maya",
        round: 1,
      };
      const { soloEntry } = resolveSoloStanding(room, "p1");

      expect(resolveSoloRarestName(room, soloEntry, { name: "אוריון", count: 7 })).toEqual({
        name: "אוריון",
        count: 7,
      });
    });

    it("respects explicit null soloRarestName override even when room.rarestOverall belongs to soloEntry", () => {
      const room = makeRoom([makePlayer({ id: "p1", nickname: "Maya", score: 200 })]);
      room.rarestOverall = {
        name: "זוהר",
        count: 15,
        playerId: "p1",
        nickname: "Maya",
        round: 1,
      };
      const { soloEntry } = resolveSoloStanding(room, "p1");

      expect(resolveSoloRarestName(room, soloEntry, null)).toBeNull();
    });

    it("returns room.rarestOverall when owned by soloEntry", () => {
      const room = makeRoom([
        makePlayer({ id: "p1", nickname: "Maya", score: 200 }),
        makePlayer({ id: "bot-1", nickname: "Bot", isBot: true, score: 150 }),
      ]);
      room.rarestOverall = {
        name: "זוהר",
        count: 15,
        playerId: "p1",
        nickname: "Maya",
        round: 2,
      };
      const { soloEntry } = resolveSoloStanding(room, "p1");

      expect(resolveSoloRarestName(room, soloEntry)).toEqual({ name: "זוהר", count: 15 });
    });

    it("returns null when room.rarestOverall belongs to a different player", () => {
      const room = makeRoom([
        makePlayer({ id: "p1", nickname: "Maya", score: 200 }),
        makePlayer({ id: "bot-1", nickname: "Bot", isBot: true, score: 150 }),
      ]);
      room.rarestOverall = {
        name: "נדיר",
        count: 5,
        playerId: "bot-1",
        nickname: "Bot",
        round: 1,
      };
      const { soloEntry } = resolveSoloStanding(room, "p1");

      expect(resolveSoloRarestName(room, soloEntry)).toBeNull();
    });

    it("falls back to room.rarestOverall when soloEntry is undefined", () => {
      const room = makeRoom([]);
      room.rarestOverall = {
        name: "זוהר",
        count: 12,
        playerId: "p1",
        nickname: "Maya",
        round: 1,
      };

      expect(resolveSoloRarestName(room, undefined)).toEqual({ name: "זוהר", count: 12 });
    });

    it("returns null when room.rarestOverall is null and no override is provided", () => {
      const room = makeRoom([makePlayer({ id: "p1", nickname: "Maya", score: 200 })]);
      const { soloEntry } = resolveSoloStanding(room, "p1");

      expect(resolveSoloRarestName(room, soloEntry)).toBeNull();
    });
  });
});
