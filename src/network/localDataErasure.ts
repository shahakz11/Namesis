/**
 * Unified local data erasure module for Namesis.
 *
 * Clears all canonical `namesis_*` keys across `localStorage` and `sessionStorage`
 * (including country-scoped keys derived dynamically from `GAME_COUNTRIES` and
 * legacy unscoped `IL` keys), runs a defensive `namesis_` prefix sweep without
 * touching third-party origin keys, optionally purges `namesis-*` and `workbox-*`
 * CacheStorage buckets, resets in-memory caches, and optionally reloads the app.
 *
 * Kept lazy-loaded (never imported by the entry bundle or `storageKeys.ts`) so
 * the PWA precache budget stays unaffected.
 */

import { GAME_COUNTRIES, type GameCountry } from "../../shared/countries";
import { getBrowserStorage, removeStorageItem } from "./storage/core";
import { invalidateDailyChallengeStateCache } from "./storage/dailyHistory";
import {
  AUDIO_MUSIC_VOLUME_STORAGE_KEY,
  AUDIO_MUTE_STORAGE_KEY,
  AUDIO_SFX_VOLUME_STORAGE_KEY,
  CUSTOM_RULE_PRESETS_STORAGE_KEY,
  DAILY_CHALLENGE_STORAGE_KEY,
  DAILY_CHECKPOINT_STORAGE_KEY,
  getDailyChallengeStorageKey,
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
  STORAGE_KEY_PREFIX,
  STREAMER_MODE_STORAGE_KEY,
  TELEMETRY_OPT_OUT_STORAGE_KEY,
  UI_LANG_STORAGE_KEY,
} from "./storageKeys";

/** Canonical static (non-country-scoped) `localStorage` keys persisted by Namesis. */
export const LOCAL_STORAGE_STATIC_KEYS: readonly string[] = Object.freeze([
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
]);

/** Canonical country-scoped base keys (also used as legacy unscoped IL keys). */
export const COUNTRY_SCOPED_STORAGE_BASE_KEYS: readonly string[] = Object.freeze([
  SOLO_CAREER_STATS_STORAGE_KEY,
  DAILY_CHALLENGE_STORAGE_KEY,
  SOLO_CHECKPOINT_STORAGE_KEY,
  DAILY_CHECKPOINT_STORAGE_KEY,
  CUSTOM_RULE_PRESETS_STORAGE_KEY,
]);

/** Canonical `sessionStorage` keys persisted by Namesis. */
export const SESSION_STORAGE_KEYS: readonly string[] = Object.freeze([
  SHADOW_GUESS_STORAGE_KEY,
  PRELOAD_RELOAD_STORAGE_KEY,
]);

/** Default user preference keys preserved when keeping language and privacy choices. */
export const PREFERENCE_PRESERVE_KEYS: readonly string[] = Object.freeze([
  UI_LANG_STORAGE_KEY,
  TELEMETRY_OPT_OUT_STORAGE_KEY,
]);

const ERASABLE_CACHE_PREFIXES: readonly string[] = Object.freeze(["namesis-", "workbox-"]);

interface EraseLocalDataOptions {
  /** Exact storage keys to keep intact (e.g. `namesis_ui_lang_v1`, `namesis_telemetry_opt_out_v1`). */
  preserveKeys?: readonly string[];
  /** When `true`, deletes all `namesis-*` and `workbox-*` CacheStorage buckets. Defaults to `false`. */
  clearCaches?: boolean;
  /** Optional hook invoked to reset UI/app in-memory state (e.g. shadow guess, telemetry buffers). */
  onResetInMemoryState?: () => void;
  /** Optional CacheStorage override (primarily for tests). */
  cacheStorage?: CacheStorage | null;
  /** When `true`, triggers a page reload after erasure finishes. Defaults to `false`. */
  reload?: boolean;
  /** Optional custom reload callback (primarily for tests). */
  reloadFn?: () => void;
}

export interface EraseLocalDataResult {
  removedLocalKeys: string[];
  removedSessionKeys: string[];
  preservedKeys: string[];
  deletedCaches: string[];
  storageRestricted: boolean;
  cachesUnavailable: boolean;
}

/**
 * Returns every canonical `localStorage` key managed by Namesis across all
 * shipped countries (`GAME_COUNTRIES`), including legacy unscoped base keys.
 */
export function getCanonicalLocalStorageKeys(
  countries: readonly GameCountry[] = GAME_COUNTRIES,
): string[] {
  const keys: string[] = [...LOCAL_STORAGE_STATIC_KEYS];
  for (const baseKey of COUNTRY_SCOPED_STORAGE_BASE_KEYS) {
    // Legacy unscoped key (previously used by IL before country scoping)
    keys.push(baseKey);
    for (const country of countries) {
      keys.push(`${baseKey}:${country}`);
    }
  }
  return keys;
}

