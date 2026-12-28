import { getCountryMeta } from "@/data/countryMeta";
import { buildDailyChallengeUrl, extractDailyChallengeFromUrl } from "@/network/url";
import type { RoomState } from "@/types";
import { type CountryCalibrationInput, getCountryCalibration } from "./calibration";
import {
  computePodium,
  type DailyRoundOutcome,
  extractDailyRoundOutcomes,
  formatDailyRarityGrid,
  rankLeaderboard,
} from "./scoring";

function medalForRank(rank: number): string {
  if (rank === 1) return "🥇";
  if (rank === 2) return "🥈";
  if (rank === 3) return "🥉";
  return "🏅";
}

export interface DailyShareSummaryInput {
  puzzleNumber: number;
  score: number;
  streak: number;
  rounds: readonly DailyRoundOutcome[];
  shareUrl: string;
}

function formatHebrewStreakLabel(streak: number, locale: string): string {
  const safeStreak = Math.max(0, Math.floor(streak));
  if (safeStreak === 1) return "רצף יום 1";
  return `רצף ${safeStreak.toLocaleString(locale)} ימים`;
}

/**
 * Formats a spoiler-free Daily Challenge share card (`Namesis #N`, 5-tile rarity grid,
 * total score, streak count, and clean base URL) with zero literal player answers.
 */
export function formatDailyShareSummary(
  input: DailyShareSummaryInput,
  calibration?: CountryCalibrationInput,
): string {
  const cal = getCountryCalibration(calibration);
  const cleanShareUrl = normalizeShareUrl(input.shareUrl, { preserveDailyParams: true });
  const puzzleNum = Math.max(1, Math.floor(input.puzzleNumber));
  const formattedScore = Math.max(0, Math.floor(input.score)).toLocaleString(cal.locale);
  const grid = formatDailyRarityGrid(input.rounds);

  const statsParts = [`🏆 ${formattedScore} נק׳`];
  if (input.streak > 0) {
    statsParts.push(`🔥 ${formatHebrewStreakLabel(input.streak, cal.locale)}`);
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
  dailyChallenge?: {
    puzzleNumber: number;
    streak: number;
    rounds?: readonly DailyRoundOutcome[];
    score?: number;
  } | null;
}

const DEFAULT_SHARE_URL = "https://namesis.app";

function normalizeShareUrl(rawUrl: string, options?: { preserveDailyParams?: boolean }): string {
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

  const cleanPath = parsed.pathname.replace(/\/+$/, "") || "/";
  const baseUrl = `${parsed.origin}${cleanPath}`;

  if (options?.preserveDailyParams && parsed.search) {
    const dailyParams = extractDailyChallengeFromUrl(trimmed);
    if (dailyParams) {
      return buildDailyChallengeUrl(baseUrl, dailyParams) ?? baseUrl;
    }
  }

  return baseUrl;
}

/**
 * Formats a WhatsApp/Telegram-ready Hebrew post-game summary per docs/GAME_SPEC.md §7.5.
 * Emits a clean base app URL (stripping `?query` and `#hash`) for Solo/Party matches,
 * while preserving validated Daily Challenge query parameters when `options.dailyChallenge` is set.
 */
export function formatShareSummary(
  room: RoomState,
  shareUrl: string,
  options?: FormatShareSummaryOptions,
  calibration?: CountryCalibrationInput,
): string {
  const cal = getCountryCalibration(calibration ?? room.settings.country);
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
        shareUrl,
      },
      cal,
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

    const lines: string[] = ["🏆 Namesis — אתגר סולו!"];

    if (soloEntry) {
      const formattedScore = soloEntry.player.score.toLocaleString(cal.locale);
      const personalBestSuffix = options.isNewBestScore ? " (שיא אישי חדש!)" : "";
      lines.push(
        `${medalForRank(soloEntry.rank)} סיימתי במקום ${soloEntry.rank} מול הבוטים עם ${formattedScore} נק׳${personalBestSuffix}`,
      );
    }

    const rarest =
      options.soloRarestName !== undefined
        ? options.soloRarestName
        : room.rarestOverall && (!soloEntry || room.rarestOverall.playerId === soloEntry.player.id)
          ? { name: room.rarestOverall.name, count: room.rarestOverall.count }
          : null;

    if (rarest?.name && rarest.count > 0) {
      const formattedCount = rarest.count.toLocaleString(cal.locale);
      const countryMeta = getCountryMeta(cal.country);
      lines.push(
        `💎 השם הכי נדיר שלי: "${rarest.name}" (${countryMeta.formatOnlyInCountry(formattedCount)})`,
      );
    }

    lines.push("");
    lines.push("חושבים שתצליחו לעקוף את השיא שלי? שחקו עכשיו:");
    lines.push(cleanShareUrl);

    return lines.join("\n");
  }

  const podium = computePodium(Object.values(room.players), cal);
  const lines: string[] = ["🏆 Namesis — סיכום משחק!"];

  for (const entry of podium) {
    lines.push(
      `${medalForRank(entry.rank)} מקום ${entry.rank}: ${entry.player.nickname} (${entry.player.score} נק׳)`,
    );
  }

  if (room.rarestOverall) {
    const formattedCount = room.rarestOverall.count.toLocaleString(cal.locale);
    const countryMeta = getCountryMeta(cal.country);
    lines.push(
      `💎 השם הכי נדיר: "${room.rarestOverall.name}" (${countryMeta.formatOnlyInCountry(formattedCount)} — ${room.rarestOverall.nickname})`,
    );
  }

  lines.push("");
  lines.push("חושבים שאתם מכירים שמות יותר נדירים? שחקו עכשיו:");
  lines.push(cleanShareUrl);

  return lines.join("\n");
}
