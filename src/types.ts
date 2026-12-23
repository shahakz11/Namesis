/**
 * Core domain types, protocol definitions, and runtime validators for Namesis.
 *
 * Module boundaries:
 * - src/data/     : Static Hebrew names database & unisex reference set
 * - src/engine/   : Pure game rules, normalization, constraints, scoring, bots, state reducer
 * - src/network/  : PeerJS / BroadcastChannel transport, room sync, host/client sessions
 * - src/audio/    : Web Audio synthesizer & sound cue manager
 * - src/ui/       : Safe DOM rendering, screens, modals, QR & confetti presentation
 */

export type RoundPhase =
  | "lobby"
  | "countdown"
  | "input"
  | "reveal"
  | "results"
  | "podium";

export type AppScreen = "home" | "room";

export type AppRole = "host" | "player";

export type PeerStatus =
  | "idle"
  | "connecting"
  | "ready"
  | "reconnecting"
  | "offline"
  | "error";

export type ConstraintMode = "classic" | "spicy" | "none" | "custom";

export type ConstraintTier = "classic" | "spicy";

export type BotDifficulty = "easy" | "medium" | "hard";

export type BuiltInConstraintId =
  | "none"
  | "starts_alef"
  | "starts_mem"
  | "starts_shin"
  | "starts_yod"
  | "starts_alef_or_he"
  | "unisex"
  | "short_3"
  | "long_6"
  | "no_repeat_letters"
  | "ends_vowel"
  | "contains_resh"
  | "hyphenated";

export type ConstraintId = BuiltInConstraintId | (string & {});

export interface ConstraintDefinition {
  id: ConstraintId;
  label: string;
  description: string;
  shortHint?: string;
  tier: ConstraintTier;
  /** Receives a normalized Hebrew name (nikud-stripped, trimmed). */
  matcher: (normalizedName: string) => boolean;
}

export interface GameSettings {
  roundsCount: number;
  roundDurationSec: number;
  constraintMode: ConstraintMode;
  customConstraintId?: ConstraintId;
  allowCustomDb: boolean;
  soundEnabled: boolean;
  botDifficulty?: BotDifficulty;
  countdownSec?: number;
}

export const DEFAULT_GAME_SETTINGS: Readonly<GameSettings> = {
  roundsCount: 3,
  roundDurationSec: 30,
  constraintMode: "classic",
  allowCustomDb: true,
  soundEnabled: true,
  botDifficulty: "medium",
  countdownSec: 3,
};

export interface Player {
  id: string;
  nickname: string;
  score: number;
  isBot: boolean;
  botDifficulty?: BotDifficulty;
  isHostPlayer?: boolean;
  connected: boolean;
  joinedMidRound: boolean;
  streak?: number;
  avatarColor?: string;
}

export interface Submission {
  playerId: string;
  rawName: string;
  normalizedName: string;
  submittedAt: number;
}

export type SubmissionStatus =
  | "valid"
  | "duplicate"
  | "invalid_constraint"
  | "not_found"
  | "invalid_format"
  | "no_submission";

export type LookupSource = "local_db" | "custom_db" | "data_gov_il" | "none";

export interface NameLookupResult {
  found: boolean;
  canonical: string;
  count: number;
  source: LookupSource;
}

export interface RoundResult {
  playerId: string;
  nickname: string;
  submittedName: string;
  canonicalName: string;
  count: number;
  status: SubmissionStatus;
  rank: number | null;
  points: number;
  source?: LookupSource;
}

export interface RarestRecord {
  name: string;
  count: number;
  playerId: string;
  nickname: string;
  round: number;
}

export interface MostCommonRecord {
  name: string;
  count: number;
  playerId: string;
  nickname: string;
  round: number;
}

export interface RoomState {
  code: string;
  phase: RoundPhase;
  round: number;
  constraint: ConstraintId;
  settings: GameSettings;
  phaseStartedAt: number | null;
  roundEndsAt: number | null;
  players: Record<string, Player>;
  /** Round number (1-indexed) -> playerId -> Submission (sanitized for non-host peers during input) */
  submissions: Record<number, Record<string, Submission>>;
  /** Player IDs who have submitted in the current round (safe to broadcast during input without leaking guesses) */
  submittedPlayerIds?: string[];
  /** Round number (1-indexed) -> sorted RoundResult[] */
  roundResults: Record<number, RoundResult[]>;
  rarestOverall: RarestRecord | null;
  mostCommonOverall?: MostCommonRecord | null;
  customDbCount?: number;
  /** Monotonic state revision for ordered sync & stale-packet rejection */
  version: number;
}

export type AudioCue =
  | "join"
  | "countdown_tick"
  | "round_start"
  | "timer_tick"
  | "submit"
  | "reveal_step"
  | "rare_hit"
  | "duplicate"
  | "invalid"
  | "results"
  | "podium"
  | "click";

