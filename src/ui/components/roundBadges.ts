/**
 * Shared rarity tier metadata and non-valid round status badge lookups
 * used across Results and Podium recap screens.
 */

import { type TranslationKey, t } from "@/i18n";
import type { RarityTier, SubmissionStatus } from "@/types";
import { appendChildren, decorativeIcon } from "../dom";

export type BadgeIconPosition = "leading" | "trailing";

export interface RarityTierMeta {
  label: string;
  glyph: string;
  badgeClass: string;
  barClass: string;
}

export interface StatusBadge {
  text: string;
  className: string;
  glyph?: string;
  iconPosition?: BadgeIconPosition;
}

export interface RarityTierBadgeOptions {
  /** Optional border class override for the `legendary` tier (default: `"border-violet-400/55"`). */
  legendaryBorderClass?: string;
}

export interface NonValidStatusBadgeOptions {
  /** Optional override for the `duplicate` status badge label and classes. */
  duplicate?: Partial<StatusBadge>;
}

/**
 * Renders a status or rarity badge's text alongside its optional decorative glyph
 * wrapped in `aria-hidden="true"`, preserving visual spacing in both LTR and RTL.
 */
export function renderStatusBadgeContent(
  badge: Pick<StatusBadge, "text" | "glyph" | "iconPosition">,
): DocumentFragment {
  const frag = document.createDocumentFragment();
  if (!badge.glyph) {
    frag.appendChild(document.createTextNode(badge.text));
    return frag;
  }
  const iconEl = decorativeIcon(badge.glyph);
  if (badge.iconPosition === "leading") {
    appendChildren(frag, [iconEl, " ", badge.text]);
  } else {
    appendChildren(frag, [badge.text, " ", iconEl]);
  }
  return frag;
}

function createRarityTierMeta(
  labelKey: TranslationKey,
  glyph: string,
  badgeClass: string,
  barClass: string,
): RarityTierMeta {
  return Object.freeze({
    get label(): string {
      return t(labelKey);
    },
    glyph,
    badgeClass,
    barClass,
  });
}

export const RARITY_TIER_META: Readonly<Record<RarityTier, RarityTierMeta>> = Object.freeze({
  legendary: createRarityTierMeta(
    "bL",
    "💎",
    "border-violet-400/55 bg-violet-500/20 text-violet-200",
    "bg-gradient-to-l from-amber-300 via-pink-400 to-violet-400",
  ),
  very_rare: createRarityTierMeta(
    "bVr",
    "✨",
    "border-amber-400/50 bg-amber-500/20 text-amber-200",
    "bg-gradient-to-l from-amber-400 to-yellow-300",
  ),
  rare: createRarityTierMeta(
    "bR",
    "🌟",
    "border-emerald-400/45 bg-emerald-500/15 text-emerald-200",
    "bg-gradient-to-l from-emerald-400 to-teal-300",
  ),
  familiar: createRarityTierMeta(
    "bF",
    "👍",
    "border-sky-400/45 bg-sky-500/15 text-sky-200",
    "bg-gradient-to-l from-sky-400 to-indigo-400",
  ),
  mainstream: createRarityTierMeta(
    "bM",
    "😅",
    "border-slate-500/50 bg-slate-800/80 text-slate-300",
    "bg-gradient-to-l from-slate-400 to-slate-500",
  ),
});

export function getRarityTierBadge(
  tier: RarityTier,
  options?: RarityTierBadgeOptions,
): StatusBadge {
  const meta = RARITY_TIER_META[tier];
  const className =
    tier === "legendary" && options?.legendaryBorderClass
      ? meta.badgeClass.replace("border-violet-400/55", options.legendaryBorderClass)
      : meta.badgeClass;

  return {
    text: meta.label,
    glyph: meta.glyph,
    iconPosition: "trailing",
    className,
  };
}

export function getNonValidStatusBadge(
  status: SubmissionStatus,
  options?: NonValidStatusBadgeOptions,
): StatusBadge {
  switch (status) {
    case "duplicate":
      return {
        text: options?.duplicate?.text ?? t("bDp"),
        glyph: options?.duplicate?.glyph ?? "💥",
        iconPosition: options?.duplicate?.iconPosition ?? "leading",
        className:
          options?.duplicate?.className ?? "border-pink-400/45 bg-pink-500/15 text-pink-200",
      };
    case "invalid_constraint":
      return {
        text: t("bIc"),
        className: "border-amber-400/40 bg-amber-500/15 text-amber-200",
      };
    case "not_found":
      return {
        text: t("bNf"),
        className: "border-rose-400/40 bg-rose-500/15 text-rose-200",
      };
    default:
      // Covers "no_submission" and any unexpected fallback status
      return {
        text: t("bNs"),
        className: "border-slate-600/60 bg-slate-800/80 text-slate-300",
      };
  }
}
