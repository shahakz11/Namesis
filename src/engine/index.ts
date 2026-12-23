/**
 * Game Engine module contract (Wave 2 `engine` implementation target).
 *
 * Exports locked function/interface signatures so `network` and `ui` can code
 * against `src/engine` in parallel with zero merge conflicts.
 */

import { NAMES_DB } from "@/data/namesDb";
import type {
  BotDifficulty,
  BotPersona,
  ConstraintDefinition,
  ConstraintId,
  GameSettings,
  LiveInputValidation,
  MostConsistentRecord,
  NameLookupResult,
  Player,
  PodiumEntry,
  RankedLeaderboardEntry,
  RarityTier,
  RoomState,
  RoundResult,
  SanitizedRoomState,
  Submission,
} from "@/types";
import { DEFAULT_GAME_SETTINGS } from "@/types";

export const ENGINE_MODULE_READY = true;

/* -------------------------------------------------------------------------- */
/* Normalization & Validation                                                 */
/* -------------------------------------------------------------------------- */

export function normalizeHebrewName(input: string): string {
  return String(input || "").trim();
}

export function unifyFinalLetters(input: string): string {
  return input;
}

export function lettersOnly(normalizedName: string): string {
  return normalizedName.replace(/[\s\-"']/g, "");
}

export function isValidHebrewName(input: string): boolean {
  return normalizeHebrewName(input).length >= 2;
}

export function validateLiveInput(
  _rawInput: string,
  _constraintId: ConstraintId,
): LiveInputValidation {
  return {
    validSyntax: false,
    matchesConstraint: true,
    level: "neutral",
    message: "הקלידו שם פרטי בעברית",
    canSubmit: false,
  };
}

/* -------------------------------------------------------------------------- */
/* Constraints Registry (18 verified constraints per docs/GAME_SPEC.md §4.1)  */
/* -------------------------------------------------------------------------- */

export const ROUND_CONSTRAINTS: readonly ConstraintDefinition[] = [
  {
    id: "none",
    tier: "classic",
    label: "ללא הגבלה",
    description: "כל שם פרטי ישראלי תקף",
    liveClientCheck: true,
    matcher: () => true,
  },
];

export function getConstraintById(id: ConstraintId): ConstraintDefinition {
  return ROUND_CONSTRAINTS.find((c) => c.id === id) ?? ROUND_CONSTRAINTS[0]!;
}

export function matchesConstraint(name: string, constraintId: ConstraintId): boolean {
  return getConstraintById(constraintId).matcher(normalizeHebrewName(name));
}

export function selectNextConstraint(_room: RoomState, _roundNum: number): ConstraintId {
  return "none";
}

/* -------------------------------------------------------------------------- */
/* Name Database & Custom CSV/JSON Overlay                                    */
/* -------------------------------------------------------------------------- */

export interface CustomDbParseResult {
  entries: Record<string, number>;
  skipped: number;
  error?: string;
}

export interface NameDatabase {
  lookup(rawName: string): NameLookupResult;
  lookupWithFallback(
    rawName: string,
    options?: { timeoutMs?: number; skipNetwork?: boolean },
  ): Promise<NameLookupResult>;
  loadCustomEntries(entries: Record<string, number>): number;
  resetCustomDb(): void;
  getCount(): number;
  getCustomCount(): number;
  getAllKeys(): readonly string[];
  getCountForKey(key: string): number | undefined;
}

export function parseCustomDbFile(
  _text: string,
  _fileName: string,
  _fileSizeBytes?: number,
): CustomDbParseResult {
  return { entries: {}, skipped: 0 };
}

export function createNameDatabase(
  baseDb: Readonly<Record<string, number>> = NAMES_DB,
): NameDatabase {
  const keys = Object.keys(baseDb);
  return {
    lookup(rawName: string): NameLookupResult {
      const norm = normalizeHebrewName(rawName);
      const count = baseDb[norm];
      if (count !== undefined) {
        return { found: true, canonical: norm, count, source: "local_db" };
      }
      return { found: false, canonical: norm, count: 0, source: "none" };
    },
    async lookupWithFallback(rawName: string): Promise<NameLookupResult> {
      return this.lookup(rawName);
    },
    loadCustomEntries(): number {
      return 0;
    },
    resetCustomDb(): void {
      // Implemented in Wave 2
    },
    getCount(): number {
      return keys.length;
    },
    getCustomCount(): number {
      return 0;
    },
    getAllKeys(): readonly string[] {
      return keys;
    },
    getCountForKey(key: string): number | undefined {
      return baseDb[key];
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Scoring, Rarity, Leaderboards & Share Formatting                           */
/* -------------------------------------------------------------------------- */

export function getRarityTier(count: number): RarityTier {
  if (count < 100) return "legendary";
  if (count < 1000) return "very_rare";
  if (count < 5000) return "rare";
  if (count < 20000) return "familiar";
  return "mainstream";
}

export function computeRarityPct(count: number): number {
  const maxLog = Math.log10(100000);
  return Math.round(
    Math.max(8, Math.min(100, (1 - Math.log10(Math.max(1, count)) / maxLog) * 100)),
  );
}

export async function scoreRound(
  _players: readonly Player[],
  _submissions: Readonly<Record<string, Submission>>,
  _constraintId: ConstraintId,
  _db: NameDatabase,
): Promise<RoundResult[]> {
  return [];
}

export function rankLeaderboard(
  players: readonly Player[],
  _previousRanks?: ReadonlyMap<string, number>,
): RankedLeaderboardEntry[] {
  return [...players]
    .sort((a, b) => b.score - a.score)
    .map((player, idx) => ({
      player,
      rank: idx + 1,
      previousRank: null,
      rankDelta: 0,
    }));
}

export function computePodium(players: readonly Player[]): PodiumEntry[] {
  return rankLeaderboard(players)
    .slice(0, 3)
    .map(({ player, rank }) => ({ player, rank }));
}

export function computeMostConsistent(_room: RoomState): MostConsistentRecord | null {
  return null;
}

export function formatShareSummary(room: RoomState, shareUrl: string): string {
  return `🏆 Namesis — סיכום משחק (${room.code})\n${shareUrl}`;
}

/* -------------------------------------------------------------------------- */
/* Smart Bots                                                                 */
/* -------------------------------------------------------------------------- */

export const BOT_PERSONAS: readonly BotPersona[] = [
  { name: "יעל (בוט)", emoji: "🦊", tag: "חובבת שמות מהטבע" },
  { name: "תומר (בוט)", emoji: "🦉", tag: "חוקר תנ״ך" },
  { name: "דנה (בוט)", emoji: "✨", tag: "מחפשת פנינים" },
  { name: "איתי (בוט)", emoji: "🦁", tag: "שחקן אמיץ" },
  { name: "רוני (בוט)", emoji: "🐙", tag: "מפתיע/ה תמיד" },
  { name: "עומר (בוט)", emoji: "🐢", tag: "לוקח/ת את הזמן" },
];

export function createBotPlayer(
  _existingPlayers: Readonly<Record<string, Player>>,
  _difficulty: BotDifficulty,
  _joinedMidRound = false,
): Player | null {
  return null;
}

export function pickBotGuess(
  _constraintId: ConstraintId,
  _difficulty: BotDifficulty,
  db: NameDatabase,
  _alreadyPicked: ReadonlySet<string>,
): string {
  return db.getAllKeys()[0] ?? "דוד";
}

export function computeBotDelayMs(
  roundDurationSec: number,
  _botIndex: number,
  _totalBots: number,
): number {
  return Math.max(3000, Math.round(roundDurationSec * 1000 * 0.4));
}

/* -------------------------------------------------------------------------- */
/* Room State Factory & Wire Sanitization                                     */
/* -------------------------------------------------------------------------- */

export function generateRoomCode(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from({ length: 5 }, () => chars[Math.floor(Math.random() * chars.length)]!).join(
    "",
  );
}

export function createRoomState(
  code: string,
  settings: Partial<GameSettings> = {},
): RoomState {
  const now = Date.now();
  return {
    code,
    phase: "lobby",
    round: 1,
    constraint: "none",
    usedConstraints: [],
    settings: { ...DEFAULT_GAME_SETTINGS, ...settings },
    phaseStartedAt: null,
    roundEndsAt: null,
    roundRemainingMs: 0,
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

export function sanitizeRoomForPeer(
  room: RoomState,
  peerPlayerId: string | null,
): SanitizedRoomState {
  if (room.phase !== "input" && room.phase !== "finalizing") {
    return { ...room, sanitizedForPlayerId: peerPlayerId };
  }
  const currentRoundSubs = room.submissions[room.round] ?? {};
  const ownSub = peerPlayerId ? currentRoundSubs[peerPlayerId] : undefined;
  const filteredRoundSubs: Record<string, Submission> =
    ownSub && peerPlayerId ? { [peerPlayerId]: ownSub } : {};

  return {
    ...room,
    submissions: {
      ...room.submissions,
      [room.round]: filteredRoundSubs,
    },
    sanitizedForPlayerId: peerPlayerId,
  };
}

export function disambiguateNickname(
  desired: string,
  _players: Readonly<Record<string, Player>>,
  _excludePlayerId?: string,
): string {
  return desired.trim();
}

export function areAllActiveSubmitted(room: RoomState): boolean {
  const active = Object.values(room.players).filter((p) => !p.joinedMidRound && p.connected);
  if (active.length === 0) return false;
  const subs = room.submissions[room.round] ?? {};
  return active.every((p) => Boolean(subs[p.id]));
}
