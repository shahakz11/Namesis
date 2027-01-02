/**
 * Player and host session persistence with TTL pruning and legacy
 * `sessionStorage` migration.
 */

import { classifyErrorKind, reportDiagnostic } from "@/telemetry/bootBridge";
import {
  type AvatarColor,
  type AvatarEmoji,
  isValidAvatarColor,
  isValidAvatarEmoji,
  isValidReconnectToken,
  type RoomState,
} from "@/types";
import { isValidRoomCode, isValidRoomState, sanitizeRoomCode } from "@/typesValidators";
import {
  DEFAULT_SESSION_TTL_MS,
  HOST_SESSION_STORAGE_KEY,
  PLAYER_SESSION_STORAGE_KEY,
} from "../storageKeys";
import { getBrowserStorage, readStorageItem, removeStorageItem, writeStorageItem } from "./core";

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
