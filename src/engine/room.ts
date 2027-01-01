/**
 * Room state factory, secure wire sanitization (no guess leaks),
 * nickname disambiguation, and round completion checks.
 */

import type {
  ConstraintId,
  GameSettings,
  Player,
  RoomState,
  RoundResult,
  SanitizedRoomState,
  Submission,
  UiLocale,
} from "@/types";
import {
  DEFAULT_GAME_SETTINGS,
  DEFAULT_UI_LOCALE,
  getOwnRecordValue,
  isUnsafePropertyKey,
  resolveGameCountry,
} from "@/types";

export { generateRoomCode } from "@/types";

const MAX_NICKNAME_LENGTH = 24;

/**
 * Initializes a fresh RoomState in `"lobby"` phase with merged defaults.
 */
export function createRoomState(code: string, settings: Partial<GameSettings> = {}): RoomState {
  const now = Date.now();
  const mergedSettings: GameSettings = {
    ...DEFAULT_GAME_SETTINGS,
    ...settings,
    country: resolveGameCountry(settings.country),
  };
  return {
    code,
    phase: "lobby",
    round: 1,
    constraint: "none",
    usedConstraints: [],
    roundConstraints: {},
    settings: mergedSettings,
    phaseStartedAt: null,
    roundEndsAt: null,
    roundRemainingMs: 0,
    roundTotalDurationMs: mergedSettings.roundDurationSec * 1000,
    isPaused: false,
    isLocked: false,
    roundToken: 0,
    isFinalizingRound: false,
    scoringError: null,
    skippedRounds: [],
    players: {},
    spectators: {},
    submissions: {},
    submittedPlayerIds: [],
    roundResults: {},
    rarestOverall: null,
    mostCommonOverall: null,
    mostConsistentPlayer: null,
    totalDuplicateCollisions: 0,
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

  const currentRoundConstraint = room.roundConstraints
    ? getOwnRecordValue(room.roundConstraints as Record<string, ConstraintId>, String(room.round))
    : undefined;
  const prunedRoundConstraints: Record<number, ConstraintId> =
    currentRoundConstraint !== undefined ? { [room.round]: currentRoundConstraint } : {};

  if (room.phase === "podium") {
    return {
      ...room,
      submissions: {},
      roundResults: { ...room.roundResults },
      roundConstraints: { ...(room.roundConstraints ?? {}) },
      submittedPlayerIds: submittedIds,
      sanitizedForPlayerId: peerPlayerId,
    };
  }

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
      roundConstraints: prunedRoundConstraints,
      submittedPlayerIds: submittedIds,
      sanitizedForPlayerId: peerPlayerId,
    };
  }

  const isSpectatorPeer = Boolean(
    peerPlayerId &&
      !isUnsafePropertyKey(peerPlayerId) &&
      getOwnRecordValue(room.spectators, peerPlayerId) !== undefined,
  );
  const ownSub =
    !isSpectatorPeer && peerPlayerId && !isUnsafePropertyKey(peerPlayerId)
      ? getOwnRecordValue(currentRoundSubs, peerPlayerId)
      : undefined;
  const filteredRoundSubs: Record<string, Submission> = Object.create(null) as Record<
    string,
    Submission
  >;
  if (ownSub && peerPlayerId && !isUnsafePropertyKey(peerPlayerId)) {
    filteredRoundSubs[peerPlayerId] = ownSub;
  }

  return {
    ...room,
    submissions: {
      [room.round]: filteredRoundSubs,
    },
    roundResults: prunedRoundResults,
    roundConstraints: prunedRoundConstraints,
    submittedPlayerIds: submittedIds,
    sanitizedForPlayerId: peerPlayerId,
  };
}

const DEFAULT_PLAYER_NICKNAME: Readonly<Record<UiLocale, string>> = Object.freeze({
  he: "שחקן",
  en: "Player",
});

/**
 * Disambiguates a desired nickname against existing room players.
 * Example: `"נועה"` -> `"נועה 2"`, `"נועה 3"`, etc.
 */
export function disambiguateNickname(
  desired: string,
  players: Readonly<Record<string, Player>>,
  excludePlayerId?: string,
  locale: UiLocale = DEFAULT_UI_LOCALE,
): string {
  const cleaned = String(desired ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, MAX_NICKNAME_LENGTH);

  const base =
    cleaned || DEFAULT_PLAYER_NICKNAME[locale] || DEFAULT_PLAYER_NICKNAME[DEFAULT_UI_LOCALE];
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
 * Returns the number of currently connected read-only spectators in the room.
 */
export function getConnectedSpectatorCount(room: Pick<RoomState, "spectators">): number {
  if (!room.spectators) return 0;
  let count = 0;
  for (const spectator of Object.values(room.spectators)) {
    if (spectator.connected) {
      count += 1;
    }
  }
  return count;
}

/**
 * Returns true when there is at least one active connected non-benched player (`!joinedMidRound && !isAfkBenched`),
 * not every connected human player is AFK-benched, and every active player has submitted a guess for `room.round`.
 */
export function areAllActiveSubmitted(room: RoomState): boolean {
  const connected = Object.values(room.players).filter((p) => !p.joinedMidRound && p.connected);
  const connectedHumans = connected.filter((p) => !p.isBot);
  if (connectedHumans.length > 0 && connectedHumans.every((p) => p.isAfkBenched === true)) {
    return false;
  }
  const active = connected.filter((p) => !p.isAfkBenched);
  if (active.length === 0) return false;
  const subs = room.submissions[room.round] ?? {};
  return active.every((p) => getOwnRecordValue(subs, p.id) !== undefined);
}

/**
 * Returns true when there is at least one active connected non-benched human player
 * and every such human player has submitted a guess for `room.round`.
 */
export function areAllActiveHumansSubmitted(room: RoomState): boolean {
  const activeHumans = Object.values(room.players).filter(
    (p) => !p.isBot && !p.joinedMidRound && p.connected && !p.isAfkBenched,
  );
  if (activeHumans.length === 0) return false;
  const subs = room.submissions[room.round] ?? {};
  return activeHumans.every((p) => getOwnRecordValue(subs, p.id) !== undefined);
}

export function cloneSavedHostRoomForResume(savedRoom: RoomState): RoomState {
  const restoredRoom = JSON.parse(JSON.stringify(savedRoom)) as RoomState;
  restoredRoom.settings = {
    ...restoredRoom.settings,
    country: resolveGameCountry(restoredRoom.settings?.country),
  };
  restoredRoom.isLocked = Boolean(restoredRoom.isLocked);
  restoredRoom.spectators = restoredRoom.spectators ?? {};
  for (const player of Object.values(restoredRoom.players)) {
    player.connected = Boolean(player.isBot || player.isHost);
  }
  for (const spectator of Object.values(restoredRoom.spectators)) {
    spectator.connected = false;
  }
  return restoredRoom;
}

export { saveHostSession } from "@/network/matchRecorder";
