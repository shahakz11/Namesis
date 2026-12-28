/**
 * Round scoring, competition ranking (1, 1, 3, 4), uniqueness bonus (+20 for < 15 people),
 * rarity tiers/meters, leaderboard & podium tie-breakers, and WhatsApp share summary.
 */

import { getCountryMeta } from "@/data/countryMeta";
import {
  type ConstraintId,
  type CountryCode,
  DEFAULT_COUNTRY_CODE,
  DEFAULT_UI_LOCALE,
  getOwnRecordValue,
  type LookupSource,
  type MostConsistentRecord,
  type Player,
  type PodiumEntry,
  type RankedLeaderboardEntry,
  type RarityTier,
  type RoomState,
  type RoundResult,
  type Submission,
  type SubmissionStatus,
  type UiLocale,
} from "@/types";
import {
  type CountryCalibrationInput,
  getCountryCalibration,
  getNumberLocale,
  IL_CALIBRATION,
} from "./calibration";
import { matchesConstraint } from "./constraints";
import type { NameDatabase } from "./database";
import { getCountryNormalizer } from "./normalize";

export const ULTRA_RARE_THRESHOLD = IL_CALIBRATION.ultraRareThreshold;
export const ULTRA_RARE_BONUS_POINTS = IL_CALIBRATION.ultraRareBonusPoints;

const RANK_BASE_POINTS: readonly [number, number, number, number] = [100, 70, 50, 25];

function basePointsForRank(rank: number): number {
  if (rank === 1) return RANK_BASE_POINTS[0];
  if (rank === 2) return RANK_BASE_POINTS[1];
  if (rank === 3) return RANK_BASE_POINTS[2];
  return RANK_BASE_POINTS[3];
}

/**
 * Fixed CBS population-count thresholds (19,734-name database, counts 5–130,529).
 * Rarity tiers are determined 100% by these absolute thresholds — never by round rank,
 * relative count among players, or within-round percentile.
 */
export const RARITY_TIER_THRESHOLDS = IL_CALIBRATION.rarityTierThresholds;

export function getRarityTier(count: number, calibration?: CountryCalibrationInput): RarityTier {
  const { rarityTierThresholds } = getCountryCalibration(calibration);
  if (count < rarityTierThresholds.legendaryMaxExclusive) return "legendary";
  if (count < rarityTierThresholds.veryRareMaxExclusive) return "very_rare";
  if (count < rarityTierThresholds.rareMaxExclusive) return "rare";
  if (count < rarityTierThresholds.familiarMaxExclusive) return "familiar";
  return "mainstream";
}

export function computeRarityPct(count: number, calibration?: CountryCalibrationInput): number {
  const { rarityPctMaxCount } = getCountryCalibration(calibration);
  const maxLog = Math.log10(rarityPctMaxCount);
  return Math.round(
    Math.max(8, Math.min(100, (1 - Math.log10(Math.max(1, count)) / maxLog) * 100)),
  );
}

interface EvaluatedSubmission {
  player: Player;
  rawName: string;
  canonicalName: string;
  count: number;
  status: SubmissionStatus;
  source: LookupSource;
  submittedAt: number;
}

const STATUS_SORT_ORDER: Readonly<Record<SubmissionStatus, number>> = {
  valid: 0,
  duplicate: 1,
  invalid_constraint: 2,
  not_found: 3,
  no_submission: 4,
};

/**
 * Evaluates and scores all active (`!joinedMidRound`) players' submissions for a round.
 *
 * Guarantees:
 * - Never triggers `data.gov.il` network lookup when constraint fails first.
 * - Detects duplicates using final-letter-unified canonical keys (`אברהמ` === `אברהם`).
 * - Applies standard competition ranking (`1, 1, 3, 4`) for population count ties.
 * - Awards `+20` Uniqueness Bonus (`rarityBonus`) for valid unique names with `count > 0 && count < 15`.
 */
