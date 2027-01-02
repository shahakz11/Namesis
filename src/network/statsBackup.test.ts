/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type DailyChallengeResult,
  type DailyChallengeStorage,
  loadDailyChallengeState,
} from "@/network/storage/dailyHistory";
import { loadPlayerProfile, savePlayerProfile } from "@/network/storage/profile";
import { loadSoloCareerStats, type SoloCareerStats } from "@/network/storage/soloStats";
import { saveDailyChallengeState, saveSoloCareerStats } from "./matchRecorder";
import { loadRulePresets, saveRulePreset } from "./rulePresets";
import {
  applyStatsBackup,
  BACKUP_TRANSFER_CODE_PREFIX,
  collectLocalStatsBackup,
  decodeTransferCode,
  encodeTransferCode,
  MAX_BACKUP_PAYLOAD_BYTES,
  mergeDailyChallengeStates,
  mergeRulePresets,
  mergeSoloCareerStats,
  parseBackupEnvelope,
  parseBackupJson,
  recalculateDailyStreaksFromHistory,
  STATS_BACKUP_FORMAT,
  STATS_BACKUP_VERSION,
  serializeBackupJson,
  summarizeBackupEnvelope,
} from "./statsBackup";
import {
  HOST_SESSION_STORAGE_KEY,
  PLAYER_SESSION_STORAGE_KEY,
  PWA_INSTALL_DISMISSED_AT_STORAGE_KEY,
} from "./storageKeys";

function makeDailyResult(
  dateKey: string,
  score: number,
  overrides: Partial<DailyChallengeResult> = {},
): DailyChallengeResult {
  return {
    dateKey,
    puzzleNumber: overrides.puzzleNumber ?? 10,
    score,
    rank: overrides.rank ?? 1,
    rounds: overrides.rounds ?? ["rare", "very_rare", "rare", "familiar", "legendary"],
    completedAt: overrides.completedAt ?? 1_770_000_000_000,
    ...(overrides.roundDetails ? { roundDetails: overrides.roundDetails } : {}),
  };
}

function makeDailyStorage(
  entries: DailyChallengeResult[],
  overrides: Partial<DailyChallengeStorage> = {},
): DailyChallengeStorage {
  const history: Record<string, DailyChallengeResult> = {};
  for (const entry of entries) {
    history[entry.dateKey] = entry;
  }
  const frozenDateKeys = overrides.frozenDateKeys ?? [];
  const streaks = recalculateDailyStreaksFromHistory(history, frozenDateKeys);
  return {
    version: 1,
    currentStreak: overrides.currentStreak ?? streaks.currentStreak,
    bestStreak: overrides.bestStreak ?? streaks.bestStreak,
    lastCompletedDateKey: overrides.lastCompletedDateKey ?? streaks.lastCompletedDateKey,
    streakFreezes: overrides.streakFreezes ?? 0,
    streakFreezeProgress: overrides.streakFreezeProgress ?? 0,
    frozenDateKeys,
    history,
    updatedAt: overrides.updatedAt ?? 1_770_000_000_000,
  };
}

function makeSoloStats(overrides: Partial<SoloCareerStats> = {}): SoloCareerStats {
  return {
    version: 1,
    gamesPlayed: 10,
    wins: 6,
    currentStreak: 2,
    bestStreak: 4,
    bestScore: 420,
    rarestName: { name: "צופית", count: 14 },
    updatedAt: 1_770_000_000_000,
    ...overrides,
  };
}

