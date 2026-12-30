/**
 * Deferred host transport callback wiring extracted from `src/ui/app.ts` so the
 * initial landing bundle stays lean and multiplayer host wire handlers are
 * loaded on demand alongside `hostTransport`.
 */

import { t } from "@/i18n";
import type { HostTransport } from "@/network/hostTransport";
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
import { roomEngineLoader } from "./lazyModules";
import type { LobbyView } from "./screens/lobby";

export interface AppHostTransportContext {
  getDisposed: () => boolean;
  getRoom: () => RoomState | null;
  getRole: () => AppRole;
  getIsSoloSession: () => boolean;
  getHostBatchDepth: () => number;
  setHostBatchDepth: (depth: number) => void;
  getHostBatchPending: () => {
    immediateStorage: boolean;
    scheduledStorage: boolean;
    viewPatch: boolean;
  };
  resetHostBatchPending: () => void;
  getPeerStatus: () => PeerStatus;
  setPeerStatus: (status: PeerStatus) => void;
  getHostHadConnectionDrop: () => boolean;
  setHostHadConnectionDrop: (dropped: boolean) => void;
  setLocalPlayerId: (id: string) => void;
  getMountedLobby: () => LobbyView | undefined;
  persistHostSessionNow: () => void;
  scheduleHostStorageSave: () => void;
  applyActiveRoomViewPatch: () => void;
  isHostAlertStatus: (status: PeerStatus) => boolean;
  showToast: (message: string) => void;
  syncHeaderChrome: () => void;
  syncHostStatusBanner: () => void;
  hostPlayerIdFor: (code: string) => string;
  broadcastHostRoom: (opts?: { immediateStorage?: boolean }) => void;
  localizeJoinRejectCode: (reasonCode: JoinRejectReasonCode, canSpectate: boolean) => string;
  patchActiveRoomView: () => void;
  isPlayerBlockedFromRoom: (playerId: string, nickname: string) => boolean;
  getDefaultSpectatorNickname: () => string;
  getActiveUiLocale: () => UiLocale;
  playCue: (cue: AudioCue) => void;
  recordHostSubmission: (playerId: string, targetRound: number, guess: string) => void;
  dispatchHostReactionBurst: (playerId: string, emoji: ReactionEmoji) => void;
  syncHostAfterPlayerDeparture: () => void;
}

export function createAppHostTransport(
  createTransport: typeof import("@/network/hostTransport").createHostTransport,
  ctx: AppHostTransportContext,
): HostTransport {
  return createTransport({
    onBatchStart: () => {
      ctx.setHostBatchDepth(ctx.getHostBatchDepth() + 1);
    },
    onBatchEnd: () => {
      const currentDepth = ctx.getHostBatchDepth();
      if (currentDepth <= 0) return;
      const nextDepth = currentDepth - 1;
      ctx.setHostBatchDepth(nextDepth);
      if (nextDepth > 0) return;

      const { immediateStorage, scheduledStorage, viewPatch } = ctx.getHostBatchPending();
      ctx.resetHostBatchPending();

      if (ctx.getDisposed() || !ctx.getRoom() || ctx.getRole() !== "host") return;

      if (!ctx.getIsSoloSession()) {
        if (immediateStorage) {
          ctx.persistHostSessionNow();
        } else if (scheduledStorage) {
          ctx.scheduleHostStorageSave();
        }
      }

      if (viewPatch) {
        ctx.applyActiveRoomViewPatch();
      }
    },
    onPeerStatusChange: (status, activeCode) => {
      const room = ctx.getRoom();
      if (ctx.getDisposed() || !room || ctx.getRole() !== "host") return;
      const wasDropped = ctx.getHostHadConnectionDrop();
      ctx.setPeerStatus(status);
      if (ctx.isHostAlertStatus(status)) {
        ctx.setHostHadConnectionDrop(true);
      } else if (status === "ready" && wasDropped) {
        ctx.setHostHadConnectionDrop(false);
        if (!ctx.getIsSoloSession()) {
          ctx.showToast(t("app.reconnected"));
        }
      }
      if (activeCode && room.code !== activeCode) {
        room.code = activeCode;
        ctx.syncHeaderChrome();
      } else {
        ctx.syncHostStatusBanner();
      }
      ctx.getMountedLobby()?.patch(room, ctx.getPeerStatus());
    },
    onRoomCodeChanged: (newCode) => {
      const room = ctx.getRoom();
      if (ctx.getDisposed() || !room || ctx.getRole() !== "host") return;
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
      ctx.getMountedLobby()?.patch(room, ctx.getPeerStatus());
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
        const roomEngine = roomEngineLoader.get();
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
        const roomEngine = roomEngineLoader.get();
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
      const roomEngine = roomEngineLoader.get();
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
