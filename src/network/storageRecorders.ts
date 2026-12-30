/**
 * Deferred persistence writers for active host sessions, completed solo matches,
 * and completed Daily Challenge runs.
 *
 * Kept out of the initial Home entry bundle because these write paths only execute
 * after a host room, solo game, or Daily Challenge has started or finished.
 */

import { getDailyDateKey, getPreviousDateKey } from "@/engine/dailyDate";
import {
  type CountryCode,
  DEFAULT_COUNTRY_CODE,
  isValidAvatarColor,
  isValidAvatarEmoji,
  isValidReconnectToken,
  isValidRoomCode,
  isValidRoomState,
  type RoomState,
  type RoundResult,
  sanitizeRoomCode,
} from "@/types";
import {
  createEmptySoloCareerStats,
  type DailyChallengeRecordInput,
  type DailyChallengeRecordOutput,
  type DailyChallengeResult,
  type DailyChallengeStorage,
  getBrowserStorage,
  getDailyResultForDate,
  loadDailyChallengeState,
  loadSoloCareerStats,
  parseSoloCareerStats,
  pruneDailyHistory,
  removeStorageItem,
  type SavedHostSession,
  type SavedPlayerSession,
  type SoloCareerStats,
  type SoloMatchRecordInput,
  type SoloMatchRecordResult,
  sanitizeDailyRoundOutcome,
  sanitizePlayerReconnectTokens,
  sanitizeRelayPlayerSenders,
  sanitizeSoloRarestName,
  writeStorageItem,
} from "./storage";
import {
  getDailyChallengeStorageKey,
  getSoloCareerStatsStorageKey,
  HOST_SESSION_STORAGE_KEY,
  PLAYER_SESSION_STORAGE_KEY,
} from "./storageKeys";

/**
 * Persists active player identity in `localStorage` (2-hour default TTL) so closing
 * and reopening the tab, mobile browser tab kills, or re-scanning the QR code can
 * automatically reclaim the same player seat & score via `REJOIN`.
 * Also removes any legacy `sessionStorage` copy for backward compatibility.
 */
export function savePlayerSession(session: SavedPlayerSession): void {
  const cleanCode = sanitizeRoomCode(session.roomCode);
  const playerId = String(session.playerId || "").trim();
  const nickname = String(session.nickname || "").trim();
  if (!isValidRoomCode(cleanCode) || playerId.length < 2 || nickname.length < 1) {
    return;
  }

  const record: SavedPlayerSession = {
    playerId: playerId.slice(0, 64),
    roomCode: cleanCode,
    nickname: nickname.slice(0, 24),
    savedAt: Number.isFinite(session.savedAt) ? session.savedAt : Date.now(),
  };
  if (session.role === "player" || session.role === "spectator") {
    record.role = session.role;
  }
  if (isValidReconnectToken(session.reconnectToken)) {
    record.reconnectToken = session.reconnectToken;
  }
  if (isValidAvatarEmoji(session.avatarEmoji)) {
    record.avatarEmoji = session.avatarEmoji;
  }
  if (isValidAvatarColor(session.avatarColor)) {
    record.avatarColor = session.avatarColor;
  }

  writeStorageItem(
    getBrowserStorage("localStorage"),
    PLAYER_SESSION_STORAGE_KEY,
    JSON.stringify(record),
  );

  // Clean up any legacy sessionStorage key so there is a single source of truth
  removeStorageItem(getBrowserStorage("sessionStorage"), PLAYER_SESSION_STORAGE_KEY);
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
 * Persists the Daily Challenge state into `localStorage` for `country`.
 */
function saveDailyChallengeState(
  state: DailyChallengeStorage,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): void {
  writeStorageItem(
    getBrowserStorage("localStorage"),
    getDailyChallengeStorageKey(country),
    JSON.stringify(state),
  );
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
    rounds: input.rounds.map(sanitizeDailyRoundOutcome),
    completedAt: safeNow,
  };

  const todayDateKey = getDailyDateKey(safeNow, country);
  const isTodayCompletion = input.dateKey === todayDateKey;

  let currentStreak = prev.currentStreak;
  let bestStreak = prev.bestStreak;
  let lastCompletedDateKey = prev.lastCompletedDateKey;

  if (isTodayCompletion) {
    const isConsecutive =
      prev.lastCompletedDateKey !== null &&
      prev.lastCompletedDateKey === getPreviousDateKey(input.dateKey);
    currentStreak = isConsecutive ? prev.currentStreak + 1 : 1;
    bestStreak = Math.max(prev.bestStreak, currentStreak);
    lastCompletedDateKey = input.dateKey;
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
