/**
 * Client-local storage for spectator / mid-round shadow play-along guesses.
 *
 * Kept completely free of engine imports so `input.ts` and `app.ts` never pull
 * `database.ts` or `scoring.ts` into the initial bundle or input chunk.
 */

import { SHADOW_GUESS_STORAGE_KEY } from "@/network/storageKeys";

interface StoredShadowGuess {
  roomCode: string;
  round: number;
  rawName: string;
  lockedAt: number;
}

let inMemoryShadowGuess: StoredShadowGuess | null = null;

function getSessionStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      return window.sessionStorage;
    }
    if (typeof globalThis !== "undefined" && "sessionStorage" in globalThis) {
      return globalThis.sessionStorage;
    }
  } catch {
    // benign-catch: sessionStorage access may throw SecurityError in restricted browsing contexts
    return null;
  }
  return null;
}

function normalizeRoomCode(roomCode: string): string {
  return roomCode.trim().toUpperCase();
}

function parseStoredEntry(raw: string): StoredShadowGuess | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const roomCode = typeof obj["roomCode"] === "string" ? normalizeRoomCode(obj["roomCode"]) : "";
    const round = typeof obj["round"] === "number" ? obj["round"] : Number.NaN;
    const rawName = typeof obj["rawName"] === "string" ? obj["rawName"].trim() : "";
    const lockedAt = typeof obj["lockedAt"] === "number" ? obj["lockedAt"] : Date.now();
    if (!roomCode || !Number.isInteger(round) || round < 1 || !rawName) {
      return null;
    }
    return { roomCode, round, rawName, lockedAt };
  } catch {
    // benign-catch: malformed sessionStorage JSON is safely discarded
    return null;
  }
}

function readStoredEntry(): StoredShadowGuess | null {
  if (inMemoryShadowGuess) {
    return inMemoryShadowGuess;
  }
  const storage = getSessionStorage();
  if (!storage) {
    return null;
  }
  try {
    const raw = storage.getItem(SHADOW_GUESS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = parseStoredEntry(raw);
    if (!parsed) {
      storage.removeItem(SHADOW_GUESS_STORAGE_KEY);
      return null;
    }
    inMemoryShadowGuess = parsed;
    return parsed;
  } catch {
    // benign-catch: sessionStorage read/remove may fail in restricted browsing contexts
    return null;
  }
}

/**
 * Saves a locked local shadow guess for the given room and round.
 */
export function saveShadowGuess(roomCode: string, round: number, rawName: string): void {
  const code = normalizeRoomCode(roomCode);
  const trimmed = rawName.trim();
  if (!code || !Number.isInteger(round) || round < 1 || !trimmed) {
    clearShadowGuess();
    return;
  }
  const entry: StoredShadowGuess = {
    roomCode: code,
    round,
    rawName: trimmed,
    lockedAt: Date.now(),
  };
  inMemoryShadowGuess = entry;
  const storage = getSessionStorage();
  if (storage) {
    try {
      storage.setItem(SHADOW_GUESS_STORAGE_KEY, JSON.stringify(entry));
    } catch {
      // benign-catch: ignore QuotaExceededError / SecurityError in private browsing
    }
  }
}

/**
 * Loads the locked local shadow guess for `(roomCode, round)`, or `null` if none exists
 * (clearing any stale entry from another room or round).
 */
export function loadShadowGuess(roomCode: string, round: number): string | null {
  const code = normalizeRoomCode(roomCode);
  if (!code || !Number.isInteger(round) || round < 1) {
    return null;
  }
  const entry = readStoredEntry();
  if (!entry) {
    return null;
  }
  if (entry.roomCode !== code || entry.round !== round) {
    clearShadowGuess();
    return null;
  }
  return entry.rawName;
}

/**
 * Clears any saved local shadow guess from memory and `sessionStorage`.
 */
export function clearShadowGuess(): void {
  inMemoryShadowGuess = null;
  const storage = getSessionStorage();
  if (storage) {
    try {
      storage.removeItem(SHADOW_GUESS_STORAGE_KEY);
    } catch {
      // benign-catch: ignore sessionStorage removal errors in restricted browsing contexts
    }
  }
}

/**
 * Clears the stored shadow guess if it belongs to a different room or round.
 */
export function pruneShadowGuessForRoomRound(roomCode: string, round: number): void {
  const code = normalizeRoomCode(roomCode);
  const entry = readStoredEntry();
  if (!entry) return;
  if (!code || entry.roomCode !== code || entry.round !== round) {
    clearShadowGuess();
  }
}
