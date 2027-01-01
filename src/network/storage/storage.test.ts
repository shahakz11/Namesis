import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAllActiveConstraintIds } from "@/engine/constraints";
import {
  recordSoloGameResult,
  saveHostSession,
  saveSoloCareerStats,
} from "@/network/matchRecorder";
import {
  clearHostSettings,
  loadHostSettings,
  saveHostSettings,
} from "@/network/storage/hostSettings";
import {
  hasPriorGameplayHistory,
  hasSeenHowToPlay,
  loadHomeCountry,
  loadUiLanguage,
  markHowToPlaySeen,
  saveHomeCountry,
  saveUiLanguage,
} from "@/network/storage/preferences";
import { loadPlayerAvatar } from "@/network/storage/profile";
import {
  clearHostSession,
  clearPlayerSession,
  loadHostSession,
  loadPlayerSession,
  savePlayerSession,
} from "@/network/storage/sessions";
import { loadSoloCareerStats, type SoloCareerStats } from "@/network/storage/soloStats";
import { DEFAULT_GAME_SETTINGS, type RoomState } from "@/types";
import { makeTestRoom } from "../../../tests/helpers/peerTestHarness";
import {
  getSoloCareerStatsStorageKey,
  HOME_COUNTRY_STORAGE_KEY,
  HOST_SESSION_STORAGE_KEY,
  HOST_SETTINGS_STORAGE_KEY,
  PLAYER_AVATAR_STORAGE_KEY,
  PLAYER_PROFILE_STORAGE_KEY,
  PLAYER_SESSION_STORAGE_KEY,
  SOLO_CAREER_STATS_STORAGE_KEY,
  UI_LANG_STORAGE_KEY,
} from "../protocol";
import {
  DAILY_CHALLENGE_STORAGE_KEY,
  getDailyChallengeStorageKey,
  HOW_TO_PLAY_SEEN_STORAGE_KEY,
} from "../storageKeys";

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

describe("Storage hardening (localStorage player session 2h TTL)", () => {
  it("persists player session in localStorage across simulated tab close, enforces 2h TTL, migrates legacy sessionStorage, and clears both", () => {
    const now = Date.now();
    savePlayerSession({
      playerId: "p_123",
      roomCode: "ab-12c",
      nickname: "יעל",
      savedAt: now,
    });

    // Stored in localStorage, not sessionStorage
    expect(localStorage.getItem(PLAYER_SESSION_STORAGE_KEY)).not.toBeNull();
    expect(sessionStorage.getItem(PLAYER_SESSION_STORAGE_KEY)).toBeNull();

    // Simulate closing and reopening the tab (sessionStorage is completely wiped)
    sessionStorage.clear();

    // Still valid just before the 2-hour TTL
    vi.advanceTimersByTime(119 * 60 * 1000);
    const loaded = loadPlayerSession();
    expect(loaded).toEqual({
      playerId: "p_123",
      roomCode: "AB12C",
      nickname: "יעל",
      savedAt: now,
    });

    // Expired after 2-hour TTL -> returns null and cleans up key
    vi.advanceTimersByTime(2 * 60 * 1000);
    expect(loadPlayerSession()).toBeNull();
    expect(localStorage.getItem(PLAYER_SESSION_STORAGE_KEY)).toBeNull();

    // Corrupt JSON in localStorage is safely cleared
    localStorage.setItem(PLAYER_SESSION_STORAGE_KEY, "{not-valid-json");
    expect(loadPlayerSession()).toBeNull();
    expect(localStorage.getItem(PLAYER_SESSION_STORAGE_KEY)).toBeNull();

    // Backward-compatible migration from legacy sessionStorage key
    const legacySavedAt = Date.now();
    sessionStorage.setItem(
      PLAYER_SESSION_STORAGE_KEY,
      JSON.stringify({
        playerId: "p_legacy",
        roomCode: "LEG01",
        nickname: "עומר",
        savedAt: legacySavedAt,
      }),
    );
    expect(loadPlayerSession()).toEqual({
      playerId: "p_legacy",
      roomCode: "LEG01",
      nickname: "עומר",
      savedAt: legacySavedAt,
    });
    expect(sessionStorage.getItem(PLAYER_SESSION_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(PLAYER_SESSION_STORAGE_KEY)).not.toBeNull();

    // Explicit clearPlayerSession clears both localStorage and legacy sessionStorage
    sessionStorage.setItem(PLAYER_SESSION_STORAGE_KEY, "stale");
    clearPlayerSession();
    expect(loadPlayerSession()).toBeNull();
    expect(localStorage.getItem(PLAYER_SESSION_STORAGE_KEY)).toBeNull();
    expect(sessionStorage.getItem(PLAYER_SESSION_STORAGE_KEY)).toBeNull();
  });

  it("handles localStorage/sessionStorage errors gracefully (private browsing mode)", () => {
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Blocked", "SecurityError");
    });
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Quota", "QuotaExceededError");
    });
    const removeItemSpy = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new DOMException("Blocked", "SecurityError");
    });

    try {
      expect(() =>
        savePlayerSession({
          playerId: "p_priv",
          roomCode: "PRIV1",
          nickname: "אורח",
          savedAt: Date.now(),
        }),
      ).not.toThrow();
      expect(loadPlayerSession()).toBeNull();
      expect(() => clearPlayerSession()).not.toThrow();
    } finally {
      getItemSpy.mockRestore();
      setItemSpy.mockRestore();
      removeItemSpy.mockRestore();
    }
  });
});

