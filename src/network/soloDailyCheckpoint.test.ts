import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DAILY_ROUNDS_COUNT, getDailyDateKey, getDailyPuzzleNumber } from "@/engine/dailyDate";
import { createRoomState } from "@/engine/room";
import {
  recordDailyChallengeResult,
  saveDailyCheckpoint,
  saveHostSession,
  saveSoloCheckpoint,
} from "@/network/matchRecorder";
import {
  clearDailyCheckpoint,
  clearSoloCheckpoint,
  loadDailyCheckpoint,
  loadSoloCheckpoint,
  parseSoloDailyCheckpoint,
  type SavedSoloDailyCheckpoint,
} from "@/network/storage/checkpoints";
import {
  clearHostSession,
  loadHostSession,
  type SavedHostSession,
} from "@/network/storage/sessions";
import {
  DAILY_CHALLENGE_STORAGE_KEY,
  getDailyCheckpointStorageKey,
  getSoloCheckpointStorageKey,
  HOST_SESSION_STORAGE_KEY,
  SOLO_CHECKPOINT_STORAGE_KEY,
  SOLO_DAILY_CHECKPOINT_TTL_MS,
} from "@/network/storageKeys";
import type { ConstraintId, GameCountry, RoomState } from "@/types";

function makeActiveRoom(options?: {
  country?: GameCountry;
  phase?: RoomState["phase"];
  round?: number;
  roundsCount?: 3 | 5 | 7;
  score?: number;
}): RoomState {
  const country = options?.country ?? "IL";
  const room = createRoomState("SOLO1", {
    country,
    hostPlays: true,
    roundsCount: options?.roundsCount ?? 5,
    roundDurationSec: 30,
    botDifficulty: "medium",
  });
  room.phase = options?.phase ?? "input";
  room.round = options?.round ?? 3;
  room.constraint = "starts_with_alef";
  room.roundRemainingMs = 18_500;
  room.roundTotalDurationMs = 30_000;
  room.players = {
    "host-SOLO1": {
      id: "host-SOLO1",
      nickname: "שחקן",
      isHost: true,
      isBot: false,
      connected: true,
      joinedMidRound: false,
      score: options?.score ?? 1420,
      streak: 2,
      validRounds: 2,
      firstPlaceCount: 2,
      bestRarityCount: 42,
      ready: false,
    },
    "bot-1": {
      id: "bot-1",
      nickname: "בוט אלון",
      isHost: false,
      isBot: true,
      connected: true,
      joinedMidRound: false,
      score: 980,
      streak: 0,
      validRounds: 2,
      firstPlaceCount: 0,
      bestRarityCount: 210,
      ready: false,
      botDifficulty: "medium",
    },
  };
  room.roundResults = {
    1: [
      {
        playerId: "host-SOLO1",
        nickname: "שחקן",
        submittedName: "זוהר",
        canonicalName: "זוהר",
        count: 120,
        status: "valid",
        rank: 1,
        points: 100,
        basePoints: 100,
        rarityBonus: 0,
        rarityTier: "rare",
        rarityPct: 0.2,
        source: "local_db",
      },
    ],
    2: [
      {
        playerId: "host-SOLO1",
        nickname: "שחקן",
        submittedName: "עומר",
        canonicalName: "עומר",
        count: 42,
        status: "valid",
        rank: 1,
        points: 100,
        basePoints: 100,
        rarityBonus: 0,
        rarityTier: "very_rare",
        rarityPct: 0.05,
        source: "local_db",
      },
    ],
  };
  return room;
}

function makeDailyConstraints(): ConstraintId[] {
  return ["none", "starts_with_alef", "len_4", "ends_with_he", "unisex"].slice(
    0,
    DAILY_ROUNDS_COUNT,
  ) as ConstraintId[];
}