export async function scoreRound(
  players: readonly Player[],
  submissions: Readonly<Record<string, Submission>>,
  constraintId: ConstraintId,
  db: NameDatabase,
  calibration?: CountryCalibrationInput,
): Promise<RoundResult[]> {
  const cal = getCountryCalibration(calibration ?? db.country ?? DEFAULT_COUNTRY_CODE);
  const activeCountry: CountryCode = cal.country;
  const normalizer = getCountryNormalizer(activeCountry);
  const activePlayers = players.filter((p) => !p.joinedMidRound);

  const evaluated: EvaluatedSubmission[] = await Promise.all(
    activePlayers.map(async (player): Promise<EvaluatedSubmission> => {
      const sub = getOwnRecordValue(submissions, player.id);
      const rawInput = sub?.rawName ?? "";
      const rawName = rawInput.trim();
      const submittedAt = sub?.submittedAt ?? Number.MAX_SAFE_INTEGER;

      if (!rawName) {
        return {
          player,
          rawName: "",
          canonicalName: "",
          count: 0,
          status: "no_submission",
          source: "none",
          submittedAt,
        };
      }

      const norm = normalizer.normalize(rawName);
      if (!normalizer.isValid(rawInput)) {
        return {
          player,
          rawName,
          canonicalName: norm,
          count: 0,
          status: "not_found",
          source: "none",
          submittedAt,
        };
      }

      // 1. Synchronous local lookup first (local_db / session-cached remote)
      const localLookup = db.lookup(norm);
      const candidateForConstraint = localLookup.found ? localLookup.canonical : norm;

      // 2. Check constraint BEFORE any network fallback (never hit data.gov.il on constraint failure!)
      if (!matchesConstraint(candidateForConstraint, constraintId, activeCountry)) {
        return {
          player,
          rawName,
          canonicalName: candidateForConstraint,
          count: localLookup.found ? localLookup.count : 0,
          status: "invalid_constraint",
          source: localLookup.source,
          submittedAt,
        };
      }

      // 3. Resolve via data.gov.il fallback only if local missed and constraint passed
      const finalLookup = localLookup.found ? localLookup : await db.lookupWithFallback(norm);

      if (!finalLookup.found || finalLookup.count < 1) {
        return {
          player,
          rawName,
          canonicalName: finalLookup.canonical || norm,
          count: 0,
          status: "not_found",
          source: "none",
          submittedAt,
        };
      }

      // Re-verify constraint against canonical form returned from remote API
      if (!matchesConstraint(finalLookup.canonical, constraintId, activeCountry)) {
        return {
          player,
          rawName,
          canonicalName: finalLookup.canonical,
          count: finalLookup.count,
          status: "invalid_constraint",
          source: finalLookup.source,
          submittedAt,
        };
      }

      return {
        player,
        rawName,
        canonicalName: finalLookup.canonical,
        count: finalLookup.count,
        status: "valid",
        source: finalLookup.source,
        submittedAt,
      };
    }),
  );

  // Duplicate detection across all tentatively valid submissions using country-specific dedupe keys
  const dedupeGroups = new Map<string, EvaluatedSubmission[]>();
  for (const item of evaluated) {
    if (item.status !== "valid") continue;
    const dedupeKey = normalizer.toDedupeKey(item.canonicalName);
    const bucket = dedupeGroups.get(dedupeKey);
    if (bucket) {
      bucket.push(item);
    } else {
      dedupeGroups.set(dedupeKey, [item]);
    }
  }

  for (const group of dedupeGroups.values()) {
    if (group.length > 1) {
      for (const item of group) {
        item.status = "duplicate";
      }
    }
  }

  // Sort valid unique submissions ascending by population count
  const validItems = evaluated
    .filter((item) => item.status === "valid")
    .sort((a, b) => {
      if (a.count !== b.count) return a.count - b.count;
      if (a.submittedAt !== b.submittedAt) return a.submittedAt - b.submittedAt;
      return a.player.id.localeCompare(b.player.id);
    });

  // Competition ranking (1, 1, 3, 4) for exact population count ties
  const rankByPlayerId = new Map<string, number>();
  let prevCount: number | null = null;
  let prevRank = 0;
  for (let i = 0; i < validItems.length; i++) {
    const item = validItems[i];
    if (!item) continue;
    const rank = prevCount !== null && item.count === prevCount ? prevRank : i + 1;
    rankByPlayerId.set(item.player.id, rank);
    prevCount = item.count;
    prevRank = rank;
  }

  // Build final RoundResult[]
  const results: RoundResult[] = evaluated.map((item): RoundResult => {
    const hasCount = item.count >= 1;
    if (item.status === "valid") {
      const rank = rankByPlayerId.get(item.player.id) ?? validItems.length;
      const basePoints = basePointsForRank(rank);
      const rarityBonus =
        item.count > 0 && item.count < cal.ultraRareThreshold ? cal.ultraRareBonusPoints : 0;
      return {
        playerId: item.player.id,
        nickname: item.player.nickname,
        submittedName: item.rawName,
        canonicalName: item.canonicalName,
        count: item.count,
        status: "valid",
        rank,
        basePoints,
        rarityBonus,
        points: basePoints + rarityBonus,
        rarityTier: getRarityTier(item.count, cal),
        rarityPct: computeRarityPct(item.count, cal),
        source: item.source,
      };
    }

    return {
      playerId: item.player.id,
      nickname: item.player.nickname,
      submittedName: item.rawName,
      canonicalName: item.canonicalName,
      count: hasCount ? item.count : 0,
      status: item.status,
      rank: null,
      basePoints: 0,
      rarityBonus: 0,
      points: 0,
      rarityTier: hasCount ? getRarityTier(item.count, cal) : null,
      rarityPct: hasCount ? computeRarityPct(item.count, cal) : 0,
      source: item.source,
    };
  });

  // Sort results: valid (rank asc, count asc), then duplicate, invalid_constraint, not_found, no_submission
  results.sort((a, b) => {
    const statusDiff = STATUS_SORT_ORDER[a.status] - STATUS_SORT_ORDER[b.status];
    if (statusDiff !== 0) return statusDiff;
    if (a.status === "valid" && b.status === "valid") {
      const rankDiff = (a.rank ?? 999) - (b.rank ?? 999);
      if (rankDiff !== 0) return rankDiff;
      if (a.count !== b.count) return a.count - b.count;
    }
    return a.nickname.localeCompare(b.nickname, cal.collationLocale);
  });

  return results;
}

