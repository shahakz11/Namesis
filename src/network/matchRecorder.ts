/**
 * Deferred solo & daily match result persistence helpers.
 *
 * Kept separate from `storage.ts` so landing-page consumers that only read
 * saved stats do not pull match-recording logic into the initial JS bundle.
 */

import { getDailyDateKey, getPreviousDateKey, validateDailyDateKey } from "@/engine/dailyDate";
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/bootBridge";
import { type CountryCode, DEFAULT_COUNTRY_CODE, type RoomState, type RoundResult } from "@/types";
import { isValidRoomCode, isValidRoomState, sanitizeRoomCode } from "@/typesValidators";
import {
  parseSoloDailyCheckpoint,
  type SavedSoloDailyCheckpoint,
  validateSoloDailyCheckpoint,
} from "./storage/checkpoints";
import {
  getBrowserStorage,
  readStorageItem,
  removeStorageItem,
  writeStorageItem,
} from "./storage/core";
import {
  applyAutomaticStreakFreeze,
  type DailyChallengeRecordInput,
  type DailyChallengeRecordOutput,
  type DailyChallengeResult,
  type DailyChallengeStorage,
  getDailyResultForDate,
  invalidateDailyChallengeStateCache,
  loadDailyChallengeState,
  MAX_STREAK_FREEZES,
  pruneDailyHistory,
  STREAK_FREEZE_EARN_DAYS,
  sanitizeDailyRoundDetails,
  sanitizeDailyRoundOutcome,
} from "./storage/dailyHistory";
import {
  type SavedHostSession,
  sanitizePlayerReconnectTokens,
  sanitizeRelayPlayerSenders,
} from "./storage/sessions";
import {
  createEmptySoloCareerStats,
  loadSoloCareerStats,
  parseSoloCareerStats,
  type SoloCareerStats,
  type SoloMatchRecordInput,
  type SoloMatchRecordResult,
  sanitizeSoloRarestName,
} from "./storage/soloStats";
import {
  getDailyChallengeStorageKey,
  getDailyCheckpointStorageKey,
  getSoloCareerStatsStorageKey,
  getSoloCheckpointStorageKey,
  HOST_SESSION_STORAGE_KEY,
  SOLO_CHECKPOINT_STORAGE_KEY,
} from "./storageKeys";

/**
 * Persists validated solo career statistics to `localStorage` for `country` with private-mode guards.
 */
export function saveSoloCareerStats(
  stats: SoloCareerStats,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): boolean {
  const local = getBrowserStorage("localStorage");
  if (!local) return false;

  const validated = parseSoloCareerStats(JSON.stringify(stats));
  if (!validated) return false;

  return writeStorageItem(local, getSoloCareerStatsStorageKey(country), JSON.stringify(validated));
}

function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = "name" in err ? (err as { name?: unknown }).name : undefined;
  if (name === "QuotaExceededError" || name === "NS_ERROR_DOM_QUOTA_REACHED") {
    return true;
  }
  const code = "code" in err ? (err as { code?: unknown }).code : undefined;
  return code === 22 || code === 1014;
}

/**
 * Persists the Daily Challenge state into `localStorage` for `country`.
 * Falls back to progressively pruning oldest history entries if storage quota is exceeded.
 */
export function saveDailyChallengeState(
  state: DailyChallengeStorage,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): boolean {
  const local = getBrowserStorage("localStorage");
  if (!local) return false;
  const key = getDailyChallengeStorageKey(country);

  let candidate: DailyChallengeStorage = state;
  let reportedQuota = false;

  while (true) {
    try {
      local.setItem(key, JSON.stringify(candidate));
      invalidateDailyChallengeStateCache(key);
      return true;
    } catch (err) {
      if (!isQuotaExceededError(err)) {
        // benign-catch: ignore SecurityError in restricted/private browsing
        return false;
      }
      if (!reportedQuota) {
        reportedQuota = true;
        reportDiagnostic("network.storage", err, {
          level: "warn",
          failureStage: "save_daily_challenge_quota",
          errorKind: classifyErrorKind(err),
        });
      }
      const currentCount = Object.keys(candidate.history).length;
      if (currentCount === 0) {
        return false;
      }
      const nextLimit = currentCount <= 1 ? 0 : Math.floor(currentCount / 2);
      candidate = {
        ...candidate,
        history: pruneDailyHistory(candidate.history, nextLimit),
      };
    }
  }
}

