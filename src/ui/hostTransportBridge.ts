import { ensureRoomTeams, pickSmallestTeamId } from "@/engine/teams";
import { t } from "@/i18n";
import { MAX_NICKNAME_REROLLS, pickUniqueFriendlyNickname } from "@/i18n/friendlyNicknames";
import type { ClientReconnectState, ClientTransport } from "@/network/clientTransport";
import type { HostTransport } from "@/network/hostTransport";
import type { HostPromotionPayload } from "@/network/protocol";
import {
  clearPlayerSession,
  loadPlayerSession,
  savePlayerSession,
} from "@/network/storage/sessions";
import { createTransportDiagnosticBridge } from "@/telemetry/transportDiagnostics";
import {
  type AppRole,
  type AppScreen,
  type AudioCue,
  getFallbackAvatar,
  getOwnRecordValue,
  isReservedLocalPlayerId,
  isSafeIdentifier,
  isValidAvatarColor,
  isValidAvatarEmoji,
  isValidUiLocale,
  type JoinRejectReasonCode,
  type KickReasonCode,
  MAX_PLAYERS_PER_ROOM,
  MAX_SPECTATORS_PER_ROOM,
  type PeerStatus,
  type Player,
  type PlayerAvatar,
  type ReactionBurst,
  type ReactionEmoji,
  type RoomState,
  type RoundPhase,
  type Spectator,
  type UiLocale,
} from "@/types";
import { roomEngineLoader } from "./loaders/engineLoaders";

type HostCallbacks = Parameters<typeof import("@/network/hostTransport").createHostTransport>[0];
type ClientCallbacks = Parameters<
  typeof import("@/network/clientTransport").createClientTransport
>[0];

function attachDiagnosticBridgeDisposal<T extends { dispose(): void }>(
  transport: T,
  disposeBridge: () => void,
): T {
  const originalDispose = transport.dispose.bind(transport);
  try {
    transport.dispose = () => {
      try {
        disposeBridge();
      } catch {
        // benign-catch: transport diagnostic bridge disposal must never block transport teardown
      }
      originalDispose();
    };
  } catch {
    // benign-catch: allow non-writable transport mocks without breaking transport startup
  }
  return transport;
}

export interface AppHostTransportContext {
  isDisposed: () => boolean;
  getRoom: () => RoomState | null;
  getRole: () => AppRole;
  isSoloSession: () => boolean;
  getHostBatchDepth: () => number;
  setHostBatchDepth: (depth: number) => void;
  consumeHostBatchFlags: () => {
    shouldPersistImmediately: boolean;
    shouldScheduleStorage: boolean;
    shouldPatchView: boolean;
  };
  persistHostSessionNow: () => void;
  scheduleHostStorageSave: () => void;
  applyActiveRoomViewPatch: () => void;
  getPeerStatus: () => PeerStatus;
  setPeerStatus: (status: PeerStatus) => void;
  getHostHadConnectionDrop: () => boolean;
  setHostHadConnectionDrop: (dropped: boolean) => void;
  isHostAlertStatus: (status: PeerStatus) => boolean;
  showToast: (message: string) => void;
  syncHeaderChrome: () => void;
  syncHostStatusBanner: () => void;
  patchLobbyView: (room: RoomState, status: PeerStatus) => void;
  hostPlayerIdFor: (code: string) => string;
  setLocalPlayerId: (id: string) => void;
  broadcastHostRoom: (opts?: { immediateStorage?: boolean }) => void;
  patchActiveRoomView: () => void;
  localizeJoinRejectCode: (code: JoinRejectReasonCode, canSpectate: boolean) => string;
  isPlayerBlockedFromRoom: (playerId: string, nickname: string) => boolean;
  getDefaultSpectatorNickname: () => string;
  getActiveUiLocale: () => UiLocale;
  getGuestLocale?: (playerId: string) => UiLocale | undefined;
  setGuestLocale?: (playerId: string, locale: UiLocale) => void;
  deleteGuestLocale?: (playerId: string) => void;
  playCue: (cue: AudioCue) => void;
  recordHostSubmission: (playerId: string, targetRound: number, guess: string) => void;
  returnPlayerFromAfk?: (playerId: string) => void;
  dispatchHostReactionBurst: (playerId: string, emoji: ReactionEmoji) => void;
  syncHostAfterPlayerDeparture: () => void;
  onHostSuperseded?: (hostEpoch?: number) => void;
}

