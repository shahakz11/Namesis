/**
 * Shared mutable runtime state and small helpers for `src/ui/session/` lifecycle sub-modules.
 * Replaces closure-scoped timer/generation variables with an explicit typed runtime object.
 */

import { t } from "@/i18n";
import type { RoomState } from "@/types";
import type { HomeJoinErrorField } from "../sessionTypes";
import { resolveHomeErrorMessage } from "./errorMessages";
import type {
  HomeErrorDescriptor,
  SessionHomeBridge,
  SessionServices,
  SessionState,
} from "./types";

export interface LifecycleRuntimeState {
  joinTimeoutHandle: number | null;
  seatClaimTimeoutHandle: number | null;
  transportGeneration: number;
  hostSessionGeneration: number;
}

export function createLifecycleRuntimeState(): LifecycleRuntimeState {
  return {
    joinTimeoutHandle: null,
    seatClaimTimeoutHandle: null,
    transportGeneration: 0,
    hostSessionGeneration: 0,
  };
}

export function clearJoinTimeout(runtime: LifecycleRuntimeState): void {
  if (runtime.joinTimeoutHandle !== null) {
    window.clearTimeout(runtime.joinTimeoutHandle);
    runtime.joinTimeoutHandle = null;
  }
}

export function clearSeatClaimTimeout(runtime: LifecycleRuntimeState): void {
  if (runtime.seatClaimTimeoutHandle !== null) {
    window.clearTimeout(runtime.seatClaimTimeoutHandle);
    runtime.seatClaimTimeoutHandle = null;
  }
}

export function isRelayFailoverActive(state: SessionState): boolean {
  return Boolean(
    state.role === "host" && !state.isSoloSession && state.hostTransport?.isRelayActive,
  );
}

export function hasConnectedHumanGuests(room: RoomState | null): boolean {
  if (!room) return false;
  return Object.values(room.players).some((p) => !p.isHost && !p.isBot && p.connected);
}

export function resetHostSessionTransientState(
  state: SessionState,
  clearPodiumRecords: () => void,
): void {
  clearPodiumRecords();
  state.hostDisconnected = false;
  state.hostHadConnectionDrop = false;
  state.pendingPlayerSubmitRound = null;
  state.submittedSoundRound = -1;
}

export function setHomeJoinError(
  home: Pick<SessionHomeBridge, "setHomeJoinState" | "updateHomeJoinStatus">,
  error: HomeErrorDescriptor,
  field: HomeJoinErrorField,
): string {
  home.setHomeJoinState({
    isJoining: false,
    error,
    errorField: field,
    canSpectate: false,
    spectatorCount: 0,
  });
  const errorMessage = resolveHomeErrorMessage(error);
  home.updateHomeJoinStatus(false, errorMessage, field);
  return errorMessage;
}

export function blockOfflinePartyAction(
  services: Pick<SessionServices, "connectivity" | "sound" | "toastController">,
  home: Pick<SessionHomeBridge, "setHomeOffline">,
): boolean {
  if (!services.connectivity.isOffline()) return false;
  services.sound.unlock();
  home.setHomeOffline(true);
  services.toastController.showToast(t("offP"));
  return true;
}
