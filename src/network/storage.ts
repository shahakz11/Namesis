/**
 * Safe sessionStorage & localStorage persistence with TTL pruning and private-mode guards.
 */

import { IL_ACTIVE_CONSTRAINT_IDS, US_ACTIVE_CONSTRAINT_IDS } from "@/engine/activeConstraintIds";
import {
  DAILY_ROUNDS_COUNT,
  getDailyDateKey,
  getPreviousDateKey,
  isValidDailyDateKey,
} from "@/engine/dailyDate";
import type { DailyRoundOutcome } from "@/engine/dailyRarity";
import type { SoloChallengeConstraintMode } from "@/engine/soloSeedFormat";
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/bootBridge";
import {
  type AvatarColor,
  type AvatarEmoji,
  type ConstraintId,
  type CountryCode,
  DEFAULT_COUNTRY_CODE,
  DEFAULT_GAME_SETTINGS,
  GAME_COUNTRIES,
  type GameCountry,
  type GameSettings,
  getOwnRecordValue,
  isUnsafePropertyKey,
  isValidAvatarColor,
  isValidAvatarEmoji,
  isValidGameCountry,
  isValidReconnectToken,
  isValidResultsAutoAdvanceSec,
  isValidRoomCode,
  isValidRoomState,
  type PlayerAvatar,
  type RoomState,
  resolveGameCountry,
  type SubmissionStatus,
  sanitizeRoomCode,
} from "@/types";
import {
  DAILY_CHALLENGE_STORAGE_KEY,
  DEFAULT_SESSION_TTL_MS,
  getDailyChallengeStorageKey,
  getDailyCheckpointStorageKey,
  getSoloCareerStatsStorageKey,
  getSoloCheckpointStorageKey,
  HOME_COUNTRY_STORAGE_KEY,
  HOST_SESSION_STORAGE_KEY,
  HOST_SETTINGS_STORAGE_KEY,
  HOW_TO_PLAY_SEEN_STORAGE_KEY,
  PLAYER_AVATAR_STORAGE_KEY,
  PLAYER_PROFILE_STORAGE_KEY,
  PLAYER_SESSION_STORAGE_KEY,
  SINGLE_KEY_SHORTCUTS_STORAGE_KEY,
  SOLO_CAREER_STATS_STORAGE_KEY,
  SOLO_CHECKPOINT_STORAGE_KEY,
  SOLO_DAILY_CHECKPOINT_TTL_MS,
  SOLO_NICKNAME_STORAGE_KEY,
  STREAMER_MODE_STORAGE_KEY,
  UI_LANG_STORAGE_KEY,
} from "./storageKeys";
import type { DailyChallengeDeepLink, SoloChallengeDeepLink } from "./url";

interface SavedPlayerSession {
  playerId: string;
  roomCode: string;
  nickname: string;
  role?: "player" | "spectator";
  avatarEmoji?: AvatarEmoji;
  avatarColor?: AvatarColor;
  reconnectToken?: string;
  savedAt: number;
}

export interface SavedHostSession {
  roomCode: string;
  relayHostToken: string;
  relayPlayerSenders?: Record<string, string>;
  playerReconnectTokens?: Record<string, string>;
  hostNickname: string;
  localPlayerId: string | null;
  isSolo?: boolean;
  room: RoomState;
  savedAt: number;
}

export function getBrowserStorage(kind: "localStorage" | "sessionStorage"): Storage | null {
  try {
    if (typeof window !== "undefined" && window[kind]) {
      return window[kind];
    }
    if (typeof globalThis !== "undefined" && kind in globalThis) {
      return globalThis[kind];
    }
  } catch {
    // benign-catch: storage getter throws SecurityError in restricted/private browsing
    return null;
  }
  return null;
}

export function readStorageItem(storage: Storage | null, key: string): string | null {
  if (!storage) {
    return null;
  }
  try {
    return storage.getItem(key);
  } catch {
    // benign-catch: getItem throws SecurityError in restricted/private browsing
    return null;
  }
}

