import { describe, expect, it } from "vitest";
import type { Player } from "@/types";
import { isValidRoomCode } from "@/types";
import {
  areAllActiveSubmitted,
  createRoomState,
  disambiguateNickname,
  generateRoomCode,
  sanitizeRoomForPeer,
} from "./room";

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

describe("room", () => {
  it("generates valid 5-character unambiguous room codes", () => {
    for (let i = 0; i < 30; i++) {
      const code = generateRoomCode();
      expect(code).toHaveLength(5);
      expect(isValidRoomCode(code)).toBe(true);
      expect(code).not.toMatch(/[01IO]/);
    }
  });

  it("creates RoomState with merged default settings", () => {
    const room = createRoomState("K7P2M", { roundsCount: 7, hostPlays: true });
    expect(room.code).toBe("K7P2M");
    expect(room.phase).toBe("lobby");
    expect(room.settings.roundsCount).toBe(7);
    expect(room.settings.hostPlays).toBe(true);
    expect(room.settings.roundDurationSec).toBe(30);
    expect(room.settings.constraintMode).toBe("classic");
  });

  describe("sanitizeRoomForPeer (anti-cheat secret guess stripping)", () => {
    it("strips ALL other players' guesses during countdown, input, and finalizing phases", () => {
      for (const phase of ["countdown", "input", "finalizing"] as const) {
        const room = createRoomState("K7P2M");
        room.phase = phase;
        room.round = 2;
        room.submissions[2] = {
          p1: {
            playerId: "p1",
            rawName: "אחיתופל",
            normalizedName: "אחיתופל",
            submittedAt: 100,
          },
          p2: {
            playerId: "p2",
            rawName: "תמרה",
            normalizedName: "תמרה",
            submittedAt: 200,
          },
        };

        const forP1 = sanitizeRoomForPeer(room, "p1");
        expect(forP1.submissions[2]).toEqual({ p1: room.submissions[2]!["p1"] });
        expect(forP1.submissions[2]!["p2"]).toBeUndefined();
        expect(forP1.submittedPlayerIds).toEqual(expect.arrayContaining(["p1", "p2"]));
        expect(forP1.sanitizedForPlayerId).toBe("p1");

        // Unauthenticated/spectator peer sees ZERO guesses
        const forAnon = sanitizeRoomForPeer(room, null);
        expect(forAnon.submissions[2]).toEqual({});
        expect(forAnon.submittedPlayerIds).toEqual(expect.arrayContaining(["p1", "p2"]));

        // Original host state was NOT mutated
        expect(Object.keys(room.submissions[2]!)).toEqual(["p1", "p2"]);
      }
    });

    it("exposes full submissions during reveal, results, and podium phases", () => {
      for (const phase of ["reveal", "results", "podium"] as const) {
        const room = createRoomState("K7P2M");
        room.phase = phase;
        room.round = 1;
        room.submissions[1] = {
          p1: { playerId: "p1", rawName: "דוד", normalizedName: "דוד", submittedAt: 10 },
          p2: { playerId: "p2", rawName: "תמר", normalizedName: "תמר", submittedAt: 20 },
        };

        const sanitized = sanitizeRoomForPeer(room, "p1");
        expect(Object.keys(sanitized.submissions[1]!)).toEqual(["p1", "p2"]);
      }
    });
  });

  describe("disambiguateNickname", () => {
    it("appends incremental numbers for duplicate nicknames (נועה -> נועה 2 -> נועה 3)", () => {
      const players: Record<string, Player> = {
        p1: makePlayer({ id: "p1", nickname: "נועה" }),
        p2: makePlayer({ id: "p2", nickname: "נועה 2" }),
      };

      expect(disambiguateNickname("תומר", players)).toBe("תומר");
      expect(disambiguateNickname("נועה", players)).toBe("נועה 3");
      expect(disambiguateNickname("  נועה  ", players)).toBe("נועה 3");
      // Excludes self when renaming/rejoining
      expect(disambiguateNickname("נועה", players, "p1")).toBe("נועה");
    });

    it("handles case-insensitive Latin duplicates and enforces max length", () => {
      const players: Record<string, Player> = {
        p1: makePlayer({ id: "p1", nickname: "Noa" }),
      };
      expect(disambiguateNickname("noa", players)).toBe("noa 2");

      const longName = "א".repeat(30);
      const longPlayers: Record<string, Player> = {
        p1: makePlayer({ id: "p1", nickname: "א".repeat(24) }),
      };
      const disambiguated = disambiguateNickname(longName, longPlayers);
      expect(disambiguated.length).toBeLessThanOrEqual(24);
      expect(disambiguated.endsWith(" 2")).toBe(true);
    });
  });

  describe("areAllActiveSubmitted", () => {
    it("checks only connected, non-mid-round players", () => {
      const room = createRoomState("K7P2M");
      room.round = 1;
      room.players = {
        p1: makePlayer({ id: "p1", nickname: "יעל" }),
        p2: makePlayer({ id: "p2", nickname: "תומר", connected: false }),
        p3: makePlayer({ id: "p3", nickname: "מצטרף", joinedMidRound: true }),
      };

      expect(areAllActiveSubmitted(room)).toBe(false);

      room.submissions[1] = {
        p1: { playerId: "p1", rawName: "דוד", normalizedName: "דוד", submittedAt: 10 },
      };
      expect(areAllActiveSubmitted(room)).toBe(true);
    });

    it("returns false when there are no active connected players", () => {
      const room = createRoomState("K7P2M");
      expect(areAllActiveSubmitted(room)).toBe(false);
    });
  });
});
