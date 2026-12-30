/**
 * Deferred host-transport callback bridge.
 *
 * Extracted from `src/ui/app.ts` so multiplayer host message/join/disconnect
 * plumbing is only loaded when hosting a networked room, keeping the initial
 * landing bundle below the 200 KiB raw / 70 KiB gzip regression budget.
 */

import { t } from "@/i18n";
import type { createHostTransport, HostTransport } from "@/network/hostTransport";
import {
  type AppRole,
  type AudioCue,
  getFallbackAvatar,
  getOwnRecordValue,
  isReservedLocalPlayerId,
  isSafeIdentifier,
  isValidAvatarColor,
  isValidAvatarEmoji,
  type JoinRejectReasonCode,
  MAX_PLAYERS_PER_ROOM,
  MAX_SPECTATORS_PER_ROOM,
  type PeerStatus,
  type Player,
  type ReactionEmoji,
  type RoomState,
  type Spectator,
  type UiLocale,
} from "@/types";

type RoomEngineModule = typeof import("@/engine/room");

export interface HostTransportBridgeContext {
  isDisposed: () => boolean;
  getRoom: () => RoomState | null;
  getRole: () => AppRole | null;
  isSoloSession: () => boolean;
  getPeerStatus: () => PeerStatus;
  setPeerStatus: (status: PeerStatus) => void;
  getHostHadConnectionDrop: () => boolean;
  setHostHadConnectionDrop: (dropped: boolean) => void;
  setLocalPlayerId: (id: string) => void;
  getHostBatchDepth: () => number;
  onBatchStart: () => void;
  onBatchEnd: () => void;
  isHostAlertStatus: (status: PeerStatus) => boolean;
  showToast: (message: string) => void;
  syncHeaderChrome: () => void;
  syncHostStatusBanner: () => void;
  patchLobby: (room: RoomState, peerStatus: PeerStatus) => void;
  patchActiveRoomView: () => void;
  hostPlayerIdFor: (code: string) => string;
  broadcastHostRoom: (options?: { immediateStorage?: boolean }) => void;
  localizeJoinRejectCode: (reasonCode: JoinRejectReasonCode, canSpectate: boolean) => string;
  isPlayerBlockedFromRoom: (playerId: string, nickname: string) => boolean;
  getRoomEngine: () => RoomEngineModule | null;
  getDefaultSpectatorNickname: () => string;
  getActiveUiLocale: () => UiLocale;
  playCue: (cue: AudioCue) => void;
  recordHostSubmission: (playerId: string, targetRound: number, guess: string) => void;
  dispatchHostReactionBurst: (playerId: string, emoji: ReactionEmoji) => void;
  syncHostAfterPlayerDeparture: () => void;
}

