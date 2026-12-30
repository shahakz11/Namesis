/**
 * Zero-dependency HTML5 Canvas PNG scorecard renderer and Web Share / download
 * orchestrator for Party, Solo, and Daily Challenge matches.
 *
 * Supports both Hebrew RTL (`ctx.direction = "rtl"`) and English LTR
 * (`ctx.direction = "ltr"`), guarantees spoiler-free Daily Challenge output
 * (never printing literal player answers), and strips sensitive room codes or
 * private query parameters from Solo and Party cards.
 */

import { getCountryMeta } from "@/data/countryMeta";
import {
  formatRankOrdinal,
  isDeferredEnglishCatalogLoaded,
  type TranslationKey,
  type TranslationParams,
  tLocale,
} from "@/i18n";
import { DEFAULT_UI_LOCALE, type RoomState, type UiLocale } from "@/types";
import {
  type CountryCalibrationInput,
  getCountryCalibration,
  getNumberLocale,
} from "./calibration";
import type { DailyRoundOutcome } from "./dailyRarity";
import { computePodium, extractDailyRoundOutcomes, rankLeaderboard } from "./scoring";
import {
  formatDailyShareSummary,
  formatShareSummary,
  formatStreakLabel,
  normalizeShareUrl,
} from "./shareSummary";

export const SCORECARD_WIDTH = 1080;
export const SCORECARD_HEIGHT = 1350;

export type ScorecardKind = "party" | "solo" | "daily";
export type ScorecardShareOutcome = "shared" | "downloaded" | "aborted" | "failed";

