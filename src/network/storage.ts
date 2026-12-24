/**
 * Safe sessionStorage & localStorage persistence with TTL pruning and private-mode guards.
 */

import type { RoomState, SanitizedRoomState } from "@/types";
import { isValidRoomCode, isValidRoomState, sanitizeRoomCode } from "@/types";
import {
  DEFAULT_LOCAL_ROOM_TTL_MS,
  DEFAULT_SESSION_TTL_MS,
  HOST_SESSION_STORAGE_KEY,
  LOCAL_ROOM_STORAGE_PREFIX,
  PLAYER_SESSION_STORAGE_KEY,
} from "./protocol";

export interface SavedPlayerSession {
  playerId: string;
  roomCode: string;
  nickname: string;
  savedAt: number;
}

export interface SavedHostSession {
  roomCode: string;
  relayHostToken: string;
  hostNickname: string;
  localPlayerId: string | null;
  room: RoomState;
  savedAt: number;
}

interface StoredLocalRoomRecord {
  code: string;
  updatedAt: number;
  version: number;
  room: SanitizedRoomState;
}

function getSessionStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      return window.sessionStorage;
    }
    if (typeof globalThis !== "undefined" && "sessionStorage" in globalThis) {
      return globalThis.sessionStorage;
    }
  } catch {
    return null;
  }
  return null;
}

function getLocalStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis) {
      return globalThis.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function localRoomStorageKey(roomCode: string): string {
  return `${LOCAL_ROOM_STORAGE_PREFIX}${sanitizeRoomCode(roomCode)}`;
}

function parseStoredPlayerSession(
  raw: string,
  maxAgeMs: number,
): SavedPlayerSession | null {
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

    return { playerId, roomCode, nickname, savedAt };
  } catch {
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

  const local = getLocalStorage();
  if (local) {
    try {
      local.setItem(PLAYER_SESSION_STORAGE_KEY, JSON.stringify(record));
    } catch {
      // Ignore QuotaExceededError / SecurityError in private browsing
    }
  }

  // Clean up any legacy sessionStorage key so there is a single source of truth
  const legacySession = getSessionStorage();
  if (legacySession) {
    try {
      legacySession.removeItem(PLAYER_SESSION_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
  }
}

/**
 * Loads the persisted player session from `localStorage`, returning `null`
 * if absent, corrupted, invalid, or older than `maxAgeMs` (default 2 hours).
 * Migrates and cleans up any legacy `sessionStorage` key if present.
 */
export function loadPlayerSession(maxAgeMs = DEFAULT_SESSION_TTL_MS): SavedPlayerSession | null {
  const local = getLocalStorage();
  const legacySession = getSessionStorage();

  let rawLocal: string | null = null;
  if (local) {
    try {
      rawLocal = local.getItem(PLAYER_SESSION_STORAGE_KEY);
    } catch {
      rawLocal = null;
    }
  }

  if (rawLocal !== null) {
    const parsed = parseStoredPlayerSession(rawLocal, maxAgeMs);
    if (!parsed) {
      clearPlayerSession();
      return null;
    }
    // Clean up any leftover legacy sessionStorage entry
    if (legacySession) {
      try {
        legacySession.removeItem(PLAYER_SESSION_STORAGE_KEY);
      } catch {
        // Ignore
      }
    }
    return parsed;
  }

  // Backward-compatible one-time migration from legacy sessionStorage key
  if (legacySession) {
    let rawLegacy: string | null = null;
    try {
      rawLegacy = legacySession.getItem(PLAYER_SESSION_STORAGE_KEY);
    } catch {
      rawLegacy = null;
    }

    if (rawLegacy !== null) {
      const parsed = parseStoredPlayerSession(rawLegacy, maxAgeMs);
      try {
        legacySession.removeItem(PLAYER_SESSION_STORAGE_KEY);
      } catch {
        // Ignore
      }
      if (!parsed) {
        clearPlayerSession();
        return null;
      }
      // Persist migrated session into localStorage
      if (local) {
        try {
          local.setItem(PLAYER_SESSION_STORAGE_KEY, JSON.stringify(parsed));
        } catch {
          // Ignore
        }
      }
      return parsed;
    }
  }

  return null;
}

/**
 * Clears any persisted player session from both `localStorage` and legacy `sessionStorage`.
 */
export function clearPlayerSession(): void {
  const local = getLocalStorage();
  if (local) {
    try {
      local.removeItem(PLAYER_SESSION_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
  }

  const legacySession = getSessionStorage();
  if (legacySession) {
    try {
      legacySession.removeItem(PLAYER_SESSION_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
  }
}

function parseStoredHostSession(
  raw: string,
  maxAgeMs: number,
): SavedHostSession | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const roomCode = typeof obj["roomCode"] === "string" ? sanitizeRoomCode(obj["roomCode"]) : "";
    const relayHostToken =
      typeof obj["relayHostToken"] === "string" ? obj["relayHostToken"].trim() : null;
    const hostNickname =
      typeof obj["hostNickname"] === "string" ? obj["hostNickname"].trim() : "";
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

    return {
      roomCode,
      relayHostToken,
      hostNickname: (hostNickname || "מארח").slice(0, 24),
      localPlayerId,
      room: candidateRoom,
      savedAt,
    };
  } catch {
    return null;
  }
}

/**
 * Persists the active host session (credentials + full authoritative RoomState)
 * in `localStorage` so an accidental host tab reload can resume the live room.
 */
export function saveHostSession(session: SavedHostSession): void {
  const cleanCode = sanitizeRoomCode(session.roomCode);
  if (
    !isValidRoomCode(cleanCode) ||
    !isValidRoomState(session.room) ||
    session.room.code !== cleanCode
  ) {
    return;
  }

  const relayHostToken = String(session.relayHostToken || "").trim().slice(0, 128);
  const hostNickname = (String(session.hostNickname || "").trim() || "מארח").slice(0, 24);
  const localPlayerId =
    typeof session.localPlayerId === "string" && session.localPlayerId.trim().length > 0
      ? session.localPlayerId.trim().slice(0, 64)
      : null;

  const record: SavedHostSession = {
    roomCode: cleanCode,
    relayHostToken,
    hostNickname,
    localPlayerId,
    room: session.room,
    savedAt: Number.isFinite(session.savedAt) ? session.savedAt : Date.now(),
  };

  const local = getLocalStorage();
  if (local) {
    try {
      local.setItem(HOST_SESSION_STORAGE_KEY, JSON.stringify(record));
    } catch {
      // Ignore QuotaExceededError / SecurityError in private browsing
    }
  }
}

/**
 * Loads the persisted host session from `localStorage`, returning `null`
 * if absent, corrupted, invalid, or older than `maxAgeMs` (default 2 hours).
 * Automatically prunes expired or corrupted records without throwing.
 */
export function loadHostSession(maxAgeMs = DEFAULT_SESSION_TTL_MS): SavedHostSession | null {
  const local = getLocalStorage();
  if (!local) return null;

  let raw: string | null = null;
  try {
    raw = local.getItem(HOST_SESSION_STORAGE_KEY);
  } catch {
    return null;
  }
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
  const local = getLocalStorage();
  if (local) {
    try {
      local.removeItem(HOST_SESSION_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
  }
}

/**
 * Stores a wire-sanitized room snapshot with timestamp in `localStorage`.
 * Always pass a sanitized snapshot so no secret guesses are persisted during `"input"`.
 */
export function saveLocalRoomSnapshot(room: RoomState | SanitizedRoomState): void {
  const storage = getLocalStorage();
  if (!storage) return;
  if (!isValidRoomCode(room.code)) return;

  const updatedAt = Number.isFinite(room.updatedAt) && room.updatedAt > 0 ? room.updatedAt : Date.now();
  const record: StoredLocalRoomRecord = {
    code: room.code,
    updatedAt,
    version: room.version,
    room,
  };

  try {
    storage.setItem(localRoomStorageKey(room.code), JSON.stringify(record));
  } catch {
    // Ignore quota/security errors
  }
}

/**
 * Reads a persisted local room snapshot if present, valid, and within TTL.
 * Automatically deletes stale or corrupted records.
 */
export function loadLocalRoomSnapshot(
  roomCode: string,
  maxAgeMs = DEFAULT_LOCAL_ROOM_TTL_MS,
): SanitizedRoomState | null {
  const storage = getLocalStorage();
  if (!storage) return null;

  const cleanCode = sanitizeRoomCode(roomCode);
  if (!isValidRoomCode(cleanCode)) return null;

  const key = localRoomStorageKey(cleanCode);
  let raw: string | null = null;
  try {
    raw = storage.getItem(key);
  } catch {
    return null;
  }
  if (!raw) return null;

  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      storage.removeItem(key);
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const candidateRoom = "room" in obj ? obj["room"] : obj;
    const updatedAt =
      typeof obj["updatedAt"] === "number"
        ? obj["updatedAt"]
        : typeof (candidateRoom as Record<string, unknown> | null)?.["updatedAt"] === "number"
          ? ((candidateRoom as Record<string, unknown>)["updatedAt"] as number)
          : NaN;

    if (
      !Number.isFinite(updatedAt) ||
      Date.now() - updatedAt > maxAgeMs ||
      !isValidRoomState(candidateRoom) ||
      candidateRoom.code !== cleanCode
    ) {
      storage.removeItem(key);
      return null;
    }

    return candidateRoom;
  } catch {
    try {
      storage.removeItem(key);
    } catch {
      // Ignore
    }
    return null;
  }
}

/**
 * Removes a local room snapshot from `localStorage`.
 */
export function removeLocalRoomSnapshot(roomCode: string): void {
  const storage = getLocalStorage();
  if (!storage) return;
  const cleanCode = sanitizeRoomCode(roomCode);
  if (!isValidRoomCode(cleanCode)) return;
  try {
    storage.removeItem(localRoomStorageKey(cleanCode));
  } catch {
    // Ignore
  }
}

/**
 * Scans `localStorage` for `namesis_room_*` keys and removes any stale, invalid,
 * or corrupted snapshots older than `maxAgeMs` (default 6 hours).
 */
export function cleanupStaleLocalRooms(maxAgeMs = DEFAULT_LOCAL_ROOM_TTL_MS): void {
  const storage = getLocalStorage();
  if (!storage) return;

  const now = Date.now();
  const keysToInspect: string[] = [];

  try {
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (key && key.startsWith(LOCAL_ROOM_STORAGE_PREFIX)) {
        keysToInspect.push(key);
      }
    }
  } catch {
    return;
  }

  for (const key of keysToInspect) {
    let shouldDelete = false;
    try {
      const raw = storage.getItem(key);
      if (!raw) {
        shouldDelete = true;
      } else {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          shouldDelete = true;
        } else {
          const obj = parsed as Record<string, unknown>;
          const candidateRoom = "room" in obj ? obj["room"] : obj;
          const updatedAt =
            typeof obj["updatedAt"] === "number"
              ? obj["updatedAt"]
              : typeof (candidateRoom as Record<string, unknown> | null)?.["updatedAt"] === "number"
                ? ((candidateRoom as Record<string, unknown>)["updatedAt"] as number)
                : NaN;

          if (
            !Number.isFinite(updatedAt) ||
            now - updatedAt > maxAgeMs ||
            !isValidRoomState(candidateRoom)
          ) {
            shouldDelete = true;
          }
        }
      }
    } catch {
      shouldDelete = true;
    }

    if (shouldDelete) {
      try {
        storage.removeItem(key);
      } catch {
        // Ignore
      }
    }
  }
}
