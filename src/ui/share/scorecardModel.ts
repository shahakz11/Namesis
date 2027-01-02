/**
 * Branded scorecard view-model builders for Party, Solo, and Daily Challenge
 * PNG rendering.
 *
 * Guarantees spoiler-free Daily Challenge output (never printing literal player
 * answers) and strips sensitive room codes or private query parameters from
 * Solo and Party cards.
 */

import { getCountryMeta } from "@/data/countryMeta";
import {
  type CountryCalibrationInput,
  getCountryCalibration,
  getNumberLocale,
} from "@/engine/calibration";
import type { DailyRoundOutcome } from "@/engine/dailyRarity";
import {
  type DailySummaryOptionsBase,
  extractDailySummaryData,
  type RoomSummaryOptionsBase,
  resolveSoloRarestName,
  resolveSoloStanding,
} from "@/engine/matchSummaryData";
import { computePodium, computeTeamPodium } from "@/engine/scoring";
import {
  formatRankOrdinal,
  isDeferredEnglishCatalogLoaded,
  type TranslationKey,
  type TranslationParams,
  tLocale,
} from "@/i18n";
import { DEFAULT_UI_LOCALE, type RoomState, type TeamColor, type UiLocale } from "@/types";
import { isolatePlainTextBidi } from "@/ui/bidi";
import {
  formatDailyShareSummary,
  formatShareSummary,
  formatStreakLabel,
  normalizeShareUrl,
} from "@/ui/share/shareSummary";

export const SCORECARD_WIDTH = 1080;
export const SCORECARD_HEIGHT = 1350;

type ScorecardKind = "party" | "solo" | "daily";
export type ScorecardShareOutcome = "shared" | "downloaded" | "aborted" | "failed";

export interface ScorecardPodiumItem {
  readonly rank: number;
  readonly nickname: string;
  readonly score: number;
  readonly scoreLabel: string;
  readonly initial: string;
  readonly isMe?: boolean;
  readonly teamColor?: TeamColor;
}

export interface ScorecardRarestHighlight {
  readonly label: string;
  readonly name: string;
  readonly detail: string;
}

export interface ScorecardModel {
  readonly kind: ScorecardKind;
  readonly locale: UiLocale;
  readonly dir: "rtl" | "ltr";
  readonly badge: string;
  readonly title: string;
  readonly isTeamMode?: boolean;
  readonly puzzleNumber?: number;
  readonly podium: readonly ScorecardPodiumItem[];
  readonly teamMvpLine?: string;
  readonly soloRankLine?: string;
  readonly soloScoreLabel?: string;
  readonly isNewBestScore?: boolean;
  readonly personalBestLabel?: string;
  readonly dailyRounds?: readonly DailyRoundOutcome[];
  readonly dailyScoreLabel?: string;
  readonly dailySpoilerFreeNote?: string;
  readonly dailyRankLabel?: string;
  readonly streakLabel?: string;
  readonly rarestHighlight?: ScorecardRarestHighlight | null;
  readonly ctaText: string;
  readonly displayUrl: string;
  readonly filename: string;
  readonly shareTitle: string;
  readonly shareText: string;
}

interface DailyScorecardInput {
  readonly puzzleNumber: number;
  readonly score: number;
  readonly streak: number;
  readonly rounds: readonly DailyRoundOutcome[];
  readonly shareUrl: string;
  readonly rank?: number;
  readonly isArchive?: boolean;
}

interface BuildRoomScorecardOptions extends RoomSummaryOptionsBase {
  readonly dailyChallenge?:
    | (DailySummaryOptionsBase & {
        readonly rank?: number;
        readonly isArchive?: boolean;
      })
    | null;
}

const EN_FALLBACK_STRINGS: Readonly<Record<string, string>> = {
  "podium.shareTitleSolo": "Namesis — Solo Challenge!",
  "podium.shareTitleGame": "Namesis — Game Summary!",
  "podium.shareTitleTeam": "Namesis — Team Mode Summary!",
  "modals.daily.rankVsBots": "{rank} Place vs. bots",
  "scorecard.partyBadge": "Game Over • {count} rounds",
  "scorecard.partyTitle": "Winners Podium!",
  "scorecard.teamBadge": "Team Mode • {count} rounds",
  "scorecard.teamTitle": "Team Winners Podium!",
  "scorecard.avgPoints": "{score} avg pts",
  "scorecard.teamMvp": "MVP: {nickname} ({score} pts)",
  "scorecard.soloBadge": "Solo Challenge • {count} rounds",
  "scorecard.soloTitle": "Solo Challenge!",
  "scorecard.soloRankLine": "Finished #{rank} vs bots",
  "scorecard.dailyBadge": "Daily Challenge",
  "scorecard.dailyTitle": "Daily Challenge Summary",
  "scorecard.dailySpoilerFreeNote": "Spoiler-Free • 5 rounds",
  "scorecard.rarestLabel": "RAREST NAME",
  "scorecard.pickedBy": "Picked by {nickname}",
  "scorecard.ctaParty": "Think you know rarer names?",
  "scorecard.ctaSolo": "Think you can beat my score?",
  "scorecard.ctaDaily": "Try to beat today's Daily Challenge:",
  "scorecard.ctaDailyArchive": "Try to beat this archived Daily Challenge:",
  "scorecard.points": "{score} pts",
  "scorecard.newPersonalBest": "New Personal Best!",
};

