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
  readonly subtitle: string;
  readonly fullRules: string;
  readonly dismissAria: string;
  readonly formatPeople: (count: string) => string;
  readonly badges: readonly [string, string, string];
}

export const RARITY_STRIP_COPY: Readonly<Record<UiLocale, RarityStripCopy>> = {
  he: {
    title: "איך עובדת הנדירות",
    subtitle: "פחות אנשים = יותר נקודות. בחירה זהה לשחקן אחר מזכה ב-0.",
    fullRules: "כל החוקים",
    dismissAria: "הסתרת הסבר הנדירות",
    formatPeople: (count) => `${count} אנשים`,
    badges: ["נפוץ מדי", "בחירה מעולה", "בונוס ייחודיות +20"],
  },
  en: {
    title: "How rarity works",
    subtitle: "Fewer people = higher score. Matching another player scores 0.",
    fullRules: "Full rules",
    dismissAria: "Dismiss rarity explanation",
    formatPeople: (count) => `${count} people`,
    badges: ["Too common", "Great pick", "Ultra-rare bonus +20"],
  },
};