/**
 * Records a completed solo match into persisted career stats for `country`, returning the updated
 * totals alongside whether the match achieved a new personal best score or rarest name.
 */
export function recordSoloGameResult(
  input: SoloMatchRecordInput,
  now: number = Date.now(),
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): SoloMatchRecordResult {
  const prev = loadSoloCareerStats(country) ?? createEmptySoloCareerStats(now);
  const won = Boolean(input.won);
  const safeScore =
    typeof input.score === "number" && Number.isFinite(input.score) && input.score > 0
      ? Math.floor(input.score)
      : 0;
  const safeRarest = sanitizeSoloRarestName(input.rarestName);

  const gamesPlayed = prev.gamesPlayed + 1;
  const wins = prev.wins + (won ? 1 : 0);
  const currentStreak = won ? prev.currentStreak + 1 : 0;
  const bestStreak = Math.max(prev.bestStreak, currentStreak);

  const isNewBestScore = safeScore > prev.bestScore;
  const bestScore = isNewBestScore ? safeScore : prev.bestScore;

  const isNewRarestName = Boolean(
    safeRarest && (!prev.rarestName || safeRarest.count < prev.rarestName.count),
  );
  const rarestName = isNewRarestName ? safeRarest : prev.rarestName;

  const nextStats: SoloCareerStats = {
    version: 1,
    gamesPlayed,
    wins,
    currentStreak,
    bestStreak,
    bestScore,
    rarestName,
    updatedAt: Number.isFinite(now) && now >= 0 ? Math.floor(now) : Date.now(),
  };

  saveSoloCareerStats(nextStats, country);

  return {
    stats: nextStats,
    isNewBestScore,
    isNewRarestName,
  };
}

/**
 * Records a completed Daily Challenge for `input.dateKey` and `country`.
 * Enforces one-play-per-day locking: if `input.dateKey` is already recorded, returns the
 * existing result without modifying storage or double-counting the streak.
 * Archive completions (`input.dateKey !== todayDateKey`) persist into `history` without
 * mutating `currentStreak`, `bestStreak`, or `lastCompletedDateKey`.
 */
export function recordDailyChallengeResult(
  input: DailyChallengeRecordInput,
  now: number = Date.now(),
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): DailyChallengeRecordOutput {
  const safeNow = Number.isFinite(now) && now >= 0 ? Math.floor(now) : Date.now();
  const prev = loadDailyChallengeState(safeNow, country);

  const existing = getDailyResultForDate(prev, input.dateKey);
  if (existing) {
    return {
      state: prev,
      result: existing,
      alreadyCompleted: true,
    };
  }

  const rounds = input.rounds.map(sanitizeDailyRoundOutcome);
  const roundDetails = sanitizeDailyRoundDetails(input.roundDetails, rounds.length);

  const result: DailyChallengeResult = {
    dateKey: input.dateKey,
    puzzleNumber: Math.max(1, Math.floor(input.puzzleNumber)),
    score:
      typeof input.score === "number" && Number.isFinite(input.score) && input.score > 0
        ? Math.floor(input.score)
        : 0,
    rank:
      typeof input.rank === "number" && Number.isFinite(input.rank) && input.rank >= 1
        ? Math.floor(input.rank)
        : 1,
    rounds,
    ...(roundDetails ? { roundDetails } : {}),
    completedAt: safeNow,
  };

  if (validateDailyDateKey(input.dateKey, safeNow, country) !== "valid") {
    return {
      state: prev,
      result,
      alreadyCompleted: false,
    };
  }

  const todayDateKey = getDailyDateKey(safeNow, country);
  const isTodayCompletion = input.dateKey === todayDateKey;

  let currentStreak = prev.currentStreak;
  let bestStreak = prev.bestStreak;
  let lastCompletedDateKey = prev.lastCompletedDateKey;
  let streakFreezes = prev.streakFreezes;
  let streakFreezeProgress = prev.streakFreezeProgress;
  let frozenDateKeys = prev.frozenDateKeys;

  if (isTodayCompletion) {
    const reconciled = applyAutomaticStreakFreeze(prev, todayDateKey);
    const yesterday = getPreviousDateKey(input.dateKey);
    const twoDaysAgo = getPreviousDateKey(yesterday);
    const isDirectConsecutive =
      reconciled.lastCompletedDateKey !== null && reconciled.lastCompletedDateKey === yesterday;
    const isFreezeBridged =
      reconciled.lastCompletedDateKey !== null &&
      reconciled.lastCompletedDateKey === twoDaysAgo &&
      reconciled.currentStreak > 0 &&
      reconciled.frozenDateKeys.includes(yesterday);
    const continuesStreak = isDirectConsecutive || isFreezeBridged;

    currentStreak = continuesStreak ? reconciled.currentStreak + 1 : 1;
    bestStreak = Math.max(reconciled.bestStreak, currentStreak);
    lastCompletedDateKey = input.dateKey;
    frozenDateKeys = reconciled.frozenDateKeys;

    if (reconciled.streakFreezes >= MAX_STREAK_FREEZES) {
      streakFreezes = MAX_STREAK_FREEZES;
      streakFreezeProgress = 0;
    } else if (continuesStreak) {
      const nextProgress = reconciled.streakFreezeProgress + 1;
      if (nextProgress >= STREAK_FREEZE_EARN_DAYS) {
        streakFreezes = Math.min(MAX_STREAK_FREEZES, reconciled.streakFreezes + 1);
        streakFreezeProgress = 0;
      } else {
        streakFreezes = reconciled.streakFreezes;
        streakFreezeProgress = nextProgress;
      }
    } else {
      streakFreezes = reconciled.streakFreezes;
      streakFreezeProgress = 1;
    }
  }

  const nextHistory = pruneDailyHistory({
    ...prev.history,
    [input.dateKey]: result,
  });

  const nextState: DailyChallengeStorage = {
    version: 1,
    currentStreak,
    bestStreak,
    lastCompletedDateKey,
    streakFreezes,
    streakFreezeProgress,
    frozenDateKeys,
    history: nextHistory,
    updatedAt: safeNow,
  };

  saveDailyChallengeState(nextState, country);

  return {
    state: nextState,
    result,
    alreadyCompleted: false,
  };
}

