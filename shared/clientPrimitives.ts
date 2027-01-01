/**
 * Shared runtime-neutral primitive allowlists, types, and scalar validators
 * used by both the initial browser types chunk (`src/types.ts`) and the
 * deferred wire-message validator (`shared/clientMessage.ts`).
 *
 * Kept separate from `shared/clientMessage.ts` so full client-to-host message
 * validation stays out of the initial entry bundle.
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
