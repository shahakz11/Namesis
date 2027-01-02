/** Host-authoritative multiplayer transport facade (BroadcastChannel v2 + HTTPS Relay + PeerJS). */

import type {
  ClientToHostMessage,
  HostToClientMessage,
  KickReasonCode,
  PeerStatus,
  ReactionBurst,
  RoomState,
  SanitizedRoomState,
} from "@/types";
import { generateRoomCode, isValidRoomCode, sanitizeRoomCode } from "@/typesValidators";
import { isValidHostMessage } from "@/typesWire";
import { createHostLocalChannel } from "./hostLocalChannel";
import {
  createHostMessageRouter,
  type HostMessageRouterCallbacks,
  type HostMessageRouterOptions,
} from "./hostMessageRouter";
import {
  createHostPeerChannel,
  type HostPeerChannelOptions,
  isWithinPeerPayloadLimits,
} from "./hostPeerChannel";
import { createHostRelayChannel, type HostRelayChannelOptions } from "./hostRelayChannel";
import {
  type DataConnectionLike,
  type HostTransferResult,
  INVALID_REJOIN_REASON,
  MAX_UNAVAILABLE_ID_RETRIES,
  type TransportDiagnosticEvent,
} from "./protocol";
import {
  type BaseTransportOptions,
  createTransportDiagnosticEmitter,
  resolveTransportOptions,
} from "./transportHelpers";

export { INVALID_REJOIN_REASON, isWithinPeerPayloadLimits };

type RoomSanitizer = (room: RoomState, peerPlayerId: string | null) => SanitizedRoomState;

export interface HostTransportCallbacks extends HostMessageRouterCallbacks {
  onPeerStatusChange: (status: PeerStatus, roomCode: string) => void;
  onPeerDisconnected: (playerId: string) => void;
  onRoomCodeChanged?: (newCode: string) => void;
  onHostSuperseded?: (hostEpoch?: number) => void;
  onBatchStart?: () => void;
  onBatchEnd?: () => void;
}

export interface HostTransport {
  readonly status: PeerStatus;
  readonly isRelayActive?: boolean;
  readonly roomCode: string;
  readonly relayHostToken: string;
  readonly relayPlayerSenders: Record<string, string>;
  readonly playerReconnectTokens: Record<string, string>;
  readonly relayPendingSendQueueCount?: number;
  start(
    initialCode: string,
    persistedRelayHostToken?: string,
    persistedRelayPlayerSenders?: Record<string, string>,
    persistedPlayerReconnectTokens?: Record<string, string>,
  ): void;
  reconnect(): void;
  broadcast(room: RoomState, sanitize: RoomSanitizer): void;
  broadcastReaction?(burst: ReactionBurst): void;
  transferHost?(targetPlayerId: string): Promise<HostTransferResult>;
  leaveRoom?(options?: { handoff?: boolean }): Promise<boolean>;
  kickPeer(playerId: string, reason?: string, reasonCode?: KickReasonCode): void;
  getDiagnostics?(): readonly TransportDiagnosticEvent[];
  dispose(): void;
}

interface HostTransportOptions
  extends BaseTransportOptions,
    HostPeerChannelOptions,
    HostRelayChannelOptions,
    HostMessageRouterOptions {
  generateRoomCode?: () => string;
  maxUnavailableIdRetries?: number;
}

type RouteSource =
  { kind: "peer"; conn: DataConnectionLike } | { kind: "local" | "relay"; senderId: string };