describe("Host session, solo career stats & avatar localStorage persistence", () => {
  it("persists, loads, prunes expired/corrupted host sessions, and handles private-mode storage errors safely", () => {
    const now = Date.now();
    const room: RoomState = {
      code: "HST99",
      phase: "input",
      round: 2,
      constraint: "none",
      usedConstraints: [],
      settings: { ...DEFAULT_GAME_SETTINGS, hostPlays: true },
      phaseStartedAt: now,
      roundEndsAt: now + 20_000,
      roundRemainingMs: 20_000,
      roundTotalDurationMs: 30_000,
      roundToken: 2,
      isFinalizingRound: false,
      isPaused: false,
      players: {
        host_HST99: {
          id: "host_HST99",
          nickname: "מארח",
          score: 100,
          isBot: false,
          isHost: true,
          connected: true,
          joinedMidRound: false,
          streak: 1,
          validRounds: 1,
          firstPlaceCount: 1,
          bestRarityCount: 12,
        },
        p_alice: {
          id: "p_alice",
          nickname: "אליס",
          score: 70,
          isBot: false,
          isHost: false,
          connected: true,
          joinedMidRound: false,
          streak: 0,
          validRounds: 1,
          firstPlaceCount: 0,
          bestRarityCount: 80,
        },
      },
      submissions: {
        2: {
          p_alice: {
            playerId: "p_alice",
            rawName: "אחיתופל",
            normalizedName: "אחיתופל",
            submittedAt: now,
          },
        },
      },
      submittedPlayerIds: ["p_alice"],
      roundResults: {},
      rarestOverall: null,
      mostCommonOverall: null,
      mostConsistentPlayer: null,
      totalDuplicateCollisions: 0,
      version: 4,
      updatedAt: now,
    };

    saveHostSession({
      roomCode: "HST99",
      relayHostToken: "host_tok_abc",
      hostNickname: "מארח",
      localPlayerId: "host_HST99",
      room,
      savedAt: now,
    });

    const loaded = loadHostSession();
    expect(loaded).not.toBeNull();
    expect(loaded?.roomCode).toBe("HST99");
    expect(loaded?.relayHostToken).toBe("host_tok_abc");
    expect(loaded?.hostNickname).toBe("מארח");
    expect(loaded?.localPlayerId).toBe("host_HST99");
    expect(loaded?.room.submissions[2]?.["p_alice"]?.rawName).toBe("אחיתופל");

    // Expired host session is pruned automatically
    saveHostSession({
      roomCode: "HST99",
      relayHostToken: "host_tok_abc",
      hostNickname: "מארח",
      localPlayerId: "host_HST99",
      room,
      savedAt: now - 3 * 60 * 60 * 1000,
    });
    expect(loadHostSession()).toBeNull();
    expect(localStorage.getItem(HOST_SESSION_STORAGE_KEY)).toBeNull();

    // Corrupted JSON is pruned automatically without throwing
    localStorage.setItem(HOST_SESSION_STORAGE_KEY, "{not-valid-json");
    expect(() => loadHostSession()).not.toThrow();
    expect(loadHostSession()).toBeNull();
    expect(localStorage.getItem(HOST_SESSION_STORAGE_KEY)).toBeNull();

    // Private-mode QuotaExceededError / SecurityError never throws
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    expect(() =>
      saveHostSession({
        roomCode: "HST99",
        relayHostToken: "host_tok_abc",
        hostNickname: "מארח",
        localPlayerId: "host_HST99",
        room,
        savedAt: now,
      }),
    ).not.toThrow();
    setItemSpy.mockRestore();

    // Explicit clear removes the record
    saveHostSession({
      roomCode: "HST99",
      relayHostToken: "host_tok_abc",
      hostNickname: "מארח",
      localPlayerId: null,
      room,
      savedAt: now,
    });
    expect(localStorage.getItem(HOST_SESSION_STORAGE_KEY)).not.toBeNull();
    clearHostSession();
    expect(localStorage.getItem(HOST_SESSION_STORAGE_KEY)).toBeNull();
  });

  it("rejects solo-flagged host session payloads while preserving empty relayHostToken multiplayer sessions", () => {
    const now = Date.now();
    const room: RoomState = {
      code: "MP001",
      phase: "lobby",
      round: 1,
      constraint: "none",
      usedConstraints: [],
      settings: { ...DEFAULT_GAME_SETTINGS, roundsCount: 5, hostPlays: true },
      phaseStartedAt: now,
      roundEndsAt: null,
      roundRemainingMs: 0,
      roundTotalDurationMs: 0,
      isPaused: false,
      roundToken: 0,
      isFinalizingRound: false,
      players: {
        host_MP001: {
          id: "host_MP001",
          nickname: "מארח",
          score: 0,
          isBot: false,
          isHost: true,
          connected: true,
          joinedMidRound: false,
          streak: 0,
          validRounds: 0,
          firstPlaceCount: 0,
          bestRarityCount: null,
        },
      },
      submissions: {},
      submittedPlayerIds: [],
      roundResults: {},
      rarestOverall: null,
      mostCommonOverall: null,
      mostConsistentPlayer: null,
      totalDuplicateCollisions: 0,
      version: 1,
      updatedAt: now,
    };

    // PeerJS-only / test-mode multiplayer host with empty relayHostToken is valid
    saveHostSession({
      roomCode: "MP001",
      relayHostToken: "",
      hostNickname: "מארח",
      localPlayerId: "host_MP001",
      room,
      savedAt: now,
    });
    const loadedEmptyToken = loadHostSession();
    expect(loadedEmptyToken).not.toBeNull();
    expect(loadedEmptyToken?.roomCode).toBe("MP001");
    expect(loadedEmptyToken?.relayHostToken).toBe("");
    expect(loadedEmptyToken?.isSolo).toBe(false);

    // Attempting to save a solo-flagged session is ignored and leaves existing multiplayer session intact
    saveHostSession({
      roomCode: "SOLO1",
      relayHostToken: "",
      hostNickname: "שחקן",
      localPlayerId: "host_SOLO1",
      isSolo: true,
      room: { ...room, code: "SOLO1" },
      savedAt: now + 1000,
    });
    expect(loadHostSession()?.roomCode).toBe("MP001");

    // Stored payloads flagged with isSolo, soloMode, or isSoloSession are rejected and pruned
    for (const soloFlag of [
      { isSolo: true },
      { soloMode: true },
      { isSoloSession: true },
      { isSolo: "true" },
    ]) {
      localStorage.setItem(
        HOST_SESSION_STORAGE_KEY,
        JSON.stringify({
          roomCode: "MP001",
          relayHostToken: "",
          hostNickname: "שחקן",
          localPlayerId: "host_MP001",
          room,
          savedAt: now,
          ...soloFlag,
        }),
      );
      expect(loadHostSession()).toBeNull();
      expect(localStorage.getItem(HOST_SESSION_STORAGE_KEY)).toBeNull();
    }

    // Legacy multiplayer payloads without an explicit isSolo field remain valid
    localStorage.setItem(
      HOST_SESSION_STORAGE_KEY,
      JSON.stringify({
        roomCode: "MP001",
        relayHostToken: "",
        hostNickname: "מארח",
        localPlayerId: "host_MP001",
        room,
        savedAt: now,
      }),
    );
    const legacyLoaded = loadHostSession();
    expect(legacyLoaded).not.toBeNull();
    expect(legacyLoaded?.roomCode).toBe("MP001");
    expect(legacyLoaded?.isSolo).toBe(false);
  });

  it("persists, updates, validates, and guards solo career stats in localStorage", () => {
    localStorage.removeItem(getSoloCareerStatsStorageKey("IL"));
    localStorage.removeItem(SOLO_CAREER_STATS_STORAGE_KEY);
    expect(loadSoloCareerStats()).toBeNull();

    // 1. First game win with score 320 and rarest name "אביגילון" (14)
    const first = recordSoloGameResult(
      { won: true, score: 320, rarestName: { name: "אביגילון", count: 14 } },
      1_700_000_000_000,
    );
    expect(first.isNewBestScore).toBe(true);
    expect(first.isNewRarestName).toBe(true);
    expect(first.stats).toEqual({
      version: 1,
      gamesPlayed: 1,
      wins: 1,
      currentStreak: 1,
      bestStreak: 1,
      bestScore: 320,
      rarestName: { name: "אביגילון", count: 14 },
      updatedAt: 1_700_000_000_000,
    });
    expect(loadSoloCareerStats()).toEqual(first.stats);

    // 2. Second win beats best score and rarest name, extends streak to 2
    const second = recordSoloGameResult(
      { won: true, score: 450, rarestName: { name: "אחיתופל", count: 9 } },
      1_700_000_001_000,
    );
    expect(second.isNewBestScore).toBe(true);
    expect(second.isNewRarestName).toBe(true);
    expect(second.stats.gamesPlayed).toBe(2);
    expect(second.stats.wins).toBe(2);
    expect(second.stats.currentStreak).toBe(2);
    expect(second.stats.bestStreak).toBe(2);
    expect(second.stats.bestScore).toBe(450);
    expect(second.stats.rarestName).toEqual({ name: "אחיתופל", count: 9 });

    // 3. Third game loss with tied score (450) and more common name resets currentStreak only
    const third = recordSoloGameResult(
      { won: false, score: 450, rarestName: { name: "נועה", count: 5000 } },
      1_700_000_002_000,
    );
    expect(third.isNewBestScore).toBe(false);
    expect(third.isNewRarestName).toBe(false);
    expect(third.stats.gamesPlayed).toBe(3);
    expect(third.stats.wins).toBe(2);
    expect(third.stats.currentStreak).toBe(0);
    expect(third.stats.bestStreak).toBe(2);
    expect(third.stats.bestScore).toBe(450);
    expect(third.stats.rarestName).toEqual({ name: "אחיתופל", count: 9 });

    // 4. Zero-point first game does not flag isNewBestScore
    localStorage.removeItem(getSoloCareerStatsStorageKey("IL"));
    localStorage.removeItem(SOLO_CAREER_STATS_STORAGE_KEY);
    const zeroGame = recordSoloGameResult({ won: false, score: 0, rarestName: null });
    expect(zeroGame.isNewBestScore).toBe(false);
    expect(zeroGame.isNewRarestName).toBe(false);
    expect(zeroGame.stats.gamesPlayed).toBe(1);
    expect(zeroGame.stats.bestScore).toBe(0);

    // 5. Malformed, wrong-version, negative, or inconsistent JSON is safely discarded
    const invalidPayloads = [
      "{not-json",
      "[]",
      JSON.stringify({
        version: 2,
        gamesPlayed: 1,
        wins: 1,
        currentStreak: 1,
        bestStreak: 1,
        bestScore: 100,
        rarestName: null,
        updatedAt: 1,
      }),
      JSON.stringify({
        version: 1,
        gamesPlayed: -1,
        wins: 0,
        currentStreak: 0,
        bestStreak: 0,
        bestScore: 0,
        rarestName: null,
        updatedAt: 1,
      }),
      JSON.stringify({
        version: 1,
        gamesPlayed: 1,
        wins: 2,
        currentStreak: 0,
        bestStreak: 0,
        bestScore: 100,
        rarestName: null,
        updatedAt: 1,
      }),
      JSON.stringify({
        version: 1,
        gamesPlayed: 2,
        wins: 1,
        currentStreak: 2,
        bestStreak: 1,
        bestScore: 100,
        rarestName: null,
        updatedAt: 1,
      }),
      JSON.stringify({
        version: 1,
        gamesPlayed: 1.5,
        wins: 1,
        currentStreak: 1,
        bestStreak: 1,
        bestScore: 100,
        rarestName: null,
        updatedAt: 1,
      }),
    ];
    for (const payload of invalidPayloads) {
      localStorage.setItem(getSoloCareerStatsStorageKey("IL"), payload);
      expect(() => loadSoloCareerStats()).not.toThrow();
      expect(loadSoloCareerStats()).toBeNull();
    }

    // 6. Malformed rarestName inside otherwise valid payload is safely nulled
    localStorage.setItem(
      getSoloCareerStatsStorageKey("IL"),
      JSON.stringify({
        version: 1,
        gamesPlayed: 2,
        wins: 1,
        currentStreak: 1,
        bestStreak: 1,
        bestScore: 210,
        rarestName: { name: "בדוי", count: -5 },
        updatedAt: 100,
      }),
    );
    const sanitized = loadSoloCareerStats();
    expect(sanitized).not.toBeNull();
    expect(sanitized?.bestScore).toBe(210);
    expect(sanitized?.rarestName).toBeNull();

    // 6b. Country-scoped isolation & legacy v1 IL migration
    localStorage.removeItem(getSoloCareerStatsStorageKey("IL"));
    localStorage.removeItem(SOLO_CAREER_STATS_STORAGE_KEY);
    localStorage.removeItem(getSoloCareerStatsStorageKey("US"));
    const legacyIlStats = {
      version: 1,
      gamesPlayed: 4,
      wins: 3,
      currentStreak: 2,
      bestStreak: 3,
      bestScore: 520,
      rarestName: { name: "עתליה", count: 11 },
      updatedAt: 1_700_000_050_000,
    };
    localStorage.setItem(SOLO_CAREER_STATS_STORAGE_KEY, JSON.stringify(legacyIlStats));

    const migratedIl = loadSoloCareerStats("IL");
    expect(migratedIl).toEqual(legacyIlStats);
    expect(localStorage.getItem(getSoloCareerStatsStorageKey("IL"))).toBeTruthy();
    expect(localStorage.getItem(SOLO_CAREER_STATS_STORAGE_KEY)).toBeNull();
    expect(loadSoloCareerStats("US")).toBeNull();

    const usMatch = recordSoloGameResult(
      { won: true, score: 310, rarestName: { name: "Aurelia", count: 42 } },
      1_700_000_060_000,
      "US",
    );
    expect(usMatch.stats.gamesPlayed).toBe(1);
    expect(usMatch.stats.rarestName).toEqual({ name: "Aurelia", count: 42 });
    expect(loadSoloCareerStats("IL")).toEqual(legacyIlStats);
    localStorage.removeItem(getSoloCareerStatsStorageKey("US"));

    // 7. Private browsing storage errors never throw
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    expect(() => loadSoloCareerStats()).not.toThrow();
    expect(loadSoloCareerStats()).toBeNull();
    expect(() =>
      saveSoloCareerStats({
        version: 1,
        gamesPlayed: 1,
        wins: 1,
        currentStreak: 1,
        bestStreak: 1,
        bestScore: 100,
        rarestName: null,
        updatedAt: 1,
      }),
    ).not.toThrow();
    expect(
      saveSoloCareerStats({
        version: 1,
        gamesPlayed: 1,
        wins: 1,
        currentStreak: 1,
        bestStreak: 1,
        bestScore: 100,
        rarestName: null,
        updatedAt: 1,
      }),
    ).toBe(false);
    setItemSpy.mockRestore();
    getItemSpy.mockRestore();
    localStorage.removeItem(getSoloCareerStatsStorageKey("IL"));
    localStorage.removeItem(SOLO_CAREER_STATS_STORAGE_KEY);
  });

  it("sanitizes host session relayPlayerSenders and playerReconnectTokens against prototype pollution, invalid entries, and 64-entry caps", () => {
    const now = Date.now();
    const makeToken = (index: number) => `tok_${String(index).padStart(2, "0")}_${"a".repeat(32)}`;
    const room: RoomState = {
      code: "SAN64",
      phase: "lobby",
      round: 1,
      constraint: "none",
      usedConstraints: [],
      settings: { ...DEFAULT_GAME_SETTINGS, roundsCount: 5, hostPlays: true },
      phaseStartedAt: now,
      roundEndsAt: null,
      roundRemainingMs: 0,
      roundTotalDurationMs: 0,
      isPaused: false,
      roundToken: 0,
      isFinalizingRound: false,
      players: {
        host_SAN64: {
          id: "host_SAN64",
          nickname: "מארח",
          score: 0,
          isBot: false,
          isHost: true,
          connected: true,
          joinedMidRound: false,
          streak: 0,
          validRounds: 0,
          firstPlaceCount: 0,
          bestRarityCount: null,
        },
      },
      submissions: {},
      submittedPlayerIds: [],
      roundResults: {},
      rarestOverall: null,
      mostCommonOverall: null,
      mostConsistentPlayer: null,
      totalDuplicateCollisions: 0,
      version: 1,
      updatedAt: now,
    };

    // 1. Prototype-pollution keys and out-of-bounds keys/values are stripped on loadHostSession
    const validToken = makeToken(1);
    const rawPollutedPayload = JSON.stringify({
      roomCode: "SAN64",
      relayHostToken: "host_tok_san",
      hostNickname: "מארח",
      localPlayerId: "host_SAN64",
      isSolo: false,
      room,
      savedAt: now,
      relayPlayerSenders: JSON.parse(
        JSON.stringify({
          constructor: "bad_ctor_sender",
          prototype: "bad_proto_sender",
          " __proto__ ": "bad_padded_proto",
          x: "too_short_key",
          ["k".repeat(65)]: "too_long_key",
          p_short_val: "a",
          p_long_val: "s".repeat(129),
          " p_valid ": " sender_ok ",
        }).replace("{", '{"__proto__":"bad_proto_direct",'),
      ),
      playerReconnectTokens: JSON.parse(
        JSON.stringify({
          constructor: makeToken(2),
          prototype: makeToken(3),
          " __proto__ ": makeToken(4),
          x: makeToken(5),
          ["k".repeat(65)]: makeToken(6),
          p_bad_tok: "short",
          " p_valid ": validToken,
        }).replace("{", `{"__proto__":"${makeToken(7)}",`),
      ),
    });
    localStorage.setItem(HOST_SESSION_STORAGE_KEY, rawPollutedPayload);

    const loadedSanitized = loadHostSession();
    expect(loadedSanitized).not.toBeNull();
    const sanitizedSenders = loadedSanitized?.relayPlayerSenders ?? {};
    const sanitizedTokens = loadedSanitized?.playerReconnectTokens ?? {};
    expect(loadedSanitized?.relayPlayerSenders).toEqual({ p_valid: "sender_ok" });
    expect(Object.hasOwn(sanitizedSenders, "__proto__")).toBe(false);
    expect(Object.hasOwn(sanitizedSenders, "constructor")).toBe(false);
    expect(Object.hasOwn(sanitizedSenders, "prototype")).toBe(false);
    expect(loadedSanitized?.playerReconnectTokens).toEqual({ p_valid: validToken });
    expect(Object.hasOwn(sanitizedTokens, "__proto__")).toBe(false);

    // 2. When zero entries pass validation, sanitized records are omitted (undefined)
    saveHostSession({
      roomCode: "SAN64",
      relayHostToken: "host_tok_san",
      hostNickname: "מארח",
      localPlayerId: "host_SAN64",
      room,
      savedAt: now,
      relayPlayerSenders: {
        constructor: "bad_sender",
        prototype: "bad_sender",
        a: "too_short_key",
        p_empty: " ",
      },
      playerReconnectTokens: {
        constructor: makeToken(9),
        p_invalid: "not-a-valid-token",
      },
    });
    const loadedEmptyRecords = loadHostSession();
    expect(loadedEmptyRecords).not.toBeNull();
    expect(loadedEmptyRecords?.relayPlayerSenders).toBeUndefined();
    expect(loadedEmptyRecords?.playerReconnectTokens).toBeUndefined();

    // 3. 64-entry cap is enforced on both saveHostSession and loadHostSession
    const manySenders: Record<string, string> = {};
    const manyTokens: Record<string, string> = {};
    for (let i = 0; i < 70; i += 1) {
      const key = `p_${String(i).padStart(2, "0")}`;
      manySenders[key] = `sender_${String(i).padStart(2, "0")}`;
      manyTokens[key] = makeToken(i);
    }

    saveHostSession({
      roomCode: "SAN64",
      relayHostToken: "host_tok_san",
      hostNickname: "מארח",
      localPlayerId: "host_SAN64",
      room,
      savedAt: now,
      relayPlayerSenders: manySenders,
      playerReconnectTokens: manyTokens,
    });

    const savedRaw = JSON.parse(localStorage.getItem(HOST_SESSION_STORAGE_KEY) || "{}") as {
      relayPlayerSenders?: Record<string, string>;
      playerReconnectTokens?: Record<string, string>;
    };
    expect(Object.keys(savedRaw.relayPlayerSenders ?? {})).toHaveLength(64);
    expect(Object.keys(savedRaw.playerReconnectTokens ?? {})).toHaveLength(64);

    // Also verify loadHostSession enforces the 64-entry cap on oversized stored payloads
    localStorage.setItem(
      HOST_SESSION_STORAGE_KEY,
      JSON.stringify({
        roomCode: "SAN64",
        relayHostToken: "host_tok_san",
        hostNickname: "מארח",
        localPlayerId: "host_SAN64",
        isSolo: false,
        room,
        savedAt: now,
        relayPlayerSenders: manySenders,
        playerReconnectTokens: manyTokens,
      }),
    );
    const loadedCapped = loadHostSession();
    expect(Object.keys(loadedCapped?.relayPlayerSenders ?? {})).toHaveLength(64);
    expect(Object.keys(loadedCapped?.playerReconnectTokens ?? {})).toHaveLength(64);
    clearHostSession();
  });

  it("returns null from loadPlayerAvatar on corrupted JSON and storage read failures", () => {
    localStorage.setItem(PLAYER_AVATAR_STORAGE_KEY, "{corrupted-json");
    expect(() => loadPlayerAvatar()).not.toThrow();
    expect(loadPlayerAvatar()).toBeNull();

    localStorage.setItem(PLAYER_AVATAR_STORAGE_KEY, JSON.stringify(["not", "an", "object"]));
    expect(loadPlayerAvatar()).toBeNull();

    const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    expect(() => loadPlayerAvatar()).not.toThrow();
    expect(loadPlayerAvatar()).toBeNull();
    getItemSpy.mockRestore();

    localStorage.removeItem(PLAYER_AVATAR_STORAGE_KEY);
  });

  it("returns boolean write status from saveSoloCareerStats across valid, invalid, error, and null storage cases", () => {
    localStorage.removeItem(getSoloCareerStatsStorageKey("IL"));
    localStorage.removeItem(SOLO_CAREER_STATS_STORAGE_KEY);
    const validStats: SoloCareerStats = {
      version: 1,
      gamesPlayed: 3,
      wins: 2,
      currentStreak: 1,
      bestStreak: 2,
      bestScore: 340,
      rarestName: { name: "צפניה", count: 9 },
      updatedAt: 1_700_000_000_000,
    };

    expect(saveSoloCareerStats(validStats)).toBe(true);
    expect(loadSoloCareerStats()).toEqual(validStats);

    // Invalid stats return false
    expect(
      saveSoloCareerStats({
        ...validStats,
        wins: 5,
      }),
    ).toBe(false);

    // QuotaExceededError and SecurityError return false
    const quotaSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    expect(saveSoloCareerStats(validStats)).toBe(false);
    quotaSpy.mockRestore();

    const securitySpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    expect(saveSoloCareerStats(validStats)).toBe(false);
    securitySpy.mockRestore();

    // Unavailable (null) localStorage returns false
    const originalDescriptor = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get: () => null,
    });
    try {
      expect(saveSoloCareerStats(validStats)).toBe(false);
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(window, "localStorage", originalDescriptor);
      }
    }

    localStorage.removeItem(getSoloCareerStatsStorageKey("IL"));
    localStorage.removeItem(SOLO_CAREER_STATS_STORAGE_KEY);
  });

  it("saveHostSession prunes prior submissions while preserving roundResults up to room.round and falls back on QuotaExceededError", () => {
    const now = Date.now();
    const room: RoomState = {
      code: "PRN03",
      phase: "input",
      round: 3,
      constraint: "none",
      usedConstraints: [],
      settings: { ...DEFAULT_GAME_SETTINGS, roundsCount: 5, hostPlays: true },
      phaseStartedAt: now,
      roundEndsAt: now + 20_000,
      roundRemainingMs: 20_000,
      roundTotalDurationMs: 30_000,
      isPaused: false,
      roundToken: 3,
      isFinalizingRound: false,
      players: {
        host_PRN03: {
          id: "host_PRN03",
          nickname: "מארח",
          score: 180,
          isBot: false,
          isHost: true,
          connected: true,
          joinedMidRound: false,
          streak: 2,
          validRounds: 2,
          firstPlaceCount: 1,
          bestRarityCount: 12,
        },
        p_alice: {
          id: "p_alice",
          nickname: "אליס",
          score: 140,
          isBot: false,
          isHost: false,
          connected: true,
          joinedMidRound: false,
          streak: 0,
          validRounds: 2,
          firstPlaceCount: 1,
          bestRarityCount: 25,
        },
      },
      submissions: {
        1: {
          host_PRN03: {
            playerId: "host_PRN03",
            rawName: "עתליה",
            normalizedName: "עתליה",
            submittedAt: now - 120_000,
          },
          p_alice: {
            playerId: "p_alice",
            rawName: "דוד",
            normalizedName: "דוד",
            submittedAt: now - 119_000,
          },
        },
        2: {
          host_PRN03: {
            playerId: "host_PRN03",
            rawName: "מתושלח",
            normalizedName: "מתושלח",
            submittedAt: now - 60_000,
          },
        },
        3: {
          host_PRN03: {
            playerId: "host_PRN03",
            rawName: "עמרי",
            normalizedName: "עמרי",
            submittedAt: now - 2_000,
          },
          p_alice: {
            playerId: "p_alice",
            rawName: "יואב",
            normalizedName: "יואב",
            submittedAt: now - 1_000,
          },
        },
      },
      submittedPlayerIds: ["host_PRN03", "p_alice"],
      roundResults: {
        1: [
          {
            playerId: "host_PRN03",
            nickname: "מארח",
            submittedName: "עתליה",
            canonicalName: "עתליה",
            status: "valid",
            count: 615,
            basePoints: 90,
            rarityBonus: 10,
            points: 100,
            rarityTier: "rare",
            rarityPct: 0.01,
            source: "local_db",
            rank: 1,
          },
        ],
        2: [
          {
            playerId: "host_PRN03",
            nickname: "מארח",
            submittedName: "מתושלח",
            canonicalName: "מתושלח",
            status: "valid",
            count: 5,
            basePoints: 90,
            rarityBonus: 10,
            points: 100,
            rarityTier: "legendary",
            rarityPct: 0.0001,
            source: "local_db",
            rank: 1,
          },
        ],
        3: [
          {
            playerId: "p_alice",
            nickname: "אליס",
            submittedName: "יואב",
            canonicalName: "יואב",
            status: "valid",
            count: 1500,
            basePoints: 80,
            rarityBonus: 0,
            points: 80,
            rarityTier: "rare",
            rarityPct: 0.05,
            source: "local_db",
            rank: 2,
          },
        ],
        4: [
          {
            playerId: "p_alice",
            nickname: "אליס",
            submittedName: "דוד",
            canonicalName: "דוד",
            status: "valid",
            count: 85000,
            basePoints: 50,
            rarityBonus: 0,
            points: 50,
            rarityTier: "mainstream",
            rarityPct: 0.5,
            source: "local_db",
            rank: 1,
          },
        ],
      },
      rarestOverall: {
        name: "מתושלח",
        count: 5,
        playerId: "host_PRN03",
        nickname: "מארח",
        round: 2,
      },
      mostCommonOverall: null,
      mostConsistentPlayer: null,
      totalDuplicateCollisions: 0,
      version: 12,
      updatedAt: now,
    };

    saveHostSession({
      roomCode: "PRN03",
      relayHostToken: "host_tok_prn",
      hostNickname: "מארח",
      localPlayerId: "host_PRN03",
      room,
      savedAt: now,
    });

    const loaded = loadHostSession();
    expect(loaded).not.toBeNull();
    expect(Object.keys(loaded!.room.submissions)).toEqual(["3"]);
    expect(loaded!.room.submissions[1]).toBeUndefined();
    expect(loaded!.room.submissions[2]).toBeUndefined();
    expect(loaded!.room.submissions[3]?.["host_PRN03"]?.rawName).toBe("עמרי");
    expect(loaded!.room.submissions[3]?.["p_alice"]?.rawName).toBe("יואב");

    // Completed roundResults up to room.round are preserved; out-of-range rounds are dropped
    expect(Object.keys(loaded!.room.roundResults)).toEqual(["1", "2", "3"]);
    expect(loaded!.room.roundResults[1]?.[0]?.submittedName).toBe("עתליה");
    expect(loaded!.room.roundResults[2]?.[0]?.submittedName).toBe("מתושלח");
    expect(loaded!.room.roundResults[3]?.[0]?.submittedName).toBe("יואב");
    expect(loaded!.room.roundResults[4]).toBeUndefined();

    // Caller's in-memory RoomState history remains completely unmutated
    expect(Object.keys(room.submissions)).toEqual(["1", "2", "3"]);
    expect(Object.keys(room.roundResults)).toEqual(["1", "2", "3", "4"]);
    expect(room.submissions[1]?.["host_PRN03"]?.rawName).toBe("עתליה");
    expect(room.roundResults[2]?.[0]?.submittedName).toBe("מתושלח");

    // QuotaExceededError fallback retries with only active room.round in roundResults
    clearHostSession();
    const originalSetItem = Storage.prototype.setItem;
    let attempts = 0;
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      attempts += 1;
      if (attempts === 1) {
        throw new DOMException("Storage quota exceeded", "QuotaExceededError");
      }
      return originalSetItem.call(this, key, value);
    });

    try {
      saveHostSession({
        roomCode: "PRN03",
        relayHostToken: "host_tok_prn",
        hostNickname: "מארח",
        localPlayerId: "host_PRN03",
        room,
        savedAt: now,
      });
    } finally {
      setItemSpy.mockRestore();
    }

    expect(attempts).toBe(2);
    const loadedFallback = loadHostSession();
    expect(loadedFallback).not.toBeNull();
    expect(Object.keys(loadedFallback!.room.roundResults)).toEqual(["3"]);
    expect(loadedFallback!.room.roundResults[1]).toBeUndefined();
    expect(loadedFallback!.room.roundResults[2]).toBeUndefined();
    expect(loadedFallback!.room.roundResults[3]?.[0]?.submittedName).toBe("יואב");
    expect(Object.keys(room.roundResults)).toEqual(["1", "2", "3", "4"]);
    clearHostSession();
  });

  it("storage saveHostSession/loadHostSession does not inject hardcoded Hebrew fallback nickname", () => {
    const room = makeTestRoom({ code: "STR01" });
    saveHostSession({
      roomCode: "STR01",
      room,
      hostNickname: "   ",
      localPlayerId: "host_STR01",
      relayHostToken: "tok_host_12345678",
      savedAt: Date.now(),
    });
    const loaded = loadHostSession();
    expect(loaded).not.toBeNull();
    expect(loaded?.hostNickname).toBe("");
    expect(loaded?.hostNickname).not.toMatch(/[\u0590-\u05FF]/);
    clearHostSession();
  });
});

