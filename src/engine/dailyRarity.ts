/**
 * Lightweight, pure Daily Challenge rarity grid formatters.
 *
 * Kept separate from `src/engine/scoring.ts` so Home screen components
 * (`dailyRarityGrid.ts`) do not pull the full scoring engine into the
 * initial landing bundle.
 */

import type { RarityTier, UiLocale } from "@/types";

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
 * Plain-text emoji-free rarity tier labels keyed by UI locale, aligned with
 * `RARITY_TIER_META` in `src/ui/components/roundBadges.ts` and `src/i18n/deferredEn.ts`,
 * plus `"החמצה"` / `"Miss"` for missed/invalid rounds.
 */
export const RARITY_TIER_LABELS: Readonly<
  Record<UiLocale, Readonly<Record<DailyRoundOutcome, string>>>
> = Object.freeze({
  he: Object.freeze({
    legendary: "אגדי",
    very_rare: "נדיר מאוד",
    rare: "נדיר",
    familiar: "מוכר",
    mainstream: "נפוץ",
    miss: "החמצה",
  }),
  en: Object.freeze({
    legendary: "Legendary",
    very_rare: "Very Rare",
    rare: "Rare",
    familiar: "Familiar",
    mainstream: "Common",
    miss: "Miss",
  }),
});

/**
 * Default Hebrew plain-text emoji-free rarity tier labels (kept for backward compatibility).
 */
export const RARITY_TIER_LABEL: Readonly<Record<DailyRoundOutcome, string>> = RARITY_TIER_LABELS.he;

export interface FormatDailyRarityGridLabelOptions {
  /** Optional prefix prepended before the round-by-round summary (default: `"טבלת נדירות"` in `"he"`, `"Rarity grid"` in `"en"`). */
  prefix?: string;
  /** Optional UI locale for default prefix, round labels, empty-state copy, and tier labels (default: `"he"`). */
  locale?: UiLocale;
}

/**
 * Formats a sequence of daily round outcomes into an emoji-free, screen-reader-friendly
 * localized round-by-round summary (defaults to Hebrew when `locale` is omitted).
 */
export function formatDailyRarityGridLabel(
  rounds: readonly DailyRoundOutcome[],
  options?: FormatDailyRarityGridLabelOptions,
): string {
  const locale: UiLocale = options?.locale === "en" ? "en" : "he";
  const labels = RARITY_TIER_LABELS[locale];
  const defaultPrefix = locale === "en" ? "Rarity grid" : "טבלת נדירות";
  const prefix = options?.prefix?.trim() || defaultPrefix;
  if (rounds.length === 0) {
    return locale === "en" ? `${prefix}: No rounds` : `${prefix}: ללא סיבובים`;
  }
  const roundWord = locale === "en" ? "Round" : "סיבוב";
  const summary = rounds
    .map((outcome, index) => `${roundWord} ${index + 1} ${labels[outcome] ?? labels.miss}`)
    .join(", ");
  return `${prefix}: ${summary}`;
}
