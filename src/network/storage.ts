/**
 * Safe sessionStorage & localStorage persistence with TTL pruning and private-mode guards.
 */

import { getDailyDateKey, getPreviousDateKey, isValidDailyDateKey } from "@/engine/dailyDate";
import type { DailyRoundOutcome } from "@/engine/dailyRarity";
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/diagnostics";
import {
  type AvatarColor,
  type AvatarEmoji,
  type ConstraintId,
  type CountryCode,
  DEFAULT_COUNTRY_CODE,
  type GameCountry,
  getActiveConstraintIdsForCountry,
  getOwnRecordValue,
  isValidAvatarColor,
  isValidAvatarEmoji,
  isValidReconnectToken,
  isValidRoomCode,
  isValidRoomState,
  type PlayerAvatar,
  type RoomState,
  type RoundResult,
  resolveGameCountry,
  sanitizeRoomCode,
} from "@/types";
import {
  DAILY_CHALLENGE_STORAGE_KEY,
  DEFAULT_SESSION_TTL_MS,
  getCustomRulePresetsStorageKey,
  getDailyChallengeStorageKey,
  getSoloCareerStatsStorageKey,
  HOST_SESSION_STORAGE_KEY,
  PLAYER_AVATAR_STORAGE_KEY,
  PLAYER_PROFILE_STORAGE_KEY,
  PLAYER_SESSION_STORAGE_KEY,
  PWA_INSTALL_DISMISS_COOLDOWN_MS,
  PWA_INSTALL_DISMISSED_AT_STORAGE_KEY,
  SOLO_CAREER_STATS_STORAGE_KEY,
  SOLO_NICKNAME_STORAGE_KEY,
  UI_LANG_STORAGE_KEY,
} from "./storageKeys";
import { sanitizeRulePresetName } from "./url";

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