export function createHostTransport(
  callbacks: HostTransportCallbacks,
  options: HostTransportOptions = {},
): HostTransport {
  const transportOptions = resolveTransportOptions(options);
  const eagerPeerFallback = options.eagerPeerFallback ?? false;
  const generateCode = options.generateRoomCode ?? generateRoomCode;
  const maxUnavailableIdRetries = options.maxUnavailableIdRetries ?? MAX_UNAVAILABLE_ID_RETRIES;

  let currentStatus: PeerStatus = "idle";
  let currentCode = "";
  let disposed = false;
  let unavailableIdRetries = 0;
  let peerFallbackActive = false;
  let isResumeMode = false;
  let latestRoom: RoomState | null = null;
  let latestSanitizer: RoomSanitizer | null = null;

  const setStatus = (next: PeerStatus): void => {
    currentStatus = next;
    if (!disposed) callbacks.onPeerStatusChange(next, currentCode);
  };

  const diagnostics = createTransportDiagnosticEmitter({
    role: "host",
    getRoomCode: () => currentCode,
    isDisposed: () => disposed,
    onDiagnostic: transportOptions.onDiagnostic,
    diagnosticBufferSize: transportOptions.diagnosticBufferSize,
  });

  function dispatchBroadcast(room: RoomState, sanitize: RoomSanitizer): void {
    if (disposed) return;
    const serverNow = Date.now();
    peerChannel.broadcastRoom(room, sanitize, serverNow);
    localChannel.broadcastRoom(room, sanitize, serverNow);
    relayChannel.enqueueBroadcast(room, sanitize);
  }

  function rotateRoomCode(
    reason: "unavailable-id" | "relay_conflict",
    meta?: { httpStatus?: number; rttMs?: number },
  ): boolean {
    if (unavailableIdRetries >= maxUnavailableIdRetries) return false;
    peerChannel.closeUnauthenticatedConnections();
    unavailableIdRetries += 1;
    const prev = currentCode;
    const candidate = sanitizeRoomCode(generateCode());
    currentCode = isValidRoomCode(candidate) && candidate !== prev ? candidate : generateRoomCode();
    diagnostics.emit({
      kind: "room_rotation",
      mode: reason === "relay_conflict" ? "relay" : "peer",
      reason,
      attempt: unavailableIdRetries,
      maxAttempts: maxUnavailableIdRetries,
      httpStatus: meta?.httpStatus,
      rttMs: meta?.rttMs,
    });
    callbacks.onRoomCodeChanged?.(currentCode);
    return true;
  }

  function isHijackingPlayer(playerId: string, source: RouteSource): boolean {
    const peerConn = peerChannel.getConnForPlayer(playerId);
    const localSender = localChannel.getSenderForPlayer(playerId);
    const relaySender = relayChannel.getSenderForPlayer(playerId);
    return Boolean(
      (peerConn?.open && (source.kind !== "peer" || peerConn !== source.conn)) ||
        (localSender !== undefined &&
          (source.kind !== "local" || localSender !== source.senderId)) ||
        (relaySender !== undefined && (source.kind !== "relay" || relaySender !== source.senderId)),
    );
  }

  function unbindOtherChannels(kind: RouteSource["kind"], id: string): void {
    if (kind !== "peer") peerChannel.unbindPlayer(id);
    if (kind !== "local") localChannel.unbindPlayer(id);
    if (kind !== "relay") relayChannel.unbindPlayer(id);
  }

  function routeMessage(msg: ClientToHostMessage, source: RouteSource): void {
    const isHijacking = (id: string) => isHijackingPlayer(id, source);
    const onBeforeBind = (id: string) => unbindOtherChannels(source.kind, id);
    const onAfterBind = () => relayChannel.syncPollInterval();
    const ctx =
      source.kind === "peer"
        ? peerChannel.createMessageContext(source.conn, {
            isHijackingPlayer: isHijacking,
            onBeforeBind,
            onAfterBind,
          })
        : source.kind === "local"
          ? localChannel.createMessageContext(source.senderId, {
              isHijackingPlayer: isHijacking,
              onBeforeBind,
              onAfterBind,
            })
          : relayChannel.createMessageContext(source.senderId, {
              isHijackingPlayer: isHijacking,
              onBeforeBind,
            });
    messageRouter.handleMessage(msg, ctx);
  }

  const shared = {
    isDisposed: () => disposed,
    getRoomCode: () => currentCode,
    getStatus: () => currentStatus,
    setStatus,
    onPeerDisconnected: callbacks.onPeerDisconnected,
    emitDiagnostic: diagnostics.emit,
  };

  const messageRouter = createHostMessageRouter({
    ...options,
    callbacks,
    getLatestRoom: () => latestRoom,
    getActiveBoundPlayerIds: () => [
      ...peerChannel.getBoundPlayerIds(),
      ...localChannel.getBoundPlayerIds(),
      ...relayChannel.getBoundPlayerIds(),
    ],
  });

  const localChannel = createHostLocalChannel({
    ...shared,
    broadcastChannelFactory: transportOptions.broadcastChannelFactory,
    onClientMessage: (msg, senderId) => routeMessage(msg, { kind: "local", senderId }),
  });

  const peerChannel = createHostPeerChannel({
    ...options,
    ...shared,
    peerFactory: transportOptions.peerFactory,
    isRelayActive: () => relayChannel.isActive,
    isRelayOpening: () => relayChannel.isOpening,
    isResumeMode: () => isResumeMode,
    isUnavailableIdExhausted: () => unavailableIdRetries >= maxUnavailableIdRetries,
    tryRotateRoomCode: () => rotateRoomCode("unavailable-id"),
    onUnavailableIdRotated: () => {
      if (!peerFallbackActive) relayChannel.openRoom();
    },
    onPeerOpen: () => {
      unavailableIdRetries = 0;
      setStatus("ready");
    },
    onClientMessage: (msg, conn) => routeMessage(msg, { kind: "peer", conn }),
  });

  const relayChannel = createHostRelayChannel({
    ...options,
    ...transportOptions,
    ...shared,
    hasExplicitRelayPollInterval: options.relayPollIntervalMs !== undefined,
    isPeerReady: () => peerChannel.isReady,
    hasActivePeer: () => peerChannel.hasActivePeer,
    getLatestRoom: () => latestRoom,
    getLatestSanitizer: () => latestSanitizer,
    setIsResumeMode: (value) => {
      isResumeMode = value;
    },
    onRelayActivated: () => {
      unavailableIdRetries = 0;
    },
    onFallbackToPeer: (reportFailure) => {
      peerFallbackActive = true;
      peerChannel.initForCurrentCode(reportFailure ? "reconnecting" : "connecting");
    },
    onFlushBroadcast: dispatchBroadcast,
    tryRotateRoomCode: (meta) => rotateRoomCode("relay_conflict", meta),
    onRelayConflictRotated: () => {
      if (eagerPeerFallback) peerChannel.initForCurrentCode();
    },
    onTerminalRelayConflict: () => {
      peerChannel.destroyActivePeer();
      setStatus("error");
    },
    onBatchStart: callbacks.onBatchStart,
    onBatchEnd: callbacks.onBatchEnd,
    onClientMessage: (msg, senderId) => routeMessage(msg, { kind: "relay", senderId }),
    onHostSuperseded: callbacks.onHostSuperseded,
  });

  function resetAttemptCounters(): void {
    peerChannel.clearTimers();
    relayChannel.clearTimers();
    peerChannel.resetReconnectAttempts();
    relayChannel.resetCountersForReconnect();
    unavailableIdRetries = 0;
  }

  return {
    get status() {
      return currentStatus;
    },
    get isRelayActive() {
      return relayChannel.isActive;
    },
    get roomCode() {
      return currentCode;
    },
    get relayHostToken() {
      return relayChannel.hostToken;
    },
    get relayPlayerSenders() {
      return relayChannel.getPlayerSendersSnapshot();
    },
    get playerReconnectTokens() {
      return messageRouter.getReconnectTokensSnapshot();
    },
    get relayPendingSendQueueCount() {
      return relayChannel.pendingSendQueueCount;
    },

    start(initialCode, persistedToken, persistedSenders, persistedReconnectTokens): void {
      disposed = false;
      latestRoom = null;
      latestSanitizer = null;
      messageRouter.resetAll();
      resetAttemptCounters();
      peerChannel.closeAllConnections();
      localChannel.clearBindings();
      peerChannel.destroyActivePeer();
      const sanitized = sanitizeRoomCode(initialCode);
      currentCode = isValidRoomCode(sanitized) ? sanitized : generateRoomCode();
      if (!isValidRoomCode(sanitized)) callbacks.onRoomCodeChanged?.(currentCode);
      isResumeMode = typeof persistedToken === "string" && persistedToken.trim().length > 0;
      relayChannel.seedPendingResumeSenders(isResumeMode ? persistedSenders : undefined);
      messageRouter.seedReconnectTokens(persistedReconnectTokens);
      peerFallbackActive = false;
      localChannel.open();
      if (relayChannel.hasFetch) {
        if (currentStatus !== "connecting") setStatus("connecting");
        relayChannel.openRoom(persistedToken);
        if (eagerPeerFallback) peerChannel.initForCurrentCode();
      } else {
        peerChannel.initForCurrentCode();
      }
    },

    reconnect(): void {
      if (disposed || !currentCode) return;
      resetAttemptCounters();
      relayChannel.preserveActiveSendersForResume();
      const token = relayChannel.hostToken.trim();
      isResumeMode = token.length > 0;
      if (!localChannel.isOpen) localChannel.open();
      setStatus("reconnecting");
      const shouldOpenRelay = relayChannel.hasFetch && (!peerFallbackActive || eagerPeerFallback);
      const shouldInitPeer = !relayChannel.hasFetch || peerFallbackActive || eagerPeerFallback;
      if (shouldOpenRelay) relayChannel.openRoom(token || undefined, { reportFailure: true });
      if (shouldInitPeer) peerChannel.initForCurrentCode("reconnecting");
    },

    broadcast(room, sanitize): void {
      if (disposed) return;
      const previousPhase = latestRoom?.phase ?? null;
      latestRoom = room;
      latestSanitizer = sanitize;
      relayChannel.onRoomPhaseChanged(previousPhase, room.phase);
      if (relayChannel.deferBroadcastIfBatching()) return;
      dispatchBroadcast(room, sanitize);
    },

    broadcastReaction(burst): void {
      if (disposed) return;
      const msg: Extract<HostToClientMessage, { type: "REACTION_BURST" }> = {
        type: "REACTION_BURST",
        ...burst,
      };
      if (!isValidHostMessage(msg)) return;
      peerChannel.broadcastReaction(msg);
      localChannel.broadcastReaction(msg);
      relayChannel.enqueueReaction(msg);
    },
    transferHost: (targetPlayerId) => relayChannel.transferHost(targetPlayerId),
    leaveRoom: (leaveOptions) => relayChannel.leaveRoom(leaveOptions),
    kickPeer(playerId, reason, reasonCode): void {
      messageRouter.clearPlayerStateOnKick(playerId);
      const kickMsg: Extract<HostToClientMessage, { type: "KICKED" }> = {
        type: "KICKED",
        playerId,
        reason,
        ...(reasonCode !== undefined ? { reasonCode } : {}),
      };
      peerChannel.kickPlayer(playerId, kickMsg);
      localChannel.kickPlayer(playerId, kickMsg);
      relayChannel.kickPlayer(playerId, kickMsg);
    },
    getDiagnostics: () => diagnostics.snapshot(),
    dispose(): void {
      if (disposed) return;
      disposed = true;
      diagnostics.clear();
      latestRoom = null;
      latestSanitizer = null;
      peerFallbackActive = false;
      isResumeMode = false;
      messageRouter.resetAll();
      relayChannel.dispose();
      localChannel.dispose();
      peerChannel.dispose();
      currentStatus = "idle";
    },
  };
}
