/**
 * Smart Hebrew bot personas, difficulty-weighted rarity sampling,
 * anti-collision selection, and bounded staggered submission delays.
 */

import { AT_UNISEX_NAMES } from "@/data/atUnisexNames";
import { CA_UNISEX_NAMES } from "@/data/caUnisexNames";
import { CH_UNISEX_NAMES } from "@/data/chUnisexNames";
import { FR_UNISEX_NAMES } from "@/data/frUnisexNames";
import { IE_UNISEX_NAMES } from "@/data/ieUnisexNames";
import { UK_UNISEX_NAMES } from "@/data/ukUnisexNames";
import { USA_UNISEX_NAMES } from "@/data/usaUnisexNames";
import {
  type BotDifficulty,
  type BotPersona,
  type ConstraintId,
  DEFAULT_COUNTRY_CODE,
  getOwnRecordValue,
  type Player,
  type RoomState,
  type UiLocale,
} from "@/types";
import { getDefaultLocaleForGameCountry } from "../../shared/countries";
import {
  COUNTRY_CALIBRATIONS,
  type CountryCalibration,
  type CountryCalibrationInput,
  getBotPersonasForLocale,
  getCountryCalibration,
  IL_CALIBRATION,
} from "./calibration";
import { getConstraintById, UNISEX_CANDIDATE_KEYS } from "./constraints";
import type { NameDatabase } from "./database";
import { type CountryNormalizer, getCountryNormalizer } from "./normalize";
import { disambiguateNickname } from "./room";

export const BOT_PERSONAS: readonly BotPersona[] = IL_CALIBRATION.botPersonas;

export const MAX_BOTS_PER_ROOM = BOT_PERSONAS.length;

export type RarityBucket = 0 | 1 | 2 | 3; // 0=common, 1=medium, 2=uncommon, 3=rare

const DIFFICULTY_WEIGHTS: Readonly<
  Record<BotDifficulty, readonly [number, number, number, number]>
> = Object.freeze({
  // [common, medium, uncommon, rare]
  easy: [0.55, 0.35, 0.1, 0.0],
  medium: [0.15, 0.3, 0.4, 0.15],
  hard: [0.0, 0.1, 0.35, 0.55],
});

export function classifyBucket(count: number, calibration?: CountryCalibrationInput): RarityBucket {
  const { botBucketThresholds } = getCountryCalibration(calibration);
  if (count >= botBucketThresholds.commonMinInclusive) return 0;
  if (count >= botBucketThresholds.mediumMinInclusive) return 1;
  if (count >= botBucketThresholds.uncommonMinInclusive) return 2;
  return 3;
}

function sampleBucket(difficulty: BotDifficulty, rng: () => number): RarityBucket {
  const weights = DIFFICULTY_WEIGHTS[difficulty];
  const roll = rng();
  let cumulative = 0;
  for (let i = 0; i < weights.length; i++) {
    cumulative += weights[i] ?? 0;
    if (roll < cumulative) return i as RarityBucket;
  }
  return 3;
}

function generateBotId(existingPlayers: Readonly<Record<string, Player>>): string {
  for (let attempt = 0; attempt < 20; attempt++) {
    const suffix = Math.random().toString(36).slice(2, 8);
    const id = `bot_${Date.now().toString(36)}_${suffix}`;
    if (!existingPlayers[id]) return id;
  }
  return `bot_${Date.now()}_${Object.keys(existingPlayers).length + 1}`;
}

/**
 * Creates a new distinct bot player (up to 6 bots per room).
 * Returns `null` once the room already has 6 bots.
 *
 * When `locale` is provided, selects bot persona names and tags for that UI locale
 * regardless of `calibration.country`. When omitted, preserves `calibration.botPersonas`.
 */
