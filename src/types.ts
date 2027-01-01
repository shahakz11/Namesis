/**
 * Core domain types, protocol definitions, and runtime validators for Namesis.
 *
 * Locked v1.0 contract aligned with `docs/GAME_SPEC.md` and `@verifier` audit (#6).
 *
 * Module boundaries:
 * - src/data/     : Static Hebrew names database (1,233 names) & expanded unisex set (116 names)
 * - src/engine/   : Pure game rules, normalization, 18 constraints, lookup, scoring, bots, room helpers
 * - src/network/  : PeerJS / BroadcastChannel / localStorage transports, wire validation, session persistence
 * - src/audio/    : Synthesized Web Audio SFX controller (9 cues) with autoplay unlock & mute persistence
 * - src/ui/       : XSS-safe DOM rendering, responsive RTL screens, modals, QR, confetti, live input hints
 */

import type { ClientToHostMessage } from "../shared/clientMessage.js";
import {
  AVATAR_COLORS,
  AVATAR_EMOJIS,
  type AvatarColor,
  type AvatarEmoji,
  isReservedLocalPlayerId,
  isSafeIdentifier,
  isUnsafePropertyKey,
  isValidAvatarColor,
  isValidAvatarEmoji,
  isValidReactionEmoji,
  isValidReconnectToken,
  isValidTeamColor,
  isValidTeamCount,
  isValidUiLocale,
  REACTION_EMOJIS,
  type ReactionEmoji,
  TEAM_COLORS,
  type TeamColor,
  type TeamCount,
  type UiLocale,
} from "../shared/clientPrimitives.js";
import type { CountryCode } from "./engine/normalize";

export {
  AVATAR_COLORS,
  AVATAR_EMOJIS,
  type AvatarColor,
  type AvatarEmoji,
  type ClientToHostMessage,
  isReservedLocalPlayerId,
  isSafeIdentifier,
  isUnsafePropertyKey,
  isValidAvatarColor,
  isValidAvatarEmoji,
  isValidReactionEmoji,
  isValidReconnectToken,
  isValidTeamCount,
  isValidUiLocale,
  REACTION_EMOJIS,
  type ReactionEmoji,
  TEAM_COLORS,
  type TeamColor,
  type TeamCount,
  type UiLocale,
};

export const DEFAULT_COUNTRY_CODE: CountryCode = "IL";
export type { CountryCode };

export type RoundPhase = "lobby" | "countdown" | "input" | "finalizing" | "results" | "podium";

export type AppScreen = "home" | "room";

export type AppRole = "host" | "player" | "spectator";

export type PeerStatus = "idle" | "connecting" | "ready" | "reconnecting" | "offline" | "error";

export type RoundsCount = 3 | 5 | 7;

export type RoundDurationSec = 0 | 20 | 30 | 45;

export function resolveRoundDurationSec(
  value: unknown,
  options?: { soloMode?: boolean; dailyChallenge?: boolean },
): RoundDurationSec {
  if (value === 0) {
    return options?.soloMode && !options?.dailyChallenge ? 0 : 30;
  }
  if (value === 20 || value === 30 || value === 45) {
    return value;
  }
  return 30;
}

export function isUntimedRound(
  settings: Pick<GameSettings, "roundDurationSec">,
  options?: { soloMode?: boolean; dailyChallenge?: boolean },
): boolean {
  return resolveRoundDurationSec(settings.roundDurationSec, options) === 0;
}

const RESULTS_AUTO_ADVANCE_OPTIONS = [0, 10, 15, 20] as const;

export type ResultsAutoAdvanceSec = (typeof RESULTS_AUTO_ADVANCE_OPTIONS)[number];

export function isValidResultsAutoAdvanceSec(value: unknown): value is ResultsAutoAdvanceSec {
  return value === 0 || value === 10 || value === 15 || value === 20;
}

