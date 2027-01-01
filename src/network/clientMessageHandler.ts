import type {
  AvatarColor,
  AvatarEmoji,
  ClientToHostMessage,
  ClientTransportErrorCode,
  HostErrorCode,
  HostToClientMessage,
  KickReasonCode,
  PlayerAvatar,
  ReactionBurst,
  ReactionEmoji,
  SanitizedRoomState,
  UiLocale,
} from "@/types";
import {
  getOwnRecordValue,
  isValidAvatarColor,
  isValidAvatarEmoji,
  isValidClientMessage,
  isValidHostMessage,
  isValidReactionEmoji,
  isValidUiLocale,
} from "@/types";
import type { ClientDisconnectDiagnosticMeta } from "./clientPeerChannel";
import {
  DEFAULT_RECONNECT_BASE_DELAY_MS,
  MAX_CLIENT_RECONNECT_ATTEMPTS,
  type TransportMode,
} from "./protocol";
import {
  sanitizeDiagnosticCode,
  sanitizeIceStateSnapshot,
  type TransportDiagnosticPayloadWithOptionalMode,
} from "./transportHelpers";

type ReconnectTerminalReason = "connection_lost" | "room_closed";

export interface ClientReconnectState {
  readonly state: "idle" | "reconnecting" | "migrating" | "offline";
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly reason: ReconnectTerminalReason | null;
}

interface ClientReconnectManagerDeps {
  maxReconnectAttempts?: number;
  reconnectBaseDelayMs?: number;
  isDisposed: () => boolean;
  isInactive: () => boolean;
  hasJoinedOnce: () => boolean;
  isLocalTabActive: () => boolean;
  isRelayActive: () => boolean;
  hasRelayFetch: () => boolean;
  getLastTransportMode: () => "local" | "relay" | "peer" | null;
  clearLastTransportMode: () => void;
  getCurrentTransportMode: () => TransportMode;
  readPeerIceSnapshot: () => import("./protocol").IceStateSnapshot;
  rotateTabSenderId: () => void;
  setStatus: (next: import("@/types").PeerStatus) => void;
  onReconnectStateChange?: (state: ClientReconnectState) => void;
  onHostDisconnected: () => void;
  onError: (
    code: ClientTransportErrorCode | HostErrorCode | (string & {}),
    message: string,
  ) => void;
  emitDiagnostic: (payload: TransportDiagnosticPayloadWithOptionalMode) => void;
  teardownChannels: () => void;
  stopActiveAttempt: () => void;
  clearRelayActiveSession: () => void;
  resetSyncWatermarks: () => void;
  retryRelay: () => void;
  retryPeer: () => void;
}

