/**
 * Room state factory, secure wire sanitization (no guess leaks),
 * nickname disambiguation, and round completion checks.
 */

import type {
  GameSettings,
  Player,
  RoomState,
  RoundResult,
  SanitizedRoomState,
  Submission,
} from "@/types";
import { DEFAULT_GAME_SETTINGS } from "@/types";

const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const ROOM_CODE_LENGTH = 5;
const MAX_NICKNAME_LENGTH = 24;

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
      chars.push(ROOM_CODE_ALPHABET[bytes[i]! % ROOM_CODE_ALPHABET.length]!);
    }
    return chars.join("");
  }
  for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
    chars.push(ROOM_CODE_ALPHABET[Math.floor(Math.random() * ROOM_CODE_ALPHABET.length)]!);
  }
  return chars.join("");
}

/**
 * Initializes a fresh RoomState in `"lobby"` phase with merged defaults.
 */
export function createRoomState(code: string, settings: Partial<GameSettings> = {}): RoomState {
  const now = Date.now();
  const mergedSettings: GameSettings = { ...DEFAULT_GAME_SETTINGS, ...settings };
  return {
    code,
    phase: "lobby",
    round: 1,
    constraint: "none",
    usedConstraints: [],
    settings: mergedSettings,
    phaseStartedAt: null,
    roundEndsAt: null,
    roundRemainingMs: 0,
    roundTotalDurationMs: mergedSettings.roundDurationSec * 1000,
    isPaused: false,
    roundToken: 0,
    isFinalizingRound: false,
    players: {},
    submissions: {},
    submittedPlayerIds: [],
    roundResults: {},
    rarestOverall: null,
    mostCommonOverall: null,
    mostConsistentPlayer: null,
    totalDuplicateCollisions: 0,
    customDbCount: 0,
    version: 0,
    updatedAt: now,
  };
}

/**
 * Produces a wire-safe projection of `RoomState` for a specific peer.
 *
 * During `"countdown"`, `"input"`, and `"finalizing"`, strips ALL other players'
 * guesses for the current round and exposes ONLY `submittedPlayerIds` plus
 * `peerPlayerId`'s own submission (if any).
 */
export function sanitizeRoomForPeer(
  room: RoomState,
  peerPlayerId: string | null,
): SanitizedRoomState {
  const currentRoundSubs = room.submissions[room.round] ?? {};
  const submittedIds = Array.from(
    new Set<string>([...room.submittedPlayerIds, ...Object.keys(currentRoundSubs)]),
  );

  const currentRoundResults = room.roundResults[room.round];
  const prunedRoundResults: Record<number, RoundResult[]> =
    currentRoundResults !== undefined ? { [room.round]: currentRoundResults } : {};

  if (room.phase !== "countdown" && room.phase !== "input" && room.phase !== "finalizing") {
    const prunedSubmissions: Record<number, Record<string, Submission>> = room.submissions[
      room.round
    ] !== undefined
      ? { [room.round]: currentRoundSubs }
      : {};
    return {
      ...room,
      submissions: prunedSubmissions,
      roundResults: prunedRoundResults,
      submittedPlayerIds: submittedIds,
      sanitizedForPlayerId: peerPlayerId,
    };
  }

  const ownSub = peerPlayerId ? currentRoundSubs[peerPlayerId] : undefined;
  const filteredRoundSubs: Record<string, Submission> =
    ownSub && peerPlayerId ? { [peerPlayerId]: ownSub } : {};

  return {
    ...room,
    submissions: {
      [room.round]: filteredRoundSubs,
    },
    roundResults: prunedRoundResults,
    submittedPlayerIds: submittedIds,
    sanitizedForPlayerId: peerPlayerId,
  };
}

/**
 * Disambiguates a desired nickname against existing room players.
 * Example: `"נועה"` -> `"נועה 2"`, `"נועה 3"`, etc.
 */
export function disambiguateNickname(
  desired: string,
  players: Readonly<Record<string, Player>>,
  excludePlayerId?: string,
): string {
  const cleaned = String(desired ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, MAX_NICKNAME_LENGTH);

  const base = cleaned || "שחקן";
  const taken = new Set<string>();

  for (const player of Object.values(players)) {
    if (excludePlayerId && player.id === excludePlayerId) continue;
    taken.add(player.nickname.trim().toLowerCase());
  }

  if (!taken.has(base.toLowerCase())) {
    return base;
  }

  let suffix = 2;
  while (suffix < 10_000) {
    const suffixText = ` ${suffix}`;
    const maxBaseLen = Math.max(1, MAX_NICKNAME_LENGTH - suffixText.length);
    const candidate = `${base.slice(0, maxBaseLen).trimEnd()}${suffixText}`;
    if (!taken.has(candidate.toLowerCase())) {
      return candidate;
    }
    suffix += 1;
  }

  return `${base.slice(0, MAX_NICKNAME_LENGTH - 5)} ${Date.now() % 1000}`;
}

/**
 * Returns true when there is at least one active connected player (`!joinedMidRound`)
 * and every such player has submitted a guess for `room.round`.
 */
export function areAllActiveSubmitted(room: RoomState): boolean {
  const active = Object.values(room.players).filter((p) => !p.joinedMidRound && p.connected);
  if (active.length === 0) return false;
  const subs = room.submissions[room.round] ?? {};
  return active.every((p) => Boolean(subs[p.id]));
}
