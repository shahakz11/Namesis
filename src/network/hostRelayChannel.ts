import { createHostRelayBindings } from "./hostRelay/bindings";
import { createHostRelayInbox } from "./hostRelay/inbox";
import { createHostRelayLifecycle } from "./hostRelay/lifecycle";
import { createHostRelayOutbound } from "./hostRelay/outbound";
import {
  createHostRelayState,
  type HostRelayChannelDeps,
  type HostRelayChannelOptions,
  normalizeHostRelayConfig,
} from "./hostRelay/types";

export type { HostRelayChannelOptions };

export function createHostRelayChannel(deps: HostRelayChannelDeps) {
  const config = normalizeHostRelayConfig(deps);
  const state = createHostRelayState();

  const bindings = createHostRelayBindings(deps, config, state, {
    runInBatch: (fn) => outbound.runInBatch(fn),
    syncPollInterval: () => inbox.syncPollInterval(),
    sendToSender: (targetSenderId, payload) => outbound.sendToSender(targetSenderId, payload),
    enqueueBroadcast: (room, sanitize) => outbound.enqueueBroadcast(room, sanitize),
  });

  const outbound = createHostRelayOutbound(deps, config, state, {
    hasRelayTargets: () => bindings.hasRelayTargets(),
    onHostSuperseded: (hostEpoch, meta) => lifecycle.handleHostSuperseded(hostEpoch, meta),
  });

  const inbox = createHostRelayInbox(deps, config, state, {
    hasRelayTargets: () => bindings.hasRelayTargets(),
    runInBatch: (fn) => outbound.runInBatch(fn),
    sendToSender: (targetSenderId, payload) => outbound.sendToSender(targetSenderId, payload),
    touchRelaySenderActivity: (senderId, now) => bindings.touchRelaySenderActivity(senderId, now),
    processRelayPresence: (presence, now) => bindings.processRelayPresence(presence, now),
    sweepExpiredRelaySenders: () => bindings.sweepExpiredRelaySenders(),
    stopRelayLivenessSweeper: () => bindings.stopRelayLivenessSweeper(),
    onHostSuperseded: (hostEpoch, meta) => lifecycle.handleHostSuperseded(hostEpoch, meta),
    onRelayPollFailure: (terminalStatus, meta) =>
      lifecycle.handleRelayPollFailure(terminalStatus, meta),
  });

  const lifecycle = createHostRelayLifecycle(deps, config, state, {
    runInBatch: (fn) => outbound.runInBatch(fn),
    stopRelayPolling: () => inbox.stopRelayPolling(),
    syncPollInterval: () => inbox.syncPollInterval(),
    armRelayLobbyGraceWindow: () => inbox.armRelayLobbyGraceWindow(),
    startStream: () => inbox.startStream(),
    pollRelayInbox: () => inbox.pollRelayInbox(),
    processRelayInboxMessages: (messages, now) => inbox.processRelayInboxMessages(messages, now),
    getPendingAckIds: () => inbox.getPendingAckIds(),
    processRelayPresence: (presence, now) => bindings.processRelayPresence(presence, now),
    startRelayLivenessSweeper: () => bindings.startRelayLivenessSweeper(),
    publishLatestRoomToRelay: () => outbound.publishLatestRoomToRelay(),
    preserveActiveSendersForResume: () => bindings.preserveActiveSendersForResume(),
    resetSessionOutbound: () => outbound.resetSessionOutbound(),
    resetSessionInbox: () => inbox.resetSessionInbox(),
    resetSessionBindings: (clearResumeState) => bindings.resetSessionBindings(clearResumeState),
  });

  return {
    get isActive(): boolean {
      return state.relayActive;
    },
    get isOpening(): boolean {
      return state.relayOpening;
    },
    get hostToken(): string {
      return state.relayHostToken;
    },
    get pendingSendQueueCount(): number {
      return outbound.pendingSendQueueCount;
    },
    get hasFetch(): boolean {
      return Boolean(deps.relayFetch);
    },

    openRoom: lifecycle.openRoom,
    closeRoom: lifecycle.closeRoom,
    sendToSender: outbound.sendToSender,
    enqueueBroadcast: outbound.enqueueBroadcast,
    enqueueReaction: outbound.enqueueReaction,
    syncPollInterval: inbox.syncPollInterval,
    bindPlayer: bindings.bindPlayer,
    unbindPlayer: bindings.unbindPlayer,
    transferHost: lifecycle.transferHost,
    leaveRoom: lifecycle.leaveRoom,
    clearRelayRehydrateTimer: lifecycle.clearRelayRehydrateTimer,
    deferBroadcastIfBatching: outbound.deferBroadcastIfBatching,
    onRoomPhaseChanged: inbox.onRoomPhaseChanged,
    getPlayerSendersSnapshot: bindings.getPlayerSendersSnapshot,
    seedPendingResumeSenders: bindings.seedPendingResumeSenders,
    preserveActiveSendersForResume: bindings.preserveActiveSendersForResume,
    getPlayerForSender: bindings.getPlayerForSender,
    getSenderForPlayer: bindings.getSenderForPlayer,
    getBoundPlayerIds: bindings.getBoundPlayerIds,
    unbindSender: bindings.unbindSender,
    createMessageContext: bindings.createMessageContext,
    kickPlayer: bindings.kickPlayer,
    resetCountersForReconnect: lifecycle.resetCountersForReconnect,

    clearTimers(): void {
      inbox.clearRelayLobbyGraceTimer();
      lifecycle.clearRelayRehydrateTimer();
    },

    dispose(): void {
      inbox.clearRelayLobbyGraceTimer();
      lifecycle.clearRelayRehydrateTimer();
      lifecycle.closeRoom(true);
    },
  };
}