export function createAppHostTransportWithBridge(
  createTransport: typeof import("@/network/hostTransport").createHostTransport,
  ctx: AppHostTransportContext,
): HostTransport {
  const registerHumanPlayer = (
    targetRoom: RoomState,
    playerId: string,
    assignedNickname: string,
    avatar: Partial<PlayerAvatar> | undefined,
    joinedMidRound: boolean,
  ): void => {
    const fallbackAvatar = getFallbackAvatar(playerId);
    let assignedTeamId: string | undefined;
    if (targetRoom.settings.teamMode === true) {
      ensureRoomTeams(targetRoom, ctx.getActiveUiLocale());
      assignedTeamId = pickSmallestTeamId(targetRoom);
    }
    const player: Player = {
      id: playerId,
      nickname: assignedNickname,
      score: 0,
      isBot: false,
      isHost: false,
      avatarEmoji: isValidAvatarEmoji(avatar?.emoji) ? avatar.emoji : fallbackAvatar.emoji,
      avatarColor: isValidAvatarColor(avatar?.color) ? avatar.color : fallbackAvatar.color,
      connected: true,
      joinedMidRound,
      ready: false,
      ...(assignedTeamId ? { teamId: assignedTeamId } : {}),
      ...(targetRoom.settings.friendlyNicknames === true
        ? { nicknameRerollsRemaining: MAX_NICKNAME_REROLLS }
        : {}),
      streak: 0,
      validRounds: 0,
      firstPlaceCount: 0,
      bestRarityCount: null,
    };
    targetRoom.players[playerId] = player;
    ctx.playCue("join");
    ctx.broadcastHostRoom({ immediateStorage: true });
  };

  const resolveGuestLocale = (playerId: string, explicitLocale?: UiLocale): UiLocale => {
    if (isValidUiLocale(explicitLocale)) {
      ctx.setGuestLocale?.(playerId, explicitLocale);
      return explicitLocale;
    }
    const storedLocale = ctx.getGuestLocale?.(playerId);
    if (isValidUiLocale(storedLocale)) {
      return storedLocale;
    }
    return ctx.getActiveUiLocale();
  };

  const resolveMutableHumanPlayer = (
    playerId: string,
    allowPodium = false,
  ): { room: RoomState; target: Player } | null => {
    const room = ctx.getRoom();
    if (
      !room ||
      ctx.getRole() !== "host" ||
      (room.phase !== "lobby" && (!allowPodium || room.phase !== "podium"))
    ) {
      return null;
    }
    if (isReservedLocalPlayerId(playerId)) return null;
    if (getOwnRecordValue(room.spectators, playerId)) return null;
    const target = getOwnRecordValue(room.players, playerId);
    if (!target || target.isHost || target.isBot) return null;
    return { room, target };
  };

  const callbacks: HostCallbacks = {
    onBatchStart: () => {
      ctx.setHostBatchDepth(ctx.getHostBatchDepth() + 1);
    },
    onBatchEnd: () => {
      const depth = ctx.getHostBatchDepth();
      if (depth <= 0) return;
      ctx.setHostBatchDepth(depth - 1);
      if (depth - 1 > 0) return;

      const { shouldPersistImmediately, shouldScheduleStorage, shouldPatchView } =
        ctx.consumeHostBatchFlags();

      if (ctx.isDisposed() || !ctx.getRoom() || ctx.getRole() !== "host") return;

      if (!ctx.isSoloSession()) {
        if (shouldPersistImmediately) {
          ctx.persistHostSessionNow();
        } else if (shouldScheduleStorage) {
          ctx.scheduleHostStorageSave();
        }
      }

      if (shouldPatchView) {
        ctx.applyActiveRoomViewPatch();
      }
    },
    onPeerStatusChange: (status, activeCode) => {
      const room = ctx.getRoom();
      if (ctx.isDisposed() || !room || ctx.getRole() !== "host") return;
      const wasDropped = ctx.getHostHadConnectionDrop();
      ctx.setPeerStatus(status);
      if (ctx.isHostAlertStatus(status)) {
        ctx.setHostHadConnectionDrop(true);
      } else if (status === "ready" && wasDropped) {
        ctx.setHostHadConnectionDrop(false);
        if (!ctx.isSoloSession()) {
          ctx.showToast(t("app.reconnected"));
        }
      }
      if (activeCode && room.code !== activeCode) {
        room.code = activeCode;
        ctx.syncHeaderChrome();
      } else {
        ctx.syncHostStatusBanner();
      }
      ctx.patchLobbyView(room, status);
    },
    onRoomCodeChanged: (newCode) => {
      const room = ctx.getRoom();
      if (ctx.isDisposed() || !room || ctx.getRole() !== "host") return;
      const oldHostId = ctx.hostPlayerIdFor(room.code);
      const newHostId = ctx.hostPlayerIdFor(newCode);
      const existingHost = getOwnRecordValue(room.players, oldHostId);
      if (existingHost) {
        delete room.players[oldHostId];
        room.players[newHostId] = { ...existingHost, id: newHostId };
        ctx.setLocalPlayerId(newHostId);
      }
      room.code = newCode;
      ctx.syncHeaderChrome();
      ctx.broadcastHostRoom({ immediateStorage: true });
      ctx.patchLobbyView(room, ctx.getPeerStatus());
    },
    onHostSuperseded: (hostEpoch) => {
      if (ctx.isDisposed()) return;
      ctx.onHostSuperseded?.(hostEpoch);
    },
    onClientJoin: (playerId, nickname, isRejoin, avatar, asSpectator, requestedLocale) => {
      const reject = (
        reasonCode: JoinRejectReasonCode,
        extra?: { canSpectate?: boolean; spectatorCount?: number },
      ) => ({
        accepted: false as const,
        reasonCode,
        reason: ctx.localizeJoinRejectCode(reasonCode, Boolean(extra?.canSpectate)),
        ...extra,
      });
      const room = ctx.getRoom();
      if (!room || ctx.getRole() !== "host") return reject("ROOM_INACTIVE");
      if (!isSafeIdentifier(playerId, 2, 64)) return reject("INVALID_PLAYER_ID");
      if (isReservedLocalPlayerId(playerId)) return reject("RESERVED_PLAYER_ID");
      if (!room.spectators) {
        room.spectators = {};
      }

      // 1. Returning player authenticated via REJOIN: restore connected without touching joinedMidRound/score/streak
      const existing = getOwnRecordValue(room.players, playerId);
      if (existing) {
        if (existing.isHost || existing.isBot) return reject("RESERVED_PLAYER_ID");
        if (!isRejoin) return reject("DUPLICATE_PLAYER_ID");
        existing.connected = true;
        existing.ready = false;
        if (room.phase === "lobby" && avatar) {
          if (isValidAvatarEmoji(avatar.emoji)) existing.avatarEmoji = avatar.emoji;
          if (isValidAvatarColor(avatar.color)) existing.avatarColor = avatar.color;
        }
        ctx.broadcastHostRoom({ immediateStorage: true });
        ctx.patchActiveRoomView();
        const roomEngine = roomEngineLoader.get();
        if (!roomEngine) return reject("ROOM_INACTIVE");
        if (isValidUiLocale(requestedLocale)) {
          ctx.setGuestLocale?.(playerId, requestedLocale);
        }
        return {
          accepted: true,
          role: "player",
          assignedNickname: existing.nickname,
          room: roomEngine.sanitizeRoomForPeer(room, playerId),
        };
      }

      // 2. Returning spectator authenticated via REJOIN
      const existingSpectator = getOwnRecordValue(room.spectators, playerId);
      if (existingSpectator) {
        if (!isRejoin) return reject("DUPLICATE_SPECTATOR_ID");
        if (ctx.isPlayerBlockedFromRoom(playerId, existingSpectator.nickname)) {
          return reject("PLAYER_BLOCKED", { canSpectate: false });
        }
        existingSpectator.connected = true;
        ctx.broadcastHostRoom({ immediateStorage: true });
        if (ctx.getHostBatchDepth() === 0) {
          ctx.syncHeaderChrome();
        }
        ctx.patchActiveRoomView();
        const roomEngine = roomEngineLoader.get();
        if (!roomEngine) return reject("ROOM_INACTIVE");
        if (isValidUiLocale(requestedLocale)) {
          ctx.setGuestLocale?.(playerId, requestedLocale);
        }
        return {
          accepted: true,
          role: "spectator",
          assignedNickname: existingSpectator.nickname,
          room: roomEngine.sanitizeRoomForPeer(room, playerId),
        };
      }

      // 3. Enforce kick blocklist for both players and spectators
      if (ctx.isPlayerBlockedFromRoom(playerId, nickname)) {
        return reject("PLAYER_BLOCKED", { canSpectate: false });
      }

      const roomEngine = roomEngineLoader.get();
      if (!roomEngine) return reject("ROOM_INACTIVE");
      const allowSpectators = room.settings.allowSpectators !== false;
      const totalSpectators = Object.keys(room.spectators).length;
      const connectedSpectators = roomEngine.getConnectedSpectatorCount(room);
      const canAcceptSpectator = allowSpectators && totalSpectators < MAX_SPECTATORS_PER_ROOM;

      // 4. Explicit spectator join request
      if (asSpectator) {
        if (!allowSpectators) {
          return reject("SPECTATORS_DISABLED", {
            canSpectate: false,
            spectatorCount: connectedSpectators,
          });
        }
        if (totalSpectators >= MAX_SPECTATORS_PER_ROOM) {
          return reject("SPECTATORS_FULL", {
            canSpectate: false,
            spectatorCount: connectedSpectators,
          });
        }
        const locale = resolveGuestLocale(playerId, requestedLocale);
        const spectatorNicknames = Object.values(room.spectators).map((spec) => spec.nickname);
        const desiredSpectatorNickname =
          room.settings.friendlyNicknames === true
            ? pickUniqueFriendlyNickname(room.players, locale, {
                excludeNicknames: spectatorNicknames,
              })
            : nickname || ctx.getDefaultSpectatorNickname();
        const assignedNickname = roomEngine.disambiguateNickname(
          desiredSpectatorNickname,
          room.players,
          undefined,
          locale,
        );
        const spectator: Spectator = {
          id: playerId,
          nickname: assignedNickname,
          connected: true,
          joinedAt: Date.now(),
        };
        room.spectators[playerId] = spectator;
        ctx.broadcastHostRoom({ immediateStorage: true });
        if (ctx.getHostBatchDepth() === 0) {
          ctx.syncHeaderChrome();
        }
        ctx.patchActiveRoomView();
        return {
          accepted: true,
          role: "spectator",
          assignedNickname,
          room: roomEngine.sanitizeRoomForPeer(room, playerId),
        };
      }

      if (room.isLocked) {
        return reject("ROOM_LOCKED", {
          canSpectate: canAcceptSpectator,
          spectatorCount: connectedSpectators,
        });
      }

      if (Object.keys(room.players).length >= MAX_PLAYERS_PER_ROOM) {
        return reject("ROOM_FULL", {
          canSpectate: canAcceptSpectator,
          spectatorCount: connectedSpectators,
        });
      }

      const locale = resolveGuestLocale(playerId, requestedLocale);
      const desiredNickname =
        room.settings.friendlyNicknames === true
          ? pickUniqueFriendlyNickname(room.players, locale)
          : nickname;
      const assignedNickname = roomEngine.disambiguateNickname(
        desiredNickname,
        room.players,
        undefined,
        locale,
      );
      const midRound =
        room.phase === "countdown" || room.phase === "input" || room.phase === "finalizing";
      registerHumanPlayer(room, playerId, assignedNickname, avatar, midRound);
      ctx.patchActiveRoomView();

      return {
        accepted: true,
        role: "player",
        assignedNickname,
        room: roomEngine.sanitizeRoomForPeer(room, playerId),
      };
    },
    onClientUpdateAvatar: (playerId, avatarEmoji, avatarColor) => {
      if (!isValidAvatarEmoji(avatarEmoji) || !isValidAvatarColor(avatarColor)) return;
      const resolved = resolveMutableHumanPlayer(playerId);
      if (!resolved) return;
      const { target } = resolved;
      if (target.avatarEmoji === avatarEmoji && target.avatarColor === avatarColor) return;
      target.avatarEmoji = avatarEmoji;
      target.avatarColor = avatarColor;
      ctx.broadcastHostRoom();
      ctx.patchActiveRoomView();
    },
    onClientUpdateNickname: (playerId, nextNickname) => {
      const resolvedPlayer = resolveMutableHumanPlayer(playerId);
      if (!resolvedPlayer) return;
      const { room, target } = resolvedPlayer;
      if (room.settings.friendlyNicknames === true) return;
      if (target.nicknameLockedByHost === true) return;
      const trimmed = nextNickname.trim().slice(0, 18);
      if (trimmed.length < 2) return;
      const roomEngine = roomEngineLoader.get();
      if (!roomEngine) return;
      const resolved = roomEngine.disambiguateNickname(
        trimmed,
        room.players,
        playerId,
        ctx.getActiveUiLocale(),
      );
      if (target.nickname === resolved && trimmed === resolved) return;
      target.nickname = resolved;
      ctx.broadcastHostRoom();
      ctx.patchActiveRoomView();
    },
    onClientRerollNickname: (playerId, requestedLocale) => {
      const resolvedPlayer = resolveMutableHumanPlayer(playerId);
      if (!resolvedPlayer) return;
      const { room, target } = resolvedPlayer;
      if (room.settings.friendlyNicknames !== true) return;
      const remaining =
        typeof target.nicknameRerollsRemaining === "number"
          ? target.nicknameRerollsRemaining
          : MAX_NICKNAME_REROLLS;
      if (remaining <= 0) return;
      const roomEngine = roomEngineLoader.get();
      if (!roomEngine) return;
      const locale = resolveGuestLocale(playerId, requestedLocale);
      const candidate = pickUniqueFriendlyNickname(room.players, locale, {
        excludePlayerId: playerId,
        excludeNicknames: [target.nickname],
      });
      const resolved = roomEngine.disambiguateNickname(candidate, room.players, playerId, locale);
      target.nickname = resolved;
      target.nicknameRerollsRemaining = remaining - 1;
      ctx.broadcastHostRoom({ immediateStorage: true });
      ctx.patchActiveRoomView();
    },
    onClientSetReady: (playerId, ready) => {
      const resolved = resolveMutableHumanPlayer(playerId, true);
      if (!resolved?.target.connected) return;
      const { target } = resolved;
      if (Boolean(target.ready) === ready) return;
      target.ready = ready;
      ctx.broadcastHostRoom();
      ctx.patchActiveRoomView();
    },
    onClientClaimSeat: (playerId, requestedNickname, avatar, requestedLocale) => {
      const rejectClaim = (reasonCode: JoinRejectReasonCode) => ({
        accepted: false as const,
        reasonCode,
        reason: ctx.localizeJoinRejectCode(reasonCode, false),
      });
      const room = ctx.getRoom();
      if (!room || ctx.getRole() !== "host") return rejectClaim("ROOM_INACTIVE");
      const roomEngine = roomEngineLoader.get();
      if (!roomEngine) return rejectClaim("ROOM_INACTIVE");
      if (!isSafeIdentifier(playerId, 2, 64)) return rejectClaim("INVALID_PLAYER_ID");
      if (isReservedLocalPlayerId(playerId)) return rejectClaim("RESERVED_PLAYER_ID");
      const claimablePhases = new Set<RoundPhase>(["lobby", "input", "results", "podium"]);
      if (!claimablePhases.has(room.phase)) return rejectClaim("CLAIM_SEAT_REJECTED");
      if (room.isLocked) return rejectClaim("ROOM_LOCKED");
      const existingSpectator = getOwnRecordValue(room.spectators, playerId);
      if (!existingSpectator) return rejectClaim("CLAIM_SEAT_SPECTATORS_ONLY");
      const trimmedRequested = requestedNickname?.trim().slice(0, 18) ?? "";
      const desiredNickname =
        trimmedRequested.length >= 2 ? trimmedRequested : existingSpectator.nickname;
      if (
        ctx.isPlayerBlockedFromRoom(playerId, desiredNickname) ||
        ctx.isPlayerBlockedFromRoom(playerId, existingSpectator.nickname)
      ) {
        return rejectClaim("PLAYER_BLOCKED");
      }
      if (Object.keys(room.players).length >= MAX_PLAYERS_PER_ROOM) {
        return rejectClaim("ROOM_FULL");
      }

      const locale = resolveGuestLocale(playerId, requestedLocale);
      const effectiveDesiredNickname =
        room.settings.friendlyNicknames === true
          ? pickUniqueFriendlyNickname(room.players, locale)
          : desiredNickname;
      const assignedNickname = roomEngine.disambiguateNickname(
        effectiveDesiredNickname,
        room.players,
        undefined,
        locale,
      );
      if (room.spectators) {
        delete room.spectators[playerId];
      }
      const joinedMidRound = room.phase === "input";
      registerHumanPlayer(room, playerId, assignedNickname, avatar, joinedMidRound);
      if (ctx.getHostBatchDepth() === 0) {
        ctx.syncHeaderChrome();
      }
      ctx.patchActiveRoomView();
      return {
        accepted: true,
        role: "player",
        assignedNickname,
        room: roomEngine.sanitizeRoomForPeer(room, playerId),
      };
    },
    onClientSubmit: (playerId, targetRound, guess) => {
      const room = ctx.getRoom();
      if (!room || ctx.getRole() !== "host") return;
      if (isReservedLocalPlayerId(playerId)) return;
      if (getOwnRecordValue(room.spectators, playerId)) return;
      const sender = getOwnRecordValue(room.players, playerId);
      if (!sender || sender.isHost || sender.isBot) return;
      ctx.recordHostSubmission(playerId, targetRound, guess);
    },
    onClientReturnFromAfk: (playerId) => {
      const room = ctx.getRoom();
      if (!room || ctx.getRole() !== "host") return;
      if (isReservedLocalPlayerId(playerId)) return;
      if (getOwnRecordValue(room.spectators, playerId)) return;
      const sender = getOwnRecordValue(room.players, playerId);
      if (!sender || sender.isHost || sender.isBot) return;
      ctx.returnPlayerFromAfk?.(playerId);
    },
    onClientReaction: (playerId, emoji) => {
      const room = ctx.getRoom();
      if (!room || ctx.getRole() !== "host") return;
      if (isReservedLocalPlayerId(playerId)) return;
      ctx.dispatchHostReactionBurst(playerId, emoji);
    },
    onClientLeave: (playerId) => {
      const room = ctx.getRoom();
      if (!room || ctx.getRole() !== "host") return;
      if (isReservedLocalPlayerId(playerId)) return;
      if (room.spectators && getOwnRecordValue(room.spectators, playerId)) {
        delete room.spectators[playerId];
        ctx.deleteGuestLocale?.(playerId);
        ctx.broadcastHostRoom();
        if (ctx.getHostBatchDepth() === 0) {
          ctx.syncHeaderChrome();
        }
        ctx.patchActiveRoomView();
        return;
      }
      const leaving = getOwnRecordValue(room.players, playerId);
      if (!leaving || leaving.isHost || leaving.isBot) return;
      delete room.players[playerId];
      ctx.deleteGuestLocale?.(playerId);
      room.submittedPlayerIds = room.submittedPlayerIds.filter((id) => id !== playerId);
      ctx.syncHostAfterPlayerDeparture();
    },
    onPeerDisconnected: (playerId) => {
      const room = ctx.getRoom();
      if (!room || ctx.getRole() !== "host") return;
      if (isReservedLocalPlayerId(playerId)) return;
      const spec = getOwnRecordValue(room.spectators, playerId);
      if (spec) {
        spec.connected = false;
        ctx.broadcastHostRoom();
        if (ctx.getHostBatchDepth() === 0) {
          ctx.syncHeaderChrome();
        }
        ctx.patchActiveRoomView();
        return;
      }
      const p = getOwnRecordValue(room.players, playerId);
      if (!p || p.isHost || p.isBot) return;
      p.connected = false;
      p.ready = false;
      ctx.syncHostAfterPlayerDeparture();
    },
  };

  const diagnosticBridge = createTransportDiagnosticBridge({ role: "host" });
  const transport = createTransport(callbacks, {
    onDiagnostic: diagnosticBridge.onDiagnostic,
  });
  return attachDiagnosticBridgeDisposal(transport, () => diagnosticBridge.dispose());
}