describe("Host settings localStorage persistence", () => {
  beforeEach(() => {
    clearHostSettings();
    localStorage.removeItem(HOST_SETTINGS_STORAGE_KEY);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearHostSettings();
    localStorage.removeItem(HOST_SETTINGS_STORAGE_KEY);
  });

  it("returns null when unset and round-trips versioned host settings cleanly", () => {
    expect(loadHostSettings()).toBeNull();

    const saved = saveHostSettings({
      country: "US",
      roundsCount: 7,
      roundDurationSec: 45,
      constraintMode: "spicy",
      customConstraintId: "starts_a",
      customConstraintPool: ["starts_a", "ends_y"],
      botDifficulty: "hard",
      hostPlays: true,
      resultsAutoAdvanceSec: 10,
      allowSpectators: false,
      finalRoundMultiplier: false,
      countdownSec: 5,
    });
    expect(saved).toBe(true);

    const raw = localStorage.getItem(HOST_SETTINGS_STORAGE_KEY);
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw ?? "{}") as { version: unknown; settings: unknown };
    expect(parsed.version).toBe(1);

    expect(loadHostSettings()).toEqual({
      country: "US",
      roundsCount: 7,
      roundDurationSec: 45,
      constraintMode: "spicy",
      customConstraintId: "starts_a",
      customConstraintPool: ["starts_a", "ends_y"],
      botDifficulty: "hard",
      hostPlays: true,
      resultsAutoAdvanceSec: 10,
      allowSpectators: false,
      friendlyNicknames: false,
      finalRoundMultiplier: false,
      countdownSec: 5,
    });

    clearHostSettings();
    expect(localStorage.getItem(HOST_SETTINGS_STORAGE_KEY)).toBeNull();
    expect(loadHostSettings()).toBeNull();
  });

  it("merges partial updates and falls back invalid fields to DEFAULT_GAME_SETTINGS", () => {
    expect(saveHostSettings({ roundsCount: 3, botDifficulty: "easy" })).toBe(true);
    expect(saveHostSettings({ roundDurationSec: 20, hostPlays: true })).toBe(true);

    expect(loadHostSettings()).toEqual({
      ...DEFAULT_GAME_SETTINGS,
      roundsCount: 3,
      roundDurationSec: 20,
      botDifficulty: "easy",
      hostPlays: true,
    });

    // Partial + invalid fields in stored v1 payload merge with DEFAULT_GAME_SETTINGS
    localStorage.setItem(
      HOST_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        settings: {
          country: "INVALID",
          roundsCount: 99,
          roundDurationSec: 45,
          constraintMode: "bogus",
          botDifficulty: "hard",
          hostPlays: "yes",
          resultsAutoAdvanceSec: 999,
          countdownSec: -5,
        },
      }),
    );

    expect(loadHostSettings()).toEqual({
      ...DEFAULT_GAME_SETTINGS,
      roundDurationSec: 45,
      botDifficulty: "hard",
    });
  });

  it("persists roundDurationSec: 0 (Untimed Solo preference) across reloads", () => {
    expect(saveHostSettings({ roundDurationSec: 0 })).toBe(true);
    expect(loadHostSettings()).toEqual({
      ...DEFAULT_GAME_SETTINGS,
      roundDurationSec: 0,
    });
  });

  it("normalizes customConstraintPool and customConstraintId across IL and US packs", () => {
    // Every built-in IL and US active constraint ID must be accepted
    const ilIds = [...getAllActiveConstraintIds("IL")];
    expect(
      saveHostSettings({
        country: "IL",
        constraintMode: "custom",
        customConstraintPool: ilIds,
        customConstraintId: ilIds[0],
      }),
    ).toBe(true);
    expect(loadHostSettings()?.customConstraintPool).toEqual(ilIds);

    const usIds = [...getAllActiveConstraintIds("US")];
    expect(
      saveHostSettings({
        country: "US",
        constraintMode: "custom",
        customConstraintPool: usIds,
        customConstraintId: usIds[0],
      }),
    ).toBe(true);
    expect(loadHostSettings()?.customConstraintPool).toEqual(usIds);

    // Switching from IL -> US strips IL-only constraints and remaps invalid customConstraintId
    clearHostSettings();
    saveHostSettings({
      country: "IL",
      constraintMode: "custom",
      customConstraintPool: ["starts_alef", "unisex", "ends_he"],
      customConstraintId: "starts_alef",
    });
    saveHostSettings({ country: "US" });
    const switchedToUs = loadHostSettings();
    expect(switchedToUs?.country).toBe("US");
    expect(switchedToUs?.customConstraintPool).toEqual(["unisex"]);
    expect(switchedToUs?.customConstraintId).toBe("unisex");

    // Switching from US -> IL strips US-only constraints and resets customConstraintId to "none" when pool becomes empty
    saveHostSettings({
      country: "US",
      customConstraintPool: ["starts_a", "ends_y"],
      customConstraintId: "starts_a",
    });
    saveHostSettings({ country: "IL" });
    const switchedToIl = loadHostSettings();
    expect(switchedToIl?.country).toBe("IL");
    expect(switchedToIl?.customConstraintPool).toBeUndefined();
    expect(switchedToIl?.customConstraintId).toBe("none");

    // Country override normalizes on read without mutating stored IL settings
    saveHostSettings({
      country: "IL",
      customConstraintPool: ["starts_alef", "ends_vowel"],
      customConstraintId: "starts_alef",
    });
    const overridden = loadHostSettings("US");
    expect(overridden?.country).toBe("US");
    expect(overridden?.customConstraintPool).toEqual(["ends_vowel"]);
    expect(overridden?.customConstraintId).toBe("ends_vowel");
    expect(loadHostSettings()?.country).toBe("IL");
  });

  it("clears storage and returns null on corrupt JSON or unsupported schema version", () => {
    const corruptPayloads = [
      "{not-valid-json",
      "null",
      "[]",
      '"hello"',
      JSON.stringify({ version: 2, settings: { country: "US" } }),
      JSON.stringify({ version: 0, settings: { country: "US" } }),
      JSON.stringify({ settings: { country: "US" } }),
      JSON.stringify({ version: 1, settings: null }),
      JSON.stringify({ version: 1, settings: [] }),
    ];

    for (const payload of corruptPayloads) {
      localStorage.setItem(HOST_SETTINGS_STORAGE_KEY, payload);
      expect(loadHostSettings()).toBeNull();
      expect(localStorage.getItem(HOST_SETTINGS_STORAGE_KEY)).toBeNull();
    }
  });

  it("handles blocked localStorage and QuotaExceededError gracefully without throwing", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Blocked", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new DOMException("Blocked", "SecurityError");
    });

    expect(loadHostSettings()).toBeNull();
    expect(saveHostSettings({ country: "US", roundsCount: 7 })).toBe(false);
    expect(() => clearHostSettings()).not.toThrow();
  });
});

