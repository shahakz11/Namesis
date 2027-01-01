/**
 * Zero-dependency leaf helper for collecting known client-stored secrets
 * (nicknames, room codes, reconnect/host tokens) so both the lightweight
 * boot telemetry bridge and the full error/diagnostic reporters scrub
 * identical sensitive values before transmission.
 */

import { GAME_COUNTRIES } from "../../shared/countries.js";

const LOCAL_STORAGE = "localStorage" as const;
const SESSION_STORAGE = "sessionStorage" as const;
const KEY_PREFIX = "namesis_";
const KEY_SUFFIX = "_v1";

function storageKey(name: string): string {
  return `${KEY_PREFIX}${name}${KEY_SUFFIX}`;
}

const PLAYER_PROFILE_KEY = storageKey("player_profile");
const SOLO_NICKNAME_KEY = storageKey("solo_nickname");
const PLAYER_SESSION_KEY = storageKey("player_session");
const HOST_SESSION_KEY = storageKey("host_session");
const CHECKPOINT_STORAGE_BASE_KEYS = [
  storageKey("solo_checkpoint"),
  storageKey("daily_checkpoint"),
] as const;

const MIN_SENSITIVE_VALUE_LENGTH = 2;
const MIN_SENSITIVE_NICKNAME_LENGTH = 3;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function addSensitiveValue(
  target: Set<string>,
  raw: unknown,
  minLength: number = MIN_SENSITIVE_VALUE_LENGTH,
): void {
  if (typeof raw !== "string") return;
  const trimmed = raw.trim();
  if (trimmed.length >= minLength) {
    target.add(trimmed);
  }
}

function readStorageSafely(
  storageKind: typeof LOCAL_STORAGE | typeof SESSION_STORAGE,
  key: string,
): string | null {
  try {
    if (typeof window === "undefined") return null;
    const storage = window[storageKind];
    if (!storage) return null;
    return storage.getItem(key);
  } catch {
    // benign-catch: storage unavailable in restricted/private browsing
    return null;
  }
}

function readJsonObject(
  storageKind: typeof LOCAL_STORAGE | typeof SESSION_STORAGE,
  key: string,
): Record<string, unknown> | null {
  const raw = readStorageSafely(storageKind, key);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    // benign-catch: ignore corrupted storage entries while collecting secrets
    return null;
  }
}

function collectCheckpointSensitiveValues(target: Set<string>, key: string): void {
  const parsed = readJsonObject(LOCAL_STORAGE, key);
  if (!parsed) return;

  addSensitiveValue(target, parsed["hostNickname"], MIN_SENSITIVE_NICKNAME_LENGTH);

  for (const metaKey of ["soloChallenge", "dailyChallenge"] as const) {
    const meta = parsed[metaKey];
    const challenger = isPlainObject(meta) ? meta["challenger"] : null;
    if (isPlainObject(challenger)) {
      addSensitiveValue(target, challenger["challengerName"], MIN_SENSITIVE_NICKNAME_LENGTH);
    }
  }

  const room = parsed["room"];
  const players = isPlainObject(room) ? room["players"] : null;
  if (isPlainObject(players)) {
    for (const player of Object.values(players)) {
      if (isPlainObject(player)) {
        addSensitiveValue(target, player["nickname"], MIN_SENSITIVE_NICKNAME_LENGTH);
      }
    }
  }
}

export function collectKnownSensitiveStrings(extraSensitiveValues?: readonly string[]): string[] {
  const values = new Set<string>();

  if (extraSensitiveValues) {
    for (const item of extraSensitiveValues) {
      addSensitiveValue(values, item);
    }
  }

  addSensitiveValue(
    values,
    readStorageSafely(LOCAL_STORAGE, SOLO_NICKNAME_KEY),
    MIN_SENSITIVE_NICKNAME_LENGTH,
  );

  const profile = readJsonObject(LOCAL_STORAGE, PLAYER_PROFILE_KEY);
  if (profile) {
    addSensitiveValue(values, profile["nickname"], MIN_SENSITIVE_NICKNAME_LENGTH);
  }

  for (const kind of [LOCAL_STORAGE, SESSION_STORAGE] as const) {
    const playerSession = readJsonObject(kind, PLAYER_SESSION_KEY);
    if (playerSession) {
      addSensitiveValue(values, playerSession["nickname"], MIN_SENSITIVE_NICKNAME_LENGTH);
      addSensitiveValue(values, playerSession["reconnectToken"]);
      addSensitiveValue(values, playerSession["roomCode"]);
    }
  }

  const hostSession = readJsonObject(LOCAL_STORAGE, HOST_SESSION_KEY);
  if (hostSession) {
    addSensitiveValue(values, hostSession["hostNickname"], MIN_SENSITIVE_NICKNAME_LENGTH);
    addSensitiveValue(values, hostSession["relayHostToken"]);
    addSensitiveValue(values, hostSession["roomCode"]);
    const tokenMap = hostSession["playerReconnectTokens"];
    if (isPlainObject(tokenMap)) {
      for (const token of Object.values(tokenMap)) {
        addSensitiveValue(values, token);
      }
    }
  }

  for (const baseKey of CHECKPOINT_STORAGE_BASE_KEYS) {
    collectCheckpointSensitiveValues(values, baseKey);
    for (const country of GAME_COUNTRIES) {
      collectCheckpointSensitiveValues(values, `${baseKey}:${country}`);
    }
  }

  // Replace longer values first so substrings don't leave partial fragments behind.
  return Array.from(values).sort((a, b) => b.length - a.length);
}
