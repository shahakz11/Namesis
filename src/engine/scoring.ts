/**
 * Round scoring, competition ranking (1, 1, 3, 4), uniqueness bonus (+20 for < 15 people),
 * rarity tiers/meters, leaderboard & podium tie-breakers, and WhatsApp share summary.
 */

import { recordDailyChallengeResult, recordSoloGameResult } from "@/network/matchRecorder";
import type { DailyRoundDetail, SoloRarestNameRecord } from "@/network/storage";
import {
  type ConstraintId,
  type CountryCode,
  DEFAULT_COUNTRY_CODE,
  getOwnRecordValue,
  type LookupSource,
  type MostConsistentRecord,
  type NameHighlightRecord,
  type Player,
  type PodiumEntry,
  type RankedLeaderboardEntry,
  type RarityTier,
  type RoomState,
  type RoundResult,
  type Submission,
  type SubmissionStatus,
  type Team,
  type TeamLeaderboardEntry,
  type TeamPodiumEntry,
  type TeamRoundStanding,
} from "@/types";
import { type CountryCalibrationInput, getCountryCalibration } from "./calibration";
import { matchesConstraint } from "./constraints";
import { type DailyRoundOutcome, formatDailyRarityGrid } from "./dailyRarity";
import type { NameDatabase } from "./database";
import { getCountryNormalizer, stripInvisibleBidiMarks } from "./normalize";

const RANK_BASE_POINTS: readonly [number, number, number, number] = [100, 70, 50, 25];

function basePointsForRank(rank: number): number {
  if (rank === 1) return RANK_BASE_POINTS[0];
  if (rank === 2) return RANK_BASE_POINTS[1];
  if (rank === 3) return RANK_BASE_POINTS[2];
  return RANK_BASE_POINTS[3];
}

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

interface ScoreRoundOptions {
  /** Round score multiplier (defaults to 1; e.g. 2 for Final Round 2×). */
  multiplier?: number;
}

/**
 * Evaluates and scores all active (`!joinedMidRound`) players' submissions for a round.
 *
 * Guarantees:
 * - Never triggers `data.gov.il` network lookup when constraint fails first.
 * - Detects duplicates using final-letter-unified canonical keys (`אברהמ` === `אברהם`).
 * - Applies standard competition ranking (`1, 1, 3, 4`) for population count ties.
 * - Awards `+20` Uniqueness Bonus (`rarityBonus`) for valid unique names with `count > 0 && count < 15`.
 * - Multiplies `(basePoints + rarityBonus)` by `options.multiplier` (default `1`) for valid submissions.
 */
