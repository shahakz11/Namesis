import { CANONICAL_ORIGIN } from "@/config/site";
import { getCountryMeta } from "@/data/countryMeta";
import type { NameInsights } from "@/data/nameInsights";
import { getLocale, tLocale } from "@/i18n";
import {
  buildCountryShareUrl,
  buildDailyChallengeUrl,
  extractDailyChallengeFromUrl,
  extractLocaleFromUrl,
  resolveShareLocaleParam,
} from "@/network/url";
import {
  DEFAULT_COUNTRY_CODE,
  DEFAULT_UI_LOCALE,
  type GameCountry,
  isValidUiLocale,
  type RoomState,
  type UiLocale,
} from "@/types";
import {
  type CountryCalibrationInput,
  getCountryCalibration,
  getNumberLocale,
} from "./calibration";
import {
  type DailySummaryOptionsBase,
  extractDailySummaryData,
  type RoomSummaryOptionsBase,
  resolveSoloRarestName,
  resolveSoloStanding,
} from "./matchSummaryData";
import { computePodium, type DailyRoundOutcome, formatDailyRarityGrid } from "./scoring";

function medalForRank(rank: number): string {
  if (rank === 1) return "🥇";
  if (rank === 2) return "🥈";
  if (rank === 3) return "🥉";
  return "🏅";
}

interface DailyShareSummaryInput {
  puzzleNumber: number;
  score: number;
  streak: number;
  rounds: readonly DailyRoundOutcome[];
  shareUrl: string;
  isArchive?: boolean;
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
  const cleanShareUrl = normalizeShareUrl(input.shareUrl, {
    preserveDailyParams: true,
    country: cal.country,
    locale,
  });
  const puzzleNum = Math.max(1, Math.floor(input.puzzleNumber));
  const formattedScore = Math.max(0, Math.floor(input.score)).toLocaleString(numberLocale);
  const grid = formatDailyRarityGrid(input.rounds);
  const isArchive = Boolean(input.isArchive);

  if (resolvedLocale === "en") {
    const statsParts = [`🏆 ${formattedScore} pts`];
    if (!isArchive && input.streak > 0) {
      statsParts.push(`🔥 ${formatStreakLabel(input.streak, "en", numberLocale)}`);
    }

    return [
      `Namesis #${puzzleNum} 📅`,
      grid,
      statsParts.join(" • "),
      "",
      isArchive
        ? "Try to beat this archived Daily Challenge:"
        : "Try to beat today's Daily Challenge:",
      cleanShareUrl,
    ].join("\n");
  }

  const statsParts = [`🏆 ${formattedScore} נק׳`];
  if (!isArchive && input.streak > 0) {
    statsParts.push(`🔥 ${formatStreakLabel(input.streak, "he", numberLocale)}`);
  }

  return [
    `Namesis #${puzzleNum} 📅`,
    grid,
    statsParts.join(" • "),
    "",
    isArchive ? "נסו לנצח את אתגר הארכיון הזה:" : "נסו לנצח את האתגר היומי:",
    cleanShareUrl,
  ].join("\n");
}

interface FormatShareSummaryOptions extends RoomSummaryOptionsBase {
  dailyChallenge?:
    | (DailySummaryOptionsBase & {
        isArchive?: boolean;
      })
    | null;
}

const DEFAULT_SHARE_URL = CANONICAL_ORIGIN;

export function normalizeShareUrl(
  rawUrl: string,
  options?: {
    preserveDailyParams?: boolean;
    country?: GameCountry;
    locale?: UiLocale | string | null;
  },
): string {
  const hasNonDefaultCountry = Boolean(
    options?.country && options.country !== DEFAULT_COUNTRY_CODE,
  );
  const hasMismatchLocale = resolveShareLocaleParam(options?.country, options?.locale) !== null;
  const fallbackUrl =
    hasNonDefaultCountry || hasMismatchLocale
      ? (buildCountryShareUrl(DEFAULT_SHARE_URL, options?.country, options?.locale) ??
        DEFAULT_SHARE_URL)
      : DEFAULT_SHARE_URL;
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return fallbackUrl;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    // benign-catch: invalid share URL falls back to DEFAULT_SHARE_URL
    return fallbackUrl;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return fallbackUrl;
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, "") || "/";
  const baseUrl = `${parsed.origin}${cleanPath}`;

  if (options?.preserveDailyParams && parsed.search) {
    const dailyParams = extractDailyChallengeFromUrl(trimmed);
    if (dailyParams) {
      const normalizedExplicitLocale =
        typeof options.locale === "string" ? options.locale.trim().toLowerCase() : "";
      const explicitLocale = isValidUiLocale(normalizedExplicitLocale)
        ? normalizedExplicitLocale
        : null;
      const effectiveLocale = explicitLocale ?? extractLocaleFromUrl(trimmed);
      return buildDailyChallengeUrl(baseUrl, dailyParams, effectiveLocale) ?? baseUrl;
    }
  }

  return buildCountryShareUrl(baseUrl, options?.country, options?.locale) ?? baseUrl;
}

