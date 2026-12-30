const AVATAR_EMOJIS = [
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

const AVATAR_COLORS = [
  "amber",
  "orange",
  "pink",
  "violet",
  "indigo",
  "sky",
  "emerald",
  "teal",
] as const;

const REACTION_EMOJIS = ["🔥", "😂", "🤯", "👏", "💎", "💀"] as const;

const VALID_AVATAR_EMOJIS: ReadonlySet<string> = new Set<string>(AVATAR_EMOJIS);
const VALID_AVATAR_COLORS: ReadonlySet<string> = new Set<string>(AVATAR_COLORS);
const VALID_REACTION_EMOJIS: ReadonlySet<string> = new Set<string>(REACTION_EMOJIS);

const RECONNECT_TOKEN_REGEX = /^[A-Za-z0-9_-]{32,128}$/;
const SAFE_IDENTIFIER_REGEX = /^[A-Za-z0-9_-]+$/;
const RESERVED_PROPERTY_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const RESERVED_LOCAL_PLAYER_ID_REGEX = /^(?:host|bot)_/i;

const CLIENT_MESSAGE_ALLOWED_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  JOIN: new Set(["type", "playerId", "nickname", "avatarEmoji", "avatarColor", "asSpectator"]),
  REJOIN: new Set([
    "type",
    "playerId",
    "nickname",
    "reconnectToken",
    "avatarEmoji",
    "avatarColor",
    "asSpectator",
  ]),
  UPDATE_AVATAR: new Set(["type", "playerId", "avatarEmoji", "avatarColor"]),
  UPDATE_NICKNAME: new Set(["type", "playerId", "nickname"]),
  SUBMIT_GUESS: new Set(["type", "playerId", "round", "guess"]),
  SEND_REACTION: new Set(["type", "playerId", "emoji"]),
  LEAVE: new Set(["type", "playerId"]),
  PING: new Set(["type", "playerId", "ts"]),
};

function isUnsafePropertyKey(key: string): boolean {
  return RESERVED_PROPERTY_KEYS.has(key) || Object.hasOwn(Object.prototype, key);
}

function isSafeIdentifier(value: unknown, minLen = 2, maxLen = 64): value is string {
  if (typeof value !== "string") return false;
  if (value.length < minLen || value.length > maxLen) return false;
  if (!SAFE_IDENTIFIER_REGEX.test(value)) return false;
  return !isUnsafePropertyKey(value);
}

function isValidClientPlayerId(value: unknown): value is string {
  return isSafeIdentifier(value, 2, 64) && !RESERVED_LOCAL_PLAYER_ID_REGEX.test(value.trim());
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype || Object.getPrototypeOf(proto) === null;
}

function hasOnlyAllowedKeys(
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

function isNonEmptyString(value: unknown, minLen = 1, maxLen = 128): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length >= minLen && value.length <= maxLen;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isValidAvatarEmoji(value: unknown): boolean {
  return typeof value === "string" && VALID_AVATAR_EMOJIS.has(value);
}

function isValidAvatarColor(value: unknown): boolean {
  return typeof value === "string" && VALID_AVATAR_COLORS.has(value);
}

function isValidReactionEmoji(value: unknown): boolean {
  return typeof value === "string" && VALID_REACTION_EMOJIS.has(value);
}

function isValidReconnectToken(value: unknown): boolean {
  return typeof value === "string" && RECONNECT_TOKEN_REGEX.test(value);
}

export type ClientMessageType =
  | "JOIN"
  | "REJOIN"
  | "UPDATE_AVATAR"
  | "UPDATE_NICKNAME"
  | "SUBMIT_GUESS"
  | "SEND_REACTION"
  | "LEAVE"
  | "PING";

export function isValidClientMessage(
  value: unknown,
): value is { type: ClientMessageType; [key: string]: unknown } {
  if (!isPlainObject(value) || typeof value["type"] !== "string") return false;
  const type = value["type"];
  if (!Object.hasOwn(CLIENT_MESSAGE_ALLOWED_KEYS, type)) return false;
  const allowedKeys = CLIENT_MESSAGE_ALLOWED_KEYS[type];
  if (!allowedKeys || !hasOnlyAllowedKeys(value, allowedKeys)) return false;

  switch (type) {
    case "JOIN":
      return (
        isValidClientPlayerId(value["playerId"]) &&
        isNonEmptyString(value["nickname"], 2, 24) &&
        (value["avatarEmoji"] == null || isValidAvatarEmoji(value["avatarEmoji"])) &&
        (value["avatarColor"] == null || isValidAvatarColor(value["avatarColor"])) &&
        (value["asSpectator"] == null || typeof value["asSpectator"] === "boolean")
      );
    case "REJOIN":
      return (
        isValidClientPlayerId(value["playerId"]) &&
        (value["nickname"] == null || isNonEmptyString(value["nickname"], 2, 24)) &&
        (value["reconnectToken"] == null || isValidReconnectToken(value["reconnectToken"])) &&
        (value["avatarEmoji"] == null || isValidAvatarEmoji(value["avatarEmoji"])) &&
        (value["avatarColor"] == null || isValidAvatarColor(value["avatarColor"])) &&
        (value["asSpectator"] == null || typeof value["asSpectator"] === "boolean")
      );
    case "UPDATE_AVATAR":
      return (
        isValidClientPlayerId(value["playerId"]) &&
        isValidAvatarEmoji(value["avatarEmoji"]) &&
        isValidAvatarColor(value["avatarColor"])
      );
    case "UPDATE_NICKNAME":
      return isValidClientPlayerId(value["playerId"]) && isNonEmptyString(value["nickname"], 2, 24);
    case "SUBMIT_GUESS":
      return (
        isValidClientPlayerId(value["playerId"]) &&
        isFiniteNumber(value["round"]) &&
        Number.isInteger(value["round"]) &&
        value["round"] >= 1 &&
        isNonEmptyString(value["guess"], 1, 60)
      );
    case "SEND_REACTION":
      return isValidClientPlayerId(value["playerId"]) && isValidReactionEmoji(value["emoji"]);
    case "LEAVE":
      return isValidClientPlayerId(value["playerId"]);
    case "PING":
      return isValidClientPlayerId(value["playerId"]) && isFiniteNumber(value["ts"]);
    default:
      return false;
  }
}

const REACTION_BURST_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "type",
  "playerId",
  "nickname",
  "avatarEmoji",
  "avatarColor",
  "emoji",
  "sentAt",
]);

export interface ReactionBurstPayload {
  type: "REACTION_BURST";
  playerId: string;
  nickname: string;
  avatarEmoji: string;
  avatarColor: string;
  emoji: string;
  sentAt: number;
}

export function isValidReactionBurstPayload(value: unknown): value is ReactionBurstPayload {
  if (!isPlainObject(value) || value["type"] !== "REACTION_BURST") return false;
  if (!hasOnlyAllowedKeys(value, REACTION_BURST_ALLOWED_KEYS)) return false;
  return (
    isSafeIdentifier(value["playerId"], 2, 64) &&
    isNonEmptyString(value["nickname"], 1, 32) &&
    isValidAvatarEmoji(value["avatarEmoji"]) &&
    isValidAvatarColor(value["avatarColor"]) &&
    isValidReactionEmoji(value["emoji"]) &&
    isFiniteNumber(value["sentAt"]) &&
    value["sentAt"] >= 0
  );
}