export function resolveResultsAutoAdvanceSec(
  settings: Pick<GameSettings, "hostPlays" | "resultsAutoAdvanceSec">,
  options?: { soloMode?: boolean; dailyChallenge?: boolean },
): ResultsAutoAdvanceSec {
  if (options?.soloMode || options?.dailyChallenge) {
    return 0;
  }
  if (isValidResultsAutoAdvanceSec(settings.resultsAutoAdvanceSec)) {
    return settings.resultsAutoAdvanceSec;
  }
  return !settings.hostPlays ? 15 : 0;
}

export function resolveRoundMultiplier(
  room: Pick<RoomState, "round" | "settings">,
  options?: { dailyChallenge?: boolean },
): 1 | 2 {
  if (options?.dailyChallenge) return 1;
  if (room.settings.finalRoundMultiplier === false) return 1;
  if (room.settings.roundsCount < 2) return 1;
  return room.round === room.settings.roundsCount ? 2 : 1;
}

export type ConstraintMode = "classic" | "spicy" | "none" | "custom";

type ConstraintTier = "classic" | "spicy";

export type BotDifficulty = "easy" | "medium" | "hard";

export const GAME_COUNTRIES = ["IL", "US"] as const;

export type GameCountry = (typeof GAME_COUNTRIES)[number];

export function isValidGameCountry(value: unknown): value is GameCountry {
  return value === "IL" || value === "US";
}

export function resolveGameCountry(value: unknown): GameCountry {
  return isValidGameCountry(value) ? value : "IL";
}

export const DEFAULT_UI_LOCALE: UiLocale = "he";

export function resolveUiLocale(value: unknown): UiLocale {
  return isValidUiLocale(value) ? value : DEFAULT_UI_LOCALE;
}

/**
 * All 18 verified constraints from docs/GAME_SPEC.md §4.1:
 * `none` + 10 Classic + 7 Spicy (every constraint verified >= 97 matches in NAMES_DB).
 */
type BuiltInConstraintId =
  | "none"
  // Classic (10)
  | "starts_alef"
  | "starts_yod"
  | "starts_shin"
  | "starts_mem"
  | "starts_ayin"
  | "short_3"
  | "long_5"
  | "ends_he"
  | "ends_vowel"
  | "unisex"
  // Spicy (7)
  | "ends_final_letter"
  | "no_repeated_letters"
  | "has_repeated_letter"
  | "no_yod_vav"
  | "contains_het_or_tet"
  | "contains_el_or_yah"
  | "starts_rare_letter";

type UsBuiltInConstraintId =
  | "none"
  // Classic (10)
  | "starts_a"
  | "starts_j"
  | "starts_m"
  | "starts_s"
  | "starts_c"
  | "short_4"
  | "long_7"
  | "ends_a"
  | "ends_vowel"
  | "unisex"
  // Spicy (7)
  | "ends_consonant"
  | "no_repeated_letters"
  | "has_double_letter"
  | "no_e_or_a"
  | "contains_rare_letter"
  | "ends_y"
  | "starts_rare_letter";

export type ConstraintId = BuiltInConstraintId | UsBuiltInConstraintId | (string & {});

export interface ConstraintDefinition {
  id: ConstraintId;
  tier: ConstraintTier;
  label: string;
  description: string;
  /** Locale-keyed constraint titles (`"he"` | `"en"`). */
  labels?: Readonly<Record<UiLocale, string>>;
  /** Locale-keyed constraint descriptions (`"he"` | `"en"`). */
  descriptions?: Readonly<Record<UiLocale, string>>;
  /** False for dictionary-backed constraints (e.g. `unisex`) so live input hints never leak DB membership. */
  liveClientCheck: boolean;
  /** Receives a canonical normalized name for the active country. */
  matcher: (normalizedName: string) => boolean;
}

export interface Team {
  id: string;
  name: string;
  color: TeamColor;
}

export interface GameSettings {
  country: GameCountry;
  roundsCount: RoundsCount;
  roundDurationSec: RoundDurationSec;
  constraintMode: ConstraintMode;
  customConstraintId: ConstraintId;
  customConstraintPool?: ConstraintId[];
  botDifficulty: BotDifficulty;
  hostPlays: boolean;
  teamMode?: boolean;
  teamCount?: TeamCount;
  resultsAutoAdvanceSec?: ResultsAutoAdvanceSec;
  allowSpectators?: boolean;
  friendlyNicknames?: boolean;
  finalRoundMultiplier?: boolean;
  countdownSec: number;
}