function pruneRoomForHostStorage(room: RoomState, keepPriorRoundResults = true): RoomState {
  const currentRoundSubmissions = Object.hasOwn(room.submissions, room.round)
    ? room.submissions[room.round]
    : undefined;

  const preservedRoundResults: Record<number, RoundResult[]> = {};
  if (keepPriorRoundResults) {
    for (const [key, value] of Object.entries(room.roundResults)) {
      const roundNum = Number(key);
      if (
        Number.isInteger(roundNum) &&
        roundNum >= 1 &&
        roundNum <= room.round &&
        String(roundNum) === key &&
        Array.isArray(value)
      ) {
        preservedRoundResults[roundNum] = value;
      }
    }
  } else if (
    Number.isInteger(room.round) &&
    room.round >= 1 &&
    Object.hasOwn(room.roundResults, room.round)
  ) {
    const currentRoundResults = room.roundResults[room.round];
    if (Array.isArray(currentRoundResults)) {
      preservedRoundResults[room.round] = currentRoundResults;
    }
  }

  return {
    ...room,
    submissions:
      currentRoundSubmissions !== undefined ? { [room.round]: currentRoundSubmissions } : {},
    roundResults: preservedRoundResults,
  };
}

/**
 * Persists the active host session (credentials + authoritative RoomState with active-round
 * submissions and completed round results) in `localStorage` so an accidental host tab reload
 * can resume the live room without losing podium recap history. Falls back to storing only the
 * active round's results if the full write fails (e.g. `QuotaExceededError`).
 */
