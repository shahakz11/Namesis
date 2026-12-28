/**
 * Shared country metadata configuration map for Namesis (`"IL"` | `"US"`).
 *
 * Single source of truth for country-specific dataset attribution, population
 * phrasing, `#inp-guess` direction/language/placeholder, finalizing copy, and
 * How to Play examples so screens cannot drift out of sync.
 */

import {
  DEFAULT_UI_LOCALE,
  type GameCountry,
  resolveGameCountry,
  resolveUiLocale,
  type UiLocale,
} from "@/types";
import { NAMES_DB_COUNT } from "./namesMeta";

export interface CountryHowToPlayExample {
  name: string;
  fallbackCount: number;
  badge: string;
  tone: string;
  dir: "rtl" | "ltr";
}

export interface CountryMetadata {
  code: GameCountry;
  flag: string;
  shortLabel: string;
  selectorLabel: string;
  guestBadge: string;
  datasetSourceShort: string;
  datasetName: string;
  defaultNameCount: number;
  formatHomeBadge: (count?: number) => string;
  homeTagline: string;
  inCountryPhrase: string;
  formatPeopleInCountry: (formattedCount: string) => string;
  formatOnlyInCountry: (formattedCount: string, locale?: UiLocale) => string;
  formatCountInCountry: (formattedCount: string) => string;
  formatUltraRareBonus: (bonusPoints: number, threshold: number, namesList: string) => string;
  inputDir: "rtl" | "ltr";
  inputLang: "he" | "en";
  inputPlaceholder: string;
  openConstraintDescription: string;
  finalizingBannerText: string;
  hasInsightsData: boolean;
  insightsButtonLabel: string;
  formatInsightsButtonAriaLabel: (name: string) => string;
  roundInsightsSwitcherAriaLabel: string;
  podiumInsightsSwitcherAriaLabel: string;
  howToPlay: {
    step2Desc: string;
    step4Desc: string;
    exampleHeading: string;
    examples: readonly CountryHowToPlayExample[];
  };
}

export const US_NAMES_DB_COUNT = 105957 as const;