export function writeStorageItem(storage: Storage | null, key: string, value: string): boolean {
  if (!storage) {
    return false;
  }
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    // benign-catch: ignore QuotaExceededError / SecurityError in private browsing
    return false;
  }
}

export function removeStorageItem(storage: Storage | null, key: string): boolean {
  if (!storage) {
    return false;
  }
  try {
    storage.removeItem(key);
    return true;
  } catch {
    // benign-catch: ignore storage removal errors in restricted environments
    return false;
  }
}

function parseStoredPlayerSession(raw: string, maxAgeMs: number): SavedPlayerSession | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const playerId = typeof obj["playerId"] === "string" ? obj["playerId"].trim() : "";
    const roomCode = typeof obj["roomCode"] === "string" ? sanitizeRoomCode(obj["roomCode"]) : "";
    const nickname = typeof obj["nickname"] === "string" ? obj["nickname"].trim() : "";
    const savedAt = typeof obj["savedAt"] === "number" ? obj["savedAt"] : NaN;

    if (
      playerId.length < 2 ||
      playerId.length > 64 ||
      !isValidRoomCode(roomCode) ||
      nickname.length < 1 ||
      nickname.length > 24 ||
      !Number.isFinite(savedAt)
    ) {
      return null;
    }

    if (Date.now() - savedAt > maxAgeMs) {
      return null;
    }

    const session: SavedPlayerSession = { playerId, roomCode, nickname, savedAt };
    if (obj["role"] === "player" || obj["role"] === "spectator") {
      session.role = obj["role"];
    }
    if (isValidReconnectToken(obj["reconnectToken"])) {
      session.reconnectToken = obj["reconnectToken"];
    }
    if (isValidAvatarEmoji(obj["avatarEmoji"])) {
      session.avatarEmoji = obj["avatarEmoji"];
    }
    if (isValidAvatarColor(obj["avatarColor"])) {
      session.avatarColor = obj["avatarColor"];
    }
    return session;
  } catch (err) {
    reportDiagnostic("network.storage", err, {
      level: "debug",
      failureStage: "parse_player_session",
      errorKind: classifyErrorKind(err),
    });
    return null;
  }
}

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

/**
 * Loads the persisted player session from `localStorage`, returning `null`
 * if absent, corrupted, invalid, or older than `maxAgeMs` (default 2 hours).
 * Migrates and cleans up any legacy `sessionStorage` key if present.
 */
export function loadPlayerSession(maxAgeMs = DEFAULT_SESSION_TTL_MS): SavedPlayerSession | null {
  const local = getBrowserStorage("localStorage");
  const legacySession = getBrowserStorage("sessionStorage");

  const rawLocal = readStorageItem(local, PLAYER_SESSION_STORAGE_KEY);
  if (rawLocal !== null) {
    const parsed = parseStoredPlayerSession(rawLocal, maxAgeMs);
    if (!parsed) {
      clearPlayerSession();
      return null;
    }
    // Clean up any leftover legacy sessionStorage entry
    removeStorageItem(legacySession, PLAYER_SESSION_STORAGE_KEY);
    return parsed;
  }

  // Backward-compatible one-time migration from legacy sessionStorage key
  const rawLegacy = readStorageItem(legacySession, PLAYER_SESSION_STORAGE_KEY);
  if (rawLegacy !== null) {
    const parsed = parseStoredPlayerSession(rawLegacy, maxAgeMs);
    removeStorageItem(legacySession, PLAYER_SESSION_STORAGE_KEY);
    if (!parsed) {
      clearPlayerSession();
      return null;
    }
    // Persist migrated session into localStorage
    writeStorageItem(local, PLAYER_SESSION_STORAGE_KEY, JSON.stringify(parsed));
    return parsed;
  }

  return null;
}

/**
 * Clears any persisted player session from both `localStorage` and legacy `sessionStorage`.
 */
export function clearPlayerSession(): void {
  removeStorageItem(getBrowserStorage("localStorage"), PLAYER_SESSION_STORAGE_KEY);
  removeStorageItem(getBrowserStorage("sessionStorage"), PLAYER_SESSION_STORAGE_KEY);
}