function comparePlayersForStandings(a: Player, b: Player): number {
  if (b.score !== a.score) return b.score - a.score;

  const aRarity = a.bestRarityCount ?? Number.POSITIVE_INFINITY;
  const bRarity = b.bestRarityCount ?? Number.POSITIVE_INFINITY;
  if (aRarity !== bRarity) return aRarity - bRarity;

  if (b.firstPlaceCount !== a.firstPlaceCount) {
    return b.firstPlaceCount - a.firstPlaceCount;
  }

  return 0;
}

/**
 * Ranks players with podium tie-breakers:
 * 1. `score` descending
 * 2. `bestRarityCount` ascending (rarest valid gem wins ties)
 * 3. `firstPlaceCount` descending
 *
 * Players tied across all three criteria share the same competition rank (`1, 1, 3`).
 */
export function rankLeaderboard(
  players: readonly Player[],
  previousRanks?: ReadonlyMap<string, number>,
  calibration?: CountryCalibrationInput,
): RankedLeaderboardEntry[] {
  const cal = getCountryCalibration(calibration);
  const sorted = [...players].sort((a, b) => {
    const cmp = comparePlayersForStandings(a, b);
    if (cmp !== 0) return cmp;
    const nameCmp = a.nickname.localeCompare(b.nickname, cal.collationLocale);
    if (nameCmp !== 0) return nameCmp;
    return a.id.localeCompare(b.id);
  });

  let prevPlayer: Player | null = null;
  let prevRank = 0;

  return sorted.map((player, idx): RankedLeaderboardEntry => {
    const isTieWithPrev =
      prevPlayer !== null && comparePlayersForStandings(prevPlayer, player) === 0;
    const rank = isTieWithPrev ? prevRank : idx + 1;
    const previousRank = previousRanks?.get(player.id) ?? null;
    const rankDelta = previousRank !== null ? previousRank - rank : 0;

    prevPlayer = player;
    prevRank = rank;

    return {
      player,
      rank,
      previousRank,
      rankDelta,
    };
  });
}

