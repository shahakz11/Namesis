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

import type { CountryCode } from "./engine/normalize";

export { DEFAULT_COUNTRY_CODE } from "./engine/normalize";
export type { CountryCode };

export type RoundPhase = "lobby" | "countdown" | "input" | "finalizing" | "results" | "podium";

export type AppScreen = "home" | "room";

export type AppRole = "host" | "player" | "spectator";

export type PeerStatus = "idle" | "connecting" | "ready" | "reconnecting" | "offline" | "error";

export type RoundsCount = 3 | 5 | 7;

export type RoundDurationSec = 20 | 30 | 45;

export const RESULTS_AUTO_ADVANCE_OPTIONS = [0, 10, 15, 20] as const;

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

export const UI_LOCALES = ["he", "en"] as const;

export type UiLocale = (typeof UI_LOCALES)[number];

export const DEFAULT_UI_LOCALE: UiLocale = "he";

export function isValidUiLocale(value: unknown): value is UiLocale {
  return value === "he" || value === "en";
}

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

/**
 * Canonical ordered list of the 17 active (non-`none`) Israel constraints.
 * Used for compact stateless bitmask encoding in `?preset=` URLs and localStorage validation
 * without importing the full `src/engine/constraints` module into the entry bundle.
 */
export const IL_ACTIVE_CONSTRAINT_IDS: readonly BuiltInConstraintId[] = Object.freeze([
  "starts_alef",
  "starts_yod",
  "starts_shin",
  "starts_mem",
  "starts_ayin",
  "short_3",
  "long_5",
  "ends_he",
  "ends_vowel",
  "unisex",
  "ends_final_letter",
  "no_repeated_letters",
  "has_repeated_letter",
  "no_yod_vav",
  "contains_het_or_tet",
  "contains_el_or_yah",
  "starts_rare_letter",
]);

/**
 * Canonical ordered list of the 17 active (non-`none`) US constraints.
 */
export const US_ACTIVE_CONSTRAINT_IDS: readonly UsBuiltInConstraintId[] = Object.freeze([
  "starts_a",
  "starts_j",
  "starts_m",
  "starts_s",
  "starts_c",
  "short_4",
  "long_7",
  "ends_a",
  "ends_vowel",
  "unisex",
  "ends_consonant",
  "no_repeated_letters",
  "has_double_letter",
  "no_e_or_a",
  "contains_rare_letter",
  "ends_y",
  "starts_rare_letter",
]);

export function getActiveConstraintIdsForCountry(
  country: CountryCode = "IL",
): readonly ConstraintId[] {
  return country === "US" ? US_ACTIVE_CONSTRAINT_IDS : IL_ACTIVE_CONSTRAINT_IDS;
}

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

export interface GameSettings {
  country: GameCountry;
  roundsCount: RoundsCount;
  roundDurationSec: RoundDurationSec;
  constraintMode: ConstraintMode;
  customConstraintId: ConstraintId;
  customConstraintPool?: ConstraintId[];
  botDifficulty: BotDifficulty;
  hostPlays: boolean;
  resultsAutoAdvanceSec?: ResultsAutoAdvanceSec;
  allowSpectators?: boolean;
  countdownSec: number;
}

export const MAX_PLAYERS_PER_ROOM = 24;
export const MAX_SPECTATORS_PER_ROOM = 16;

/**
 * Curated allowlist of 16 playful emojis for human player avatars.
 * Strictly validated on the wire to prevent arbitrary string/emoji injection.
 */
export const AVATAR_EMOJIS = [
  "🦁",
  "🐼",
  "🦄",
  "🐸",
  "🐙",
  "🚀",
  "⚡",
  "🌵",
  "🍕",
  "🎸",
  "🦊",
  "🦉",
  "🦋",
  "🦖",
  "🌈",
  "🎯",
] as const;

export type AvatarEmoji = (typeof AVATAR_EMOJIS)[number];