export interface ScorecardPodiumItem {
  readonly rank: number;
  readonly nickname: string;
  readonly score: number;
  readonly scoreLabel: string;
  readonly initial: string;
  readonly isMe?: boolean;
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
  readonly puzzleNumber?: number;
  readonly podium: readonly ScorecardPodiumItem[];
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

export interface DailyScorecardInput {
  readonly puzzleNumber: number;
  readonly score: number;
  readonly streak: number;
  readonly rounds: readonly DailyRoundOutcome[];
  readonly shareUrl: string;
  readonly rank?: number;
}

export interface BuildRoomScorecardOptions {
  readonly soloMode?: boolean;
  readonly soloPlayerId?: string | null;
  readonly soloRarestName?: { readonly name: string; readonly count: number } | null;
  readonly isNewBestScore?: boolean;
  readonly locale?: UiLocale;
  readonly dailyChallenge?: {
    readonly puzzleNumber: number;
    readonly streak: number;
    readonly rounds?: readonly DailyRoundOutcome[];
    readonly score?: number;
    readonly rank?: number;
  } | null;
}

const EN_FALLBACK_STRINGS: Readonly<Record<string, string>> = {
  "podium.shareTitleSolo": "Namesis — Solo Challenge!",
  "podium.shareTitleGame": "Namesis — Game Summary!",
  "modals.daily.rankVsBots": "{rank} Place vs. bots",
  "scorecard.partyBadge": "Game Over • {count} rounds",
  "scorecard.partyTitle": "Winners Podium!",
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

  const shareText = formatDailyShareSummary(
    {
      puzzleNumber,
      score: safeScore,
      streak: input.streak,
      rounds,
      shareUrl: input.shareUrl,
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
      input.streak > 0 ? formatStreakLabel(input.streak, resolvedLocale, numberLocale) : undefined,
    rarestHighlight: null,
    ctaText: resolveCardText(resolvedLocale, "scorecard.ctaDaily"),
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

    return buildDailyScorecardModel(
      {
        puzzleNumber: options.dailyChallenge.puzzleNumber,
        score,
        streak: options.dailyChallenge.streak,
        rounds,
        shareUrl,
        rank: options.dailyChallenge.rank ?? soloEntry?.rank,
      },
      cal,
      resolvedLocale,
    );
  }

  const roundsCount = Math.max(1, room.settings.roundsCount);

  if (options?.soloMode) {
    const standings = rankLeaderboard(Object.values(room.players), undefined, cal);
    const soloEntry =
      (options.soloPlayerId
        ? standings.find((entry) => entry.player.id === options.soloPlayerId)
        : null) ??
      standings.find((entry) => !entry.player.isBot) ??
      standings[0];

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

    const rarest =
      options.soloRarestName !== undefined
        ? options.soloRarestName
        : room.rarestOverall && (!soloEntry || room.rarestOverall.playerId === soloEntry.player.id)
          ? { name: room.rarestOverall.name, count: room.rarestOverall.count }
          : null;

    let rarestHighlight: ScorecardRarestHighlight | null = null;
    if (rarest?.name && rarest.count > 0) {
      const formattedCount = rarest.count.toLocaleString(numberLocale);
      const countryMeta = getCountryMeta(cal.country, resolvedLocale);
      rarestHighlight = {
        label: resolveCardText(resolvedLocale, "scorecard.rarestLabel"),
        name: rarest.name,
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

  const podiumEntries = computePodium(Object.values(room.players), cal);
  const podium: ScorecardPodiumItem[] = podiumEntries.slice(0, 3).map((entry) => ({
    rank: entry.rank,
    nickname: entry.player.nickname,
    score: entry.player.score,
    scoreLabel: resolveCardText(resolvedLocale, "scorecard.points", {
      score: entry.player.score.toLocaleString(numberLocale),
    }),
    initial: extractInitial(entry.player.nickname),
  }));

  let rarestHighlight: ScorecardRarestHighlight | null = null;
  if (room.rarestOverall && room.rarestOverall.count > 0 && room.rarestOverall.name.trim()) {
    const formattedCount = room.rarestOverall.count.toLocaleString(numberLocale);
    const countryMeta = getCountryMeta(cal.country, resolvedLocale);
    const onlyText = countryMeta.formatOnlyInCountry(formattedCount, resolvedLocale);
    const pickedBy = resolveCardText(resolvedLocale, "scorecard.pickedBy", {
      nickname: room.rarestOverall.nickname,
    });
    rarestHighlight = {
      label: resolveCardText(resolvedLocale, "scorecard.rarestLabel"),
      name: room.rarestOverall.name,
      detail: `${onlyText} • ${pickedBy}`,
    };
  }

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

// ---------------------------------------------------------------------------
// Canvas 2D Drawing Primitives
// ---------------------------------------------------------------------------

const FONT_STACK = '"Rubik", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function fitCanvasText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (!text) return "";
  if (ctx.measureText(text).width <= maxWidth) return text;
  const ellipsis = "…";
  const chars = Array.from(text);
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = `${chars.slice(0, mid).join("")}${ellipsis}`;
    if (ctx.measureText(candidate).width <= maxWidth) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return low > 0 ? `${chars.slice(0, low).join("")}${ellipsis}` : ellipsis;
}

function drawCrownIcon(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  color: string,
): void {
  const halfW = size * 0.52;
  const topY = cy - size * 0.34;
  const midY = cy + size * 0.04;
  const botY = cy + size * 0.34;
  ctx.save();
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(cx - halfW, botY);
  ctx.lineTo(cx - halfW, topY + size * 0.12);
  ctx.lineTo(cx - halfW * 0.42, midY);
  ctx.lineTo(cx, topY);
  ctx.lineTo(cx + halfW * 0.42, midY);
  ctx.lineTo(cx + halfW, topY + size * 0.12);
  ctx.lineTo(cx + halfW, botY);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawDiamondIcon(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  color: string,
): void {
  const half = size * 0.5;
  ctx.save();
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(cx, cy - half);
  ctx.lineTo(cx + half * 0.85, cy);
  ctx.lineTo(cx, cy + half);
  ctx.lineTo(cx - half * 0.85, cy);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

const DAILY_TILE_PALETTE: Readonly<
  Record<DailyRoundOutcome, { top: string; bottom: string; border: string; miss?: boolean }>
> = {
  legendary: { top: "#c084fc", bottom: "#7e22ce", border: "rgba(216, 180, 254, 0.7)" },
  very_rare: { top: "#fcd34d", bottom: "#d97706", border: "rgba(253, 230, 138, 0.7)" },
  rare: { top: "#34d399", bottom: "#059669", border: "rgba(167, 243, 208, 0.65)" },
  familiar: { top: "#38bdf8", bottom: "#0284c7", border: "rgba(186, 230, 253, 0.65)" },
  mainstream: { top: "#cbd5e1", bottom: "#64748b", border: "rgba(226, 232, 240, 0.6)" },
  miss: { top: "#1e293b", bottom: "#0f172a", border: "rgba(100, 116, 139, 0.45)", miss: true },
};

function drawBackground(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  const bg = ctx.createLinearGradient(0, 0, 0, height);
  bg.addColorStop(0, "#121033");
  bg.addColorStop(0.5, "#0b1126");
  bg.addColorStop(1, "#050816");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);

  // Subtle ambient aurora orbs
  const orb1 = ctx.createRadialGradient(
    width * 0.2,
    height * 0.12,
    10,
    width * 0.2,
    height * 0.12,
    460,
  );
  orb1.addColorStop(0, "rgba(168, 85, 247, 0.30)");
  orb1.addColorStop(1, "rgba(168, 85, 247, 0)");
  ctx.fillStyle = orb1;
  ctx.fillRect(0, 0, width, height);

  const orb2 = ctx.createRadialGradient(
    width * 0.85,
    height * 0.28,
    10,
    width * 0.85,
    height * 0.28,
    420,
  );
  orb2.addColorStop(0, "rgba(244, 114, 182, 0.22)");
  orb2.addColorStop(1, "rgba(244, 114, 182, 0)");
  ctx.fillStyle = orb2;
  ctx.fillRect(0, 0, width, height);

  const orb3 = ctx.createRadialGradient(
    width * 0.5,
    height * 0.88,
    10,
    width * 0.5,
    height * 0.88,
    440,
  );
  orb3.addColorStop(0, "rgba(245, 158, 11, 0.16)");
  orb3.addColorStop(1, "rgba(245, 158, 11, 0)");
  ctx.fillStyle = orb3;
  ctx.fillRect(0, 0, width, height);

  // Outer frosted frame with amber-pink-violet border
  const pad = 42;
  const frameW = width - pad * 2;
  const frameH = height - pad * 2;
  drawRoundedRectPath(ctx, pad, pad, frameW, frameH, 44);
  ctx.fillStyle = "rgba(15, 23, 42, 0.58)";
  ctx.fill();

  const borderGrad = ctx.createLinearGradient(pad, pad, width - pad, height - pad);
  borderGrad.addColorStop(0, "rgba(251, 191, 36, 0.55)");
  borderGrad.addColorStop(0.5, "rgba(244, 114, 182, 0.45)");
  borderGrad.addColorStop(1, "rgba(168, 85, 247, 0.55)");
  ctx.strokeStyle = borderGrad;
  ctx.lineWidth = 3;
  ctx.stroke();
}

function drawHeader(ctx: CanvasRenderingContext2D, model: ScorecardModel, width: number): number {
  const cx = width / 2;

  // Top pill badge
  ctx.save();
  ctx.direction = model.dir;
  ctx.font = `700 28px ${FONT_STACK}`;
  const badgeText = fitCanvasText(ctx, model.badge, width - 220);
  const badgeW = Math.min(width - 160, Math.max(260, ctx.measureText(badgeText).width + 64));
  const badgeH = 58;
  const badgeX = cx - badgeW / 2;
  const badgeY = 92;

  drawRoundedRectPath(ctx, badgeX, badgeY, badgeW, badgeH, 29);
  ctx.fillStyle = "rgba(251, 191, 36, 0.14)";
  ctx.fill();
  ctx.strokeStyle = "rgba(251, 191, 36, 0.42)";
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.fillStyle = "#fde68a";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(badgeText, cx, badgeY + badgeH / 2 + 1);
  ctx.restore();

  // Brand wordmark (always LTR so "Namesis" never reverses in RTL)
  ctx.save();
  ctx.direction = "ltr";
  ctx.font = `900 84px ${FONT_STACK}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const wordGrad = ctx.createLinearGradient(cx - 210, 0, cx + 210, 0);
  wordGrad.addColorStop(0, "#fbbf24");
  wordGrad.addColorStop(0.52, "#f472b6");
  wordGrad.addColorStop(1, "#a855f7");
  ctx.fillStyle = wordGrad;
  ctx.fillText("Namesis", cx, 214);
  ctx.restore();

  // Subtitle
  ctx.save();
  ctx.direction = model.dir;
  ctx.font = `800 44px ${FONT_STACK}`;
  ctx.fillStyle = "#f8fafc";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(fitCanvasText(ctx, model.title, width - 160), cx, 290);
  ctx.restore();

  return 348;
}

function drawRarestHighlightCard(
  ctx: CanvasRenderingContext2D,
  highlight: ScorecardRarestHighlight,
  model: ScorecardModel,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  drawRoundedRectPath(ctx, x, y, w, h, 30);
  const fillGrad = ctx.createLinearGradient(x, y, x + w, y + h);
  fillGrad.addColorStop(0, "rgba(88, 28, 135, 0.42)");
  fillGrad.addColorStop(1, "rgba(30, 27, 75, 0.72)");
  ctx.fillStyle = fillGrad;
  ctx.fill();
  ctx.strokeStyle = "rgba(216, 180, 254, 0.35)";
  ctx.lineWidth = 2;
  ctx.stroke();

  const isRtl = model.dir === "rtl";
  const iconCx = isRtl ? x + 76 : x + w - 76;
  const iconCy = y + h / 2;

  ctx.save();
  ctx.beginPath();
  ctx.arc(iconCx, iconCy, 40, 0, Math.PI * 2);
  ctx.fillStyle = "rgba(192, 132, 252, 0.20)";
  ctx.fill();
  ctx.strokeStyle = "rgba(216, 180, 254, 0.45)";
  ctx.lineWidth = 2;
  ctx.stroke();
  drawDiamondIcon(ctx, iconCx, iconCy, 34, "#e879f9");
  ctx.restore();

  const textX = isRtl ? x + w - 44 : x + 44;
  const maxTextW = w - 180;

  ctx.save();
  ctx.direction = model.dir;
  ctx.textAlign = isRtl ? "right" : "left";
  ctx.textBaseline = "middle";

  ctx.font = `700 24px ${FONT_STACK}`;
  ctx.fillStyle = "#f0abfc";
  ctx.fillText(fitCanvasText(ctx, highlight.label, maxTextW), textX, y + 48);

  ctx.font = `900 48px ${FONT_STACK}`;
  ctx.fillStyle = "#ffffff";
  ctx.fillText(fitCanvasText(ctx, highlight.name, maxTextW), textX, y + 104);

  ctx.font = `500 26px ${FONT_STACK}`;
  ctx.fillStyle = "#cbd5e1";
  ctx.fillText(fitCanvasText(ctx, highlight.detail, maxTextW), textX, y + 158);
  ctx.restore();
}

function drawPartyBody(
  ctx: CanvasRenderingContext2D,
  model: ScorecardModel,
  width: number,
  startY: number,
): void {
  const entries = model.podium;
  const cardX = 88;
  const cardW = width - cardX * 2;
  const hasRarest = Boolean(model.rarestHighlight);
  const podiumBottomY = hasRarest ? startY + 468 : startY + 560;

  if (entries.length > 0) {
    // Visual order: [2nd, 1st, 3rd] when 3 entries, else natural order
    const ordered: ScorecardPodiumItem[] =
      entries.length === 3 && entries[0] && entries[1] && entries[2]
        ? [entries[1], entries[0], entries[2]]
        : Array.from(entries);

    const gap = 24;
    const colCount = ordered.length;
    const colW = Math.min(284, (cardW - gap * (colCount - 1)) / colCount);
    const totalRowW = colW * colCount + gap * (colCount - 1);
    const rowStartX = (width - totalRowW) / 2;

    ordered.forEach((entry, index) => {
      const isFirst = entry.rank === 1;
      const isSecond = entry.rank === 2;
      const colH = isFirst ? 410 : isSecond ? 344 : 316;
      const x = rowStartX + index * (colW + gap);
      const y = podiumBottomY - colH;
      const cx = x + colW / 2;

      drawRoundedRectPath(ctx, x, y, colW, colH, 30);
      if (isFirst) {
        const firstBg = ctx.createLinearGradient(x, y, x, y + colH);
        firstBg.addColorStop(0, "rgba(67, 56, 202, 0.56)");
        firstBg.addColorStop(1, "rgba(24, 28, 52, 0.90)");
        ctx.fillStyle = firstBg;
        ctx.fill();
        ctx.strokeStyle = "rgba(251, 191, 36, 0.65)";
        ctx.lineWidth = 3;
        ctx.stroke();
      } else {
        ctx.fillStyle = "rgba(24, 28, 52, 0.80)";
        ctx.fill();
        ctx.strokeStyle = "rgba(148, 163, 184, 0.24)";
        ctx.lineWidth = 2;
        ctx.stroke();
      }

      if (isFirst) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, y, 32, 0, Math.PI * 2);
        ctx.fillStyle = "#161b2c";
        ctx.fill();
        ctx.strokeStyle = "rgba(251, 191, 36, 0.72)";
        ctx.lineWidth = 2.5;
        ctx.stroke();
        drawCrownIcon(ctx, cx, y, 30, "#fbbf24");
        ctx.restore();
      }

      // Avatar circle
      const avatarY = y + (isFirst ? 116 : 96);
      const avatarR = isFirst ? 56 : 46;
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, avatarY, avatarR, 0, Math.PI * 2);
      const avatarGrad = ctx.createLinearGradient(
        cx - avatarR,
        avatarY - avatarR,
        cx + avatarR,
        avatarY + avatarR,
      );
      if (isFirst) {
        avatarGrad.addColorStop(0, "rgba(251, 191, 36, 0.35)");
        avatarGrad.addColorStop(1, "rgba(225, 78, 246, 0.35)");
      } else {
        avatarGrad.addColorStop(0, "rgba(51, 65, 85, 0.9)");
        avatarGrad.addColorStop(1, "rgba(30, 41, 59, 0.9)");
      }
      ctx.fillStyle = avatarGrad;
      ctx.fill();
      ctx.strokeStyle = isFirst ? "#fbbf24" : isSecond ? "#cbd5e1" : "#d97706";
      ctx.lineWidth = isFirst ? 4 : 3;
      ctx.stroke();

      ctx.direction = model.dir;
      ctx.font = `800 ${isFirst ? 46 : 38}px ${FONT_STACK}`;
      ctx.fillStyle = "#ffffff";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(entry.initial, cx, avatarY + 2);
      ctx.restore();

      // Rank badge pill
      const rankPillR = 22;
      const rankPillX = cx + avatarR * 0.72;
      const rankPillY = avatarY + avatarR * 0.72;
      ctx.save();
      ctx.beginPath();
      ctx.arc(rankPillX, rankPillY, rankPillR, 0, Math.PI * 2);
      ctx.fillStyle = isFirst ? "#fbbf24" : isSecond ? "#94a3b8" : "#b45309";
      ctx.fill();
      ctx.direction = "ltr";
      ctx.font = `900 24px ${FONT_STACK}`;
      ctx.fillStyle = isFirst ? "#1e1b4b" : "#ffffff";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(entry.rank), rankPillX, rankPillY + 1);
      ctx.restore();

      // Nickname
      ctx.save();
      ctx.direction = model.dir;
      ctx.font = `800 ${isFirst ? 34 : 30}px ${FONT_STACK}`;
      ctx.fillStyle = "#ffffff";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(
        fitCanvasText(ctx, entry.nickname, colW - 32),
        cx,
        avatarY + avatarR + (isFirst ? 56 : 48),
      );

      // Score
      ctx.font = `700 ${isFirst ? 30 : 26}px ${FONT_STACK}`;
      ctx.fillStyle = isFirst ? "#fbbf24" : "#cbd5e1";
      ctx.fillText(
        fitCanvasText(ctx, entry.scoreLabel, colW - 28),
        cx,
        avatarY + avatarR + (isFirst ? 104 : 92),
      );
      ctx.restore();
    });
  }

  if (model.rarestHighlight) {
    drawRarestHighlightCard(
      ctx,
      model.rarestHighlight,
      model,
      cardX,
      podiumBottomY + 34,
      cardW,
      204,
    );
  }
}

function drawSoloBody(
  ctx: CanvasRenderingContext2D,
  model: ScorecardModel,
  width: number,
  startY: number,
): void {
  const cardX = 88;
  const cardW = width - cardX * 2;
  const cx = width / 2;

  // Hero Solo Score Card
  const heroH = model.personalBestLabel ? 268 : 230;
  drawRoundedRectPath(ctx, cardX, startY + 16, cardW, heroH, 34);
  const heroGrad = ctx.createLinearGradient(cardX, startY + 16, cardX + cardW, startY + 16 + heroH);
  heroGrad.addColorStop(0, "rgba(67, 56, 202, 0.50)");
  heroGrad.addColorStop(1, "rgba(24, 28, 52, 0.90)");
  ctx.fillStyle = heroGrad;
  ctx.fill();
  ctx.strokeStyle = "rgba(251, 191, 36, 0.55)";
  ctx.lineWidth = 2.5;
  ctx.stroke();

  ctx.save();
  ctx.direction = model.dir;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  ctx.font = `700 34px ${FONT_STACK}`;
  ctx.fillStyle = "#e2e8f0";
  ctx.fillText(fitCanvasText(ctx, model.soloRankLine ?? "", cardW - 80), cx, startY + 84);

  ctx.font = `900 72px ${FONT_STACK}`;
  ctx.fillStyle = "#fbbf24";
  ctx.fillText(fitCanvasText(ctx, model.soloScoreLabel ?? "", cardW - 80), cx, startY + 168);

  if (model.personalBestLabel) {
    ctx.font = `800 24px ${FONT_STACK}`;
    const pbText = fitCanvasText(ctx, model.personalBestLabel, cardW - 140);
    const pbW = Math.max(220, ctx.measureText(pbText).width + 52);
    const pbY = startY + 216;
    drawRoundedRectPath(ctx, cx - pbW / 2, pbY, pbW, 44, 22);
    ctx.fillStyle = "rgba(251, 191, 36, 0.22)";
    ctx.fill();
    ctx.strokeStyle = "rgba(251, 191, 36, 0.65)";
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = "#fde68a";
    ctx.fillText(pbText, cx, pbY + 23);
  }
  ctx.restore();

  // Compact top-3 standings strip
  let nextY = startY + heroH + 44;
  if (model.podium.length > 0) {
    const gap = 20;
    const cols = model.podium.length;
    const colW = (cardW - gap * (cols - 1)) / cols;
    const rowH = 148;

    model.podium.forEach((entry, idx) => {
      const x = cardX + idx * (colW + gap);
      drawRoundedRectPath(ctx, x, nextY, colW, rowH, 24);
      ctx.fillStyle = entry.isMe ? "rgba(79, 70, 229, 0.36)" : "rgba(24, 28, 52, 0.78)";
      ctx.fill();
      ctx.strokeStyle = entry.isMe ? "rgba(251, 191, 36, 0.55)" : "rgba(148, 163, 184, 0.22)";
      ctx.lineWidth = 2;
      ctx.stroke();

      const colCx = x + colW / 2;
      ctx.save();
      ctx.direction = "ltr";
      ctx.font = `900 24px ${FONT_STACK}`;
      ctx.fillStyle = entry.rank === 1 ? "#fbbf24" : "#94a3b8";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(`#${entry.rank}`, colCx, nextY + 34);

      ctx.direction = model.dir;
      ctx.font = `800 28px ${FONT_STACK}`;
      ctx.fillStyle = "#ffffff";
      ctx.fillText(fitCanvasText(ctx, entry.nickname, colW - 28), colCx, nextY + 76);

      ctx.font = `700 24px ${FONT_STACK}`;
      ctx.fillStyle = entry.isMe ? "#fde68a" : "#cbd5e1";
      ctx.fillText(fitCanvasText(ctx, entry.scoreLabel, colW - 28), colCx, nextY + 116);
      ctx.restore();
    });
    nextY += rowH + 30;
  }

  if (model.rarestHighlight) {
    drawRarestHighlightCard(ctx, model.rarestHighlight, model, cardX, nextY, cardW, 204);
  }
}

function drawDailyBody(
  ctx: CanvasRenderingContext2D,
  model: ScorecardModel,
  width: number,
  startY: number,
): void {
  const cardX = 88;
  const cardW = width - cardX * 2;
  const cx = width / 2;
  const rounds = model.dailyRounds ?? [];

  // Frosted Daily Rarity Grid Card (strictly spoiler-free)
  const gridCardY = startY + 24;
  const gridCardH = 380;
  drawRoundedRectPath(ctx, cardX, gridCardY, cardW, gridCardH, 36);
  const cardGrad = ctx.createLinearGradient(cardX, gridCardY, cardX + cardW, gridCardY + gridCardH);
  cardGrad.addColorStop(0, "rgba(52, 33, 82, 0.78)");
  cardGrad.addColorStop(1, "rgba(24, 22, 54, 0.90)");
  ctx.fillStyle = cardGrad;
  ctx.fill();
  ctx.strokeStyle = "rgba(251, 191, 36, 0.45)";
  ctx.lineWidth = 2.5;
  ctx.stroke();

  // Spoiler-free subtitle
  ctx.save();
  ctx.direction = model.dir;
  ctx.font = `700 28px ${FONT_STACK}`;
  ctx.fillStyle = "#e2e8f0";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(
    fitCanvasText(ctx, model.dailySpoilerFreeNote ?? "", cardW - 80),
    cx,
    gridCardY + 62,
  );
  ctx.restore();

  // 5-tile rarity squares (drawn left-to-right in round order 1..N)
  const tileCount = Math.max(1, Math.min(7, rounds.length));
  const tileGap = 24;
  const tileSize = Math.min(138, Math.floor((cardW - 96 - tileGap * (tileCount - 1)) / tileCount));
  const totalTilesW = tileSize * tileCount + tileGap * (tileCount - 1);
  const tilesStartX = cx - totalTilesW / 2;
  const tilesY = gridCardY + 122;

  for (let i = 0; i < tileCount; i += 1) {
    const outcome = rounds[i] ?? "miss";
    const palette = DAILY_TILE_PALETTE[outcome] ?? DAILY_TILE_PALETTE.miss;
    const tx = tilesStartX + i * (tileSize + tileGap);

    drawRoundedRectPath(ctx, tx, tilesY, tileSize, tileSize, 26);
    const tileGrad = ctx.createLinearGradient(tx, tilesY, tx, tilesY + tileSize);
    tileGrad.addColorStop(0, palette.top);
    tileGrad.addColorStop(1, palette.bottom);
    ctx.fillStyle = tileGrad;
    ctx.fill();
    ctx.strokeStyle = palette.border;
    ctx.lineWidth = 3;
    ctx.stroke();

    // Subtle glossy top highlight or miss cross
    if (palette.miss) {
      ctx.save();
      ctx.strokeStyle = "rgba(148, 163, 184, 0.45)";
      ctx.lineWidth = 6;
      ctx.lineCap = "round";
      const inset = tileSize * 0.34;
      ctx.beginPath();
      ctx.moveTo(tx + inset, tilesY + inset);
      ctx.lineTo(tx + tileSize - inset, tilesY + tileSize - inset);
      ctx.moveTo(tx + tileSize - inset, tilesY + inset);
      ctx.lineTo(tx + inset, tilesY + tileSize - inset);
      ctx.stroke();
      ctx.restore();
    } else {
      drawRoundedRectPath(ctx, tx + 14, tilesY + 12, tileSize - 28, tileSize * 0.22, 10);
      ctx.fillStyle = "rgba(255, 255, 255, 0.22)";
      ctx.fill();
    }

    // Round index number below tile
    ctx.save();
    ctx.direction = "ltr";
    ctx.font = `700 22px ${FONT_STACK}`;
    ctx.fillStyle = "rgba(203, 213, 225, 0.72)";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(String(i + 1), tx + tileSize / 2, tilesY + tileSize + 34);
    ctx.restore();
  }

  // Stats Card (Total Score + Streak Badge + optional Rank)
  const statsY = gridCardY + gridCardH + 36;
  const statsH = 232;
  drawRoundedRectPath(ctx, cardX, statsY, cardW, statsH, 34);
  ctx.fillStyle = "rgba(15, 23, 42, 0.78)";
  ctx.fill();
  ctx.strokeStyle = "rgba(148, 163, 184, 0.24)";
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.save();
  ctx.direction = model.dir;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  ctx.font = `900 72px ${FONT_STACK}`;
  ctx.fillStyle = "#fbbf24";
  ctx.fillText(
    fitCanvasText(ctx, model.dailyScoreLabel ?? "", cardW - 80),
    cx,
    statsY + (model.streakLabel || model.dailyRankLabel ? 88 : 116),
  );

  const metaParts: string[] = [];
  if (model.streakLabel) metaParts.push(model.streakLabel);
  if (model.dailyRankLabel) metaParts.push(model.dailyRankLabel);

  if (metaParts.length > 0) {
    ctx.font = `700 30px ${FONT_STACK}`;
    const metaText = fitCanvasText(ctx, metaParts.join("  •  "), cardW - 100);
    const pillW = Math.min(cardW - 64, Math.max(280, ctx.measureText(metaText).width + 64));
    const pillH = 56;
    const pillY = statsY + 148;
    drawRoundedRectPath(ctx, cx - pillW / 2, pillY, pillW, pillH, 28);
    ctx.fillStyle = "rgba(245, 158, 11, 0.16)";
    ctx.fill();
    ctx.strokeStyle = "rgba(251, 191, 36, 0.45)";
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = "#fde68a";
    ctx.fillText(metaText, cx, pillY + pillH / 2 + 1);
  }
  ctx.restore();
}

function drawFooter(
  ctx: CanvasRenderingContext2D,
  model: ScorecardModel,
  width: number,
  height: number,
): void {
  const cx = width / 2;
  const dividerY = height - 224;

  // Subtle horizontal divider
  const divGrad = ctx.createLinearGradient(120, dividerY, width - 120, dividerY);
  divGrad.addColorStop(0, "rgba(148, 163, 184, 0)");
  divGrad.addColorStop(0.5, "rgba(148, 163, 184, 0.32)");
  divGrad.addColorStop(1, "rgba(148, 163, 184, 0)");
  ctx.strokeStyle = divGrad;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(120, dividerY);
  ctx.lineTo(width - 120, dividerY);
  ctx.stroke();

  // CTA copy
  ctx.save();
  ctx.direction = model.dir;
  ctx.font = `600 30px ${FONT_STACK}`;
  ctx.fillStyle = "#cbd5e1";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(fitCanvasText(ctx, model.ctaText, width - 180), cx, dividerY + 52);
  ctx.restore();

  // Clean URL pill (always LTR)
  ctx.save();
  ctx.direction = "ltr";
  ctx.font = `800 30px ${FONT_STACK}`;
  const urlText = fitCanvasText(ctx, model.displayUrl, width - 220);
  const pillW = Math.min(width - 160, Math.max(300, ctx.measureText(urlText).width + 72));
  const pillH = 60;
  const pillY = dividerY + 92;
  drawRoundedRectPath(ctx, cx - pillW / 2, pillY, pillW, pillH, 30);
  ctx.fillStyle = "rgba(15, 23, 42, 0.86)";
  ctx.fill();
  ctx.strokeStyle = "rgba(167, 139, 250, 0.45)";
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.fillStyle = "#f8fafc";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(urlText, cx, pillY + pillH / 2 + 1);
  ctx.restore();
}

/**
 * Renders the complete branded scorecard onto a 2D canvas context.
 */
export function drawScorecardToCanvas(
  ctx: CanvasRenderingContext2D,
  model: ScorecardModel,
  width: number = SCORECARD_WIDTH,
  height: number = SCORECARD_HEIGHT,
): void {
  ctx.save();
  ctx.direction = model.dir;
  drawBackground(ctx, width, height);
  const bodyStartY = drawHeader(ctx, model, width);
  if (model.kind === "daily") {
    drawDailyBody(ctx, model, width, bodyStartY);
  } else if (model.kind === "solo") {
    drawSoloBody(ctx, model, width, bodyStartY);
  } else {
    drawPartyBody(ctx, model, width, bodyStartY);
  }
  drawFooter(ctx, model, width, height);
  ctx.restore();
}

async function waitForFontsBestEffort(timeoutMs = 250): Promise<void> {
  if (typeof document === "undefined" || !("fonts" in document) || !document.fonts?.ready) {
    return;
  }
  await Promise.race([
    document.fonts.ready
      .then(() => undefined)
      .catch(() => {
        // benign-catch: font readiness wait is best-effort; canvas falls back to system fonts
      }),
    new Promise<void>((resolve) => {
      setTimeout(resolve, timeoutMs);
    }),
  ]);
}

export interface RenderScorecardOptions {
  readonly width?: number;
  readonly height?: number;
  readonly createCanvas?: () => HTMLCanvasElement;
}

/**
 * Renders a `ScorecardModel` into a high-DPI `image/png` `Blob` via HTML5 Canvas.
 */
export async function renderScorecardBlob(
  model: ScorecardModel,
  options?: RenderScorecardOptions,
): Promise<Blob | null> {
  if (typeof document === "undefined" && !options?.createCanvas) {
    return null;
  }

  await waitForFontsBestEffort();

  const canvas = options?.createCanvas ? options.createCanvas() : document.createElement("canvas");
  const width = options?.width ?? SCORECARD_WIDTH;
  const height = options?.height ?? SCORECARD_HEIGHT;
  canvas.width = width;
  canvas.height = height;

  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return null;
  }

  drawScorecardToCanvas(ctx, model, width, height);

  return new Promise<Blob | null>((resolve) => {
    if (typeof canvas.toBlob !== "function") {
      resolve(null);
      return;
    }
    canvas.toBlob((blob) => resolve(blob), "image/png");
  });
}

function isAbortError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "name" in err &&
    (err as { name?: unknown }).name === "AbortError"
  );
}

