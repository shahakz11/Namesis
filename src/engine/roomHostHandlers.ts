/**
 * Host-side room event handlers for remote client join/rejoin, avatar/nickname/ready
 * updates, spectator seat claims, submissions, reactions, and departures.
 *
 * Kept in the deferred room-engine chunk so the initial landing bundle stays lean.
 */

import type {
  JoinRejectReasonCode,
  NameHighlightRecord,
  Player,
  PlayerAvatar,
  ReactionEmoji,
  RoomState,
  RoundResult,
  SanitizedRoomState,
  Spectator,
  UiLocale,
} from "@/types";
import {
  getFallbackAvatar,
  getOwnRecordValue,
  isReservedLocalPlayerId,
  isSafeIdentifier,
  isValidAvatarColor,
  isValidAvatarEmoji,
  MAX_PLAYERS_PER_ROOM,
  MAX_SPECTATORS_PER_ROOM,
} from "@/types";
import { disambiguateNickname, getConnectedSpectatorCount, sanitizeRoomForPeer } from "./room";

export interface HostRoomEventContext {
  getRoom: () => RoomState | null;
  isHost: () => boolean;
  getActiveUiLocale: () => UiLocale;
  getDefaultSpectatorNickname: () => string;
  localizeJoinRejectCode: (reasonCode: JoinRejectReasonCode, canSpectate: boolean) => string;
  isPlayerBlockedFromRoom: (playerId: string, nickname: string) => boolean;
  isInHostBatch: () => boolean;
  broadcastHostRoom: (opts?: { immediateStorage?: boolean }) => void;
  syncHeaderChrome: () => void;
  patchActiveRoomView: () => void;
  playJoinCue: () => void;
  recordHostSubmission: (playerId: string, targetRound: number, guess: string) => void;
  dispatchHostReactionBurst: (playerId: string, emoji: ReactionEmoji) => void;
  syncHostAfterPlayerDeparture: () => void;
}

export interface HostRoomEventHandlers {
  onClientJoin: (
    playerId: string,
    nickname: string,
    isRejoin: boolean,
    avatar?: Partial<PlayerAvatar>,
    asSpectator?: boolean,
  ) =>
    | {
        accepted: true;
        role: "player" | "spectator";
        assignedNickname: string;
        room: SanitizedRoomState;
      }
    | {
        accepted: false;
        reasonCode: JoinRejectReasonCode;
        reason: string;
        canSpectate?: boolean;
        spectatorCount?: number;
      };
  onClientUpdateAvatar: (playerId: string, avatarEmoji: string, avatarColor: string) => void;
  onClientUpdateNickname: (playerId: string, nextNickname: string) => void;
  onClientSetReady: (playerId: string, ready: boolean) => void;
  onClientClaimSeat: (
    playerId: string,
    requestedNickname?: string,
    avatar?: Partial<PlayerAvatar>,
  ) =>
    | {
        accepted: true;
        role: "player";
        assignedNickname: string;
        room: SanitizedRoomState;
      }
    | {
        accepted: false;
        reasonCode: JoinRejectReasonCode;
        reason: string;
      };
  onClientSubmit: (playerId: string, targetRound: number, guess: string) => void;
  onClientReaction: (playerId: string, emoji: ReactionEmoji) => void;
  onClientLeave: (playerId: string) => void;
  onPeerDisconnected: (playerId: string) => void;
}

