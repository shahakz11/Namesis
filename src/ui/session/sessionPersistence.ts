/**
 * Host session debounced persistence, solo/daily checkpoints, host broadcast batching,
 * and guest player session patching.
 */

import { getDailyDateKey } from "@/engine/dailyDate";
import type { DailyRoundOutcome } from "@/engine/dailyRarity";
import { clearDailyCheckpoint, clearSoloCheckpoint } from "@/network/storage/checkpoints";
import { clearHostSession, loadPlayerSession, savePlayerSession } from "@/network/storage/sessions";
import { type RoomState, resolveGameCountry } from "@/types";
import { sanitizeRoomCode } from "@/typesValidators";
import { matchRecorderLoader, roomEngineLoader, scoringLoader } from "../loaders/engineLoaders";
import { HOST_STORAGE_DEBOUNCE_MS, type SessionServices, type SessionState } from "./types";

interface SessionPersistenceDeps {
  state: Pick<
    SessionState,
    | "room"
    | "role"
    | "isSoloSession"
    | "hostTransport"
    | "hostNickname"
    | "localPlayerId"
    | "activeDailyChallenge"
    | "activeSoloChallenge"
    | "hasPersistedSoloDailyCheckpoint"
    | "restoredCheckpointOutcomes"
  >;
  services: Pick<SessionServices, "isDisposed">;
  computeCurrentRemainingMs: () => number;
}

