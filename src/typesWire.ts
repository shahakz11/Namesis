/**
 * Deferred wire-message & reason-code validators.
 *
 * Kept out of the initial entry bundle so only deferred network/transport
 * chunks pay for full client/host message validation. Re-exported from
 * `src/types.ts` for backwards-compatible imports.
 */

import {
  isFiniteNumber,
  isNonEmptyString,
  isSafeIdentifier,
  isUnsafePropertyKey,
  isValidAvatarColor,
  isValidAvatarEmoji,
  isValidClientMessage,
  isValidReactionEmoji,
  isValidReconnectToken,
} from "../shared/clientMessage.js";
import { type HostToClientMessage, isValidRoomState, MAX_SPECTATORS_PER_ROOM } from "./types";

export { isValidClientMessage };

const WIRE_REASON_CODE_REGEX = /^[A-Z][A-Z0-9_]{1,63}$/;

export function isValidWireReasonCode(value: unknown): value is string {
  return (
    typeof value === "string" && WIRE_REASON_CODE_REGEX.test(value) && !isUnsafePropertyKey(value)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
