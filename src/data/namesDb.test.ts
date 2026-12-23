import { describe, expect, it } from "vitest";
import {
  NAMES_DB,
  NAMES_DB_COUNT,
  NAMES_DB_META,
  UNISEX_NAMES,
  UNISEX_NAMES_COUNT,
} from "@/data/namesDb";
import { createRoomState, sanitizeRoomForPeer } from "@/engine";
import {
  DEFAULT_GAME_SETTINGS,
  isValidClientMessage,
  isValidHostMessage,
  isValidNetworkMessage,
  isValidRoomCode,
  isValidRoomState,
  sanitizeRoomCode,
} from "@/types";

import { isValidHebrewName } from "@/engine/normalize";

describe("NAMES_DB & UNISEX_NAMES integrity", () => {
  it("contains the full official CBS 1949-2024 Israeli first-names dataset with positive integer counts", () => {
    const keys = Object.keys(NAMES_DB);
    expect(keys.length).toBe(NAMES_DB_COUNT);
    expect(NAMES_DB_META.count).toBe(NAMES_DB_COUNT);
    expect(keys.length).toBeGreaterThanOrEqual(19000);

    let minCount = Infinity;
    let maxCount = 0;
    for (const [name, count] of Object.entries(NAMES_DB)) {
      expect(name.length).toBeGreaterThanOrEqual(2);
      expect(isValidHebrewName(name)).toBe(true);
      expect(Number.isInteger(count)).toBe(true);
      expect(count).toBeGreaterThanOrEqual(1);
      if (count < minCount) minCount = count;
      if (count > maxCount) maxCount = count;
    }

    expect(minCount).toBe(NAMES_DB_META.minCount);
    expect(maxCount).toBe(NAMES_DB_META.maxCount);

    // Well-known Israeli names have realistic CBS population totals
    expect(NAMES_DB["מוחמד"]).toBeGreaterThan(100000);
    expect(NAMES_DB["יוסף"]).toBeGreaterThan(80000);
    expect(NAMES_DB["דוד"]).toBeGreaterThan(80000);
    expect(NAMES_DB["נועה"]).toBeGreaterThan(40000);
    expect(NAMES_DB["תמר"]).toBeGreaterThan(40000);
  });

  it("contains all CBS-verified unisex names present in NAMES_DB", () => {
    expect(UNISEX_NAMES.size).toBe(UNISEX_NAMES_COUNT);
    expect(NAMES_DB_META.unisexCount).toBe(UNISEX_NAMES_COUNT);
    expect(UNISEX_NAMES.size).toBeGreaterThanOrEqual(100);

    for (const name of UNISEX_NAMES) {
      expect(NAMES_DB[name]).toBeGreaterThan(0);
    }
  });
});

describe("Locked GameSettings, RoomState & NetworkMessage contracts", () => {
  it("uses spec-aligned default settings (5 rounds, 30s, classic, medium bots, hostPlays false)", () => {
    expect(DEFAULT_GAME_SETTINGS.roundsCount).toBe(5);
    expect(DEFAULT_GAME_SETTINGS.roundDurationSec).toBe(30);
    expect(DEFAULT_GAME_SETTINGS.constraintMode).toBe("classic");
    expect(DEFAULT_GAME_SETTINGS.botDifficulty).toBe("medium");
    expect(DEFAULT_GAME_SETTINGS.hostPlays).toBe(false);
    expect(DEFAULT_GAME_SETTINGS.countdownSec).toBe(3);
  });

  it("validates and sanitizes room codes strictly", () => {
    expect(sanitizeRoomCode("ab-12c! <script>")).toBe("AB12CS");
    expect(isValidRoomCode("AB12C")).toBe(true);
    expect(isValidRoomCode("AB1")).toBe(false);
    expect(isValidRoomCode("<IMG>")).toBe(false);
  });

  it("strips other peers' secret guesses in sanitizeRoomForPeer during input phase", () => {
    const room = createRoomState("K7P2M");
    room.phase = "input";
    room.round = 1;
    room.submissions[1] = {
      p1: { playerId: "p1", rawName: "עתליה", normalizedName: "עתליה", submittedAt: 100 },
      p2: { playerId: "p2", rawName: "אחיתופל", normalizedName: "אחיתופל", submittedAt: 110 },
    };
    room.submittedPlayerIds = ["p1", "p2"];

    const forP1 = sanitizeRoomForPeer(room, "p1");
    expect(Object.keys(forP1.submissions[1] ?? {})).toEqual(["p1"]);
    expect(forP1.submittedPlayerIds).toEqual(["p1", "p2"]);
  });

  it("accepts valid client/host messages and rejects malformed payloads", () => {
    expect(isValidClientMessage({ type: "JOIN", playerId: "p1", nickname: "יעל" })).toBe(true);
    expect(
      isValidClientMessage({ type: "SUBMIT_GUESS", playerId: "p1", round: 1, guess: "עתליה" }),
    ).toBe(true);
    expect(isValidClientMessage({ type: "JOIN", playerId: "", nickname: "יעל" })).toBe(false);
    expect(isValidClientMessage({ type: "JOIN", playerId: "p1", nickname: "א" })).toBe(false);
    expect(
      isValidClientMessage({ type: "SUBMIT_GUESS", playerId: "p1", round: 0, guess: "עתליה" }),
    ).toBe(false);
    expect(isValidClientMessage({ type: "UNKNOWN" })).toBe(false);
    expect(isValidClientMessage(null)).toBe(false);

    const room = createRoomState("AB12C");
    expect(isValidRoomState(room)).toBe(true);
    expect(isValidHostMessage({ type: "SYNC_ROOM", room, serverNow: Date.now() })).toBe(true);
    expect(
      isValidHostMessage({
        type: "JOIN_ACK",
        playerId: "p1",
        accepted: true,
        assignedNickname: "יעל (2)",
        room,
      }),
    ).toBe(true);
    expect(isValidNetworkMessage({ type: "PONG", ts: 100, serverNow: 200 })).toBe(true);
    expect(isValidHostMessage({ type: "SYNC_ROOM", room: { code: "BAD!" }, serverNow: 1 })).toBe(
      false,
    );
  });
});
