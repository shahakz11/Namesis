/**
 * Daily Challenge history, streaks, caching, pruning, and country-scoped
 * loading with legacy IL migration.
 */

import { getPreviousDateKey, isValidDailyDateKey } from "@/engine/dailyDate";
import type { DailyRoundOutcome } from "@/engine/dailyRarity";
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/bootBridge";
import {
  type ConstraintId,
  type CountryCode,
  type DailyRoundDetail,
  DEFAULT_COUNTRY_CODE,
  getOwnRecordValue,
  isUnsafePropertyKey,
  type SubmissionStatus,
} from "@/types";
import { DAILY_CHALLENGE_STORAGE_KEY, getDailyChallengeStorageKey } from "../storageKeys";
import {
  getBrowserStorage,
  isNonNegativeSafeInt,
  readStorageItem,
  removeStorageItem,
  writeStorageItem,
} from "./core";

export const VALID_DAILY_OUTCOMES: ReadonlySet<string> = new Set<DailyRoundOutcome>([
  "legendary",
  "very_rare",
  "rare",
  "familiar",
  "mainstream",
  "miss",
]);

const VALID_SUBMISSION_STATUSES: ReadonlySet<string> = new Set<SubmissionStatus>([
  "valid",
  "duplicate",
  "invalid_constraint",
  "not_found",
  "no_submission",
]);

const MAX_DAILY_ROUND_NAME_LENGTH = 64;
export const MAX_DAILY_CONSTRAINT_ID_LENGTH = 64;

export const MAX_DAILY_HISTORY_ENTRIES = 3650;

export interface DailyChallengeResult {
  dateKey: string;
  puzzleNumber: number;
  score: number;
  rank: number;
  rounds: DailyRoundOutcome[];
  roundDetails?: DailyRoundDetail[];
  completedAt: number;
}

export interface DailyChallengeStorage {
  version: 1;
  currentStreak: number;
  bestStreak: number;
  lastCompletedDateKey: string | null;
  history: Record<string, DailyChallengeResult>;
  updatedAt: number;
}

export interface DailyChallengeRecordInput {
  dateKey: string;
  puzzleNumber: number;
  score: number;
  rank: number;
  rounds: readonly DailyRoundOutcome[];
  roundDetails?: readonly DailyRoundDetail[];
}

export interface DailyChallengeRecordOutput {
  state: DailyChallengeStorage;
  result: DailyChallengeResult;
  alreadyCompleted: boolean;
}

export function createEmptyDailyChallengeStorage(now: number = Date.now()): DailyChallengeStorage {
  return {
    version: 1,
    currentStreak: 0,
    bestStreak: 0,
    lastCompletedDateKey: null,
    history: {},
    updatedAt: Number.isFinite(now) && now >= 0 ? Math.floor(now) : Date.now(),
  };
}

export function sanitizeDailyRoundOutcome(value: unknown): DailyRoundOutcome {
  if (typeof value === "string" && VALID_DAILY_OUTCOMES.has(value)) {
    return value as DailyRoundOutcome;
  }
  return "miss";
}

function sanitizeDailyRoundDetail(raw: unknown): DailyRoundDetail | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const constraintRaw = obj["constraintId"];
  const submittedRaw = obj["submittedName"];
  const canonicalRaw = obj["canonicalName"];
  const count = obj["count"];
  const statusRaw = obj["status"];
  const points = obj["points"];
  const outcomeRaw = obj["outcome"];

  if (typeof constraintRaw !== "string") return null;
  const constraintId = constraintRaw.trim();
  if (
    constraintId.length === 0 ||
    constraintId.length > MAX_DAILY_CONSTRAINT_ID_LENGTH ||
    isUnsafePropertyKey(constraintId)
  ) {
    return null;
  }

  if (typeof submittedRaw !== "string" || typeof canonicalRaw !== "string") return null;
  const submittedName = submittedRaw.trim().slice(0, MAX_DAILY_ROUND_NAME_LENGTH);
  const canonicalName = canonicalRaw.trim().slice(0, MAX_DAILY_ROUND_NAME_LENGTH);

  if (!isNonNegativeSafeInt(count)) return null;
  if (typeof statusRaw !== "string" || !VALID_SUBMISSION_STATUSES.has(statusRaw)) return null;
  if (!isNonNegativeSafeInt(points)) return null;
  if (typeof outcomeRaw !== "string" || !VALID_DAILY_OUTCOMES.has(outcomeRaw)) return null;

  return {
    constraintId: constraintId as ConstraintId,
    submittedName,
    canonicalName,
    count,
    status: statusRaw as SubmissionStatus,
    points,
    outcome: outcomeRaw as DailyRoundOutcome,
  };
}