function sanitizeBoundedRecord(
  input: unknown,
  sanitizeValue: (value: unknown) => string | null,
): Record<string, string> | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return undefined;
  }
  const result: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    const cleanKey = key.trim();
    if (
      cleanKey === "__proto__" ||
      cleanKey === "constructor" ||
      cleanKey === "prototype" ||
      cleanKey.length < 2 ||
      cleanKey.length > 64
    ) {
      continue;
    }
    const cleanVal = sanitizeValue(value);
    if (cleanVal !== null) {
      result[cleanKey] = cleanVal;
      count += 1;
      if (count >= 64) break;
    }
  }
  return count > 0 ? result : undefined;
}

export function sanitizeRelayPlayerSenders(input: unknown): Record<string, string> | undefined {
  return sanitizeBoundedRecord(input, (value) => {
    const cleanVal = typeof value === "string" ? value.trim() : "";
    return cleanVal.length >= 2 && cleanVal.length <= 128 ? cleanVal : null;
  });
}

export function sanitizePlayerReconnectTokens(input: unknown): Record<string, string> | undefined {
  return sanitizeBoundedRecord(input, (value) => (isValidReconnectToken(value) ? value : null));
}

function parseStoredHostSession(raw: string, maxAgeMs: number): SavedHostSession | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (
      obj["isSolo"] === true ||
      obj["soloMode"] === true ||
      obj["isSoloSession"] === true ||
      (obj["isSolo"] !== undefined && typeof obj["isSolo"] !== "boolean")
    ) {
      return null;
    }
    const roomCode = typeof obj["roomCode"] === "string" ? sanitizeRoomCode(obj["roomCode"]) : "";
    const relayHostToken =
      typeof obj["relayHostToken"] === "string" ? obj["relayHostToken"].trim() : null;
    const hostNickname = typeof obj["hostNickname"] === "string" ? obj["hostNickname"].trim() : "";
    const rawLocalPlayerId = obj["localPlayerId"];
    const localPlayerId =
      rawLocalPlayerId === null || rawLocalPlayerId === undefined
        ? null
        : typeof rawLocalPlayerId === "string" && rawLocalPlayerId.trim().length > 0
          ? rawLocalPlayerId.trim().slice(0, 64)
          : null;
    const candidateRoom = obj["room"];
    const savedAt = typeof obj["savedAt"] === "number" ? obj["savedAt"] : NaN;

    if (
      !isValidRoomCode(roomCode) ||
      relayHostToken === null ||
      relayHostToken.length > 128 ||
      !Number.isFinite(savedAt) ||
      Date.now() - savedAt > maxAgeMs ||
      !isValidRoomState(candidateRoom) ||
      candidateRoom.code !== roomCode
    ) {
      return null;
    }

    const relayPlayerSenders = sanitizeRelayPlayerSenders(obj["relayPlayerSenders"]);
    const playerReconnectTokens = sanitizePlayerReconnectTokens(obj["playerReconnectTokens"]);

    return {
      roomCode,
      relayHostToken,
      ...(relayPlayerSenders ? { relayPlayerSenders } : {}),
      ...(playerReconnectTokens ? { playerReconnectTokens } : {}),
      hostNickname: hostNickname.slice(0, 24),
      localPlayerId,
      isSolo: false,
      room: candidateRoom,
      savedAt,
    };
  } catch (err) {
    reportDiagnostic("network.storage", err, {
      level: "debug",
      failureStage: "parse_host_session",
      errorKind: classifyErrorKind(err),
    });
    return null;
  }
}

/**
 * Persists the active host session (credentials + authoritative RoomState with active-round
 * submissions and completed round results) in `localStorage` so an accidental host tab reload
 * can resume the live room without losing podium recap history. Falls back to storing only the
 * active round's results if the full write fails (e.g. `QuotaExceededError`).
 */
export { saveHostSession } from "./matchRecorder";

/**
 * Loads the persisted host session from `localStorage`, returning `null`
 * if absent, corrupted, invalid, or older than `maxAgeMs` (default 2 hours).
 * Automatically prunes expired or corrupted records without throwing.
 */
