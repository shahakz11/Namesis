/**
 * Lazy-loaded bilingual copy for the first-visit inline rarity strip on Home.
 *
 * Kept in its own leaf module under `src/i18n/` and imported exclusively by the
 * lazily loaded `src/ui/screens/home/rarityStrip.ts` chunk so returning players
 * never download or precache first-visit onboarding copy.
 */

import type { UiLocale } from "@/types";

interface RarityStripCopy {
  readonly title: string;
  readonly subtitle: (metricUnit: string) => string;
  readonly fullRules: string;
  readonly dismissAria: string;
  readonly formatCount: (count: string, metricUnit: string) => string;
  readonly badges: readonly [string, string, string];
}

export const RARITY_STRIP_COPY: Readonly<Record<UiLocale, RarityStripCopy>> = {
  he: {
    title: "איך עובדת הנדירות",
    subtitle: (metricUnit) => `פחות ${metricUnit} = יותר נקודות. בחירה זהה לשחקן אחר מזכה ב-0.`,
    fullRules: "כל החוקים",
    dismissAria: "הסתרת הסבר הנדירות",
    formatCount: (count, metricUnit) => `${count} ${metricUnit}`,
    badges: ["נפוץ מדי", "בחירה מעולה", "בונוס ייחודיות +20"],
  },
  en: {
    title: "How rarity works",
    subtitle: (metricUnit) =>
      `Fewer ${metricUnit} = higher score. Matching another player scores 0.`,
    fullRules: "Full rules",
    dismissAria: "Dismiss rarity explanation",
    formatCount: (count, metricUnit) => `${count} ${metricUnit}`,
    badges: ["Too common", "Great pick", "Ultra-rare bonus +20"],
  },
};
