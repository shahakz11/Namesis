/**
 * Isolated Solo Challenge game-settings and checkpoint-matching helpers.
 *
 * Ensures accepted Solo Challenge links run under deterministic challenge rules
 * without inheriting or mutating local host preferences, and detects when a saved
 * Solo checkpoint matches an incoming deep link for seamless auto-resume.
 */

import { isValidSoloChallengeConstraintMode, normalizeSoloSeed } from "@/engine/soloSeedFormat";
import type { SavedSoloDailyCheckpoint } from "@/network/storage/checkpoints";
import {
  DEFAULT_GAME_SETTINGS,
  type GameCountry,
  type GameSettings,
  type RoomState,
  resolveRoundDurationSec,
  type SoloChallengeDeepLink,
} from "@/types";
import type { SessionState } from "./types";

export function restoreSoloChallengeFromCheckpoint(
  saved: SavedSoloDailyCheckpoint,
  restoredRoom: RoomState,
): SessionState["activeSoloChallenge"] {
  const rawSoloMeta = saved.kind === "solo" ? saved.soloChallenge : null;
  const validSoloSeed = rawSoloMeta ? normalizeSoloSeed(rawSoloMeta.seed) : null;
  if (
    !rawSoloMeta ||
    !validSoloSeed ||
    rawSoloMeta.country !== restoredRoom.settings.country ||
    rawSoloMeta.roundsCount !== restoredRoom.settings.roundsCount ||
    !isValidSoloChallengeConstraintMode(rawSoloMeta.constraintMode) ||
    !Array.isArray(rawSoloMeta.constraints) ||
    rawSoloMeta.constraints.length !== restoredRoom.settings.roundsCount ||
    !rawSoloMeta.constraints.every((c) => typeof c === "string" && c.trim().length > 0)
  ) {
    return null;
  }
  const rawChallenger = rawSoloMeta.challenger;
  const challenger: SoloChallengeDeepLink | null =
    rawChallenger &&
    normalizeSoloSeed(rawChallenger.seed) === validSoloSeed &&
    rawChallenger.country === rawSoloMeta.country &&
    rawChallenger.roundsCount === rawSoloMeta.roundsCount &&
    rawChallenger.constraintMode === rawSoloMeta.constraintMode &&
    Number.isSafeInteger(rawChallenger.targetScore) &&
    rawChallenger.targetScore >= 0 &&
    rawChallenger.targetScore <= 100_000
      ? {
          seed: validSoloSeed,
          country: rawSoloMeta.country,
          roundsCount: rawSoloMeta.roundsCount,
          constraintMode: rawSoloMeta.constraintMode,
          targetScore: rawChallenger.targetScore,
          ...(rawChallenger.roundDurationSec === 0 ||
          rawChallenger.roundDurationSec === 20 ||
          rawChallenger.roundDurationSec === 30 ||
          rawChallenger.roundDurationSec === 45
            ? { roundDurationSec: rawChallenger.roundDurationSec }
            : {}),
          ...(typeof rawChallenger.finalRoundMultiplier === "boolean"
            ? { finalRoundMultiplier: rawChallenger.finalRoundMultiplier }
            : {}),
          ...(typeof rawChallenger.challengerName === "string" &&
          rawChallenger.challengerName.trim()
            ? { challengerName: rawChallenger.challengerName.trim().slice(0, 18) }
            : {}),
        }
      : null;

  return {
    seed: validSoloSeed,
    country: rawSoloMeta.country,
    roundsCount: rawSoloMeta.roundsCount,
    constraintMode: rawSoloMeta.constraintMode,
    constraints: [...rawSoloMeta.constraints],
    challenger,
  };
}

export function buildSoloChallengeGameSettings(
  challenge: SoloChallengeDeepLink,
  country: GameCountry,
): Partial<GameSettings> {
  return {
    country,
    hostPlays: true,
    roundsCount: challenge.roundsCount,
    roundDurationSec: resolveRoundDurationSec(challenge.roundDurationSec ?? 30, {
      soloMode: true,
      dailyChallenge: false,
    }),
    constraintMode: challenge.constraintMode,
    botDifficulty: "medium",
    finalRoundMultiplier:
      challenge.finalRoundMultiplier ?? DEFAULT_GAME_SETTINGS.finalRoundMultiplier,
    teamMode: false,
  };
}

export function isMatchingSoloCheckpoint(
  saved: SavedSoloDailyCheckpoint,
  challenge: SoloChallengeDeepLink,
): boolean {
  const meta = saved.soloChallenge;
  if (!meta) return false;
  const savedSeed = normalizeSoloSeed(meta.seed);
  const incomingSeed = normalizeSoloSeed(challenge.seed);
  if (!savedSeed || !incomingSeed || savedSeed !== incomingSeed) {
    return false;
  }
  return (
    meta.country === challenge.country &&
    meta.roundsCount === challenge.roundsCount &&
    meta.constraintMode === challenge.constraintMode
  );
}

export function attachSoloChallengerToCheckpoint(
  saved: SavedSoloDailyCheckpoint,
  challenge: SoloChallengeDeepLink,
): SavedSoloDailyCheckpoint {
  if (!saved.soloChallenge) {
    return saved;
  }
  return {
    ...saved,
    soloChallenge: {
      ...saved.soloChallenge,
      challenger: saved.soloChallenge.challenger ?? challenge,
    },
  };
}
