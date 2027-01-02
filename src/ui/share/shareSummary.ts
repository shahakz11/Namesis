import { CANONICAL_ORIGIN } from "@/config/site";
import { getCountryMeta } from "@/data/countryMeta";
import { COUNTRY_REGISTRY, getCountryDescriptor } from "@/data/countryRegistry";
import type { NameInsights } from "@/data/nameInsights";
import {
  type CountryCalibrationInput,
  getCountryCalibration,
  getNumberLocale,
} from "@/engine/calibration";
import {
  type DailySummaryOptionsBase,
  extractDailySummaryData,
  type RoomSummaryOptionsBase,
  resolveSoloRarestName,
  resolveSoloStanding,
} from "@/engine/matchSummaryData";
import {
  computePodium,
  computeTeamPodium,
  type DailyRoundOutcome,
  formatDailyRarityGrid,
} from "@/engine/scoring";
import { getLocale, tLocale } from "@/i18n";
import { buildSoloChallengeUrl, extractSoloChallengeFromUrl } from "@/network/soloChallengeUrl";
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
import { isolatePlainTextBidi } from "@/ui/bidi";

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
    preserveSoloChallengeParams?: boolean;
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

  if (options?.preserveSoloChallengeParams && parsed.search) {
    const soloParams = extractSoloChallengeFromUrl(trimmed);
    if (soloParams) {
      const normalizedExplicitLocale =
        typeof options.locale === "string" ? options.locale.trim().toLowerCase() : "";
      const explicitLocale = isValidUiLocale(normalizedExplicitLocale)
        ? normalizedExplicitLocale
        : null;
      const effectiveLocale = explicitLocale ?? extractLocaleFromUrl(trimmed);
      return buildSoloChallengeUrl(baseUrl, soloParams, effectiveLocale) ?? baseUrl;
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
    preserveSoloChallengeParams: Boolean(options?.soloMode),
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
      const isolatedRarestName = isolatePlainTextBidi(rarest.name);
      lines.push(
        resolvedLocale === "en"
          ? `💎 My rarest name: "${isolatedRarestName}" (${onlyText})`
          : `💎 השם הכי נדיר שלי: "${isolatedRarestName}" (${onlyText})`,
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

  const players = Object.values(room.players);
  const podium = computePodium(players, cal);
  const isTeamMode =
    room.settings.teamMode === true && Boolean(room.teams && Object.keys(room.teams).length > 0);
  const teamPodium =
    isTeamMode && room.teams
      ? computeTeamPodium(room.teams, players, {
          roundResults: room.roundResults,
          calibration: cal,
        })
      : [];

  const lines: string[] = [];

  if (teamPodium.length > 0) {
    lines.push(
      resolvedLocale === "en"
        ? "🏆 Namesis — Team Mode Summary!"
        : "🏆 Namesis — סיכום משחק קבוצתי!",
    );

    for (const entry of teamPodium) {
      const formattedAvg = entry.averageScore.toLocaleString(numberLocale);
      const isolatedTeamName = isolatePlainTextBidi(entry.team.name);
      if (resolvedLocale === "en") {
        lines.push(
          `${medalForRank(entry.rank)} #${entry.rank}: ${isolatedTeamName} (${formattedAvg} avg pts)`,
        );
      } else {
        lines.push(
          `${medalForRank(entry.rank)} מקום ${entry.rank}: ${isolatedTeamName} (${formattedAvg} נק׳ ממוצע)`,
        );
      }
    }

    const mvp = podium[0];
    if (mvp) {
      const formattedMvpScore = mvp.player.score.toLocaleString(numberLocale);
      const isolatedMvpNickname = isolatePlainTextBidi(mvp.player.nickname);
      lines.push(
        resolvedLocale === "en"
          ? `⭐ MVP: ${isolatedMvpNickname} (${formattedMvpScore} pts)`
          : `⭐ מצטיין/ת המשחק: ${isolatedMvpNickname} (${formattedMvpScore} נק׳)`,
      );
    }
  } else {
    lines.push(resolvedLocale === "en" ? "🏆 Namesis — Game Summary!" : "🏆 Namesis — סיכום משחק!");

    for (const entry of podium) {
      const isolatedNickname = isolatePlainTextBidi(entry.player.nickname);
      if (resolvedLocale === "en") {
        lines.push(
          `${medalForRank(entry.rank)} #${entry.rank}: ${isolatedNickname} (${entry.player.score.toLocaleString(numberLocale)} pts)`,
        );
      } else {
        lines.push(
          `${medalForRank(entry.rank)} מקום ${entry.rank}: ${isolatedNickname} (${entry.player.score.toLocaleString(numberLocale)} נק׳)`,
        );
      }
    }
  }

  if (room.rarestOverall) {
    const formattedCount = room.rarestOverall.count.toLocaleString(numberLocale);
    const countryMeta = getCountryMeta(cal.country, resolvedLocale);
    const onlyText = countryMeta.formatOnlyInCountry(formattedCount, resolvedLocale);
    const isolatedRarestName = isolatePlainTextBidi(room.rarestOverall.name);
    const isolatedPickerNickname = isolatePlainTextBidi(room.rarestOverall.nickname);
    lines.push(
      resolvedLocale === "en"
        ? `💎 Rarest name: "${isolatedRarestName}" (${onlyText} — ${isolatedPickerNickname})`
        : `💎 השם הכי נדיר: "${isolatedRarestName}" (${onlyText} — ${isolatedPickerNickname})`,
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
  const birthsCountry =
    Object.values(COUNTRY_REGISTRY).find((d) => d.insights.metricKind === "births")?.code ??
    DEFAULT_COUNTRY_CODE;
  const country: GameCountry =
    options?.country ??
    insights.country ??
    (insights.attribution?.metricKind === "births" ? birthsCountry : DEFAULT_COUNTRY_CODE);
  const insightsDescriptor = getCountryDescriptor(country).insights;
  const resolvedLocale: UiLocale = options?.locale ?? getLocale();
  const numberLocale = getNumberLocale(resolvedLocale);
  const rawShareUrl =
    options?.shareUrl ?? (typeof window !== "undefined" ? window.location.href : "");
  const cleanShareUrl = normalizeShareUrl(rawShareUrl, {
    country,
    locale: resolvedLocale,
  });

  const name = isolatePlainTextBidi(insights.name.trim());
  const formattedCount = Math.max(0, Math.floor(insights.total)).toLocaleString(numberLocale);
  const yearRange =
    insights.attribution?.yearRange ??
    (insights.decades.length > 0
      ? `${insights.decades[0]?.startYear}–${insights.decades[insights.decades.length - 1]?.endYear}`
      : insightsDescriptor.yearRange);

  const lines: string[] = [
    `📊 ${tLocale(resolvedLocale, insightsDescriptor.shareTriviaKey, {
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

interface DailyCareerShareSummaryInput {
  played: number;
  winRate: number;
  currentStreak: number;
  bestStreak: number;
  bestScore: number;
  averageScore?: number;
}

interface SoloCareerShareSummaryInput {
  gamesPlayed: number;
  wins: number;
  currentStreak: number;
  bestStreak?: number;
  bestScore: number;
  rarestName: { name: string; count: number } | null;
}

const MAX_CAREER_RAREST_NAME_CHARS = 32;

function truncateCareerRarestName(rawName: string): string {
  const trimmed = rawName.trim();
  const chars = Array.from(trimmed);
  if (chars.length <= MAX_CAREER_RAREST_NAME_CHARS) {
    return trimmed;
  }
  return `${chars
    .slice(0, MAX_CAREER_RAREST_NAME_CHARS - 1)
    .join("")
    .trimEnd()}…`;
}

/**
 * Formats a spoiler-free, localized Daily Challenge lifetime career summary
 * with canonical URL normalization (`CANONICAL_ORIGIN`, `country`, `locale`),
 * staying within X's 280 weighted-character limit.
 */
export function formatDailyCareerShareSummary(
  stats: DailyCareerShareSummaryInput,
  calibration?: CountryCalibrationInput,
  locale?: UiLocale,
): string {
  const cal = getCountryCalibration(calibration);
  const resolvedLocale: UiLocale = locale ?? DEFAULT_UI_LOCALE;
  const numberLocale = locale ? getNumberLocale(locale) : cal.locale;
  const cleanShareUrl = normalizeShareUrl(CANONICAL_ORIGIN, {
    country: cal.country,
    locale,
  });

  const safePlayed = Math.max(0, Math.floor(stats.played));
  const safeWinRate = Math.min(100, Math.max(0, Math.round(stats.winRate)));
  const safeBestScore = Math.max(0, Math.floor(stats.bestScore));
  const safeCurrentStreak = Math.max(0, Math.floor(stats.currentStreak));
  const safeBestStreak = Math.max(0, Math.floor(stats.bestStreak));

  const formattedPlayed = safePlayed.toLocaleString(numberLocale);
  const formattedBestScore = safeBestScore.toLocaleString(numberLocale);

  if (resolvedLocale === "en") {
    const lines: string[] = [
      "📅 Namesis — Daily Challenge Stats",
      `📊 ${formattedPlayed} played • ${safeWinRate}% wins • 🏆 Best ${formattedBestScore} pts`,
    ];

    const hasStreak = safeCurrentStreak > 0 || safeBestStreak > 0;
    if (safeCurrentStreak > 0) {
      lines.push(`🔥 ${formatStreakLabel(safeCurrentStreak, "en", numberLocale)}`);
    } else if (safeBestStreak > 0) {
      lines.push(`🔥 Best: ${formatStreakLabel(safeBestStreak, "en", numberLocale)}`);
    }

    lines.push(
      "",
      hasStreak
        ? "Think you can beat my streak? Play now:"
        : "Think you can beat my stats? Play now:",
      cleanShareUrl,
    );
    return lines.join("\n");
  }

  const lines: string[] = [
    "📅 Namesis — סטטיסטיקת האתגר היומי",
    `📊 ${formattedPlayed} משחקים • ${safeWinRate}% ניצחונות • 🏆 שיא ${formattedBestScore} נק׳`,
  ];

  if (safeCurrentStreak > 0) {
    lines.push(`🔥 ${formatStreakLabel(safeCurrentStreak, "he", numberLocale)}`);
  } else if (safeBestStreak > 0) {
    lines.push(`🔥 שיא: ${formatStreakLabel(safeBestStreak, "he", numberLocale)}`);
  }

  lines.push("", "חושבים שתצליחו לעקוף אותי? שחקו עכשיו:", cleanShareUrl);
  return lines.join("\n");
}

/**
 * Formats a concise, bidi-safe, localized Solo lifetime career summary with
 * personal best, win rate, active streak (when > 0), lifetime rarest name (when present),
 * and canonical URL normalization (`CANONICAL_ORIGIN`, `country`, `locale`),
 * staying within X's 280 weighted-character limit.
 */
export function formatSoloCareerShareSummary(
  stats: SoloCareerShareSummaryInput,
  calibration?: CountryCalibrationInput,
  locale?: UiLocale,
): string {
  const cal = getCountryCalibration(calibration);
  const resolvedLocale: UiLocale = locale ?? DEFAULT_UI_LOCALE;
  const numberLocale = locale ? getNumberLocale(locale) : cal.locale;
  const cleanShareUrl = normalizeShareUrl(CANONICAL_ORIGIN, {
    country: cal.country,
    locale,
  });

  const safeGamesPlayed = Math.max(0, Math.floor(stats.gamesPlayed));
  const safeWins = Math.min(safeGamesPlayed, Math.max(0, Math.floor(stats.wins)));
  const winRate = safeGamesPlayed > 0 ? Math.round((safeWins / safeGamesPlayed) * 100) : 0;
  const safeBestScore = Math.max(0, Math.floor(stats.bestScore));
  const safeCurrentStreak = Math.max(0, Math.floor(stats.currentStreak));

  const formattedBestScore = safeBestScore.toLocaleString(numberLocale);
  const rarestNameText = stats.rarestName?.name
    ? truncateCareerRarestName(stats.rarestName.name)
    : "";
  const rarestCount =
    stats.rarestName && Number.isFinite(stats.rarestName.count)
      ? Math.max(0, Math.floor(stats.rarestName.count))
      : 0;

  if (resolvedLocale === "en") {
    const metricsParts = [`⭐ Best ${formattedBestScore} pts`, `${winRate}% wins`];
    if (safeCurrentStreak > 0) {
      metricsParts.push(`🔥 ${formatStreakLabel(safeCurrentStreak, "en", numberLocale)}`);
    }

    const lines: string[] = ["🏆 Namesis — Solo Career Stats", metricsParts.join(" • ")];

    if (rarestNameText && rarestCount > 0) {
      const formattedCount = rarestCount.toLocaleString(numberLocale);
      const onlyText = getCountryMeta(cal.country, "en").formatOnlyInCountry(formattedCount, "en");
      lines.push(`💎 Rarest name: "${isolatePlainTextBidi(rarestNameText)}" (${onlyText})`);
    }

    lines.push("", "Think you can beat my record? Play now:", cleanShareUrl);
    return lines.join("\n");
  }

  const metricsParts = [`⭐ שיא ${formattedBestScore} נק׳`, `${winRate}% ניצחונות`];
  if (safeCurrentStreak > 0) {
    metricsParts.push(`🔥 ${formatStreakLabel(safeCurrentStreak, "he", numberLocale)}`);
  }

  const lines: string[] = ["🏆 Namesis — סטטיסטיקת סולו", metricsParts.join(" • ")];

  if (rarestNameText && rarestCount > 0) {
    const formattedCount = rarestCount.toLocaleString(numberLocale);
    const onlyText = getCountryMeta(cal.country, "he").formatOnlyInCountry(formattedCount, "he");
    lines.push(`💎 השם הכי נדיר: "${isolatePlainTextBidi(rarestNameText)}" (${onlyText})`);
  }

  lines.push("", "חושבים שתצליחו לעקוף את השיא שלי? שחקו עכשיו:", cleanShareUrl);
  return lines.join("\n");
}
