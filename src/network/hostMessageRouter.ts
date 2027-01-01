import type {
  AppRole,
  AvatarColor,
  AvatarEmoji,
  ClientToHostMessage,
  HostErrorCode,
  HostToClientMessage,
  JoinRejectReasonCode,
  PlayerAvatar,
  ReactionEmoji,
  RoomState,
  SanitizedRoomState,
  UiLocale,
} from "@/types";
import {
  getOwnRecordValue,
  isReservedLocalPlayerId,
  isValidReconnectToken,
  MAX_PLAYERS_PER_ROOM,
  MAX_SPECTATORS_PER_ROOM,
} from "@/types";
import { INVALID_REJOIN_REASON } from "./protocol";

const MAX_TOTAL_BOUND_PEERS = MAX_PLAYERS_PER_ROOM + MAX_SPECTATORS_PER_ROOM;
const CLAIMABLE_SEAT_PHASES = new Set<RoomState["phase"]>(["lobby", "input", "results", "podium"]);

interface JoinDecision {
  accepted: boolean;
  role?: Exclude<AppRole, "host">;
  canSpectate?: boolean;
  spectatorCount?: number;
  assignedNickname?: string;
  reasonCode?: JoinRejectReasonCode;
  reason?: string;
  room?: SanitizedRoomState;
}

export interface HostMessageTransportContext {
  sendReply(reply: HostToClientMessage): void;
  getBoundPlayerId(): string | undefined;
  isHijackingPlayer(playerId: string): boolean;
  bindPlayer(playerId: string): void;
  afterJoinAccepted?(): void;
  unbindLeavingPlayer(playerId: string): void;
  afterLeave?(): void;
  onJoinRejected?(): void;
}

export interface HostMessageRouterCallbacks {
  onClientJoin: (
    playerId: string,
    nickname: string,
    isRejoin: boolean,
    avatar?: Partial<PlayerAvatar>,
    asSpectator?: boolean,
    locale?: UiLocale,
  ) => JoinDecision;
  onClientUpdateAvatar?: (
    playerId: string,
    avatarEmoji: AvatarEmoji,
    avatarColor: AvatarColor,
  ) => void;
  onClientUpdateNickname?: (playerId: string, nickname: string) => void;
  onClientRerollNickname?: (playerId: string, locale?: UiLocale) => void;
  onClientSetReady?: (playerId: string, ready: boolean) => void;
  onClientClaimSeat?: (
    playerId: string,
    nickname?: string,
    avatar?: Partial<PlayerAvatar>,
    locale?: UiLocale,
  ) => JoinDecision;
  onClientSubmit: (playerId: string, round: number, guess: string) => void;
  onClientReturnFromAfk?: (playerId: string) => void;
  onClientReaction?: (playerId: string, emoji: ReactionEmoji) => void;
  onClientAssignTeam?: (playerId: string, targetPlayerId: string, teamId: string) => void;
  onClientRenameTeam?: (playerId: string, teamId: string, name: string) => void;
  onClientAutoBalanceTeams?: (playerId: string) => void;
  onClientLeave: (playerId: string) => void;
}

export interface HostMessageRouterOptions {
  avatarUpdateThrottleMs?: number;
  nicknameUpdateThrottleMs?: number;
  reactionMinIntervalMs?: number;
  reactionWindowMs?: number;
  reactionMaxPerWindow?: number;
}

interface HostMessageRouterDeps extends HostMessageRouterOptions {
  callbacks: HostMessageRouterCallbacks;
  getLatestRoom: () => RoomState | null;
  getActiveBoundPlayerIds: () => Iterable<string>;
}

function generateReconnectToken(): string {
  const bytes = new Uint8Array(32); // 256 bits of entropy
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    throw new Error("Secure random generator unavailable");
  }
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

function constantTimeEquals(a: string, b: string): boolean {
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i += 1) {
    const codeA = i < a.length ? a.charCodeAt(i) : 0;
    const codeB = i < b.length ? b.charCodeAt(i) : 0;
    diff |= codeA ^ codeB;
  }
  return diff === 0;
}