export function createBotPlayer(
  existingPlayers: Readonly<Record<string, Player>>,
  difficulty: BotDifficulty,
  joinedMidRound = false,
  calibration?: CountryCalibrationInput,
  locale?: UiLocale,
): Player | null {
  const cal = getCountryCalibration(calibration);
  const personas = locale ? getBotPersonasForLocale(locale) : cal.botPersonas;
  const resolvedLocale: UiLocale = locale ?? getDefaultLocaleForGameCountry(cal.country);
  const currentPlayers = Object.values(existingPlayers);
  const existingBots = currentPlayers.filter((p) => p.isBot);
  if (existingBots.length >= personas.length) {
    return null;
  }

  const takenNames = new Set(currentPlayers.map((p) => p.nickname.trim().toLowerCase()));

  const persona =
    personas.find((p) => !takenNames.has(p.name.trim().toLowerCase())) ??
    personas[existingBots.length % personas.length];
  if (!persona) {
    return null;
  }

  const nickname = disambiguateNickname(persona.name, existingPlayers, undefined, resolvedLocale);

  return {
    id: generateBotId(existingPlayers),
    nickname,
    score: 0,
    isBot: true,
    isHost: false,
    avatarColor: persona.color,
    botEmoji: persona.emoji,
    botTag: persona.tag,
    botDifficulty: difficulty,
    connected: true,
    joinedMidRound,
    streak: 0,
    validRounds: 0,
    firstPlaceCount: 0,
    bestRarityCount: null,
  };
}

function findBotPersonaSlotIndex(bot: Player): number {
  const calibrations = Object.values(COUNTRY_CALIBRATIONS);
  if (bot.botEmoji && bot.avatarColor) {
    for (const cal of calibrations) {
      const exactIdx = cal.botPersonas.findIndex(
        (p) => p.emoji === bot.botEmoji && p.color === bot.avatarColor,
      );
      if (exactIdx !== -1) return exactIdx;
    }
  }

  if (bot.botEmoji) {
    for (const cal of calibrations) {
      const emojiIdx = cal.botPersonas.findIndex((p) => p.emoji === bot.botEmoji);
      if (emojiIdx !== -1) return emojiIdx;
    }
  }

  const normalizedNick = bot.nickname.trim().toLowerCase();
  if (normalizedNick) {
    for (const cal of calibrations) {
      const nameIdx = cal.botPersonas.findIndex(
        (p) => p.name.trim().toLowerCase() === normalizedNick,
      );
      if (nameIdx !== -1) return nameIdx;
    }
  }

  return -1;
}

/**
 * Pure helper that deterministically re-localizes existing bot players to the
 * target country's bot personas while preserving `id`, `score`, `botDifficulty`,
 * `connected`, and unique nicknames via `disambiguateNickname`.
 */
export function relocalizeBotsForCountry(
  players: Readonly<Record<string, Player>>,
  calibration?: CountryCalibrationInput,
  locale?: UiLocale,
): Record<string, Player> {
  const cal = getCountryCalibration(calibration);
  const targetPersonas = locale ? getBotPersonasForLocale(locale) : cal.botPersonas;
  const resolvedLocale: UiLocale = locale ?? getDefaultLocaleForGameCountry(cal.country);
  const maxBots = Math.min(MAX_BOTS_PER_ROOM, targetPersonas.length);

  // Reserve all human player nicknames first so disambiguateNickname avoids collisions
  const takenPlayers: Record<string, Player> = {};
  for (const [id, player] of Object.entries(players)) {
    if (!player.isBot) {
      takenPlayers[id] = player;
    }
  }

  const usedPersonaIndices = new Set<number>();
  const result: Record<string, Player> = {};
  let botCount = 0;

  for (const [id, player] of Object.entries(players)) {
    if (!player.isBot) {
      result[id] = player;
      continue;
    }

    if (botCount >= maxBots) {
      continue;
    }

    const preferredIdx = findBotPersonaSlotIndex(player);
    let chosenIdx =
      preferredIdx >= 0 &&
      preferredIdx < targetPersonas.length &&
      !usedPersonaIndices.has(preferredIdx)
        ? preferredIdx
        : targetPersonas.findIndex((_, idx) => !usedPersonaIndices.has(idx));

    if (chosenIdx === -1) {
      chosenIdx = botCount % targetPersonas.length;
    }

    const persona = targetPersonas[chosenIdx];
    if (!persona) {
      continue;
    }

    usedPersonaIndices.add(chosenIdx);
    const nickname = disambiguateNickname(persona.name, takenPlayers, undefined, resolvedLocale);
    const relocalized: Player = {
      ...player,
      nickname,
      avatarColor: persona.color,
      botEmoji: persona.emoji,
      botTag: persona.tag,
    };

    takenPlayers[id] = relocalized;
    result[id] = relocalized;
    botCount += 1;
  }

  return result;
}