/* -------------------------------------------------------------------------- */
/* Network Protocol (Host <-> Player) + Runtime Validators                    */
/* -------------------------------------------------------------------------- */

export type ClientToHostMessage =
  | {
      type: "JOIN";
      playerId: string;
      nickname: string;
    }
  | {
      type: "REJOIN";
      playerId: string;
      nickname?: string;
    }
  | {
      type: "SUBMIT_GUESS";
      playerId: string;
      round: number;
      guess: string;
    }
  | {
      type: "LEAVE";
      playerId: string;
    }
  | {
      type: "PING";
      playerId: string;
      ts: number;
    };

export type HostToClientMessage =
  | {
      type: "SYNC_ROOM";
      room: RoomState;
      serverNow: number;
    }
  | {
      type: "JOIN_ACK";
      playerId: string;
      accepted: boolean;
      reason?: string;
      room?: RoomState;
    }
  | {
      type: "KICKED";
      playerId: string;
      reason?: string;
    }
  | {
      type: "PONG";
      ts: number;
      serverNow: number;
    }
  | {
      type: "ERROR";
      code: string;
      message: string;
    };

export type NetworkMessage = ClientToHostMessage | HostToClientMessage;

const VALID_PHASES: ReadonlySet<string> = new Set<RoundPhase>([
  "lobby",
  "countdown",
  "input",
  "reveal",
  "results",
  "podium",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown, maxLen = 128): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maxLen;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Shallow structural validation for a RoomState payload received over the wire.
 */
export function isValidRoomState(value: unknown): value is RoomState {
  if (!isRecord(value)) return false;
  if (!isNonEmptyString(value["code"], 12)) return false;
  if (typeof value["phase"] !== "string" || !VALID_PHASES.has(value["phase"])) return false;
  if (!isFiniteNumber(value["round"]) || value["round"] < 1) return false;
  if (typeof value["constraint"] !== "string") return false;
  if (!isRecord(value["settings"])) return false;
  if (!isRecord(value["players"])) return false;
  if (!isRecord(value["submissions"])) return false;
  if (!isRecord(value["roundResults"])) return false;
  if (!isFiniteNumber(value["version"]) || value["version"] < 0) return false;
  return true;
}

/**
 * Validates an untrusted message sent from a player client to the host.
 */
export function isValidClientMessage(value: unknown): value is ClientToHostMessage {
  if (!isRecord(value) || typeof value["type"] !== "string") return false;

  switch (value["type"]) {
    case "JOIN":
      return (
        isNonEmptyString(value["playerId"], 64) &&
        isNonEmptyString(value["nickname"], 32)
      );
    case "REJOIN":
      return (
        isNonEmptyString(value["playerId"], 64) &&
        (value["nickname"] === undefined || isNonEmptyString(value["nickname"], 32))
      );
    case "SUBMIT_GUESS":
      return (
        isNonEmptyString(value["playerId"], 64) &&
        isFiniteNumber(value["round"]) &&
        value["round"] >= 1 &&
        Number.isInteger(value["round"]) &&
        isNonEmptyString(value["guess"], 64)
      );
    case "LEAVE":
      return isNonEmptyString(value["playerId"], 64);
    case "PING":
      return isNonEmptyString(value["playerId"], 64) && isFiniteNumber(value["ts"]);
    default:
      return false;
  }
}

/**
 * Validates an untrusted message sent from the host to a player client.
 */
export function isValidHostMessage(value: unknown): value is HostToClientMessage {
  if (!isRecord(value) || typeof value["type"] !== "string") return false;

  switch (value["type"]) {
    case "SYNC_ROOM":
      return isValidRoomState(value["room"]) && isFiniteNumber(value["serverNow"]);
    case "JOIN_ACK":
      return (
        isNonEmptyString(value["playerId"], 64) &&
        typeof value["accepted"] === "boolean" &&
        (value["reason"] === undefined || typeof value["reason"] === "string") &&
        (value["room"] === undefined || isValidRoomState(value["room"]))
      );
    case "KICKED":
      return (
        isNonEmptyString(value["playerId"], 64) &&
        (value["reason"] === undefined || typeof value["reason"] === "string")
      );
    case "PONG":
      return isFiniteNumber(value["ts"]) && isFiniteNumber(value["serverNow"]);
    case "ERROR":
      return isNonEmptyString(value["code"], 64) && isNonEmptyString(value["message"], 256);
    default:
      return false;
  }
}

/**
 * Validates any protocol message in either direction.
 */
export function isValidNetworkMessage(value: unknown): value is NetworkMessage {
  return isValidClientMessage(value) || isValidHostMessage(value);
}
