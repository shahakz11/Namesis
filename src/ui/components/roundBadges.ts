/**
 * Shared rarity tier metadata and non-valid round status badge lookups
 * used across Results and Podium recap screens.
 */

import type { RarityTier, SubmissionStatus } from "@/types";

export interface RarityTierMeta {
  label: string;
  badgeClass: string;
  barClass: string;
}

export interface StatusBadge {
  text: string;
  className: string;
}

export interface RarityTierBadgeOptions {
  /** Optional border class override for the `legendary` tier (default: `"border-violet-400/55"`). */
  legendaryBorderClass?: string;
}

export interface NonValidStatusBadgeOptions {
  /** Optional override for the `duplicate` status badge label and classes. */
  duplicate?: Partial<StatusBadge>;
}

export const RARITY_TIER_META: Readonly<Record<RarityTier, RarityTierMeta>> = Object.freeze({
  legendary: {
    label: "אגדי 💎",
    badgeClass: "border-violet-400/55 bg-violet-500/20 text-violet-200",
    barClass: "bg-gradient-to-l from-amber-300 via-pink-400 to-violet-400",
  },
  very_rare: {
    label: "נדיר מאוד ✨",
    badgeClass: "border-amber-400/50 bg-amber-500/20 text-amber-200",
    barClass: "bg-gradient-to-l from-amber-400 to-yellow-300",
  },
  rare: {
    label: "נדיר 🌟",
    badgeClass: "border-emerald-400/45 bg-emerald-500/15 text-emerald-200",
    barClass: "bg-gradient-to-l from-emerald-400 to-teal-300",
  },
  familiar: {
    label: "מוכר 👍",
    badgeClass: "border-sky-400/45 bg-sky-500/15 text-sky-200",
    barClass: "bg-gradient-to-l from-sky-400 to-indigo-400",
  },
  mainstream: {
    label: "נפוץ 😅",
    badgeClass: "border-slate-500/50 bg-slate-800/80 text-slate-300",
    barClass: "bg-gradient-to-l from-slate-400 to-slate-500",
  },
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
        text: options?.duplicate?.text ?? "💥 כפילות",
        className:
          options?.duplicate?.className ?? "border-pink-400/45 bg-pink-500/15 text-pink-200",
      };
    case "invalid_constraint":
      return {
        text: "לא עמד באילוץ",
        className: "border-amber-400/40 bg-amber-500/15 text-amber-200",
      };
    case "not_found":
      return {
        text: "לא נמצא במאגר",
        className: "border-rose-400/40 bg-rose-500/15 text-rose-200",
      };
    default:
      // Covers "no_submission" and any unexpected fallback status
      return {
        text: "לא הוגש שם",
        className: "border-slate-600/60 bg-slate-800/80 text-slate-300",
      };
  }
}