function interpolateFallback(template: string, params?: TranslationParams): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    Object.hasOwn(params, key) ? String(params[key]) : match,
  );
}

function resolveCardText(
  locale: UiLocale,
  key: TranslationKey,
  params?: TranslationParams,
): string {
  if (locale === "en" && !isDeferredEnglishCatalogLoaded()) {
    const fallback = EN_FALLBACK_STRINGS[key];
    if (fallback) {
      return interpolateFallback(fallback, params);
    }
  }
  return tLocale(locale, key, params);
}

function formatDisplayHost(cleanUrl: string): string {
  try {
    const parsed = new URL(cleanUrl);
    const path = parsed.pathname.replace(/\/+$/, "");
    return path && path !== "/" ? `${parsed.host}${path}` : parsed.host;
  } catch {
    // benign-catch: fallback to raw string if URL parsing fails
    return cleanUrl;
  }
}

function extractInitial(nickname: string): string {
  const trimmed = nickname.trim();
  if (!trimmed) return "?";
  const firstChar = Array.from(trimmed)[0];
  return firstChar ? firstChar.toUpperCase() : "?";
}

/**
 * Builds a strictly spoiler-free Daily Challenge scorecard model.
 * Never includes literal player answers.
 */
export function buildDailyScorecardModel(
  input: DailyScorecardInput,
  calibration?: CountryCalibrationInput,
  locale?: UiLocale,
): ScorecardModel {
  const cal = getCountryCalibration(calibration);
  const resolvedLocale: UiLocale = locale ?? DEFAULT_UI_LOCALE;
  const dir: "rtl" | "ltr" = resolvedLocale === "en" ? "ltr" : "rtl";
  const numberLocale = locale ? getNumberLocale(locale) : cal.locale;
  const puzzleNumber = Math.max(1, Math.floor(input.puzzleNumber));
  const safeScore = Math.max(0, Math.floor(input.score));
  const formattedScore = safeScore.toLocaleString(numberLocale);
  const cleanBaseUrl = normalizeShareUrl(input.shareUrl, {
    preserveDailyParams: true,
    country: cal.country,
    locale: resolvedLocale,
  });
  const rounds: DailyRoundOutcome[] =
    input.rounds.length > 0 ? Array.from(input.rounds) : ["miss", "miss", "miss", "miss", "miss"];
  const isArchive = Boolean(input.isArchive);

  const shareText = formatDailyShareSummary(
    {
      puzzleNumber,
      score: safeScore,
      streak: input.streak,
      rounds,
      shareUrl: input.shareUrl,
      isArchive,
    },
    cal,
    resolvedLocale,
  );

  return {
    kind: "daily",
    locale: resolvedLocale,
    dir,
    badge: `${resolveCardText(resolvedLocale, "scorecard.dailyBadge")} #${puzzleNumber}`,
    title: resolveCardText(resolvedLocale, "scorecard.dailyTitle"),
    puzzleNumber,
    podium: [],
    dailyRounds: rounds,
    dailyScoreLabel: resolveCardText(resolvedLocale, "scorecard.points", { score: formattedScore }),
    dailySpoilerFreeNote: resolveCardText(resolvedLocale, "scorecard.dailySpoilerFreeNote"),
    dailyRankLabel:
      typeof input.rank === "number" && input.rank > 0
        ? resolveCardText(resolvedLocale, "modals.daily.rankVsBots", {
            rank: formatRankOrdinal(input.rank, resolvedLocale),
          })
        : undefined,
    streakLabel:
      !isArchive && input.streak > 0
        ? formatStreakLabel(input.streak, resolvedLocale, numberLocale)
        : undefined,
    rarestHighlight: null,
    ctaText: resolveCardText(
      resolvedLocale,
      isArchive ? "scorecard.ctaDailyArchive" : "scorecard.ctaDaily",
    ),
    displayUrl: formatDisplayHost(cleanBaseUrl),
    filename: `namesis-daily-${puzzleNumber}.png`,
    shareTitle: `Namesis #${puzzleNumber}`,
    shareText,
  };
}

