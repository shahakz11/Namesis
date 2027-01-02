/**
 * Runtime room-code helpers and structural RoomState validator.
 *
 * Extracted from `src/types.ts` to keep core domain types lean and acyclic
 * while preserving the `src/types` architectural layer boundary.
 */

import {
  isFiniteNumber,
  isNonEmptyString,
  isSafeIdentifier,
  isUnsafePropertyKey,
  isValidTeamColor,
  isValidTeamCount,
} from "../shared/clientPrimitives.js";
import { isValidGameCountry } from "../shared/countries.js";
import {
  DEFAULT_GAME_SETTINGS,
  isValidResultsAutoAdvanceSec,
  type RoundPhase,
  type SanitizedRoomState,
} from "./types";

const VALID_PHASES: ReadonlySet<string> = new Set<RoundPhase>([
  "lobby",
  "countdown",
  "input",
  "finalizing",
  "results",
  "podium",
]);

const ROOM_CODE_REGEX = /^[A-Z0-9]{4,6}$/;
const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const ROOM_CODE_LENGTH = 5;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Generates an unambiguous 5-character room code (omits 0/O/1/I).
 * Uses `crypto.getRandomValues` when available for stronger collision resistance.
 */
export function generateRoomCode(): string {
  const chars: string[] = [];
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(ROOM_CODE_LENGTH);
    crypto.getRandomValues(bytes);
    for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
      chars.push(ROOM_CODE_ALPHABET.charAt((bytes[i] ?? 0) % ROOM_CODE_ALPHABET.length));
    }
    return chars.join("");
  }
  for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
    chars.push(ROOM_CODE_ALPHABET.charAt(Math.floor(Math.random() * ROOM_CODE_ALPHABET.length)));
  }
  return chars.join("");
}

/**
 * Validates and normalizes a room code (4-6 uppercase ASCII alphanumeric chars).
 */
export function sanitizeRoomCode(raw: string): string {
  return String(raw || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 6);
}

export function isValidRoomCode(code: string): boolean {
  return ROOM_CODE_REGEX.test(code);
}

/**
 * Shallow structural validation for a RoomState / SanitizedRoomState payload received over the wire.
 */
export function isValidRoomState(value: unknown): value is SanitizedRoomState {
  if (!isRecord(value)) return false;
  if (typeof value["code"] !== "string" || !ROOM_CODE_REGEX.test(value["code"])) return false;
  if (typeof value["phase"] !== "string" || !VALID_PHASES.has(value["phase"])) return false;
  if (!isFiniteNumber(value["round"]) || !Number.isInteger(value["round"]) || value["round"] < 1) {
    return false;
  }
  if (typeof value["constraint"] !== "string") return false;
  if (!Array.isArray(value["usedConstraints"])) return false;
  if (value["roundConstraints"] !== undefined) {
    if (!isRecord(value["roundConstraints"])) return false;
    for (const [roundKey, constraintVal] of Object.entries(value["roundConstraints"])) {
      if (isUnsafePropertyKey(roundKey)) return false;
      const parsedRound = Number(roundKey);
      if (!Number.isInteger(parsedRound) || parsedRound < 1 || String(parsedRound) !== roundKey) {
        return false;
      }
      if (!isNonEmptyString(constraintVal, 1, 64)) return false;
    }
  }
  const settings = value["settings"];
  if (!isRecord(settings)) return false;
  const isOptBool = (v: unknown): boolean => v === undefined || typeof v === "boolean";
  const isNonNegFinite = (v: unknown): v is number => isFiniteNumber(v) && v >= 0;
  const rawCountry = settings["country"];
  if (rawCountry === undefined) {
    if (!Object.isFrozen(settings) && Object.isExtensible(settings)) {
      settings["country"] = DEFAULT_GAME_SETTINGS.country;
    }
  } else if (!isValidGameCountry(rawCountry)) {
    return false;
  }
  if (
    settings["resultsAutoAdvanceSec"] !== undefined &&
    !isValidResultsAutoAdvanceSec(settings["resultsAutoAdvanceSec"])
  ) {
    return false;
  }
  if (
    !isOptBool(settings["allowSpectators"]) ||
    !isOptBool(settings["friendlyNicknames"]) ||
    !isOptBool(settings["finalRoundMultiplier"]) ||
    !isOptBool(settings["teamMode"])
  ) {
    return false;
  }
  if (settings["teamCount"] !== undefined && !isValidTeamCount(settings["teamCount"])) {
    return false;
  }
  if (
    !isNonNegFinite(value["roundRemainingMs"]) ||
    !isNonNegFinite(value["roundTotalDurationMs"])
  ) {
    return false;
  }
  if (typeof value["isPaused"] !== "boolean" || !isOptBool(value["isLocked"])) return false;
  if (!isNonNegFinite(value["roundToken"]) || typeof value["isFinalizingRound"] !== "boolean") {
    return false;
  }
  if (value["scoringError"] !== undefined && value["scoringError"] !== null) {
    const scoringError = value["scoringError"];
    if (!isRecord(scoringError)) return false;
    const errKind = scoringError["kind"];
    if (errKind !== "db_load_failed" && errKind !== "scoring_failed") return false;
    if (!isNonEmptyString(scoringError["message"], 1, 256)) return false;
    if (!isNonNegFinite(scoringError["occurredAt"])) return false;
  }
  if (value["skippedRounds"] !== undefined) {
    if (!Array.isArray(value["skippedRounds"])) return false;
    for (const roundNum of value["skippedRounds"]) {
      if (!isFiniteNumber(roundNum) || !Number.isInteger(roundNum) || roundNum < 1) {
        return false;
      }
    }
  }
  if (!isRecord(value["players"])) return false;
  for (const playerVal of Object.values(value["players"])) {
    if (!isRecord(playerVal)) continue;
    const missed = playerVal["consecutiveMissedRounds"];
    if (missed !== undefined && (!isNonNegFinite(missed) || !Number.isInteger(missed))) {
      return false;
    }
    if (!isOptBool(playerVal["isAfkBenched"])) return false;
    if (playerVal["teamId"] !== undefined && !isSafeIdentifier(playerVal["teamId"], 2, 64)) {
      return false;
    }
  }
  if (value["teams"] !== undefined) {
    if (!isRecord(value["teams"])) return false;
    for (const [teamKey, teamVal] of Object.entries(value["teams"])) {
      if (!isSafeIdentifier(teamKey, 2, 64) || !isRecord(teamVal)) return false;
      if (typeof teamVal["id"] !== "string" || teamVal["id"] !== teamKey) return false;
      if (!isNonEmptyString(teamVal["name"], 1, 32) || !isValidTeamColor(teamVal["color"])) {
        return false;
      }
    }
  }
  if (value["spectators"] !== undefined) {
    if (!isRecord(value["spectators"])) return false;
    for (const [specKey, specVal] of Object.entries(value["spectators"])) {
      if (!isSafeIdentifier(specKey, 2, 64) || !isRecord(specVal)) return false;
      if (typeof specVal["id"] !== "string" || specVal["id"] !== specKey) return false;
      if (!isNonEmptyString(specVal["nickname"], 1, 32)) return false;
      if (typeof specVal["connected"] !== "boolean" || !isNonNegFinite(specVal["joinedAt"])) {
        return false;
      }
    }
  }
  if (!isRecord(value["submissions"]) || !Array.isArray(value["submittedPlayerIds"])) return false;
  if (!isRecord(value["roundResults"])) return false;
  return isNonNegFinite(value["version"]) && isNonNegFinite(value["updatedAt"]);
}