export const COUNTRY_META: Readonly<Record<GameCountry, CountryMetadata>> = Object.freeze({
  IL: Object.freeze({
    code: "IL",
    flag: "🇮🇱",
    shortLabel: "ישראל",
    selectorLabel: "🇮🇱 ישראל",
    guestBadge: "🇮🇱 ישראל",
    datasetSourceShort: "למ״ס",
    datasetName: "מאגר הלמ״ס המלא",
    defaultNameCount: NAMES_DB_COUNT,
    formatHomeBadge: (count?: number) => {
      const n = (count ?? NAMES_DB_COUNT).toLocaleString("he-IL");
      return `מאגר הלמ״ס המלא • ${n} שמות ישראליים`;
    },
    homeTagline: "בחרו שם פרטי ישראלי שקיים אצל כמה שפחות אנשים במדינה — אבל אצל לפחות אדם אחד!",
    inCountryPhrase: "בישראל",
    formatPeopleInCountry: (formattedCount: string) => `${formattedCount} אנשים בישראל`,
    formatOnlyInCountry: (formattedCount: string, locale: UiLocale = DEFAULT_UI_LOCALE) =>
      locale === "en" ? `only ${formattedCount} in Israel` : `רק ${formattedCount} בישראל`,
    formatCountInCountry: (formattedCount: string) => `${formattedCount} בישראל`,
    formatUltraRareBonus: (bonusPoints: number, threshold: number, namesList: string) =>
      `בונוס ייחודיות +${bonusPoints} (פחות מ-${threshold} אנשים בישראל) ל-${namesList}`,
    inputDir: "rtl",
    inputLang: "he",
    inputPlaceholder: "הקלידו שם פרטי בעברית...",
    openConstraintDescription: "כל שם פרטי ישראלי תקף",
    finalizingBannerText: "בודק שמות במאגר הלמ״ס ומחשב נקודות...",
    hasInsightsData: true,
    insightsButtonLabel: "נתוני למ״ס",
    formatInsightsButtonAriaLabel: (name: string) => `הצגת נתוני למ״ס עבור ${name}`,
    roundInsightsSwitcherAriaLabel: "בחירת שם מהסיבוב להצגת נתוני למ״ס",
    podiumInsightsSwitcherAriaLabel: "בחירת שם משיאי המשחק להצגת נתוני למ״ס",
    howToPlay: Object.freeze({
      step2Desc: "בכל סיבוב מקבלים אילוץ ובוחרים שם פרטי ישראלי אמיתי שיש לכמה שפחות אנשים בארץ.",
      step4Desc:
        "מקום 1 מקבל 100 נק׳, מקום 2 מקבל 70, מקום 3 מקבל 50 וכל שם תקף 25. שם עם פחות מ-15 אנשים בישראל מזכה בבונוס ייחודיות +20 💎!",
      exampleHeading: "דוגמה מהמאגר הישראלי (למ״ס)",
      examples: Object.freeze<CountryHowToPlayExample[]>([
        {
          name: "דוד",
          fallbackCount: 97354,
          badge: "נפוץ מדי 😅",
          tone: "border-rose-400/30 bg-rose-500/10 text-rose-200",
          dir: "rtl",
        },
        {
          name: "עתליה",
          fallbackCount: 615,
          badge: "בחירה מעולה ✨",
          tone: "border-amber-400/35 bg-amber-500/10 text-amber-200",
          dir: "rtl",
        },
        {
          name: "מתושלח",
          fallbackCount: 5,
          badge: "בונוס ייחודיות 💎 +20",
          tone: "border-violet-400/45 bg-violet-500/15 text-violet-200",
          dir: "rtl",
        },
      ]),
    }),
  }),
  US: Object.freeze({
    code: "US",
    flag: "🇺🇸",
    shortLabel: "ארה״ב",
    selectorLabel: "🇺🇸 ארה״ב",
    guestBadge: "🇺🇸 ארה״ב",
    datasetSourceShort: "SSA",
    datasetName: "מאגר השמות האמריקאי (SSA)",
    defaultNameCount: US_NAMES_DB_COUNT,
    formatHomeBadge: (count?: number) => {
      const n = (count ?? US_NAMES_DB_COUNT).toLocaleString("en-US");
      return `מאגר השמות האמריקאי (SSA) • ${n} שמות בארה״ב`;
    },
    homeTagline:
      "בחרו שם פרטי אמריקאי באנגלית שקיים אצל כמה שפחות אנשים בארה״ב — אבל אצל לפחות אדם אחד!",
    inCountryPhrase: "בארה״ב",
    formatPeopleInCountry: (formattedCount: string) => `${formattedCount} אנשים בארה״ב`,
    formatOnlyInCountry: (formattedCount: string, locale: UiLocale = DEFAULT_UI_LOCALE) =>
      locale === "en" ? `only ${formattedCount} in the US` : `רק ${formattedCount} בארה״ב`,
    formatCountInCountry: (formattedCount: string) => `${formattedCount} בארה״ב`,
    formatUltraRareBonus: (bonusPoints: number, threshold: number, namesList: string) =>
      `בונוס ייחודיות +${bonusPoints} (פחות מ-${threshold} אנשים בארה״ב) ל-${namesList}`,
    inputDir: "ltr",
    inputLang: "en",
    inputPlaceholder: "Type an English first name...",
    openConstraintDescription: "כל שם פרטי אמריקאי תקף",
    finalizingBannerText: "בודק שמות במאגר השמות של ארה״ב (SSA) ומחשב נקודות...",
    hasInsightsData: true,
    insightsButtonLabel: "נתוני SSA",
    formatInsightsButtonAriaLabel: (name: string) => `הצגת נתוני SSA עבור ${name}`,
    roundInsightsSwitcherAriaLabel: "בחירת שם מהסיבוב להצגת נתוני SSA",
    podiumInsightsSwitcherAriaLabel: "בחירת שם משיאי המשחק להצגת נתוני SSA",
    howToPlay: Object.freeze({
      step2Desc:
        "בכל סיבוב מקבלים אילוץ ובוחרים שם פרטי אמריקאי אמיתי באנגלית שיש לכמה שפחות אנשים בארה״ב.",
      step4Desc:
        "מקום 1 מקבל 100 נק׳, מקום 2 מקבל 70, מקום 3 מקבל 50 וכל שם תקף 25. שם עם פחות מ-50 אנשים בארה״ב מזכה בבונוס ייחודיות +20 💎!",
      exampleHeading: "דוגמה מהמאגר האמריקאי (SSA)",
      examples: Object.freeze<CountryHowToPlayExample[]>([
        {
          name: "James",
          fallbackCount: 5250000,
          badge: "נפוץ מדי 😅",
          tone: "border-rose-400/30 bg-rose-500/10 text-rose-200",
          dir: "ltr",
        },
        {
          name: "Calliope",
          fallbackCount: 2450,
          badge: "בחירה מעולה ✨",
          tone: "border-amber-400/35 bg-amber-500/10 text-amber-200",
          dir: "ltr",
        },
        {
          name: "Zephaniah",
          fallbackCount: 12,
          badge: "בונוס ייחודיות 💎 +20",
          tone: "border-violet-400/45 bg-violet-500/15 text-violet-200",
          dir: "ltr",
        },
      ]),
    }),
  }),
});

