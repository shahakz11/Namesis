/**
 * Pure match summary extraction helpers shared by PNG scorecard generation
 * (`scorecardImage.ts`) and WhatsApp/Telegram text summaries (`shareSummary.ts`).
 *
 * Intentionally free of DOM, Canvas, and i18n runtime dependencies.
 */

import type { RankedLeaderboardEntry, RoomState, UiLocale } from "@/types";
import { type CountryCalibrationInput, getCountryCalibration } from "./calibration";
import type { DailyRoundOutcome } from "./dailyRarity";
import { extractDailyRoundOutcomes, rankLeaderboard } from "./scoring";

export interface SoloRarestNameSummary {
  readonly name: string;
  readonly count: number;
}

export interface DailySummaryOptionsBase {
  readonly puzzleNumber: number;
  readonly streak: number;
  readonly rounds?: readonly DailyRoundOutcome[];
  readonly score?: number;
}

export interface RoomSummaryOptionsBase {
  readonly soloMode?: boolean;
  readonly soloPlayerId?: string | null;
  readonly soloRarestName?: SoloRarestNameSummary | null;
  readonly isNewBestScore?: boolean;
  readonly locale?: UiLocale;
}

export interface SoloStandingResolution {
  readonly standings: RankedLeaderboardEntry[];
  readonly soloEntry: RankedLeaderboardEntry | undefined;
}

export interface ExtractedDailySummaryData {
  readonly soloEntry: RankedLeaderboardEntry | undefined;
  readonly resolvedPlayerId: string;
  readonly rounds: readonly DailyRoundOutcome[];
  readonly score: number;
}

/**
 * Ranks all players in the room and resolves the solo player's standing using:
 * 1. Explicit `soloPlayerId` match (when provided and present in standings)
 * 2. First non-bot player in ranked standings
 * 3. First standing overall (`standings[0]`)
 */
export function resolveSoloStanding(
  room: RoomState,
  soloPlayerId?: string | null,
  calibration?: CountryCalibrationInput,
): SoloStandingResolution {
  const cal = getCountryCalibration(calibration ?? room.settings.country);
  const standings = rankLeaderboard(Object.values(room.players), undefined, cal);
  const soloEntry =
    (soloPlayerId ? standings.find((entry) => entry.player.id === soloPlayerId) : null) ??
    standings.find((entry) => !entry.player.isBot) ??
    standings[0];

  return { standings, soloEntry };
}

/**
 * Extracts the solo standing, round outcomes, and score for a Daily Challenge summary,
 * falling back to room round results and the resolved solo player's score when omitted.
 */
export function extractDailySummaryData(
  room: RoomState,
  dailyChallenge: DailySummaryOptionsBase,
  soloPlayerId?: string | null,
  calibration?: CountryCalibrationInput,
): ExtractedDailySummaryData {
  const cal = getCountryCalibration(calibration ?? room.settings.country);
  const { soloEntry } = resolveSoloStanding(room, soloPlayerId, cal);
  const resolvedPlayerId = soloPlayerId ?? soloEntry?.player.id ?? "";
  const rounds =
    dailyChallenge.rounds ??
    (resolvedPlayerId
      ? extractDailyRoundOutcomes(room, resolvedPlayerId, room.settings.roundsCount, cal)
      : []);
  const score = dailyChallenge.score ?? soloEntry?.player.score ?? 0;

  return {
    soloEntry,
    resolvedPlayerId,
    rounds,
    score,
  };
}

/**
 * Resolves the rarest-name highlight for a Solo match summary.
 * Respects explicit `soloRarestName` overrides (including `null`), otherwise falls back
 * to `room.rarestOverall` only when it belongs to `soloEntry` (or when `soloEntry` is absent).
 */
export function resolveSoloRarestName(
  room: RoomState,
  soloEntry: RankedLeaderboardEntry | undefined,
  soloRarestName?: SoloRarestNameSummary | null,
): SoloRarestNameSummary | null {
  if (soloRarestName !== undefined) {
    return soloRarestName;
  }
  if (room.rarestOverall && (!soloEntry || room.rarestOverall.playerId === soloEntry.player.id)) {
    return { name: room.rarestOverall.name, count: room.rarestOverall.count };
  }
  return null;
}
