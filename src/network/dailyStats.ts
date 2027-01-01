import type { DailyRoundOutcome } from "@/engine/scoring";
import {
  type DailyChallengeStorage,
  getEffectiveDailyStreak,
  sanitizeDailyRoundOutcome,
} from "@/network/storage/dailyHistory";

interface DailyCareerStats {
  played: number;
  wins: number;
  winRate: number;
  averageScore: number;
  bestScore: number;
  currentStreak: number;
  bestStreak: number;
  totalRounds: number;
  rarityCounts: Record<DailyRoundOutcome, number>;
}

/**
 * Computes lifetime Daily Challenge career statistics and 6-tier rarity distribution
 * from persisted `DailyChallengeStorage.history` as of `todayDateKey`.
 */
export function computeDailyCareerStats(
  state: DailyChallengeStorage,
  todayDateKey: string,
): DailyCareerStats {
  const rarityCounts: Record<DailyRoundOutcome, number> = {
    legendary: 0,
    very_rare: 0,
    rare: 0,
    familiar: 0,
    mainstream: 0,
    miss: 0,
  };

  const entries = Object.values(state.history);
  const played = entries.length;
  let wins = 0;
  let totalScore = 0;
  let bestScore = 0;
  let totalRounds = 0;

  for (const entry of entries) {
    if (entry.rank === 1) {
      wins += 1;
    }
    totalScore += entry.score;
    if (entry.score > bestScore) {
      bestScore = entry.score;
    }
    for (const outcome of entry.rounds) {
      const safeOutcome = sanitizeDailyRoundOutcome(outcome);
      rarityCounts[safeOutcome] += 1;
      totalRounds += 1;
    }
  }

  return {
    played,
    wins,
    winRate: played > 0 ? Math.round((wins / played) * 100) : 0,
    averageScore: played > 0 ? Math.round(totalScore / played) : 0,
    bestScore,
    currentStreak: getEffectiveDailyStreak(state, todayDateKey),
    bestStreak: state.bestStreak,
    totalRounds,
    rarityCounts,
  };
}