export interface AppClientTransportContext {
  code: string;
  nickname: string;
  isRejoin: boolean;
  allowFreshFallback: boolean;
  asSpectator: boolean;
  hasExplicitAvatar: boolean;
  activeAvatar: PlayerAvatar;
  savedReconnectToken: string | undefined;
  isDisposed: () => boolean;
  getScreen: () => AppScreen;
  setScreen: (screen: AppScreen) => void;
  getRoom: () => RoomState | null;
  getRole: () => AppRole;
  setRole: (role: AppRole) => void;
  getPreferredAvatar: () => PlayerAvatar;
  getClientTransport: () => ClientTransport | null;
  setPeerStatus: (status: PeerStatus) => void;
  setIsJoining: (joining: boolean) => void;
  setLocalPlayerId: (id: string) => void;
  setReconnectOverlayVisible: (visible: boolean) => void;
  syncReconnectOverlay: (state: ClientReconnectState) => void;
  clearJoinTimeout: () => void;
  clearSeatClaimTimeout: () => void;
  patchLobbyView: (room: RoomState, status: PeerStatus) => void;
  resetLobbyClaimPending: () => void;
  clearHomeResumeSession: () => void;
  clearHomeDeepLink: () => void;
  isInvalidReconnectTokenReason: (ack: {
    reasonCode?: JoinRejectReasonCode;
    reason?: string;
  }) => boolean;
  teardownTransports: () => void;
  retryFreshJoin: () => void;
  updateUrlRoomParam: (roomCode: string | null) => void;
  shouldHideRoomCode?: () => boolean;
  clearDeepLinkState: () => void;
  setJoinRejectError: (ack: {
    reasonCode?: JoinRejectReasonCode;
    reason?: string;
    canSpectate?: boolean;
    spectatorCount?: number;
  }) => void;
  setWireErrorOnHome: (errCode: string, message: string) => void;
  syncHeaderChrome: () => void;
  showToast: (message: string) => void;
  applyIncomingRoomSync: (incomingRoom: RoomState, serverNow?: number) => void;
  syncScreenView: () => void;
  leaveToHome: () => void;
  localizeKickReason: (reason?: string, reasonCode?: KickReasonCode) => string;
  isReactionPhase: (phase: RoundPhase) => boolean;
  pushReactionBurst: (burst: ReactionBurst) => void;
  localizeWireError: (errCode: string, message: string, context: "home" | "room") => string;
  getActiveUiLocale?: () => UiLocale;
  onHostPromotion?: (promotion: HostPromotionPayload) => void;
}