export function loadHostSession(maxAgeMs = DEFAULT_SESSION_TTL_MS): SavedHostSession | null {
  const raw = readStorageItem(getBrowserStorage("localStorage"), HOST_SESSION_STORAGE_KEY);
  if (raw === null) return null;

  const parsed = parseStoredHostSession(raw, maxAgeMs);
  if (!parsed) {
    clearHostSession();
    return null;
  }
  return parsed;
}

/**
 * Clears any persisted host session from `localStorage`.
 */
export function clearHostSession(): void {
  removeStorageItem(getBrowserStorage("localStorage"), HOST_SESSION_STORAGE_KEY);
}

export interface PlayerProfile {
  nickname: string | null;
  avatar: PlayerAvatar | null;
}

interface PlayerProfilePatch {
  nickname?: string | null;
  avatar?: PlayerAvatar | null;
}

export function sanitizeProfileNickname(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().slice(0, 18);
  return trimmed.length > 0 ? trimmed : null;
}

export function parseAvatarObject(raw: unknown): PlayerAvatar | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (!isValidAvatarEmoji(obj["emoji"]) || !isValidAvatarColor(obj["color"])) {
    return null;
  }
  return { emoji: obj["emoji"], color: obj["color"] };
}

function parseRawAvatarJson(raw: string): PlayerAvatar | null {
  try {
    return parseAvatarObject(JSON.parse(raw));
  } catch (err) {
    reportDiagnostic("network.storage", err, {
      level: "debug",
      failureStage: "parse_avatar",
      errorKind: classifyErrorKind(err),
    });
    return null;
  }
}

function readLegacySoloNickname(storage: Storage | null): string | null {
  const raw = readStorageItem(storage, SOLO_NICKNAME_STORAGE_KEY);
  return sanitizeProfileNickname(raw);
}

function readLegacyPlayerAvatar(storage: Storage | null): PlayerAvatar | null {
  const raw = readStorageItem(storage, PLAYER_AVATAR_STORAGE_KEY);
  if (!raw) return null;
  return parseRawAvatarJson(raw);
}

/**
 * Loads the unified player profile (nickname + curated avatar) from `localStorage`,
 * falling back to legacy `SOLO_NICKNAME_STORAGE_KEY` and `PLAYER_AVATAR_STORAGE_KEY`
 * when the unified record (or an individual field) is absent.
 */
export function loadPlayerProfile(): PlayerProfile {
  const local = getBrowserStorage("localStorage");
  const raw = readStorageItem(local, PLAYER_PROFILE_STORAGE_KEY);
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if (obj["version"] === 1) {
          const hasNickname = "nickname" in obj;
          const hasAvatar = "avatar" in obj;
          const nickname = hasNickname
            ? sanitizeProfileNickname(obj["nickname"])
            : readLegacySoloNickname(local);
          const avatar = hasAvatar
            ? obj["avatar"] === null
              ? null
              : parseAvatarObject(obj["avatar"])
            : readLegacyPlayerAvatar(local);
          return { nickname, avatar };
        }
      }
    } catch (err) {
      reportDiagnostic("network.storage", err, {
        level: "debug",
        failureStage: "parse_player_profile",
        errorKind: classifyErrorKind(err),
      });
    }
  }
  return {
    nickname: readLegacySoloNickname(local),
    avatar: readLegacyPlayerAvatar(local),
  };
}

/**
 * Merges and persists the player's unified profile (preferred nickname and/or avatar)
 * in `localStorage`, keeping legacy `SOLO_NICKNAME_STORAGE_KEY` and
 * `PLAYER_AVATAR_STORAGE_KEY` synchronized for backward compatibility, and reports
 * whether all storage writes succeeded.
 */