export function createSessionPersistence(deps: SessionPersistenceDeps) {
  const { state, services, computeCurrentRemainingMs } = deps;

  let hostStorageDebounceTimer: number | null = null;
  let pendingHostStorageSave = false;
  let soloDailyCheckpointDebounceTimer: number | null = null;
  let pendingSoloDailyCheckpointSave = false;
  let hasCleanedLegacySoloCheckpoint = false;
  let hostBatchDepth = 0;
  let hostBatchPendingImmediateStorage = false;
  let hostBatchPendingScheduledStorage = false;
  let hostBatchPendingViewPatch = false;

  const cancelPendingSoloDailyCheckpointSave = (): void => {
    if (soloDailyCheckpointDebounceTimer !== null) {
      window.clearTimeout(soloDailyCheckpointDebounceTimer);
      soloDailyCheckpointDebounceTimer = null;
    }
    pendingSoloDailyCheckpointSave = false;
  };

  const cancelPendingHostStorageSave = (): void => {
    if (hostStorageDebounceTimer !== null) {
      window.clearTimeout(hostStorageDebounceTimer);
      hostStorageDebounceTimer = null;
    }
    pendingHostStorageSave = false;
    cancelPendingSoloDailyCheckpointSave();
    hasCleanedLegacySoloCheckpoint = false;
  };

  const persistHostSessionNow = (): void => {
    cancelPendingHostStorageSave();
    if (services.isDisposed() || !state.room || state.role !== "host" || state.isSoloSession) {
      return;
    }
    const payload = {
      roomCode: state.room.code,
      relayHostToken: state.hostTransport?.relayHostToken ?? "",
      relayPlayerSenders: state.hostTransport?.relayPlayerSenders,
      playerReconnectTokens: state.hostTransport?.playerReconnectTokens,
      hostNickname: state.hostNickname,
      localPlayerId: state.localPlayerId,
      isSolo: false,
      room: state.room,
      savedAt: state.room.updatedAt,
    };
    const matchRecorder = matchRecorderLoader.get();
    if (matchRecorder) {
      matchRecorder.saveHostSession(payload);
      return;
    }
    void matchRecorderLoader
      .load()
      .then((mod) => {
        if (services.isDisposed() || !state.room || state.role !== "host" || state.isSoloSession) {
          return;
        }
        mod.saveHostSession(payload);
      })
      .catch(() => {
        // benign-catch: best-effort host session persistence when lazy chunk is unavailable
      });
  };

  const scheduleHostStorageSave = (): void => {
    if (services.isDisposed() || !state.room || state.role !== "host" || state.isSoloSession) {
      return;
    }
    pendingHostStorageSave = true;
    if (hostStorageDebounceTimer !== null) {
      window.clearTimeout(hostStorageDebounceTimer);
    }
    hostStorageDebounceTimer = window.setTimeout(() => {
      hostStorageDebounceTimer = null;
      if (!pendingHostStorageSave) return;
      persistHostSessionNow();
    }, HOST_STORAGE_DEBOUNCE_MS);
  };

  const flushPendingHostStorageSave = (): void => {
    if (!pendingHostStorageSave) return;
    persistHostSessionNow();
  };

  const clearHostSessionAndCancel = (): void => {
    cancelPendingHostStorageSave();
    clearHostSession();
  };

  const computeCompletedCheckpointOutcomes = (
    targetRoom: RoomState,
    playerId: string,
  ): DailyRoundOutcome[] => {
    let completedCount = 0;
    for (let r = 1; r <= targetRoom.settings.roundsCount; r += 1) {
      if (Object.hasOwn(targetRoom.roundResults, r)) {
        completedCount = r;
      } else {
        break;
      }
    }
    if (completedCount === 0) {
      return [];
    }
    const scoringMod = scoringLoader.get();
    if (scoringMod) {
      return scoringMod.extractDailyRoundOutcomes(targetRoom, playerId, completedCount);
    }
    if (state.restoredCheckpointOutcomes.length >= completedCount) {
      return state.restoredCheckpointOutcomes.slice(0, completedCount);
    }
    return [...state.restoredCheckpointOutcomes];
  };

  const persistSoloDailyCheckpointNow = (): boolean => {
    cancelPendingSoloDailyCheckpointSave();
    if (
      services.isDisposed() ||
      !state.room ||
      state.role !== "host" ||
      !state.isSoloSession ||
      !state.localPlayerId
    ) {
      return false;
    }
    if (
      state.room.phase !== "countdown" &&
      state.room.phase !== "input" &&
      state.room.phase !== "finalizing" &&
      state.room.phase !== "results"
    ) {
      return false;
    }
    const country = resolveGameCountry(state.room.settings.country);
    const remainingMs =
      state.room.phase === "input" && state.room.isPaused
        ? Math.max(0, Math.round(state.room.roundRemainingMs))
        : computeCurrentRemainingMs();
    const savedAt = Date.now();
    const completedRoundOutcomes = computeCompletedCheckpointOutcomes(
      state.room,
      state.localPlayerId,
    );
    state.restoredCheckpointOutcomes = completedRoundOutcomes;

    const matchRecorder = matchRecorderLoader.get();
    const saved = matchRecorder
      ? state.activeDailyChallenge
        ? matchRecorder.saveDailyCheckpoint({
            version: 1,
            kind: "daily",
            country,
            hostNickname: state.hostNickname,
            localPlayerId: state.localPlayerId,
            room: state.room,
            roundRemainingMs: remainingMs,
            completedRoundOutcomes,
            dailyChallenge: {
              dateKey: state.activeDailyChallenge.dateKey,
              puzzleNumber: state.activeDailyChallenge.puzzleNumber,
              country,
              constraints: [...state.activeDailyChallenge.constraints],
              isArchive:
                state.activeDailyChallenge.dateKey !== getDailyDateKey(new Date(savedAt), country),
              ...(state.activeDailyChallenge.challenger
                ? { challenger: state.activeDailyChallenge.challenger }
                : {}),
            },
            savedAt,
          })
        : matchRecorder.saveSoloCheckpoint(
            {
              version: 1,
              kind: "solo",
              country,
              hostNickname: state.hostNickname,
              localPlayerId: state.localPlayerId,
              room: state.room,
              roundRemainingMs: remainingMs,
              completedRoundOutcomes,
              ...(state.activeSoloChallenge
                ? {
                    soloChallenge: {
                      seed: state.activeSoloChallenge.seed,
                      country: state.activeSoloChallenge.country,
                      roundsCount: state.activeSoloChallenge.roundsCount,
                      constraintMode: state.activeSoloChallenge.constraintMode,
                      constraints: [...state.activeSoloChallenge.constraints],
                      ...(state.activeSoloChallenge.challenger
                        ? { challenger: state.activeSoloChallenge.challenger }
                        : {}),
                    },
                  }
                : {}),
              savedAt,
            },
            { skipLegacyCleanup: hasCleanedLegacySoloCheckpoint },
          )
      : false;
    if (saved && !state.activeDailyChallenge) {
      hasCleanedLegacySoloCheckpoint = true;
    }
    state.hasPersistedSoloDailyCheckpoint = saved;
    return saved;
  };

  const scheduleSoloDailyCheckpointSave = (): void => {
    if (
      services.isDisposed() ||
      !state.room ||
      state.role !== "host" ||
      !state.isSoloSession ||
      !state.localPlayerId
    ) {
      return;
    }
    if (
      state.room.phase !== "countdown" &&
      state.room.phase !== "input" &&
      state.room.phase !== "finalizing" &&
      state.room.phase !== "results"
    ) {
      return;
    }
    pendingSoloDailyCheckpointSave = true;
    if (soloDailyCheckpointDebounceTimer !== null) {
      window.clearTimeout(soloDailyCheckpointDebounceTimer);
    }
    soloDailyCheckpointDebounceTimer = window.setTimeout(() => {
      soloDailyCheckpointDebounceTimer = null;
      if (!pendingSoloDailyCheckpointSave) return;
      persistSoloDailyCheckpointNow();
    }, HOST_STORAGE_DEBOUNCE_MS);
  };

  const clearActiveSoloDailyCheckpoint = (): void => {
    cancelPendingSoloDailyCheckpointSave();
    hasCleanedLegacySoloCheckpoint = false;
    const country = resolveGameCountry(state.room?.settings.country);
    if (state.activeDailyChallenge) {
      clearDailyCheckpoint(country);
    } else if (state.isSoloSession) {
      clearSoloCheckpoint(country);
    }
    state.hasPersistedSoloDailyCheckpoint = false;
    state.restoredCheckpointOutcomes = [];
  };

  const resetHostBatchPending = (): void => {
    hostBatchPendingImmediateStorage = false;
    hostBatchPendingScheduledStorage = false;
    hostBatchPendingViewPatch = false;
  };

  const getHostBatchDepth = (): number => hostBatchDepth;

  const setHostBatchDepth = (depth: number): void => {
    hostBatchDepth = depth;
  };

  const isInHostBatch = (): boolean => hostBatchDepth > 0;

  const markHostBatchViewPatch = (): void => {
    hostBatchPendingViewPatch = true;
  };

  const consumeHostBatchFlags = () => {
    const flags = {
      shouldPersistImmediately: hostBatchPendingImmediateStorage,
      shouldScheduleStorage: hostBatchPendingScheduledStorage,
      shouldPatchView: hostBatchPendingViewPatch,
    };
    resetHostBatchPending();
    return flags;
  };

  const broadcastHostRoom = (options?: { immediateStorage?: boolean }): void => {
    if (!state.room || state.role !== "host") return;
    state.room.roundRemainingMs = computeCurrentRemainingMs();
    state.room.version += 1;
    state.room.updatedAt = Date.now();
    if (state.isSoloSession) {
      if (
        state.room.phase !== "countdown" &&
        state.room.phase !== "input" &&
        state.room.phase !== "finalizing" &&
        state.room.phase !== "results"
      ) {
        cancelPendingSoloDailyCheckpointSave();
        return;
      }
      if (hostBatchDepth > 0) {
        if (options?.immediateStorage) {
          hostBatchPendingImmediateStorage = true;
        } else {
          hostBatchPendingScheduledStorage = true;
        }
        return;
      }
      if (options?.immediateStorage) {
        persistSoloDailyCheckpointNow();
      } else {
        scheduleSoloDailyCheckpointSave();
      }
      return;
    }
    const roomEngine = roomEngineLoader.get();
    if (roomEngine) {
      state.hostTransport?.broadcast(state.room, roomEngine.sanitizeRoomForPeer);
    }
    if (hostBatchDepth > 0) {
      if (options?.immediateStorage) {
        hostBatchPendingImmediateStorage = true;
      } else {
        hostBatchPendingScheduledStorage = true;
      }
      return;
    }
    if (options?.immediateStorage) {
      persistHostSessionNow();
    } else {
      scheduleHostStorageSave();
    }
  };

  const patchCurrentPlayerSession = (
    patch: Partial<
      Pick<
        NonNullable<ReturnType<typeof loadPlayerSession>>,
        "avatarEmoji" | "avatarColor" | "nickname"
      >
    >,
  ): void => {
    if (!state.room) return;
    const currentSession = loadPlayerSession();
    if (currentSession && sanitizeRoomCode(currentSession.roomCode) === state.room.code) {
      savePlayerSession({
        ...currentSession,
        ...patch,
        savedAt: Date.now(),
      });
    }
  };

  return {
    cancelPendingHostStorageSave,
    persistHostSessionNow,
    scheduleHostStorageSave,
    flushPendingHostStorageSave,
    clearHostSessionAndCancel,
    persistSoloDailyCheckpointNow,
    clearActiveSoloDailyCheckpoint,
    resetHostBatchPending,
    getHostBatchDepth,
    setHostBatchDepth,
    isInHostBatch,
    markHostBatchViewPatch,
    consumeHostBatchFlags,
    broadcastHostRoom,
    patchCurrentPlayerSession,
  };
}
