/**
 * Client-local evaluation for spectator / mid-round shadow guesses.
 *
 * Evaluates a saved shadow guess against the official `room.roundResults[round]`
 * without mutating any room state, player scores, streaks, or leaderboard standings.
 */

import {
  type ConstraintId,
  type CountryCode,
  DEFAULT_COUNTRY_CODE,
  type LookupSource,
  type RarityTier,
  type RoundResult,
} from "@/types";
import { type CountryCalibrationInput, getCountryCalibration } from "./calibration";
import { matchesConstraint } from "./constraints";
import type { NameDatabase } from "./database";
import { getCountryNormalizer } from "./normalize";
import { computeRarityPct, getRarityTier } from "./scoring";

const SHADOW_RANK_BASE_POINTS: readonly [number, number, number, number] = [100, 70, 50, 25];
const SHADOW_REMOTE_TIMEOUT_MS = 1200;

function basePointsForHypotheticalRank(rank: number): number {
  if (rank === 1) return SHADOW_RANK_BASE_POINTS[0];
  if (rank === 2) return SHADOW_RANK_BASE_POINTS[1];
  if (rank === 3) return SHADOW_RANK_BASE_POINTS[2];
  return SHADOW_RANK_BASE_POINTS[3];
}

export type ShadowGuessStatus = "valid" | "duplicate" | "invalid_constraint" | "not_found";

export interface ShadowGuessEvaluation {
  submittedName: string;
  canonicalName: string;
  count: number;
  status: ShadowGuessStatus;
  /** Nicknames of active players who picked the same canonical name when `status === "duplicate"`. */
  duplicateWithNicknames: string[];
  /** Hypothetical competition rank (1-based) if the user had played, or `null` when not valid. */
  hypotheticalRank: number | null;
  basePoints: number;
  rarityBonus: number;
  multiplier: 1 | 2;
  points: number;
  rarityTier: RarityTier | null;
  rarityPct: number;
  source: LookupSource;
}

export interface EvaluateShadowGuessOptions {
  /** Skip remote `data.gov.il` fallback lookup (always skipped for non-IL or offline). */
  skipNetwork?: boolean;
  /** Timeout in ms for optional remote fallback lookup (default: 1200ms). */
  timeoutMs?: number;
  /** Round score multiplier (defaults to 1; 2 for Final Round 2×). */
  multiplier?: 1 | 2;
}

/**
 * Evaluates a local shadow guess against `roundResults` using the same normalization,
 * constraint, duplicate-key, rarity, and competition-ranking rules as `scoreRound`.
 *
 * Guarantees:
 * - Never mutates `roundResults`.
 * - Uses synchronous `db.lookup` first and checks `matchesConstraint` before any remote fallback.
 * - Skips remote lookup if offline or when `skipNetwork` is true.
 */
