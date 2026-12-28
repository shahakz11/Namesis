/**
 * Lightweight, pure Daily Challenge rarity grid formatters.
 *
 * Kept separate from `src/engine/scoring.ts` so Home screen components
 * (`dailyRarityGrid.ts`) do not pull the full scoring engine into the
 * initial landing bundle.
 */

import type { RarityTier } from "@/types";

export type DailyRoundOutcome = RarityTier | "miss";

/**
 * Spoiler-free 5-tier rarity emoji mapping aligned with `getRarityTier` thresholds
 * and `RECAP_RARITY_META` colors (`violet`, `amber`, `emerald`, `sky`, `slate`),
 * plus `⬛` for invalid/duplicate/missed rounds.
 */
export const RARITY_TIER_EMOJI: Readonly<Record<DailyRoundOutcome, string>> = Object.freeze({
  legendary: "🟪",
  very_rare: "🟨",
  rare: "🟩",
  familiar: "🟦",
  mainstream: "⬜",
  miss: "⬛",
});

/**
 * Formats a sequence of daily round outcomes into a compact spoiler-free emoji strip.
 */
export function formatDailyRarityGrid(rounds: readonly DailyRoundOutcome[]): string {
  return rounds.map((outcome) => RARITY_TIER_EMOJI[outcome] ?? RARITY_TIER_EMOJI.miss).join("");
}

/**
 * Plain-text emoji-free Hebrew rarity tier labels aligned with `RARITY_TIER_META`
 * in `src/ui/components/roundBadges.ts`, plus `"החמצה"` for missed/invalid rounds.
 */
export const RARITY_TIER_LABEL: Readonly<Record<DailyRoundOutcome, string>> = Object.freeze({
  legendary: "אגדי",
  very_rare: "נדיר מאוד",
  rare: "נדיר",
  familiar: "מוכר",
  mainstream: "נפוץ",
  miss: "החמצה",
});

export interface FormatDailyRarityGridLabelOptions {
  /** Optional prefix prepended before the round-by-round summary (default: `"טבלת נדירות"`). */
  prefix?: string;
}

/**
 * Formats a sequence of daily round outcomes into an emoji-free, screen-reader-friendly
 * Hebrew round-by-round summary.
 */
export function formatDailyRarityGridLabel(
  rounds: readonly DailyRoundOutcome[],
  options?: FormatDailyRarityGridLabelOptions,
): string {
  const prefix = options?.prefix?.trim() || "טבלת נדירות";
  if (rounds.length === 0) {
    return `${prefix}: ללא סיבובים`;
  }
  const summary = rounds
    .map(
      (outcome, index) =>
        `סיבוב ${index + 1} ${RARITY_TIER_LABEL[outcome] ?? RARITY_TIER_LABEL.miss}`,
    )
    .join(", ");
  return `${prefix}: ${summary}`;
}
