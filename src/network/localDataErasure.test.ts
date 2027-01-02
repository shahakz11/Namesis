import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GAME_COUNTRIES } from "../../shared/countries";
import {
  COUNTRY_DATASET_LIST,
  SHARED_DATASET_CACHE_NAME,
  SHARED_INSIGHTS_CACHE_NAME,
} from "../data/countryDatasetManifest";
import {
  COUNTRY_SCOPED_STORAGE_BASE_KEYS,
  eraseAllLocalData,
  getCanonicalLocalStorageKeys,
  LOCAL_STORAGE_STATIC_KEYS,
  PREFERENCE_PRESERVE_KEYS,
  SESSION_STORAGE_KEYS,
} from "./localDataErasure";
import { loadDailyChallengeState } from "./storage/dailyHistory";
import {
  AUDIO_MUSIC_VOLUME_STORAGE_KEY,
  AUDIO_MUTE_STORAGE_KEY,
  AUDIO_SFX_VOLUME_STORAGE_KEY,
  CUSTOM_RULE_PRESETS_STORAGE_KEY,
  DAILY_CHALLENGE_STORAGE_KEY,
  DAILY_CHECKPOINT_STORAGE_KEY,
  getCustomRulePresetsStorageKey,
  getDailyChallengeStorageKey,
  getDailyCheckpointStorageKey,
  getSoloCareerStatsStorageKey,
  getSoloCheckpointStorageKey,
  HOME_COUNTRY_STORAGE_KEY,
  HOST_SESSION_STORAGE_KEY,
  HOST_SETTINGS_STORAGE_KEY,
  HOW_TO_PLAY_SEEN_STORAGE_KEY,
  PLAYER_AVATAR_STORAGE_KEY,
  PLAYER_PROFILE_STORAGE_KEY,
  PLAYER_SESSION_STORAGE_KEY,
  PRELOAD_RELOAD_STORAGE_KEY,
  PWA_INSTALL_DISMISSED_AT_STORAGE_KEY,
  SHADOW_GUESS_STORAGE_KEY,
  SINGLE_KEY_SHORTCUTS_STORAGE_KEY,
  SOLO_CAREER_STATS_STORAGE_KEY,
  SOLO_CHECKPOINT_STORAGE_KEY,
  SOLO_NICKNAME_STORAGE_KEY,
  STREAMER_MODE_STORAGE_KEY,
  TELEMETRY_OPT_OUT_STORAGE_KEY,
  UI_LANG_STORAGE_KEY,
} from "./storageKeys";

function createFakeCacheStorage(initialNames: readonly string[]): {
  storage: CacheStorage;
  remaining: () => string[];
} {
  const names = new Set<string>(initialNames);
  const storage = {
    keys: vi.fn(async () => [...names]),
    delete: vi.fn(async (name: string) => names.delete(name)),
  } as unknown as CacheStorage;
  return {
    storage,
    remaining: () => [...names],
  };
}