type BucketedPool = readonly [
  readonly string[],
  readonly string[],
  readonly string[],
  readonly string[],
];

interface BotPoolCache {
  keysRef: readonly string[];
  byProfile: Map<string, Map<ConstraintId, { buckets: BucketedPool; all: readonly string[] }>>;
}

const botPoolCache = new WeakMap<NameDatabase, BotPoolCache>();

function getCalibrationCacheKey(calibration: CountryCalibration): string {
  const { commonMinInclusive, mediumMinInclusive, uncommonMinInclusive } =
    calibration.botBucketThresholds;
  return `${calibration.country}|${commonMinInclusive}|${mediumMinInclusive}|${uncommonMinInclusive}|${calibration.bigBlunderThreshold}`;
}

const US_PREFIX_RANGES: Readonly<
  Partial<Record<ConstraintId, readonly (readonly [string, string])[]>>
> = Object.freeze({
  starts_a: [["A", "B"]],
  starts_j: [["J", "K"]],
  starts_m: [["M", "N"]],
  starts_s: [["S", "T"]],
  starts_c: [["C", "D"]],
  starts_rare_letter: [
    ["Q", "R"],
    ["U", "W"],
    ["X", "["],
  ],
});

const PREFIX_RANGES_BY_COUNTRY: Readonly<
  Record<
    CountryCalibration["country"],
    Readonly<Partial<Record<ConstraintId, readonly (readonly [string, string])[]>>> | null
  >
> = Object.freeze({
  IL: null,
  US: US_PREFIX_RANGES,
  GB: null,
  FR: null,
  CA: null,
  IE: null,
  CH: null,
  AT: null,
});

interface UnisexCandidateSource {
  readonly size: number;
  readonly values: Iterable<string>;
}

const UNISEX_CANDIDATES_BY_COUNTRY: Readonly<
  Record<CountryCalibration["country"], UnisexCandidateSource | null>
> = Object.freeze({
  IL: Object.freeze({ size: UNISEX_CANDIDATE_KEYS.length, values: UNISEX_CANDIDATE_KEYS }),
  US: Object.freeze({ size: USA_UNISEX_NAMES.size, values: USA_UNISEX_NAMES }),
  GB: Object.freeze({ size: UK_UNISEX_NAMES.size, values: UK_UNISEX_NAMES }),
  FR: Object.freeze({ size: FR_UNISEX_NAMES.size, values: FR_UNISEX_NAMES }),
  CA: Object.freeze({ size: CA_UNISEX_NAMES.size, values: CA_UNISEX_NAMES }),
  IE: Object.freeze({ size: IE_UNISEX_NAMES.size, values: IE_UNISEX_NAMES }),
  CH: Object.freeze({ size: CH_UNISEX_NAMES.size, values: CH_UNISEX_NAMES }),
  AT: Object.freeze({ size: AT_UNISEX_NAMES.size, values: AT_UNISEX_NAMES }),
});