export function savePlayerProfileWithStatus(patch: PlayerProfilePatch): {
  profile: PlayerProfile;
  persisted: boolean;
} {
  const local = getBrowserStorage("localStorage");
  const current = loadPlayerProfile();

  let nextNickname = current.nickname;
  if (patch.nickname !== undefined) {
    nextNickname = sanitizeProfileNickname(patch.nickname);
  }

  let nextAvatar = current.avatar;
  if (patch.avatar !== undefined) {
    if (patch.avatar === null) {
      nextAvatar = null;
    } else if (isValidAvatarEmoji(patch.avatar.emoji) && isValidAvatarColor(patch.avatar.color)) {
      nextAvatar = { emoji: patch.avatar.emoji, color: patch.avatar.color };
    }
  }

  const nextProfile: PlayerProfile = {
    nickname: nextNickname,
    avatar: nextAvatar,
  };

  let persisted = Boolean(local);

  if (nextNickname === null && nextAvatar === null) {
    persisted = removeStorageItem(local, PLAYER_PROFILE_STORAGE_KEY) && persisted;
  } else {
    persisted =
      writeStorageItem(
        local,
        PLAYER_PROFILE_STORAGE_KEY,
        JSON.stringify({
          version: 1,
          nickname: nextNickname,
          avatar: nextAvatar,
        }),
      ) && persisted;
  }

  if (patch.nickname !== undefined) {
    if (nextNickname) {
      persisted = writeStorageItem(local, SOLO_NICKNAME_STORAGE_KEY, nextNickname) && persisted;
    } else {
      persisted = removeStorageItem(local, SOLO_NICKNAME_STORAGE_KEY) && persisted;
    }
  }

  if (patch.avatar !== undefined) {
    if (nextAvatar) {
      persisted =
        writeStorageItem(
          local,
          PLAYER_AVATAR_STORAGE_KEY,
          JSON.stringify({ emoji: nextAvatar.emoji, color: nextAvatar.color }),
        ) && persisted;
    } else {
      persisted = removeStorageItem(local, PLAYER_AVATAR_STORAGE_KEY) && persisted;
    }
  }

  return { profile: nextProfile, persisted };
}

/**
 * Merges and persists the player's unified profile (preferred nickname and/or avatar)
 * in `localStorage`, keeping legacy `SOLO_NICKNAME_STORAGE_KEY` and
 * `PLAYER_AVATAR_STORAGE_KEY` synchronized for backward compatibility.
 */
export function savePlayerProfile(patch: PlayerProfilePatch): PlayerProfile {
  return savePlayerProfileWithStatus(patch).profile;
}

/**
 * Persists the player's last chosen curated avatar emoji and ring color in the
 * unified player profile store and `PLAYER_AVATAR_STORAGE_KEY`.
 * Rejects values outside the curated allowlists.
 */
export function savePlayerAvatar(avatar: PlayerAvatar): void {
  if (!isValidAvatarEmoji(avatar.emoji) || !isValidAvatarColor(avatar.color)) {
    return;
  }
  savePlayerProfile({ avatar: { emoji: avatar.emoji, color: avatar.color } });
}

/**
 * Loads the persisted player avatar preference from `localStorage`, or `null` if absent/invalid.
 */
export function loadPlayerAvatar(): PlayerAvatar | null {
  const local = getBrowserStorage("localStorage");
  const rawLegacy = readStorageItem(local, PLAYER_AVATAR_STORAGE_KEY);
  if (rawLegacy !== null) {
    return parseRawAvatarJson(rawLegacy);
  }
  return loadPlayerProfile().avatar;
}

export interface SoloRarestNameRecord {
  name: string;
  count: number;
}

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

function isNonNegativeSafeInt(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0
  );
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

/**
 * Persists validated solo career statistics & records match results (deferred module).
 */
export {
  recordDailyChallengeResult,
  recordSoloGameResult,
  saveDailyChallengeState,
  saveDailyCheckpoint,
  saveSoloCareerStats,
  saveSoloCheckpoint,
} from "./matchRecorder";

/* -------------------------------------------------------------------------- */
/* Daily Challenge Persistence (isolated from SoloCareerStats v1)             */
/* -------------------------------------------------------------------------- */

