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
  TELEMETRY_OPT_OUT_STORAGE_KEY,
  UI_LANG_STORAGE_KEY,
} from "../storageKeys";
import { getBrowserStorage, readStorageItem, writeStorageItem } from "./core";

type StoredUiLanguage = "he" | "en";

const readLocalPref = (key: string): string | null =>
  readStorageItem(getBrowserStorage("localStorage"), key);

const readBoolPref = (key: string): boolean => {
  const raw = readLocalPref(key);
  return raw === "true" || raw === "1";
};

const writeLocalPref = (key: string, value: string): boolean =>
  writeStorageItem(getBrowserStorage("localStorage"), key, value);

/**
 * Safely reads the persisted UI language preference (`"he"` | `"en"`) from
 * `localStorage`, returning `null` when unset, invalid, or storage is blocked.
 * Stored independently from `selectedHomeCountry`.
 */
export function loadUiLanguage(): StoredUiLanguage | null {
  const raw = readLocalPref(UI_LANG_STORAGE_KEY);
  return raw === "he" || raw === "en" ? raw : null;
}

/**
 * Safely persists the user's explicit UI language preference (`"he"` | `"en"`)
 * to `localStorage`, guarding against private-browsing and quota errors.
 */
export function saveUiLanguage(locale: StoredUiLanguage): boolean {
  return (locale === "he" || locale === "en") && writeLocalPref(UI_LANG_STORAGE_KEY, locale);
}

/**
 * Safely reads the persisted home country preference (`"IL"` | `"US"`) from
 * `localStorage`, returning `null` when unset, invalid, or storage is blocked.
 * Stored independently from `namesis_ui_lang_v1`.
 */
export function loadHomeCountry(): GameCountry | null {
  const raw = readLocalPref(HOME_COUNTRY_STORAGE_KEY);
  return isValidGameCountry(raw) ? raw : null;
}

/**
 * Safely persists the user's explicit home country preference (`"IL"` | `"US"`)
 * to `localStorage`, guarding against private-browsing and quota errors.
 */
export function saveHomeCountry(country: GameCountry): boolean {
  return isValidGameCountry(country) && writeLocalPref(HOME_COUNTRY_STORAGE_KEY, country);
}

/**
 * Safely reads whether unmodified single-key keyboard shortcuts (`F`, `?`, `P`, `+`/`=`, `Space`)
 * are enabled from `localStorage`. Defaults to `true` when unset, invalid, or storage is blocked.
 */
export function loadSingleKeyShortcutsEnabled(): boolean {
  const raw = readLocalPref(SINGLE_KEY_SHORTCUTS_STORAGE_KEY);
  return raw !== "false" && raw !== "0";
}

/**
 * Safely persists the user's single-key keyboard shortcuts preference to `localStorage`,
 * guarding against private-browsing and quota errors.
 */
export function saveSingleKeyShortcutsEnabled(enabled: boolean): boolean {
  return writeLocalPref(SINGLE_KEY_SHORTCUTS_STORAGE_KEY, enabled ? "true" : "false");
}

/**
 * Safely reads whether Hide Room Code (Streamer Mode) is enabled from `localStorage`.
 * Defaults to `false` when unset, invalid, or storage is blocked.
 */
export function loadHideRoomCodePreference(): boolean {
  return readBoolPref(STREAMER_MODE_STORAGE_KEY);
}

/**
 * Safely persists the user's Hide Room Code (Streamer Mode) preference to `localStorage`,
 * guarding against private-browsing and quota errors.
 */
export function saveHideRoomCodePreference(enabled: boolean): boolean {
  return writeLocalPref(STREAMER_MODE_STORAGE_KEY, enabled ? "true" : "false");
}

/**
 * Safely reads whether the player has opted out of first-party telemetry from `localStorage`.
 * Defaults to `false` when unset, invalid, or storage is blocked.
 */
export function loadTelemetryOptOutPreference(): boolean {
  return readBoolPref(TELEMETRY_OPT_OUT_STORAGE_KEY);
}

/**
 * Safely persists the user's telemetry opt-out preference to `localStorage`,
 * guarding against private-browsing and quota errors.
 */
export function saveTelemetryOptOutPreference(optedOut: boolean): boolean {
  return writeLocalPref(TELEMETRY_OPT_OUT_STORAGE_KEY, optedOut ? "true" : "false");
}

/**
 * Safely reads whether the player has already seen the How to Play onboarding modal
 * from `localStorage`. Defaults to `false` when unset or storage is unavailable.
 */
export function hasSeenHowToPlay(): boolean {
  return readBoolPref(HOW_TO_PLAY_SEEN_STORAGE_KEY);
}

/**
 * Safely records in `localStorage` that the player has seen the How to Play modal,
 * guarding against private-browsing and quota errors.
 */
export function markHowToPlaySeen(): boolean {
  return writeLocalPref(HOW_TO_PLAY_SEEN_STORAGE_KEY, "1");
}

/**
 * Detects whether the current browser has prior Namesis gameplay history in `localStorage`
 * (Solo career stats, Daily Challenge state, active player/host session, or saved profile),
 * so returning players are not interrupted by first-visit onboarding.
 */
export function hasPriorGameplayHistory(): boolean {
  const storage = getBrowserStorage("localStorage");
  if (!storage) return false;
  return [
    SOLO_CAREER_STATS_STORAGE_KEY,
    DAILY_CHALLENGE_STORAGE_KEY,
    PLAYER_SESSION_STORAGE_KEY,
    HOST_SESSION_STORAGE_KEY,
    PLAYER_PROFILE_STORAGE_KEY,
    ...GAME_COUNTRIES.flatMap((c) => [
      getSoloCareerStatsStorageKey(c),
      getDailyChallengeStorageKey(c),
    ]),
  ].some((key) => Boolean(readStorageItem(storage, key)?.trim()));
}
