/**
 * Lightweight Solo Challenge seed formatting, generation, and validation helpers.
 *
 * Kept free of heavy engine/constraint/database imports so URL parsing in the
 * initial entry bundle stays within strict bundle-split budgets.
 */

import {
  type ConstraintId,
  type ConstraintMode,
  type CountryCode,
  DEFAULT_COUNTRY_CODE,
  type RoomState,
  type RoundsCount,
  type SoloChallengeConstraintMode,
} from "@/types";

const SOLO_SEED_LENGTH = 6;

/** Unambiguous uppercase alphanumeric alphabet (excludes 0/O and 1/I/L). */
const SOLO_SEED_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const STRICT_SOLO_SEED_PATTERN = /^[A-Za-z0-9]{4,12}$/;

export type { SoloChallengeConstraintMode };

export function isValidSoloChallengeConstraintMode(
  value: unknown,
): value is SoloChallengeConstraintMode {
  return value === "classic" || value === "spicy" || value === "none";
}

/**
 * Normalizes a raw Solo seed candidate to trimmed uppercase, returning `null`
 * if it does not match strict alphanumeric length bounds (`4..12`).
 */
export function normalizeSoloSeed(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!STRICT_SOLO_SEED_PATTERN.test(trimmed)) {
    return null;
  }
  return trimmed.toUpperCase();
}

/**
 * Generates a fresh 6-character uppercase alphanumeric seed (e.g. `K7M4P2`)
 * using Web Crypto when available, falling back to `Math.random`.
 */
export function generateSoloSeed(rng?: () => number): string {
  const alphabetLen = SOLO_SEED_ALPHABET.length;
  if (!rng && typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(SOLO_SEED_LENGTH);
    crypto.getRandomValues(bytes);
    let out = "";
    for (let i = 0; i < SOLO_SEED_LENGTH; i += 1) {
      out += SOLO_SEED_ALPHABET[(bytes[i] ?? 0) % alphabetLen];
    }
    return out;
  }
  const nextRand = rng ?? Math.random;
  let out = "";
  for (let i = 0; i < SOLO_SEED_LENGTH; i += 1) {
    const idx = Math.floor(Math.max(0, Math.min(0.9999999, nextRand())) * alphabetLen);
    out += SOLO_SEED_ALPHABET[idx];
  }
  return out;
}

/**
 * Pure client-side Mulberry32 PRNG returning deterministic floats in `[0, 1)`.
 */
export function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashSoloSeed(
  seed: string,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  roundsCount: RoundsCount = 5,
  constraintMode: ConstraintMode = "classic",
): number {
  const normalizedSeed =
    normalizeSoloSeed(seed) ??
    String(seed || "")
      .trim()
      .toUpperCase();
  const input = `namesis-solo:${normalizedSeed}:${country}:${roundsCount}:${constraintMode}`;
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export interface GenerateSoloConstraintsOptions {
  country?: CountryCode;
  roundsCount?: RoundsCount;
  constraintMode?: ConstraintMode;
  customConstraintId?: ConstraintId;
  customConstraintPool?: readonly ConstraintId[];
}

export function generateSoloConstraintsWithSelector(
  seed: string,
  options: GenerateSoloConstraintsOptions,
  selectNextConstraintFn: (
    room: RoomState,
    roundNumber: number,
    rng: () => number,
    country: CountryCode,
  ) => ConstraintId,
  createRoomFn: (
    code: string,
    settings: {
      roundsCount: RoundsCount;
      constraintMode: ConstraintMode;
      country: CountryCode;
      customConstraintId?: ConstraintId;
      customConstraintPool?: ConstraintId[];
    },
  ) => RoomState,
): readonly ConstraintId[] {
  const country = options.country ?? DEFAULT_COUNTRY_CODE;
  const roundsCount = options.roundsCount ?? 5;
  const constraintMode = options.constraintMode ?? "classic";
  const rng = createMulberry32(hashSoloSeed(seed, country, roundsCount, constraintMode));
  const room = createRoomFn("SOLO", {
    roundsCount,
    constraintMode,
    country,
    ...(options.customConstraintId ? { customConstraintId: options.customConstraintId } : {}),
    ...(options.customConstraintPool
      ? { customConstraintPool: [...options.customConstraintPool] }
      : {}),
  });
  const sequence: ConstraintId[] = [];
  for (let roundNum = 1; roundNum <= roundsCount; roundNum += 1) {
    const next = selectNextConstraintFn(room, roundNum, rng, country);
    sequence.push(next);
    if (next !== "none" && !room.usedConstraints.includes(next)) {
      room.usedConstraints = [...room.usedConstraints, next];
    }
  }
  return sequence;
}