describe("statsBackup", () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it("collects persistent keys across IL & US and excludes ephemeral session & cooldown keys", () => {
    savePlayerProfile({
      nickname: "Noa",
      avatar: { emoji: "🦊", color: "indigo" },
    });
    saveDailyChallengeState(
      makeDailyStorage([makeDailyResult("2026-04-01", 310), makeDailyResult("2026-04-02", 350)]),
      "IL",
    );
    saveDailyChallengeState(makeDailyStorage([makeDailyResult("2026-04-02", 290)]), "US");
    saveSoloCareerStats(makeSoloStats({ gamesPlayed: 8, wins: 5, bestScore: 390 }), "IL");
    saveSoloCareerStats(
      makeSoloStats({
        gamesPlayed: 4,
        wins: 3,
        currentStreak: 1,
        bestStreak: 2,
        bestScore: 330,
        rarestName: { name: "Zelda", count: 12 },
      }),
      "US",
    );
    saveRulePreset({
      name: "Friday Pack",
      country: "IL",
      ruleIds: ["starts_alef", "short_3"],
    });
    saveRulePreset({
      name: "US Pack",
      country: "US",
      ruleIds: ["starts_a", "short_4"],
    });

    // Ephemeral / cooldown keys that MUST NOT be included
    window.localStorage.setItem(PLAYER_SESSION_STORAGE_KEY, JSON.stringify({ roomCode: "ABCD" }));
    window.localStorage.setItem(HOST_SESSION_STORAGE_KEY, JSON.stringify({ roomCode: "WXYZ" }));
    window.localStorage.setItem(PWA_INSTALL_DISMISSED_AT_STORAGE_KEY, String(Date.now()));

    const envelope = collectLocalStatsBackup(1_775_000_000_000);
    const serialized = serializeBackupJson(envelope);

    expect(envelope.format).toBe(STATS_BACKUP_FORMAT);
    expect(envelope.version).toBe(STATS_BACKUP_VERSION);
    expect(envelope.profile).toEqual({
      nickname: "Noa",
      avatar: { emoji: "🦊", color: "indigo" },
    });
    expect(Object.keys(envelope.countries.IL.daily?.history ?? {})).toEqual([
      "2026-04-01",
      "2026-04-02",
    ]);
    expect(Object.keys(envelope.countries.US.daily?.history ?? {})).toEqual(["2026-04-02"]);
    expect(envelope.countries.IL.solo?.gamesPlayed).toBe(8);
    expect(envelope.countries.US.solo?.gamesPlayed).toBe(4);
    expect(envelope.countries.IL.presets).toHaveLength(1);
    expect(envelope.countries.US.presets).toHaveLength(1);

    expect(serialized).not.toContain("ABCD");
    expect(serialized).not.toContain("WXYZ");
    expect(serialized).not.toContain(PWA_INSTALL_DISMISSED_AT_STORAGE_KEY);

    const summary = summarizeBackupEnvelope(envelope);
    expect(summary).toEqual({
      dailyCompletedCount: 3,
      bestDailyStreak: 2,
      soloGamesPlayed: 12,
      presetsCount: 2,
      hasProfile: true,
      countriesWithData: ["IL", "US"],
    });
  });

  it("round-trips a transfer code with NMS1- prefix and restores into a fresh browser context", async () => {
    savePlayerProfile({
      nickname: "Yael",
      avatar: { emoji: "🦉", color: "emerald" },
    });
    saveDailyChallengeState(
      makeDailyStorage([
        makeDailyResult("2026-05-01", 320),
        makeDailyResult("2026-05-02", 400),
        makeDailyResult("2026-05-03", 380),
      ]),
      "IL",
    );
    saveSoloCareerStats(makeSoloStats({ gamesPlayed: 12, wins: 9, bestStreak: 5 }), "IL");
    saveRulePreset({ name: "My Mix", country: "IL", ruleIds: ["starts_yod"] });

    const envelope = collectLocalStatsBackup(1_775_100_000_000);
    const code = await encodeTransferCode(envelope);
    expect(code.startsWith(BACKUP_TRANSFER_CODE_PREFIX)).toBe(true);
    expect(code).toMatch(/^NMS1-[A-Za-z0-9_-]+$/);

    // Clear storage to simulate fresh device / iOS PWA
    window.localStorage.clear();
    expect(loadDailyChallengeState(undefined, "IL").history).toEqual({});
    expect(loadSoloCareerStats("IL")).toBeNull();
    expect(loadRulePresets("IL")).toEqual([]);

    const decoded = await decodeTransferCode(`  ${code}\n`);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;

    const applied = applyStatsBackup(decoded.envelope, "replace");
    expect(applied.ok).toBe(true);
    expect(applied.quotaWarning).toBe(false);

    expect(loadPlayerProfile()).toEqual({
      nickname: "Yael",
      avatar: { emoji: "🦉", color: "emerald" },
    });
    const restoredDaily = loadDailyChallengeState(undefined, "IL");
    expect(Object.keys(restoredDaily.history)).toHaveLength(3);
    expect(restoredDaily.bestStreak).toBe(3);
    expect(loadSoloCareerStats("IL")?.gamesPlayed).toBe(12);
    expect(loadRulePresets("IL")).toHaveLength(1);
    expect(loadRulePresets("IL")[0]?.name).toBe("My Mix");
  });

  it("falls back cleanly to raw UTF-8 framing when CompressionStream is unavailable", async () => {
    saveDailyChallengeState(makeDailyStorage([makeDailyResult("2026-06-01", 250)]), "IL");
    const envelope = collectLocalStatsBackup(1_775_200_000_000);

    const origCompression = globalThis.CompressionStream;
    // @ts-expect-error simulating browser without CompressionStream
    globalThis.CompressionStream = undefined;
    try {
      const code = await encodeTransferCode(envelope);
      expect(code.startsWith(BACKUP_TRANSFER_CODE_PREFIX)).toBe(true);
      const decoded = await decodeTransferCode(code);
      expect(decoded.ok).toBe(true);
      if (decoded.ok) {
        expect(decoded.summary.dailyCompletedCount).toBe(1);
      }
    } finally {
      globalThis.CompressionStream = origCompression;
    }
  });

  it("round-trips JSON export and import with identical validated dataset", () => {
    saveDailyChallengeState(makeDailyStorage([makeDailyResult("2026-07-01", 345)]), "US");
    saveSoloCareerStats(makeSoloStats({ gamesPlayed: 7, wins: 4, bestScore: 375 }), "US");

    const envelope = collectLocalStatsBackup(1_775_300_000_000);
    const jsonText = serializeBackupJson(envelope);
    const parsed = parseBackupJson(jsonText);

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.envelope).toEqual(envelope);
  });

  it("rejects empty, invalid prefix, truncated, tampered, unsupported version, and oversized inputs without mutating localStorage", async () => {
    saveDailyChallengeState(makeDailyStorage([makeDailyResult("2026-04-10", 300)]), "IL");
    const snapshotBefore = JSON.stringify(window.localStorage);

    expect(await decodeTransferCode("   ")).toEqual({ ok: false, errorCode: "empty_input" });
    expect(await decodeTransferCode("BAD-abc123")).toEqual({
      ok: false,
      errorCode: "invalid_prefix",
    });
    expect(await decodeTransferCode("NMS2-abc123")).toEqual({
      ok: false,
      errorCode: "unsupported_version",
    });
    expect(await decodeTransferCode("NMS1-!!!invalid-base64!!!")).toEqual({
      ok: false,
      errorCode: "invalid_code",
    });
    expect(await decodeTransferCode("NMS1-AQID")).toEqual({
      ok: false,
      errorCode: "invalid_code",
    });

    // Unsupported envelope version in JSON
    expect(
      parseBackupEnvelope(
        JSON.stringify({
          format: STATS_BACKUP_FORMAT,
          version: 99,
          exportedAt: 1,
          profile: null,
          countries: {
            IL: { daily: null, solo: null, presets: [] },
            US: { daily: null, solo: null, presets: [] },
          },
        }),
      ),
    ).toEqual({ ok: false, errorCode: "unsupported_version" });

    // Invalid Solo stats invariant (wins > gamesPlayed) rejected by parseSoloCareerStats
    expect(
      parseBackupEnvelope(
        JSON.stringify({
          format: STATS_BACKUP_FORMAT,
          version: 1,
          exportedAt: 1,
          profile: null,
          countries: {
            IL: {
              daily: null,
              solo: {
                version: 1,
                gamesPlayed: 2,
                wins: 9,
                currentStreak: 0,
                bestStreak: 0,
                bestScore: 100,
                rarestName: null,
                updatedAt: 1,
              },
              presets: [],
            },
            US: { daily: null, solo: null, presets: [] },
          },
        }),
      ),
    ).toEqual({ ok: false, errorCode: "invalid_format" });

    // Oversized JSON (> 512 KB) rejected
    const oversized = `"${"a".repeat(MAX_BACKUP_PAYLOAD_BYTES + 100)}"`;
    expect(parseBackupJson(oversized)).toEqual({ ok: false, errorCode: "payload_too_large" });

    expect(JSON.stringify(window.localStorage)).toBe(snapshotBefore);
  });

  it("merges Daily Challenge history deterministically, keeping higher score on duplicates and recalculating streaks", () => {
    const local = makeDailyStorage([
      makeDailyResult("2026-04-01", 280),
      makeDailyResult("2026-04-02", 310),
    ]);
    const incoming = makeDailyStorage([
      makeDailyResult("2026-04-02", 420), // higher score duplicate
      makeDailyResult("2026-04-03", 360),
      makeDailyResult("2026-04-04", 390),
    ]);

    const merged = mergeDailyChallengeStates(local, incoming, 1_776_000_000_000);
    expect(Object.keys(merged.history).sort()).toEqual([
      "2026-04-01",
      "2026-04-02",
      "2026-04-03",
      "2026-04-04",
    ]);
    expect(merged.history["2026-04-02"]?.score).toBe(420);
    expect(merged.currentStreak).toBe(4);
    expect(merged.bestStreak).toBe(4);
    expect(merged.lastCompletedDateKey).toBe("2026-04-04");
  });

  it("preserves a higher historical local or incoming bestStreak when merging two Daily states across 365-day history pruning", () => {
    const localWithHigherStreak = makeDailyStorage([makeDailyResult("2026-04-01", 310)], {
      bestStreak: 27,
    });
    const incomingWithLowerStreak = makeDailyStorage([makeDailyResult("2026-04-02", 340)], {
      bestStreak: 9,
    });

    const mergedLocalWins = mergeDailyChallengeStates(
      localWithHigherStreak,
      incomingWithLowerStreak,
      1_776_000_000_000,
    );
    expect(mergedLocalWins.currentStreak).toBe(2);
    expect(mergedLocalWins.bestStreak).toBe(27);

    const localWithLowerStreak = makeDailyStorage([makeDailyResult("2026-04-01", 310)], {
      bestStreak: 5,
    });
    const incomingWithHigherStreak = makeDailyStorage([makeDailyResult("2026-04-02", 340)], {
      bestStreak: 42,
    });

    const mergedIncomingWins = mergeDailyChallengeStates(
      localWithLowerStreak,
      incomingWithHigherStreak,
      1_776_000_000_000,
    );
    expect(mergedIncomingWins.currentStreak).toBe(2);
    expect(mergedIncomingWins.bestStreak).toBe(42);
  });

  it("merges Solo career stats using monotonic maxima and rarest name while preserving schema invariants", () => {
    const local = makeSoloStats({
      gamesPlayed: 10,
      wins: 6,
      currentStreak: 2,
      bestStreak: 3,
      bestScore: 390,
      rarestName: { name: "צופית", count: 14 },
    });
    const incoming = makeSoloStats({
      gamesPlayed: 15,
      wins: 11,
      currentStreak: 4,
      bestStreak: 6,
      bestScore: 350,
      rarestName: { name: "אביגיל", count: 5 },
    });

    const merged = mergeSoloCareerStats(local, incoming);
    expect(merged).not.toBeNull();
    expect(merged?.gamesPlayed).toBe(15);
    expect(merged?.wins).toBe(11);
    expect(merged?.currentStreak).toBe(4);
    expect(merged?.bestStreak).toBe(6);
    expect(merged?.bestScore).toBe(390);
    expect(merged?.rarestName).toEqual({ name: "אביגיל", count: 5 });
  });

  it("merges custom rule presets by id and case-insensitive name without exceeding cap", () => {
    const local = [
      {
        id: "rp_1",
        name: "Classic",
        country: "IL" as const,
        ruleIds: ["starts_alef"],
        updatedAt: 100,
      },
    ];
    const incoming = [
      {
        id: "rp_2",
        name: "classic",
        country: "IL" as const,
        ruleIds: ["starts_alef", "short_3"],
        updatedAt: 200,
      },
      {
        id: "rp_3",
        name: "Weekend",
        country: "IL" as const,
        ruleIds: ["ends_he"],
        updatedAt: 150,
      },
    ];

    const merged = mergeRulePresets(local, incoming);
    expect(merged).toHaveLength(2);
    expect(merged[0]?.id).toBe("rp_2");
    expect(merged[1]?.id).toBe("rp_3");
  });

  it("reports quotaWarning gracefully when localStorage throws QuotaExceededError during restore", () => {
    const envelope = collectLocalStatsBackup(1_775_500_000_000);
    envelope.countries.IL.daily = makeDailyStorage([makeDailyResult("2026-04-01", 300)]);
    envelope.countries.IL.solo = makeSoloStats();

    const quotaErr = new DOMException("Quota exceeded", "QuotaExceededError");
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw quotaErr;
    });

    const result = applyStatsBackup(envelope, "replace");
    expect(result.ok).toBe(false);
    expect(result.quotaWarning).toBe(true);
    expect(result.status).toBe("failed");
    expect(result.failureReason).toBe("quota_exceeded");
    expect(result.attemptedWrites).toBe(2);
    expect(result.persistedWrites).toBe(0);
  });

  it("reports failed with storage_unavailable when localStorage is unavailable", () => {
    const envelope = collectLocalStatsBackup(1_775_500_000_000);
    envelope.countries.IL.daily = makeDailyStorage([makeDailyResult("2026-04-01", 300)]);

    const localStorageDesc = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("Blocked", "SecurityError");
      },
    });

    try {
      const result = applyStatsBackup(envelope, "merge");
      expect(result.ok).toBe(false);
      expect(result.status).toBe("failed");
      expect(result.failureReason).toBe("storage_unavailable");
      expect(result.quotaWarning).toBe(false);
      expect(result.attemptedWrites).toBe(0);
      expect(result.persistedWrites).toBe(0);
    } finally {
      if (localStorageDesc) {
        Object.defineProperty(window, "localStorage", localStorageDesc);
      }
    }
  });

  it("reports partial when some keys persist and another fails due to quota", () => {
    const envelope = collectLocalStatsBackup(1_775_500_000_000);
    envelope.countries.IL.daily = makeDailyStorage([makeDailyResult("2026-04-01", 300)]);
    envelope.countries.IL.solo = makeSoloStats();

    const origSetItem = Storage.prototype.setItem;
    const quotaErr = new DOMException("Quota exceeded", "QuotaExceededError");
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key.includes("solo_career_stats")) {
        throw quotaErr;
      }
      origSetItem.call(this, key, value);
    });

    const result = applyStatsBackup(envelope, "merge");
    expect(result.ok).toBe(false);
    expect(result.status).toBe("partial");
    expect(result.failureReason).toBe("quota_exceeded");
    expect(result.quotaWarning).toBe(true);
    expect(result.attemptedWrites).toBe(2);
    expect(result.persistedWrites).toBe(1);
    expect(Object.keys(loadDailyChallengeState(undefined, "IL").history)).toEqual(["2026-04-01"]);
    expect(loadSoloCareerStats("IL")).toBeNull();
  });

  it("tracks profile persistence failures instead of falsely reporting restored", () => {
    const envelope = collectLocalStatsBackup(1_775_500_000_000);
    envelope.profile = { nickname: "Tamar", avatar: { emoji: "🦊", color: "indigo" } };

    const quotaErr = new DOMException("Quota exceeded", "QuotaExceededError");
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw quotaErr;
    });

    const result = applyStatsBackup(envelope, "merge");
    expect(result.ok).toBe(false);
    expect(result.status).toBe("failed");
    expect(result.failureReason).toBe("quota_exceeded");
    expect(result.attemptedWrites).toBe(1);
    expect(result.persistedWrites).toBe(0);
  });
});
