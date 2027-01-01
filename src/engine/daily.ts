/**
 * Deterministic client-side Daily Challenge engine.
 *
 * - Uses `Asia/Jerusalem` calendar dates (`YYYY-MM-DD`) via `Intl.DateTimeFormat`.
 * - Seeds a pure Mulberry32 PRNG from the date key so every player on the same
 *   Israeli calendar date gets the exact same 5 non-repeating constraints.
 * - Zero network requests, zero backend dependencies.
 */

import { type ConstraintId, type CountryCode, DEFAULT_COUNTRY_CODE } from "@/types";
import { selectNextConstraint } from "./constraints";
import { DAILY_ROUNDS_COUNT } from "./dailyDate";
import { createRoomState } from "./room";
import {
  createMulberry32,
  type GenerateSoloConstraintsOptions,
  generateSoloConstraintsWithSelector,
} from "./soloSeedFormat";

export { getDailyDateKey, getDailyPuzzleNumber } from "./dailyDate";

/**
 * Hashes a daily date key and country into an unsigned 32-bit integer seed (FNV-1a).
 * Preserves the legacy Israel hash (`namesis-daily:${dateKey}`) while scoping other
 * countries to `namesis-daily:${country}:${dateKey}`.
 */
export function hashDailySeed(
  dateKey: string,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): number {
  const input =
    country === DEFAULT_COUNTRY_CODE
      ? `namesis-daily:${dateKey}`
      : `namesis-daily:${country}:${dateKey}`;
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Creates a deterministic PRNG seeded from a `YYYY-MM-DD` date key and country.
 */
function createDailyRng(
  dateKey: string,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): () => number {
  return createMulberry32(hashDailySeed(dateKey, country));
}

/**
 * Generates the exact 5 deterministic, non-repeating round constraints for a given `YYYY-MM-DD` date key and country.
 * Round 1 is the classic warm-up (`none`), followed by 4 unique constraints chosen via `selectNextConstraint`.
 */
export function generateDailyConstraints(
  dateKey: string,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): readonly ConstraintId[] {
  const rng = createDailyRng(dateKey, country);
  const room = createRoomState("DAILY", {
    roundsCount: DAILY_ROUNDS_COUNT,
    constraintMode: "classic",
    country,
  });
  const sequence: ConstraintId[] = [];

  for (let roundNum = 1; roundNum <= DAILY_ROUNDS_COUNT; roundNum += 1) {
    const next = selectNextConstraint(room, roundNum, rng, country);
    sequence.push(next);
    if (next !== "none" && !room.usedConstraints.includes(next)) {
      room.usedConstraints = [...room.usedConstraints, next];
    }
  }

  return sequence;
}

/**
 * Generates a deterministic round constraint sequence for a seeded Solo match.
 * Two browsers with the same `(seed, country, roundsCount, constraintMode)` receive
 * identical round constraints in the exact same order.
 */
export function generateSoloConstraints(
  seed: string,
  options: GenerateSoloConstraintsOptions = {},
): readonly ConstraintId[] {
  return generateSoloConstraintsWithSelector(seed, options, selectNextConstraint, createRoomState);
}