export function createHostRoomEventHandlers(ctx: HostRoomEventContext): HostRoomEventHandlers {
  return {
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
      if (!room || !ctx.isHost()) return reject("ROOM_INACTIVE");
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
        return {
          accepted: true,
          role: "player",
          assignedNickname: existing.nickname,
          room: sanitizeRoomForPeer(room, playerId),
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
        if (!ctx.isInHostBatch()) {
          ctx.syncHeaderChrome();
        }
        ctx.patchActiveRoomView();
        return {
          accepted: true,
          role: "spectator",
          assignedNickname: existingSpectator.nickname,
          room: sanitizeRoomForPeer(room, playerId),
        };
      }

      // 3. Enforce kick blocklist for both players and spectators
      if (ctx.isPlayerBlockedFromRoom(playerId, nickname)) {
        return reject("PLAYER_BLOCKED", { canSpectate: false });
      }

      const allowSpectators = room.settings.allowSpectators !== false;
      const totalSpectators = Object.keys(room.spectators).length;
      const connectedSpectators = getConnectedSpectatorCount(room);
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
        const assignedNickname = disambiguateNickname(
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
        if (!ctx.isInHostBatch()) {
          ctx.syncHeaderChrome();
        }
        ctx.patchActiveRoomView();
        return {
          accepted: true,
          role: "spectator",
          assignedNickname,
          room: sanitizeRoomForPeer(room, playerId),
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

      const assignedNickname = disambiguateNickname(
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
      ctx.playJoinCue();
      ctx.broadcastHostRoom({ immediateStorage: true });
      ctx.patchActiveRoomView();

      return {
        accepted: true,
        role: "player",
        assignedNickname,
        room: sanitizeRoomForPeer(room, playerId),
      };
    },

    onClientUpdateAvatar: (playerId, avatarEmoji, avatarColor) => {
      const room = ctx.getRoom();
      if (!room || !ctx.isHost() || room.phase !== "lobby") return;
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
      if (!room || !ctx.isHost() || room.phase !== "lobby") return;
      if (isReservedLocalPlayerId(playerId)) return;
      if (getOwnRecordValue(room.spectators, playerId)) return;
      const trimmed = nextNickname.trim().slice(0, 18);
      if (trimmed.length < 2) return;
      const target = getOwnRecordValue(room.players, playerId);
      if (!target || target.isHost || target.isBot) return;
      const resolved = disambiguateNickname(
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
      if (!room || !ctx.isHost() || room.phase !== "lobby") return;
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
      if (!room || !ctx.isHost()) return rejectClaim("ROOM_INACTIVE");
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

      const assignedNickname = disambiguateNickname(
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
      ctx.playJoinCue();
      ctx.broadcastHostRoom({ immediateStorage: true });
      if (!ctx.isInHostBatch()) {
        ctx.syncHeaderChrome();
      }
      ctx.patchActiveRoomView();
      return {
        accepted: true,
        role: "player",
        assignedNickname,
        room: sanitizeRoomForPeer(room, playerId),
      };
    },

    onClientSubmit: (playerId, targetRound, guess) => {
      const room = ctx.getRoom();
      if (!room || !ctx.isHost()) return;
      if (isReservedLocalPlayerId(playerId)) return;
      if (getOwnRecordValue(room.spectators, playerId)) return;
      const sender = getOwnRecordValue(room.players, playerId);
      if (!sender || sender.isHost || sender.isBot) return;
      ctx.recordHostSubmission(playerId, targetRound, guess);
    },

    onClientReaction: (playerId, emoji) => {
      const room = ctx.getRoom();
      if (!room || !ctx.isHost()) return;
      if (isReservedLocalPlayerId(playerId)) return;
      ctx.dispatchHostReactionBurst(playerId, emoji);
    },

    onClientLeave: (playerId) => {
      const room = ctx.getRoom();
      if (!room || !ctx.isHost()) return;
      if (isReservedLocalPlayerId(playerId)) return;
      if (room.spectators && getOwnRecordValue(room.spectators, playerId)) {
        delete room.spectators[playerId];
        ctx.broadcastHostRoom();
        if (!ctx.isInHostBatch()) {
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
      if (!room || !ctx.isHost()) return;
      if (isReservedLocalPlayerId(playerId)) return;
      const spec = getOwnRecordValue(room.spectators, playerId);
      if (spec) {
        spec.connected = false;
        ctx.broadcastHostRoom();
        if (!ctx.isInHostBatch()) {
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
}

function createNameHighlightRecord(res: RoundResult, round: number): NameHighlightRecord {
  return {
    name: res.canonicalName || res.submittedName,
    count: res.count,
    playerId: res.playerId,
    nickname: res.nickname,
    round,
  };
}

function updateMostCommonHighlight(
  targetRoom: RoomState,
  res: RoundResult,
  targetRound: number,
): void {
  if (
    res.count > 0 &&
    (!targetRoom.mostCommonOverall || res.count > targetRoom.mostCommonOverall.count)
  ) {
    targetRoom.mostCommonOverall = createNameHighlightRecord(res, targetRound);
  }
}

export function findPlayerRarestValidName(
  targetRoom: RoomState,
  playerId: string | null,
): { name: string; count: number } | null {
  if (!playerId) return null;
  let best: { name: string; count: number } | null = null;
  for (const roundEntries of Object.values(targetRoom.roundResults)) {
    for (const res of roundEntries) {
      if (res.playerId !== playerId || res.status !== "valid" || res.count <= 0) {
        continue;
      }
      const name = (res.canonicalName || res.submittedName).trim();
      if (!name) continue;
      if (!best || res.count < best.count) {
        best = { name, count: res.count };
      }
    }
  }
  return best;
}

export function applyRoundResultsToRoom(
  targetRoom: RoomState,
  targetRound: number,
  results: readonly RoundResult[],
  computeMostConsistent?: (room: RoomState) => RoomState["mostConsistentPlayer"],
): void {
  targetRoom.roundResults[targetRound] = [...results];

  const duplicateGroups = new Set<string>();
  for (const res of results) {
    const player = getOwnRecordValue(targetRoom.players, res.playerId);
    if (!player) continue;

    player.score += res.points;

    if (res.status === "valid") {
      player.validRounds += 1;
      if (res.rank === 1) {
        player.streak += 1;
        player.firstPlaceCount += 1;
      } else {
        player.streak = 0;
      }
      if (res.count > 0) {
        player.bestRarityCount =
          player.bestRarityCount === null ? res.count : Math.min(player.bestRarityCount, res.count);

        if (!targetRoom.rarestOverall || res.count < targetRoom.rarestOverall.count) {
          targetRoom.rarestOverall = createNameHighlightRecord(res, targetRound);
        }
        updateMostCommonHighlight(targetRoom, res, targetRound);
      }
    } else {
      player.streak = 0;
      if (res.status === "duplicate") {
        duplicateGroups.add(res.canonicalName || res.submittedName);
        updateMostCommonHighlight(targetRoom, res, targetRound);
      }
    }
  }

  targetRoom.totalDuplicateCollisions += duplicateGroups.size;
  if (computeMostConsistent) {
    targetRoom.mostConsistentPlayer = computeMostConsistent(targetRoom);
  }
}