export function createClientReconnectManager(deps: ClientReconnectManagerDeps) {
  const maxReconnectAttempts = deps.maxReconnectAttempts ?? MAX_CLIENT_RECONNECT_ATTEMPTS;
  const reconnectBaseDelayMs = deps.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS;
  let currentReconnectState: ClientReconnectState = {
    state: "idle",
    attempt: 0,
    maxAttempts: maxReconnectAttempts,
    reason: null,
  };
  let reconnectAttempts = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  function clearTimer(): void {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function setState(next: ClientReconnectState): void {
    currentReconnectState = next;
    if (!deps.isDisposed()) deps.onReconnectStateChange?.(next);
  }

  function resetConnectionState(
    preserveMode: boolean,
    reconnectState: ClientReconnectState["state"],
    attempt: number,
    reason: ReconnectTerminalReason | null,
    status: import("@/types").PeerStatus,
    notify: boolean,
  ): void {
    if (!preserveMode) deps.clearLastTransportMode();
    deps.resetSyncWatermarks();
    const next: ClientReconnectState = {
      state: reconnectState,
      attempt,
      maxAttempts: maxReconnectAttempts,
      reason,
    };
    if (notify) {
      setState(next);
      deps.setStatus(status);
    } else {
      currentReconnectState = next;
    }
  }

  function emitOffline(
    reason: ReconnectTerminalReason,
    mode: TransportMode,
    meta?: ClientDisconnectDiagnosticMeta,
  ): void {
    deps.emitDiagnostic({
      kind: "offline",
      mode,
      reason: meta?.offlineReason ?? reason,
      reconnectCount: reconnectAttempts,
      peerErrorType: meta?.peerErrorType,
      httpStatus: meta?.httpStatus,
      errorCode: meta?.errorCode,
      rttMs: meta?.rttMs,
      requestId: meta?.requestId,
      ...sanitizeIceStateSnapshot(meta),
    });
  }

  function enterTerminalOffline(
    reason: ReconnectTerminalReason,
    meta?: ClientDisconnectDiagnosticMeta,
  ): void {
    emitOffline(reason, meta?.mode ?? deps.getCurrentTransportMode(), meta);
    clearTimer();
    deps.teardownChannels();
    resetConnectionState(true, "offline", reconnectAttempts, reason, "offline", true);
    if (!deps.isDisposed()) deps.onHostDisconnected();
  }

  function failPreJoinRelayError(
    errorCode: Extract<ClientTransportErrorCode, "ROOM_CLOSED" | "ROOM_NOT_FOUND">,
    meta: { httpStatus: number; rttMs?: number; requestId?: string },
  ): void {
    deps.emitDiagnostic({
      kind: "relay_open_failed",
      mode: "relay",
      httpStatus: meta.httpStatus,
      errorCode,
      rttMs: meta.rttMs,
      requestId: meta.requestId,
      terminalStatus: "error",
    });
    clearTimer();
    deps.teardownChannels();
    const notifyReset = currentReconnectState.state !== "idle";
    resetConnectionState(false, "idle", 0, null, "error", notifyReset);
    if (!notifyReset) deps.setStatus("error");
    if (!deps.isDisposed()) {
      deps.onError(
        errorCode,
        errorCode === "ROOM_CLOSED"
          ? "The host closed the room"
          : "Room not found or host closed the room",
      );
    }
  }

  function handleUnexpectedDisconnect(meta?: ClientDisconnectDiagnosticMeta): void {
    if (deps.isInactive()) return;
    const wasLocalTab = deps.isLocalTabActive();
    const wasRelay = deps.isRelayActive() || deps.getLastTransportMode() === "relay";
    const mode: TransportMode = meta?.mode ?? (wasLocalTab ? "local" : wasRelay ? "relay" : "peer");
    const iceSnapshot =
      mode === "peer" ? { ...deps.readPeerIceSnapshot(), ...sanitizeIceStateSnapshot(meta) } : {};
    const enrichedMeta =
      meta || Object.keys(iceSnapshot).length > 0 ? { ...meta, ...iceSnapshot } : undefined;

    deps.stopActiveAttempt();
    deps.resetSyncWatermarks();

    if (wasLocalTab) {
      enterTerminalOffline("room_closed", { ...enrichedMeta, mode: "local" });
      return;
    }
    if (!deps.hasJoinedOnce()) {
      emitOffline("connection_lost", mode, enrichedMeta);
      deps.clearRelayActiveSession();
      deps.setStatus("offline");
      deps.onError("CONNECTION_FAILED", "Unable to connect to the host");
      return;
    }
    if (wasRelay) deps.clearRelayActiveSession();

    if (reconnectAttempts < maxReconnectAttempts) {
      reconnectAttempts += 1;
      const delay = reconnectBaseDelayMs * 2 ** (reconnectAttempts - 1);
      if (meta?.errorCode === "HEARTBEAT_TIMEOUT" || meta?.errorCode === "HEARTBEAT_SEND_FAILED") {
        deps.emitDiagnostic({
          kind: "peer_error",
          mode,
          source: "connection",
          peerErrorType: meta.errorCode,
          reconnectCount: reconnectAttempts,
          ...iceSnapshot,
        });
      }
      deps.emitDiagnostic({
        kind: "reconnect_attempt",
        mode,
        attempt: reconnectAttempts,
        maxAttempts: maxReconnectAttempts,
        delayMs: delay,
      });
      setState({
        state: "reconnecting",
        attempt: reconnectAttempts,
        maxAttempts: maxReconnectAttempts,
        reason: null,
      });
      deps.setStatus("reconnecting");
      clearTimer();
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (deps.isInactive()) return;
        if (wasRelay && deps.hasRelayFetch()) {
          deps.rotateTabSenderId();
          deps.retryRelay();
        } else {
          deps.retryPeer();
        }
      }, delay);
      return;
    }
    enterTerminalOffline("connection_lost", { ...enrichedMeta, mode });
  }

  return {
    get state(): ClientReconnectState {
      return currentReconnectState;
    },
    get attempts(): number {
      return reconnectAttempts;
    },
    get maxAttempts(): number {
      return maxReconnectAttempts;
    },
    setState,
    clearTimer,
    resetAttempts(): void {
      reconnectAttempts = 0;
    },
    markJoined(): void {
      reconnectAttempts = 0;
      setState({ state: "idle", attempt: 0, maxAttempts: maxReconnectAttempts, reason: null });
    },
    beginManualReconnect(): void {
      reconnectAttempts = 1;
      resetConnectionState(true, "reconnecting", reconnectAttempts, null, "reconnecting", true);
      deps.emitDiagnostic({
        kind: "reconnect_attempt",
        mode: deps.getLastTransportMode() ?? "peer",
        attempt: reconnectAttempts,
        maxAttempts: maxReconnectAttempts,
        delayMs: 0,
        manual: true,
      });
    },
    resetConnectionState,
    enterTerminalOffline,
    failPreJoinRelayError,
    handleRelayRoomError(
      errorCode: Extract<ClientTransportErrorCode, "ROOM_CLOSED" | "ROOM_NOT_FOUND">,
      meta: { httpStatus: number; rttMs?: number; requestId?: string },
    ): void {
      if (!deps.hasJoinedOnce()) {
        failPreJoinRelayError(errorCode, meta);
        return;
      }
      if (errorCode === "ROOM_CLOSED") {
        enterTerminalOffline("room_closed", { mode: "relay", errorCode, ...meta });
      } else {
        handleUnexpectedDisconnect({ mode: "relay", errorCode, ...meta });
      }
    },
    handleUnexpectedDisconnect,
  };
}