const EN_COUNTRY_META: Readonly<Record<GameCountry, CountryMetadata>> = Object.freeze({
  IL: Object.freeze({
    ...COUNTRY_META.IL,
    shortLabel: "Israel",
    selectorLabel: "🇮🇱 Israel",
    guestBadge: "🇮🇱 Israel",
    datasetSourceShort: "CBS",
    datasetName: "Israel CBS Name Registry",
    formatHomeBadge: (count?: number) => {
      const n = (count ?? NAMES_DB_COUNT).toLocaleString("en-US");
      return `Israel CBS Registry • ${n} Israeli names`;
    },
    homeTagline:
      "Pick a real Israeli first name shared by as few people as possible — but at least one!",
    inCountryPhrase: "in Israel",
    formatPeopleInCountry: (formattedCount: string) => `${formattedCount} people in Israel`,
    formatOnlyInCountry: (formattedCount: string, locale: UiLocale = "en") =>
      locale === "he" ? `רק ${formattedCount} בישראל` : `only ${formattedCount} in Israel`,
    formatCountInCountry: (formattedCount: string) => `${formattedCount} in Israel`,
    formatUltraRareBonus: (bonusPoints: number, threshold: number, namesList: string) =>
      `Uniqueness bonus +${bonusPoints} (fewer than ${threshold} people in Israel) for ${namesList}`,
    openConstraintDescription: "Any valid Israeli first name",
    finalizingBannerText: "Checking names in the Israel CBS registry and calculating scores...",
    insightsButtonLabel: "CBS Stats",
    formatInsightsButtonAriaLabel: (name: string) => `View CBS stats for ${name}`,
    roundInsightsSwitcherAriaLabel: "Select a name from this round to view CBS stats",
    podiumInsightsSwitcherAriaLabel: "Select a highlight name to view CBS stats",
  }),
  US: Object.freeze({
    ...COUNTRY_META.US,
    shortLabel: "US",
    selectorLabel: "🇺🇸 US",
    guestBadge: "🇺🇸 US",
    datasetSourceShort: "SSA",
    datasetName: "US Social Security (SSA) Name Registry",
    formatHomeBadge: (count?: number) => {
      const n = (count ?? US_NAMES_DB_COUNT).toLocaleString("en-US");
      return `US SSA Registry • ${n} US names`;
    },
    homeTagline:
      "Pick a real US English first name shared by as few people as possible — but at least one!",
    inCountryPhrase: "in the US",
    formatPeopleInCountry: (formattedCount: string) => `${formattedCount} people in the US`,
    formatOnlyInCountry: (formattedCount: string, locale: UiLocale = "en") =>
      locale === "he" ? `רק ${formattedCount} בארה״ב` : `only ${formattedCount} in the US`,
    formatCountInCountry: (formattedCount: string) => `${formattedCount} in the US`,
    formatUltraRareBonus: (bonusPoints: number, threshold: number, namesList: string) =>
      `Uniqueness bonus +${bonusPoints} (fewer than ${threshold} people in the US) for ${namesList}`,
    openConstraintDescription: "Any valid US first name",
    finalizingBannerText: "Checking names in the US SSA registry and calculating scores...",
    insightsButtonLabel: "SSA Stats",
    formatInsightsButtonAriaLabel: (name: string) => `View SSA stats for ${name}`,
    roundInsightsSwitcherAriaLabel: "Select a name from this round to view SSA stats",
    podiumInsightsSwitcherAriaLabel: "Select a highlight name to view SSA stats",
  }),
});

export function getCountryMeta(country?: GameCountry | null, locale?: UiLocale): CountryMetadata {
  const resolvedCountry = resolveGameCountry(country);
  if (resolveUiLocale(locale) === "en") {
    return EN_COUNTRY_META[resolvedCountry];
  }
  return COUNTRY_META[resolvedCountry];
}
