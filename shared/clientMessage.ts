/**
 * Canonical, zero-dependency client-to-host wire message contracts and
 * runtime validators shared between the browser client (`src/`) and the
 * Node.js relay server (`server/`).
 *
 * Runtime-neutral ES2022 only: no DOM globals, no Node built-ins.
 */

import {
  AVATAR_COLORS,
  AVATAR_EMOJIS,
  type AvatarColor,
  type AvatarEmoji,
  hasOnlyAllowedKeys,
  isFiniteNumber,
  isNonEmptyString,
  isPlainObject,
  isReservedLocalPlayerId,
  isSafeIdentifier,
  isUnsafePropertyKey,
  isValidAvatarColor,
  isValidAvatarEmoji,
  isValidClientPlayerId,
  isValidReactionEmoji,
  isValidReconnectToken,
  isValidTeamColor,
  isValidTeamCount,
  isValidUiLocale,
  REACTION_EMOJIS,
  RECONNECT_TOKEN_REGEX,
  RESERVED_LOCAL_PLAYER_ID_REGEX,
  RESERVED_PROPERTY_KEYS,
  type ReactionEmoji,
  SAFE_IDENTIFIER_REGEX,
  TEAM_COLORS,
  type TeamColor,
  type TeamCount,
  UI_LOCALES,
  type UiLocale,
  VALID_AVATAR_COLORS,
  VALID_AVATAR_EMOJIS,
  VALID_REACTION_EMOJIS,
  VALID_TEAM_COLORS,
} from "./clientPrimitives.js";

export {
  AVATAR_COLORS,
  AVATAR_EMOJIS,
  type AvatarColor,
  type AvatarEmoji,
  hasOnlyAllowedKeys,
  isFiniteNumber,
  isNonEmptyString,
  isPlainObject,
  isReservedLocalPlayerId,
  isSafeIdentifier,
  isUnsafePropertyKey,
  isValidAvatarColor,
  isValidAvatarEmoji,
  isValidClientPlayerId,
  isValidReactionEmoji,
  isValidReconnectToken,
  isValidTeamColor,
  isValidTeamCount,
  isValidUiLocale,
  REACTION_EMOJIS,
  RECONNECT_TOKEN_REGEX,
  RESERVED_LOCAL_PLAYER_ID_REGEX,
  RESERVED_PROPERTY_KEYS,
  type ReactionEmoji,
  SAFE_IDENTIFIER_REGEX,
  TEAM_COLORS,
  type TeamColor,
  type TeamCount,
  UI_LOCALES,
  type UiLocale,
  VALID_AVATAR_COLORS,
  VALID_AVATAR_EMOJIS,
  VALID_REACTION_EMOJIS,
  VALID_TEAM_COLORS,
};

export type ClientToHostMessage =
  | {
      type: "JOIN";
      playerId: string;
      nickname: string;
      avatarEmoji?: AvatarEmoji;
      avatarColor?: AvatarColor;
      asSpectator?: boolean;
      locale?: UiLocale;
    }
  | {
      type: "REJOIN";
      playerId: string;
      nickname?: string;
      reconnectToken?: string;
      avatarEmoji?: AvatarEmoji;
      avatarColor?: AvatarColor;
      asSpectator?: boolean;
      locale?: UiLocale;
    }
  | {
      type: "UPDATE_AVATAR";
      playerId: string;
      avatarEmoji: AvatarEmoji;
      avatarColor: AvatarColor;
    }
  | {
      type: "UPDATE_NICKNAME";
      playerId: string;
      nickname: string;
    }
  | {
      type: "REROLL_NICKNAME";
      playerId: string;
      locale?: UiLocale;
    }
  | {
      type: "SET_READY";
      playerId: string;
      ready: boolean;
    }
  | {
      type: "CLAIM_SEAT";
      playerId: string;
      nickname?: string;
      avatarEmoji?: AvatarEmoji;
      avatarColor?: AvatarColor;
      locale?: UiLocale;
    }
  | {
      type: "SUBMIT_GUESS";
      playerId: string;
      round: number;
      guess: string;
    }
  | {
      type: "RETURN_FROM_AFK";
      playerId: string;
    }
  | {
      type: "SEND_REACTION";
      playerId: string;
      emoji: ReactionEmoji;
    }
  | {
      type: "ASSIGN_TEAM";
      playerId: string;
      targetPlayerId: string;
      teamId: string;
    }
  | {
      type: "RENAME_TEAM";
      playerId: string;
      teamId: string;
      name: string;
    }
  | {
      type: "AUTO_BALANCE_TEAMS";
      playerId: string;
    }
  | {
      type: "LEAVE";
      playerId: string;
    }
  | {
      type: "PING";
      playerId: string;
      ts: number;
    };

export type ClientMessageType = ClientToHostMessage["type"];

