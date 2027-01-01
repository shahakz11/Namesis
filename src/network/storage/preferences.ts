/**
 * User preference and onboarding flag persistence (UI language, home country,
 * single-key shortcuts, streamer mode, and How to Play onboarding state).
 */

import { GAME_COUNTRIES, type GameCountry, isValidGameCountry } from "@/types";
import {
  DAILY_CHALLENGE_STORAGE_KEY,
  getDailyChallengeStorageKey,
  getSoloCareerStatsStorageKey,
  HOME_COUNTRY_STORAGE_KEY,
  HOST_SESSION_STORAGE_KEY,
  HOW_TO_PLAY_SEEN_STORAGE_KEY,
  PLAYER_PROFILE_STORAGE_KEY,
  PLAYER_SESSION_STORAGE_KEY,
  SINGLE_KEY_SHORTCUTS_STORAGE_KEY,
  SOLO_CAREER_STATS_STORAGE_KEY,
  STREAMER_MODE_STORAGE_KEY,
  UI_LANG_STORAGE_KEY,
} from "../storageKeys";
import { getBrowserStorage, readStorageItem, writeStorageItem } from "./core";

type StoredUiLanguage = "he" | "en";

/**
 * Safely reads the persisted UI language preference (`"he"` | `"en"`) from
 * `localStorage`, returning `null` when unset, invalid, or storage is blocked.
 * Stored independently from `selectedHomeCountry`.
 */
export function loadUiLanguage(): StoredUiLanguage | null {
  const storage = getBrowserStorage("localStorage");
  const raw = readStorageItem(storage, UI_LANG_STORAGE_KEY);
  if (raw === "he" || raw === "en") {
    return raw;
  }
  return null;
}

/**
 * Safely persists the user's explicit UI language preference (`"he"` | `"en"`)
 * to `localStorage`, guarding against private-browsing and quota errors.
 */
export function saveUiLanguage(locale: StoredUiLanguage): boolean {
  if (locale !== "he" && locale !== "en") {
    return false;
  }
  const storage = getBrowserStorage("localStorage");
  return writeStorageItem(storage, UI_LANG_STORAGE_KEY, locale);
}

/**
 * Safely reads the persisted home country preference (`"IL"` | `"US"`) from
 * `localStorage`, returning `null` when unset, invalid, or storage is blocked.
 * Stored independently from `namesis_ui_lang_v1`.
 */
export function loadHomeCountry(): GameCountry | null {
  const storage = getBrowserStorage("localStorage");
  const raw = readStorageItem(storage, HOME_COUNTRY_STORAGE_KEY);
  if (isValidGameCountry(raw)) {
    return raw;
  }
  return null;
}

/**
 * Safely persists the user's explicit home country preference (`"IL"` | `"US"`)
 * to `localStorage`, guarding against private-browsing and quota errors.
 */
export function saveHomeCountry(country: GameCountry): boolean {
  if (!isValidGameCountry(country)) {
    return false;
  }
  const storage = getBrowserStorage("localStorage");
  return writeStorageItem(storage, HOME_COUNTRY_STORAGE_KEY, country);
}

/**
 * Safely reads whether unmodified single-key keyboard shortcuts (`F`, `?`, `P`, `+`/`=`, `Space`)
 * are enabled from `localStorage`. Defaults to `true` when unset, invalid, or storage is blocked.
 */
export function loadSingleKeyShortcutsEnabled(): boolean {
  const storage = getBrowserStorage("localStorage");
  const raw = readStorageItem(storage, SINGLE_KEY_SHORTCUTS_STORAGE_KEY);
  if (raw === "false" || raw === "0") {
    return false;
  }
  return true;
}

/**
 * Safely persists the user's single-key keyboard shortcuts preference to `localStorage`,
 * guarding against private-browsing and quota errors.
 */
export function saveSingleKeyShortcutsEnabled(enabled: boolean): boolean {
  const storage = getBrowserStorage("localStorage");
  return writeStorageItem(storage, SINGLE_KEY_SHORTCUTS_STORAGE_KEY, enabled ? "true" : "false");
}

/**
 * Safely reads whether Hide Room Code (Streamer Mode) is enabled from `localStorage`.
 * Defaults to `false` when unset, invalid, or storage is blocked.
 */
export function loadHideRoomCodePreference(): boolean {
  const storage = getBrowserStorage("localStorage");
  const raw = readStorageItem(storage, STREAMER_MODE_STORAGE_KEY);
  return raw === "true" || raw === "1";
}

/**
 * Safely persists the user's Hide Room Code (Streamer Mode) preference to `localStorage`,
 * guarding against private-browsing and quota errors.
 */
export function saveHideRoomCodePreference(enabled: boolean): boolean {
  const storage = getBrowserStorage("localStorage");
  return writeStorageItem(storage, STREAMER_MODE_STORAGE_KEY, enabled ? "true" : "false");
}

/**
 * Safely reads whether the player has already seen the How to Play onboarding modal
 * from `localStorage`. Defaults to `false` when unset or storage is unavailable.
 */
export function hasSeenHowToPlay(): boolean {
  const storage = getBrowserStorage("localStorage");
  const raw = readStorageItem(storage, HOW_TO_PLAY_SEEN_STORAGE_KEY);
  return raw === "1" || raw === "true";
}

/**
 * Safely records in `localStorage` that the player has seen the How to Play modal,
 * guarding against private-browsing and quota errors.
 */
export function markHowToPlaySeen(): boolean {
  const storage = getBrowserStorage("localStorage");
  return writeStorageItem(storage, HOW_TO_PLAY_SEEN_STORAGE_KEY, "1");
}

/**
 * Detects whether the current browser has prior Namesis gameplay history in `localStorage`
 * (Solo career stats, Daily Challenge state, active player/host session, or saved profile),
 * so returning players are not interrupted by first-visit onboarding.
 */
export function hasPriorGameplayHistory(): boolean {
  const storage = getBrowserStorage("localStorage");
  if (!storage) {
    return false;
  }

  const historyKeys: string[] = [
    SOLO_CAREER_STATS_STORAGE_KEY,
    DAILY_CHALLENGE_STORAGE_KEY,
    PLAYER_SESSION_STORAGE_KEY,
    HOST_SESSION_STORAGE_KEY,
    PLAYER_PROFILE_STORAGE_KEY,
  ];
  for (const country of GAME_COUNTRIES) {
    historyKeys.push(getSoloCareerStatsStorageKey(country), getDailyChallengeStorageKey(country));
  }

  return historyKeys.some((key) => {
    const raw = readStorageItem(storage, key);
    return raw !== null && raw.trim().length > 0;
  });
}