describe("Home country preference persistence (loadHomeCountry / saveHomeCountry)", () => {
  it("exports HOME_COUNTRY_STORAGE_KEY and round-trips valid country codes via localStorage", () => {
    expect(HOME_COUNTRY_STORAGE_KEY).toBe("namesis_home_country_v1");
    expect(loadHomeCountry()).toBeNull();

    expect(saveHomeCountry("US")).toBe(true);
    expect(window.localStorage.getItem(HOME_COUNTRY_STORAGE_KEY)).toBe("US");
    expect(loadHomeCountry()).toBe("US");

    expect(saveHomeCountry("IL")).toBe(true);
    expect(window.localStorage.getItem(HOME_COUNTRY_STORAGE_KEY)).toBe("IL");
    expect(loadHomeCountry()).toBe("IL");

    window.localStorage.removeItem(HOME_COUNTRY_STORAGE_KEY);
    expect(loadHomeCountry()).toBeNull();
  });

  it("rejects invalid or corrupted country values safely without throwing", () => {
    for (const bad of ["DE", "UK", "", "us", "il", "123", "null", "{}"]) {
      window.localStorage.setItem(HOME_COUNTRY_STORAGE_KEY, bad);
      expect(loadHomeCountry()).toBeNull();
    }

    window.localStorage.removeItem(HOME_COUNTRY_STORAGE_KEY);
    expect(saveHomeCountry("DE" as never)).toBe(false);
    expect(saveHomeCountry("" as never)).toBe(false);
    expect(window.localStorage.getItem(HOME_COUNTRY_STORAGE_KEY)).toBeNull();
  });

  it("handles blocked or throwing localStorage silently", () => {
    const getSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError: storage blocked");
    });
    const setSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });

    try {
      expect(loadHomeCountry()).toBeNull();
      expect(saveHomeCountry("US")).toBe(false);
    } finally {
      getSpy.mockRestore();
      setSpy.mockRestore();
    }
  });

  it("stays strictly independent from UI language persistence (namesis_ui_lang_v1)", () => {
    saveUiLanguage("en");
    saveHomeCountry("US");
    expect(window.localStorage.getItem(UI_LANG_STORAGE_KEY)).toBe("en");
    expect(window.localStorage.getItem(HOME_COUNTRY_STORAGE_KEY)).toBe("US");

    saveHomeCountry("IL");
    expect(loadUiLanguage()).toBe("en");
    expect(loadHomeCountry()).toBe("IL");

    window.localStorage.removeItem(HOME_COUNTRY_STORAGE_KEY);
    expect(loadUiLanguage()).toBe("en");
    expect(loadHomeCountry()).toBeNull();

    saveHomeCountry("US");
    window.localStorage.removeItem(UI_LANG_STORAGE_KEY);
    expect(loadHomeCountry()).toBe("US");
    expect(loadUiLanguage()).toBeNull();
  });
});