function lowerBound(keys: readonly string[], target: string): number {
  let lo = 0;
  let hi = keys.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const midVal = keys[mid];
    if (midVal !== undefined && midVal < target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function isAsciiUpperSortedKeys(keys: readonly string[]): boolean {
  if (keys.length === 0) return true;
  const firstKey = keys[0];
  const lastKey = keys[keys.length - 1];
  if (!firstKey || !lastKey) return false;
  const firstCode = firstKey.charCodeAt(0);
  const lastCode = lastKey.charCodeAt(0);
  return firstCode >= 65 && firstCode <= 90 && lastCode >= 65 && lastCode <= 90;
}

function getBucketedPool(
  db: NameDatabase,
  constraintId: ConstraintId,
  calibration: CountryCalibration,
): { buckets: BucketedPool; all: readonly string[] } {
  const allKeys = db.getAllKeys();
  let cache = botPoolCache.get(db);
  if (!cache || cache.keysRef !== allKeys) {
    cache = { keysRef: allKeys, byProfile: new Map() };
    botPoolCache.set(db, cache);
  }

  const profileKey = getCalibrationCacheKey(calibration);
  let byConstraint = cache.byProfile.get(profileKey);
  if (!byConstraint) {
    byConstraint = new Map();
    cache.byProfile.set(profileKey, byConstraint);
  }

  const cached = byConstraint.get(constraintId);
  if (cached) return cached;

  const constraint = getConstraintById(constraintId, calibration.country);
  const buckets: [string[], string[], string[], string[]] = [[], [], [], []];
  const allCounts = db.getAllCounts?.();
  const hasAlignedCounts = allCounts !== undefined && allCounts.length === allKeys.length;
  const { commonMinInclusive, mediumMinInclusive, uncommonMinInclusive } =
    calibration.botBucketThresholds;
  const bigBlunderThreshold = calibration.bigBlunderThreshold;

  if (constraint.id === "none") {
    if (hasAlignedCounts) {
      for (let i = 0; i < allKeys.length; i += 1) {
        const key = allKeys[i];
        if (key === undefined) continue;
        const count = allCounts[i] ?? bigBlunderThreshold;
        const bucketIdx =
          count >= commonMinInclusive
            ? 0
            : count >= mediumMinInclusive
              ? 1
              : count >= uncommonMinInclusive
                ? 2
                : 3;
        buckets[bucketIdx].push(key);
      }
    } else {
      for (let i = 0; i < allKeys.length; i += 1) {
        const key = allKeys[i];
        if (key === undefined) continue;
        const count = db.getCountForKey(key) ?? bigBlunderThreshold;
        const bucketIdx =
          count >= commonMinInclusive
            ? 0
            : count >= mediumMinInclusive
              ? 1
              : count >= uncommonMinInclusive
                ? 2
                : 3;
        buckets[bucketIdx].push(key);
      }
    }

    const entry = { buckets: buckets as BucketedPool, all: allKeys };
    byConstraint.set(constraintId, entry);
    return entry;
  }

  const matching: string[] = [];
  const countryPrefixRanges = PREFIX_RANGES_BY_COUNTRY[calibration.country];
  const prefixRanges =
    countryPrefixRanges && hasAlignedCounts && isAsciiUpperSortedKeys(allKeys)
      ? countryPrefixRanges[constraint.id]
      : undefined;
  const unisexCandidates = UNISEX_CANDIDATES_BY_COUNTRY[calibration.country];

  if (
    constraint.id === "unisex" &&
    unisexCandidates !== null &&
    allKeys.length > unisexCandidates.size
  ) {
    for (const key of unisexCandidates.values) {
      const count = db.getCountForKey(key);
      if (count !== undefined) {
        matching.push(key);
        const bucketIdx =
          count >= commonMinInclusive
            ? 0
            : count >= mediumMinInclusive
              ? 1
              : count >= uncommonMinInclusive
                ? 2
                : 3;
        buckets[bucketIdx].push(key);
      }
    }
  } else if (prefixRanges && hasAlignedCounts) {
    for (let r = 0; r < prefixRanges.length; r += 1) {
      const range = prefixRanges[r];
      if (!range) continue;
      const start = lowerBound(allKeys, range[0]);
      const end = lowerBound(allKeys, range[1]);
      for (let i = start; i < end; i += 1) {
        const key = allKeys[i];
        if (key === undefined) continue;
        matching.push(key);
        const count = allCounts[i] ?? bigBlunderThreshold;
        const bucketIdx =
          count >= commonMinInclusive
            ? 0
            : count >= mediumMinInclusive
              ? 1
              : count >= uncommonMinInclusive
                ? 2
                : 3;
        buckets[bucketIdx].push(key);
      }
    }
  } else {
    const { matcher } = constraint;
    if (hasAlignedCounts) {
      for (let i = 0; i < allKeys.length; i += 1) {
        const key = allKeys[i];
        if (key === undefined) continue;
        if (matcher(key)) {
          matching.push(key);
          const count = allCounts[i] ?? bigBlunderThreshold;
          const bucketIdx =
            count >= commonMinInclusive
              ? 0
              : count >= mediumMinInclusive
                ? 1
                : count >= uncommonMinInclusive
                  ? 2
                  : 3;
          buckets[bucketIdx].push(key);
        }
      }
    } else {
      for (let i = 0; i < allKeys.length; i += 1) {
        const key = allKeys[i];
        if (key === undefined) continue;
        if (matcher(key)) {
          matching.push(key);
          const count = db.getCountForKey(key) ?? bigBlunderThreshold;
          const bucketIdx =
            count >= commonMinInclusive
              ? 0
              : count >= mediumMinInclusive
                ? 1
                : count >= uncommonMinInclusive
                  ? 2
                  : 3;
          buckets[bucketIdx].push(key);
        }
      }
    }
  }

  const entry = { buckets: buckets as BucketedPool, all: matching };
  byConstraint.set(constraintId, entry);
  return entry;
}

/**
 * Test-only accessor for inspecting cached per-constraint rarity pools.
 */
export function __getBucketedPoolForTests(
  db: NameDatabase,
  constraintId: ConstraintId,
  calibration?: CountryCalibrationInput,
): { buckets: BucketedPool; all: readonly string[] } {
  const cal = getCountryCalibration(calibration ?? db.country ?? DEFAULT_COUNTRY_CODE);
  return getBucketedPool(db, constraintId, cal);
}

function pickUniqueFromList(
  list: readonly string[],
  pickedUnified: ReadonlySet<string>,
  rng: () => number,
  normalizer: CountryNormalizer,
): string | null {
  if (list.length === 0) return null;
  if (pickedUnified.size === 0) {
    const idx = Math.floor(rng() * list.length);
    return list[Math.min(idx, list.length - 1)] ?? list[0] ?? null;
  }

  // O(1) rejection sampling for fast picks even on 50,000+ name databases
  const maxAttempts = Math.min(24, list.length * 2);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const idx = Math.floor(rng() * list.length);
    const candidate = list[Math.min(idx, list.length - 1)];
    if (candidate !== undefined && !pickedUnified.has(normalizer.toDedupeKey(candidate))) {
      return candidate;
    }
  }

  // Deterministic fallback when bucket is tiny and almost exhausted
  const available = list.filter((k) => !pickedUnified.has(normalizer.toDedupeKey(k)));
  if (available.length === 0) return null;
  const idx = Math.floor(rng() * available.length);
  return available[Math.min(idx, available.length - 1)] ?? available[0] ?? null;
}

/**
 * Picks a constraint-valid name for a bot using difficulty-weighted
 * rarity tiers while avoiding guesses already chosen by other bots this round.
 *
 * Uses cached per-constraint rarity buckets + O(1) rejection sampling so bot
 * selection remains instant even on full CBS or SSA datasets (15,000–105,000+ names).
 */
export function pickBotGuess(
  constraintId: ConstraintId,
  difficulty: BotDifficulty,
  db: NameDatabase,
  alreadyPicked: ReadonlySet<string>,
  rng: () => number = Math.random,
  calibration?: CountryCalibrationInput,
): string {
  const cal = getCountryCalibration(calibration ?? db.country ?? DEFAULT_COUNTRY_CODE);
  const normalizer = getCountryNormalizer(cal.country);
  const { buckets, all } = getBucketedPool(db, constraintId, cal);
  if (all.length === 0) {
    return db.getAllKeys()[0] ?? cal.fallbackGuess;
  }

  const pickedUnified = new Set<string>(
    Array.from(alreadyPicked, (name) => normalizer.toDedupeKey(name)),
  );

  const targetBucket = sampleBucket(difficulty, rng);
  const bucketOrder: RarityBucket[] = [targetBucket];
  const stepDirection = difficulty === "hard" ? 1 : -1;
  for (let distance = 1; distance <= 3; distance++) {
    const primaryIdx = targetBucket + stepDirection * distance;
    if (primaryIdx >= 0 && primaryIdx <= 3) {
      bucketOrder.push(primaryIdx as RarityBucket);
    }
    const secondaryIdx = targetBucket - stepDirection * distance;
    if (secondaryIdx >= 0 && secondaryIdx <= 3) {
      bucketOrder.push(secondaryIdx as RarityBucket);
    }
  }

  for (const bucketIdx of bucketOrder) {
    const pick = pickUniqueFromList(buckets[bucketIdx], pickedUnified, rng, normalizer);
    if (pick !== null) return pick;
  }

  // All matching names already picked — pick any matching name
  const fallbackIdx = Math.floor(rng() * all.length);
  return all[Math.min(fallbackIdx, all.length - 1)] ?? all[0] ?? cal.fallbackGuess;
}

/**
 * Computes a realistic staggered submission delay in ms for a bot.
 *
 * Uses stratified jitter across `[minDelayMs, maxDelayMs]` so bots submit organically
 * throughout the round and NEVER exceed `roundDurationSec * 1000`, even with 12+ bots.
 */
export function computeBotDelayMs(
  roundDurationSec: number,
  botIndex: number,
  totalBots: number,
  rng: () => number = Math.random,
): number {
  const durationMs = Math.max(2000, Math.round(roundDurationSec * 1000));
  const hardCeilingMs = Math.max(1000, durationMs - 1000);

  const rawMin = Math.max(3000, Math.round(durationMs * 0.18));
  const minDelayMs = Math.min(rawMin, Math.max(500, Math.round(durationMs * 0.35)));
  const maxDelayMs = Math.min(
    hardCeilingMs,
    Math.max(minDelayMs + 500, Math.round(durationMs * 0.78)),
  );

  const safeTotal = Math.max(1, Math.floor(totalBots));
  const safeIndex = ((Math.floor(botIndex) % safeTotal) + safeTotal) % safeTotal;

  const span = Math.max(0, maxDelayMs - minDelayMs);
  const slotWidth = span / safeTotal;
  const jitter = Math.max(0, Math.min(0.999999, rng()));
  const delay = minDelayMs + safeIndex * slotWidth + jitter * slotWidth;

  return Math.round(Math.max(minDelayMs, Math.min(hardCeilingMs, delay)));
}

export function flushPendingBotGuessesForRoom(
  room: RoomState,
  pendingBotGuesses: Map<string, string>,
  usePreselected: boolean,
  resolvedDb: NameDatabase | null,
  normalizer: Pick<CountryNormalizer, "country" | "normalize" | "toDedupeKey">,
): void {
  const targetRound = room.round;
  const roundSubs = room.submissions[targetRound] ?? {};
  const activePendingBots = Object.values(room.players).filter(
    (p) => p.isBot && !p.joinedMidRound && !getOwnRecordValue(roundSubs, p.id),
  );
  if (activePendingBots.length === 0) return;

  const alreadyPicked = new Set<string>(
    Object.values(roundSubs).map((s) => normalizer.toDedupeKey(s.normalizedName)),
  );
  const now = Date.now();

  for (const bot of activePendingBots) {
    const preselected = usePreselected ? pendingBotGuesses.get(bot.id) : undefined;
    const guess =
      preselected ??
      (resolvedDb
        ? pickBotGuess(
            room.constraint,
            bot.botDifficulty ?? room.settings.botDifficulty,
            resolvedDb,
            alreadyPicked,
            undefined,
            normalizer.country,
          )
        : undefined);
    if (!guess) continue;
    const trimmed = String(guess || "")
      .trim()
      .slice(0, 60);
    if (!trimmed) continue;

    const normalized = normalizer.normalize(trimmed);
    alreadyPicked.add(normalizer.toDedupeKey(normalized));
    roundSubs[bot.id] = {
      playerId: bot.id,
      rawName: trimmed,
      normalizedName: normalized,
      submittedAt: now,
    };
    if (!room.submittedPlayerIds.includes(bot.id)) {
      room.submittedPlayerIds = [...room.submittedPlayerIds, bot.id];
    }
    pendingBotGuesses.delete(bot.id);
  }

  room.submissions[targetRound] = roundSubs;
}
