/**
 * Shared colored-ring emoji avatar badge component used across
 * Home, Lobby, Solo setup, Input submission chips, Results, and Podium.
 */

import { type TranslationKey, t } from "@/i18n";
import {
  AVATAR_EMOJIS,
  type AvatarColor,
  type AvatarEmoji,
  type Player,
  type PlayerAvatar,
  resolvePlayerAvatar,
} from "@/types";
import { el } from "../dom";

const EMOJI_KEY_PREFIX = "ae";

export function getAvatarEmojiLabel(emoji: AvatarEmoji): string {
  const idx = AVATAR_EMOJIS.indexOf(emoji);
  return idx >= 0 ? t(`${EMOJI_KEY_PREFIX}${idx}` as TranslationKey) : emoji;
}

export const AVATAR_EMOJI_LABELS: Readonly<Record<AvatarEmoji, string>> = (() => {
  const target = {} as Record<AvatarEmoji, string>;
  AVATAR_EMOJIS.forEach((emoji, idx) => {
    const key = `${EMOJI_KEY_PREFIX}${idx}` as TranslationKey;
    Object.defineProperty(target, emoji, { enumerable: true, get: () => t(key) });
  });
  return Object.freeze(target);
})();

export type AvatarBadgeSize = "xs" | "sm" | "md" | "lg";

export interface AvatarColorStyle {
  label: string;
  ringClass: string;
  glowClass: string;
  swatchBgClass: string;
}

function mkColor(
  labelKey: TranslationKey,
  ringClass: string,
  glowClass: string,
  swatchBgClass: string,
): AvatarColorStyle {
  return Object.freeze({
    get label(): string {
      return t(labelKey);
    },
    ringClass,
    glowClass,
    swatchBgClass,
  });
}

export const AVATAR_COLOR_STYLES: Readonly<Record<AvatarColor, AvatarColorStyle>> = Object.freeze({
  amber: mkColor(
    "ac0",
    "ring-amber-400",
    "shadow-[0_0_14px_rgba(251,191,36,0.45)]",
    "bg-amber-400",
  ),
  orange: mkColor(
    "ac1",
    "ring-orange-500",
    "shadow-[0_0_14px_rgba(249,115,22,0.45)]",
    "bg-orange-500",
  ),
  pink: mkColor("ac2", "ring-pink-500", "shadow-[0_0_14px_rgba(236,72,153,0.45)]", "bg-pink-500"),
  violet: mkColor(
    "ac3",
    "ring-violet-500",
    "shadow-[0_0_14px_rgba(139,92,246,0.45)]",
    "bg-violet-500",
  ),
  indigo: mkColor(
    "ac4",
    "ring-indigo-500",
    "shadow-[0_0_14px_rgba(99,102,241,0.45)]",
    "bg-indigo-500",
  ),
  sky: mkColor("ac5", "ring-sky-400", "shadow-[0_0_14px_rgba(56,189,248,0.45)]", "bg-sky-400"),
  emerald: mkColor(
    "ac6",
    "ring-emerald-400",
    "shadow-[0_0_14px_rgba(52,211,153,0.45)]",
    "bg-emerald-400",
  ),
  teal: mkColor("ac7", "ring-teal-400", "shadow-[0_0_14px_rgba(45,212,191,0.45)]", "bg-teal-400"),
});

export function getAvatarColorLabel(color: AvatarColor): string {
  return (AVATAR_COLOR_STYLES[color] ?? AVATAR_COLOR_STYLES.amber).label;
}

export function describeAvatar(avatar: PlayerAvatar): string {
  return t("aD", {
    emoji: getAvatarEmojiLabel(avatar.emoji),
    color: getAvatarColorLabel(avatar.color),
  });
}

export function formatAvatarTriggerLabel(avatar: PlayerAvatar, baseLabel: string): string {
  return `${baseLabel}: ${describeAvatar(avatar)}`;
}

const SIZE_CLASSES: Readonly<Record<AvatarBadgeSize, string>> = Object.freeze({
  xs: "w-7 h-7 rounded-lg text-sm ring-2",
  sm: "w-9 h-9 rounded-xl text-lg ring-2",
  md: "w-10 h-10 rounded-xl text-xl ring-2",
  lg: "w-14 h-14 rounded-2xl text-3xl ring-[3px]",
});

export interface AvatarBadgeOptions {
  emoji: string;
  color: AvatarColor;
  size?: AvatarBadgeSize;
  className?: string;
  id?: string;
}

export function buildAvatarBadgeClass(
  color: AvatarColor,
  size: AvatarBadgeSize = "md",
  extraClassName = "",
): string {
  const tone = AVATAR_COLOR_STYLES[color] ?? AVATAR_COLOR_STYLES.amber;
  const sizeClass = SIZE_CLASSES[size];
  return [
    "inline-flex items-center justify-center bg-[#252a40] leading-none shrink-0 select-none transition-all",
    sizeClass,
    tone.ringClass,
    tone.glowClass,
    extraClassName,
  ]
    .filter(Boolean)
    .join(" ");
}

export function createAvatarBadge(options: AvatarBadgeOptions): HTMLSpanElement {
  const size = options.size ?? "md";
  return el("span", {
    id: options.id,
    className: buildAvatarBadgeClass(options.color, size, options.className),
    text: options.emoji,
    attrs: { "aria-hidden": "true" },
    dataset: {
      avatarBadge: "true",
      avatarEmoji: options.emoji,
      avatarColor: options.color,
    },
  });
}

export function updateAvatarBadge(
  badge: HTMLElement,
  emoji: string,
  color: AvatarColor,
  size: AvatarBadgeSize = "md",
  extraClassName = "",
): void {
  badge.textContent = emoji;
  badge.className = buildAvatarBadgeClass(color, size, extraClassName);
  badge.dataset["avatarEmoji"] = emoji;
  badge.dataset["avatarColor"] = color;
}

export function createPlayerAvatarBadge(
  player: Pick<Player, "id" | "isBot" | "botEmoji" | "avatarEmoji" | "avatarColor">,
  options: { size?: AvatarBadgeSize; className?: string; id?: string } = {},
): HTMLSpanElement {
  const resolved = resolvePlayerAvatar(player);
  return createAvatarBadge({
    emoji: resolved.emoji,
    color: resolved.color,
    size: options.size ?? "md",
    className: options.className,
    id: options.id,
  });
}