/**
 * Curated allowlist of 8 high-contrast ring colors for player avatars.
 */
export const AVATAR_COLORS = [
  "amber",
  "orange",
  "pink",
  "violet",
  "indigo",
  "sky",
  "emerald",
  "teal",
] as const;

export type AvatarColor = (typeof AVATAR_COLORS)[number];

export interface PlayerAvatar {
  emoji: AvatarEmoji;
  color: AvatarColor;
}

export const DEFAULT_PLAYER_AVATAR: Readonly<PlayerAvatar> = Object.freeze({
  emoji: "🦁",
  color: "amber",
});

const VALID_AVATAR_EMOJIS: ReadonlySet<string> = new Set<string>(AVATAR_EMOJIS);
const VALID_AVATAR_COLORS: ReadonlySet<string> = new Set<string>(AVATAR_COLORS);

export function isValidAvatarEmoji(value: unknown): value is AvatarEmoji {
  return typeof value === "string" && VALID_AVATAR_EMOJIS.has(value);
}

export function isValidAvatarColor(value: unknown): value is AvatarColor {
  return typeof value === "string" && VALID_AVATAR_COLORS.has(value);
}

/**
 * Curated allowlist of 6 ephemeral reaction emojis for the results & podium tray.
 * Strictly validated on the wire to prevent arbitrary string/emoji injection.
 */
export const REACTION_EMOJIS = ["🔥", "😂", "🤯", "👏", "💎", "💀"] as const;

export type ReactionEmoji = (typeof REACTION_EMOJIS)[number];

export interface ReactionBurst {
  playerId: string;
  nickname: string;
  avatarEmoji: AvatarEmoji;
  avatarColor: AvatarColor;
  emoji: ReactionEmoji;
  sentAt: number;
}

const VALID_REACTION_EMOJIS: ReadonlySet<string> = new Set<string>(REACTION_EMOJIS);

