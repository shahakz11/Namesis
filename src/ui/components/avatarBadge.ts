/**
 * Shared colored-ring emoji avatar badge component used across
 * Home, Lobby, Solo setup, Input submission chips, Results, and Podium.
 */

import {
  type AvatarColor,
  type AvatarEmoji,
  type Player,
  type PlayerAvatar,
  resolvePlayerAvatar,
} from "@/types";
import { el } from "../dom";

export const AVATAR_EMOJI_LABELS: Readonly<Record<AvatarEmoji, string>> = Object.freeze({
  "🦁": "אריה",
  "🐼": "פנדה",
  "🦄": "חד-קרן",
  "🐸": "צפרדע",
  "🐙": "תמנון",
  "🚀": "רקטה",
  "⚡": "ברק",
  "🌵": "קקטוס",
  "🍕": "פיצה",
  "🎸": "גיטרה",
  "🦊": "שועל",
  "🦉": "ינשוף",
  "🦋": "פרפר",
  "🦖": "דינוזאור",
  "🌈": "קשת",
  "🎯": "מטרה",
});

export type AvatarBadgeSize = "xs" | "sm" | "md" | "lg";

export interface AvatarColorStyle {
  label: string;
  ringClass: string;
  glowClass: string;
  swatchBgClass: string;
}

export const AVATAR_COLOR_STYLES: Readonly<Record<AvatarColor, AvatarColorStyle>> = Object.freeze({
  amber: {
    label: "ענבר",
    ringClass: "ring-amber-400",
    glowClass: "shadow-[0_0_14px_rgba(251,191,36,0.45)]",
    swatchBgClass: "bg-amber-400",
  },
  orange: {
    label: "קורל",
    ringClass: "ring-orange-500",
    glowClass: "shadow-[0_0_14px_rgba(249,115,22,0.45)]",
    swatchBgClass: "bg-orange-500",
  },
  pink: {
    label: "ורוד",
    ringClass: "ring-pink-500",
    glowClass: "shadow-[0_0_14px_rgba(236,72,153,0.45)]",
    swatchBgClass: "bg-pink-500",
  },
  violet: {
    label: "סגול",
    ringClass: "ring-violet-500",
    glowClass: "shadow-[0_0_14px_rgba(139,92,246,0.45)]",
    swatchBgClass: "bg-violet-500",
  },
  indigo: {
    label: "אינדיגו",
    ringClass: "ring-indigo-500",
    glowClass: "shadow-[0_0_14px_rgba(99,102,241,0.45)]",
    swatchBgClass: "bg-indigo-500",
  },
  sky: {
    label: "תכלת",
    ringClass: "ring-sky-400",
    glowClass: "shadow-[0_0_14px_rgba(56,189,248,0.45)]",
    swatchBgClass: "bg-sky-400",
  },
  emerald: {
    label: "אמרלד",
    ringClass: "ring-emerald-400",
    glowClass: "shadow-[0_0_14px_rgba(52,211,153,0.45)]",
    swatchBgClass: "bg-emerald-400",
  },
  teal: {
    label: "טורקיז",
    ringClass: "ring-teal-400",
    glowClass: "shadow-[0_0_14px_rgba(45,212,191,0.45)]",
    swatchBgClass: "bg-teal-400",
  },
});

export function describeAvatar(avatar: PlayerAvatar): string {
  const emojiLabel = AVATAR_EMOJI_LABELS[avatar.emoji] ?? avatar.emoji;
  const colorLabel = (AVATAR_COLOR_STYLES[avatar.color] ?? AVATAR_COLOR_STYLES.amber).label;
  return `${emojiLabel}, צבע מסגרת ${colorLabel}`;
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
