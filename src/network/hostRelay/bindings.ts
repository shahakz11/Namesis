import type { HostToClientMessage, RoomState } from "@/types";
import type { HostMessageTransportContext } from "../hostMessageRouter";
import { resolveBoundPlayerForSender } from "../transportHelpers";
import type { HostRelayChannelDeps, HostRelayConfig, HostRelayState, RoomSanitizer } from "./types";

interface HostRelayBindingsCallbacks {
  runInBatch: <T>(fn: () => T) => T;
  syncPollInterval: () => void;
  sendToSender: (targetSenderId: string, payload: HostToClientMessage) => void;
  enqueueBroadcast: (room: RoomState, sanitize: RoomSanitizer) => void;
}

export function createHostRelayBindings(
  deps: HostRelayChannelDeps,
  config: HostRelayConfig,
  state: HostRelayState,
  callbacks: HostRelayBindingsCallbacks,
) {
  let relayLivenessTimer: ReturnType<typeof setInterval> | null = null;
  const relaySenderLastSeen = new Map<string, number>();
  const relaySenderLastServerPresence = new Map<string, number>();

  function clearRelaySenderLiveness(senderId: string): void {
    relaySenderLastSeen.delete(senderId);
    relaySenderLastServerPresence.delete(senderId);
  }

  function touchRelaySenderActivity(senderId: string, now = Date.now()): void {
    relaySenderLastSeen.set(senderId, now);
  }

  function stopRelayLivenessSweeper(): void {
    if (relayLivenessTimer !== null) {
      clearInterval(relayLivenessTimer);
      relayLivenessTimer = null;
    }
  }

  function sweepExpiredRelaySenders(): void {
    if (deps.isDisposed() || !state.relayActive || config.relayClientTimeoutMs <= 0) return;
    const now = Date.now();
    const expired: Array<{ senderId: string; playerId: string }> = [];

    for (const [senderId, playerId] of state.relaySenderToPlayer.entries()) {
      const lastSeen = relaySenderLastSeen.get(senderId);
      if (lastSeen !== undefined && now - lastSeen >= config.relayClientTimeoutMs) {
        expired.push({ senderId, playerId });
      }
    }

    if (expired.length === 0) return;

    callbacks.runInBatch(() => {
      for (const { senderId, playerId } of expired) {
        state.relaySenderToPlayer.delete(senderId);
        clearRelaySenderLiveness(senderId);
        if (state.relayPlayerToSender.get(playerId) === senderId) {
          state.relayPlayerToSender.delete(playerId);
          if (!deps.isDisposed()) {
            deps.onPeerDisconnected(playerId);
          }
        }
      }
      callbacks.syncPollInterval();
    });
  }

  function startRelayLivenessSweeper(): void {
    stopRelayLivenessSweeper();
    if (config.relayClientTimeoutMs <= 0 || config.relayLivenessSweepIntervalMs <= 0) return;
    relayLivenessTimer = setInterval(() => {
      sweepExpiredRelaySenders();
    }, config.relayLivenessSweepIntervalMs);
  }

  function hasRelayTargets(): boolean {
    return state.relayPlayerToSender.size > 0 || state.pendingResumeRelaySenders.size > 0;
  }

  function processRelayPresence(
    presence: Record<string, number> | undefined,
    now = Date.now(),
  ): void {
    if (presence && typeof presence === "object" && !Array.isArray(presence)) {
      for (const [senderId, serverTs] of Object.entries(presence)) {
        if (!state.relaySenderToPlayer.has(senderId)) continue;
        if (typeof serverTs !== "number" || !Number.isFinite(serverTs)) continue;
        const prevServerTs = relaySenderLastServerPresence.get(senderId);
        if (prevServerTs === undefined || serverTs > prevServerTs) {
          relaySenderLastServerPresence.set(senderId, serverTs);
          touchRelaySenderActivity(senderId, now);
        }
      }
    }
  }

  function bindPlayer(playerId: string, senderId: string): boolean {
    state.pendingResumeRelaySenders.delete(playerId);
    const wasRelayEmpty = state.relayPlayerToSender.size === 0;
    const oldSender = state.relayPlayerToSender.get(playerId);
    if (oldSender && oldSender !== senderId) {
      state.relaySenderToPlayer.delete(oldSender);
      state.relayPlayerToSender.delete(playerId);
      clearRelaySenderLiveness(oldSender);
    }
    state.relaySenderToPlayer.set(senderId, playerId);
    state.relayPlayerToSender.set(playerId, senderId);
    const firstRelayPlayerJoined = wasRelayEmpty && state.relayPlayerToSender.size > 0;
    touchRelaySenderActivity(senderId);
    callbacks.syncPollInterval();
    return firstRelayPlayerJoined;
  }

  function unbindPlayer(playerId: string): void {
    state.pendingResumeRelaySenders.delete(playerId);
    const existing = state.relayPlayerToSender.get(playerId);
    if (existing === undefined) return;
    state.relayPlayerToSender.delete(playerId);
    if (state.relaySenderToPlayer.get(existing) === playerId) {
      state.relaySenderToPlayer.delete(existing);
    }
    clearRelaySenderLiveness(existing);
  }

  function unbindSender(senderId: string, playerId: string): void {
    state.relaySenderToPlayer.delete(senderId);
    clearRelaySenderLiveness(senderId);
    if (state.relayPlayerToSender.get(playerId) === senderId) {
      state.relayPlayerToSender.delete(playerId);
    }
    state.pendingResumeRelaySenders.delete(playerId);
    callbacks.syncPollInterval();
  }

  function getPlayerSendersSnapshot(): Record<string, string> {
    const snapshot: Record<string, string> = {};
    for (const [playerId, senderId] of state.pendingResumeRelaySenders.entries()) {
      snapshot[playerId] = senderId;
    }
    for (const [playerId, senderId] of state.relayPlayerToSender.entries()) {
      snapshot[playerId] = senderId;
    }
    return snapshot;
  }

  function seedPendingResumeSenders(senders?: Record<string, string>): void {
    state.pendingResumeRelaySenders.clear();
    if (!senders) return;
    for (const [playerId, senderId] of Object.entries(senders)) {
      if (
        typeof playerId === "string" &&
        playerId.trim().length > 0 &&
        typeof senderId === "string" &&
        senderId.trim().length > 0
      ) {
        state.pendingResumeRelaySenders.set(playerId.trim(), senderId.trim());
      }
    }
  }

  function preserveActiveSendersForResume(): void {
    for (const [playerId, senderId] of state.relayPlayerToSender.entries()) {
      state.pendingResumeRelaySenders.set(playerId, senderId);
    }
  }

  function getPlayerForSender(senderId: string): string | undefined {
    return resolveBoundPlayerForSender(
      state.relaySenderToPlayer,
      state.pendingResumeRelaySenders,
      senderId,
    );
  }

  function getSenderForPlayer(playerId: string): string | undefined {
    return state.relayPlayerToSender.get(playerId);
  }

  function getBoundPlayerIds(): IterableIterator<string> {
    return state.relayPlayerToSender.keys();
  }

  function createMessageContext(
    senderId: string,
    helpers: {
      isHijackingPlayer: (playerId: string) => boolean;
      onBeforeBind: (playerId: string) => void;
    },
  ): HostMessageTransportContext {
    let firstRelayPlayerJoined = false;
    return {
      sendReply: (reply) => callbacks.sendToSender(senderId, reply),
      getBoundPlayerId: () =>
        resolveBoundPlayerForSender(
          state.relaySenderToPlayer,
          state.pendingResumeRelaySenders,
          senderId,
        ),
      isHijackingPlayer: helpers.isHijackingPlayer,
      bindPlayer: (playerId) => {
        helpers.onBeforeBind(playerId);
        firstRelayPlayerJoined = bindPlayer(playerId, senderId);
      },
      afterJoinAccepted: () => {
        const room = deps.getLatestRoom();
        const sanitize = deps.getLatestSanitizer();
        if (firstRelayPlayerJoined && room && sanitize) {
          callbacks.enqueueBroadcast(room, sanitize);
        }
      },
      unbindLeavingPlayer: (playerId) => {
        unbindSender(senderId, playerId);
      },
    };
  }

  function kickPlayer(
    playerId: string,
    kickMsg: Extract<HostToClientMessage, { type: "KICKED" }>,
  ): void {
    const removedPendingResume = state.pendingResumeRelaySenders.delete(playerId);
    const relaySender = state.relayPlayerToSender.get(playerId);
    if (relaySender) {
      state.relayPlayerToSender.delete(playerId);
      state.relaySenderToPlayer.delete(relaySender);
      clearRelaySenderLiveness(relaySender);
      callbacks.syncPollInterval();
      callbacks.sendToSender(relaySender, kickMsg);
    } else if (removedPendingResume) {
      callbacks.syncPollInterval();
    }
  }

  function resetSessionBindings(clearResumeState: boolean): void {
    state.relaySenderToPlayer.clear();
    state.relayPlayerToSender.clear();
    relaySenderLastSeen.clear();
    relaySenderLastServerPresence.clear();
    if (clearResumeState) {
      state.pendingResumeRelaySenders.clear();
    }
  }

  return {
    touchRelaySenderActivity,
    stopRelayLivenessSweeper,
    sweepExpiredRelaySenders,
    startRelayLivenessSweeper,
    hasRelayTargets,
    processRelayPresence,
    bindPlayer,
    unbindPlayer,
    unbindSender,
    getPlayerSendersSnapshot,
    seedPendingResumeSenders,
    preserveActiveSendersForResume,
    getPlayerForSender,
    getSenderForPlayer,
    getBoundPlayerIds,
    createMessageContext,
    kickPlayer,
    resetSessionBindings,
  };
}