/**
 * Computes top-3 podium entries respecting tie-breakers and shared ranks.
 */
export function computePodium(
  players: readonly Player[],
  calibration?: CountryCalibrationInput,
): PodiumEntry[] {
  return rankLeaderboard(players, undefined, calibration)
    .slice(0, 3)
    .map(({ player, rank }) => ({ player, rank }));
}

/**
 * Computes the "Most Consistent" (`מלך/ת הדיוק`) award winner:
 * highest `validRounds`, tie-broken by `firstPlaceCount` desc, then `bestRarityCount` asc.
 * Falls back to deriving stats from `room.roundResults` if player counters are zero.
 */
export function computeMostConsistent(
  room: RoomState,
  calibration?: CountryCalibrationInput,
): MostConsistentRecord | null {
  const cal = getCountryCalibration(calibration ?? room.settings.country);
  const players = Object.values(room.players);
  if (players.length === 0) return null;

  const derived = new Map<
    string,
    { validRounds: number; firstPlaceCount: number; bestRarityCount: number | null }
  >();

  for (const roundList of Object.values(room.roundResults)) {
    for (const res of roundList) {
      if (res.status !== "valid") continue;
      const cur = derived.get(res.playerId) ?? {
        validRounds: 0,
        firstPlaceCount: 0,
        bestRarityCount: null,
      };
      cur.validRounds += 1;
      if (res.rank === 1) cur.firstPlaceCount += 1;
      if (res.count >= 1 && (cur.bestRarityCount === null || res.count < cur.bestRarityCount)) {
        cur.bestRarityCount = res.count;
      }
      derived.set(res.playerId, cur);
    }
  }

  const candidates = players
    .map((p) => {
      const fromResults = derived.get(p.id);
      const validRounds = Math.max(p.validRounds, fromResults?.validRounds ?? 0);
      const firstPlaceCount = Math.max(p.firstPlaceCount, fromResults?.firstPlaceCount ?? 0);
      const bestRarityCount =
        p.bestRarityCount !== null && fromResults?.bestRarityCount != null
          ? Math.min(p.bestRarityCount, fromResults.bestRarityCount)
          : (p.bestRarityCount ?? fromResults?.bestRarityCount ?? null);

      return {
        playerId: p.id,
        nickname: p.nickname,
        score: p.score,
        validRounds,
        firstPlaceCount,
        bestRarityCount,
      };
    })
    .filter((c) => c.validRounds > 0);

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    if (b.validRounds !== a.validRounds) return b.validRounds - a.validRounds;
    if (b.firstPlaceCount !== a.firstPlaceCount) {
      return b.firstPlaceCount - a.firstPlaceCount;
    }
    const aRarity = a.bestRarityCount ?? Number.POSITIVE_INFINITY;
    const bRarity = b.bestRarityCount ?? Number.POSITIVE_INFINITY;
    if (aRarity !== bRarity) return aRarity - bRarity;
    if (b.score !== a.score) return b.score - a.score;
    return a.nickname.localeCompare(b.nickname, cal.collationLocale);
  });

  const best = candidates[0];
  if (!best) return null;
  return {
    playerId: best.playerId,
    nickname: best.nickname,
    validRounds: best.validRounds,
    firstPlaceCount: best.firstPlaceCount,
    bestRarityCount: best.bestRarityCount,
  };
}

function medalForRank(rank: number): string {
  if (rank === 1) return "🥇";
  if (rank === 2) return "🥈";
  if (rank === 3) return "🥉";
  return "🏅";
}

export type DailyRoundOutcome = RarityTier | "miss";

/**
 * Spoiler-free 5-tier rarity emoji mapping aligned with `getRarityTier` thresholds
 * and `RECAP_RARITY_META` colors (`violet`, `amber`, `emerald`, `sky`, `slate`),
 * plus `⬛` for invalid/duplicate/missed rounds.
 */
export const RARITY_TIER_EMOJI: Readonly<Record<DailyRoundOutcome, string>> = Object.freeze({
  legendary: "🟪",
  very_rare: "🟨",
  rare: "🟩",
  familiar: "🟦",
  mainstream: "⬜",
  miss: "⬛",
});