describe("Solo and Daily checkpoint storage helpers", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it("saves, loads, and clears a Solo checkpoint without touching HOST_SESSION_STORAGE_KEY", () => {
    const now = Date.now();
    const hostRoom = createRoomState("HOST9", { country: "IL", hostPlays: false });
    hostRoom.phase = "lobby";
    const hostSession: SavedHostSession = {
      roomCode: "HOST9",
      relayHostToken: "relay-secret-token",
      hostNickname: "מארח",
      localPlayerId: null,
      isSolo: false,
      room: hostRoom,
      savedAt: now,
    };
    saveHostSession(hostSession);

    const soloCheckpoint: SavedSoloDailyCheckpoint = {
      version: 1,
      kind: "solo",
      country: "IL",
      hostNickname: "שחקן",
      localPlayerId: "host-SOLO1",
      room: makeActiveRoom({ round: 3, score: 840 }),
      roundRemainingMs: 17_200,
      completedRoundOutcomes: ["rare", "very_rare"],
      savedAt: now,
    };

    expect(saveSoloCheckpoint(soloCheckpoint)).toBe(true);
    expect(window.localStorage.getItem(getSoloCheckpointStorageKey("IL"))).not.toBeNull();
    expect(window.localStorage.getItem(SOLO_CHECKPOINT_STORAGE_KEY)).toBeNull();

    const loaded = loadSoloCheckpoint("IL", now + 1000);
    expect(loaded).not.toBeNull();
    expect(loaded?.kind).toBe("solo");
    expect(loaded?.room.round).toBe(3);
    expect(loaded?.roundRemainingMs).toBe(17_200);
    expect(loaded?.completedRoundOutcomes).toEqual(["rare", "very_rare"]);
    expect(loaded?.room.players["host-SOLO1"]?.score).toBe(840);
    expect(loaded?.room.players["bot-1"]?.isBot).toBe(true);

    // Host multiplayer session stays completely isolated and intact
    const loadedHost = loadHostSession();
    expect(loadedHost?.roomCode).toBe("HOST9");
    expect(window.localStorage.getItem(HOST_SESSION_STORAGE_KEY)).not.toBeNull();

    clearSoloCheckpoint("IL");
    expect(loadSoloCheckpoint("IL", now + 1000)).toBeNull();
    expect(loadHostSession()?.roomCode).toBe("HOST9");
    clearHostSession();
  });

  it("scopes Solo checkpoints by country (IL vs US) and performs one-time legacy global key migration", () => {
    const now = Date.now();
    const ilSolo: SavedSoloDailyCheckpoint = {
      version: 1,
      kind: "solo",
      country: "IL",
      hostNickname: "שחקן",
      localPlayerId: "host-SOLO1",
      room: makeActiveRoom({ country: "IL", round: 3, score: 1120 }),
      roundRemainingMs: 16_000,
      completedRoundOutcomes: ["rare", "very_rare"],
      savedAt: now,
    };
    const usSolo: SavedSoloDailyCheckpoint = {
      version: 1,
      kind: "solo",
      country: "US",
      hostNickname: "Player",
      localPlayerId: "host-SOLO1",
      room: makeActiveRoom({ country: "US", round: 2, score: 540 }),
      roundRemainingMs: 24_000,
      completedRoundOutcomes: ["legendary"],
      savedAt: now,
    };

    expect(saveSoloCheckpoint(ilSolo)).toBe(true);
    expect(saveSoloCheckpoint(usSolo)).toBe(true);
    expect(loadSoloCheckpoint("IL", now + 500)?.room.round).toBe(3);
    expect(loadSoloCheckpoint("US", now + 500)?.room.round).toBe(2);

    clearSoloCheckpoint("IL");
    expect(loadSoloCheckpoint("IL", now + 500)).toBeNull();
    expect(loadSoloCheckpoint("US", now + 500)?.room.round).toBe(2);

    // One-time fallback read & migration from legacy global SOLO_CHECKPOINT_STORAGE_KEY
    window.localStorage.clear();
    window.localStorage.setItem(SOLO_CHECKPOINT_STORAGE_KEY, JSON.stringify(ilSolo));

    // Loading US first migrates the legacy IL record to IL's scoped key and returns null for US
    expect(loadSoloCheckpoint("US", now + 500)).toBeNull();
    expect(window.localStorage.getItem(SOLO_CHECKPOINT_STORAGE_KEY)).toBeNull();
    expect(window.localStorage.getItem(getSoloCheckpointStorageKey("IL"))).not.toBeNull();
    expect(loadSoloCheckpoint("IL", now + 500)?.room.round).toBe(3);
  });

  it("scopes Daily checkpoints by country (IL vs US) independently of completed Daily history", () => {
    const now = Date.now();
    const ilDateKey = getDailyDateKey(new Date(now), "IL");
    const usDateKey = getDailyDateKey(new Date(now), "US");

    const ilCheckpoint: SavedSoloDailyCheckpoint = {
      version: 1,
      kind: "daily",
      country: "IL",
      hostNickname: "שחקן",
      localPlayerId: "host-SOLO1",
      room: makeActiveRoom({ country: "IL", round: 3, score: 1420 }),
      roundRemainingMs: 19_000,
      completedRoundOutcomes: ["rare", "very_rare"],
      dailyChallenge: {
        dateKey: ilDateKey,
        puzzleNumber: getDailyPuzzleNumber(ilDateKey),
        country: "IL",
        constraints: makeDailyConstraints(),
        isArchive: false,
      },
      savedAt: now,
    };

    const usCheckpoint: SavedSoloDailyCheckpoint = {
      version: 1,
      kind: "daily",
      country: "US",
      hostNickname: "Player",
      localPlayerId: "host-SOLO1",
      room: makeActiveRoom({ country: "US", round: 2, score: 610 }),
      roundRemainingMs: 22_000,
      completedRoundOutcomes: ["legendary"],
      dailyChallenge: {
        dateKey: usDateKey,
        puzzleNumber: getDailyPuzzleNumber(usDateKey),
        country: "US",
        constraints: makeDailyConstraints(),
        isArchive: false,
      },
      savedAt: now,
    };

    expect(saveDailyCheckpoint(ilCheckpoint)).toBe(true);
    expect(saveDailyCheckpoint(usCheckpoint)).toBe(true);
    expect(window.localStorage.getItem(DAILY_CHALLENGE_STORAGE_KEY)).toBeNull();

    expect(loadDailyCheckpoint("IL", now + 500)?.room.round).toBe(3);
    expect(loadDailyCheckpoint("US", now + 500)?.room.round).toBe(2);

    clearDailyCheckpoint("IL");
    expect(loadDailyCheckpoint("IL", now + 500)).toBeNull();
    expect(loadDailyCheckpoint("US", now + 500)?.room.round).toBe(2);
  });

  it("silently prunes corrupted JSON, invalid country codes, lobby/podium rooms, and expired TTL", () => {
    const now = Date.now();

    window.localStorage.setItem(SOLO_CHECKPOINT_STORAGE_KEY, "{broken-json");
    expect(loadSoloCheckpoint("IL", now)).toBeNull();
    expect(window.localStorage.getItem(SOLO_CHECKPOINT_STORAGE_KEY)).toBeNull();

    window.localStorage.setItem(getSoloCheckpointStorageKey("IL"), "{broken-json");
    expect(loadSoloCheckpoint("IL", now)).toBeNull();
    expect(window.localStorage.getItem(getSoloCheckpointStorageKey("IL"))).toBeNull();

    window.localStorage.setItem(
      getDailyCheckpointStorageKey("IL"),
      JSON.stringify({ version: 1, kind: "daily", country: "ZZ" }),
    );
    expect(loadDailyCheckpoint("IL", now)).toBeNull();
    expect(window.localStorage.getItem(getDailyCheckpointStorageKey("IL"))).toBeNull();

    // Invalid country passed to loader returns null without throwing
    expect(loadSoloCheckpoint("XX" as GameCountry, now)).toBeNull();
    expect(loadDailyCheckpoint("XX" as GameCountry, now)).toBeNull();

    // Lobby phase is rejected
    const lobbyRoom = makeActiveRoom({ phase: "lobby" });
    const invalidLobby = parseSoloDailyCheckpoint(
      JSON.stringify({
        version: 1,
        kind: "solo",
        country: "IL",
        hostNickname: "שחקן",
        localPlayerId: "host-SOLO1",
        room: lobbyRoom,
        roundRemainingMs: 15_000,
        completedRoundOutcomes: [],
        savedAt: now,
      }),
      "solo",
      { now },
    );
    expect(invalidLobby).toBeNull();

    // 24h TTL expiration prunes Solo checkpoint
    const soloSaved = saveSoloCheckpoint({
      version: 1,
      kind: "solo",
      country: "IL",
      hostNickname: "שחקן",
      localPlayerId: "host-SOLO1",
      room: makeActiveRoom({ round: 2 }),
      roundRemainingMs: 12_000,
      completedRoundOutcomes: ["rare"],
      savedAt: now,
    });
    expect(soloSaved).toBe(true);
    expect(loadSoloCheckpoint("IL", now + SOLO_DAILY_CHECKPOINT_TTL_MS + 1)).toBeNull();
    expect(window.localStorage.getItem(getSoloCheckpointStorageKey("IL"))).toBeNull();
  });

  it("prunes today's Daily checkpoint on midnight rollover and when already completed in loadDailyChallengeState", () => {
    const day1 = Date.UTC(2026, 6, 15, 12, 0, 0);
    const day2 = Date.UTC(2026, 6, 16, 1, 0, 0);
    const day1Key = getDailyDateKey(new Date(day1), "IL");

    const checkpoint: SavedSoloDailyCheckpoint = {
      version: 1,
      kind: "daily",
      country: "IL",
      hostNickname: "שחקן",
      localPlayerId: "host-SOLO1",
      room: makeActiveRoom({ country: "IL", round: 2, score: 500 }),
      roundRemainingMs: 20_000,
      completedRoundOutcomes: ["rare"],
      dailyChallenge: {
        dateKey: day1Key,
        puzzleNumber: getDailyPuzzleNumber(day1Key),
        country: "IL",
        constraints: makeDailyConstraints(),
        isArchive: false,
      },
      savedAt: day1,
    };
    expect(saveDailyCheckpoint(checkpoint)).toBe(true);

    // Same day -> valid
    expect(loadDailyCheckpoint("IL", day1 + 60_000)).not.toBeNull();

    // Next day after midnight rollover (even within 24h) -> pruned!
    expect(loadDailyCheckpoint("IL", day2)).toBeNull();
    expect(window.localStorage.getItem(getDailyCheckpointStorageKey("IL"))).toBeNull();

    // Re-save and mark day1 completed -> loadDailyCheckpoint prunes it automatically
    expect(saveDailyCheckpoint(checkpoint)).toBe(true);
    recordDailyChallengeResult(
      {
        dateKey: day1Key,
        puzzleNumber: getDailyPuzzleNumber(day1Key),
        score: 2100,
        rank: 1,
        rounds: ["rare", "very_rare", "legendary", "rare", "familiar"],
      },
      day1 + 5000,
      "IL",
    );
    expect(loadDailyCheckpoint("IL", day1 + 10_000)).toBeNull();
    expect(window.localStorage.getItem(getDailyCheckpointStorageKey("IL"))).toBeNull();
  });

  it("handles QuotaExceededError and private-browsing SecurityError gracefully without throwing", () => {
    const now = Date.now();
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    });

    const saved = saveSoloCheckpoint({
      version: 1,
      kind: "solo",
      country: "IL",
      hostNickname: "שחקן",
      localPlayerId: "host-SOLO1",
      room: makeActiveRoom({ round: 3 }),
      roundRemainingMs: 14_000,
      completedRoundOutcomes: ["rare", "very_rare"],
      savedAt: now,
    });
    expect(saved).toBe(false);
    setItemSpy.mockRestore();

    const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Blocked", "SecurityError");
    });
    expect(loadSoloCheckpoint("IL", now)).toBeNull();
    expect(loadDailyCheckpoint("IL", now)).toBeNull();
    getItemSpy.mockRestore();
  });

  it("validates checkpoints in memory with a single JSON.stringify and zero JSON.parse calls", () => {
    const now = Date.now();
    const todayKey = getDailyDateKey(new Date(now), "IL");
    const soloCheckpoint: SavedSoloDailyCheckpoint = {
      version: 1,
      kind: "solo",
      country: "IL",
      hostNickname: "שחקן",
      localPlayerId: "host-SOLO1",
      room: makeActiveRoom({ round: 3, score: 1200 }),
      roundRemainingMs: 15_000,
      completedRoundOutcomes: ["rare", "very_rare"],
      savedAt: now,
    };
    const dailyCheckpoint: SavedSoloDailyCheckpoint = {
      version: 1,
      kind: "daily",
      country: "IL",
      hostNickname: "שחקן",
      localPlayerId: "host-SOLO1",
      room: makeActiveRoom({ round: 3, score: 1200 }),
      roundRemainingMs: 15_000,
      completedRoundOutcomes: ["rare", "very_rare"],
      dailyChallenge: {
        dateKey: todayKey,
        puzzleNumber: getDailyPuzzleNumber(todayKey),
        country: "IL",
        constraints: makeDailyConstraints(),
        isArchive: false,
      },
      savedAt: now,
    };

    const stringifySpy = vi.spyOn(JSON, "stringify");
    const parseSpy = vi.spyOn(JSON, "parse");

    expect(saveSoloCheckpoint(soloCheckpoint)).toBe(true);
    expect(stringifySpy).toHaveBeenCalledTimes(1);
    expect(parseSpy).not.toHaveBeenCalled();

    stringifySpy.mockClear();
    parseSpy.mockClear();

    expect(saveDailyCheckpoint(dailyCheckpoint)).toBe(true);
    expect(stringifySpy).toHaveBeenCalledTimes(1);
    expect(parseSpy).not.toHaveBeenCalled();
  });

  it("skips legacy SOLO_CHECKPOINT_STORAGE_KEY reads when skipLegacyCleanup is true while preserving default cleanup", () => {
    const now = Date.now();
    const soloCheckpoint: SavedSoloDailyCheckpoint = {
      version: 1,
      kind: "solo",
      country: "IL",
      hostNickname: "שחקן",
      localPlayerId: "host-SOLO1",
      room: makeActiveRoom({ round: 3, score: 1100 }),
      roundRemainingMs: 16_000,
      completedRoundOutcomes: ["rare", "very_rare"],
      savedAt: now,
    };

    window.localStorage.setItem(SOLO_CHECKPOINT_STORAGE_KEY, JSON.stringify(soloCheckpoint));

    const getItemSpy = vi.spyOn(Storage.prototype, "getItem");

    // Default call cleans up matching legacy key
    expect(saveSoloCheckpoint(soloCheckpoint)).toBe(true);
    expect(getItemSpy).toHaveBeenCalledWith(SOLO_CHECKPOINT_STORAGE_KEY);
    expect(window.localStorage.getItem(SOLO_CHECKPOINT_STORAGE_KEY)).toBeNull();

    getItemSpy.mockClear();

    // Repeated saves within an active solo session skip legacy reads entirely
    expect(saveSoloCheckpoint(soloCheckpoint, { skipLegacyCleanup: true })).toBe(true);
    expect(getItemSpy).not.toHaveBeenCalled();
  });

  it("falls back to active-round-only results on QuotaExceededError", () => {
    const now = Date.now();
    const room = makeActiveRoom({ round: 3, score: 1420 });
    room.roundResults[3] = [
      {
        playerId: "host-SOLO1",
        nickname: "שחקן",
        submittedName: "אריאל",
        canonicalName: "אריאל",
        count: 85,
        status: "valid",
        rank: 1,
        points: 100,
        basePoints: 100,
        rarityBonus: 0,
        rarityTier: "rare",
        rarityPct: 0.1,
        source: "local_db",
      },
    ];

    const originalSetItem = Storage.prototype.setItem;
    let attempts = 0;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      attempts += 1;
      if (attempts === 1) {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      }
      return originalSetItem.call(this, key, value);
    });

    const saved = saveSoloCheckpoint(
      {
        version: 1,
        kind: "solo",
        country: "IL",
        hostNickname: "שחקן",
        localPlayerId: "host-SOLO1",
        room,
        roundRemainingMs: 14_000,
        completedRoundOutcomes: ["rare", "very_rare"],
        savedAt: now,
      },
      { skipLegacyCleanup: true },
    );

    expect(saved).toBe(true);
    expect(attempts).toBe(2);
    const loaded = loadSoloCheckpoint("IL", now + 100);
    expect(loaded).not.toBeNull();
    expect(Object.keys(loaded?.room.roundResults ?? {})).toEqual(["3"]);
  });
});
