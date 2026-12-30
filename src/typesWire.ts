/**
 * Deferred wire-message & reason-code validators.
 *
 * Kept out of the initial entry bundle so only deferred network/transport
 * chunks pay for full client/host message validation. Re-exported from
 * `src/types.ts` for backwards-compatible imports.
 */

import {
  type ClientToHostMessage,
  type ClientTransportErrorCode,
  type HostErrorCode,
  type HostToClientMessage,
  isReservedLocalPlayerId,
  isSafeIdentifier,
  isUnsafePropertyKey,
  isValidAvatarColor,
  isValidAvatarEmoji,
  isValidReactionEmoji,
  isValidReconnectToken,
  isValidRoomState,
  type JoinRejectReasonCode,
  type KickReasonCode,
  MAX_SPECTATORS_PER_ROOM,
} from "./types";

const WIRE_REASON_CODE_REGEX = /^[A-Z][A-Z0-9_]{1,63}$/;

export const VALID_JOIN_REJECT_REASON_CODES: ReadonlySet<JoinRejectReasonCode> = new Set([
  "ROOM_INACTIVE",
  "INVALID_PLAYER_ID",
  "RESERVED_PLAYER_ID",
  "INVALID_REJOIN",
  "DUPLICATE_PLAYER_ID",
  "DUPLICATE_SPECTATOR_ID",
  "PLAYER_BLOCKED",
  "SPECTATORS_DISABLED",
  "SPECTATORS_FULL",
  "ROOM_LOCKED",
  "ROOM_FULL",
  "CLAIM_SEAT_LOBBY_ONLY",
  "CLAIM_SEAT_SPECTATORS_ONLY",
]);

export const VALID_KICK_REASON_CODES: ReadonlySet<KickReasonCode> = new Set(["HOST_KICKED"]);

export const VALID_HOST_ERROR_CODES: ReadonlySet<HostErrorCode> = new Set([
  "UNAUTHORIZED",
  "FORBIDDEN",
  "ALREADY_BOUND",
  "INVALID_PHASE",
  "AVATAR_LOBBY_ONLY",
  "NICKNAME_LOBBY_ONLY",
  "READY_LOBBY_ONLY",
  "CLAIM_SEAT_LOBBY_ONLY",
  "INVALID_ROLE",
  "ROOM_FULL",
  "UNSUPPORTED",
  "CLAIM_SEAT_REJECTED",
  "INVALID_MESSAGE",
  "RATE_LIMITED",
  "TOO_MANY_INVALID_MESSAGES",
]);

export const VALID_CLIENT_TRANSPORT_ERROR_CODES: ReadonlySet<ClientTransportErrorCode> = new Set([
  "CONNECTION_FAILED",
  "JOIN_REJECTED",
  "CONNECT_TIMEOUT",
  "INVALID_JOIN_PAYLOAD",
  "PEER_UNAVAILABLE",
  "ROOM_FULL",
  "ROOM_NOT_FOUND",
  "INVALID_ROOM_CODE",
]);

export function isValidWireReasonCode(value: unknown): value is string {
  return (
    typeof value === "string" && WIRE_REASON_CODE_REGEX.test(value) && !isUnsafePropertyKey(value)
  );
}

export function isJoinRejectReasonCode(value: unknown): value is JoinRejectReasonCode {
  return (
    typeof value === "string" && VALID_JOIN_REJECT_REASON_CODES.has(value as JoinRejectReasonCode)
  );
}

export function isKickReasonCode(value: unknown): value is KickReasonCode {
  return typeof value === "string" && VALID_KICK_REASON_CODES.has(value as KickReasonCode);
}

export function isHostErrorCode(value: unknown): value is HostErrorCode {
  return typeof value === "string" && VALID_HOST_ERROR_CODES.has(value as HostErrorCode);
}