export function createAppClientTransportWithBridge(
  createTransport: typeof import("@/network/clientTransport").createClientTransport,
  ctx: AppClientTransportContext,
): ClientTransport {
  const callbacks: ClientCallbacks = {
    onStatusChange: (status) => {
      if (ctx.isDisposed()) return;
      ctx.setPeerStatus(status);
      if (status === "ready") {
        ctx.setReconnectOverlayVisible(false);
      } else {
        ctx.clearSeatClaimTimeout();
        if (status === "reconnecting" && ctx.getScreen() === "room") {
          ctx.syncReconnectOverlay(
            ctx.getClientTransport()?.reconnectState ?? {
              state: "reconnecting",
              attempt: 1,
              maxAttempts: 3,
              reason: null,
            },
          );
        }
      }
      const room = ctx.getRoom();
      if (room && room.phase === "lobby") {
        ctx.patchLobbyView(room, status);
      }
    },
    onReconnectStateChange: (state) => {
      if (ctx.isDisposed()) return;
      ctx.syncReconnectOverlay(state);
    },
    onJoinAck: (ack) => {
      if (ctx.isDisposed()) return;
      ctx.clearJoinTimeout();
      ctx.clearSeatClaimTimeout();
      ctx.setIsJoining(false);

      if (!ack.accepted) {
        if (ctx.isRejoin) {
          clearPlayerSession();
          ctx.clearHomeResumeSession();
          if (ctx.allowFreshFallback && ctx.isInvalidReconnectTokenReason(ack)) {
            ctx.teardownTransports();
            ctx.retryFreshJoin();
            return;
          }
          ctx.updateUrlRoomParam(null);
          ctx.clearDeepLinkState();
          ctx.clearHomeDeepLink();
        }
        ctx.teardownTransports();
        ctx.setJoinRejectError(ack);
        return;
      }

      const prevRole = ctx.getRole();
      const resolvedClientRole: "player" | "spectator" =
        ack.role === "spectator"
          ? "spectator"
          : ack.role === "player"
            ? "player"
            : ctx.asSpectator
              ? "spectator"
              : "player";
      const promotedFromSpectator = prevRole === "spectator" && resolvedClientRole === "player";
      ctx.setRole(resolvedClientRole);
      const existingSession = loadPlayerSession();
      const finalNick = ack.assignedNickname || existingSession?.nickname || ctx.nickname;
      ctx.setLocalPlayerId(ack.playerId);
      const syncedPromotedPlayer = ack.room
        ? getOwnRecordValue(ack.room.players, ack.playerId)
        : undefined;
      const preferred = ctx.getPreferredAvatar();
      const resolvedAvatarEmoji =
        syncedPromotedPlayer?.avatarEmoji ??
        (promotedFromSpectator ? preferred.emoji : ctx.activeAvatar.emoji);
      const resolvedAvatarColor =
        syncedPromotedPlayer?.avatarColor ??
        (promotedFromSpectator ? preferred.color : ctx.activeAvatar.color);
      savePlayerSession({
        playerId: ack.playerId,
        roomCode: ctx.code,
        nickname: finalNick,
        role: resolvedClientRole,
        avatarEmoji: resolvedAvatarEmoji,
        avatarColor: resolvedAvatarColor,
        reconnectToken:
          ack.reconnectToken ?? existingSession?.reconnectToken ?? ctx.savedReconnectToken,
        savedAt: Date.now(),
      });
      if (ctx.shouldHideRoomCode?.()) {
        ctx.updateUrlRoomParam(null);
      } else {
        ctx.updateUrlRoomParam(ctx.code);
      }

      if (promotedFromSpectator) {
        ctx.syncHeaderChrome();
        const joinedMidRound =
          ack.room?.phase === "input" || Boolean(syncedPromotedPlayer?.joinedMidRound);
        ctx.showToast(joinedMidRound ? t("app.seatClaimedNextRound") : t("app.seatClaimed"));
      }

      if (ack.room) {
        ctx.applyIncomingRoomSync(ack.room);
      } else {
        ctx.setScreen("room");
        ctx.syncScreenView();
      }
    },
    onRoomSync: (incomingRoom, serverNow) => {
      if (ctx.isDisposed()) return;
      ctx.clearJoinTimeout();
      ctx.setIsJoining(false);
      ctx.setReconnectOverlayVisible(false);
      ctx.applyIncomingRoomSync(incomingRoom, serverNow);
    },
    onKicked: (reason, reasonCode) => {
      if (ctx.isDisposed()) return;
      clearPlayerSession();
      ctx.updateUrlRoomParam(null);
      ctx.clearDeepLinkState();
      ctx.leaveToHome();
      ctx.showToast(ctx.localizeKickReason(reason, reasonCode));
    },
    onReactionBurst: (burst) => {
      const room = ctx.getRoom();
      if (ctx.isDisposed() || !room || !ctx.isReactionPhase(room.phase)) return;
      ctx.pushReactionBurst(burst);
    },
    onError: (errCode, message) => {
      if (ctx.isDisposed()) return;
      ctx.clearJoinTimeout();
      ctx.clearSeatClaimTimeout();
      if (ctx.getScreen() === "home") {
        if (errCode === "JOIN_REJECTED") {
          return;
        }
        ctx.setIsJoining(false);
        ctx.setWireErrorOnHome(errCode, message);
      } else {
        ctx.resetLobbyClaimPending();
        ctx.showToast(ctx.localizeWireError(errCode, message, "room"));
      }
    },
    onHostDisconnected: () => {
      if (ctx.isDisposed()) return;
      ctx.clearSeatClaimTimeout();
      ctx.resetLobbyClaimPending();
      if (ctx.getScreen() === "room") {
        const transportState = ctx.getClientTransport()?.reconnectState;
        ctx.syncReconnectOverlay(
          transportState && transportState.state === "offline"
            ? transportState
            : {
                state: "offline",
                attempt: transportState?.attempt ?? 0,
                maxAttempts: transportState?.maxAttempts ?? 3,
                reason: transportState?.reason ?? "connection_lost",
              },
        );
      }
    },
    onHostPromotion: (promotion) => {
      if (ctx.isDisposed()) return;
      ctx.onHostPromotion?.(promotion);
    },
  };

  const diagnosticBridge = createTransportDiagnosticBridge({ role: "client" });
  const transport = createTransport(callbacks, {
    onDiagnostic: diagnosticBridge.onDiagnostic,
    ...(ctx.getActiveUiLocale ? { getLocale: ctx.getActiveUiLocale } : {}),
  });
  return attachDiagnosticBridgeDisposal(transport, () => diagnosticBridge.dispose());
}

