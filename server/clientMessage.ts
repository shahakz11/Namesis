import {
  type ClientMessageType,
  hasOnlyAllowedKeys,
  isFiniteNumber,
  isNonEmptyString,
  isPlainObject,
  isSafeIdentifier,
  isValidAvatarColor,
  isValidAvatarEmoji,
  isValidClientMessage,
  isValidReactionEmoji,
} from "../shared/clientMessage.js";

export { type ClientMessageType, isValidClientMessage };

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
