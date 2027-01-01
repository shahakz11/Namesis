import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  decodeFrontCodedBinaryNames,
  decodeFrontCodedBinaryTable,
  encodeFrontCodedBinary,
} from "@/data/frontCode";
import {
  NAMES_DB,
  NAMES_DB_COUNT,
  NAMES_DB_META,
  UNISEX_NAMES,
  UNISEX_NAMES_COUNT,
} from "@/data/namesDb";
import rawIlNamesDb from "@/data/namesDbData.json";
import { loadCountryNamesDataset, loadNamesTable } from "@/data/namesLoader";
import { isValidHebrewName } from "@/engine/normalize";
import { createRoomState, sanitizeRoomForPeer } from "@/engine/room";
import {
  DEFAULT_GAME_SETTINGS,
  isValidClientMessage,
  isValidHostMessage,
  isValidRoomCode,
  isValidRoomState,
  sanitizeRoomCode,
} from "@/types";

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

  it("matches bundled src/data/namesDbData.bin byte-for-byte with namesDbData.json across all 19,734 Hebrew entries", async () => {
    const binPath = resolve(import.meta.dirname, "namesDbData.bin");
    const bundledBin = new Uint8Array(readFileSync(binPath));
    const jsonEntries = Object.entries(rawIlNamesDb as Record<string, number>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );

    const frontCodedLines = new Array<string>(jsonEntries.length);
    const counts = new Array<number>(jsonEntries.length);
    let prev = "";
    for (let i = 0; i < jsonEntries.length; i += 1) {
      const entry = jsonEntries[i];
      expect(entry).toBeDefined();
      const [name, count] = entry!;
      let prefixLen = 0;
      const maxPrefix = Math.min(prev.length, name.length);
      while (prefixLen < maxPrefix && prev.charCodeAt(prefixLen) === name.charCodeAt(prefixLen)) {
        prefixLen += 1;
      }
      frontCodedLines[i] = `${prefixLen}${name.slice(prefixLen)}`;
      counts[i] = count;
      prev = name;
    }

    const reEncodedBin = encodeFrontCodedBinary({ n: frontCodedLines.join("\n"), c: counts });
    expect(bundledBin.byteLength).toBe(reEncodedBin.byteLength);
    expect(Buffer.from(bundledBin).equals(Buffer.from(reEncodedBin))).toBe(true);

    const binaryTable = decodeFrontCodedBinaryTable(bundledBin);
    expect(binaryTable.names.length).toBe(NAMES_DB_COUNT);
    expect(binaryTable.counts.length).toBe(NAMES_DB_COUNT);
    expect(Object.isFrozen(binaryTable)).toBe(true);
    expect(Object.isFrozen(binaryTable.names)).toBe(true);

    let mismatches = 0;
    for (let i = 0; i < jsonEntries.length; i += 1) {
      const [expectedName, expectedCount] = jsonEntries[i]!;
      if (binaryTable.names[i] !== expectedName || binaryTable.counts[i] !== expectedCount) {
        mismatches += 1;
      }
    }
    expect(mismatches).toBe(0);

    const binaryRecord = decodeFrontCodedBinaryNames(bundledBin);
    expect(Object.keys(binaryRecord).length).toBe(NAMES_DB_COUNT);
    expect(binaryRecord).toEqual(rawIlNamesDb);

    const [loadedTable, loadedDataset] = await Promise.all([
      loadNamesTable("IL"),
      loadCountryNamesDataset("IL"),
    ]);
    expect(loadedDataset).toBe(loadedTable);
    expect(Object.isFrozen(loadedTable)).toBe(true);
    expect(Object.isFrozen(loadedTable.names)).toBe(true);
    expect(loadedTable.names).toEqual(binaryTable.names);
    expect(
      Buffer.from(loadedTable.counts.buffer).equals(Buffer.from(binaryTable.counts.buffer)),
    ).toBe(true);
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
    expect(isValidHostMessage({ type: "PONG", ts: 100, serverNow: 200 })).toBe(true);
    expect(isValidHostMessage({ type: "SYNC_ROOM", room: { code: "BAD!" }, serverNow: 1 })).toBe(
      false,
    );
  });
});