interface ClientMessageHandlerDeps {
  getLocale?: () => UiLocale;
  isDisposed: () => boolean;
  getTransportMode: () => TransportMode;
  isRelayMode: () => boolean;
  getReconnectAttempts: () => number;
  emitDiagnostic: (payload: TransportDiagnosticPayloadWithOptionalMode) => void;
  onHostAlive: () => void;
  onJoinRejected: (msg: Extract<HostToClientMessage, { type: "JOIN_ACK" }>) => void;
  onJoinAccepted: (msg: Extract<HostToClientMessage, { type: "JOIN_ACK" }>) => void;
  onKicked: (reason?: string, reasonCode?: KickReasonCode) => void;
  onRoomSync: (room: SanitizedRoomState, serverNow: number) => void;
  onReactionBurst?: (burst: ReactionBurst) => void;
  onError: (
    code: ClientTransportErrorCode | HostErrorCode | (string & {}),
    message: string,
  ) => void;
  sendAutoRejoin: (msg: ClientToHostMessage) => boolean;
}

export function createClientMessageHandler(deps: ClientMessageHandlerDeps) {
  let roomCode = "";
  let playerId = "";
  let nickname = "";
  let avatar: PlayerAvatar | undefined;
  let asSpectator = false;
  let reconnectToken: string | undefined;
  let hasJoinedOnce = false;
  let lastSyncVersion = -1;
  let lastSyncUpdatedAt = -1;
  let lastAutoRejoinAt = 0;

  function resolveLocale(): UiLocale | undefined {
    const candidate = deps.getLocale?.();
    return isValidUiLocale(candidate) ? candidate : undefined;
  }

  function applyHandshakeProfileFields<
    T extends {
      avatarEmoji?: AvatarEmoji;
      avatarColor?: AvatarColor;
      asSpectator?: boolean;
      locale?: UiLocale;
    },
  >(msg: T): T {
    if (avatar && isValidAvatarEmoji(avatar.emoji)) {
      msg.avatarEmoji = avatar.emoji;
    }
    if (avatar && isValidAvatarColor(avatar.color)) {
      msg.avatarColor = avatar.color;
    }
    if (asSpectator) {
      msg.asSpectator = true;
    }
    const locale = resolveLocale();
    if (locale) {
      msg.locale = locale;
    }
    return msg;
  }

  function buildHandshakeMessage(useRejoin: boolean): ClientToHostMessage {
    if (!useRejoin) {
      return applyHandshakeProfileFields<Extract<ClientToHostMessage, { type: "JOIN" }>>({
        type: "JOIN",
        playerId,
        nickname,
      });
    }
    const msg: Extract<ClientToHostMessage, { type: "REJOIN" }> = {
      type: "REJOIN",
      playerId,
    };
    if (nickname) {
      msg.nickname = nickname;
    }
    if (reconnectToken) {
      msg.reconnectToken = reconnectToken;
    }
    return applyHandshakeProfileFields(msg);
  }

  function handleHostMessage(raw: unknown): void {
    if (deps.isDisposed()) return;
    if (!isValidHostMessage(raw)) return;

    // Any valid message from the host proves the link is alive
    deps.onHostAlive();

    switch (raw.type) {
      case "JOIN_ACK": {
        if (raw.playerId !== playerId) return;

        if (!raw.accepted) {
          const safeReasonCode = raw.reasonCode
            ? sanitizeDiagnosticCode(raw.reasonCode)
            : undefined;
          deps.emitDiagnostic({
            kind: "join_rejected",
            mode: deps.getTransportMode(),
            ...(safeReasonCode ? { errorCode: safeReasonCode, reason: safeReasonCode } : {}),
          });
          deps.onJoinRejected(raw);
          return;
        }

        hasJoinedOnce = true;
        if (raw.role === "player" || raw.role === "spectator") {
          asSpectator = raw.role === "spectator";
        }
        if (raw.assignedNickname) {
          nickname = raw.assignedNickname;
        }
        if (raw.reconnectToken) {
          reconnectToken = raw.reconnectToken;
        }
        if (raw.room) {
          lastSyncVersion = raw.room.version;
          lastSyncUpdatedAt = raw.room.updatedAt;
        }

        deps.onJoinAccepted(raw);
        return;
      }

      case "SYNC_ROOM": {
        if (
          raw.room.code === roomCode &&
          ((raw.room.version < lastSyncVersion && raw.room.updatedAt < lastSyncUpdatedAt) ||
            (raw.room.version === lastSyncVersion && raw.room.updatedAt === lastSyncUpdatedAt))
        ) {
          return;
        }
        lastSyncVersion = raw.room.version;
        lastSyncUpdatedAt = raw.room.updatedAt;
        const selfPlayer = getOwnRecordValue(raw.room.players, playerId);
        if (selfPlayer) {
          asSpectator = false;
          if (selfPlayer.nickname) {
            nickname = selfPlayer.nickname;
          }
        }
        const selfSpectator = getOwnRecordValue(raw.room.spectators, playerId);
        const isSelfDisconnected =
          (selfPlayer && !selfPlayer.connected) || (selfSpectator && !selfSpectator.connected);
        if (
          deps.isRelayMode() &&
          hasJoinedOnce &&
          isSelfDisconnected &&
          Date.now() - lastAutoRejoinAt > 2000
        ) {
          lastAutoRejoinAt = Date.now();
          deps.sendAutoRejoin(buildHandshakeMessage(true));
        }
        deps.onRoomSync(raw.room, raw.serverNow);
        return;
      }

      case "REACTION_BURST": {
        deps.onReactionBurst?.({
          playerId: raw.playerId,
          nickname: raw.nickname,
          avatarEmoji: raw.avatarEmoji,
          avatarColor: raw.avatarColor,
          emoji: raw.emoji,
          sentAt: raw.sentAt,
        });
        return;
      }

      case "KICKED": {
        if (raw.playerId !== playerId) return;
        deps.emitDiagnostic({
          kind: "offline",
          mode: deps.getTransportMode(),
          reason: "kicked",
          reconnectCount: deps.getReconnectAttempts(),
        });
        deps.onKicked(raw.reason, raw.reasonCode);
        return;
      }

      case "PONG": {
        if (typeof raw.ts === "number" && Number.isFinite(raw.ts) && raw.ts > 0) {
          deps.emitDiagnostic({
            kind: "heartbeat_rtt",
            mode: deps.getTransportMode(),
            rttMs: Math.max(0, Date.now() - raw.ts),
          });
        }
        return;
      }

      case "ERROR": {
        if (
          raw.code === "UNAUTHORIZED" &&
          deps.isRelayMode() &&
          hasJoinedOnce &&
          Date.now() - lastAutoRejoinAt > 2000
        ) {
          lastAutoRejoinAt = Date.now();
          deps.sendAutoRejoin(buildHandshakeMessage(true));
          return;
        }
        deps.onError(raw.code, raw.message);
        return;
      }
    }
  }

  return {
    get roomCode(): string {
      return roomCode;
    },
    get playerId(): string {
      return playerId;
    },
    get hasJoinedOnce(): boolean {
      return hasJoinedOnce;
    },

    initSession(next: {
      roomCode: string;
      playerId: string;
      nickname: string;
      isRejoin: boolean;
      reconnectToken?: string;
      avatar?: PlayerAvatar;
      asSpectator: boolean;
    }): void {
      roomCode = next.roomCode;
      playerId = next.playerId.trim();
      nickname = next.nickname.trim();
      avatar =
        next.avatar &&
        isValidAvatarEmoji(next.avatar.emoji) &&
        isValidAvatarColor(next.avatar.color)
          ? { emoji: next.avatar.emoji, color: next.avatar.color }
          : undefined;
      asSpectator = Boolean(next.asSpectator);
      reconnectToken = next.isRejoin ? next.reconnectToken?.trim() || undefined : undefined;
      hasJoinedOnce = false;
    },

    setHasJoinedOnce(value: boolean): void {
      hasJoinedOnce = value;
    },

    clearSessionOnLeave(): void {
      hasJoinedOnce = false;
      reconnectToken = undefined;
    },

    buildHandshakeMessage,
    handleHostMessage,

    buildUpdateAvatarMessage(
      avatarEmoji: AvatarEmoji,
      avatarColor: AvatarColor,
    ): ClientToHostMessage | null {
      if (!isValidAvatarEmoji(avatarEmoji) || !isValidAvatarColor(avatarColor)) return null;
      avatar = { emoji: avatarEmoji, color: avatarColor };
      return { type: "UPDATE_AVATAR", playerId, avatarEmoji, avatarColor };
    },

    buildSendReactionMessage(emoji: ReactionEmoji): ClientToHostMessage | null {
      if (!isValidReactionEmoji(emoji)) return null;
      return { type: "SEND_REACTION", playerId, emoji };
    },

    buildUpdateNicknameMessage(nextNickname: string): ClientToHostMessage | null {
      const trimmed = nextNickname.trim().slice(0, 18);
      if (trimmed.length < 2) return null;
      const msg: ClientToHostMessage = { type: "UPDATE_NICKNAME", playerId, nickname: trimmed };
      if (!isValidClientMessage(msg)) return null;
      nickname = trimmed;
      return msg;
    },

    buildRerollNicknameMessage(): ClientToHostMessage | null {
      if (!playerId) return null;
      const locale = resolveLocale();
      const msg: Extract<ClientToHostMessage, { type: "REROLL_NICKNAME" }> = {
        type: "REROLL_NICKNAME",
        playerId,
        ...(locale ? { locale } : {}),
      };
      return isValidClientMessage(msg) ? msg : null;
    },

    buildSetReadyMessage(ready: boolean): ClientToHostMessage | null {
      const msg: ClientToHostMessage = { type: "SET_READY", playerId, ready };
      return isValidClientMessage(msg) ? msg : null;
    },

    buildClaimSeatMessage(
      nextNickname?: string,
      nextAvatar?: PlayerAvatar,
    ): ClientToHostMessage | null {
      if (!playerId) return null;
      const msg: Extract<ClientToHostMessage, { type: "CLAIM_SEAT" }> = {
        type: "CLAIM_SEAT",
        playerId,
      };
      if (nextNickname !== undefined) {
        const trimmed = nextNickname.trim().slice(0, 18);
        if (trimmed.length < 2) return null;
        msg.nickname = trimmed;
      }
      if (nextAvatar) {
        if (!isValidAvatarEmoji(nextAvatar.emoji) || !isValidAvatarColor(nextAvatar.color)) {
          return null;
        }
        msg.avatarEmoji = nextAvatar.emoji;
        msg.avatarColor = nextAvatar.color;
      }
      const locale = resolveLocale();
      if (locale) msg.locale = locale;
      if (!isValidClientMessage(msg)) return null;
      if (msg.nickname) nickname = msg.nickname;
      if (nextAvatar) avatar = { emoji: nextAvatar.emoji, color: nextAvatar.color };
      return msg;
    },

    buildSubmitGuessMessage(round: number, guess: string): ClientToHostMessage | null {
      const msg: ClientToHostMessage = { type: "SUBMIT_GUESS", playerId, round, guess };
      return isValidClientMessage(msg) ? msg : null;
    },

    buildReturnFromAfkMessage(): ClientToHostMessage | null {
      if (!playerId) return null;
      const msg: ClientToHostMessage = { type: "RETURN_FROM_AFK", playerId };
      return isValidClientMessage(msg) ? msg : null;
    },

    getLastSyncVersion(): number {
      return lastSyncVersion;
    },

    resetSyncWatermarks(): void {
      lastSyncVersion = -1;
      lastSyncUpdatedAt = -1;
    },
  };
}