interface HydratedPromotedRoom {
  room: RoomState;
  relayPlayerSenders: Record<string, string>;
  promotedNickname: string;
}

export function hydratePromotedRoomState(
  promotion: HostPromotionPayload,
  fallbackRoom: RoomState | null,
): HydratedPromotedRoom | null {
  const sourceRoom = (promotion.baseRoom?.room as unknown as RoomState | undefined) ?? fallbackRoom;
  if (!sourceRoom) return null;

  const relayPlayerSenders: Record<string, string> = {};
  const activeRelayPlayerIds = new Set<string>([promotion.promotedPlayerId]);
  if (promotion.senderToPlayer && typeof promotion.senderToPlayer === "object") {
    for (const [senderId, playerId] of Object.entries(promotion.senderToPlayer)) {
      if (
        typeof senderId === "string" &&
        senderId.length > 0 &&
        typeof playerId === "string" &&
        playerId.length > 0
      ) {
        activeRelayPlayerIds.add(playerId);
        if (playerId !== promotion.promotedPlayerId) {
          relayPlayerSenders[playerId] = senderId;
        }
      }
    }
  }

  const isLobbyPhase = sourceRoom.phase === "lobby";
  const formerHostIds = new Set<string>();
  const clonedPlayers: Record<string, Player> = {};
  for (const [pid, player] of Object.entries(sourceRoom.players ?? {})) {
    if (!player) continue;
    const isFormerHost = Boolean(player.isHost) && pid !== promotion.promotedPlayerId;
    if (isLobbyPhase && isFormerHost) {
      formerHostIds.add(pid);
      continue;
    }
    const clonedPlayer: Player = {
      ...player,
      isHost: false,
    };
    if (!isLobbyPhase) {
      const isAbsentHuman =
        !player.isBot && pid !== promotion.promotedPlayerId && !activeRelayPlayerIds.has(pid);
      if (isFormerHost || isAbsentHuman) {
        clonedPlayer.connected = false;
        clonedPlayer.ready = false;
      }
    }
    clonedPlayers[pid] = clonedPlayer;
  }

  const clonedSpectators: Record<string, Spectator> = {};
  for (const [sid, spectator] of Object.entries(sourceRoom.spectators ?? {})) {
    if (!spectator) continue;
    clonedSpectators[sid] = { ...spectator };
  }

  let promotedPlayer: Player;
  const existingPromoted = getOwnRecordValue(clonedPlayers, promotion.promotedPlayerId);
  if (existingPromoted) {
    existingPromoted.isHost = true;
    existingPromoted.connected = true;
    existingPromoted.ready = true;
    promotedPlayer = existingPromoted;
  } else {
    const promotedSpectator = getOwnRecordValue(clonedSpectators, promotion.promotedPlayerId);
    const fallbackAvatar = getFallbackAvatar(promotion.promotedPlayerId);
    if (promotedSpectator) {
      delete clonedSpectators[promotion.promotedPlayerId];
    }
    promotedPlayer = {
      id: promotion.promotedPlayerId,
      nickname: promotedSpectator?.nickname ?? promotion.promotedPlayerId,
      avatarEmoji: fallbackAvatar.emoji,
      avatarColor: fallbackAvatar.color,
      score: 0,
      streak: 0,
      isHost: true,
      isBot: false,
      connected: true,
      ready: true,
      joinedMidRound: sourceRoom.phase === "input",
      validRounds: 0,
      firstPlaceCount: 0,
      bestRarityCount: null,
    };
    clonedPlayers[promotion.promotedPlayerId] = promotedPlayer;
  }

  const clonedSubmissions: RoomState["submissions"] = {};
  for (const [roundKey, byPlayer] of Object.entries(sourceRoom.submissions ?? {})) {
    const roundNum = Number(roundKey);
    if (!Number.isFinite(roundNum) || !byPlayer || typeof byPlayer !== "object") continue;
    clonedSubmissions[roundNum] = { ...byPlayer };
  }

  const submittedIds = new Set<string>(sourceRoom.submittedPlayerIds ?? []);
  if (promotion.playerSubmissions && typeof promotion.playerSubmissions === "object") {
    const targetRound = sourceRoom.round;
    for (const [pid, rawSub] of Object.entries(promotion.playerSubmissions)) {
      if (!rawSub || typeof rawSub !== "object") continue;
      const subObj = rawSub as {
        playerId?: unknown;
        rawName?: unknown;
        normalizedName?: unknown;
        submittedAt?: unknown;
      };
      if (typeof subObj.rawName !== "string") continue;
      if (!clonedSubmissions[targetRound]) {
        clonedSubmissions[targetRound] = {};
      }
      clonedSubmissions[targetRound][pid] = {
        playerId: typeof subObj.playerId === "string" ? subObj.playerId : pid,
        rawName: subObj.rawName,
        normalizedName:
          typeof subObj.normalizedName === "string" ? subObj.normalizedName : subObj.rawName,
        submittedAt:
          typeof subObj.submittedAt === "number" && Number.isFinite(subObj.submittedAt)
            ? subObj.submittedAt
            : Date.now(),
      };
      submittedIds.add(pid);
    }
  }

  if (isLobbyPhase && formerHostIds.size > 0) {
    for (const formerHostId of formerHostIds) {
      submittedIds.delete(formerHostId);
    }
  }

  const hydratedRoom: RoomState = {
    ...sourceRoom,
    settings: {
      ...sourceRoom.settings,
      hostPlays: true,
    },
    players: clonedPlayers,
    spectators: clonedSpectators,
    submissions: clonedSubmissions,
    submittedPlayerIds: Array.from(submittedIds),
    version: (typeof sourceRoom.version === "number" ? sourceRoom.version : 0) + 1,
    updatedAt: Date.now(),
  };

  return {
    room: hydratedRoom,
    relayPlayerSenders,
    promotedNickname: promotedPlayer.nickname,
  };
}