export function isClientTransportErrorCode(value: unknown): value is ClientTransportErrorCode {
  return (
    typeof value === "string" &&
    VALID_CLIENT_TRANSPORT_ERROR_CODES.has(value as ClientTransportErrorCode)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype || Object.getPrototypeOf(proto) === null;
}

function isNonEmptyString(value: unknown, minLen = 1, maxLen = 128): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length >= minLen && value.length <= maxLen;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

const CLIENT_MESSAGE_ALLOWED_KEYS: Readonly<
  Record<ClientToHostMessage["type"], ReadonlySet<string>>
> = {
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
  SET_READY: new Set(["type", "playerId", "ready"]),
  CLAIM_SEAT: new Set(["type", "playerId", "nickname", "avatarEmoji", "avatarColor"]),
  SUBMIT_GUESS: new Set(["type", "playerId", "round", "guess"]),
  SEND_REACTION: new Set(["type", "playerId", "emoji"]),
  LEAVE: new Set(["type", "playerId"]),
  PING: new Set(["type", "playerId", "ts"]),
};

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

function isValidClientPlayerId(value: unknown): value is string {
  return isSafeIdentifier(value, 2, 64) && !isReservedLocalPlayerId(value);
}

/**
 * Validates an untrusted message sent from a player client to the host.
 */
export function isValidClientMessage(value: unknown): value is ClientToHostMessage {
  if (!isPlainObject(value) || typeof value["type"] !== "string") return false;
  const type = value["type"];
  if (!Object.hasOwn(CLIENT_MESSAGE_ALLOWED_KEYS, type)) return false;
  const allowedKeys = CLIENT_MESSAGE_ALLOWED_KEYS[type as ClientToHostMessage["type"]];
  if (!hasOnlyAllowedKeys(value, allowedKeys)) return false;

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
    case "SET_READY":
      return isValidClientPlayerId(value["playerId"]) && typeof value["ready"] === "boolean";
    case "CLAIM_SEAT":
      return (
        isValidClientPlayerId(value["playerId"]) &&
        (value["nickname"] == null || isNonEmptyString(value["nickname"], 2, 24)) &&
        (value["avatarEmoji"] == null || isValidAvatarEmoji(value["avatarEmoji"])) &&
        (value["avatarColor"] == null || isValidAvatarColor(value["avatarColor"]))
      );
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

/**
 * Validates an untrusted message sent from the host to a player client.
 */
export function isValidHostMessage(value: unknown): value is HostToClientMessage {
  if (!isRecord(value) || typeof value["type"] !== "string") return false;

  switch (value["type"]) {
    case "SYNC_ROOM":
      return isValidRoomState(value["room"]) && isFiniteNumber(value["serverNow"]);
    case "JOIN_ACK":
      return (
        isSafeIdentifier(value["playerId"], 2, 64) &&
        typeof value["accepted"] === "boolean" &&
        (value["role"] == null || value["role"] === "player" || value["role"] === "spectator") &&
        (value["canSpectate"] == null || typeof value["canSpectate"] === "boolean") &&
        (value["spectatorCount"] == null ||
          (isFiniteNumber(value["spectatorCount"]) &&
            Number.isInteger(value["spectatorCount"]) &&
            value["spectatorCount"] >= 0 &&
            value["spectatorCount"] <= MAX_SPECTATORS_PER_ROOM)) &&
        (value["assignedNickname"] == null || isNonEmptyString(value["assignedNickname"], 1, 32)) &&
        (value["reconnectToken"] == null || isValidReconnectToken(value["reconnectToken"])) &&
        (value["reasonCode"] === undefined || isValidWireReasonCode(value["reasonCode"])) &&
        (value["reason"] == null || typeof value["reason"] === "string") &&
        (value["room"] == null || isValidRoomState(value["room"]))
      );
    case "KICKED":
      return (
        isSafeIdentifier(value["playerId"], 2, 64) &&
        (value["reasonCode"] === undefined || isValidWireReasonCode(value["reasonCode"])) &&
        (value["reason"] == null || typeof value["reason"] === "string")
      );
    case "REACTION_BURST":
      return (
        isSafeIdentifier(value["playerId"], 2, 64) &&
        isNonEmptyString(value["nickname"], 1, 32) &&
        isValidAvatarEmoji(value["avatarEmoji"]) &&
        isValidAvatarColor(value["avatarColor"]) &&
        isValidReactionEmoji(value["emoji"]) &&
        isFiniteNumber(value["sentAt"]) &&
        value["sentAt"] >= 0
      );
    case "PONG":
      return isFiniteNumber(value["ts"]) && isFiniteNumber(value["serverNow"]);
    case "ERROR":
      return isNonEmptyString(value["code"], 1, 64) && isNonEmptyString(value["message"], 1, 256);
    default:
      return false;
  }
}
