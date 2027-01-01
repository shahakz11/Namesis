import { t } from "@/i18n";
import type { HostPromotionPayload } from "@/network/protocol";
import {
  getFallbackAvatar,
  getOwnRecordValue,
  isReservedLocalPlayerId,
  isSafeIdentifier,
  isValidReconnectToken,
  type Player,
  type RoomState,
  type Spectator,
  type Team,
} from "@/types";

interface HydratedPromotedRoom {
  room: RoomState;
  relayPlayerSenders: Record<string, string>;
  playerReconnectTokens: Record<string, string>;
  promotedNickname: string;
}

export function hydratePromotedRoomState(
  promotion: HostPromotionPayload,
  fallbackRoom: RoomState | null,
): HydratedPromotedRoom | null {
  const sourceRoom = (promotion.baseRoom?.room as unknown as RoomState | undefined) ?? fallbackRoom;
  if (!sourceRoom) return null;

  const demotedPlayerId =
    typeof promotion.demotedPlayerId === "string" &&
    isSafeIdentifier(promotion.demotedPlayerId, 2, 64) &&
    !isReservedLocalPlayerId(promotion.demotedPlayerId) &&
    promotion.demotedPlayerId !== promotion.promotedPlayerId
      ? promotion.demotedPlayerId
      : undefined;
  const demotedReconnectToken =
    demotedPlayerId && isValidReconnectToken(promotion.demotedReconnectToken)
      ? promotion.demotedReconnectToken
      : undefined;
  const hasDemotionCredential = Boolean(demotedPlayerId && demotedReconnectToken);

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
  const formerHostKeyRemap = new Map<string, string>();
  let foundFormerHostPlayer = false;
  const clonedPlayers: Record<string, Player> = {};
  for (const [pid, player] of Object.entries(sourceRoom.players ?? {})) {
    if (!player) continue;
    const isFormerHost = Boolean(player.isHost) && pid !== promotion.promotedPlayerId;
    if (isFormerHost && !hasDemotionCredential && isLobbyPhase) {
      formerHostIds.add(pid);
      continue;
    }

    if (isFormerHost && hasDemotionCredential && demotedPlayerId) {
      foundFormerHostPlayer = true;
      const targetPid = isReservedLocalPlayerId(pid) ? demotedPlayerId : pid;
      if (targetPid !== pid) {
        formerHostKeyRemap.set(pid, targetPid);
      }
      delete relayPlayerSenders[pid];
      delete relayPlayerSenders[targetPid];
      clonedPlayers[targetPid] = {
        ...player,
        id: targetPid,
        isHost: false,
        connected: false,
        ready: false,
      };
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

  if (hasDemotionCredential && demotedPlayerId && !foundFormerHostPlayer) {
    delete relayPlayerSenders[demotedPlayerId];
    const existingSpectator = getOwnRecordValue(clonedSpectators, demotedPlayerId);
    if (existingSpectator) {
      existingSpectator.connected = false;
    } else {
      clonedSpectators[demotedPlayerId] = {
        id: demotedPlayerId,
        nickname: t("role.spectator"),
        connected: false,
        joinedAt: Date.now(),
      };
    }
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

  const remapId = (id: string): string => formerHostKeyRemap.get(id) ?? id;

  const clonedSubmissions: RoomState["submissions"] = {};
  for (const [roundKey, byPlayer] of Object.entries(sourceRoom.submissions ?? {})) {
    const roundNum = Number(roundKey);
    if (!Number.isFinite(roundNum) || !byPlayer || typeof byPlayer !== "object") continue;
    const mappedByPlayer: Record<string, (typeof byPlayer)[string]> = {};
    for (const [pid, sub] of Object.entries(byPlayer)) {
      if (!sub) continue;
      const mappedPid = remapId(pid);
      mappedByPlayer[mappedPid] = {
        ...sub,
        playerId: remapId(sub.playerId),
      };
    }
    clonedSubmissions[roundNum] = mappedByPlayer;
  }

  const submittedIds = new Set<string>(
    (sourceRoom.submittedPlayerIds ?? []).map((pid) => remapId(pid)),
  );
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
      const mappedPid = remapId(pid);
      const rawSubPlayerId = typeof subObj.playerId === "string" ? subObj.playerId : pid;
      clonedSubmissions[targetRound][mappedPid] = {
        playerId: remapId(rawSubPlayerId),
        rawName: subObj.rawName,
        normalizedName:
          typeof subObj.normalizedName === "string" ? subObj.normalizedName : subObj.rawName,
        submittedAt:
          typeof subObj.submittedAt === "number" && Number.isFinite(subObj.submittedAt)
            ? subObj.submittedAt
            : Date.now(),
      };
      submittedIds.add(mappedPid);
    }
  }

  if (isLobbyPhase && formerHostIds.size > 0) {
    for (const formerHostId of formerHostIds) {
      submittedIds.delete(formerHostId);
    }
  }

  let clonedTeams: Record<string, Team> | undefined;
  if (sourceRoom.teams && typeof sourceRoom.teams === "object") {
    clonedTeams = {};
    for (const [teamId, team] of Object.entries(sourceRoom.teams)) {
      if (!team) continue;
      clonedTeams[teamId] = { ...team };
    }
  }

  const clonedRoundResults: RoomState["roundResults"] = {};
  for (const [roundKey, results] of Object.entries(sourceRoom.roundResults ?? {})) {
    const roundNum = Number(roundKey);
    if (!Number.isFinite(roundNum) || !Array.isArray(results)) continue;
    clonedRoundResults[roundNum] = results.map((entry) => ({
      ...entry,
      playerId: remapId(entry.playerId),
    }));
  }

  const playerReconnectTokens: Record<string, string> =
    hasDemotionCredential && demotedPlayerId && demotedReconnectToken
      ? { [demotedPlayerId]: demotedReconnectToken }
      : {};

  const hydratedRoom: RoomState = {
    ...sourceRoom,
    settings: {
      ...sourceRoom.settings,
      hostPlays: true,
    },
    players: clonedPlayers,
    ...(clonedTeams ? { teams: clonedTeams } : {}),
    spectators: clonedSpectators,
    submissions: clonedSubmissions,
    submittedPlayerIds: Array.from(submittedIds),
    roundResults: clonedRoundResults,
    ...(sourceRoom.rarestOverall
      ? {
          rarestOverall: {
            ...sourceRoom.rarestOverall,
            playerId: remapId(sourceRoom.rarestOverall.playerId),
          },
        }
      : {}),
    ...(sourceRoom.mostCommonOverall
      ? {
          mostCommonOverall: {
            ...sourceRoom.mostCommonOverall,
            playerId: remapId(sourceRoom.mostCommonOverall.playerId),
          },
        }
      : {}),
    ...(sourceRoom.mostConsistentPlayer
      ? {
          mostConsistentPlayer: {
            ...sourceRoom.mostConsistentPlayer,
            playerId: remapId(sourceRoom.mostConsistentPlayer.playerId),
          },
        }
      : {}),
    version: (typeof sourceRoom.version === "number" ? sourceRoom.version : 0) + 1,
    updatedAt: Date.now(),
  };

  return {
    room: hydratedRoom,
    relayPlayerSenders,
    playerReconnectTokens,
    promotedNickname: promotedPlayer.nickname,
  };
}
