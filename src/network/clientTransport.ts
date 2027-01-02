/** Player client transport facade (BroadcastChannel v2 -> HTTPS Relay -> PeerJS P2P). */

import type {
  AvatarColor,
  AvatarEmoji,
  ClientToHostMessage,
  ClientTransportErrorCode,
  HostErrorCode,
  HostToClientMessage,
  KickReasonCode,
  PeerStatus,
  PlayerAvatar,
  ReactionBurst,
  ReactionEmoji,
  SanitizedRoomState,
  UiLocale,
} from "@/types";
import { isValidRoomCode, sanitizeRoomCode } from "@/typesValidators";
import { isValidClientMessage } from "@/typesWire";
import { type ClientLocalChannelOptions, createClientLocalChannel } from "./clientLocalChannel";
import {
  type ClientReconnectState,
  createClientMessageHandler,
  createClientReconnectManager,
} from "./clientMessageHandler";
import { type ClientPeerChannelOptions, createClientPeerChannel } from "./clientPeerChannel";
import { type ClientRelayChannelOptions, createClientRelayChannel } from "./clientRelayChannel";
import {
  createUniqueSenderId,
  type HostPromotionPayload,
  type TransportDiagnosticEvent,
  type TransportMode,
} from "./protocol";
import {
  type BaseTransportOptions,
  createTransportDiagnosticEmitter,
  resolveTransportOptions,
} from "./transportHelpers";

export type { ClientReconnectState };

interface ClientTransportCallbacks {
  onStatusChange: (status: PeerStatus) => void;
  onReconnectStateChange?: (state: ClientReconnectState) => void;
  onRoomSync: (room: SanitizedRoomState, serverNow: number) => void;
  onJoinAck: (msg: Extract<HostToClientMessage, { type: "JOIN_ACK" }>) => void;
  onKicked: (reason?: string, reasonCode?: KickReasonCode) => void;
  onReactionBurst?: (burst: ReactionBurst) => void;
  onHostPromotion?: (promotion: HostPromotionPayload) => void;
  onError: (
    code: ClientTransportErrorCode | HostErrorCode | (string & {}),
    message: string,
  ) => void;
  onHostDisconnected: () => void;
}

export interface ClientTransport {
  readonly status: PeerStatus;
  readonly isLocalTab: boolean;
  readonly reconnectState: ClientReconnectState;
  connect(
    roomCode: string,
    playerId: string,
    nickname: string,
    isRejoin?: boolean,
    reconnectToken?: string,
    avatar?: PlayerAvatar,
    asSpectator?: boolean,
  ): void;
  reconnect(): boolean;
  updateAvatar?(avatarEmoji: AvatarEmoji, avatarColor: AvatarColor): boolean;
  sendReaction?(emoji: ReactionEmoji): boolean;
  updateNickname?(nickname: string): boolean;
  rerollNickname?(): boolean;
  setReady?(ready: boolean): boolean;
  claimSeat?(nickname?: string, avatar?: PlayerAvatar): boolean;
  returnFromAfk?(): boolean;
  submitGuess(round: number, guess: string): Promise<boolean>;
  leave(): void;
  getDiagnostics?(): readonly TransportDiagnosticEvent[];
  dispose(): void;
}

interface ClientTransportOptions
  extends BaseTransportOptions,
    ClientLocalChannelOptions,
    ClientPeerChannelOptions,
    ClientRelayChannelOptions {
  maxReconnectAttempts?: number;
  reconnectBaseDelayMs?: number;
  getLocale?: () => UiLocale;
}