export function saveHostSession(session: SavedHostSession): void {
  if (session.isSolo === true) {
    return;
  }
  const cleanCode = sanitizeRoomCode(session.roomCode);
  if (
    !isValidRoomCode(cleanCode) ||
    !isValidRoomState(session.room) ||
    session.room.code !== cleanCode
  ) {
    return;
  }

  const relayHostToken = String(session.relayHostToken || "")
    .trim()
    .slice(0, 128);
  const hostNickname = String(session.hostNickname || "")
    .trim()
    .slice(0, 24);
  const localPlayerId =
    typeof session.localPlayerId === "string" && session.localPlayerId.trim().length > 0
      ? session.localPlayerId.trim().slice(0, 64)
      : null;

  const relayPlayerSenders = sanitizeRelayPlayerSenders(session.relayPlayerSenders);
  const playerReconnectTokens = sanitizePlayerReconnectTokens(session.playerReconnectTokens);

  const record: SavedHostSession = {
    roomCode: cleanCode,
    relayHostToken,
    ...(relayPlayerSenders ? { relayPlayerSenders } : {}),
    ...(playerReconnectTokens ? { playerReconnectTokens } : {}),
    hostNickname,
    localPlayerId,
    isSolo: false,
    room: pruneRoomForHostStorage(session.room, true),
    savedAt: Number.isFinite(session.savedAt) ? session.savedAt : Date.now(),
  };

  const storage = getBrowserStorage("localStorage");
  const fullWritten = writeStorageItem(storage, HOST_SESSION_STORAGE_KEY, JSON.stringify(record));
  if (!fullWritten && storage) {
    const fallbackRoom = pruneRoomForHostStorage(session.room, false);
    if (
      Object.keys(fallbackRoom.roundResults).length < Object.keys(record.room.roundResults).length
    ) {
      writeStorageItem(
        storage,
        HOST_SESSION_STORAGE_KEY,
        JSON.stringify({ ...record, room: fallbackRoom }),
      );
    }
  }
}

function writeSoloDailyCheckpoint(
  storageKey: string,
  checkpoint: SavedSoloDailyCheckpoint,
): boolean {
  const prunedRoom = pruneRoomForHostStorage(checkpoint.room, true);
  const candidate: SavedSoloDailyCheckpoint = {
    ...checkpoint,
    version: 1,
    room: prunedRoom,
    savedAt: Number.isFinite(checkpoint.savedAt) ? Math.floor(checkpoint.savedAt) : Date.now(),
  };

  const validated = validateSoloDailyCheckpoint(candidate, checkpoint.kind, {
    country: checkpoint.country,
    now: candidate.savedAt,
  });
  if (!validated) {
    return false;
  }

  const storage = getBrowserStorage("localStorage");
  const fullWritten = writeStorageItem(storage, storageKey, JSON.stringify(validated));
  if (fullWritten) {
    return true;
  }

  if (storage) {
    const fallbackRoom = pruneRoomForHostStorage(checkpoint.room, false);
    if (
      Object.keys(fallbackRoom.roundResults).length <
      Object.keys(validated.room.roundResults).length
    ) {
      return writeStorageItem(
        storage,
        storageKey,
        JSON.stringify({ ...validated, room: fallbackRoom }),
      );
    }
  }
  return false;
}

/**
 * Persists a validated country-scoped mid-game Solo vs. Bots checkpoint in `localStorage`,
 * completely isolated from `HOST_SESSION_STORAGE_KEY`.
 */
export function saveSoloCheckpoint(
  checkpoint: SavedSoloDailyCheckpoint,
  options?: { skipLegacyCleanup?: boolean },
): boolean {
  if (checkpoint.kind !== "solo") {
    return false;
  }
  const written = writeSoloDailyCheckpoint(
    getSoloCheckpointStorageKey(checkpoint.country),
    checkpoint,
  );
  if (written && !options?.skipLegacyCleanup) {
    const local = getBrowserStorage("localStorage");
    const rawLegacy = readStorageItem(local, SOLO_CHECKPOINT_STORAGE_KEY);
    if (rawLegacy !== null) {
      const parsedLegacy = parseSoloDailyCheckpoint(rawLegacy, "solo");
      if (!parsedLegacy || parsedLegacy.country === checkpoint.country) {
        removeStorageItem(local, SOLO_CHECKPOINT_STORAGE_KEY);
      }
    }
  }
  return written;
}

/**
 * Persists a validated country-scoped mid-game Daily Challenge checkpoint in `localStorage`,
 * completely isolated from `HOST_SESSION_STORAGE_KEY` and completed `DAILY_CHALLENGE_STORAGE_KEY`.
 */
export function saveDailyCheckpoint(checkpoint: SavedSoloDailyCheckpoint): boolean {
  if (checkpoint.kind !== "daily" || !checkpoint.dailyChallenge) {
    return false;
  }
  return writeSoloDailyCheckpoint(getDailyCheckpointStorageKey(checkpoint.country), checkpoint);
}