function getBrowserStorage(kind: "localStorage" | "sessionStorage"): Storage | null {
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

function readStorageItem(storage: Storage | null, key: string): string | null {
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

function writeStorageItem(storage: Storage | null, key: string, value: string): boolean {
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

function removeStorageItem(storage: Storage | null, key: string): void {
  if (!storage) {
    return;
  }
  try {
    storage.removeItem(key);
  } catch {
    // benign-catch: ignore storage removal errors in restricted environments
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

function sanitizeRelayPlayerSenders(input: unknown): Record<string, string> | undefined {
  return sanitizeBoundedRecord(input, (value) => {
    const cleanVal = typeof value === "string" ? value.trim() : "";
    return cleanVal.length >= 2 && cleanVal.length <= 128 ? cleanVal : null;
  });
}

function sanitizePlayerReconnectTokens(input: unknown): Record<string, string> | undefined {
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

interface PlayerProfile {
  nickname: string | null;
  avatar: PlayerAvatar | null;
}

interface PlayerProfilePatch {
  nickname?: string | null;
  avatar?: PlayerAvatar | null;
}

function sanitizeProfileNickname(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().slice(0, 18);
  return trimmed.length > 0 ? trimmed : null;
}

function parseAvatarObject(raw: unknown): PlayerAvatar | null {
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
 * `PLAYER_AVATAR_STORAGE_KEY` synchronized for backward compatibility.
 */
export function savePlayerProfile(patch: PlayerProfilePatch): PlayerProfile {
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

  if (nextNickname === null && nextAvatar === null) {
    removeStorageItem(local, PLAYER_PROFILE_STORAGE_KEY);
  } else {
    writeStorageItem(
      local,
      PLAYER_PROFILE_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        nickname: nextNickname,
        avatar: nextAvatar,
      }),
    );
  }

  if (patch.nickname !== undefined) {
    if (nextNickname) {
      writeStorageItem(local, SOLO_NICKNAME_STORAGE_KEY, nextNickname);
    } else {
      removeStorageItem(local, SOLO_NICKNAME_STORAGE_KEY);
    }
  }

  if (patch.avatar !== undefined) {
    if (nextAvatar) {
      writeStorageItem(
        local,
        PLAYER_AVATAR_STORAGE_KEY,
        JSON.stringify({ emoji: nextAvatar.emoji, color: nextAvatar.color }),
      );
    } else {
      removeStorageItem(local, PLAYER_AVATAR_STORAGE_KEY);
    }
  }

  return nextProfile;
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

interface SoloMatchRecordInput {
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

function sanitizeSoloRarestName(raw: unknown): SoloRarestNameRecord | null {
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

function createEmptySoloCareerStats(now: number = Date.now()): SoloCareerStats {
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

function parseSoloCareerStats(raw: string): SoloCareerStats | null {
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
 * Clears persisted solo career statistics from `localStorage` for `country`.
 */
export function clearSoloCareerStats(country: CountryCode = DEFAULT_COUNTRY_CODE): void {
  const local = getBrowserStorage("localStorage");
  removeStorageItem(local, getSoloCareerStatsStorageKey(country));
  if (country === DEFAULT_COUNTRY_CODE) {
    removeStorageItem(local, SOLO_CAREER_STATS_STORAGE_KEY);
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

const MAX_DAILY_HISTORY_ENTRIES = 90;

export interface DailyChallengeResult {
  dateKey: string;
  puzzleNumber: number;
  score: number;
  rank: number;
  rounds: DailyRoundOutcome[];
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

interface DailyChallengeRecordInput {
  dateKey: string;
  puzzleNumber: number;
  score: number;
  rank: number;
  rounds: readonly DailyRoundOutcome[];
}

interface DailyChallengeRecordOutput {
  state: DailyChallengeStorage;
  result: DailyChallengeResult;
  alreadyCompleted: boolean;
}

function createEmptyDailyChallengeStorage(now: number = Date.now()): DailyChallengeStorage {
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

function sanitizeDailyChallengeResult(raw: unknown): DailyChallengeResult | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const dateKey = obj["dateKey"];
  const puzzleNumber = obj["puzzleNumber"];
  const score = obj["score"];
  const rank = obj["rank"];
  const roundsRaw = obj["rounds"];
  const completedAt = obj["completedAt"];

  if (!isValidDailyDateKey(dateKey)) return null;
  if (!isNonNegativeSafeInt(puzzleNumber) || puzzleNumber < 1) return null;
  if (!isNonNegativeSafeInt(score)) return null;
  if (!isNonNegativeSafeInt(rank) || rank < 1) return null;
  if (!Array.isArray(roundsRaw) || roundsRaw.length === 0 || roundsRaw.length > 10) return null;
  if (!isNonNegativeSafeInt(completedAt)) return null;

  return {
    dateKey,
    puzzleNumber,
    score,
    rank,
    rounds: roundsRaw.map(sanitizeDailyRoundOutcome),
    completedAt,
  };
}

function pruneDailyHistory(
  history: Record<string, DailyChallengeResult>,
): Record<string, DailyChallengeResult> {
  const keys = Object.keys(history).sort();
  if (keys.length <= MAX_DAILY_HISTORY_ENTRIES) {
    return history;
  }
  const keepKeys = keys.slice(keys.length - MAX_DAILY_HISTORY_ENTRIES);
  const pruned: Record<string, DailyChallengeResult> = {};
  for (const key of keepKeys) {
    const entry = getOwnRecordValue(history, key);
    if (entry) {
      pruned[key] = entry;
    }
  }
  return pruned;
}

function parseDailyChallengeStorage(raw: string): DailyChallengeStorage | null {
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
  for (const [key, value] of Object.entries(rawHistory as Record<string, unknown>)) {
    if (!isValidDailyDateKey(key)) continue;
    const sanitized = sanitizeDailyChallengeResult(value);
    if (sanitized && sanitized.dateKey === key) {
      history[key] = sanitized;
    }
  }

  return {
    version: 1,
    currentStreak,
    bestStreak: Math.max(bestStreak, currentStreak),
    lastCompletedDateKey,
    history: pruneDailyHistory(history),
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
    return parseDailyChallengeStorage(raw) ?? createEmptyDailyChallengeStorage(now);
  }

  if (country === DEFAULT_COUNTRY_CODE) {
    const legacyRaw = readStorageItem(local, DAILY_CHALLENGE_STORAGE_KEY);
    if (legacyRaw !== null) {
      const migrated = parseDailyChallengeStorage(legacyRaw);
      if (migrated) {
        writeStorageItem(local, scopedKey, JSON.stringify(migrated));
        removeStorageItem(local, DAILY_CHALLENGE_STORAGE_KEY);
        return migrated;
      }
      return createEmptyDailyChallengeStorage(now);
    }
  }

  return createEmptyDailyChallengeStorage(now);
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
 * Removes persisted Daily Challenge state from `localStorage` for `country`.
 */
export function clearDailyChallengeState(country: CountryCode = DEFAULT_COUNTRY_CODE): void {
  const local = getBrowserStorage("localStorage");
  removeStorageItem(local, getDailyChallengeStorageKey(country));
  if (country === DEFAULT_COUNTRY_CODE) {
    removeStorageItem(local, DAILY_CHALLENGE_STORAGE_KEY);
  }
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

export type StoredUiLanguage = "he" | "en";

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
 * Removes any persisted UI language preference from `localStorage`.
 */
export function clearUiLanguage(): void {
  const storage = getBrowserStorage("localStorage");
  removeStorageItem(storage, UI_LANG_STORAGE_KEY);
}

/**
 * Safely reads the timestamp (ms since epoch) when the user last dismissed
 * the contextual Podium PWA install prompt, or `null` if absent/invalid/blocked.
 */
export function loadPwaInstallDismissedAt(): number | null {
  const storage = getBrowserStorage("localStorage");
  const raw = readStorageItem(storage, PWA_INSTALL_DISMISSED_AT_STORAGE_KEY);
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return null;
  }
  return parsed;
}

/**
 * Safely persists the Podium PWA install prompt dismissal timestamp to
 * `localStorage`, guarding against private-browsing and quota errors.
 */
export function savePwaInstallDismissedAt(timestamp: number = Date.now()): boolean {
  const safeTs =
    typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp >= 0
      ? Math.floor(timestamp)
      : Date.now();
  const storage = getBrowserStorage("localStorage");
  return writeStorageItem(storage, PWA_INSTALL_DISMISSED_AT_STORAGE_KEY, String(safeTs));
}

/**
 * Removes any persisted Podium PWA install prompt dismissal timestamp from `localStorage`.
 */
export function clearPwaInstallDismissedAt(): void {
  const storage = getBrowserStorage("localStorage");
  removeStorageItem(storage, PWA_INSTALL_DISMISSED_AT_STORAGE_KEY);
}

/**
 * Returns `true` when the Podium PWA install prompt was dismissed within `cooldownMs`
 * (default 14 days). Returns `false` if never dismissed, expired, or storage is blocked.
 */
export function isPwaInstallPromptInCooldown(
  now: number = Date.now(),
  cooldownMs: number = PWA_INSTALL_DISMISS_COOLDOWN_MS,
): boolean {
  const dismissedAt = loadPwaInstallDismissedAt();
  if (dismissedAt === null) {
    return false;
  }
  const safeNow = typeof now === "number" && Number.isFinite(now) ? now : Date.now();
  const elapsed = safeNow - dismissedAt;
  return elapsed >= 0 && elapsed < cooldownMs;
}

export const MAX_SAVED_RULE_PRESETS_PER_COUNTRY = 12;

export interface SavedRulePreset {
  id: string;
  name: string;
  country: GameCountry;
  ruleIds: ConstraintId[];
  updatedAt: number;
}

export type SaveRulePresetErrorReason = "invalid_name" | "empty_rules" | "limit_reached";

export interface SaveRulePresetResult {
  presets: SavedRulePreset[];
  saved: SavedRulePreset | null;
  reason?: SaveRulePresetErrorReason;
}

function normalizePresetRuleIds(ruleIds: unknown, country: GameCountry): ConstraintId[] {
  if (!Array.isArray(ruleIds) || ruleIds.length === 0) return [];
  const activeIds = getActiveConstraintIdsForCountry(country);
  const selected = new Set<ConstraintId>();
  for (const rawId of ruleIds) {
    if (typeof rawId === "string") {
      selected.add(rawId as ConstraintId);
    }
  }
  return activeIds.filter((id) => selected.has(id));
}

function generateRulePresetId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `rp_${crypto.randomUUID().slice(0, 10)}`;
    }
  } catch {
    // Fallback below
  }
  return `rp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function parseStoredRulePresets(raw: string, country: GameCountry): SavedRulePreset[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seenIds = new Set<string>();
    const results: SavedRulePreset[] = [];
    for (const item of parsed) {
      if (results.length >= MAX_SAVED_RULE_PRESETS_PER_COUNTRY) break;
      if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      const rawId = typeof obj["id"] === "string" ? obj["id"].trim() : "";
      if (!rawId || rawId.length > 48 || seenIds.has(rawId)) continue;
      const safeName = sanitizeRulePresetName(obj["name"]);
      if (!safeName) continue;
      const normalizedRules = normalizePresetRuleIds(obj["ruleIds"], country);
      if (normalizedRules.length === 0) continue;
      const updatedAt =
        typeof obj["updatedAt"] === "number" &&
        Number.isFinite(obj["updatedAt"]) &&
        obj["updatedAt"] >= 0
          ? Math.floor(obj["updatedAt"])
          : 0;
      seenIds.add(rawId);
      results.push({
        id: rawId,
        name: safeName,
        country,
        ruleIds: normalizedRules,
        updatedAt,
      });
    }
    return results;
  } catch {
    return [];
  }
}

/**
 * Safely loads saved custom rule presets for a specific country pack from `localStorage`.
 * Filters out malformed records, unknown rules, and caps results at 12 per country.
 */
export function loadRulePresets(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  storageOverride?: Storage | null,
): SavedRulePreset[] {
  const resolvedCountry = resolveGameCountry(country);
  const storage =
    storageOverride === undefined ? getBrowserStorage("localStorage") : storageOverride;
  const raw = readStorageItem(storage, getCustomRulePresetsStorageKey(resolvedCountry));
  if (!raw) return [];
  return parseStoredRulePresets(raw, resolvedCountry);
}

/**
 * Saves or updates a named custom rule preset for a country pack in `localStorage`.
 * Overwrites an existing preset when `id` or case-insensitive `name` matches; enforces
 * the 12-preset per-country cap for new entries.
 */
export function saveRulePreset(
  input: {
    name: string;
    country: CountryCode;
    ruleIds: readonly ConstraintId[];
    id?: string;
  },
  storageOverride?: Storage | null,
): SaveRulePresetResult {
  const resolvedCountry = resolveGameCountry(input.country);
  const storage =
    storageOverride === undefined ? getBrowserStorage("localStorage") : storageOverride;
  const existing = loadRulePresets(resolvedCountry, storage);

  const safeName = sanitizeRulePresetName(input.name);
  if (!safeName) {
    return { presets: existing, saved: null, reason: "invalid_name" };
  }

  const normalizedRules = normalizePresetRuleIds(input.ruleIds, resolvedCountry);
  if (normalizedRules.length === 0) {
    return { presets: existing, saved: null, reason: "empty_rules" };
  }

  const nameKey = safeName.toLocaleLowerCase();
  const matchIdx = existing.findIndex(
    (preset) => (input.id && preset.id === input.id) || preset.name.toLocaleLowerCase() === nameKey,
  );

  if (matchIdx < 0 && existing.length >= MAX_SAVED_RULE_PRESETS_PER_COUNTRY) {
    return { presets: existing, saved: null, reason: "limit_reached" };
  }

  const existingMatch = matchIdx >= 0 ? existing[matchIdx] : undefined;
  const saved: SavedRulePreset = {
    id: existingMatch?.id ?? (input.id?.trim() || generateRulePresetId()),
    name: safeName,
    country: resolvedCountry,
    ruleIds: normalizedRules,
    updatedAt: Date.now(),
  };

  const next = [saved, ...existing.filter((_, idx) => idx !== matchIdx)].slice(
    0,
    MAX_SAVED_RULE_PRESETS_PER_COUNTRY,
  );

  writeStorageItem(storage, getCustomRulePresetsStorageKey(resolvedCountry), JSON.stringify(next));
  return { presets: next, saved };
}

/**
 * Deletes a saved custom rule preset by `id` for the specified country pack.
 */
export function deleteRulePreset(
  presetId: string,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  storageOverride?: Storage | null,
): SavedRulePreset[] {
  const resolvedCountry = resolveGameCountry(country);
  const storage =
    storageOverride === undefined ? getBrowserStorage("localStorage") : storageOverride;
  const existing = loadRulePresets(resolvedCountry, storage);
  const next = existing.filter((preset) => preset.id !== presetId);
  const key = getCustomRulePresetsStorageKey(resolvedCountry);
  if (next.length === 0) {
    removeStorageItem(storage, key);
  } else {
    writeStorageItem(storage, key, JSON.stringify(next));
  }
  return next;
}

/**
 * Removes all saved custom rule presets for the specified country pack.
 */
export function clearRulePresets(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  storageOverride?: Storage | null,
): void {
  const resolvedCountry = resolveGameCountry(country);
  const storage =
    storageOverride === undefined ? getBrowserStorage("localStorage") : storageOverride;
  removeStorageItem(storage, getCustomRulePresetsStorageKey(resolvedCountry));
}
