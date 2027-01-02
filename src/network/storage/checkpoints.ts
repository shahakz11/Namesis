/**
 * Country-scoped Solo & Daily mid-game checkpoint parsing, loading, migration,
 * and clearing (isolated from multiplayer Host Session storage).
 */

import { DAILY_ROUNDS_COUNT, getDailyDateKey, isValidDailyDateKey } from "@/engine/dailyDate";
import type { DailyRoundOutcome } from "@/engine/dailyRarity";
import type { SoloChallengeConstraintMode } from "@/engine/soloSeedFormat";
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/bootBridge";
import {
  type ConstraintId,
  type CountryCode,
  type DailyChallengeDeepLink,
  DEFAULT_COUNTRY_CODE,
  type GameCountry,
  getOwnRecordValue,
  isUnsafePropertyKey,
  isValidGameCountry,
  type RoomState,
  resolveGameCountry,
  type SoloChallengeDeepLink,
} from "@/types";
import { isValidRoomState } from "@/typesValidators";
import {
  getDailyCheckpointStorageKey,
  getSoloCheckpointStorageKey,
  SOLO_CHECKPOINT_STORAGE_KEY,
  SOLO_DAILY_CHECKPOINT_TTL_MS,
} from "../storageKeys";
import {
  getBrowserStorage,
  isNonNegativeSafeInt,
  readStorageItem,
  removeStorageItem,
  writeStorageItem,
} from "./core";
import {
  getDailyResultForDate,
  loadDailyChallengeState,
  MAX_DAILY_CONSTRAINT_ID_LENGTH,
  VALID_DAILY_OUTCOMES,
} from "./dailyHistory";

type SoloDailyCheckpointKind = "solo" | "daily";

interface DailyCheckpointMeta {
  dateKey: string;
  puzzleNumber: number;
  country: GameCountry;
  constraints: ConstraintId[];
  isArchive: boolean;
  challenger?: DailyChallengeDeepLink | null;
}

interface SoloCheckpointMeta {
  seed: string;
  country: GameCountry;
  roundsCount: 3 | 5 | 7;
  constraintMode: SoloChallengeConstraintMode;
  constraints: ConstraintId[];
  challenger?: SoloChallengeDeepLink | null;
}

export interface SavedSoloDailyCheckpoint {
  version: 1;
  kind: SoloDailyCheckpointKind;
  country: GameCountry;
  hostNickname: string;
  localPlayerId: string;
  room: RoomState;
  roundRemainingMs: number;
  completedRoundOutcomes: DailyRoundOutcome[];
  dailyChallenge?: DailyCheckpointMeta;
  soloChallenge?: SoloCheckpointMeta;
  savedAt: number;
}

const ACTIVE_CHECKPOINT_PHASES: ReadonlySet<string> = new Set([
  "countdown",
  "input",
  "finalizing",
  "results",
]);

const MAX_CHECKPOINT_REMAINING_MS = 10 * 60 * 1000;

function sanitizeCheckpointChallenger(
  raw: unknown,
  expectedCountry: GameCountry,
): DailyChallengeDeepLink | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (!isValidDailyDateKey(obj["dateKey"])) return null;
  if (!isValidGameCountry(obj["country"]) || obj["country"] !== expectedCountry) return null;
  const targetScore = obj["targetScore"];
  if (!isNonNegativeSafeInt(targetScore) || targetScore > 10_000) return null;

  const result: DailyChallengeDeepLink = {
    dateKey: obj["dateKey"],
    country: obj["country"],
    targetScore,
  };
  if (typeof obj["challengerName"] === "string") {
    const cleanName = obj["challengerName"].trim().slice(0, 18);
    if (cleanName.length > 0) {
      result.challengerName = cleanName;
    }
  }
  return result;
}

function sanitizeDailyCheckpointMeta(
  raw: unknown,
  expectedCountry: GameCountry,
  savedAt: number,
): DailyCheckpointMeta | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const dateKey = obj["dateKey"];
  const puzzleNumber = obj["puzzleNumber"];
  const country = obj["country"];
  const rawConstraints = obj["constraints"];

  if (!isValidDailyDateKey(dateKey)) return null;
  if (!isNonNegativeSafeInt(puzzleNumber) || puzzleNumber < 1) return null;
  if (!isValidGameCountry(country) || country !== expectedCountry) return null;
  if (!Array.isArray(rawConstraints) || rawConstraints.length !== DAILY_ROUNDS_COUNT) return null;

  const constraints: ConstraintId[] = [];
  for (const item of rawConstraints) {
    if (typeof item !== "string") return null;
    const trimmed = item.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > MAX_DAILY_CONSTRAINT_ID_LENGTH ||
      isUnsafePropertyKey(trimmed)
    ) {
      return null;
    }
    constraints.push(trimmed as ConstraintId);
  }

  const isArchive =
    typeof obj["isArchive"] === "boolean"
      ? obj["isArchive"]
      : dateKey !== getDailyDateKey(new Date(savedAt), country);
  const challenger = sanitizeCheckpointChallenger(obj["challenger"], country);

  return {
    dateKey,
    puzzleNumber,
    country,
    constraints,
    isArchive,
    ...(challenger ? { challenger } : {}),
  };
}