export function createClientTransport(
  callbacks: ClientTransportCallbacks,
  options: ClientTransportOptions = {},
): ClientTransport {
  const transportOptions = resolveTransportOptions(options);

  let tabSenderId = createUniqueSenderId();
  let currentStatus: PeerStatus = "idle";
  let lastTransportMode: "local" | "relay" | "peer" | null = null;
  let disposed = false;
  let kicked = false;
  let leftIntentionally = false;

  const isInactive = (): boolean => disposed || kicked || leftIntentionally;
  const setStatus = (next: PeerStatus): void => {
    currentStatus = next;
    if (!disposed) callbacks.onStatusChange(next);
  };
  const getCurrentTransportMode = (): TransportMode =>
    localChannel.isActive
      ? "local"
      : relayChannel.isActive
        ? "relay"
        : (lastTransportMode ?? "peer");
  const diagnostics = createTransportDiagnosticEmitter({
    role: "client",
    getRoomCode: () => messageHandler.roomCode,
    isDisposed: () => disposed,
    getDefaultMode: getCurrentTransportMode,
    onDiagnostic: transportOptions.onDiagnostic,
    diagnosticBufferSize: transportOptions.diagnosticBufferSize,
  });
  function teardownChannels(): void {
    localChannel.clearProbeTimer();
    peerChannel.clearConnectTimeout();
    reconnectManager.clearTimer();
    peerChannel.stopHeartbeat();
    relayChannel.stopPolling();
    peerChannel.close();
    localChannel.close(false);
    localChannel.setInactive();
    relayChannel.clearActiveSession();
  }
  function sendClientMessage(msg: ClientToHostMessage): boolean {
    if (!isValidClientMessage(msg)) return false;
    return localChannel.isActive
      ? localChannel.send(msg)
      : relayChannel.isActive
        ? relayChannel.send(msg)
        : peerChannel.send(msg);
  }
  const sendReadyMessage = (build: () => ClientToHostMessage | null): boolean => {
    const msg = !isInactive() && currentStatus === "ready" ? build() : null;
    return msg ? sendClientMessage(msg) : false;
  };

  const failWithError = (
    code: ClientTransportErrorCode,
    message: string,
    status: PeerStatus = "error",
  ): void => {
    setStatus(status);
    callbacks.onError(code, message);
  };

  const shared = {
    isDisposed: () => disposed,
    isInactive,
    getRoomCode: () => messageHandler.roomCode,
    getTabSenderId: () => tabSenderId,
    hasJoinedOnce: () => messageHandler.hasJoinedOnce,
    emitDiagnostic: diagnostics.emit,
  };

  const reconnectManager = createClientReconnectManager({
    ...callbacks,
    ...options,
    ...shared,
    isLocalTabActive: () => localChannel.isActive,
    isRelayActive: () => relayChannel.isActive,
    hasRelayFetch: () => relayChannel.hasFetch,
    getLastTransportMode: () => lastTransportMode,
    clearLastTransportMode: () => {
      lastTransportMode = null;
    },
    getCurrentTransportMode,
    readPeerIceSnapshot: () => peerChannel.readIceSnapshot(),
    rotateTabSenderId: () => {
      tabSenderId = createUniqueSenderId();
    },
    setStatus,
    teardownChannels,
    stopActiveAttempt: () => {
      peerChannel.clearConnectTimeout();
      peerChannel.stopHeartbeat();
      relayChannel.stopPolling();
      peerChannel.close();
    },
    clearRelayActiveSession: () => relayChannel.clearActiveSession(),
    resetSyncWatermarks: () => messageHandler.resetSyncWatermarks(),
    retryRelay: () => relayChannel.tryRelayOrFallbackToPeer(true, true),
    retryPeer: () => peerChannel.start(true),
  });

  const messageHandler = createClientMessageHandler({
    ...callbacks,
    getLocale: options.getLocale,
    isDisposed: shared.isDisposed,
    getTransportMode: getCurrentTransportMode,
    isRelayMode: () => relayChannel.isActive,
    getReconnectAttempts: () => reconnectManager.attempts,
    emitDiagnostic: diagnostics.emit,
    onHostAlive: () => peerChannel.clearPongDeadline(),
    onJoinRejected: (raw) => {
      leftIntentionally = true;
      teardownChannels();
      setStatus("error");
      callbacks.onJoinAck(raw);
      callbacks.onError("JOIN_REJECTED", raw.reason ?? "Room join was rejected");
    },
    onJoinAccepted: (raw) => {
      peerChannel.clearConnectTimeout();
      peerChannel.resetPeerUnavailableAttempts();
      lastTransportMode = localChannel.isActive
        ? "local"
        : relayChannel.isActive
          ? "relay"
          : "peer";
      reconnectManager.markJoined();
      relayChannel.completeHandshakeFastPolling();
      setStatus("ready");
      callbacks.onJoinAck(raw);
      peerChannel.startHeartbeat();
    },
    onKicked: (reason, reasonCode) => {
      kicked = true;
      teardownChannels();
      setStatus("offline");
      if (reasonCode !== undefined) callbacks.onKicked(reason, reasonCode);
      else callbacks.onKicked(reason);
    },
    sendAutoRejoin: sendClientMessage,
  });

  const channelShared = {
    ...options,
    ...shared,
    buildHandshakeMessage: messageHandler.buildHandshakeMessage,
    onHostMessage: messageHandler.handleHostMessage,
    onInvalidJoinPayload: () => {
      peerChannel.clearConnectTimeout();
      failWithError("INVALID_JOIN_PAYLOAD", "Invalid join payload");
    },
  };

  const localChannel = createClientLocalChannel({
    ...channelShared,
    broadcastChannelFactory: transportOptions.broadcastChannelFactory,
    sendHandshake: sendClientMessage,
    onProbeAck: () => peerChannel.armConnectTimeout(),
    onHostClosed: () => reconnectManager.handleUnexpectedDisconnect(),
    onFallbackToRelay: (useRejoin) => relayChannel.tryRelayOrFallbackToPeer(useRejoin),
  });

  const peerChannel = createClientPeerChannel({
    ...channelShared,
    peerFactory: transportOptions.peerFactory,
    isReady: () => currentStatus === "ready",
    isLocalTab: () => localChannel.isActive,
    isRelayMode: () => relayChannel.isActive,
    getTransportMode: getCurrentTransportMode,
    getPlayerId: () => messageHandler.playerId,
    getReconnectAttempts: () => reconnectManager.attempts,
    sendClientMessage,
    onPeerUnavailableTerminal: () =>
      failWithError("PEER_UNAVAILABLE", "Room not found or host is offline"),
    onConnectTimeoutPreJoin: () => {
      teardownChannels();
      failWithError("CONNECT_TIMEOUT", "Connection to host timed out", "offline");
    },
    onUnexpectedDisconnect: reconnectManager.handleUnexpectedDisconnect,
  });

  const relayChannel = createClientRelayChannel({
    ...channelShared,
    ...transportOptions,
    maxReconnectAttempts: reconnectManager.maxAttempts,
    getLastSyncVersion: messageHandler.getLastSyncVersion,
    getReconnectState: () => reconnectManager.state,
    setReconnectState: reconnectManager.setState,
    armConnectTimeout: peerChannel.armConnectTimeout,
    clearConnectTimeout: peerChannel.clearConnectTimeout,
    onRelayActivated: () => {
      lastTransportMode = "relay";
    },
    onHostPromotion: callbacks.onHostPromotion,
    onRoomFull: () => failWithError("ROOM_FULL", "Room is full"),
    onRoomClosed: (meta) => reconnectManager.handleRelayRoomError("ROOM_CLOSED", meta),
    onRoomNotFound: (meta) => reconnectManager.handleRelayRoomError("ROOM_NOT_FOUND", meta),
    onUnexpectedDisconnect: reconnectManager.handleUnexpectedDisconnect,
    onFallbackToPeer: (useRejoin) => peerChannel.start(useRejoin),
  });

  function resetAttemptState(): void {
    teardownChannels();
    tabSenderId = createUniqueSenderId();
    relayChannel.resetCursors();
    peerChannel.resetPeerUnavailableAttempts();
  }

  return {
    get status() {
      return currentStatus;
    },
    get isLocalTab() {
      return localChannel.isActive;
    },
    get reconnectState() {
      return reconnectManager.state;
    },

    connect(
      code,
      playerId,
      nickname,
      isRejoin = false,
      reconnectToken,
      avatar,
      asSpectator = false,
    ): void {
      disposed = false;
      const roomCode = sanitizeRoomCode(code);
      if (!isValidRoomCode(roomCode)) {
        teardownChannels();
        failWithError("INVALID_ROOM_CODE", "Invalid room code");
        return;
      }
      resetAttemptState();
      messageHandler.initSession({
        roomCode,
        playerId,
        nickname,
        isRejoin,
        reconnectToken,
        avatar,
        asSpectator,
      });
      kicked = false;
      leftIntentionally = false;
      reconnectManager.resetAttempts();
      reconnectManager.resetConnectionState(false, "idle", 0, null, "connecting", true);
      localChannel.probeOrFallback(isRejoin);
    },

    reconnect(): boolean {
      if (isInactive() || !messageHandler.roomCode || !messageHandler.playerId) return false;
      resetAttemptState();
      messageHandler.setHasJoinedOnce(true);
      reconnectManager.beginManualReconnect();
      if (lastTransportMode === "relay" && relayChannel.hasFetch)
        relayChannel.tryRelayOrFallbackToPeer(true, true);
      else if (lastTransportMode === "peer") peerChannel.start(true);
      else localChannel.probeOrFallback(true);
      return true;
    },

    updateAvatar: (e, c) => sendReadyMessage(() => messageHandler.buildUpdateAvatarMessage(e, c)),
    sendReaction: (e) => sendReadyMessage(() => messageHandler.buildSendReactionMessage(e)),
    updateNickname: (n) => sendReadyMessage(() => messageHandler.buildUpdateNicknameMessage(n)),
    rerollNickname: () => sendReadyMessage(() => messageHandler.buildRerollNicknameMessage()),
    setReady: (r) => sendReadyMessage(() => messageHandler.buildSetReadyMessage(r)),
    claimSeat: (n, a) => sendReadyMessage(() => messageHandler.buildClaimSeatMessage(n, a)),
    returnFromAfk: () => sendReadyMessage(() => messageHandler.buildReturnFromAfkMessage()),
    async submitGuess(round, guess): Promise<boolean> {
      if (isInactive() || currentStatus !== "ready") return false;
      const msg = messageHandler.buildSubmitGuessMessage(round, guess);
      return msg
        ? relayChannel.isActive
          ? relayChannel.submitGuess(msg)
          : sendClientMessage(msg)
        : false;
    },
    leave(): void {
      leftIntentionally = true;
      if (messageHandler.hasJoinedOnce && messageHandler.playerId)
        sendClientMessage({ type: "LEAVE", playerId: messageHandler.playerId });
      teardownChannels();
      messageHandler.clearSessionOnLeave();
      reconnectManager.resetAttempts();
      reconnectManager.resetConnectionState(false, "idle", 0, null, "idle", true);
    },
    getDiagnostics: () => diagnostics.snapshot(),
    dispose(): void {
      if (disposed) return;
      disposed = true;
      diagnostics.clear();
      localChannel.dispose(!kicked && !leftIntentionally);
      teardownChannels();
      peerChannel.dispose();
      relayChannel.dispose();
      reconnectManager.resetConnectionState(false, "idle", 0, null, "idle", false);
      currentStatus = "idle";
    },
  };
}