function triggerPngDownload(blob: Blob, filename: string): boolean {
  if (
    typeof document === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return false;
  }

  const objectUrl = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = filename;
    anchor.rel = "noopener";
    anchor.style.display = "none";
    document.body?.appendChild(anchor);
    anchor.click();
    anchor.remove();
    return true;
  } catch {
    // benign-catch: download anchor failed in restricted environment
    return false;
  } finally {
    setTimeout(() => {
      if (typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(objectUrl);
      }
    }, 1_000);
  }
}

export interface ShareScorecardDeps {
  readonly renderBlob?: (model: ScorecardModel) => Promise<Blob | null>;
  readonly downloadBlob?: (blob: Blob, filename: string) => boolean;
  readonly nav?: Pick<Navigator, "share" | "canShare"> | null;
}

/**
 * Generates a PNG scorecard and shares it via the Web Share API (`files`) when
 * supported, or falls back to a direct PNG file download on desktop/unsupported
 * browsers. User cancellation (`AbortError`) returns `"aborted"` silently.
 */
export async function shareOrDownloadScorecard(
  model: ScorecardModel,
  deps?: ShareScorecardDeps,
): Promise<ScorecardShareOutcome> {
  const blob = await (deps?.renderBlob ? deps.renderBlob(model) : renderScorecardBlob(model));
  if (!blob) {
    return "failed";
  }

  const nav =
    deps?.nav !== undefined ? deps.nav : typeof navigator !== "undefined" ? navigator : null;
  if (nav && typeof nav.share === "function" && typeof nav.canShare === "function") {
    let pngFile: File | null = null;
    if (typeof File === "function") {
      pngFile = new File([blob], model.filename, { type: "image/png" });
    }
    if (pngFile) {
      let canShareFiles = false;
      try {
        canShareFiles = nav.canShare({ files: [pngFile] });
      } catch {
        // benign-catch: some browsers throw on unsupported canShare payloads
        canShareFiles = false;
      }

      if (canShareFiles) {
        try {
          await nav.share({
            files: [pngFile],
            title: model.shareTitle,
            text: model.shareText,
          });
          return "shared";
        } catch (err) {
          if (isAbortError(err)) {
            return "aborted";
          }
          // Non-abort share error -> fall through to direct PNG download
        }
      }
    }
  }

  const downloaded = deps?.downloadBlob
    ? deps.downloadBlob(blob, model.filename)
    : triggerPngDownload(blob, model.filename);
  return downloaded ? "downloaded" : "failed";
}
