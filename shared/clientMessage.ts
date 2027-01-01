/**
 * Canonical, zero-dependency client-to-host wire message contracts and
 * runtime validators shared between the browser client (`src/`) and the
 * Node.js relay server (`server/`).
 *
 * Runtime-neutral ES2022 only: no DOM globals, no Node built-ins.
 */

/**
 * Curated allowlist of 16 playful emojis for human player avatars.
 * Strictly validated on the wire to prevent arbitrary string/emoji injection.
 */
export const AVATAR_EMOJIS = [
  "🦁",
  "🐼",
  "🦄",
  "🐸",
  "🐙",
  "🚀",
  "⚡",
  "🌵",
  "🍕",
  "🎸",
  "🦊",
  "🦉",
  "🦋",
  "🦖",
  "🌈",
  "🎯",
] as const;

export type AvatarEmoji = (typeof AVATAR_EMOJIS)[number];

/**
 * Curated allowlist of 8 high-contrast ring colors for player avatars.
 */
export const AVATAR_COLORS = [
  "amber",
  "orange",
  "pink",
  "violet",
  "indigo",
  "sky",
  "emerald",
  "teal",
] as const;

export type AvatarColor = (typeof AVATAR_COLORS)[number];

/**
 * Curated allowlist of 6 ephemeral reaction emojis for the results & podium tray.
 * Strictly validated on the wire to prevent arbitrary string/emoji injection.
 */
export const REACTION_EMOJIS = ["🔥", "😂", "🤯", "👏", "💎", "💀"] as const;

export type ReactionEmoji = (typeof REACTION_EMOJIS)[number];

export const UI_LOCALES = ["he", "en"] as const;

export type UiLocale = (typeof UI_LOCALES)[number];

export const TEAM_COLORS = ["crimson", "cobalt", "emerald", "amber"] as const;

export type TeamColor = (typeof TEAM_COLORS)[number];

export type TeamCount = 2 | 3 | 4;

export const VALID_AVATAR_EMOJIS: ReadonlySet<string> = new Set<string>(AVATAR_EMOJIS);
export const VALID_AVATAR_COLORS: ReadonlySet<string> = new Set<string>(AVATAR_COLORS);
export const VALID_REACTION_EMOJIS: ReadonlySet<string> = new Set<string>(REACTION_EMOJIS);
export const VALID_TEAM_COLORS: ReadonlySet<string> = new Set<string>(TEAM_COLORS);

export const RECONNECT_TOKEN_REGEX = /^[A-Za-z0-9_-]{32,128}$/;
export const SAFE_IDENTIFIER_REGEX = /^[A-Za-z0-9_-]+$/;
export const RESERVED_PROPERTY_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
export const RESERVED_LOCAL_PLAYER_ID_REGEX = /^(?:host|bot)_/i;

/**
 * Returns true if `key` is a reserved prototype key or exists on `Object.prototype`.
 */
export function isUnsafePropertyKey(key: string): boolean {
  return RESERVED_PROPERTY_KEYS.has(key) || Object.hasOwn(Object.prototype, key);
}

/**
 * Validates an identifier (such as `playerId` or `senderId`) against a strict
 * alphanumeric/hyphen/underscore allowlist and rejects reserved prototype keys.
 */
export function isSafeIdentifier(value: unknown, minLen = 2, maxLen = 64): value is string {
  if (typeof value !== "string") return false;
  if (value.length < minLen || value.length > maxLen) return false;
  if (!SAFE_IDENTIFIER_REGEX.test(value)) return false;
  return !isUnsafePropertyKey(value);
}

export function isReservedLocalPlayerId(playerId: string): boolean {
  return RESERVED_LOCAL_PLAYER_ID_REGEX.test(playerId.trim());
}

export function isValidClientPlayerId(value: unknown): value is string {
  return isSafeIdentifier(value, 2, 64) && !isReservedLocalPlayerId(value);
}

export function isValidReconnectToken(value: unknown): value is string {
  return typeof value === "string" && RECONNECT_TOKEN_REGEX.test(value);
}

export function isValidAvatarEmoji(value: unknown): value is AvatarEmoji {
  return typeof value === "string" && VALID_AVATAR_EMOJIS.has(value);
}

export function isValidAvatarColor(value: unknown): value is AvatarColor {
  return typeof value === "string" && VALID_AVATAR_COLORS.has(value);
}

export function isValidReactionEmoji(value: unknown): value is ReactionEmoji {
  return typeof value === "string" && VALID_REACTION_EMOJIS.has(value);
}

export function isValidUiLocale(value: unknown): value is UiLocale {
  return value === "he" || value === "en";
}

export function isValidTeamColor(value: unknown): value is TeamColor {
  return typeof value === "string" && VALID_TEAM_COLORS.has(value);
}

export function isValidTeamCount(value: unknown): value is TeamCount {
  return value === 2 || value === 3 || value === 4;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype || Object.getPrototypeOf(proto) === null;
}

export function hasOnlyAllowedKeys(
  value: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
): boolean {
  const keys = Object.keys(value);
  if (keys.length > allowedKeys.size) return false;
  for (const key of keys) {
    if (!allowedKeys.has(key)) return false;
  }
  return true;
}

export function isNonEmptyString(value: unknown, minLen = 1, maxLen = 128): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length >= minLen && value.length <= maxLen;
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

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
