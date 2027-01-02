/**
 * Daily Challenge history, streaks, caching, pruning, and country-scoped
 * loading with legacy IL migration.
 */

import { getDailyDateKey, getPreviousDateKey, isValidDailyDateKey } from "@/engine/dailyDate";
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
export const MAX_STREAK_FREEZES = 2;
export const STREAK_FREEZE_EARN_DAYS = 7;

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
  streakFreezes: number;
  streakFreezeProgress: number;
  frozenDateKeys: string[];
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
    streakFreezes: 0,
    streakFreezeProgress: 0,
    frozenDateKeys: [],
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
  Object.freeze(state.frozenDateKeys);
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

  const rawF = obj["streakFreezes"];
  const streakFreezes = isNonNegativeSafeInt(rawF) ? Math.min(MAX_STREAK_FREEZES, rawF) : 0;
  const rawP = obj["streakFreezeProgress"];
  const streakFreezeProgress =
    streakFreezes < MAX_STREAK_FREEZES && isNonNegativeSafeInt(rawP)
      ? Math.min(STREAK_FREEZE_EARN_DAYS - 1, rawP)
      : 0;
  const rawFrozen = obj["frozenDateKeys"];
  const frozenDateKeys = Array.isArray(rawFrozen)
    ? [...new Set(rawFrozen.filter(isValidDailyDateKey))].sort().slice(-MAX_DAILY_HISTORY_ENTRIES)
    : [];

  return {
    version: 1,
    currentStreak,
    bestStreak: Math.max(bestStreak, currentStreak),
    lastCompletedDateKey,
    streakFreezes,
    streakFreezeProgress,
    frozenDateKeys,
    history: historyCount > MAX_DAILY_HISTORY_ENTRIES ? pruneDailyHistory(history) : history,
    updatedAt,
  };
}

/**
 * Automatically consumes 1 Streak Freeze if exactly one calendar day (`yesterday`) was missed
 * between `state.lastCompletedDateKey` and `todayDateKey`, recording `yesterday` in
 * `frozenDateKeys` without incrementing `currentStreak` or `bestStreak`.
 * Gaps of 2+ consecutive days do not consume freezes.
 */
export function applyAutomaticStreakFreeze(
  state: DailyChallengeStorage,
  todayDateKey: string,
): DailyChallengeStorage {
  if (
    !state.lastCompletedDateKey ||
    state.currentStreak <= 0 ||
    state.streakFreezes <= 0 ||
    !isValidDailyDateKey(todayDateKey)
  ) {
    return state;
  }
  const yesterday = getPreviousDateKey(todayDateKey);
  if (
    state.lastCompletedDateKey !== getPreviousDateKey(yesterday) ||
    state.frozenDateKeys.includes(yesterday)
  ) {
    return state;
  }
  return {
    ...state,
    streakFreezes: state.streakFreezes - 1,
    frozenDateKeys: [...state.frozenDateKeys, yesterday].sort().slice(-MAX_DAILY_HISTORY_ENTRIES),
  };
}

/**
 * Loads the persisted Daily Challenge state from `localStorage` for `country`, returning a fresh
 * empty record when absent or corrupt.
 * For `IL`, automatically migrates legacy unscoped `namesis_daily_challenge_v1` into the
 * `IL` namespace on first read, and automatically consumes a Streak Freeze when exactly one day
 * was missed.
 */
export function loadDailyChallengeState(
  now: number = Date.now(),
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): DailyChallengeStorage {
  const local = getBrowserStorage("localStorage");
  const scopedKey = getDailyChallengeStorageKey(country);
  const today = getDailyDateKey(now, country);

  const persist = (state: DailyChallengeStorage, raw: string | null): DailyChallengeStorage => {
    const next = applyAutomaticStreakFreeze(state, today);
    const frozen = freezeDailyChallengeStorage(next);
    const serialized = next !== state || raw === null ? JSON.stringify(next) : raw;
    if (serialized === raw || writeStorageItem(local, scopedKey, serialized)) {
      dailyChallengeStateCache.set(scopedKey, { raw: serialized, state: frozen });
    }
    return frozen;
  };

  const raw = readStorageItem(local, scopedKey);
  if (raw !== null) {
    const cached = dailyChallengeStateCache.get(scopedKey);
    if (cached?.raw === raw) {
      const next = applyAutomaticStreakFreeze(cached.state, today);
      return next === cached.state ? cached.state : persist(next, null);
    }
    const parsed = parseDailyChallengeStorage(raw);
    if (parsed) return persist(parsed, raw);
  } else if (country === DEFAULT_COUNTRY_CODE) {
    const legacyRaw = readStorageItem(local, DAILY_CHALLENGE_STORAGE_KEY);
    const migrated = legacyRaw !== null ? parseDailyChallengeStorage(legacyRaw) : null;
    if (migrated) {
      const result = persist(migrated, null);
      removeStorageItem(local, DAILY_CHALLENGE_STORAGE_KEY);
      return result;
    }
  }
  dailyChallengeStateCache.delete(scopedKey);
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
 * - Keeps `currentStreak` if exactly one calendar day (`yesterday`) was missed and either `yesterday`
 *   is already recorded in `frozenDateKeys` or at least 1 Streak Freeze is available to protect it.
 * - Resets to `0` if two or more consecutive calendar days were missed, or if one day was missed
 *   without freeze protection.
 */
export function getEffectiveDailyStreak(
  state: DailyChallengeStorage,
  todayDateKey: string,
): number {
  if (!state.lastCompletedDateKey || !isValidDailyDateKey(todayDateKey)) {
    return 0;
  }
  const yesterday = getPreviousDateKey(todayDateKey);
  if (
    state.lastCompletedDateKey === todayDateKey ||
    state.lastCompletedDateKey === yesterday ||
    (state.lastCompletedDateKey === getPreviousDateKey(yesterday) &&
      state.currentStreak > 0 &&
      (state.frozenDateKeys.includes(yesterday) || state.streakFreezes > 0))
  ) {
    return state.currentStreak;
  }
  return 0;
}