/**
 * Formats a sequence of daily round outcomes into a compact spoiler-free emoji strip.
 */
export function formatDailyRarityGrid(rounds: readonly DailyRoundOutcome[]): string {
  return rounds.map((outcome) => RARITY_TIER_EMOJI[outcome] ?? RARITY_TIER_EMOJI.miss).join("");
}

/**
 * Plain-text emoji-free Hebrew rarity tier labels aligned with `RARITY_TIER_META`
 * in `src/ui/components/roundBadges.ts`, plus `"החמצה"` for missed/invalid rounds.
 */
export const RARITY_TIER_LABEL: Readonly<Record<DailyRoundOutcome, string>> = Object.freeze({
  legendary: "אגדי",
  very_rare: "נדיר מאוד",
  rare: "נדיר",
  familiar: "מוכר",
  mainstream: "נפוץ",
  miss: "החמצה",
});

export interface FormatDailyRarityGridLabelOptions {
  /** Optional prefix prepended before the round-by-round summary (default: `"טבלת נדירות"`). */
  prefix?: string;
}

/**
 * Formats a sequence of daily round outcomes into an emoji-free, screen-reader-friendly
 * Hebrew round-by-round summary.
 */
export function formatDailyRarityGridLabel(
  rounds: readonly DailyRoundOutcome[],
  options?: FormatDailyRarityGridLabelOptions,
): string {
  const prefix = options?.prefix?.trim() || "טבלת נדירות";
  if (rounds.length === 0) {
    return `${prefix}: ללא סיבובים`;
  }
  const summary = rounds
    .map(
      (outcome, index) =>
        `סיבוב ${index + 1} ${RARITY_TIER_LABEL[outcome] ?? RARITY_TIER_LABEL.miss}`,
    )
    .join(", ");
  return `${prefix}: ${summary}`;
}

/**
 * Extracts a player's round-by-round rarity outcomes (`RarityTier | "miss"`) from `room.roundResults`
 * using `getRarityTier(count)` for valid rounds.
 */
export function extractDailyRoundOutcomes(
  room: RoomState,
  playerId: string,
  totalRounds: number = room.settings.roundsCount,
  calibration?: CountryCalibrationInput,
): DailyRoundOutcome[] {
  const cal = getCountryCalibration(calibration ?? room.settings.country);
  const outcomes: DailyRoundOutcome[] = [];
  for (let roundNum = 1; roundNum <= totalRounds; roundNum += 1) {
    const results = getOwnRecordValue(
      room.roundResults as Record<string, RoundResult[]>,
      String(roundNum),
    );
    const mine = results?.find((entry) => entry.playerId === playerId);
    if (mine && mine.status === "valid" && mine.count > 0) {
      outcomes.push(getRarityTier(mine.count, cal));
    } else {
      outcomes.push("miss");
    }
  }
  return outcomes;
}

export interface DailyShareSummaryInput {
  puzzleNumber: number;
  score: number;
  streak: number;
  rounds: readonly DailyRoundOutcome[];
  shareUrl: string;
}

export function formatStreakLabel(
  streak: number,
  locale: UiLocale = DEFAULT_UI_LOCALE,
  numberLocale?: string,
): string {
  const safeStreak = Math.max(0, Math.floor(streak));
  const resolvedNumberLocale = numberLocale ?? getNumberLocale(locale);
  if (locale === "en") {
    if (safeStreak === 1) return "1-day streak";
    return `${safeStreak.toLocaleString(resolvedNumberLocale)}-day streak`;
  }
  if (safeStreak === 1) return "רצף יום 1";
  return `רצף ${safeStreak.toLocaleString(resolvedNumberLocale)} ימים`;
}

/**
 * Formats a spoiler-free Daily Challenge share card (`Namesis #N`, 5-tile rarity grid,
 * total score, streak count, and clean base URL) with zero literal player answers.
 */