function snapshotMatchingStorageKeys(
  storage: Storage,
  prefix: string,
): {
  keys: string[];
  restricted: boolean;
} {
  const keys: string[] = [];
  try {
    const len = storage.length;
    for (let i = 0; i < len; i += 1) {
      const key = storage.key(i);
      if (typeof key === "string" && key.startsWith(prefix)) {
        keys.push(key);
      }
    }
    return { keys, restricted: false };
  } catch {
    // benign-catch: Storage enumeration may throw SecurityError in restricted browsing contexts
    return { keys, restricted: true };
  }
}

function eraseStorageBucket(
  storage: Storage | null,
  canonicalKeys: readonly string[],
  preserveSet: ReadonlySet<string>,
  preservedOut: Set<string>,
): { removed: string[]; restricted: boolean } {
  if (!storage) {
    return { removed: [], restricted: true };
  }

  let restricted = false;
  const candidateKeys = new Set<string>(canonicalKeys);
  const swept = snapshotMatchingStorageKeys(storage, STORAGE_KEY_PREFIX);
  if (swept.restricted) {
    restricted = true;
  }
  for (const key of swept.keys) {
    candidateKeys.add(key);
  }

  const removed: string[] = [];
  for (const key of candidateKeys) {
    if (!key.startsWith(STORAGE_KEY_PREFIX)) {
      continue;
    }
    if (preserveSet.has(key)) {
      preservedOut.add(key);
      continue;
    }
    let existed = false;
    try {
      existed = storage.getItem(key) !== null;
    } catch {
      // benign-catch: getItem may throw SecurityError in restricted contexts; still attempt removal
      restricted = true;
    }
    const ok = removeStorageItem(storage, key);
    if (!ok) {
      restricted = true;
    } else if (existed) {
      removed.push(key);
    }
  }

  return { removed, restricted };
}

function getSafeCacheStorage(): CacheStorage | null {
  try {
    return typeof caches !== "undefined" ? caches : null;
  } catch {
    // benign-catch: CacheStorage getter may throw SecurityError in restricted contexts
    return null;
  }
}

function isErasableCacheName(name: string): boolean {
  return ERASABLE_CACHE_PREFIXES.some((prefix) => name.startsWith(prefix));
}

async function purgeNamesisCaches(
  cacheStorage: CacheStorage | null,
): Promise<{ deleted: string[]; unavailable: boolean }> {
  if (!cacheStorage) {
    return { deleted: [], unavailable: true };
  }
  const deleted: string[] = [];
  try {
    const names = await cacheStorage.keys();
    for (const name of names) {
      if (isErasableCacheName(name)) {
        const removed = await cacheStorage.delete(name);
        if (removed) {
          deleted.push(name);
        }
      }
    }
    return { deleted, unavailable: false };
  } catch {
    // benign-catch: CacheStorage operations may reject in restricted or private browsing contexts
    return { deleted, unavailable: true };
  }
}

function triggerReload(reloadFn?: () => void): void {
  try {
    if (reloadFn) {
      reloadFn();
    } else if (typeof window !== "undefined" && typeof window.location?.reload === "function") {
      window.location.reload();
    }
  } catch {
    // benign-catch: ignore reload errors in restricted or synthetic DOM environments
  }
}

/**
 * Erases Namesis local browser data across `localStorage`, `sessionStorage`,
 * in-memory caches, and optionally `CacheStorage` (shared versioned `namesis-*`
 * caches such as `namesis-names-db-v3` and `namesis-name-insights-v2`, any
 * superseded per-country `namesis-*` buckets, and `workbox-*` caches).
 */
export async function eraseAllLocalData(
  options: EraseLocalDataOptions = {},
): Promise<EraseLocalDataResult> {
  const preserveSet = new Set<string>(options.preserveKeys ?? []);
  const preservedOut = new Set<string>();

  const localResult = eraseStorageBucket(
    getBrowserStorage("localStorage"),
    getCanonicalLocalStorageKeys(),
    preserveSet,
    preservedOut,
  );

  const sessionResult = eraseStorageBucket(
    getBrowserStorage("sessionStorage"),
    SESSION_STORAGE_KEYS,
    preserveSet,
    preservedOut,
  );

  let deletedCaches: string[] = [];
  let cachesUnavailable = false;
  if (options.clearCaches) {
    const resolvedCacheStorage =
      options.cacheStorage !== undefined ? options.cacheStorage : getSafeCacheStorage();
    const cacheResult = await purgeNamesisCaches(resolvedCacheStorage);
    deletedCaches = cacheResult.deleted;
    cachesUnavailable = cacheResult.unavailable;
  }

  for (const country of GAME_COUNTRIES) {
    invalidateDailyChallengeStateCache(getDailyChallengeStorageKey(country));
  }
  try {
    options.onResetInMemoryState?.();
  } catch {
    // benign-catch: never let a UI state reset hook abort erasure completion
  }

  const result: EraseLocalDataResult = {
    removedLocalKeys: localResult.removed,
    removedSessionKeys: sessionResult.removed,
    preservedKeys: [...preservedOut],
    deletedCaches,
    storageRestricted: localResult.restricted || sessionResult.restricted,
    cachesUnavailable,
  };

  if (options.reload) {
    triggerReload(options.reloadFn);
  }

  return result;
}