export function sanitizeDailyRoundDetails(
  raw: unknown,
  expectedLength?: number,
): DailyRoundDetail[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 10) {
    return undefined;
  }
  if (expectedLength !== undefined && raw.length !== expectedLength) {
    return undefined;
  }
  const details: DailyRoundDetail[] = [];
  for (const item of raw) {
    const sanitized = sanitizeDailyRoundDetail(item);
    if (!sanitized) {
      return undefined;
    }
    details.push(sanitized);
  }
  return details;
}

interface DailyChallengeCacheEntry {
  raw: string;
  state: DailyChallengeStorage;
}

const dailyChallengeStateCache = new Map<string, DailyChallengeCacheEntry>();

function freezeDailyChallengeStorage(state: DailyChallengeStorage): DailyChallengeStorage {
  Object.freeze(state.history);
  return Object.freeze(state);
}

/**
 * Invalidates the in-memory parsed Daily Challenge cache entry for `scopedKey`.
 */
export function invalidateDailyChallengeStateCache(scopedKey: string): void {
  dailyChallengeStateCache.delete(scopedKey);
}

function sanitizeDailyChallengeResult(
  raw: unknown,
  expectedDateKey?: string,
): DailyChallengeResult | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const dateKey = obj["dateKey"];
  const puzzleNumber = obj["puzzleNumber"];
  const score = obj["score"];
  const rank = obj["rank"];
  const roundsRaw = obj["rounds"];
  const completedAt = obj["completedAt"];

  if (expectedDateKey !== undefined) {
    if (dateKey !== expectedDateKey) return null;
  } else if (!isValidDailyDateKey(dateKey)) {
    return null;
  }
  if (!isNonNegativeSafeInt(puzzleNumber) || puzzleNumber < 1) return null;
  if (!isNonNegativeSafeInt(score)) return null;
  if (!isNonNegativeSafeInt(rank) || rank < 1) return null;
  if (!Array.isArray(roundsRaw) || roundsRaw.length === 0 || roundsRaw.length > 10) return null;
  if (!isNonNegativeSafeInt(completedAt)) return null;

  const rounds: DailyRoundOutcome[] = [];
  for (let i = 0; i < roundsRaw.length; i++) {
    rounds.push(sanitizeDailyRoundOutcome(roundsRaw[i]));
  }
  const roundDetails = sanitizeDailyRoundDetails(obj["roundDetails"], rounds.length);

  return {
    dateKey: expectedDateKey ?? (dateKey as string),
    puzzleNumber,
    score,
    rank,
    rounds,
    ...(roundDetails ? { roundDetails } : {}),
    completedAt,
  };
}

export function pruneDailyHistory(
  history: Record<string, DailyChallengeResult>,
  maxEntries: number = MAX_DAILY_HISTORY_ENTRIES,
): Record<string, DailyChallengeResult> {
  const safeMax = Number.isFinite(maxEntries) ? Math.max(0, Math.floor(maxEntries)) : 0;
  const keys = Object.keys(history);
  if (keys.length <= safeMax) {
    return history;
  }
  if (safeMax === 0) {
    return {};
  }
  keys.sort();
  const keepKeys = keys.slice(keys.length - safeMax);
  const pruned: Record<string, DailyChallengeResult> = {};
  for (const key of keepKeys) {
    const entry = getOwnRecordValue(history, key);
    if (entry) {
      pruned[key] = entry;
    }
  }
  return pruned;
}