export function createAppHostTransportBridge(
  createTransport: typeof createHostTransport,
  ctx: HostTransportBridgeContext,
): HostTransport {
  return createTransport({
    onBatchStart: () => {
      ctx.onBatchStart();
    },
    onBatchEnd: () => {
      ctx.onBatchEnd();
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
      ctx.patchLobby(room, ctx.getPeerStatus());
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
      ctx.patchLobby(room, ctx.getPeerStatus());
    },
    onClientJoin: (playerId, nickname, isRejoin, avatar, asSpectator) => {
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
        const roomEngine = ctx.getRoomEngine();
        if (!roomEngine) return reject("ROOM_INACTIVE");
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
        const roomEngine = ctx.getRoomEngine();
        if (!roomEngine) return reject("ROOM_INACTIVE");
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

      const roomEngine = ctx.getRoomEngine();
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
        const assignedNickname = roomEngine.disambiguateNickname(
          nickname || ctx.getDefaultSpectatorNickname(),
          room.players,
          undefined,
          ctx.getActiveUiLocale(),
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

      const assignedNickname = roomEngine.disambiguateNickname(
        nickname,
        room.players,
        undefined,
        ctx.getActiveUiLocale(),
      );
      const midRound =
        room.phase === "countdown" || room.phase === "input" || room.phase === "finalizing";
      const fallbackAvatar = getFallbackAvatar(playerId);

      const player: Player = {
        id: playerId,
        nickname: assignedNickname,
        score: 0,
        isBot: false,
        isHost: false,
        avatarEmoji: isValidAvatarEmoji(avatar?.emoji) ? avatar.emoji : fallbackAvatar.emoji,
        avatarColor: isValidAvatarColor(avatar?.color) ? avatar.color : fallbackAvatar.color,
        connected: true,
        joinedMidRound: midRound,
        ready: false,
        streak: 0,
        validRounds: 0,
        firstPlaceCount: 0,
        bestRarityCount: null,
      };
      room.players[playerId] = player;
      ctx.playCue("join");
      ctx.broadcastHostRoom({ immediateStorage: true });
      ctx.patchActiveRoomView();

      return {
        accepted: true,
        role: "player",
        assignedNickname,
        room: roomEngine.sanitizeRoomForPeer(room, playerId),
      };
    },
    onClientUpdateAvatar: (playerId, avatarEmoji, avatarColor) => {
      const room = ctx.getRoom();
      if (!room || ctx.getRole() !== "host" || room.phase !== "lobby") return;
      if (isReservedLocalPlayerId(playerId)) return;
      if (getOwnRecordValue(room.spectators, playerId)) return;
      if (!isValidAvatarEmoji(avatarEmoji) || !isValidAvatarColor(avatarColor)) return;
      const target = getOwnRecordValue(room.players, playerId);
      if (!target || target.isHost || target.isBot) return;
      if (target.avatarEmoji === avatarEmoji && target.avatarColor === avatarColor) return;
      target.avatarEmoji = avatarEmoji;
      target.avatarColor = avatarColor;
      ctx.broadcastHostRoom();
      ctx.patchActiveRoomView();
    },
    onClientUpdateNickname: (playerId, nextNickname) => {
      const room = ctx.getRoom();
      if (!room || ctx.getRole() !== "host" || room.phase !== "lobby") return;
      if (isReservedLocalPlayerId(playerId)) return;
      if (getOwnRecordValue(room.spectators, playerId)) return;
      const trimmed = nextNickname.trim().slice(0, 18);
      if (trimmed.length < 2) return;
      const target = getOwnRecordValue(room.players, playerId);
      if (!target || target.isHost || target.isBot) return;
      const roomEngine = ctx.getRoomEngine();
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
    onClientSetReady: (playerId, ready) => {
      const room = ctx.getRoom();
      if (!room || ctx.getRole() !== "host" || room.phase !== "lobby") return;
      if (isReservedLocalPlayerId(playerId)) return;
      if (getOwnRecordValue(room.spectators, playerId)) return;
      const target = getOwnRecordValue(room.players, playerId);
      if (!target || target.isHost || target.isBot || !target.connected) return;
      if (Boolean(target.ready) === ready) return;
      target.ready = ready;
      ctx.broadcastHostRoom();
      ctx.patchActiveRoomView();
    },
    onClientClaimSeat: (playerId, requestedNickname, avatar) => {
      const rejectClaim = (reasonCode: JoinRejectReasonCode) => ({
        accepted: false as const,
        reasonCode,
        reason: ctx.localizeJoinRejectCode(reasonCode, false),
      });
      const room = ctx.getRoom();
      if (!room || ctx.getRole() !== "host") return rejectClaim("ROOM_INACTIVE");
      const roomEngine = ctx.getRoomEngine();
      if (!roomEngine) return rejectClaim("ROOM_INACTIVE");
      if (!isSafeIdentifier(playerId, 2, 64)) return rejectClaim("INVALID_PLAYER_ID");
      if (isReservedLocalPlayerId(playerId)) return rejectClaim("RESERVED_PLAYER_ID");
      if (room.phase !== "lobby") return rejectClaim("CLAIM_SEAT_LOBBY_ONLY");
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

      const assignedNickname = roomEngine.disambiguateNickname(
        desiredNickname,
        room.players,
        undefined,
        ctx.getActiveUiLocale(),
      );
      const fallbackAvatar = getFallbackAvatar(playerId);
      if (room.spectators) {
        delete room.spectators[playerId];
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
        ready: false,
        joinedMidRound: false,
        streak: 0,
        validRounds: 0,
        firstPlaceCount: 0,
        bestRarityCount: null,
      };
      room.players[playerId] = player;
      ctx.playCue("join");
      ctx.broadcastHostRoom({ immediateStorage: true });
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
  });
}