export function formatDailyShareSummary(
  input: DailyShareSummaryInput,
  calibration?: CountryCalibrationInput,
  locale?: UiLocale,
): string {
  const cal = getCountryCalibration(calibration);
  const resolvedLocale: UiLocale = locale ?? DEFAULT_UI_LOCALE;
  const numberLocale = locale ? getNumberLocale(locale) : cal.locale;
  const cleanShareUrl = normalizeShareUrl(input.shareUrl);
  const puzzleNum = Math.max(1, Math.floor(input.puzzleNumber));
  const formattedScore = Math.max(0, Math.floor(input.score)).toLocaleString(numberLocale);
  const grid = formatDailyRarityGrid(input.rounds);

  if (resolvedLocale === "en") {
    const statsParts = [`🏆 ${formattedScore} pts`];
    if (input.streak > 0) {
      statsParts.push(`🔥 ${formatStreakLabel(input.streak, "en", numberLocale)}`);
    }

    return [
      `Namesis #${puzzleNum} 📅`,
      grid,
      statsParts.join(" • "),
      "",
      "Try to beat today's Daily Challenge:",
      cleanShareUrl,
    ].join("\n");
  }

  const statsParts = [`🏆 ${formattedScore} נק׳`];
  if (input.streak > 0) {
    statsParts.push(`🔥 ${formatStreakLabel(input.streak, "he", numberLocale)}`);
  }

  return [
    `Namesis #${puzzleNum} 📅`,
    grid,
    statsParts.join(" • "),
    "",
    "נסו לנצח את האתגר היומי:",
    cleanShareUrl,
  ].join("\n");
}

export interface FormatShareSummaryOptions {
  soloMode?: boolean;
  soloPlayerId?: string | null;
  soloRarestName?: { name: string; count: number } | null;
  isNewBestScore?: boolean;
  locale?: UiLocale;
  dailyChallenge?: {
    puzzleNumber: number;
    streak: number;
    rounds?: readonly DailyRoundOutcome[];
    score?: number;
  } | null;
}

const DEFAULT_SHARE_URL = "https://namesis.app";

function normalizeShareUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return DEFAULT_SHARE_URL;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return DEFAULT_SHARE_URL;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return DEFAULT_SHARE_URL;
  }

  parsed.search = "";
  parsed.hash = "";
  const cleanPath = parsed.pathname.replace(/\/+$/, "") || "/";
  return `${parsed.origin}${cleanPath}`;
}

/**
 * Formats a WhatsApp/Telegram-ready post-game summary per docs/GAME_SPEC.md §7.5.
 * Always emits a clean base app URL (stripping `?query` and `#hash`).
 * When `options.dailyChallenge` is set, outputs a spoiler-free `Namesis #N` rarity emoji grid.
 * When `options.soloMode` is true, formats a solo-challenge recap with the clean base URL.
 */