describe("localDataErasure and canonical storage key registry", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it("registers all static, audio, telemetry, sessionStorage, legacy, and 6-country scoped keys", () => {
    const canonicalLocal = new Set(getCanonicalLocalStorageKeys());

    // All 16 static localStorage keys (including 3 audio keys + telemetry opt-out)
    for (const key of [
      PLAYER_SESSION_STORAGE_KEY,
      HOST_SESSION_STORAGE_KEY,
      HOST_SETTINGS_STORAGE_KEY,
      SOLO_NICKNAME_STORAGE_KEY,
      PLAYER_AVATAR_STORAGE_KEY,
      PLAYER_PROFILE_STORAGE_KEY,
      UI_LANG_STORAGE_KEY,
      HOME_COUNTRY_STORAGE_KEY,
      SINGLE_KEY_SHORTCUTS_STORAGE_KEY,
      STREAMER_MODE_STORAGE_KEY,
      TELEMETRY_OPT_OUT_STORAGE_KEY,
      PWA_INSTALL_DISMISSED_AT_STORAGE_KEY,
      HOW_TO_PLAY_SEEN_STORAGE_KEY,
      AUDIO_MUTE_STORAGE_KEY,
      AUDIO_SFX_VOLUME_STORAGE_KEY,
      AUDIO_MUSIC_VOLUME_STORAGE_KEY,
    ]) {
      expect(LOCAL_STORAGE_STATIC_KEYS).toContain(key);
      expect(canonicalLocal.has(key)).toBe(true);
    }

    // All 5 legacy unscoped base keys + 5 * 8 country-scoped keys across GAME_COUNTRIES
    expect(COUNTRY_SCOPED_STORAGE_BASE_KEYS).toHaveLength(5);
    expect(GAME_COUNTRIES).toEqual(["IL", "US", "GB", "FR", "CA", "IE", "CH", "AT"]);
    for (const base of [
      SOLO_CAREER_STATS_STORAGE_KEY,
      DAILY_CHALLENGE_STORAGE_KEY,
      SOLO_CHECKPOINT_STORAGE_KEY,
      DAILY_CHECKPOINT_STORAGE_KEY,
      CUSTOM_RULE_PRESETS_STORAGE_KEY,
    ]) {
      expect(canonicalLocal.has(base)).toBe(true);
    }
    for (const country of GAME_COUNTRIES) {
      expect(canonicalLocal.has(getSoloCareerStatsStorageKey(country))).toBe(true);
      expect(canonicalLocal.has(getDailyChallengeStorageKey(country))).toBe(true);
      expect(canonicalLocal.has(getSoloCheckpointStorageKey(country))).toBe(true);
      expect(canonicalLocal.has(getDailyCheckpointStorageKey(country))).toBe(true);
      expect(canonicalLocal.has(getCustomRulePresetsStorageKey(country))).toBe(true);
    }

    // Both sessionStorage keys
    expect(SESSION_STORAGE_KEYS).toContain(SHADOW_GUESS_STORAGE_KEY);
    expect(SESSION_STORAGE_KEYS).toContain(PRELOAD_RELOAD_STORAGE_KEY);
    expect(PREFERENCE_PRESERVE_KEYS).toEqual([UI_LANG_STORAGE_KEY, TELEMETRY_OPT_OUT_STORAGE_KEY]);
  });

  it("erases all canonical, country-scoped, legacy, and swept namesis_* keys while preserving non-namesis keys", async () => {
    for (const key of getCanonicalLocalStorageKeys()) {
      window.localStorage.setItem(key, "1");
    }
    // Unmigrated / future namesis_* key caught by prefix sweep
    window.localStorage.setItem("namesis_future_experiment_v9", "enabled");
    window.localStorage.setItem("third_party_analytics_id", "keep-me");

    for (const key of SESSION_STORAGE_KEYS) {
      window.sessionStorage.setItem(key, "session-val");
    }
    window.sessionStorage.setItem("namesis_future_session_v2", "temp");
    window.sessionStorage.setItem("other_app_session", "keep-session");

    const result = await eraseAllLocalData();

    expect(result.storageRestricted).toBe(false);
    expect(result.preservedKeys).toEqual([]);
    expect(result.removedLocalKeys).toContain(PLAYER_PROFILE_STORAGE_KEY);
    expect(result.removedLocalKeys).toContain(AUDIO_MUTE_STORAGE_KEY);
    expect(result.removedLocalKeys).toContain(TELEMETRY_OPT_OUT_STORAGE_KEY);
    expect(result.removedLocalKeys).toContain(SOLO_CAREER_STATS_STORAGE_KEY);
    expect(result.removedLocalKeys).toContain(DAILY_CHALLENGE_STORAGE_KEY);
    expect(result.removedLocalKeys).toContain(getDailyChallengeStorageKey("CA"));
    expect(result.removedLocalKeys).toContain(getSoloCareerStatsStorageKey("IE"));
    expect(result.removedLocalKeys).toContain("namesis_future_experiment_v9");

    expect(result.removedSessionKeys).toContain(SHADOW_GUESS_STORAGE_KEY);
    expect(result.removedSessionKeys).toContain(PRELOAD_RELOAD_STORAGE_KEY);
    expect(result.removedSessionKeys).toContain("namesis_future_session_v2");

    // Only non-namesis keys remain
    expect(window.localStorage.length).toBe(1);
    expect(window.localStorage.getItem("third_party_analytics_id")).toBe("keep-me");
    expect(window.sessionStorage.length).toBe(1);
    expect(window.sessionStorage.getItem("other_app_session")).toBe("keep-session");
  });

  it("preserves requested preference keys via preserveKeys while removing all other namesis_* keys", async () => {
    window.localStorage.setItem(UI_LANG_STORAGE_KEY, "en");
    window.localStorage.setItem(TELEMETRY_OPT_OUT_STORAGE_KEY, "true");
    window.localStorage.setItem(PLAYER_PROFILE_STORAGE_KEY, '{"nickname":"Noam"}');
    window.localStorage.setItem(getDailyChallengeStorageKey("US"), '{"version":1}');
    window.sessionStorage.setItem(SHADOW_GUESS_STORAGE_KEY, '{"rawName":"Noam"}');

    const result = await eraseAllLocalData({
      preserveKeys: [UI_LANG_STORAGE_KEY, TELEMETRY_OPT_OUT_STORAGE_KEY],
    });

    expect(window.localStorage.getItem(UI_LANG_STORAGE_KEY)).toBe("en");
    expect(window.localStorage.getItem(TELEMETRY_OPT_OUT_STORAGE_KEY)).toBe("true");
    expect(window.localStorage.getItem(PLAYER_PROFILE_STORAGE_KEY)).toBeNull();
    expect(window.localStorage.getItem(getDailyChallengeStorageKey("US"))).toBeNull();
    expect(window.sessionStorage.getItem(SHADOW_GUESS_STORAGE_KEY)).toBeNull();
    expect(result.preservedKeys).toEqual(
      expect.arrayContaining([UI_LANG_STORAGE_KEY, TELEMETRY_OPT_OUT_STORAGE_KEY]),
    );
  });

  it("deletes all namesis-* and workbox-* caches (shared versioned and legacy per-country) when clearCaches is true", async () => {
    const legacyCountryCaches = COUNTRY_DATASET_LIST.flatMap((entry) => [
      `namesis-names-db-${entry.slug}-v2`,
      `namesis-name-insights-${entry.slug}-v1`,
    ]);
    const fixedCaches = [
      SHARED_DATASET_CACHE_NAME,
      SHARED_INSIGHTS_CACHE_NAME,
      "namesis-privacy-page-v1",
      "namesis-offline-manifest-v1",
      "namesis-lazy-assets-v1",
      "namesis-pwa-icons-v1",
      "namesis-google-fonts-stylesheets-v1",
      "namesis-google-fonts-webfonts-v1",
      "namesis-offline-pack-v1",
      "workbox-precache-v2-https://namesis.app/",
    ];
    const unrelatedCaches = ["third-party-widget-cache-v1"];
    const fake = createFakeCacheStorage([
      ...legacyCountryCaches,
      ...fixedCaches,
      ...unrelatedCaches,
    ]);

    const result = await eraseAllLocalData({
      clearCaches: true,
      cacheStorage: fake.storage,
    });

    expect(result.cachesUnavailable).toBe(false);
    expect(result.deletedCaches).toHaveLength(legacyCountryCaches.length + fixedCaches.length);
    for (const cacheName of [...legacyCountryCaches, ...fixedCaches]) {
      expect(result.deletedCaches).toContain(cacheName);
    }
    expect(fake.remaining()).toEqual(unrelatedCaches);
  });

  it("resolves cleanly when CacheStorage is unavailable or throws", async () => {
    const resultUnavailable = await eraseAllLocalData({
      clearCaches: true,
      cacheStorage: null,
    });
    expect(resultUnavailable.cachesUnavailable).toBe(true);
    expect(resultUnavailable.deletedCaches).toEqual([]);

    const throwingCaches = {
      keys: vi.fn(async () => {
        throw new DOMException("Blocked", "SecurityError");
      }),
      delete: vi.fn(),
    } as unknown as CacheStorage;

    const resultThrowing = await eraseAllLocalData({
      clearCaches: true,
      cacheStorage: throwingCaches,
    });
    expect(resultThrowing.cachesUnavailable).toBe(true);
    expect(resultThrowing.deletedCaches).toEqual([]);
  });

  it("invalidates in-memory dailyChallengeStateCache and invokes onResetInMemoryState and reloadFn", async () => {
    const dailyKey = getDailyChallengeStorageKey("IL");
    const serialized = JSON.stringify({
      version: 1,
      currentStreak: 3,
      bestStreak: 5,
      lastCompletedDateKey: "2026-06-01",
      history: {
        "2026-06-01": {
          dateKey: "2026-06-01",
          puzzleNumber: 100,
          score: 420,
          rank: 1,
          rounds: ["legendary", "rare", "rare", "familiar", "very_rare"],
          completedAt: 1_780_000_000_000,
        },
      },
      updatedAt: 1_780_000_000_000,
    });
    window.localStorage.setItem(dailyKey, serialized);
    const loadedBefore = loadDailyChallengeState(1_780_000_000_000, "IL");
    expect(loadedBefore.currentStreak).toBe(3);

    const onResetInMemoryState = vi.fn();
    const reloadFn = vi.fn();

    await eraseAllLocalData({
      onResetInMemoryState,
      reload: true,
      reloadFn,
    });

    expect(onResetInMemoryState).toHaveBeenCalledTimes(1);
    expect(reloadFn).toHaveBeenCalledTimes(1);

    const loadedAfter = loadDailyChallengeState(1_780_000_000_000, "IL");
    expect(loadedAfter.currentStreak).toBe(0);
    expect(Object.keys(loadedAfter.history)).toHaveLength(0);
  });

  it("handles restricted localStorage and sessionStorage throwing SecurityError gracefully", async () => {
    const localGetter = vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new DOMException("Storage blocked", "SecurityError");
    });
    const sessionGetter = vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => {
      throw new DOMException("Storage blocked", "SecurityError");
    });

    const result = await eraseAllLocalData();

    expect(result.storageRestricted).toBe(true);
    expect(result.removedLocalKeys).toEqual([]);
    expect(result.removedSessionKeys).toEqual([]);

    localGetter.mockRestore();
    sessionGetter.mockRestore();
  });
});