describe("First-visit How to Play onboarding & returning-player storage helpers", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("persists and reads the How to Play seen flag safely", () => {
    expect(HOW_TO_PLAY_SEEN_STORAGE_KEY).toBe("namesis_how_to_play_seen_v1");
    expect(hasSeenHowToPlay()).toBe(false);

    expect(markHowToPlaySeen()).toBe(true);
    expect(localStorage.getItem(HOW_TO_PLAY_SEEN_STORAGE_KEY)).toBe("1");
    expect(hasSeenHowToPlay()).toBe(true);
  });

  it("detects returning-player history across Solo stats, Daily state, sessions, and profile keys", () => {
    expect(hasPriorGameplayHistory()).toBe(false);

    const historyKeys = [
      SOLO_CAREER_STATS_STORAGE_KEY,
      getSoloCareerStatsStorageKey("IL"),
      getSoloCareerStatsStorageKey("US"),
      DAILY_CHALLENGE_STORAGE_KEY,
      getDailyChallengeStorageKey("IL"),
      getDailyChallengeStorageKey("US"),
      PLAYER_SESSION_STORAGE_KEY,
      HOST_SESSION_STORAGE_KEY,
      PLAYER_PROFILE_STORAGE_KEY,
    ];

    for (const key of historyKeys) {
      localStorage.clear();
      expect(hasPriorGameplayHistory()).toBe(false);
      localStorage.setItem(key, '{"version":1}');
      expect(hasPriorGameplayHistory()).toBe(true);
    }
  });

  it("handles blocked or unavailable localStorage gracefully without throwing", () => {
    const origDesc = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("Storage blocked", "SecurityError");
      },
    });
    try {
      expect(hasSeenHowToPlay()).toBe(false);
      expect(markHowToPlaySeen()).toBe(false);
      expect(hasPriorGameplayHistory()).toBe(false);
    } finally {
      if (origDesc) {
        Object.defineProperty(window, "localStorage", origDesc);
      }
    }
  });
});