export function isValidReactionEmoji(value: unknown): value is ReactionEmoji {
  return typeof value === "string" && VALID_REACTION_EMOJIS.has(value);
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
  /** Consecutive Rank-1 wins (cosmetic streak badge) */
  streak: number;
  /** Total valid rounds scored across this game */
  validRounds: number;
  /** Number of Rank-1 finishes (podium tie-breaker #2) */
  firstPlaceCount: number;
  /** Lowest valid population count achieved by this player (podium tie-breaker #1) */
  bestRarityCount: number | null;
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

export type ClientToHostMessage =
  | {
      type: "JOIN";
      playerId: string;
      nickname: string;
      avatarEmoji?: AvatarEmoji;
      avatarColor?: AvatarColor;
      asSpectator?: boolean;
    }
  | {
      type: "REJOIN";
      playerId: string;
      nickname?: string;
      reconnectToken?: string;
      avatarEmoji?: AvatarEmoji;
      avatarColor?: AvatarColor;
      asSpectator?: boolean;
    }
  | {
      type: "UPDATE_AVATAR";
      playerId: string;
      avatarEmoji: AvatarEmoji;
      avatarColor: AvatarColor;
    }
  | {
      type: "UPDATE_NICKNAME";
      playerId: string;
      nickname: string;
    }
  | {
      type: "SET_READY";
      playerId: string;
      ready: boolean;
    }
  | {
      type: "CLAIM_SEAT";
      playerId: string;
      nickname?: string;
      avatarEmoji?: AvatarEmoji;
      avatarColor?: AvatarColor;
    }
  | {
      type: "SUBMIT_GUESS";
      playerId: string;
      round: number;
      guess: string;
    }
  | {
      type: "SEND_REACTION";
      playerId: string;
      emoji: ReactionEmoji;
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
  | "CLAIM_SEAT_SPECTATORS_ONLY";

export type KickReasonCode = "HOST_KICKED";

export type HostErrorCode =
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "ALREADY_BOUND"
  | "INVALID_PHASE"
  | "AVATAR_LOBBY_ONLY"
  | "NICKNAME_LOBBY_ONLY"
  | "READY_LOBBY_ONLY"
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
const RECONNECT_TOKEN_REGEX = /^[A-Za-z0-9_-]{32,128}$/;
const SAFE_IDENTIFIER_REGEX = /^[A-Za-z0-9_-]+$/;
const WIRE_REASON_CODE_REGEX = /^[A-Z][A-Z0-9_]{1,63}$/;
const RESERVED_PROPERTY_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const RESERVED_LOCAL_PLAYER_ID_REGEX = /^(?:host|bot)_/i;

export const VALID_JOIN_REJECT_REASON_CODES: ReadonlySet<JoinRejectReasonCode> = new Set([
  "ROOM_INACTIVE",
  "INVALID_PLAYER_ID",
  "RESERVED_PLAYER_ID",
  "INVALID_REJOIN",
  "DUPLICATE_PLAYER_ID",
  "DUPLICATE_SPECTATOR_ID",
  "PLAYER_BLOCKED",
  "SPECTATORS_DISABLED",
  "SPECTATORS_FULL",
  "ROOM_LOCKED",
  "ROOM_FULL",
  "CLAIM_SEAT_LOBBY_ONLY",
  "CLAIM_SEAT_SPECTATORS_ONLY",
]);

export const VALID_KICK_REASON_CODES: ReadonlySet<KickReasonCode> = new Set(["HOST_KICKED"]);

export const VALID_HOST_ERROR_CODES: ReadonlySet<HostErrorCode> = new Set([
  "UNAUTHORIZED",
  "FORBIDDEN",
  "ALREADY_BOUND",
  "INVALID_PHASE",
  "AVATAR_LOBBY_ONLY",
  "NICKNAME_LOBBY_ONLY",
  "READY_LOBBY_ONLY",
  "CLAIM_SEAT_LOBBY_ONLY",
  "INVALID_ROLE",
  "ROOM_FULL",
  "UNSUPPORTED",
  "CLAIM_SEAT_REJECTED",
  "INVALID_MESSAGE",
  "RATE_LIMITED",
  "TOO_MANY_INVALID_MESSAGES",
]);

export const VALID_CLIENT_TRANSPORT_ERROR_CODES: ReadonlySet<ClientTransportErrorCode> = new Set([
  "CONNECTION_FAILED",
  "JOIN_REJECTED",
  "CONNECT_TIMEOUT",
  "INVALID_JOIN_PAYLOAD",
  "PEER_UNAVAILABLE",
  "ROOM_FULL",
  "ROOM_NOT_FOUND",
  "INVALID_ROOM_CODE",
]);

export function isValidWireReasonCode(value: unknown): value is string {
  return (
    typeof value === "string" && WIRE_REASON_CODE_REGEX.test(value) && !isUnsafePropertyKey(value)
  );
}

export function isJoinRejectReasonCode(value: unknown): value is JoinRejectReasonCode {
  return (
    typeof value === "string" && VALID_JOIN_REJECT_REASON_CODES.has(value as JoinRejectReasonCode)
  );
}

export function isKickReasonCode(value: unknown): value is KickReasonCode {
  return typeof value === "string" && VALID_KICK_REASON_CODES.has(value as KickReasonCode);
}

export function isHostErrorCode(value: unknown): value is HostErrorCode {
  return typeof value === "string" && VALID_HOST_ERROR_CODES.has(value as HostErrorCode);
}

export function isClientTransportErrorCode(value: unknown): value is ClientTransportErrorCode {
  return (
    typeof value === "string" &&
    VALID_CLIENT_TRANSPORT_ERROR_CODES.has(value as ClientTransportErrorCode)
  );
}

/**
 * Returns true if `key` is a reserved prototype key or exists on `Object.prototype`.
 */
export function isUnsafePropertyKey(key: string): boolean {
  return RESERVED_PROPERTY_KEYS.has(key) || Object.hasOwn(Object.prototype, key);
}

/**
 * Validates an identifier (such as `playerId` or `senderId`) against a strict
 * alphanumeric/hyphen/underscore allowlist and rejects reserved prototype keys.
 */
export function isSafeIdentifier(value: unknown, minLen = 2, maxLen = 64): value is string {
  if (typeof value !== "string") return false;
  if (value.length < minLen || value.length > maxLen) return false;
  if (!SAFE_IDENTIFIER_REGEX.test(value)) return false;
  return !isUnsafePropertyKey(value);
}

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

export function isReservedLocalPlayerId(playerId: string): boolean {
  return RESERVED_LOCAL_PLAYER_ID_REGEX.test(playerId.trim());
}

export function isValidReconnectToken(value: unknown): value is string {
  return typeof value === "string" && RECONNECT_TOKEN_REGEX.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype || Object.getPrototypeOf(proto) === null;
}

const CLIENT_MESSAGE_ALLOWED_KEYS: Readonly<
  Record<ClientToHostMessage["type"], ReadonlySet<string>>
> = {
  JOIN: new Set(["type", "playerId", "nickname", "avatarEmoji", "avatarColor", "asSpectator"]),
  REJOIN: new Set([
    "type",
    "playerId",
    "nickname",
    "reconnectToken",
    "avatarEmoji",
    "avatarColor",
    "asSpectator",
  ]),
  UPDATE_AVATAR: new Set(["type", "playerId", "avatarEmoji", "avatarColor"]),
  UPDATE_NICKNAME: new Set(["type", "playerId", "nickname"]),
  SET_READY: new Set(["type", "playerId", "ready"]),
  CLAIM_SEAT: new Set(["type", "playerId", "nickname", "avatarEmoji", "avatarColor"]),
  SUBMIT_GUESS: new Set(["type", "playerId", "round", "guess"]),
  SEND_REACTION: new Set(["type", "playerId", "emoji"]),
  LEAVE: new Set(["type", "playerId"]),
  PING: new Set(["type", "playerId", "ts"]),
};

function hasOnlyAllowedKeys(
  value: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
): boolean {
  const keys = Object.keys(value);
  if (keys.length > allowedKeys.size) return false;
  for (const key of keys) {
    if (!allowedKeys.has(key)) return false;
  }
  return true;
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

function isValidClientPlayerId(value: unknown): value is string {
  return isSafeIdentifier(value, 2, 64) && !isReservedLocalPlayerId(value);
}

/**
 * Validates an untrusted message sent from a player client to the host.
 */
export function isValidClientMessage(value: unknown): value is ClientToHostMessage {
  if (!isPlainObject(value) || typeof value["type"] !== "string") return false;
  const type = value["type"];
  if (!Object.hasOwn(CLIENT_MESSAGE_ALLOWED_KEYS, type)) return false;
  const allowedKeys = CLIENT_MESSAGE_ALLOWED_KEYS[type as ClientToHostMessage["type"]];
  if (!hasOnlyAllowedKeys(value, allowedKeys)) return false;

  switch (type) {
    case "JOIN":
      return (
        isValidClientPlayerId(value["playerId"]) &&
        isNonEmptyString(value["nickname"], 2, 24) &&
        (value["avatarEmoji"] == null || isValidAvatarEmoji(value["avatarEmoji"])) &&
        (value["avatarColor"] == null || isValidAvatarColor(value["avatarColor"])) &&
        (value["asSpectator"] == null || typeof value["asSpectator"] === "boolean")
      );
    case "REJOIN":
      return (
        isValidClientPlayerId(value["playerId"]) &&
        (value["nickname"] == null || isNonEmptyString(value["nickname"], 2, 24)) &&
        (value["reconnectToken"] == null || isValidReconnectToken(value["reconnectToken"])) &&
        (value["avatarEmoji"] == null || isValidAvatarEmoji(value["avatarEmoji"])) &&
        (value["avatarColor"] == null || isValidAvatarColor(value["avatarColor"])) &&
        (value["asSpectator"] == null || typeof value["asSpectator"] === "boolean")
      );
    case "UPDATE_AVATAR":
      return (
        isValidClientPlayerId(value["playerId"]) &&
        isValidAvatarEmoji(value["avatarEmoji"]) &&
        isValidAvatarColor(value["avatarColor"])
      );
    case "UPDATE_NICKNAME":
      return isValidClientPlayerId(value["playerId"]) && isNonEmptyString(value["nickname"], 2, 24);
    case "SET_READY":
      return isValidClientPlayerId(value["playerId"]) && typeof value["ready"] === "boolean";
    case "CLAIM_SEAT":
      return (
        isValidClientPlayerId(value["playerId"]) &&
        (value["nickname"] == null || isNonEmptyString(value["nickname"], 2, 24)) &&
        (value["avatarEmoji"] == null || isValidAvatarEmoji(value["avatarEmoji"])) &&
        (value["avatarColor"] == null || isValidAvatarColor(value["avatarColor"]))
      );
    case "SUBMIT_GUESS":
      return (
        isValidClientPlayerId(value["playerId"]) &&
        isFiniteNumber(value["round"]) &&
        Number.isInteger(value["round"]) &&
        value["round"] >= 1 &&
        isNonEmptyString(value["guess"], 1, 60)
      );
    case "SEND_REACTION":
      return isValidClientPlayerId(value["playerId"]) && isValidReactionEmoji(value["emoji"]);
    case "LEAVE":
      return isValidClientPlayerId(value["playerId"]);
    case "PING":
      return isValidClientPlayerId(value["playerId"]) && isFiniteNumber(value["ts"]);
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
        isSafeIdentifier(value["playerId"], 2, 64) &&
        typeof value["accepted"] === "boolean" &&
        (value["role"] == null || value["role"] === "player" || value["role"] === "spectator") &&
        (value["canSpectate"] == null || typeof value["canSpectate"] === "boolean") &&
        (value["spectatorCount"] == null ||
          (isFiniteNumber(value["spectatorCount"]) &&
            Number.isInteger(value["spectatorCount"]) &&
            value["spectatorCount"] >= 0 &&
            value["spectatorCount"] <= MAX_SPECTATORS_PER_ROOM)) &&
        (value["assignedNickname"] == null || isNonEmptyString(value["assignedNickname"], 1, 32)) &&
        (value["reconnectToken"] == null || isValidReconnectToken(value["reconnectToken"])) &&
        (value["reasonCode"] === undefined || isValidWireReasonCode(value["reasonCode"])) &&
        (value["reason"] == null || typeof value["reason"] === "string") &&
        (value["room"] == null || isValidRoomState(value["room"]))
      );
    case "KICKED":
      return (
        isSafeIdentifier(value["playerId"], 2, 64) &&
        (value["reasonCode"] === undefined || isValidWireReasonCode(value["reasonCode"])) &&
        (value["reason"] == null || typeof value["reason"] === "string")
      );
    case "REACTION_BURST":
      return (
        isSafeIdentifier(value["playerId"], 2, 64) &&
        isNonEmptyString(value["nickname"], 1, 32) &&
        isValidAvatarEmoji(value["avatarEmoji"]) &&
        isValidAvatarColor(value["avatarColor"]) &&
        isValidReactionEmoji(value["emoji"]) &&
        isFiniteNumber(value["sentAt"]) &&
        value["sentAt"] >= 0
      );
    case "PONG":
      return isFiniteNumber(value["ts"]) && isFiniteNumber(value["serverNow"]);
    case "ERROR":
      return isNonEmptyString(value["code"], 1, 64) && isNonEmptyString(value["message"], 1, 256);
    default:
      return false;
  }
}