const VALID_DAILY_OUTCOMES: ReadonlySet<string> = new Set<DailyRoundOutcome>([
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
const MAX_DAILY_CONSTRAINT_ID_LENGTH = 64;

export const MAX_DAILY_HISTORY_ENTRIES = 3650;

export interface DailyRoundDetail {
  constraintId: ConstraintId;
  submittedName: string;
  canonicalName: string;
  count: number;
  status: SubmissionStatus;
  points: number;
  outcome: DailyRoundOutcome;
}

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

type StoredUiLanguage = "he" | "en";

/**
 * Safely reads the persisted UI language preference (`"he"` | `"en"`) from
 * `localStorage`, returning `null` when unset, invalid, or storage is blocked.
 * Stored independently from `selectedHomeCountry`.
 */
export function loadUiLanguage(): StoredUiLanguage | null {
  const storage = getBrowserStorage("localStorage");
  const raw = readStorageItem(storage, UI_LANG_STORAGE_KEY);
  if (raw === "he" || raw === "en") {
    return raw;
  }
  return null;
}

/**
 * Safely persists the user's explicit UI language preference (`"he"` | `"en"`)
 * to `localStorage`, guarding against private-browsing and quota errors.
 */
export function saveUiLanguage(locale: StoredUiLanguage): boolean {
  if (locale !== "he" && locale !== "en") {
    return false;
  }
  const storage = getBrowserStorage("localStorage");
  return writeStorageItem(storage, UI_LANG_STORAGE_KEY, locale);
}

/**
 * Safely reads the persisted home country preference (`"IL"` | `"US"`) from
 * `localStorage`, returning `null` when unset, invalid, or storage is blocked.
 * Stored independently from `namesis_ui_lang_v1`.
 */
export function loadHomeCountry(): GameCountry | null {
  const storage = getBrowserStorage("localStorage");
  const raw = readStorageItem(storage, HOME_COUNTRY_STORAGE_KEY);
  if (isValidGameCountry(raw)) {
    return raw;
  }
  return null;
}

/**
 * Safely persists the user's explicit home country preference (`"IL"` | `"US"`)
 * to `localStorage`, guarding against private-browsing and quota errors.
 */
export function saveHomeCountry(country: GameCountry): boolean {
  if (!isValidGameCountry(country)) {
    return false;
  }
  const storage = getBrowserStorage("localStorage");
  return writeStorageItem(storage, HOME_COUNTRY_STORAGE_KEY, country);
}

/**
 * Safely reads whether unmodified single-key keyboard shortcuts (`F`, `?`, `P`, `+`/`=`, `Space`)
 * are enabled from `localStorage`. Defaults to `true` when unset, invalid, or storage is blocked.
 */
export function loadSingleKeyShortcutsEnabled(): boolean {
  const storage = getBrowserStorage("localStorage");
  const raw = readStorageItem(storage, SINGLE_KEY_SHORTCUTS_STORAGE_KEY);
  if (raw === "false" || raw === "0") {
    return false;
  }
  return true;
}

/**
 * Safely persists the user's single-key keyboard shortcuts preference to `localStorage`,
 * guarding against private-browsing and quota errors.
 */
export function saveSingleKeyShortcutsEnabled(enabled: boolean): boolean {
  const storage = getBrowserStorage("localStorage");
  return writeStorageItem(storage, SINGLE_KEY_SHORTCUTS_STORAGE_KEY, enabled ? "true" : "false");
}

/**
 * Safely reads whether Hide Room Code (Streamer Mode) is enabled from `localStorage`.
 * Defaults to `false` when unset, invalid, or storage is blocked.
 */
export function loadHideRoomCodePreference(): boolean {
  const storage = getBrowserStorage("localStorage");
  const raw = readStorageItem(storage, STREAMER_MODE_STORAGE_KEY);
  return raw === "true" || raw === "1";
}

/**
 * Safely persists the user's Hide Room Code (Streamer Mode) preference to `localStorage`,
 * guarding against private-browsing and quota errors.
 */
export function saveHideRoomCodePreference(enabled: boolean): boolean {
  const storage = getBrowserStorage("localStorage");
  return writeStorageItem(storage, STREAMER_MODE_STORAGE_KEY, enabled ? "true" : "false");
}

/**
 * Safely reads whether the player has already seen the How to Play onboarding modal
 * from `localStorage`. Defaults to `false` when unset or storage is unavailable.
 */
export function hasSeenHowToPlay(): boolean {
  const storage = getBrowserStorage("localStorage");
  const raw = readStorageItem(storage, HOW_TO_PLAY_SEEN_STORAGE_KEY);
  return raw === "1" || raw === "true";
}

/**
 * Safely records in `localStorage` that the player has seen the How to Play modal,
 * guarding against private-browsing and quota errors.
 */
export function markHowToPlaySeen(): boolean {
  const storage = getBrowserStorage("localStorage");
  return writeStorageItem(storage, HOW_TO_PLAY_SEEN_STORAGE_KEY, "1");
}

/**
 * Detects whether the current browser has prior Namesis gameplay history in `localStorage`
 * (Solo career stats, Daily Challenge state, active player/host session, or saved profile),
 * so returning players are not interrupted by first-visit onboarding.
 */
export function hasPriorGameplayHistory(): boolean {
  const storage = getBrowserStorage("localStorage");
  if (!storage) {
    return false;
  }

  const historyKeys: string[] = [
    SOLO_CAREER_STATS_STORAGE_KEY,
    DAILY_CHALLENGE_STORAGE_KEY,
    PLAYER_SESSION_STORAGE_KEY,
    HOST_SESSION_STORAGE_KEY,
    PLAYER_PROFILE_STORAGE_KEY,
  ];
  for (const country of GAME_COUNTRIES) {
    historyKeys.push(getSoloCareerStatsStorageKey(country), getDailyChallengeStorageKey(country));
  }

  return historyKeys.some((key) => {
    const raw = readStorageItem(storage, key);
    return raw !== null && raw.trim().length > 0;
  });
}

export {
  isPwaInstallPromptInCooldown,
  loadPwaInstallDismissedAt,
  savePwaInstallDismissedAt,
} from "./pwaInstallStorage";

const HOST_SETTINGS_STORAGE_VERSION = 1 as const;

const ACTIVE_CONSTRAINTS_BY_COUNTRY: Readonly<Record<GameCountry, ReadonlySet<string>>> = {
  IL: new Set(IL_ACTIVE_CONSTRAINT_IDS),
  US: new Set(US_ACTIVE_CONSTRAINT_IDS),
};

interface StoredHostSettingsV1 {
  version: typeof HOST_SETTINGS_STORAGE_VERSION;
  settings: GameSettings;
}

function sanitizeHostSettings(
  raw: Record<string, unknown>,
  base: GameSettings = DEFAULT_GAME_SETTINGS,
  countryOverride?: GameCountry,
): GameSettings {
  const country = countryOverride
    ? countryOverride
    : isValidGameCountry(raw["country"])
      ? raw["country"]
      : base.country;
  const active = ACTIVE_CONSTRAINTS_BY_COUNTRY[country];
  const own = (k: string): boolean => Object.hasOwn(raw, k);
  const bool = (k: string, d: boolean): boolean => (typeof raw[k] === "boolean" ? raw[k] : d);
  const rc = raw["roundsCount"];
  const rd = raw["roundDurationSec"];
  const cm = raw["constraintMode"];
  const bd = raw["botDifficulty"];
  const cd = raw["countdownSec"];

  const rawPool = own("customConstraintPool")
    ? raw["customConstraintPool"]
    : base.customConstraintPool;
  const pool: ConstraintId[] = [];
  if (Array.isArray(rawPool)) {
    for (const id of rawPool) {
      if (typeof id === "string" && active.has(id) && !pool.includes(id)) pool.push(id);
    }
  }

  const cid = own("customConstraintId") ? raw["customConstraintId"] : base.customConstraintId;
  const customConstraintId: ConstraintId =
    cid === "none"
      ? "none"
      : typeof cid === "string" && active.has(cid)
        ? cid
        : (pool[0] ?? DEFAULT_GAME_SETTINGS.customConstraintId);
  const autoAdv = own("resultsAutoAdvanceSec")
    ? isValidResultsAutoAdvanceSec(raw["resultsAutoAdvanceSec"])
      ? raw["resultsAutoAdvanceSec"]
      : undefined
    : base.resultsAutoAdvanceSec;

  const out: GameSettings = {
    country,
    roundsCount: rc === 3 || rc === 5 || rc === 7 ? rc : base.roundsCount,
    roundDurationSec: rd === 0 || rd === 20 || rd === 30 || rd === 45 ? rd : base.roundDurationSec,
    constraintMode:
      cm === "classic" || cm === "spicy" || cm === "none" || cm === "custom"
        ? cm
        : base.constraintMode,
    customConstraintId,
    botDifficulty: bd === "easy" || bd === "medium" || bd === "hard" ? bd : base.botDifficulty,
    hostPlays: bool("hostPlays", base.hostPlays),
    allowSpectators: bool(
      "allowSpectators",
      base.allowSpectators ?? DEFAULT_GAME_SETTINGS.allowSpectators ?? true,
    ),
    friendlyNicknames: bool(
      "friendlyNicknames",
      base.friendlyNicknames ?? DEFAULT_GAME_SETTINGS.friendlyNicknames ?? false,
    ),
    finalRoundMultiplier: bool(
      "finalRoundMultiplier",
      base.finalRoundMultiplier ?? DEFAULT_GAME_SETTINGS.finalRoundMultiplier ?? true,
    ),
    countdownSec:
      typeof cd === "number" && Number.isInteger(cd) && cd >= 0 && cd <= 10
        ? cd
        : base.countdownSec,
  };
  if (pool.length > 0) out.customConstraintPool = pool;
  if (autoAdv !== undefined) out.resultsAutoAdvanceSec = autoAdv;
  return out;
}

/**
 * Removes any persisted host room settings from `localStorage`.
 */
export function clearHostSettings(): void {
  removeStorageItem(getBrowserStorage("localStorage"), HOST_SETTINGS_STORAGE_KEY);
}

/**
 * Loads and validates persisted host room settings (`version: 1`) from `localStorage`.
 * Returns `null` when absent or storage is blocked. Clears storage and returns `null`
 * when the stored payload is corrupt or has an unsupported schema version.
 */
export function loadHostSettings(countryOverride?: GameCountry): GameSettings | null {
  const raw = readStorageItem(getBrowserStorage("localStorage"), HOST_SETTINGS_STORAGE_KEY);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      clearHostSettings();
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const rawSettings = obj["settings"];
    if (
      obj["version"] !== HOST_SETTINGS_STORAGE_VERSION ||
      typeof rawSettings !== "object" ||
      rawSettings === null ||
      Array.isArray(rawSettings)
    ) {
      clearHostSettings();
      return null;
    }
    return sanitizeHostSettings(
      rawSettings as Record<string, unknown>,
      DEFAULT_GAME_SETTINGS,
      countryOverride,
    );
  } catch (err) {
    reportDiagnostic("network.storage", err, {
      level: "debug",
      failureStage: "parse_host_settings",
      errorKind: classifyErrorKind(err),
    });
    clearHostSettings();
    return null;
  }
}

/**
 * Merges `patch` with any previously persisted host settings (or `DEFAULT_GAME_SETTINGS`),
 * validates every field, normalizes country-specific constraints, and persists to `localStorage`.
 */
export function saveHostSettings(patch: Partial<GameSettings>): boolean {
  const sanitized = sanitizeHostSettings(
    patch as Record<string, unknown>,
    loadHostSettings() ?? DEFAULT_GAME_SETTINGS,
  );
  const payload: StoredHostSettingsV1 = {
    version: HOST_SETTINGS_STORAGE_VERSION,
    settings: sanitized,
  };
  return writeStorageItem(
    getBrowserStorage("localStorage"),
    HOST_SETTINGS_STORAGE_KEY,
    JSON.stringify(payload),
  );
}

/* -------------------------------------------------------------------------- */
/* Solo & Daily Mid-Game Checkpoint Persistence (isolated from Host Session)  */
/* -------------------------------------------------------------------------- */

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
  const now = options?.now ?? Date.now();
  const maxAgeMs = options?.maxAgeMs ?? SOLO_DAILY_CHECKPOINT_TTL_MS;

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

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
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