export const MAX_PLAYERS_PER_ROOM = 24;
export const MAX_SPECTATORS_PER_ROOM = 16;

export interface PlayerAvatar {
  emoji: AvatarEmoji;
  color: AvatarColor;
}

export const DEFAULT_PLAYER_AVATAR: Readonly<PlayerAvatar> = Object.freeze({
  emoji: "🦁",
  color: "amber",
});

export interface ReactionBurst {
  playerId: string;
  nickname: string;
  avatarEmoji: AvatarEmoji;
  avatarColor: AvatarColor;
  emoji: ReactionEmoji;
  sentAt: number;
}

function hashPlayerId(playerId: string): number {
  let hash = 2166136261;
  for (let i = 0; i < playerId.length; i += 1) {
    hash ^= playerId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Returns a deterministic curated avatar emoji + ring color derived from `playerId`
 * for backward compatibility when a player joins without explicit avatar fields.
 */
export function getFallbackAvatar(playerId: string): PlayerAvatar {
  const hash = hashPlayerId(playerId || "player");
  const emoji = AVATAR_EMOJIS[hash % AVATAR_EMOJIS.length] ?? AVATAR_EMOJIS[0];
  const color = AVATAR_COLORS[(hash >>> 4) % AVATAR_COLORS.length] ?? AVATAR_COLORS[0];
  return { emoji, color };
}

/**
 * Resolves the display emoji and ring color for any player (human or bot).
 * Preserves bot `botEmoji` styling while providing a validated ring color.
 */
export function resolvePlayerAvatar(
  player: Pick<Player, "id" | "isBot" | "botEmoji" | "avatarEmoji" | "avatarColor">,
): { emoji: string; color: AvatarColor } {
  const fallback = getFallbackAvatar(player.id);
  const color = isValidAvatarColor(player.avatarColor) ? player.avatarColor : fallback.color;
  if (player.isBot) {
    return {
      emoji: player.botEmoji || "🤖",
      color,
    };
  }
  const emoji = isValidAvatarEmoji(player.avatarEmoji) ? player.avatarEmoji : fallback.emoji;
  return { emoji, color };
}

/**
 * Picks a random curated avatar combination, avoiding repeating `exclude` when possible.
 */
export function getRandomAvatar(
  exclude?: Partial<PlayerAvatar>,
  rng: () => number = Math.random,
): PlayerAvatar {
  const pickIndex = (len: number): number =>
    Math.min(len - 1, Math.max(0, Math.floor(rng() * len)));
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const emoji = AVATAR_EMOJIS[pickIndex(AVATAR_EMOJIS.length)] ?? AVATAR_EMOJIS[0];
    const color = AVATAR_COLORS[pickIndex(AVATAR_COLORS.length)] ?? AVATAR_COLORS[0];
    if (!exclude || emoji !== exclude.emoji || color !== exclude.color) {
      return { emoji, color };
    }
  }
  const nextEmojiIdx =
    (AVATAR_EMOJIS.indexOf(exclude?.emoji ?? AVATAR_EMOJIS[0]) + 1) % AVATAR_EMOJIS.length;
  const nextColorIdx =
    (AVATAR_COLORS.indexOf(exclude?.color ?? AVATAR_COLORS[0]) + 1) % AVATAR_COLORS.length;
  return {
    emoji: AVATAR_EMOJIS[nextEmojiIdx] ?? AVATAR_EMOJIS[0],
    color: AVATAR_COLORS[nextColorIdx] ?? AVATAR_COLORS[0],
  };
}

export const DEFAULT_GAME_SETTINGS: Readonly<GameSettings> = Object.freeze({
  country: "IL",
  roundsCount: 5,
  roundDurationSec: 30,
  constraintMode: "classic",
  customConstraintId: "none",
  botDifficulty: "medium",
  hostPlays: false,
  allowSpectators: true,
  friendlyNicknames: false,
  finalRoundMultiplier: true,
  countdownSec: 3,
});

export interface BotPersona {
  name: string;
  emoji: string;
  tag: string;
  color: AvatarColor;
}

export interface Player {
  id: string;
  nickname: string;
  score: number;
  isBot: boolean;
  isHost: boolean;
  avatarEmoji?: AvatarEmoji;
  avatarColor?: AvatarColor;
  botEmoji?: string;
  botTag?: string;
  botDifficulty?: BotDifficulty;
  connected: boolean;
  joinedMidRound: boolean;
  ready?: boolean;
  /** Remaining host-authoritative curated nickname rerolls while Friendly Nicknames mode is active */
  nicknameRerollsRemaining?: number;
  /** True once the host has renamed or safe-name rerolled this player, preventing guest self-edits */
  nicknameLockedByHost?: boolean;
  /** Consecutive Rank-1 wins (cosmetic streak badge) */
  streak: number;
  /** Total valid rounds scored across this game */
  validRounds: number;
  /** Number of Rank-1 finishes (podium tie-breaker #2) */
  firstPlaceCount: number;
  /** Lowest valid population count achieved by this player (podium tie-breaker #1) */
  bestRarityCount: number | null;
  /** Consecutive rounds missed (`no_submission`) while connected in multiplayer */
  consecutiveMissedRounds?: number;
  /** Auto-benched AFK flag: excluded from active round submission gates until returning */
  isAfkBenched?: boolean;
  /** Assigned squad ID when Team Mode is enabled */
  teamId?: string;
}

export interface Spectator {
  id: string;
  nickname: string;
  connected: boolean;
  joinedAt: number;
}

export interface Submission {
  playerId: string;
  rawName: string;
  normalizedName: string;
  submittedAt: number;
}

export type SubmissionStatus =
  "valid" | "duplicate" | "invalid_constraint" | "not_found" | "no_submission";

export type RarityTier = "legendary" | "very_rare" | "rare" | "familiar" | "mainstream";

export type LookupSource = "local_db" | "data_gov_il" | "none";

export interface NameLookupResult {
  found: boolean;
  canonical: string;
  count: number;
  source: LookupSource;
}

export interface LiveInputValidation {
  validSyntax: boolean;
  matchesConstraint: boolean | "deferred";
  level: "neutral" | "valid" | "warning" | "error";
  message: string;
  /** True when the client should allow form submission */
  canSubmit: boolean;
}

export interface RoundResult {
  playerId: string;
  nickname: string;
  submittedName: string;
  canonicalName: string;
  count: number;
  status: SubmissionStatus;
  rank: number | null;
  basePoints: number;
  rarityBonus: number;
  multiplier?: number;
  points: number;
  rarityTier: RarityTier | null;
  /** 0–100 logarithmic rarity meter (higher = rarer) */
  rarityPct: number;
  source: LookupSource;
}

export interface NameHighlightRecord {
  name: string;
  count: number;
  playerId: string;
  nickname: string;
  round: number;
}

export interface MostConsistentRecord {
  playerId: string;
  nickname: string;
  validRounds: number;
  firstPlaceCount: number;
  bestRarityCount: number | null;
}

export interface RankedLeaderboardEntry {
  player: Player;
  rank: number;
  previousRank: number | null;
  /** Positive means moved up, negative means moved down, 0 means unchanged */
  rankDelta: number;
}

export interface PodiumEntry {
  player: Player;
  rank: number;
}

export interface TeamRoundStanding {
  team: Team;
  rank: number;
  averagePoints: number;
  totalPoints: number;
  activeMemberCount: number;
  bestRarityCount: number | null;
  firstPlaceCount: number;
  memberResults: RoundResult[];
}

export interface TeamLeaderboardEntry {
  team: Team;
  rank: number;
  previousRank: number | null;
  /** Positive means moved up, negative means moved down, 0 means unchanged */
  rankDelta: number;
  averageScore: number;
  totalScore: number;
  roundAveragePoints: number;
  activeMemberCount: number;
  members: Player[];
  bestRarityCount: number | null;
  firstPlaceCount: number;
}

export interface TeamPodiumEntry {
  team: Team;
  rank: number;
  averageScore: number;
  members: Player[];
}

export type ScoringErrorKind = "db_load_failed" | "scoring_failed";

interface ScoringError {
  kind: ScoringErrorKind;
  message: string;
  occurredAt: number;
}

export interface RoomState {
  code: string;
  phase: RoundPhase;
  round: number;
  constraint: ConstraintId;
  usedConstraints: ConstraintId[];
  /** Round number (1-indexed) -> active ConstraintId for that round (including `"none"`) */
  roundConstraints?: Record<number, ConstraintId>;
  settings: GameSettings;
  phaseStartedAt: number | null;
  roundEndsAt: number | null;
  /** Remaining ms computed by host at broadcast time (immune to client/host clock skew) */
  roundRemainingMs: number;
  /** Total duration of the current round in ms (grows when host applies +15s extensions) */
  roundTotalDurationMs: number;
  /** Whether the host has paused the active input round */
  isPaused: boolean;
  /** Whether the host has locked the room against new joiners */
  isLocked?: boolean;
  /** Monotonic token incremented on every round start/reset to cancel stale async/bot work */
  roundToken: number;
  /** Mutex flag preventing concurrent finalizeRound execution */
  isFinalizingRound: boolean;
  /** Synced scoring failure state while holding the room in `finalizing` for host retry/skip */
  scoringError?: ScoringError | null;
  /** Round numbers (1-indexed) explicitly skipped by the host after a scoring failure */
  skippedRounds?: number[];
  players: Record<string, Player>;
  /** Host-managed squads when Team Mode is active */
  teams?: Record<string, Team>;
  /** Read-only spectators watching the room (never scored or counted as active players) */
  spectators?: Record<string, Spectator>;
  /** Round number (1-indexed) -> playerId -> Submission (host keeps full map) */
  submissions: Record<number, Record<string, Submission>>;
  /** Safe list of player IDs who have submitted in the current round (no secret guess leak) */
  submittedPlayerIds: string[];
  /** Round number (1-indexed) -> sorted RoundResult[] */
  roundResults: Record<number, RoundResult[]>;
  rarestOverall: NameHighlightRecord | null;
  mostCommonOverall: NameHighlightRecord | null;
  mostConsistentPlayer: MostConsistentRecord | null;
  /** Total duplicate collisions across the game (fallback highlight if no blunder >= 5,000) */
  totalDuplicateCollisions: number;
  /** Monotonic state revision for ordered sync & stale-packet rejection */
  version: number;
  /** Epoch ms of last mutation (used for 6-hour localStorage TTL cleanup) */
  updatedAt: number;
}

/**
 * Wire-safe projection of RoomState broadcast from Host to a specific remote peer.
 * During `input` and `finalizing` phases, `submissions[room.round]` contains AT MOST
 * the recipient peer's own submission, preventing real-time secret guess leakage.
 */
export interface SanitizedRoomState extends RoomState {
  readonly sanitizedForPlayerId?: string | null;
}

/**
 * 9 synthesized Web Audio cues per docs/GAME_SPEC.md §7.6.
 */
export type AudioCue =
  | "join"
  | "countdown_tick"
  | "round_start"
  | "timer_urgent"
  | "submit"
  | "reveal_step"
  | "rare_hit"
  | "duplicate_buzzer"
  | "podium_fanfare";

/* -------------------------------------------------------------------------- */
/* Network Protocol (Host <-> Player) + Runtime Validators                    */
/* -------------------------------------------------------------------------- */

export type JoinRejectReasonCode =
  | "ROOM_INACTIVE"
  | "INVALID_PLAYER_ID"
  | "RESERVED_PLAYER_ID"
  | "INVALID_REJOIN"
  | "DUPLICATE_PLAYER_ID"
  | "DUPLICATE_SPECTATOR_ID"
  | "PLAYER_BLOCKED"
  | "SPECTATORS_DISABLED"
  | "SPECTATORS_FULL"
  | "ROOM_LOCKED"
  | "ROOM_FULL"
  | "CLAIM_SEAT_LOBBY_ONLY"
  | "CLAIM_SEAT_REJECTED"
  | "CLAIM_SEAT_SPECTATORS_ONLY";

export type KickReasonCode = "HOST_KICKED";

export type HostErrorCode =
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "ALREADY_BOUND"
  | "INVALID_PHASE"
  | "AVATAR_LOBBY_ONLY"
  | "NICKNAME_LOBBY_ONLY"
  | "FRIENDLY_NICKNAMES_ENFORCED"
  | "FRIENDLY_NICKNAMES_INACTIVE"
  | "NICKNAME_REROLLS_EXHAUSTED"
  | "NICKNAME_LOCKED_BY_HOST"
  | "READY_LOBBY_ONLY"
  | "TEAM_LOBBY_ONLY"
  | "TEAM_MODE_INACTIVE"
  | "INVALID_TEAM"
  | "CLAIM_SEAT_LOBBY_ONLY"
  | "INVALID_ROLE"
  | "ROOM_FULL"
  | "UNSUPPORTED"
  | "CLAIM_SEAT_REJECTED"
  | "INVALID_MESSAGE"
  | "RATE_LIMITED"
  | "TOO_MANY_INVALID_MESSAGES";

export type ClientTransportErrorCode =
  | "CONNECTION_FAILED"
  | "JOIN_REJECTED"
  | "CONNECT_TIMEOUT"
  | "INVALID_JOIN_PAYLOAD"
  | "PEER_UNAVAILABLE"
  | "ROOM_FULL"
  | "ROOM_CLOSED"
  | "ROOM_NOT_FOUND"
  | "INVALID_ROOM_CODE";

export type HostToClientMessage =
  | {
      type: "SYNC_ROOM";
      room: SanitizedRoomState;
      serverNow: number;
    }
  | {
      type: "JOIN_ACK";
      playerId: string;
      accepted: boolean;
      role?: Exclude<AppRole, "host">;
      canSpectate?: boolean;
      spectatorCount?: number;
      assignedNickname?: string;
      reconnectToken?: string;
      reasonCode?: JoinRejectReasonCode;
      reason?: string;
      room?: SanitizedRoomState;
    }
  | {
      type: "KICKED";
      playerId: string;
      reasonCode?: KickReasonCode;
      reason?: string;
    }
  | {
      type: "REACTION_BURST";
      playerId: string;
      nickname: string;
      avatarEmoji: AvatarEmoji;
      avatarColor: AvatarColor;
      emoji: ReactionEmoji;
      sentAt: number;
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

const VALID_PHASES: ReadonlySet<string> = new Set<RoundPhase>([
  "lobby",
  "countdown",
  "input",
  "finalizing",
  "results",
  "podium",
]);

const ROOM_CODE_REGEX = /^[A-Z0-9]{4,6}$/;

/**
 * Safely reads an own property from a plain-object map without resolving
 * inherited `Object.prototype` properties.
 */
export function getOwnRecordValue<T>(
  record: Readonly<Record<string, T>> | undefined,
  key: string,
): T | undefined {
  if (!record || !Object.hasOwn(record, key)) return undefined;
  return record[key];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown, minLen = 1, maxLen = 128): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length >= minLen && value.length <= maxLen;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const ROOM_CODE_LENGTH = 5;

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
  if (!isRecord(value["settings"])) return false;
  const rawCountry = value["settings"]["country"];
  if (rawCountry === undefined) {
    if (!Object.isFrozen(value["settings"]) && Object.isExtensible(value["settings"])) {
      value["settings"]["country"] = DEFAULT_GAME_SETTINGS.country;
    }
  } else if (!isValidGameCountry(rawCountry)) {
    return false;
  }
  if (
    value["settings"]["resultsAutoAdvanceSec"] !== undefined &&
    !isValidResultsAutoAdvanceSec(value["settings"]["resultsAutoAdvanceSec"])
  ) {
    return false;
  }
  if (
    value["settings"]["allowSpectators"] !== undefined &&
    typeof value["settings"]["allowSpectators"] !== "boolean"
  ) {
    return false;
  }
  if (
    value["settings"]["friendlyNicknames"] !== undefined &&
    typeof value["settings"]["friendlyNicknames"] !== "boolean"
  ) {
    return false;
  }
  if (
    value["settings"]["finalRoundMultiplier"] !== undefined &&
    typeof value["settings"]["finalRoundMultiplier"] !== "boolean"
  ) {
    return false;
  }
  if (
    value["settings"]["teamMode"] !== undefined &&
    typeof value["settings"]["teamMode"] !== "boolean"
  ) {
    return false;
  }
  if (
    value["settings"]["teamCount"] !== undefined &&
    !isValidTeamCount(value["settings"]["teamCount"])
  ) {
    return false;
  }
  if (!isFiniteNumber(value["roundRemainingMs"]) || value["roundRemainingMs"] < 0) return false;
  if (!isFiniteNumber(value["roundTotalDurationMs"]) || value["roundTotalDurationMs"] < 0) {
    return false;
  }
  if (typeof value["isPaused"] !== "boolean") return false;
  if (value["isLocked"] !== undefined && typeof value["isLocked"] !== "boolean") return false;
  if (!isFiniteNumber(value["roundToken"]) || value["roundToken"] < 0) return false;
  if (typeof value["isFinalizingRound"] !== "boolean") return false;
  if (value["scoringError"] !== undefined && value["scoringError"] !== null) {
    if (!isRecord(value["scoringError"])) return false;
    const errKind = value["scoringError"]["kind"];
    if (errKind !== "db_load_failed" && errKind !== "scoring_failed") return false;
    if (!isNonEmptyString(value["scoringError"]["message"], 1, 256)) return false;
    if (
      !isFiniteNumber(value["scoringError"]["occurredAt"]) ||
      value["scoringError"]["occurredAt"] < 0
    ) {
      return false;
    }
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
    if (
      playerVal["consecutiveMissedRounds"] !== undefined &&
      (!isFiniteNumber(playerVal["consecutiveMissedRounds"]) ||
        !Number.isInteger(playerVal["consecutiveMissedRounds"]) ||
        playerVal["consecutiveMissedRounds"] < 0)
    ) {
      return false;
    }
    if (playerVal["isAfkBenched"] !== undefined && typeof playerVal["isAfkBenched"] !== "boolean") {
      return false;
    }
    if (playerVal["teamId"] !== undefined && !isSafeIdentifier(playerVal["teamId"], 2, 64)) {
      return false;
    }
  }
  if (value["teams"] !== undefined) {
    if (!isRecord(value["teams"])) return false;
    for (const [teamKey, teamVal] of Object.entries(value["teams"])) {
      if (!isSafeIdentifier(teamKey, 2, 64)) return false;
      if (!isRecord(teamVal)) return false;
      if (typeof teamVal["id"] !== "string" || teamVal["id"] !== teamKey) return false;
      if (!isNonEmptyString(teamVal["name"], 1, 32)) return false;
      if (!isValidTeamColor(teamVal["color"])) return false;
    }
  }
  if (value["spectators"] !== undefined) {
    if (!isRecord(value["spectators"])) return false;
    for (const [specKey, specVal] of Object.entries(value["spectators"])) {
      if (!isSafeIdentifier(specKey, 2, 64)) return false;
      if (!isRecord(specVal)) return false;
      if (typeof specVal["id"] !== "string" || specVal["id"] !== specKey) return false;
      if (!isNonEmptyString(specVal["nickname"], 1, 32)) return false;
      if (typeof specVal["connected"] !== "boolean") return false;
      if (!isFiniteNumber(specVal["joinedAt"]) || specVal["joinedAt"] < 0) return false;
    }
  }
  if (!isRecord(value["submissions"])) return false;
  if (!Array.isArray(value["submittedPlayerIds"])) return false;
  if (!isRecord(value["roundResults"])) return false;
  if (!isFiniteNumber(value["version"]) || value["version"] < 0) return false;
  if (!isFiniteNumber(value["updatedAt"]) || value["updatedAt"] < 0) return false;
  return true;
}

export { isValidClientMessage, isValidHostMessage } from "./typesWire";