export function formatShareSummary(
  room: RoomState,
  shareUrl: string,
  options?: FormatShareSummaryOptions,
  calibration?: CountryCalibrationInput,
  locale?: UiLocale,
): string {
  const cal = getCountryCalibration(calibration ?? room.settings.country);
  const explicitLocale: UiLocale | undefined = locale ?? options?.locale;
  const resolvedLocale: UiLocale = explicitLocale ?? DEFAULT_UI_LOCALE;
  const numberLocale = explicitLocale ? getNumberLocale(explicitLocale) : cal.locale;
  const cleanShareUrl = normalizeShareUrl(shareUrl);

  if (options?.dailyChallenge) {
    const standings = rankLeaderboard(Object.values(room.players), undefined, cal);
    const soloEntry =
      (options.soloPlayerId
        ? standings.find((entry) => entry.player.id === options.soloPlayerId)
        : null) ??
      standings.find((entry) => !entry.player.isBot) ??
      standings[0];

    const resolvedPlayerId = options.soloPlayerId ?? soloEntry?.player.id ?? "";
    const rounds =
      options.dailyChallenge.rounds ??
      (resolvedPlayerId
        ? extractDailyRoundOutcomes(room, resolvedPlayerId, room.settings.roundsCount, cal)
        : []);
    const score = options.dailyChallenge.score ?? soloEntry?.player.score ?? 0;

    return formatDailyShareSummary(
      {
        puzzleNumber: options.dailyChallenge.puzzleNumber,
        score,
        streak: options.dailyChallenge.streak,
        rounds,
        shareUrl: cleanShareUrl,
      },
      cal,
      explicitLocale,
    );
  }

  if (options?.soloMode) {
    const standings = rankLeaderboard(Object.values(room.players), undefined, cal);
    const soloEntry =
      (options.soloPlayerId
        ? standings.find((entry) => entry.player.id === options.soloPlayerId)
        : null) ??
      standings.find((entry) => !entry.player.isBot) ??
      standings[0];

    const lines: string[] = [
      resolvedLocale === "en" ? "🏆 Namesis — Solo Challenge!" : "🏆 Namesis — אתגר סולו!",
    ];

    if (soloEntry) {
      const formattedScore = soloEntry.player.score.toLocaleString(numberLocale);
      if (resolvedLocale === "en") {
        const personalBestSuffix = options.isNewBestScore ? " (New personal best!)" : "";
        lines.push(
          `${medalForRank(soloEntry.rank)} Finished #${soloEntry.rank} vs bots with ${formattedScore} pts${personalBestSuffix}`,
        );
      } else {
        const personalBestSuffix = options.isNewBestScore ? " (שיא אישי חדש!)" : "";
        lines.push(
          `${medalForRank(soloEntry.rank)} סיימתי במקום ${soloEntry.rank} מול הבוטים עם ${formattedScore} נק׳${personalBestSuffix}`,
        );
      }
    }

    const rarest =
      options.soloRarestName !== undefined
        ? options.soloRarestName
        : room.rarestOverall && (!soloEntry || room.rarestOverall.playerId === soloEntry.player.id)
          ? { name: room.rarestOverall.name, count: room.rarestOverall.count }
          : null;

    if (rarest?.name && rarest.count > 0) {
      const formattedCount = rarest.count.toLocaleString(numberLocale);
      const countryMeta = getCountryMeta(cal.country, resolvedLocale);
      const onlyText = countryMeta.formatOnlyInCountry(formattedCount, resolvedLocale);
      lines.push(
        resolvedLocale === "en"
          ? `💎 My rarest name: "${rarest.name}" (${onlyText})`
          : `💎 השם הכי נדיר שלי: "${rarest.name}" (${onlyText})`,
      );
    }

    lines.push("");
    lines.push(
      resolvedLocale === "en"
        ? "Think you can beat my score? Play now:"
        : "חושבים שתצליחו לעקוף את השיא שלי? שחקו עכשיו:",
    );
    lines.push(cleanShareUrl);

    return lines.join("\n");
  }

  const podium = computePodium(Object.values(room.players), cal);
  const lines: string[] = [
    resolvedLocale === "en" ? "🏆 Namesis — Game Summary!" : "🏆 Namesis — סיכום משחק!",
  ];

  for (const entry of podium) {
    if (resolvedLocale === "en") {
      lines.push(
        `${medalForRank(entry.rank)} #${entry.rank}: ${entry.player.nickname} (${entry.player.score.toLocaleString(numberLocale)} pts)`,
      );
    } else {
      lines.push(
        `${medalForRank(entry.rank)} מקום ${entry.rank}: ${entry.player.nickname} (${entry.player.score} נק׳)`,
      );
    }
  }

  if (room.rarestOverall) {
    const formattedCount = room.rarestOverall.count.toLocaleString(numberLocale);
    const countryMeta = getCountryMeta(cal.country, resolvedLocale);
    const onlyText = countryMeta.formatOnlyInCountry(formattedCount, resolvedLocale);
    lines.push(
      resolvedLocale === "en"
        ? `💎 Rarest name: "${room.rarestOverall.name}" (${onlyText} — ${room.rarestOverall.nickname})`
        : `💎 השם הכי נדיר: "${room.rarestOverall.name}" (${onlyText} — ${room.rarestOverall.nickname})`,
    );
  }

  lines.push("");
  lines.push(
    resolvedLocale === "en"
      ? "Think you know rarer names? Play now:"
      : "חושבים שאתם מכירים שמות יותר נדירים? שחקו עכשיו:",
  );
  lines.push(cleanShareUrl);

  return lines.join("\n");
}