export async function scoreRound(
  players: readonly Player[],
  submissions: Readonly<Record<string, Submission>>,
  constraintId: ConstraintId,
  db: NameDatabase,
  calibration?: CountryCalibrationInput,
  options?: ScoreRoundOptions,
): Promise<RoundResult[]> {
  const rawMultiplier = options?.multiplier;
  const multiplier =
    typeof rawMultiplier === "number" && Number.isFinite(rawMultiplier) && rawMultiplier >= 1
      ? rawMultiplier
      : 1;
  const cal = getCountryCalibration(calibration ?? db.country ?? DEFAULT_COUNTRY_CODE);
  const activeCountry: CountryCode = cal.country;
  const normalizer = getCountryNormalizer(activeCountry);
  const activePlayers = players.filter((p) => !p.joinedMidRound);

  const evaluated: EvaluatedSubmission[] = await Promise.all(
    activePlayers.map(async (player): Promise<EvaluatedSubmission> => {
      const sub = getOwnRecordValue(submissions, player.id);
      const rawInput = stripInvisibleBidiMarks(sub?.rawName ?? "");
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
        multiplier,
        points: (basePoints + rarityBonus) * multiplier,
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
      multiplier,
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

function roundTeamAverage(value: number): number {
  return Math.round(value * 10) / 10;
}

interface TeamStandingComparable {
  averagePoints: number;
  bestRarityCount: number | null;
  firstPlaceCount: number;
}

function compareTeamsForStandings(a: TeamStandingComparable, b: TeamStandingComparable): number {
  if (b.averagePoints !== a.averagePoints) return b.averagePoints - a.averagePoints;

  const aRarity = a.bestRarityCount ?? Number.POSITIVE_INFINITY;
  const bRarity = b.bestRarityCount ?? Number.POSITIVE_INFINITY;
  if (aRarity !== bRarity) return aRarity - bRarity;

  if (b.firstPlaceCount !== a.firstPlaceCount) {
    return b.firstPlaceCount - a.firstPlaceCount;
  }

  return 0;
}

function getOrderedTeamList(teams: Readonly<Record<string, Team>> | readonly Team[]): Team[] {
  const list = Array.isArray(teams) ? [...teams] : Object.values(teams);
  return list.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Computes per-round team standings by averaging points across each squad's active
 * teammates in that round. Tie-breakers:
 * 1. `averagePoints` descending
 * 2. lowest team `bestRarityCount` ascending (rarest valid name)
 * 3. `firstPlaceCount` descending
 */
export function computeTeamRoundStandings(
  teams: Readonly<Record<string, Team>> | readonly Team[],
  players: readonly Player[] | Readonly<Record<string, Player>>,
  roundResults: readonly RoundResult[],
  calibration?: CountryCalibrationInput,
): TeamRoundStanding[] {
  const cal = getCountryCalibration(calibration);
  const teamList = getOrderedTeamList(teams);
  if (teamList.length === 0) return [];

  const playerList = Array.isArray(players) ? players : Object.values(players);
  const teamIdByPlayerId = new Map<string, string>();
  for (const player of playerList) {
    if (player.teamId) {
      teamIdByPlayerId.set(player.id, player.teamId);
    }
  }

  const resultsByTeamId = new Map<string, RoundResult[]>();
  for (const team of teamList) {
    resultsByTeamId.set(team.id, []);
  }
  for (const res of roundResults) {
    const teamId = teamIdByPlayerId.get(res.playerId);
    if (!teamId) continue;
    const bucket = resultsByTeamId.get(teamId);
    if (bucket) {
      bucket.push(res);
    }
  }

  const rawEntries = teamList.map((team) => {
    const memberResults = resultsByTeamId.get(team.id) ?? [];
    const activeMemberCount = memberResults.length;
    let totalPoints = 0;
    let bestRarityCount: number | null = null;
    let firstPlaceCount = 0;

    for (const res of memberResults) {
      totalPoints += res.points;
      if (res.status === "valid") {
        if (res.rank === 1) {
          firstPlaceCount += 1;
        }
        if (res.count > 0 && (bestRarityCount === null || res.count < bestRarityCount)) {
          bestRarityCount = res.count;
        }
      }
    }

    const averagePoints =
      activeMemberCount > 0 ? roundTeamAverage(totalPoints / activeMemberCount) : 0;

    return {
      team,
      averagePoints,
      totalPoints,
      activeMemberCount,
      bestRarityCount,
      firstPlaceCount,
      memberResults,
    };
  });

  rawEntries.sort((a, b) => {
    const cmp = compareTeamsForStandings(a, b);
    if (cmp !== 0) return cmp;
    const nameCmp = a.team.name.localeCompare(b.team.name, cal.collationLocale);
    if (nameCmp !== 0) return nameCmp;
    return a.team.id.localeCompare(b.team.id);
  });

  let prev: (typeof rawEntries)[number] | null = null;
  let prevRank = 0;

  return rawEntries.map((entry, idx): TeamRoundStanding => {
    const isTie = prev !== null && compareTeamsForStandings(prev, entry) === 0;
    const rank = isTie ? prevRank : idx + 1;
    prev = entry;
    prevRank = rank;
    return {
      ...entry,
      rank,
    };
  });
}

/**
 * Ranks teams cumulatively across rounds using fair per-round averages across active teammates.
 * When `roundResults` is omitted or empty, falls back to averaging members' cumulative scores.
 * Tie-breakers:
 * 1. `averageScore` descending
 * 2. lowest team `bestRarityCount` ascending
 * 3. `firstPlaceCount` descending
 */
export function rankTeamLeaderboard(
  teams: Readonly<Record<string, Team>> | readonly Team[],
  players: readonly Player[] | Readonly<Record<string, Player>>,
  options?: {
    roundResults?: Readonly<Record<number, readonly RoundResult[]>>;
    currentRound?: number;
    previousRanks?: ReadonlyMap<string, number>;
    calibration?: CountryCalibrationInput;
  },
): TeamLeaderboardEntry[] {
  const cal = getCountryCalibration(options?.calibration);
  const teamList = getOrderedTeamList(teams);
  if (teamList.length === 0) return [];

  const playerList = Array.isArray(players) ? players : Object.values(players);
  const membersByTeamId = new Map<string, Player[]>();
  for (const team of teamList) {
    membersByTeamId.set(team.id, []);
  }
  for (const player of playerList) {
    if (player.teamId) {
      const bucket = membersByTeamId.get(player.teamId);
      if (bucket) {
        bucket.push(player);
      }
    }
  }

  const roundEntries = options?.roundResults
    ? Object.entries(options.roundResults)
        .map(([k, v]) => [Number(k), v] as const)
        .filter(
          ([roundNum, list]) => Number.isInteger(roundNum) && roundNum >= 1 && list.length > 0,
        )
        .sort((a, b) => a[0] - b[0])
    : [];

  const cumulativeAvgByTeam = new Map<string, number>();
  const currentRoundAvgByTeam = new Map<string, number>();
  const roundBestRarityByTeam = new Map<string, number | null>();
  const roundFirstPlaceByTeam = new Map<string, number>();

  for (const [roundNum, results] of roundEntries) {
    const roundStandings = computeTeamRoundStandings(teamList, playerList, results, cal);
    for (const rs of roundStandings) {
      cumulativeAvgByTeam.set(
        rs.team.id,
        roundTeamAverage((cumulativeAvgByTeam.get(rs.team.id) ?? 0) + rs.averagePoints),
      );
      if (options?.currentRound !== undefined && roundNum === options.currentRound) {
        currentRoundAvgByTeam.set(rs.team.id, rs.averagePoints);
      }
      if (rs.bestRarityCount !== null) {
        const curBest = roundBestRarityByTeam.get(rs.team.id) ?? null;
        if (curBest === null || rs.bestRarityCount < curBest) {
          roundBestRarityByTeam.set(rs.team.id, rs.bestRarityCount);
        }
      }
      roundFirstPlaceByTeam.set(
        rs.team.id,
        (roundFirstPlaceByTeam.get(rs.team.id) ?? 0) + rs.firstPlaceCount,
      );
    }
  }

  const hasRoundResults = roundEntries.length > 0;
  const rawEntries = teamList.map((team) => {
    const members = membersByTeamId.get(team.id) ?? [];
    const activeMembers = members.filter((p) => !p.joinedMidRound);
    const activeMemberCount = activeMembers.length > 0 ? activeMembers.length : members.length;
    const totalScore = members.reduce((sum, p) => sum + p.score, 0);

    let bestRarityCount: number | null = roundBestRarityByTeam.get(team.id) ?? null;
    let firstPlaceFromMembers = 0;
    for (const member of members) {
      firstPlaceFromMembers += member.firstPlaceCount;
      if (
        member.bestRarityCount !== null &&
        (bestRarityCount === null || member.bestRarityCount < bestRarityCount)
      ) {
        bestRarityCount = member.bestRarityCount;
      }
    }
    const firstPlaceCount = Math.max(
      firstPlaceFromMembers,
      roundFirstPlaceByTeam.get(team.id) ?? 0,
    );

    const averageScore = hasRoundResults
      ? (cumulativeAvgByTeam.get(team.id) ?? 0)
      : activeMemberCount > 0
        ? roundTeamAverage(
            (activeMembers.length > 0 ? activeMembers : members).reduce(
              (sum, p) => sum + p.score,
              0,
            ) / activeMemberCount,
          )
        : 0;

    return {
      team,
      averagePoints: averageScore,
      averageScore,
      totalScore,
      roundAveragePoints: currentRoundAvgByTeam.get(team.id) ?? 0,
      activeMemberCount,
      members,
      bestRarityCount,
      firstPlaceCount,
    };
  });

  rawEntries.sort((a, b) => {
    const cmp = compareTeamsForStandings(a, b);
    if (cmp !== 0) return cmp;
    const nameCmp = a.team.name.localeCompare(b.team.name, cal.collationLocale);
    if (nameCmp !== 0) return nameCmp;
    return a.team.id.localeCompare(b.team.id);
  });

  let prev: (typeof rawEntries)[number] | null = null;
  let prevRank = 0;

  return rawEntries.map((entry, idx): TeamLeaderboardEntry => {
    const isTie = prev !== null && compareTeamsForStandings(prev, entry) === 0;
    const rank = isTie ? prevRank : idx + 1;
    const previousRank = options?.previousRanks?.get(entry.team.id) ?? null;
    const rankDelta = previousRank !== null ? previousRank - rank : 0;

    prev = entry;
    prevRank = rank;

    return {
      team: entry.team,
      rank,
      previousRank,
      rankDelta,
      averageScore: entry.averageScore,
      totalScore: entry.totalScore,
      roundAveragePoints: entry.roundAveragePoints,
      activeMemberCount: entry.activeMemberCount,
      members: entry.members,
      bestRarityCount: entry.bestRarityCount,
      firstPlaceCount: entry.firstPlaceCount,
    };
  });
}

/**
 * Computes top-3 team podium entries respecting tie-breakers and shared ranks.
 */
export function computeTeamPodium(
  teams: Readonly<Record<string, Team>> | readonly Team[],
  players: readonly Player[] | Readonly<Record<string, Player>>,
  options?: {
    roundResults?: Readonly<Record<number, readonly RoundResult[]>>;
    calibration?: CountryCalibrationInput;
  },
): TeamPodiumEntry[] {
  return rankTeamLeaderboard(teams, players, options)
    .slice(0, 3)
    .map(({ team, rank, averageScore, members }) => ({
      team,
      rank,
      averageScore,
      members,
    }));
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

export { type DailyRoundOutcome, formatDailyRarityGrid };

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

/**
 * Extracts compact per-round answer details for the local player from `room.roundResults`
 * and `room.roundConstraints`, omitting bot submissions to keep persisted storage bounded.
 */
export function extractDailyRoundDetails(
  room: RoomState,
  playerId: string,
  totalRounds: number = room.settings.roundsCount,
  calibration?: CountryCalibrationInput,
): DailyRoundDetail[] {
  const cal = getCountryCalibration(calibration ?? room.settings.country);
  const details: DailyRoundDetail[] = [];
  for (let roundNum = 1; roundNum <= totalRounds; roundNum += 1) {
    const key = String(roundNum);
    const constraintId =
      (room.roundConstraints
        ? getOwnRecordValue(room.roundConstraints as Record<string, ConstraintId>, key)
        : undefined) ?? "none";
    const results = getOwnRecordValue(room.roundResults as Record<string, RoundResult[]>, key);
    const mine = results?.find((entry) => entry.playerId === playerId);
    if (mine) {
      const safeCount =
        typeof mine.count === "number" && Number.isFinite(mine.count) && mine.count > 0
          ? Math.floor(mine.count)
          : 0;
      const safePoints =
        typeof mine.points === "number" && Number.isFinite(mine.points) && mine.points > 0
          ? Math.floor(mine.points)
          : 0;
      const outcome: DailyRoundOutcome =
        mine.status === "valid" && safeCount > 0 ? getRarityTier(safeCount, cal) : "miss";
      details.push({
        constraintId,
        submittedName: mine.submittedName,
        canonicalName: mine.canonicalName,
        count: safeCount,
        status: mine.status,
        points: safePoints,
        outcome,
      });
    } else {
      details.push({
        constraintId,
        submittedName: "",
        canonicalName: "",
        count: 0,
        status: "no_submission",
        points: 0,
        outcome: "miss",
      });
    }
  }
  return details;
}

function createNameHighlightRecord(res: RoundResult, round: number): NameHighlightRecord {
  return {
    name: res.canonicalName || res.submittedName,
    count: res.count,
    playerId: res.playerId,
    nickname: res.nickname,
    round,
  };
}

function updateMostCommonHighlight(
  targetRoom: RoomState,
  res: RoundResult,
  targetRound: number,
): void {
  if (
    res.count > 0 &&
    (!targetRoom.mostCommonOverall || res.count > targetRoom.mostCommonOverall.count)
  ) {
    targetRoom.mostCommonOverall = createNameHighlightRecord(res, targetRound);
  }
}

const AFK_BENCH_MISSED_ROUNDS_THRESHOLD = 2;

export function applyRoundResultsToRoom(
  targetRoom: RoomState,
  targetRound: number,
  results: readonly RoundResult[],
  options?: { skipAfkBenching?: boolean },
): string[] {
  targetRoom.roundResults[targetRound] = [...results];

  const skipAfkBenching = Boolean(options?.skipAfkBenching);
  const newlyBenchedPlayerIds: string[] = [];
  const duplicateGroups = new Set<string>();
  for (const res of results) {
    const player = getOwnRecordValue(targetRoom.players, res.playerId);
    if (!player) continue;

    player.score += res.points;

    if (res.status === "no_submission") {
      if (
        !skipAfkBenching &&
        !player.isBot &&
        player.connected &&
        !(player.isHost && !targetRoom.settings.hostPlays)
      ) {
        const nextMissed = (player.consecutiveMissedRounds ?? 0) + 1;
        player.consecutiveMissedRounds = nextMissed;
        if (nextMissed >= AFK_BENCH_MISSED_ROUNDS_THRESHOLD && !player.isAfkBenched) {
          player.isAfkBenched = true;
          newlyBenchedPlayerIds.push(player.id);
        }
      }
    } else {
      player.consecutiveMissedRounds = 0;
      player.isAfkBenched = false;
    }

    if (res.status === "valid") {
      player.validRounds += 1;
      if (res.rank === 1) {
        player.streak += 1;
        player.firstPlaceCount += 1;
      } else {
        player.streak = 0;
      }
      if (res.count > 0) {
        player.bestRarityCount =
          player.bestRarityCount === null ? res.count : Math.min(player.bestRarityCount, res.count);

        if (!targetRoom.rarestOverall || res.count < targetRoom.rarestOverall.count) {
          targetRoom.rarestOverall = createNameHighlightRecord(res, targetRound);
        }
        updateMostCommonHighlight(targetRoom, res, targetRound);
      }
    } else {
      player.streak = 0;
      if (res.status === "duplicate") {
        duplicateGroups.add(res.canonicalName || res.submittedName);
        updateMostCommonHighlight(targetRoom, res, targetRound);
      }
    }
  }

  targetRoom.totalDuplicateCollisions += duplicateGroups.size;
  targetRoom.mostConsistentPlayer = computeMostConsistent(targetRoom);
  return newlyBenchedPlayerIds;
}

export function findPlayerRarestValidName(
  targetRoom: RoomState,
  playerId: string | null,
): SoloRarestNameRecord | null {
  if (!playerId) return null;
  let best: SoloRarestNameRecord | null = null;
  for (const roundEntries of Object.values(targetRoom.roundResults)) {
    for (const res of roundEntries) {
      if (res.playerId !== playerId || res.status !== "valid" || res.count <= 0) {
        continue;
      }
      const name = (res.canonicalName || res.submittedName).trim();
      if (!name) continue;
      if (!best || res.count < best.count) {
        best = { name, count: res.count };
      }
    }
  }
  return best;
}

export { recordDailyChallengeResult, recordSoloGameResult };