export function parseDailyChallengeStorage(raw: string): DailyChallengeStorage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    reportDiagnostic("network.storage", err, {
      level: "debug",
      failureStage: "parse_daily_challenge",
      errorKind: classifyErrorKind(err),
    });
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj["version"] !== 1) return null;

  const currentStreak = obj["currentStreak"];
  const bestStreak = obj["bestStreak"];
  const lastCompletedDateKey = obj["lastCompletedDateKey"];
  const updatedAt = obj["updatedAt"];
  const rawHistory = obj["history"];

  if (!isNonNegativeSafeInt(currentStreak)) return null;
  if (!isNonNegativeSafeInt(bestStreak)) return null;
  if (lastCompletedDateKey !== null && !isValidDailyDateKey(lastCompletedDateKey)) return null;
  if (!isNonNegativeSafeInt(updatedAt)) return null;
  if (!rawHistory || typeof rawHistory !== "object" || Array.isArray(rawHistory)) return null;

  const history: Record<string, DailyChallengeResult> = {};
  const rawHistoryObj = rawHistory as Record<string, unknown>;
  let historyCount = 0;
  for (const key in rawHistoryObj) {
    if (!Object.hasOwn(rawHistoryObj, key) || !isValidDailyDateKey(key)) continue;
    const sanitized = sanitizeDailyChallengeResult(rawHistoryObj[key], key);
    if (sanitized) {
      history[key] = sanitized;
      historyCount += 1;
    }
  }

  return {
    version: 1,
    currentStreak,
    bestStreak: Math.max(bestStreak, currentStreak),
    lastCompletedDateKey,
    history: historyCount > MAX_DAILY_HISTORY_ENTRIES ? pruneDailyHistory(history) : history,
    updatedAt,
  };
}

/**
 * Loads the persisted Daily Challenge state from `localStorage` for `country`, returning a fresh
 * empty record when absent or corrupt.
 * For `IL`, automatically migrates legacy unscoped `namesis_daily_challenge_v1` into the
 * `IL` namespace on first read.
 */
export function loadDailyChallengeState(
  now: number = Date.now(),
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): DailyChallengeStorage {
  const local = getBrowserStorage("localStorage");
  const scopedKey = getDailyChallengeStorageKey(country);
  const raw = readStorageItem(local, scopedKey);
  if (raw !== null) {
    const cached = dailyChallengeStateCache.get(scopedKey);
    if (cached && cached.raw === raw) {
      return cached.state;
    }
    const parsed = parseDailyChallengeStorage(raw);
    if (parsed) {
      const frozen = freezeDailyChallengeStorage(parsed);
      dailyChallengeStateCache.set(scopedKey, { raw, state: frozen });
      return frozen;
    }
    dailyChallengeStateCache.delete(scopedKey);
    return createEmptyDailyChallengeStorage(now);
  }

  dailyChallengeStateCache.delete(scopedKey);

  if (country === DEFAULT_COUNTRY_CODE) {
    const legacyRaw = readStorageItem(local, DAILY_CHALLENGE_STORAGE_KEY);
    if (legacyRaw !== null) {
      const migrated = parseDailyChallengeStorage(legacyRaw);
      if (migrated) {
        const serialized = JSON.stringify(migrated);
        const frozen = freezeDailyChallengeStorage(migrated);
        if (writeStorageItem(local, scopedKey, serialized)) {
          dailyChallengeStateCache.set(scopedKey, { raw: serialized, state: frozen });
        }
        removeStorageItem(local, DAILY_CHALLENGE_STORAGE_KEY);
        return frozen;
      }
      return createEmptyDailyChallengeStorage(now);
    }
  }

  return createEmptyDailyChallengeStorage(now);
}

/**
 * Returns the persisted completion result for `dateKey`, or `null` if not yet played.
 */
export function getDailyResultForDate(
  state: DailyChallengeStorage,
  dateKey: string,
): DailyChallengeResult | null {
  if (!isValidDailyDateKey(dateKey)) return null;
  return getOwnRecordValue(state.history, dateKey) ?? null;
}

/**
 * Computes the active daily streak as of `todayDateKey`:
 * - Keeps `currentStreak` if the user completed today OR yesterday (`getPreviousDateKey(todayDateKey)`).
 * - Resets to `0` if one or more calendar days were missed.
 */
export function getEffectiveDailyStreak(
  state: DailyChallengeStorage,
  todayDateKey: string,
): number {
  if (!state.lastCompletedDateKey || !isValidDailyDateKey(todayDateKey)) {
    return 0;
  }
  if (
    state.lastCompletedDateKey === todayDateKey ||
    state.lastCompletedDateKey === getPreviousDateKey(todayDateKey)
  ) {
    return state.currentStreak;
  }
  return 0;
}