export const CLIENT_MESSAGE_ALLOWED_KEYS: Readonly<Record<ClientMessageType, ReadonlySet<string>>> =
  {
    JOIN: new Set([
      "type",
      "playerId",
      "nickname",
      "avatarEmoji",
      "avatarColor",
      "asSpectator",
      "locale",
    ]),
    REJOIN: new Set([
      "type",
      "playerId",
      "nickname",
      "reconnectToken",
      "avatarEmoji",
      "avatarColor",
      "asSpectator",
      "locale",
    ]),
    UPDATE_AVATAR: new Set(["type", "playerId", "avatarEmoji", "avatarColor"]),
    UPDATE_NICKNAME: new Set(["type", "playerId", "nickname"]),
    REROLL_NICKNAME: new Set(["type", "playerId", "locale"]),
    SET_READY: new Set(["type", "playerId", "ready"]),
    CLAIM_SEAT: new Set(["type", "playerId", "nickname", "avatarEmoji", "avatarColor", "locale"]),
    SUBMIT_GUESS: new Set(["type", "playerId", "round", "guess"]),
    RETURN_FROM_AFK: new Set(["type", "playerId"]),
    SEND_REACTION: new Set(["type", "playerId", "emoji"]),
    ASSIGN_TEAM: new Set(["type", "playerId", "targetPlayerId", "teamId"]),
    RENAME_TEAM: new Set(["type", "playerId", "teamId", "name"]),
    AUTO_BALANCE_TEAMS: new Set(["type", "playerId"]),
    LEAVE: new Set(["type", "playerId"]),
    PING: new Set(["type", "playerId", "ts"]),
  };

/**
 * Validates an untrusted message sent from a player client to the host.
 */
export function isValidClientMessage(value: unknown): value is ClientToHostMessage {
  if (!isPlainObject(value) || typeof value["type"] !== "string") return false;
  const type = value["type"];
  if (!Object.hasOwn(CLIENT_MESSAGE_ALLOWED_KEYS, type)) return false;
  const allowedKeys = CLIENT_MESSAGE_ALLOWED_KEYS[type as ClientMessageType];
  if (!hasOnlyAllowedKeys(value, allowedKeys)) return false;

  switch (type) {
    case "JOIN":
      return (
        isValidClientPlayerId(value["playerId"]) &&
        isNonEmptyString(value["nickname"], 2, 24) &&
        (value["avatarEmoji"] == null || isValidAvatarEmoji(value["avatarEmoji"])) &&
        (value["avatarColor"] == null || isValidAvatarColor(value["avatarColor"])) &&
        (value["asSpectator"] == null || typeof value["asSpectator"] === "boolean") &&
        (value["locale"] == null || isValidUiLocale(value["locale"]))
      );
    case "REJOIN":
      return (
        isValidClientPlayerId(value["playerId"]) &&
        (value["nickname"] == null || isNonEmptyString(value["nickname"], 2, 24)) &&
        (value["reconnectToken"] == null || isValidReconnectToken(value["reconnectToken"])) &&
        (value["avatarEmoji"] == null || isValidAvatarEmoji(value["avatarEmoji"])) &&
        (value["avatarColor"] == null || isValidAvatarColor(value["avatarColor"])) &&
        (value["asSpectator"] == null || typeof value["asSpectator"] === "boolean") &&
        (value["locale"] == null || isValidUiLocale(value["locale"]))
      );
    case "UPDATE_AVATAR":
      return (
        isValidClientPlayerId(value["playerId"]) &&
        isValidAvatarEmoji(value["avatarEmoji"]) &&
        isValidAvatarColor(value["avatarColor"])
      );
    case "UPDATE_NICKNAME":
      return isValidClientPlayerId(value["playerId"]) && isNonEmptyString(value["nickname"], 2, 24);
    case "REROLL_NICKNAME":
      return (
        isValidClientPlayerId(value["playerId"]) &&
        (value["locale"] == null || isValidUiLocale(value["locale"]))
      );
    case "SET_READY":
      return isValidClientPlayerId(value["playerId"]) && typeof value["ready"] === "boolean";
    case "CLAIM_SEAT":
      return (
        isValidClientPlayerId(value["playerId"]) &&
        (value["nickname"] == null || isNonEmptyString(value["nickname"], 2, 24)) &&
        (value["avatarEmoji"] == null || isValidAvatarEmoji(value["avatarEmoji"])) &&
        (value["avatarColor"] == null || isValidAvatarColor(value["avatarColor"])) &&
        (value["locale"] == null || isValidUiLocale(value["locale"]))
      );
    case "SUBMIT_GUESS":
      return (
        isValidClientPlayerId(value["playerId"]) &&
        isFiniteNumber(value["round"]) &&
        Number.isInteger(value["round"]) &&
        value["round"] >= 1 &&
        isNonEmptyString(value["guess"], 1, 60)
      );
    case "RETURN_FROM_AFK":
      return isValidClientPlayerId(value["playerId"]);
    case "SEND_REACTION":
      return isValidClientPlayerId(value["playerId"]) && isValidReactionEmoji(value["emoji"]);
    case "ASSIGN_TEAM":
      return (
        isValidClientPlayerId(value["playerId"]) &&
        isSafeIdentifier(value["targetPlayerId"], 2, 64) &&
        isSafeIdentifier(value["teamId"], 2, 64)
      );
    case "RENAME_TEAM":
      return (
        isValidClientPlayerId(value["playerId"]) &&
        isSafeIdentifier(value["teamId"], 2, 64) &&
        isNonEmptyString(value["name"], 1, 24)
      );
    case "AUTO_BALANCE_TEAMS":
      return isValidClientPlayerId(value["playerId"]);
    case "LEAVE":
      return isValidClientPlayerId(value["playerId"]);
    case "PING":
      return isValidClientPlayerId(value["playerId"]) && isFiniteNumber(value["ts"]);
    default:
      return false;
  }
}