/**
 * Validates and sanitizes an in-memory Solo or Daily mid-game checkpoint object.
 * Returns `null` when malformed, invalid, expired, or rolled over past midnight.
 */
export function validateSoloDailyCheckpoint(
  raw: unknown,
  expectedKind: SoloDailyCheckpointKind,
  options?: {
    country?: GameCountry;
    now?: number;
    maxAgeMs?: number;
  },
): SavedSoloDailyCheckpoint | null {
  const now = options?.now ?? Date.now();
  const maxAgeMs = options?.maxAgeMs ?? SOLO_DAILY_CHECKPOINT_TTL_MS;

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (obj["version"] !== 1 || obj["kind"] !== expectedKind) {
    return null;
  }

  const country = obj["country"];
  if (!isValidGameCountry(country)) {
    return null;
  }
  if (options?.country && country !== options.country) {
    return null;
  }

  const savedAt = obj["savedAt"];
  if (typeof savedAt !== "number" || !Number.isFinite(savedAt) || savedAt < 0) {
    return null;
  }
  if (now - savedAt > maxAgeMs) {
    return null;
  }

  const localPlayerId = typeof obj["localPlayerId"] === "string" ? obj["localPlayerId"].trim() : "";
  if (localPlayerId.length < 2 || localPlayerId.length > 64) {
    return null;
  }

  const hostNickname =
    typeof obj["hostNickname"] === "string" ? obj["hostNickname"].trim().slice(0, 24) : "";

  const candidateRoom = obj["room"];
  if (!isValidRoomState(candidateRoom)) {
    return null;
  }
  if (!ACTIVE_CHECKPOINT_PHASES.has(candidateRoom.phase)) {
    return null;
  }
  if (resolveGameCountry(candidateRoom.settings.country) !== country) {
    return null;
  }
  if (!getOwnRecordValue(candidateRoom.players, localPlayerId)) {
    return null;
  }

  const rawRemaining = obj["roundRemainingMs"];
  if (
    typeof rawRemaining !== "number" ||
    !Number.isFinite(rawRemaining) ||
    rawRemaining < 0 ||
    rawRemaining > MAX_CHECKPOINT_REMAINING_MS
  ) {
    return null;
  }
  const roundRemainingMs = Math.round(rawRemaining);

  const rawOutcomes = obj["completedRoundOutcomes"];
  if (!Array.isArray(rawOutcomes) || rawOutcomes.length > candidateRoom.settings.roundsCount) {
    return null;
  }
  const completedRoundOutcomes: DailyRoundOutcome[] = [];
  for (const outcome of rawOutcomes) {
    if (typeof outcome !== "string" || !VALID_DAILY_OUTCOMES.has(outcome)) {
      return null;
    }
    completedRoundOutcomes.push(outcome as DailyRoundOutcome);
  }

  if (expectedKind === "daily") {
    const dailyChallenge = sanitizeDailyCheckpointMeta(obj["dailyChallenge"], country, savedAt);
    if (!dailyChallenge) {
      return null;
    }
    if (!dailyChallenge.isArchive) {
      const todayDateKey = getDailyDateKey(new Date(now), country);
      if (dailyChallenge.dateKey !== todayDateKey) {
        return null;
      }
    }
    return {
      version: 1,
      kind: "daily",
      country,
      hostNickname,
      localPlayerId,
      room: candidateRoom,
      roundRemainingMs,
      completedRoundOutcomes,
      dailyChallenge,
      savedAt: Math.floor(savedAt),
    };
  }

  if (obj["dailyChallenge"] !== undefined && obj["dailyChallenge"] !== null) {
    return null;
  }

  const rawSolo = obj["soloChallenge"];
  const soloChallenge =
    rawSolo && typeof rawSolo === "object" && !Array.isArray(rawSolo)
      ? (rawSolo as SoloCheckpointMeta)
      : null;

  return {
    version: 1,
    kind: "solo",
    country,
    hostNickname,
    localPlayerId,
    room: candidateRoom,
    roundRemainingMs,
    completedRoundOutcomes,
    ...(soloChallenge ? { soloChallenge } : {}),
    savedAt: Math.floor(savedAt),
  };
}

/**
 * Validates and sanitizes a serialized Solo or Daily mid-game checkpoint string.
 * Returns `null` when malformed, invalid, expired, or rolled over past midnight.
 */
