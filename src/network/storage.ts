/**
 * Safe sessionStorage & localStorage persistence with TTL pruning and private-mode guards.
 */

import { isValidReconnectToken, isValidRoomCode, sanitizeRoomCode } from "@/types";
import {
  DEFAULT_SESSION_TTL_MS,
  PLAYER_SESSION_STORAGE_KEY,
  SOLO_NICKNAME_STORAGE_KEY,
} from "./protocol";

export interface SavedPlayerSession {
  playerId: string;
  roomCode: string;
  nickname: string;
  reconnectToken?: string;
  savedAt: number;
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
    if (isValidReconnectToken(obj["reconnectToken"])) {
      session.reconnectToken = obj["reconnectToken"];
    }
    return session;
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
  if (isValidReconnectToken(session.reconnectToken)) {
    record.reconnectToken = session.reconnectToken;
  }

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

/**
 * Persists the player's preferred solo nickname in `localStorage`, decoupled from
 * multiplayer Join Room inputs. Removes the key if cleared to empty.
 */
export function saveSoloNickname(nickname: string): void {
  const local = getLocalStorage();
  if (!local) return;
  const trimmed = String(nickname || "")
    .trim()
    .slice(0, 18);
  try {
    if (!trimmed) {
      local.removeItem(SOLO_NICKNAME_STORAGE_KEY);
    } else {
      local.setItem(SOLO_NICKNAME_STORAGE_KEY, trimmed);
    }
  } catch {
    // Ignore storage errors in private browsing
  }
}

/**
 * Loads the persisted solo nickname preference from `localStorage`, or `null` if none.
 */
export function loadSoloNickname(): string | null {
  const local = getLocalStorage();
  if (!local) return null;
  try {
    const raw = local.getItem(SOLO_NICKNAME_STORAGE_KEY);
    if (!raw) return null;
    const trimmed = raw.trim().slice(0, 18);
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}