export function createHostMessageRouter(deps: HostMessageRouterDeps) {
  const avatarUpdateThrottleMs = deps.avatarUpdateThrottleMs ?? 250;
  const nicknameUpdateThrottleMs = deps.nicknameUpdateThrottleMs ?? 250;
  const reactionMinIntervalMs = deps.reactionMinIntervalMs ?? 700;
  const reactionWindowMs = deps.reactionWindowMs ?? 10_000;
  const reactionMaxPerWindow = deps.reactionMaxPerWindow ?? 6;
  const playerReconnectTokens = new Map<string, string>();
  const boundRoles = new Map<string, Exclude<AppRole, "host">>();
  const lastAvatarUpdateAt = new Map<string, number>();
  const reactionTimestampsByPlayer = new Map<string, number[]>();
  const lastNicknameUpdateAt = new Map<string, number>();

  function getBoundCounts(): { players: number; spectators: number; total: number } {
    const activeIds = new Set<string>(deps.getActiveBoundPlayerIds());
    let players = 0;
    let spectators = 0;
    for (const id of activeIds) {
      if (boundRoles.get(id) === "spectator") {
        spectators += 1;
      } else {
        players += 1;
      }
    }
    return { players, spectators, total: activeIds.size };
  }

  function handleMessage(msg: ClientToHostMessage, transport: HostMessageTransportContext): void {
    const latestRoom = deps.getLatestRoom();

    const requireBoundPlayer = (
      claimedPlayerId: string,
      unauthorizedMessage = "Unauthenticated connection",
    ): string | null => {
      const boundId = transport.getBoundPlayerId();
      if (!boundId) {
        transport.sendReply({
          type: "ERROR",
          code: "UNAUTHORIZED" satisfies HostErrorCode,
          message: unauthorizedMessage,
        });
        return null;
      }
      if (claimedPlayerId !== boundId) {
        transport.sendReply({
          type: "ERROR",
          code: "FORBIDDEN" satisfies HostErrorCode,
          message: "Player ID mismatch",
        });
        return null;
      }
      const boundPlayer = latestRoom?.players[boundId];
      if (isReservedLocalPlayerId(boundId) || boundPlayer?.isHost || boundPlayer?.isBot) {
        transport.sendReply({
          type: "ERROR",
          code: "FORBIDDEN" satisfies HostErrorCode,
          message: "Player ID is reserved for host or bot",
        });
        return null;
      }
      return boundId;
    };

    switch (msg.type) {
      case "JOIN":
      case "REJOIN": {
        const existingBound = transport.getBoundPlayerId();
        if (existingBound && existingBound !== msg.playerId) {
          transport.sendReply({
            type: "ERROR",
            code: "ALREADY_BOUND" satisfies HostErrorCode,
            message: "Connection is already bound to another player",
          });
          return;
        }

        const effectivePlayerId = msg.playerId;
        const isRejoin = msg.type === "REJOIN";
        const existingLocalSeat = latestRoom?.players[effectivePlayerId];

        const rejectJoin = (
          reason?: string,
          reasonCode?: JoinRejectReasonCode,
          canSpectate?: boolean,
          spectatorCount?: number,
        ): void => {
          const ackMsg: Extract<HostToClientMessage, { type: "JOIN_ACK" }> = {
            type: "JOIN_ACK",
            playerId: effectivePlayerId,
            accepted: false,
            reason,
          };
          if (reasonCode !== undefined) ackMsg.reasonCode = reasonCode;
          if (canSpectate !== undefined) ackMsg.canSpectate = canSpectate;
          if (spectatorCount !== undefined) ackMsg.spectatorCount = spectatorCount;
          transport.sendReply(ackMsg);
          transport.onJoinRejected?.();
        };

        if (
          isReservedLocalPlayerId(effectivePlayerId) ||
          existingLocalSeat?.isHost ||
          existingLocalSeat?.isBot
        ) {
          rejectJoin("Player ID is reserved for host or bot", "RESERVED_PLAYER_ID");
          return;
        }

        if (isRejoin) {
          const expectedToken = playerReconnectTokens.get(effectivePlayerId);
          const sameBoundSenderWithoutToken = !expectedToken && existingBound === effectivePlayerId;
          if (
            !sameBoundSenderWithoutToken &&
            (!expectedToken ||
              typeof msg.reconnectToken !== "string" ||
              !constantTimeEquals(expectedToken, msg.reconnectToken))
          ) {
            rejectJoin(INVALID_REJOIN_REASON, "INVALID_REJOIN");
            return;
          }
        } else {
          const reclaimingExistingSeat =
            existingBound !== effectivePlayerId &&
            (playerReconnectTokens.has(effectivePlayerId) ||
              Boolean(getOwnRecordValue(latestRoom?.players, effectivePlayerId)) ||
              Boolean(getOwnRecordValue(latestRoom?.spectators, effectivePlayerId)));

          if (transport.isHijackingPlayer(effectivePlayerId) || reclaimingExistingSeat) {
            rejectJoin("A player with this ID is already connected", "DUPLICATE_PLAYER_ID");
            return;
          }

          const boundCounts = getBoundCounts();
          if (existingBound !== effectivePlayerId && boundCounts.total >= MAX_TOTAL_BOUND_PEERS) {
            rejectJoin(`Room is full (max ${MAX_PLAYERS_PER_ROOM} players)`, "ROOM_FULL", false);
            return;
          }
          if (
            msg.asSpectator === true &&
            existingBound !== effectivePlayerId &&
            boundCounts.spectators >= MAX_SPECTATORS_PER_ROOM
          ) {
            rejectJoin(
              `Spectator capacity is full (max ${MAX_SPECTATORS_PER_ROOM} spectators)`,
              "SPECTATORS_FULL",
              false,
              boundCounts.spectators,
            );
            return;
          }
          if (
            msg.asSpectator !== true &&
            existingBound !== effectivePlayerId &&
            boundCounts.players >= MAX_PLAYERS_PER_ROOM
          ) {
            const canSpectate =
              (latestRoom?.settings.allowSpectators ?? true) &&
              boundCounts.spectators < MAX_SPECTATORS_PER_ROOM &&
              boundCounts.total < MAX_TOTAL_BOUND_PEERS;
            rejectJoin(
              `Room is full (max ${MAX_PLAYERS_PER_ROOM} players)`,
              "ROOM_FULL",
              canSpectate,
              boundCounts.spectators,
            );
            return;
          }
        }

        const avatarPayload: Partial<PlayerAvatar> | undefined =
          msg.avatarEmoji !== undefined || msg.avatarColor !== undefined
            ? { emoji: msg.avatarEmoji, color: msg.avatarColor }
            : undefined;
        const asSpectator = msg.asSpectator === true;
        const locale = msg.locale;
        const decision =
          locale !== undefined
            ? deps.callbacks.onClientJoin(
                effectivePlayerId,
                msg.nickname ?? "",
                isRejoin,
                avatarPayload,
                asSpectator ? true : undefined,
                locale,
              )
            : asSpectator
              ? deps.callbacks.onClientJoin(
                  effectivePlayerId,
                  msg.nickname ?? "",
                  isRejoin,
                  avatarPayload,
                  true,
                )
              : avatarPayload
                ? deps.callbacks.onClientJoin(
                    effectivePlayerId,
                    msg.nickname ?? "",
                    isRejoin,
                    avatarPayload,
                  )
                : deps.callbacks.onClientJoin(effectivePlayerId, msg.nickname ?? "", isRejoin);

        if (!decision.accepted) {
          rejectJoin(
            decision.reason,
            decision.reasonCode,
            decision.canSpectate,
            decision.spectatorCount,
          );
          return;
        }

        const resolvedRole: Exclude<AppRole, "host"> =
          decision.role ?? (asSpectator ? "spectator" : "player");
        if (!isRejoin && existingBound !== effectivePlayerId) {
          const boundCounts = getBoundCounts();
          if (resolvedRole === "spectator") {
            if (
              boundCounts.spectators >= MAX_SPECTATORS_PER_ROOM ||
              boundCounts.total >= MAX_TOTAL_BOUND_PEERS
            ) {
              rejectJoin(
                `Spectator capacity is full (max ${MAX_SPECTATORS_PER_ROOM} spectators)`,
                "SPECTATORS_FULL",
                false,
                boundCounts.spectators,
              );
              return;
            }
          } else if (boundCounts.players >= MAX_PLAYERS_PER_ROOM) {
            rejectJoin(`Room is full (max ${MAX_PLAYERS_PER_ROOM} players)`, "ROOM_FULL");
            return;
          }
        }
        boundRoles.set(effectivePlayerId, resolvedRole);

        let reconnectToken = playerReconnectTokens.get(effectivePlayerId);
        if (!reconnectToken) {
          reconnectToken = generateReconnectToken();
          playerReconnectTokens.set(effectivePlayerId, reconnectToken);
        }

        transport.bindPlayer(effectivePlayerId);

        transport.sendReply({
          type: "JOIN_ACK",
          playerId: effectivePlayerId,
          accepted: true,
          role: resolvedRole,
          assignedNickname: decision.assignedNickname,
          reconnectToken,
          room: decision.room,
        });

        transport.afterJoinAccepted?.();
        return;
      }

      case "UPDATE_AVATAR": {
        const boundId = requireBoundPlayer(msg.playerId, "Join the room before updating avatar");
        if (!boundId) return;
        if (boundRoles.get(boundId) === "spectator") return;
        if (latestRoom && latestRoom.phase !== "lobby") {
          transport.sendReply({
            type: "ERROR",
            code: "AVATAR_LOBBY_ONLY" satisfies HostErrorCode,
            message: "Avatar can only be changed in the lobby",
          });
          return;
        }
        const now = Date.now();
        const lastAt = lastAvatarUpdateAt.get(boundId) ?? 0;
        if (avatarUpdateThrottleMs > 0 && now - lastAt < avatarUpdateThrottleMs) {
          return;
        }
        lastAvatarUpdateAt.set(boundId, now);
        deps.callbacks.onClientUpdateAvatar?.(boundId, msg.avatarEmoji, msg.avatarColor);
        return;
      }

      case "UPDATE_NICKNAME": {
        const boundId = requireBoundPlayer(msg.playerId, "Join the room before updating nickname");
        if (!boundId) return;
        if (boundRoles.get(boundId) === "spectator") return;
        if (latestRoom && latestRoom.phase !== "lobby") {
          transport.sendReply({
            type: "ERROR",
            code: "NICKNAME_LOBBY_ONLY" satisfies HostErrorCode,
            message: "Nickname can only be changed in the lobby",
          });
          return;
        }
        if (latestRoom?.settings.friendlyNicknames === true) {
          transport.sendReply({
            type: "ERROR",
            code: "FRIENDLY_NICKNAMES_ENFORCED" satisfies HostErrorCode,
            message: "Custom nicknames are disabled while Friendly Nicknames mode is active",
          });
          return;
        }
        const currentPlayer = getOwnRecordValue(latestRoom?.players, boundId);
        if (currentPlayer?.nicknameLockedByHost === true) {
          transport.sendReply({
            type: "ERROR",
            code: "NICKNAME_LOCKED_BY_HOST" satisfies HostErrorCode,
            message: "Your nickname was locked by the host",
          });
          return;
        }
        const now = Date.now();
        const lastAt = lastNicknameUpdateAt.get(boundId) ?? 0;
        if (nicknameUpdateThrottleMs > 0 && now - lastAt < nicknameUpdateThrottleMs) {
          return;
        }
        lastNicknameUpdateAt.set(boundId, now);
        deps.callbacks.onClientUpdateNickname?.(boundId, msg.nickname);
        return;
      }

      case "REROLL_NICKNAME": {
        const boundId = requireBoundPlayer(msg.playerId, "Join the room before rerolling nickname");
        if (!boundId) return;
        if (boundRoles.get(boundId) === "spectator") return;
        if (latestRoom && latestRoom.phase !== "lobby") {
          transport.sendReply({
            type: "ERROR",
            code: "NICKNAME_LOBBY_ONLY" satisfies HostErrorCode,
            message: "Nickname can only be changed in the lobby",
          });
          return;
        }
        if (latestRoom && latestRoom.settings.friendlyNicknames !== true) {
          transport.sendReply({
            type: "ERROR",
            code: "FRIENDLY_NICKNAMES_INACTIVE" satisfies HostErrorCode,
            message: "Nickname reroll is only available while Friendly Nicknames mode is active",
          });
          return;
        }
        const currentPlayer = getOwnRecordValue(latestRoom?.players, boundId);
        if (
          currentPlayer &&
          typeof currentPlayer.nicknameRerollsRemaining === "number" &&
          currentPlayer.nicknameRerollsRemaining <= 0
        ) {
          transport.sendReply({
            type: "ERROR",
            code: "NICKNAME_REROLLS_EXHAUSTED" satisfies HostErrorCode,
            message: "No nickname rerolls remaining",
          });
          return;
        }
        const now = Date.now();
        const lastAt = lastNicknameUpdateAt.get(boundId) ?? 0;
        if (nicknameUpdateThrottleMs > 0 && now - lastAt < nicknameUpdateThrottleMs) {
          return;
        }
        lastNicknameUpdateAt.set(boundId, now);
        if (msg.locale !== undefined) {
          deps.callbacks.onClientRerollNickname?.(boundId, msg.locale);
        } else {
          deps.callbacks.onClientRerollNickname?.(boundId);
        }
        return;
      }

      case "SET_READY": {
        const boundId = requireBoundPlayer(msg.playerId, "Join the room before setting ready");
        if (!boundId) return;
        if (boundRoles.get(boundId) === "spectator") return;
        if (latestRoom && latestRoom.phase !== "lobby" && latestRoom.phase !== "podium") {
          transport.sendReply({
            type: "ERROR",
            code: "READY_LOBBY_ONLY" satisfies HostErrorCode,
            message: "Ready status can only be changed in the lobby or on the podium",
          });
          return;
        }
        deps.callbacks.onClientSetReady?.(boundId, msg.ready);
        return;
      }

      case "CLAIM_SEAT": {
        const boundId = requireBoundPlayer(msg.playerId, "Join the room before claiming a seat");
        if (!boundId) return;
        if (boundRoles.get(boundId) !== "spectator") {
          transport.sendReply({
            type: "ERROR",
            code: "INVALID_ROLE" satisfies HostErrorCode,
            message: "Only spectators can claim an open seat",
          });
          return;
        }
        if (latestRoom && !CLAIMABLE_SEAT_PHASES.has(latestRoom.phase)) {
          transport.sendReply({
            type: "ERROR",
            code: "CLAIM_SEAT_REJECTED" satisfies HostErrorCode,
            message: "Cannot claim a seat right now",
          });
          return;
        }
        const boundCounts = getBoundCounts();
        if (boundCounts.players >= MAX_PLAYERS_PER_ROOM) {
          transport.sendReply({
            type: "ERROR",
            code: "ROOM_FULL" satisfies HostErrorCode,
            message: `Room is full (max ${MAX_PLAYERS_PER_ROOM} players)`,
          });
          return;
        }
        if (!deps.callbacks.onClientClaimSeat) {
          transport.sendReply({
            type: "ERROR",
            code: "UNSUPPORTED" satisfies HostErrorCode,
            message: "Cannot claim a seat right now",
          });
          return;
        }
        const avatarPayload: Partial<PlayerAvatar> | undefined =
          msg.avatarEmoji !== undefined || msg.avatarColor !== undefined
            ? { emoji: msg.avatarEmoji, color: msg.avatarColor }
            : undefined;
        const decision =
          msg.locale !== undefined
            ? deps.callbacks.onClientClaimSeat(boundId, msg.nickname, avatarPayload, msg.locale)
            : deps.callbacks.onClientClaimSeat(boundId, msg.nickname, avatarPayload);
        if (!decision.accepted) {
          transport.sendReply({
            type: "ERROR",
            code: decision.reasonCode ?? ("CLAIM_SEAT_REJECTED" satisfies HostErrorCode),
            message: decision.reason ?? "Cannot claim a seat right now",
          });
          return;
        }
        boundRoles.set(boundId, "player");
        let reconnectToken = playerReconnectTokens.get(boundId);
        if (!reconnectToken) {
          reconnectToken = generateReconnectToken();
          playerReconnectTokens.set(boundId, reconnectToken);
        }
        transport.sendReply({
          type: "JOIN_ACK",
          playerId: boundId,
          accepted: true,
          role: "player",
          assignedNickname: decision.assignedNickname,
          reconnectToken,
          room: decision.room,
        });
        return;
      }

      case "SUBMIT_GUESS": {
        const boundId = requireBoundPlayer(msg.playerId, "Join the room before submitting a guess");
        if (!boundId) return;
        if (boundRoles.get(boundId) === "spectator") return;
        deps.callbacks.onClientSubmit(boundId, msg.round, msg.guess);
        return;
      }

      case "RETURN_FROM_AFK": {
        const boundId = requireBoundPlayer(msg.playerId, "Join the room before returning to play");
        if (!boundId) return;
        if (boundRoles.get(boundId) === "spectator") return;
        deps.callbacks.onClientReturnFromAfk?.(boundId);
        return;
      }

      case "SEND_REACTION": {
        const boundId = transport.getBoundPlayerId();
        if (!boundId || msg.playerId !== boundId) return;
        const boundPlayer = latestRoom?.players[boundId];
        if (isReservedLocalPlayerId(boundId) || boundPlayer?.isHost || boundPlayer?.isBot) {
          return;
        }
        if (
          latestRoom &&
          latestRoom.phase !== "lobby" &&
          latestRoom.phase !== "results" &&
          latestRoom.phase !== "podium"
        ) {
          return;
        }
        const now = Date.now();
        const existing = reactionTimestampsByPlayer.get(boundId) ?? [];
        const cutoff = now - reactionWindowMs;
        const recent = existing.filter((ts) => ts > cutoff);
        const lastAt = recent[recent.length - 1];
        if (
          reactionMinIntervalMs > 0 &&
          lastAt !== undefined &&
          now - lastAt < reactionMinIntervalMs
        ) {
          reactionTimestampsByPlayer.set(boundId, recent);
          return;
        }
        if (reactionMaxPerWindow > 0 && recent.length >= reactionMaxPerWindow) {
          reactionTimestampsByPlayer.set(boundId, recent);
          return;
        }
        recent.push(now);
        reactionTimestampsByPlayer.set(boundId, recent);
        deps.callbacks.onClientReaction?.(boundId, msg.emoji);
        return;
      }

      case "ASSIGN_TEAM": {
        const boundId = requireBoundPlayer(msg.playerId, "Join the room before assigning a team");
        if (!boundId) return;
        if (boundRoles.get(boundId) === "spectator") return;
        if (latestRoom && latestRoom.phase !== "lobby") {
          transport.sendReply({
            type: "ERROR",
            code: "TEAM_LOBBY_ONLY" satisfies HostErrorCode,
            message: "Teams can only be changed in the lobby",
          });
          return;
        }
        if (latestRoom && latestRoom.settings.teamMode !== true) {
          transport.sendReply({
            type: "ERROR",
            code: "TEAM_MODE_INACTIVE" satisfies HostErrorCode,
            message: "Team Mode is not active in this room",
          });
          return;
        }
        if (latestRoom && !getOwnRecordValue(latestRoom.teams, msg.teamId)) {
          transport.sendReply({
            type: "ERROR",
            code: "INVALID_TEAM" satisfies HostErrorCode,
            message: "Requested team does not exist",
          });
          return;
        }
        deps.callbacks.onClientAssignTeam?.(boundId, msg.targetPlayerId, msg.teamId);
        return;
      }

      case "RENAME_TEAM": {
        const boundId = requireBoundPlayer(msg.playerId, "Join the room before renaming a team");
        if (!boundId) return;
        if (boundRoles.get(boundId) === "spectator") return;
        if (latestRoom && latestRoom.phase !== "lobby") {
          transport.sendReply({
            type: "ERROR",
            code: "TEAM_LOBBY_ONLY" satisfies HostErrorCode,
            message: "Teams can only be renamed in the lobby",
          });
          return;
        }
        if (latestRoom && latestRoom.settings.teamMode !== true) {
          transport.sendReply({
            type: "ERROR",
            code: "TEAM_MODE_INACTIVE" satisfies HostErrorCode,
            message: "Team Mode is not active in this room",
          });
          return;
        }
        if (latestRoom && !getOwnRecordValue(latestRoom.teams, msg.teamId)) {
          transport.sendReply({
            type: "ERROR",
            code: "INVALID_TEAM" satisfies HostErrorCode,
            message: "Requested team does not exist",
          });
          return;
        }
        deps.callbacks.onClientRenameTeam?.(boundId, msg.teamId, msg.name);
        return;
      }

      case "AUTO_BALANCE_TEAMS": {
        const boundId = requireBoundPlayer(msg.playerId, "Join the room before balancing teams");
        if (!boundId) return;
        if (boundRoles.get(boundId) === "spectator") return;
        if (latestRoom && latestRoom.phase !== "lobby") {
          transport.sendReply({
            type: "ERROR",
            code: "TEAM_LOBBY_ONLY" satisfies HostErrorCode,
            message: "Teams can only be balanced in the lobby",
          });
          return;
        }
        if (latestRoom && latestRoom.settings.teamMode !== true) {
          transport.sendReply({
            type: "ERROR",
            code: "TEAM_MODE_INACTIVE" satisfies HostErrorCode,
            message: "Team Mode is not active in this room",
          });
          return;
        }
        deps.callbacks.onClientAutoBalanceTeams?.(boundId);
        return;
      }

      case "LEAVE": {
        const boundId = requireBoundPlayer(msg.playerId);
        if (!boundId) return;

        playerReconnectTokens.delete(boundId);
        boundRoles.delete(boundId);
        lastAvatarUpdateAt.delete(boundId);
        reactionTimestampsByPlayer.delete(boundId);
        lastNicknameUpdateAt.delete(boundId);
        transport.unbindLeavingPlayer(boundId);
        deps.callbacks.onClientLeave(boundId);
        transport.afterLeave?.();
        return;
      }

      case "PING": {
        const boundId = requireBoundPlayer(msg.playerId);
        if (!boundId) return;
        transport.sendReply({
          type: "PONG",
          ts: msg.ts,
          serverNow: Date.now(),
        });
        return;
      }
    }
  }

  return {
    handleMessage,

    getReconnectTokensSnapshot(): Record<string, string> {
      const snapshot: Record<string, string> = {};
      for (const [playerId, token] of playerReconnectTokens.entries()) {
        snapshot[playerId] = token;
      }
      return snapshot;
    },

    seedReconnectTokens(tokens?: Record<string, string>): void {
      if (!tokens) return;
      for (const [playerId, token] of Object.entries(tokens)) {
        const cleanId = playerId.trim();
        if (cleanId.length > 0 && isValidReconnectToken(token)) {
          playerReconnectTokens.set(cleanId, token);
        }
      }
    },

    clearPlayerStateOnKick(playerId: string): void {
      playerReconnectTokens.delete(playerId);
      boundRoles.delete(playerId);
      reactionTimestampsByPlayer.delete(playerId);
    },

    resetAll(): void {
      playerReconnectTokens.clear();
      boundRoles.clear();
      lastAvatarUpdateAt.clear();
      reactionTimestampsByPlayer.clear();
      lastNicknameUpdateAt.clear();
    },
  };
}
