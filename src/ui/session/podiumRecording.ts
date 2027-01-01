/**
 * Solo and Daily Challenge podium score recording and checkpoint cleanup
 * executed when a completed match advances from Results to Podium.
 */

import { findNextUnplayedDailyDateKey } from "@/engine/dailyArchive";
import { DAILY_ROUNDS_COUNT, getDailyDateKey, validateDailyDateKey } from "@/engine/dailyDate";
import { clearDailyCheckpoint, clearSoloCheckpoint } from "@/network/storage/checkpoints";
import { getEffectiveDailyStreak, loadDailyChallengeState } from "@/network/storage/dailyHistory";
import { DEFAULT_COUNTRY_CODE, getOwnRecordValue, type RoomState } from "@/types";
import { matchRecorderLoader, scoringLoader } from "../loaders/engineLoaders";
import type { SessionState } from "./types";

type PodiumRecordingState = Pick<
  SessionState,
  | "localPlayerId"
  | "isSoloSession"
  | "activeDailyChallenge"
  | "hasPersistedSoloDailyCheckpoint"
  | "restoredCheckpointOutcomes"
  | "lastDailyPodiumInfo"
  | "lastSoloPodiumRecord"
  | "lastSoloMatchRarest"
>;

export function recordSoloDailyPodium(state: PodiumRecordingState, targetRoom: RoomState): void {
  const activeCountry = targetRoom.settings.country ?? DEFAULT_COUNTRY_CODE;
  const scoringMod = scoringLoader.get();
  const resolveLocalPodiumStanding = (playerId: string) => {
    const soloPlayer = getOwnRecordValue(targetRoom.players, playerId);
    if (!soloPlayer || !scoringMod) return null;
    const standings = scoringMod.rankLeaderboard(
      Object.values(targetRoom.players),
      undefined,
      targetRoom.settings.country,
    );
    const soloEntry = standings.find((entry) => entry.player.id === playerId);
    return { soloPlayer, soloEntry, scoringMod };
  };

  if (state.activeDailyChallenge && state.localPlayerId) {
    const standing = resolveLocalPodiumStanding(state.localPlayerId);
    if (standing) {
      const { soloPlayer, soloEntry, scoringMod: activeScoring } = standing;
      const rounds = activeScoring.extractDailyRoundOutcomes(
        targetRoom,
        state.localPlayerId,
        DAILY_ROUNDS_COUNT,
      );
      const roundDetails = activeScoring.extractDailyRoundDetails(
        targetRoom,
        state.localPlayerId,
        DAILY_ROUNDS_COUNT,
      );
      const todayDateKey = getDailyDateKey(undefined, activeCountry);
      const isPlayableDate =
        validateDailyDateKey(state.activeDailyChallenge.dateKey, undefined, activeCountry) ===
        "valid";
      const isArchive = state.activeDailyChallenge.dateKey !== todayDateKey;
      if (isPlayableDate) {
        const matchRecorder = matchRecorderLoader.get();
        const recorded = matchRecorder?.recordDailyChallengeResult(
          {
            dateKey: state.activeDailyChallenge.dateKey,
            puzzleNumber: state.activeDailyChallenge.puzzleNumber,
            score: soloPlayer.score,
            rank: soloEntry?.rank ?? 1,
            rounds,
            roundDetails,
          },
          undefined,
          activeCountry,
        );
        if (recorded) {
          state.lastDailyPodiumInfo = {
            dateKey: state.activeDailyChallenge.dateKey,
            puzzleNumber: state.activeDailyChallenge.puzzleNumber,
            score: recorded.result.score,
            streak: isArchive ? 0 : getEffectiveDailyStreak(recorded.state, todayDateKey),
            bestStreak: recorded.state.bestStreak,
            rounds: recorded.result.rounds,
            challenger: state.activeDailyChallenge.challenger ?? null,
            isArchive,
            nextUnplayedDateKey: isArchive
              ? findNextUnplayedDailyDateKey(todayDateKey, recorded.state.history, {
                  excludeDateKey: state.activeDailyChallenge.dateKey,
                })
              : null,
          };
        }
      } else {
        const existingState = loadDailyChallengeState(undefined, activeCountry);
        state.lastDailyPodiumInfo = {
          dateKey: state.activeDailyChallenge.dateKey,
          puzzleNumber: state.activeDailyChallenge.puzzleNumber,
          score: soloPlayer.score,
          streak: 0,
          bestStreak: existingState.bestStreak,
          rounds,
          challenger: state.activeDailyChallenge.challenger ?? null,
          isArchive: true,
          nextUnplayedDateKey: findNextUnplayedDailyDateKey(todayDateKey, existingState.history, {
            excludeDateKey: state.activeDailyChallenge.dateKey,
          }),
        };
      }
    }
  } else if (state.isSoloSession && state.localPlayerId) {
    const standing = resolveLocalPodiumStanding(state.localPlayerId);
    if (standing) {
      const { soloPlayer, soloEntry, scoringMod: activeScoring } = standing;
      const matchRarest = activeScoring.findPlayerRarestValidName(targetRoom, state.localPlayerId);
      state.lastSoloMatchRarest = matchRarest;
      state.lastSoloPodiumRecord =
        matchRecorderLoader.get()?.recordSoloGameResult(
          {
            won: soloEntry?.rank === 1,
            score: soloPlayer.score,
            rarestName: matchRarest,
          },
          undefined,
          activeCountry,
        ) ?? null;
    }
  }

  if (state.activeDailyChallenge) {
    clearDailyCheckpoint(activeCountry);
    state.hasPersistedSoloDailyCheckpoint = false;
    state.restoredCheckpointOutcomes = [];
  } else if (state.isSoloSession) {
    clearSoloCheckpoint(activeCountry);
    state.hasPersistedSoloDailyCheckpoint = false;
    state.restoredCheckpointOutcomes = [];
  }
}
