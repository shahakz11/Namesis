import { describe, expect, it } from "vitest";
import { NAMES_DB, NAMES_DB_COUNT, NAMES_DB_META, UNISEX_NAMES } from "@/data/namesDb";
import {
  isValidClientMessage,
  isValidHostMessage,
  isValidNetworkMessage,
  isValidRoomState,
} from "@/types";
import { createEmptyRoomStub } from "@/engine";

describe("NAMES_DB integrity", () => {
  it("contains all 1,233 Israeli Hebrew names with positive counts", () => {
    const keys = Object.keys(NAMES_DB);
    expect(keys.length).toBe(1233);
    expect(NAMES_DB_COUNT).toBe(1233);
    expect(NAMES_DB_META.count).toBe(1233);

    for (const [name, count] of Object.entries(NAMES_DB)) {
      expect(name.length).toBeGreaterThanOrEqual(2);
      expect(Number.isFinite(count)).toBe(true);
      expect(count).toBeGreaterThan(0);
    }
  });

  it("has all 58 unisex names present in NAMES_DB", () => {
    expect(UNISEX_NAMES.size).toBe(58);
    for (const name of UNISEX_NAMES) {
      expect(NAMES_DB[name]).toBeGreaterThan(0);
    }
  });
});

describe("NetworkMessage runtime validators", () => {
  it("accepts valid client messages and rejects invalid payloads", () => {
    expect(isValidClientMessage({ type: "JOIN", playerId: "p1", nickname: "יעל" })).toBe(true);
    expect(
      isValidClientMessage({ type: "SUBMIT_GUESS", playerId: "p1", round: 1, guess: "עתליה" }),
    ).toBe(true);
    expect(isValidClientMessage({ type: "JOIN", playerId: "", nickname: "יעל" })).toBe(false);
    expect(
      isValidClientMessage({ type: "SUBMIT_GUESS", playerId: "p1", round: 0, guess: "עתליה" }),
    ).toBe(false);
    expect(isValidClientMessage({ type: "UNKNOWN" })).toBe(false);
    expect(isValidClientMessage(null)).toBe(false);
  });

  it("accepts valid host messages and RoomState", () => {
    const room = createEmptyRoomStub("AB12C");
    expect(isValidRoomState(room)).toBe(true);
    expect(isValidHostMessage({ type: "SYNC_ROOM", room, serverNow: Date.now() })).toBe(true);
    expect(isValidNetworkMessage({ type: "PONG", ts: 100, serverNow: 200 })).toBe(true);
    expect(isValidHostMessage({ type: "SYNC_ROOM", room: { code: "X" }, serverNow: 1 })).toBe(
      false,
    );
  });
});