export function parseSoloDailyCheckpoint(
  raw: string,
  expectedKind: SoloDailyCheckpointKind,
  options?: {
    country?: GameCountry;
    now?: number;
    maxAgeMs?: number;
  },
): SavedSoloDailyCheckpoint | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    reportDiagnostic("network.storage", err, {
      level: "debug",
      failureStage: "parse_solo_daily_checkpoint",
      errorKind: classifyErrorKind(err),
    });
    return null;
  }

  return validateSoloDailyCheckpoint(parsed, expectedKind, options);
}

/**
 * Loads the persisted country-scoped mid-game Solo checkpoint from `localStorage`.
 * Performs a one-time fallback read & migration from the legacy global `SOLO_CHECKPOINT_STORAGE_KEY`
 * using its saved `country` field, and silently prunes corrupted, invalid, or expired (> 24h) checkpoints.
 */
export function loadSoloCheckpoint(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  now: number = Date.now(),
  maxAgeMs: number = SOLO_DAILY_CHECKPOINT_TTL_MS,
): SavedSoloDailyCheckpoint | null {
  if (!isValidGameCountry(country)) {
    return null;
  }
  const local = getBrowserStorage("localStorage");
  const key = getSoloCheckpointStorageKey(country);
  const raw = readStorageItem(local, key);
  if (raw !== null) {
    const parsed = parseSoloDailyCheckpoint(raw, "solo", { country, now, maxAgeMs });
    if (!parsed) {
      removeStorageItem(local, key);
      return null;
    }
    return parsed;
  }

  // One-time fallback read & migration from legacy global SOLO_CHECKPOINT_STORAGE_KEY
  const rawLegacy = readStorageItem(local, SOLO_CHECKPOINT_STORAGE_KEY);
  if (rawLegacy !== null) {
    const parsedLegacy = parseSoloDailyCheckpoint(rawLegacy, "solo", { now, maxAgeMs });
    if (!parsedLegacy) {
      removeStorageItem(local, SOLO_CHECKPOINT_STORAGE_KEY);
      return null;
    }
    const migratedKey = getSoloCheckpointStorageKey(parsedLegacy.country);
    if (readStorageItem(local, migratedKey) === null) {
      writeStorageItem(local, migratedKey, JSON.stringify(parsedLegacy));
    }
    removeStorageItem(local, SOLO_CHECKPOINT_STORAGE_KEY);
    return parsedLegacy.country === country ? parsedLegacy : null;
  }

  return null;
}

/**
 * Clears any persisted country-scoped mid-game Solo checkpoint from `localStorage`.
 */
export function clearSoloCheckpoint(country: CountryCode = DEFAULT_COUNTRY_CODE): void {
  if (!isValidGameCountry(country)) {
    return;
  }
  const local = getBrowserStorage("localStorage");
  removeStorageItem(local, getSoloCheckpointStorageKey(country));
  const rawLegacy = readStorageItem(local, SOLO_CHECKPOINT_STORAGE_KEY);
  if (rawLegacy !== null) {
    const parsedLegacy = parseSoloDailyCheckpoint(rawLegacy, "solo");
    if (!parsedLegacy || parsedLegacy.country === country) {
      removeStorageItem(local, SOLO_CHECKPOINT_STORAGE_KEY);
    }
  }
}

/**
 * Loads the persisted country-scoped mid-game Daily Challenge checkpoint from `localStorage`.
 * Silently prunes corrupted, invalid, already-completed, expired (> 24h), or midnight-rolled-over checkpoints.
 */
export function loadDailyCheckpoint(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  now: number = Date.now(),
  maxAgeMs: number = SOLO_DAILY_CHECKPOINT_TTL_MS,
): SavedSoloDailyCheckpoint | null {
  if (!isValidGameCountry(country)) {
    return null;
  }
  const local = getBrowserStorage("localStorage");
  const key = getDailyCheckpointStorageKey(country);
  const raw = readStorageItem(local, key);
  if (raw === null) return null;

  const parsed = parseSoloDailyCheckpoint(raw, "daily", { country, now, maxAgeMs });
  if (!parsed?.dailyChallenge) {
    clearDailyCheckpoint(country);
    return null;
  }

  const completedState = loadDailyChallengeState(now, country);
  if (getDailyResultForDate(completedState, parsed.dailyChallenge.dateKey)) {
    clearDailyCheckpoint(country);
    return null;
  }

  return parsed;
}

/**
 * Clears any persisted country-scoped mid-game Daily Challenge checkpoint from `localStorage`.
 */
export function clearDailyCheckpoint(country: CountryCode = DEFAULT_COUNTRY_CODE): void {
  if (!isValidGameCountry(country)) {
    return;
  }
  removeStorageItem(getBrowserStorage("localStorage"), getDailyCheckpointStorageKey(country));
}
