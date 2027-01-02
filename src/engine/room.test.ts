import { describe, expect, it } from "vitest";
import type { Player } from "@/types";
import { isValidRoomCode, isValidRoomState } from "@/typesValidators";
import { isValidClientMessage, isValidHostMessage } from "@/typesWire";
import {
  areAllActiveHumansSubmitted,
  areAllActiveSubmitted,
  createRoomState,
  disambiguateNickname,
  generateRoomCode,
  getConnectedSpectatorCount,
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
    expect(room.isPaused).toBe(false);
    expect(room.roundTotalDurationMs).toBe(30_000);
    expect(room.roundConstraints).toEqual({});
    expect(isValidRoomState(room)).toBe(true);
  });

  it("validates optional roundConstraints map in isValidRoomState", () => {
    const valid = createRoomState("K7P2M");
    expect(isValidRoomState({ ...valid, roundConstraints: undefined })).toBe(true);
    expect(
      isValidRoomState({
        ...valid,
        roundConstraints: { 1: "none", 2: "starts_alef", 3: "no_repeated_letters" },
      }),
    ).toBe(true);

    expect(isValidRoomState({ ...valid, roundConstraints: ["none"] })).toBe(false);
    expect(isValidRoomState({ ...valid, roundConstraints: "none" })).toBe(false);
    expect(isValidRoomState({ ...valid, roundConstraints: { 0: "none" } })).toBe(false);
    expect(isValidRoomState({ ...valid, roundConstraints: { "-1": "none" } })).toBe(false);
    expect(isValidRoomState({ ...valid, roundConstraints: { abc: "none" } })).toBe(false);
    expect(isValidRoomState({ ...valid, roundConstraints: { 1: "" } })).toBe(false);
    expect(isValidRoomState({ ...valid, roundConstraints: { 1: 42 } })).toBe(false);
  });

  it("validates isPaused, isLocked, and roundTotalDurationMs in isValidRoomState", () => {
    const valid = createRoomState("K7P2M", { roundDurationSec: 45 });
    expect(valid.roundTotalDurationMs).toBe(45_000);
    expect(valid.isLocked).toBe(false);
    expect(isValidRoomState(valid)).toBe(true);
    expect(isValidRoomState({ ...valid, isLocked: true })).toBe(true);
    expect(isValidRoomState({ ...valid, isLocked: undefined })).toBe(true);
    expect(isValidRoomState({ ...valid, isLocked: "yes" })).toBe(false);

    expect(isValidRoomState({ ...valid, isPaused: "yes" })).toBe(false);
    expect(isValidRoomState({ ...valid, isPaused: undefined })).toBe(false);
    expect(isValidRoomState({ ...valid, roundTotalDurationMs: -1 })).toBe(false);
    expect(isValidRoomState({ ...valid, roundTotalDurationMs: Number.NaN })).toBe(false);
    expect(isValidRoomState({ ...valid, roundTotalDurationMs: undefined })).toBe(false);
  });

  it("preserves isPaused, roundRemainingMs, and roundTotalDurationMs in sanitizeRoomForPeer", () => {
    const room = createRoomState("K7P2M", { roundDurationSec: 30 });
    room.phase = "input";
    room.isPaused = true;
    room.roundRemainingMs = 17_450;
    room.roundTotalDurationMs = 45_000;
    room.roundEndsAt = null;

    const sanitized = sanitizeRoomForPeer(room, "p_rejoin");
    expect(sanitized.isPaused).toBe(true);
    expect(sanitized.roundRemainingMs).toBe(17_450);
    expect(sanitized.roundTotalDurationMs).toBe(45_000);
    expect(sanitized.roundEndsAt).toBeNull();
    expect(isValidRoomState(sanitized)).toBe(true);
  });

  it("validates scoringError and skippedRounds in isValidRoomState", () => {
    const valid = createRoomState("K7P2M");
    expect(valid.scoringError).toBeNull();
    expect(valid.skippedRounds).toEqual([]);
    expect(isValidRoomState(valid)).toBe(true);

    expect(
      isValidRoomState({
        ...valid,
        scoringError: {
          kind: "db_load_failed",
          message: "שגיאה בטעינת מאגר השמות",
          occurredAt: Date.now(),
        },
        skippedRounds: [1, 3],
      }),
    ).toBe(true);

    expect(
      isValidRoomState({
        ...valid,
        scoringError: { kind: "unknown", message: "err", occurredAt: 1 },
      }),
    ).toBe(false);
    expect(
      isValidRoomState({
        ...valid,
        scoringError: { kind: "scoring_failed", message: "", occurredAt: 1 },
      }),
    ).toBe(false);
    expect(
      isValidRoomState({
        ...valid,
        scoringError: { kind: "scoring_failed", message: "err", occurredAt: -5 },
      }),
    ).toBe(false);
    expect(isValidRoomState({ ...valid, skippedRounds: [0] })).toBe(false);
    expect(isValidRoomState({ ...valid, skippedRounds: ["1"] })).toBe(false);
  });

  it("syncs scoringError while continuing to strip other players' guesses during finalizing", () => {
    const room = createRoomState("K7P2M");
    room.phase = "finalizing";
    room.isFinalizingRound = false;
    room.round = 2;
    room.scoringError = {
      kind: "db_load_failed",
      message: "שגיאה בטעינת מאגר השמות",
      occurredAt: 123456,
    };
    room.submissions[2] = {
      p1: { playerId: "p1", rawName: "אחיתופל", normalizedName: "אחיתופל", submittedAt: 100 },
      p2: { playerId: "p2", rawName: "תמרה", normalizedName: "תמרה", submittedAt: 200 },
    };

    const forP1 = sanitizeRoomForPeer(room, "p1");
    expect(forP1.scoringError).toEqual(room.scoringError);
    expect(forP1.submissions[2]).toEqual({ p1: room.submissions[2]!["p1"] });
    expect(forP1.submissions[2]!["p2"]).toBeUndefined();
    expect(isValidRoomState(forP1)).toBe(true);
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

    it("exposes current-round submissions during results, and omits raw submissions on podium", () => {
      const room = createRoomState("K7P2M");
      room.phase = "results";
      room.round = 1;
      room.submissions[1] = {
        p1: { playerId: "p1", rawName: "דוד", normalizedName: "דוד", submittedAt: 10 },
        p2: { playerId: "p2", rawName: "תמר", normalizedName: "תמר", submittedAt: 20 },
      };

      const sanitized = sanitizeRoomForPeer(room, "p1");
      expect(Object.keys(sanitized.submissions[1]!)).toEqual(["p1", "p2"]);

      const podiumRoom = createRoomState("K7P2M");
      podiumRoom.phase = "podium";
      podiumRoom.round = 1;
      podiumRoom.submissions[1] = {
        p1: { playerId: "p1", rawName: "דוד", normalizedName: "דוד", submittedAt: 10 },
        p2: { playerId: "p2", rawName: "תמר", normalizedName: "תמר", submittedAt: 20 },
      };
      const podiumSanitized = sanitizeRoomForPeer(podiumRoom, "p1");
      expect(podiumSanitized.submissions).toEqual({});
      expect(Object.keys(podiumRoom.submissions[1]!)).toEqual(["p1", "p2"]);
    });

    it("prunes prior rounds during active phases and syncs full roundResults and roundConstraints on podium", () => {
      const room = createRoomState("K7P2M");
      room.round = 3;
      room.submissions[1] = {
        p1: { playerId: "p1", rawName: "דוד", normalizedName: "דוד", submittedAt: 10 },
      };
      room.submissions[2] = {
        p1: { playerId: "p1", rawName: "תמר", normalizedName: "תמר", submittedAt: 20 },
      };
      room.submissions[3] = {
        p1: { playerId: "p1", rawName: "אחיתופל", normalizedName: "אחיתופל", submittedAt: 30 },
        p2: { playerId: "p2", rawName: "עתליה", normalizedName: "עתליה", submittedAt: 40 },
      };
      room.roundConstraints = {
        1: "none",
        2: "starts_alef",
        3: "no_repeated_letters",
      };
      const sampleResult = (round: number) => [
        {
          playerId: "p1",
          nickname: "שחקן 1",
          submittedName: `שם${round}`,
          canonicalName: `שם${round}`,
          count: 100,
          status: "valid" as const,
          rank: 1,
          basePoints: 100,
          rarityBonus: 20,
          points: 120,
          rarityTier: "rare" as const,
          rarityPct: 75,
          source: "local_db" as const,
        },
      ];
      room.roundResults[1] = sampleResult(1);
      room.roundResults[2] = sampleResult(2);
      room.roundResults[3] = sampleResult(3);

      // Secret phase: only active round + only peer's own submission, no prior rounds
      room.phase = "input";
      const secretSanitized = sanitizeRoomForPeer(room, "p1");
      expect(Object.keys(secretSanitized.submissions)).toEqual(["3"]);
      expect(Object.keys(secretSanitized.submissions[3] ?? {})).toEqual(["p1"]);
      expect(Object.keys(secretSanitized.roundResults)).toEqual(["3"]);
      expect(secretSanitized.roundConstraints).toEqual({ 3: "no_repeated_letters" });

      // Public phase: only active round submissions and roundResults, no prior rounds
      room.phase = "results";
      const publicSanitized = sanitizeRoomForPeer(room, "p1");
      expect(Object.keys(publicSanitized.submissions)).toEqual(["3"]);
      expect(Object.keys(publicSanitized.submissions[3] ?? {})).toEqual(["p1", "p2"]);
      expect(Object.keys(publicSanitized.roundResults)).toEqual(["3"]);
      expect(publicSanitized.roundConstraints).toEqual({ 3: "no_repeated_letters" });

      // Podium phase: full roundResults & roundConstraints for all rounds, no raw submissions
      room.phase = "podium";
      const podiumSanitized = sanitizeRoomForPeer(room, "p1");
      expect(podiumSanitized.submissions).toEqual({});
      expect(Object.keys(podiumSanitized.roundResults)).toEqual(["1", "2", "3"]);
      expect(podiumSanitized.roundConstraints).toEqual({
        1: "none",
        2: "starts_alef",
        3: "no_repeated_letters",
      });
      expect(isValidRoomState(podiumSanitized)).toBe(true);

      // Host authoritative state retains full history across all rounds
      expect(Object.keys(room.submissions)).toEqual(["1", "2", "3"]);
      expect(Object.keys(room.roundResults)).toEqual(["1", "2", "3"]);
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

    it("falls back to localized default nickname for blank inputs ('Player' for 'en', 'שחקן' for 'he' or omitted)", () => {
      expect(disambiguateNickname("", {})).toBe("שחקן");
      expect(disambiguateNickname("   ", {}, undefined, "he")).toBe("שחקן");
      expect(disambiguateNickname("", {}, undefined, "en")).toBe("Player");
      expect(disambiguateNickname("   ", {}, undefined, "en")).toBe("Player");

      const enPlayers: Record<string, Player> = {
        p1: makePlayer({ id: "p1", nickname: "Player" }),
      };
      expect(disambiguateNickname("", enPlayers, undefined, "en")).toBe("Player 2");

      const hePlayers: Record<string, Player> = {
        p1: makePlayer({ id: "p1", nickname: "שחקן" }),
      };
      expect(disambiguateNickname("", hePlayers, undefined, "he")).toBe("שחקן 2");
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

    it("uses own-property lookup so prototype keys are not treated as submitted", () => {
      const room = createRoomState("K7P2M");
      room.round = 1;
      room.players = {
        toString: makePlayer({ id: "toString", nickname: "Prototype" }),
      };
      room.submissions[1] = {};
      expect(areAllActiveSubmitted(room)).toBe(false);
    });

    it("excludes AFK-benched players from areAllActiveSubmitted and areAllActiveHumansSubmitted", () => {
      const room = createRoomState("K7P2M");
      room.round = 2;
      room.players = {
        p1: makePlayer({ id: "p1", nickname: "Maya" }),
        p2: makePlayer({
          id: "p2",
          nickname: "Dan",
          isAfkBenched: true,
          consecutiveMissedRounds: 2,
        }),
        bot1: makePlayer({ id: "bot_1", nickname: "Bot", isBot: true }),
      };

      expect(areAllActiveHumansSubmitted(room)).toBe(false);
      expect(areAllActiveSubmitted(room)).toBe(false);

      room.submissions[2] = {
        p1: { playerId: "p1", rawName: "נועה", normalizedName: "נועה", submittedAt: 10 },
      };
      expect(areAllActiveHumansSubmitted(room)).toBe(true);
      expect(areAllActiveSubmitted(room)).toBe(false);

      room.submissions[2]["bot_1"] = {
        playerId: "bot_1",
        rawName: "תמר",
        normalizedName: "תמר",
        submittedAt: 12,
      };
      expect(areAllActiveSubmitted(room)).toBe(true);
    });

    it("returns false when every connected human player is AFK-benched (prevents zero-submission instant-skip)", () => {
      const room = createRoomState("K7P2M");
      room.round = 3;
      room.players = {
        p1: makePlayer({ id: "p1", nickname: "Maya", isAfkBenched: true }),
        p2: makePlayer({ id: "p2", nickname: "Dan", isAfkBenched: true }),
        bot1: makePlayer({ id: "bot_1", nickname: "Bot", isBot: true }),
      };
      room.submissions[3] = {
        bot_1: { playerId: "bot_1", rawName: "תמר", normalizedName: "תמר", submittedAt: 10 },
      };

      expect(areAllActiveHumansSubmitted(room)).toBe(false);
      expect(areAllActiveSubmitted(room)).toBe(false);
    });
  });

  describe("prototype-key protection", () => {
    it("sanitizeRoomForPeer returns empty submissions for prototype keys instead of Object.prototype properties", () => {
      const room = createRoomState("K7P2M");
      room.phase = "input";
      room.round = 1;
      room.submissions[1] = {
        p1: { playerId: "p1", rawName: "אחיתופל", normalizedName: "אחיתופל", submittedAt: 10 },
      };

      for (const badKey of ["toString", "__proto__", "constructor", "prototype", "valueOf"]) {
        const sanitized = sanitizeRoomForPeer(room, badKey);
        const roundSubs = sanitized.submissions[1];
        expect(roundSubs).toBeDefined();
        expect(Object.keys(roundSubs ?? {})).toEqual([]);
        expect(typeof roundSubs?.[badKey]).not.toBe("function");
        expect(roundSubs?.[badKey]).toBeUndefined();
      }
    });

    it("isValidClientMessage and isValidHostMessage reject reserved prototype keys as playerId", () => {
      const forbiddenIds = ["toString", "__proto__", "constructor", "prototype", "hasOwnProperty"];

      for (const badId of forbiddenIds) {
        expect(
          isValidClientMessage({ type: "JOIN", playerId: badId, nickname: "MarkerUser" }),
        ).toBe(false);
        expect(isValidClientMessage({ type: "REJOIN", playerId: badId })).toBe(false);
        expect(
          isValidClientMessage({ type: "SUBMIT_GUESS", playerId: badId, round: 1, guess: "דוד" }),
        ).toBe(false);
        expect(isValidClientMessage({ type: "LEAVE", playerId: badId })).toBe(false);
        expect(isValidClientMessage({ type: "PING", playerId: badId, ts: 123 })).toBe(false);

        expect(isValidHostMessage({ type: "JOIN_ACK", playerId: badId, accepted: true })).toBe(
          false,
        );
        expect(isValidHostMessage({ type: "KICKED", playerId: badId })).toBe(false);
      }

      // Valid player IDs (alphanumeric, hyphen, underscore, UUID) continue to pass
      expect(
        isValidClientMessage({
          type: "JOIN",
          playerId: "550e8400-e29b-41d4-a716-446655440000",
          nickname: "MarkerUser",
        }),
      ).toBe(true);
      expect(
        isValidClientMessage({ type: "JOIN", playerId: "p_alice-1", nickname: "MarkerUser" }),
      ).toBe(true);
    });
  });

  describe("spectator mode state, sanitization & validation", () => {
    it("sanitizes all active guesses away for spectator peers during countdown, input, and finalizing", () => {
      const room = createRoomState("SPEC1");
      room.round = 1;
      room.players = {
        p1: makePlayer({ id: "p1", nickname: "יעל" }),
        p2: makePlayer({ id: "p2", nickname: "דני" }),
      };
      room.spectators = {
        spec_1: { id: "spec_1", nickname: "צופה 1", connected: true, joinedAt: 100 },
      };
      room.submittedPlayerIds = ["p1", "p2"];
      room.submissions[1] = {
        p1: { playerId: "p1", rawName: "אחיתופל", normalizedName: "אחיתופל", submittedAt: 10 },
        p2: { playerId: "p2", rawName: "עתליה", normalizedName: "עתליה", submittedAt: 12 },
      };

      for (const phase of ["countdown", "input", "finalizing"] as const) {
        room.phase = phase;
        const sanitized = sanitizeRoomForPeer(room, "spec_1");
        expect(sanitized.submissions[1]).toEqual({});
        expect(sanitized.submittedPlayerIds).toEqual(["p1", "p2"]);
        expect(sanitized.spectators?.spec_1?.nickname).toBe("צופה 1");
      }

      // On results, spectators receive the full round submissions
      room.phase = "results";
      const resultsSanitized = sanitizeRoomForPeer(room, "spec_1");
      expect(Object.keys(resultsSanitized.submissions[1] ?? {})).toEqual(["p1", "p2"]);
    });

    it("excludes spectators from areAllActiveSubmitted and counts only connected spectators", () => {
      const room = createRoomState("SPEC2");
      room.round = 1;
      room.players = {
        p1: makePlayer({ id: "p1", nickname: "יעל" }),
      };
      room.spectators = {
        spec_1: { id: "spec_1", nickname: "צופה 1", connected: true, joinedAt: 100 },
        spec_2: { id: "spec_2", nickname: "צופה 2", connected: false, joinedAt: 120 },
      };
      room.submissions[1] = {
        p1: { playerId: "p1", rawName: "דוד", normalizedName: "דוד", submittedAt: 10 },
      };

      expect(areAllActiveSubmitted(room)).toBe(true);
      expect(getConnectedSpectatorCount(room)).toBe(1);
      expect(getConnectedSpectatorCount({ ...room, spectators: undefined })).toBe(0);
    });

    it("validates spectator fields in RoomState, ClientToHostMessage, and HostToClientMessage", () => {
      const room = createRoomState("SPEC3");
      room.spectators = {
        spec_1: { id: "spec_1", nickname: "צופה 1", connected: true, joinedAt: 100 },
      };
      expect(isValidRoomState(room)).toBe(true);
      expect(
        isValidRoomState({
          ...room,
          settings: { ...room.settings, allowSpectators: "yes" as unknown as boolean },
        }),
      ).toBe(false);
      expect(
        isValidRoomState({
          ...room,
          settings: { ...room.settings, finalRoundMultiplier: false },
        }),
      ).toBe(true);
      expect(
        isValidRoomState({
          ...room,
          settings: { ...room.settings, finalRoundMultiplier: "2x" as unknown as boolean },
        }),
      ).toBe(false);
      expect(
        isValidRoomState({
          ...room,
          spectators: {
            bad: { id: "other", nickname: "x", connected: true, joinedAt: 1 },
          },
        }),
      ).toBe(false);

      expect(
        isValidClientMessage({
          type: "JOIN",
          playerId: "spec_1",
          nickname: "צופה",
          asSpectator: true,
        }),
      ).toBe(true);
      expect(
        isValidClientMessage({
          type: "JOIN",
          playerId: "spec_1",
          nickname: "צופה",
          asSpectator: "true",
        }),
      ).toBe(false);
      expect(
        isValidClientMessage({
          type: "REJOIN",
          playerId: "spec_1",
          asSpectator: true,
        }),
      ).toBe(true);

      expect(
        isValidHostMessage({
          type: "JOIN_ACK",
          playerId: "spec_1",
          accepted: true,
          role: "spectator",
          spectatorCount: 4,
        }),
      ).toBe(true);
      expect(
        isValidHostMessage({
          type: "JOIN_ACK",
          playerId: "p_25",
          accepted: false,
          canSpectate: true,
          spectatorCount: 2,
        }),
      ).toBe(true);
      expect(
        isValidHostMessage({
          type: "JOIN_ACK",
          playerId: "spec_1",
          accepted: true,
          role: "host",
        }),
      ).toBe(false);
      expect(
        isValidHostMessage({
          type: "JOIN_ACK",
          playerId: "p_25",
          accepted: false,
          canSpectate: "yes",
        }),
      ).toBe(false);
      expect(
        isValidHostMessage({
          type: "JOIN_ACK",
          playerId: "p_25",
          accepted: false,
          spectatorCount: -1,
        }),
      ).toBe(false);
    });

    it("validates optional consecutiveMissedRounds and isAfkBenched on players in isValidRoomState and RETURN_FROM_AFK client messages", () => {
      const room = createRoomState("AFK12");
      room.players = {
        p1: makePlayer({
          id: "p1",
          nickname: "Dan",
          consecutiveMissedRounds: 2,
          isAfkBenched: true,
        }),
      };
      expect(isValidRoomState(room)).toBe(true);

      const badCountRoom = createRoomState("AFK12");
      badCountRoom.players = {
        p1: {
          ...makePlayer({ id: "p1", nickname: "Dan" }),
          consecutiveMissedRounds: -1,
        },
      };
      expect(isValidRoomState(badCountRoom)).toBe(false);

      const badFloatRoom = createRoomState("AFK12");
      badFloatRoom.players = {
        p1: {
          ...makePlayer({ id: "p1", nickname: "Dan" }),
          consecutiveMissedRounds: 1.5,
        },
      };
      expect(isValidRoomState(badFloatRoom)).toBe(false);

      const badBoolRoom = createRoomState("AFK12");
      badBoolRoom.players = {
        p1: {
          ...makePlayer({ id: "p1", nickname: "Dan" }),
          isAfkBenched: "yes" as unknown as boolean,
        },
      };
      expect(isValidRoomState(badBoolRoom)).toBe(false);

      expect(isValidClientMessage({ type: "RETURN_FROM_AFK", playerId: "p_dan" })).toBe(true);
      expect(isValidClientMessage({ type: "RETURN_FROM_AFK", playerId: "host_ABC" })).toBe(false);
      expect(isValidClientMessage({ type: "RETURN_FROM_AFK", playerId: "bot_1" })).toBe(false);
      expect(
        isValidClientMessage({ type: "RETURN_FROM_AFK", playerId: "p_dan", extra: true }),
      ).toBe(false);
    });
  });
});
