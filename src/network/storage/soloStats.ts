/**
 * Solo career statistics parsing, validation, and country-scoped loading with
 * legacy IL migration.
 */

import { classifyErrorKind, reportDiagnostic } from "@/telemetry/bootBridge";
import { type CountryCode, DEFAULT_COUNTRY_CODE, type SoloRarestNameRecord } from "@/types";
import { getSoloCareerStatsStorageKey, SOLO_CAREER_STATS_STORAGE_KEY } from "../storageKeys";
import {
  getBrowserStorage,
  isNonNegativeSafeInt,
  readStorageItem,
  removeStorageItem,
  writeStorageItem,
} from "./core";

export interface SoloCareerStats {
  version: 1;
  gamesPlayed: number;
  wins: number;
  currentStreak: number;
  bestStreak: number;
  bestScore: number;
  rarestName: SoloRarestNameRecord | null;
  updatedAt: number;
}

export interface SoloMatchRecordInput {
  won: boolean;
  score: number;
  rarestName: SoloRarestNameRecord | null;
}

export interface SoloMatchRecordResult {
  stats: SoloCareerStats;
  isNewBestScore: boolean;
  isNewRarestName: boolean;
}

export function sanitizeSoloRarestName(raw: unknown): SoloRarestNameRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj["name"] !== "string") return null;
  const trimmedName = obj["name"].trim().slice(0, 40);
  const count = obj["count"];
  if (!trimmedName || !isNonNegativeSafeInt(count) || count < 1) {
    return null;
  }
  return { name: trimmedName, count };
}

export function createEmptySoloCareerStats(now: number = Date.now()): SoloCareerStats {
  return {
    version: 1,
    gamesPlayed: 0,
    wins: 0,
    currentStreak: 0,
    bestStreak: 0,
    bestScore: 0,
    rarestName: null,
    updatedAt: now,
  };
}

export function parseSoloCareerStats(raw: string): SoloCareerStats | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    reportDiagnostic("network.storage", err, {
      level: "debug",
      failureStage: "parse_solo_career_stats",
      errorKind: classifyErrorKind(err),
    });
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  if (obj["version"] !== 1) return null;

  const gamesPlayed = obj["gamesPlayed"];
  const wins = obj["wins"];
  const currentStreak = obj["currentStreak"];
  const bestStreak = obj["bestStreak"];
  const bestScore = obj["bestScore"];

  if (
    !isNonNegativeSafeInt(gamesPlayed) ||
    !isNonNegativeSafeInt(wins) ||
    !isNonNegativeSafeInt(currentStreak) ||
    !isNonNegativeSafeInt(bestStreak) ||
    !isNonNegativeSafeInt(bestScore)
  ) {
    return null;
  }

  if (wins > gamesPlayed || currentStreak > bestStreak || bestStreak > wins) {
    return null;
  }

  const rarestName =
    obj["rarestName"] === null || obj["rarestName"] === undefined
      ? null
      : sanitizeSoloRarestName(obj["rarestName"]);

  const rawUpdatedAt = obj["updatedAt"];
  const updatedAt = isNonNegativeSafeInt(rawUpdatedAt) ? rawUpdatedAt : 0;

  return {
    version: 1,
    gamesPlayed,
    wins,
    currentStreak,
    bestStreak,
    bestScore,
    rarestName,
    updatedAt,
  };
}

/**
 * Loads validated solo career statistics from `localStorage` for `country`, returning `null` if
 * absent, malformed, or unavailable (e.g. private browsing).
 * For `IL`, automatically migrates legacy unscoped `namesis_solo_career_stats_v1` into the
 * `IL` namespace on first read.
 */
export function loadSoloCareerStats(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): SoloCareerStats | null {
  const local = getBrowserStorage("localStorage");
  const scopedKey = getSoloCareerStatsStorageKey(country);
  const raw = readStorageItem(local, scopedKey);
  if (raw !== null) {
    return parseSoloCareerStats(raw);
  }

  if (country === DEFAULT_COUNTRY_CODE) {
    const legacyRaw = readStorageItem(local, SOLO_CAREER_STATS_STORAGE_KEY);
    if (legacyRaw !== null) {
      const migrated = parseSoloCareerStats(legacyRaw);
      if (migrated) {
        writeStorageItem(local, scopedKey, JSON.stringify(migrated));
        removeStorageItem(local, SOLO_CAREER_STATS_STORAGE_KEY);
        return migrated;
      }
      return null;
    }
  }

  return null;
}