export async function evaluateShadowGuess(
  rawInput: string,
  constraintId: ConstraintId,
  roundResults: readonly RoundResult[],
  db: NameDatabase,
  calibration?: CountryCalibrationInput,
  options?: EvaluateShadowGuessOptions,
): Promise<ShadowGuessEvaluation> {
  const multiplier: 1 | 2 = options?.multiplier === 2 ? 2 : 1;
  const cal = getCountryCalibration(calibration ?? db.country ?? DEFAULT_COUNTRY_CODE);
  const activeCountry: CountryCode = cal.country;
  const normalizer = getCountryNormalizer(activeCountry);
  const rawName = rawInput.trim();

  if (!rawName) {
    return {
      submittedName: "",
      canonicalName: "",
      count: 0,
      status: "not_found",
      duplicateWithNicknames: [],
      hypotheticalRank: null,
      basePoints: 0,
      rarityBonus: 0,
      multiplier,
      points: 0,
      rarityTier: null,
      rarityPct: 0,
      source: "none",
    };
  }

  const norm = normalizer.normalize(rawName);
  if (!normalizer.isValid(rawInput)) {
    return {
      submittedName: rawName,
      canonicalName: norm,
      count: 0,
      status: "not_found",
      duplicateWithNicknames: [],
      hypotheticalRank: null,
      basePoints: 0,
      rarityBonus: 0,
      multiplier,
      points: 0,
      rarityTier: null,
      rarityPct: 0,
      source: "none",
    };
  }

  // 1. Synchronous local lookup first
  const localLookup = db.lookup(norm);
  const candidateForConstraint = localLookup.found ? localLookup.canonical : norm;

  // 2. Check constraint before any network fallback
  if (!matchesConstraint(candidateForConstraint, constraintId, activeCountry)) {
    const hasCount = localLookup.found && localLookup.count >= 1;
    return {
      submittedName: rawName,
      canonicalName: candidateForConstraint,
      count: hasCount ? localLookup.count : 0,
      status: "invalid_constraint",
      duplicateWithNicknames: [],
      hypotheticalRank: null,
      basePoints: 0,
      rarityBonus: 0,
      multiplier,
      points: 0,
      rarityTier: hasCount ? getRarityTier(localLookup.count, cal) : null,
      rarityPct: hasCount ? computeRarityPct(localLookup.count, cal) : 0,
      source: localLookup.source,
    };
  }

  // 3. Optional non-blocking remote fallback only on local miss when online
  const isOffline = typeof navigator !== "undefined" && navigator.onLine === false;
  const shouldSkipNetwork = Boolean(options?.skipNetwork) || isOffline;
  const finalLookup = localLookup.found
    ? localLookup
    : shouldSkipNetwork
      ? localLookup
      : await db.lookupWithFallback(norm, {
          timeoutMs: options?.timeoutMs ?? SHADOW_REMOTE_TIMEOUT_MS,
          skipNetwork: false,
        });

  if (!finalLookup.found || finalLookup.count < 1) {
    return {
      submittedName: rawName,
      canonicalName: finalLookup.canonical || norm,
      count: 0,
      status: "not_found",
      duplicateWithNicknames: [],
      hypotheticalRank: null,
      basePoints: 0,
      rarityBonus: 0,
      multiplier,
      points: 0,
      rarityTier: null,
      rarityPct: 0,
      source: "none",
    };
  }

  // Re-verify constraint against canonical form returned from remote API
  if (!matchesConstraint(finalLookup.canonical, constraintId, activeCountry)) {
    return {
      submittedName: rawName,
      canonicalName: finalLookup.canonical,
      count: finalLookup.count,
      status: "invalid_constraint",
      duplicateWithNicknames: [],
      hypotheticalRank: null,
      basePoints: 0,
      rarityBonus: 0,
      multiplier,
      points: 0,
      rarityTier: getRarityTier(finalLookup.count, cal),
      rarityPct: computeRarityPct(finalLookup.count, cal),
      source: finalLookup.source,
    };
  }

  const rarityTier = getRarityTier(finalLookup.count, cal);
  const rarityPct = computeRarityPct(finalLookup.count, cal);

  // 4. Duplicate collision check against active players' valid or already-duplicated picks
  const shadowDedupeKey = normalizer.toDedupeKey(finalLookup.canonical);
  const duplicateWithNicknames: string[] = [];
  for (const res of roundResults) {
    if (res.status !== "valid" && res.status !== "duplicate") continue;
    const activeName = (res.canonicalName || res.submittedName).trim();
    if (!activeName) continue;
    if (normalizer.toDedupeKey(activeName) === shadowDedupeKey) {
      duplicateWithNicknames.push(res.nickname);
    }
  }

  if (duplicateWithNicknames.length > 0) {
    return {
      submittedName: rawName,
      canonicalName: finalLookup.canonical,
      count: finalLookup.count,
      status: "duplicate",
      duplicateWithNicknames,
      hypotheticalRank: null,
      basePoints: 0,
      rarityBonus: 0,
      multiplier,
      points: 0,
      rarityTier,
      rarityPct,
      source: finalLookup.source,
    };
  }

  // 5. Hypothetical standard competition ranking (1, 1, 3, 4) against valid active entries
  let strictlyRarerActiveCount = 0;
  for (const res of roundResults) {
    if (res.status === "valid" && res.count > 0 && res.count < finalLookup.count) {
      strictlyRarerActiveCount += 1;
    }
  }
  const hypotheticalRank = strictlyRarerActiveCount + 1;
  const basePoints = basePointsForHypotheticalRank(hypotheticalRank);
  const rarityBonus =
    finalLookup.count > 0 && finalLookup.count < cal.ultraRareThreshold
      ? cal.ultraRareBonusPoints
      : 0;

  return {
    submittedName: rawName,
    canonicalName: finalLookup.canonical,
    count: finalLookup.count,
    status: "valid",
    duplicateWithNicknames: [],
    hypotheticalRank,
    basePoints,
    rarityBonus,
    multiplier,
    points: (basePoints + rarityBonus) * multiplier,
    rarityTier,
    rarityPct,
    source: finalLookup.source,
  };
}