/**
 * Maps a completed `RoomState` into a structured `ScorecardModel` for Party, Solo,
 * or Daily Challenge PNG rendering. Strips room codes and private query parameters
 * from Solo and Party URLs, and guarantees Daily cards contain zero literal answers.
 */
export function buildRoomScorecardModel(
  room: RoomState,
  shareUrl: string,
  options?: BuildRoomScorecardOptions,
  calibration?: CountryCalibrationInput,
  locale?: UiLocale,
): ScorecardModel {
  const cal = getCountryCalibration(calibration ?? room.settings.country);
  const explicitLocale: UiLocale | undefined = locale ?? options?.locale;
  const resolvedLocale: UiLocale = explicitLocale ?? DEFAULT_UI_LOCALE;
  const dir: "rtl" | "ltr" = resolvedLocale === "en" ? "ltr" : "rtl";
  const numberLocale = explicitLocale ? getNumberLocale(explicitLocale) : cal.locale;
  const cleanBaseUrl = normalizeShareUrl(shareUrl, {
    country: cal.country,
    locale: resolvedLocale,
  });

  if (options?.dailyChallenge) {
    const { soloEntry, rounds, score } = extractDailySummaryData(
      room,
      options.dailyChallenge,
      options.soloPlayerId,
      cal,
    );

    return buildDailyScorecardModel(
      {
        puzzleNumber: options.dailyChallenge.puzzleNumber,
        score,
        streak: options.dailyChallenge.streak,
        rounds,
        shareUrl,
        rank: options.dailyChallenge.rank ?? soloEntry?.rank,
        isArchive: options.dailyChallenge.isArchive,
      },
      cal,
      resolvedLocale,
    );
  }

  const roundsCount = Math.max(1, room.settings.roundsCount);

  if (options?.soloMode) {
    const { standings, soloEntry } = resolveSoloStanding(room, options.soloPlayerId, cal);

    const topEntries: ScorecardPodiumItem[] = standings.slice(0, 3).map((entry) => ({
      rank: entry.rank,
      nickname: entry.player.nickname,
      score: entry.player.score,
      scoreLabel: resolveCardText(resolvedLocale, "scorecard.points", {
        score: entry.player.score.toLocaleString(numberLocale),
      }),
      initial: extractInitial(entry.player.nickname),
      isMe: soloEntry ? entry.player.id === soloEntry.player.id : false,
    }));

    const rarest = resolveSoloRarestName(room, soloEntry, options.soloRarestName);

    let rarestHighlight: ScorecardRarestHighlight | null = null;
    if (rarest?.name && rarest.count > 0) {
      const formattedCount = rarest.count.toLocaleString(numberLocale);
      const countryMeta = getCountryMeta(cal.country, resolvedLocale);
      rarestHighlight = {
        label: resolveCardText(resolvedLocale, "scorecard.rarestLabel"),
        name: isolatePlainTextBidi(rarest.name),
        detail: countryMeta.formatOnlyInCountry(formattedCount, resolvedLocale),
      };
    }

    const soloScore = soloEntry?.player.score ?? 0;
    const soloRank = soloEntry?.rank ?? 1;

    return {
      kind: "solo",
      locale: resolvedLocale,
      dir,
      badge: resolveCardText(resolvedLocale, "scorecard.soloBadge", { count: roundsCount }),
      title: resolveCardText(resolvedLocale, "scorecard.soloTitle"),
      podium: topEntries,
      soloRankLine: resolveCardText(resolvedLocale, "scorecard.soloRankLine", { rank: soloRank }),
      soloScoreLabel: resolveCardText(resolvedLocale, "scorecard.points", {
        score: soloScore.toLocaleString(numberLocale),
      }),
      isNewBestScore: Boolean(options.isNewBestScore),
      personalBestLabel: options.isNewBestScore
        ? resolveCardText(resolvedLocale, "scorecard.newPersonalBest")
        : undefined,
      rarestHighlight,
      ctaText: resolveCardText(resolvedLocale, "scorecard.ctaSolo"),
      displayUrl: formatDisplayHost(cleanBaseUrl),
      filename: "namesis-solo-scorecard.png",
      shareTitle: resolveCardText(resolvedLocale, "podium.shareTitleSolo"),
      shareText: formatShareSummary(
        room,
        cleanBaseUrl,
        {
          soloMode: true,
          soloPlayerId: options.soloPlayerId,
          soloRarestName: options.soloRarestName,
          isNewBestScore: options.isNewBestScore,
          locale: resolvedLocale,
        },
        cal,
        resolvedLocale,
      ),
    };
  }

  const players = Object.values(room.players);
  const podiumEntries = computePodium(players, cal);
  const isTeamMode =
    room.settings.teamMode === true && Boolean(room.teams && Object.keys(room.teams).length > 0);
  const teamPodiumEntries =
    isTeamMode && room.teams
      ? computeTeamPodium(room.teams, players, {
          roundResults: room.roundResults,
          calibration: cal,
        })
      : [];

  let rarestHighlight: ScorecardRarestHighlight | null = null;
  if (room.rarestOverall && room.rarestOverall.count > 0 && room.rarestOverall.name.trim()) {
    const formattedCount = room.rarestOverall.count.toLocaleString(numberLocale);
    const countryMeta = getCountryMeta(cal.country, resolvedLocale);
    const onlyText = countryMeta.formatOnlyInCountry(formattedCount, resolvedLocale);
    const pickedBy = resolveCardText(resolvedLocale, "scorecard.pickedBy", {
      nickname: isolatePlainTextBidi(room.rarestOverall.nickname),
    });
    rarestHighlight = {
      label: resolveCardText(resolvedLocale, "scorecard.rarestLabel"),
      name: isolatePlainTextBidi(room.rarestOverall.name),
      detail: `${onlyText} • ${pickedBy}`,
    };
  }

  if (teamPodiumEntries.length > 0) {
    const squadPodium: ScorecardPodiumItem[] = teamPodiumEntries.slice(0, 3).map((entry) => ({
      rank: entry.rank,
      nickname: entry.team.name,
      score: entry.averageScore,
      scoreLabel: resolveCardText(resolvedLocale, "scorecard.avgPoints", {
        score: entry.averageScore.toLocaleString(numberLocale),
      }),
      initial: extractInitial(entry.team.name),
      teamColor: entry.team.color,
    }));

    const topIndividual = podiumEntries[0];
    const teamMvpLine = topIndividual
      ? resolveCardText(resolvedLocale, "scorecard.teamMvp", {
          nickname: isolatePlainTextBidi(topIndividual.player.nickname),
          score: topIndividual.player.score.toLocaleString(numberLocale),
        })
      : undefined;

    return {
      kind: "party",
      locale: resolvedLocale,
      dir,
      badge: resolveCardText(resolvedLocale, "scorecard.teamBadge", { count: roundsCount }),
      title: resolveCardText(resolvedLocale, "scorecard.teamTitle"),
      isTeamMode: true,
      podium: squadPodium,
      teamMvpLine,
      rarestHighlight,
      ctaText: resolveCardText(resolvedLocale, "scorecard.ctaParty"),
      displayUrl: formatDisplayHost(cleanBaseUrl),
      filename: "namesis-team-scorecard.png",
      shareTitle: resolveCardText(resolvedLocale, "podium.shareTitleTeam"),
      shareText: formatShareSummary(
        room,
        cleanBaseUrl,
        { locale: resolvedLocale },
        cal,
        resolvedLocale,
      ),
    };
  }

  const podium: ScorecardPodiumItem[] = podiumEntries.slice(0, 3).map((entry) => ({
    rank: entry.rank,
    nickname: entry.player.nickname,
    score: entry.player.score,
    scoreLabel: resolveCardText(resolvedLocale, "scorecard.points", {
      score: entry.player.score.toLocaleString(numberLocale),
    }),
    initial: extractInitial(entry.player.nickname),
  }));

  return {
    kind: "party",
    locale: resolvedLocale,
    dir,
    badge: resolveCardText(resolvedLocale, "scorecard.partyBadge", { count: roundsCount }),
    title: resolveCardText(resolvedLocale, "scorecard.partyTitle"),
    podium,
    rarestHighlight,
    ctaText: resolveCardText(resolvedLocale, "scorecard.ctaParty"),
    displayUrl: formatDisplayHost(cleanBaseUrl),
    filename: "namesis-scorecard.png",
    shareTitle: resolveCardText(resolvedLocale, "podium.shareTitleGame"),
    shareText: formatShareSummary(
      room,
      cleanBaseUrl,
      { locale: resolvedLocale },
      cal,
      resolvedLocale,
    ),
  };
}