/**
 * Formats a WhatsApp/Telegram-ready post-game summary per docs/GAME_SPEC.md §7.5.
 * Emits a clean base app URL (stripping untrusted `?query` and `#hash`) for Solo/Party matches,
 * appending `?country=<CODE>` for non-default country datasets (e.g. `US`), while preserving
 * validated Daily Challenge query parameters when `options.dailyChallenge` is set.
 * When `options.dailyChallenge` is set, outputs a spoiler-free `Namesis #N` rarity emoji grid.
 * When `options.soloMode` is true, formats a solo-challenge recap with the normalized share URL.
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
  const cleanShareUrl = normalizeShareUrl(shareUrl, {
    country: cal.country,
    locale: explicitLocale,
  });

  if (options?.dailyChallenge) {
    const { rounds, score } = extractDailySummaryData(
      room,
      options.dailyChallenge,
      options.soloPlayerId,
      cal,
    );

    return formatDailyShareSummary(
      {
        puzzleNumber: options.dailyChallenge.puzzleNumber,
        score,
        streak: options.dailyChallenge.streak,
        rounds,
        shareUrl,
        isArchive: options.dailyChallenge.isArchive,
      },
      cal,
      explicitLocale,
    );
  }

  if (options?.soloMode) {
    const { soloEntry } = resolveSoloStanding(room, options.soloPlayerId, cal);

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

    const rarest = resolveSoloRarestName(room, soloEntry, options.soloRarestName);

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
        `${medalForRank(entry.rank)} מקום ${entry.rank}: ${entry.player.nickname} (${entry.player.score.toLocaleString(numberLocale)} נק׳)`,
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

interface FormatNameInsightsTriviaOptions {
  shareUrl?: string;
  country?: GameCountry;
  locale?: UiLocale;
}

interface NameInsightsTriviaShare {
  title: string;
  text: string;
  url: string;
  fallbackText: string;
}

/**
 * Formats a concise localized trivia snippet for a loaded `NameInsights` record
 * (IL CBS 1949–2024 residents or US SSA 1880–2025 births), pairing the name,
 * official total, optional peak year/count, and a sanitized country/locale URL.
 */
export function formatNameInsightsTrivia(
  insights: NameInsights,
  options?: FormatNameInsightsTriviaOptions,
): NameInsightsTriviaShare {
  const country: GameCountry =
    options?.country ??
    insights.country ??
    (insights.attribution?.metricKind === "births" ? "US" : DEFAULT_COUNTRY_CODE);
  const isUs = country === "US" || insights.attribution?.metricKind === "births";
  const resolvedLocale: UiLocale = options?.locale ?? getLocale();
  const numberLocale = getNumberLocale(resolvedLocale);
  const rawShareUrl =
    options?.shareUrl ?? (typeof window !== "undefined" ? window.location.href : "");
  const cleanShareUrl = normalizeShareUrl(rawShareUrl, {
    country,
    locale: resolvedLocale,
  });

  const name = insights.name.trim();
  const formattedCount = Math.max(0, Math.floor(insights.total)).toLocaleString(numberLocale);
  const yearRange =
    insights.attribution?.yearRange ??
    (insights.decades.length > 0
      ? `${insights.decades[0]?.startYear}–${insights.decades[insights.decades.length - 1]?.endYear}`
      : isUs
        ? "1880–2025"
        : "1949–2024");

  const lines: string[] = [
    `📊 ${tLocale(resolvedLocale, isUs ? "iShUs" : "iShIl", {
      name,
      count: formattedCount,
      range: yearRange,
    })}`,
  ];

  if (insights.peakYear !== null) {
    if (insights.peakYearCount > 0) {
      lines.push(
        `📈 ${tLocale(resolvedLocale, "iShPk", {
          year: insights.peakYear,
          count: Math.floor(insights.peakYearCount).toLocaleString(numberLocale),
        })}`,
      );
    } else {
      lines.push(
        `📈 ${tLocale(resolvedLocale, "iShPkY", {
          year: insights.peakYear,
        })}`,
      );
    }
  }

  lines.push("");
  lines.push(tLocale(resolvedLocale, "iShCta"));
  lines.push(cleanShareUrl);

  const text = lines.join("\n");
  return {
    title: tLocale(resolvedLocale, "iShTi", { name }),
    text,
    url: cleanShareUrl,
    fallbackText: text,
  };
}
