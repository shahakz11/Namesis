/**
 * Per-country calibration profiles for scoring, rarity curves, bots, and locale formatting.
 */

import {
  type BotPersona,
  type CountryCode,
  DEFAULT_COUNTRY_CODE,
  DEFAULT_UI_LOCALE,
  type UiLocale,
} from "@/types";

interface RarityTierThresholds {
  readonly legendaryMaxExclusive: number;
  readonly veryRareMaxExclusive: number;
  readonly rareMaxExclusive: number;
  readonly familiarMaxExclusive: number;
}

interface BotBucketThresholds {
  readonly commonMinInclusive: number;
  readonly mediumMinInclusive: number;
  readonly uncommonMinInclusive: number;
}

export interface CountryCalibration {
  readonly country: CountryCode;
  readonly ultraRareThreshold: number;
  readonly ultraRareBonusPoints: number;
  readonly rarityTierThresholds: Readonly<RarityTierThresholds>;
  readonly rarityPctMaxCount: number;
  readonly botBucketThresholds: Readonly<BotBucketThresholds>;
  readonly bigBlunderThreshold: number;
  readonly botPersonas: readonly BotPersona[];
  readonly botSuffixPattern: RegExp;
  readonly fallbackGuess: string;
  readonly locale: string;
  readonly collationLocale: string;
}

export type CountryCalibrationInput = CountryCode | CountryCalibration;

const IL_BOT_PERSONAS: readonly BotPersona[] = Object.freeze([
  Object.freeze({ name: "יעל (בוט)", emoji: "🦊", tag: "חובבת שמות מהטבע", color: "orange" }),
  Object.freeze({ name: "תומר (בוט)", emoji: "🦉", tag: "חוקר תנ״ך", color: "sky" }),
  Object.freeze({ name: "דנה (בוט)", emoji: "✨", tag: "מחפשת פנינים", color: "violet" }),
  Object.freeze({ name: "איתי (בוט)", emoji: "🦁", tag: "שחקן אמיץ", color: "amber" }),
  Object.freeze({ name: "רוני (בוט)", emoji: "🐙", tag: "מפתיע/ה תמיד", color: "pink" }),
  Object.freeze({ name: "עומר (בוט)", emoji: "🐢", tag: "לוקח/ת את הזמן", color: "emerald" }),
]);

const US_BOT_PERSONAS: readonly BotPersona[] = Object.freeze([
  Object.freeze({ name: "Maya (Bot)", emoji: "🦊", tag: "Nature name fan", color: "orange" }),
  Object.freeze({ name: "Noah (Bot)", emoji: "🦉", tag: "History buff", color: "sky" }),
  Object.freeze({ name: "Chloe (Bot)", emoji: "✨", tag: "Rare gem hunter", color: "violet" }),
  Object.freeze({ name: "Liam (Bot)", emoji: "🦁", tag: "Bold guesser", color: "amber" }),
  Object.freeze({ name: "Zoe (Bot)", emoji: "🐙", tag: "Wildcard pick", color: "pink" }),
  Object.freeze({ name: "Ethan (Bot)", emoji: "🐢", tag: "Slow and steady", color: "emerald" }),
]);

/**
 * UI-locale-keyed bot personas decoupled from dataset `CountryCode`.
 */
const BOT_PERSONAS_BY_LOCALE: Readonly<Record<UiLocale, readonly BotPersona[]>> = Object.freeze({
  he: IL_BOT_PERSONAS,
  en: US_BOT_PERSONAS,
});

/**
 * UI-locale-keyed bot nickname suffix patterns.
 */
const BOT_SUFFIX_PATTERNS: Readonly<Record<UiLocale, RegExp>> = Object.freeze({
  he: /\s*\(בוט\)$/,
  en: /\s*\(Bot\)$/i,
});

const ANY_BOT_SUFFIX_PATTERN = /\s*\((?:בוט|Bot)\)$/i;

/**
 * Returns the localized bot persona list for a given UI locale.
 */
export function getBotPersonasForLocale(
  locale: UiLocale = DEFAULT_UI_LOCALE,
): readonly BotPersona[] {
  return BOT_PERSONAS_BY_LOCALE[locale] ?? BOT_PERSONAS_BY_LOCALE[DEFAULT_UI_LOCALE];
}

/**
 * Returns the bot suffix pattern for a given UI locale.
 */
function getBotSuffixPattern(locale: UiLocale = DEFAULT_UI_LOCALE): RegExp {
  return BOT_SUFFIX_PATTERNS[locale] ?? BOT_SUFFIX_PATTERNS[DEFAULT_UI_LOCALE];
}

/**
 * Strips the localized `(בוט)` or `(Bot)` suffix from a bot nickname.
 */
export function stripBotSuffix(nickname: string, locale?: UiLocale): string {
  const pattern = locale ? getBotSuffixPattern(locale) : ANY_BOT_SUFFIX_PATTERN;
  return nickname.replace(pattern, "");
}

/**
 * Returns the BCP-47 number formatting locale tag (`"he-IL"` | `"en-US"`) for a UI locale.
 */
export function getNumberLocale(locale: UiLocale = DEFAULT_UI_LOCALE): string {
  return locale === "en" ? "en-US" : "he-IL";
}

/**
 * Israel CBS calibration profile (19,734 names, counts 5–130,529).
 * Preserves exact thresholds and Hebrew bot personas from v1.0.
 */
export const IL_CALIBRATION: Readonly<CountryCalibration> = Object.freeze({
  country: "IL",
  ultraRareThreshold: 15,
  ultraRareBonusPoints: 20,
  rarityTierThresholds: Object.freeze({
    legendaryMaxExclusive: 100,
    veryRareMaxExclusive: 500,
    rareMaxExclusive: 2_500,
    familiarMaxExclusive: 15_000,
  }),
  rarityPctMaxCount: 100_000,
  botBucketThresholds: Object.freeze({
    commonMinInclusive: 12_000,
    mediumMinInclusive: 3_000,
    uncommonMinInclusive: 500,
  }),
  bigBlunderThreshold: 5_000,
  botPersonas: IL_BOT_PERSONAS,
  botSuffixPattern: /\s*\(בוט\)$/,
  fallbackGuess: "דוד",
  locale: "he-IL",
  collationLocale: "he",
});

/**
 * USA SSA calibration profile (1880–2025 cumulative totals, 105,940+ names, counts 5–5,274,520).
 */
export const US_CALIBRATION: Readonly<CountryCalibration> = Object.freeze({
  country: "US",
  ultraRareThreshold: 50,
  ultraRareBonusPoints: 20,
  rarityTierThresholds: Object.freeze({
    legendaryMaxExclusive: 500,
    veryRareMaxExclusive: 2_500,
    rareMaxExclusive: 15_000,
    familiarMaxExclusive: 100_000,
  }),
  rarityPctMaxCount: 5_000_000,
  botBucketThresholds: Object.freeze({
    commonMinInclusive: 100_000,
    mediumMinInclusive: 15_000,
    uncommonMinInclusive: 2_000,
  }),
  bigBlunderThreshold: 50_000,
  botPersonas: US_BOT_PERSONAS,
  botSuffixPattern: /\s*\(Bot\)$/i,
  fallbackGuess: "James",
  locale: "en-US",
  collationLocale: "en",
});

/**
 * United Kingdom (ONS, NRS, and NISRA) calibration profile (1996–2025 cumulative totals, NI from 1997; 39,751 names, counts 3–216,053).
 */
const GB_CALIBRATION: Readonly<CountryCalibration> = Object.freeze({
  country: "GB",
  ultraRareThreshold: 15,
  ultraRareBonusPoints: 20,
  rarityTierThresholds: Object.freeze({
    legendaryMaxExclusive: 120,
    veryRareMaxExclusive: 600,
    rareMaxExclusive: 3_000,
    familiarMaxExclusive: 17_500,
  }),
  rarityPctMaxCount: 215_000,
  botBucketThresholds: Object.freeze({
    commonMinInclusive: 17_500,
    mediumMinInclusive: 3_500,
    uncommonMinInclusive: 600,
  }),
  bigBlunderThreshold: 12_000,
  botPersonas: US_BOT_PERSONAS,
  botSuffixPattern: /\s*\(Bot\)$/i,
  fallbackGuess: "Jack",
  locale: "en-GB",
  collationLocale: "en",
});

/**
 * France INSEE calibration profile (1900–2025 cumulative totals, 43,459 names, counts 5–2,256,975).
 */
const FR_CALIBRATION: Readonly<CountryCalibration> = Object.freeze({
  country: "FR",
  ultraRareThreshold: 30,
  ultraRareBonusPoints: 20,
  rarityTierThresholds: Object.freeze({
    legendaryMaxExclusive: 300,
    veryRareMaxExclusive: 1_500,
    rareMaxExclusive: 10_000,
    familiarMaxExclusive: 60_000,
  }),
  rarityPctMaxCount: 2_000_000,
  botBucketThresholds: Object.freeze({
    commonMinInclusive: 50_000,
    mediumMinInclusive: 10_000,
    uncommonMinInclusive: 1_500,
  }),
  bigBlunderThreshold: 30_000,
  botPersonas: US_BOT_PERSONAS,
  botSuffixPattern: /\s*\(Bot\)$/i,
  fallbackGuess: "Marie",
  locale: "fr-FR",
  collationLocale: "fr",
});

/**
 * Canada Statistics Canada calibration profile (1991–2025 cumulative totals, 18,995 names, counts 5–68,025).
 */
const CA_CALIBRATION: Readonly<CountryCalibration> = Object.freeze({
  country: "CA",
  ultraRareThreshold: 35,
  ultraRareBonusPoints: 20,
  rarityTierThresholds: Object.freeze({
    legendaryMaxExclusive: 300,
    veryRareMaxExclusive: 1_200,
    rareMaxExclusive: 5_000,
    familiarMaxExclusive: 15_000,
  }),
  rarityPctMaxCount: 70_000,
  botBucketThresholds: Object.freeze({
    commonMinInclusive: 15_000,
    mediumMinInclusive: 4_500,
    uncommonMinInclusive: 1_200,
  }),
  bigBlunderThreshold: 10_000,
  botPersonas: US_BOT_PERSONAS,
  botSuffixPattern: /\s*\(Bot\)$/i,
  fallbackGuess: "William",
  locale: "en-CA",
  collationLocale: "en",
});

/**
 * Ireland CSO PxStat calibration profile (1964–2025 cumulative totals, 6,051 names, counts 3–73,225).
 */
const IE_CALIBRATION: Readonly<CountryCalibration> = Object.freeze({
  country: "IE",
  ultraRareThreshold: 20,
  ultraRareBonusPoints: 20,
  rarityTierThresholds: Object.freeze({
    legendaryMaxExclusive: 250,
    veryRareMaxExclusive: 1_500,
    rareMaxExclusive: 6_000,
    familiarMaxExclusive: 15_000,
  }),
  rarityPctMaxCount: 75_000,
  botBucketThresholds: Object.freeze({
    commonMinInclusive: 14_000,
    mediumMinInclusive: 5_000,
    uncommonMinInclusive: 1_500,
  }),
  bigBlunderThreshold: 12_000,
  botPersonas: US_BOT_PERSONAS,
  botSuffixPattern: /\s*\(Bot\)$/i,
  fallbackGuess: "John",
  locale: "en-IE",
  collationLocale: "en",
});

/**
 * Switzerland BFS calibration profile (1915–2025 resident totals, 64,925 names, counts 3–73,705).
 */
const CH_CALIBRATION: Readonly<CountryCalibration> = Object.freeze({
  country: "CH",
  ultraRareThreshold: 7,
  ultraRareBonusPoints: 20,
  rarityTierThresholds: Object.freeze({
    legendaryMaxExclusive: 35,
    veryRareMaxExclusive: 150,
    rareMaxExclusive: 600,
    familiarMaxExclusive: 4_000,
  }),
  rarityPctMaxCount: 75_000,
  botBucketThresholds: Object.freeze({
    commonMinInclusive: 3_500,
    mediumMinInclusive: 750,
    uncommonMinInclusive: 150,
  }),
  bigBlunderThreshold: 2_000,
  botPersonas: US_BOT_PERSONAS,
  botSuffixPattern: /\s*\(Bot\)$/i,
  fallbackGuess: "Maria",
  locale: "de-CH",
  collationLocale: "de",
});

/**
 * Austria Statistik Austria calibration profile (1984–2025 newborn totals, 23,848 names, counts 2–41,763).
 */
const AT_CALIBRATION: Readonly<CountryCalibration> = Object.freeze({
  country: "AT",
  ultraRareThreshold: 5,
  ultraRareBonusPoints: 20,
  rarityTierThresholds: Object.freeze({
    legendaryMaxExclusive: 25,
    veryRareMaxExclusive: 100,
    rareMaxExclusive: 450,
    familiarMaxExclusive: 4_000,
  }),
  rarityPctMaxCount: 45_000,
  botBucketThresholds: Object.freeze({
    commonMinInclusive: 3_500,
    mediumMinInclusive: 600,
    uncommonMinInclusive: 100,
  }),
  bigBlunderThreshold: 2_000,
  botPersonas: US_BOT_PERSONAS,
  botSuffixPattern: /\s*\(Bot\)$/i,
  fallbackGuess: "Michael",
  locale: "de-AT",
  collationLocale: "de",
});

/**
 * Static registry of per-country calibration profiles keyed by `CountryCode`.
 */
export const COUNTRY_CALIBRATIONS: Readonly<Record<CountryCode, CountryCalibration>> =
  Object.freeze({
    IL: IL_CALIBRATION,
    US: US_CALIBRATION,
    GB: GB_CALIBRATION,
    FR: FR_CALIBRATION,
    CA: CA_CALIBRATION,
    IE: IE_CALIBRATION,
    CH: CH_CALIBRATION,
    AT: AT_CALIBRATION,
  });

/**
 * Resolves a `CountryCode`, an explicit `CountryCalibration`, or `undefined`
 * (defaulting to `"IL"` for 100% backward compatibility).
 */
export function getCountryCalibration(
  countryOrCalibration?: CountryCalibrationInput,
): CountryCalibration {
  if (!countryOrCalibration) {
    return COUNTRY_CALIBRATIONS[DEFAULT_COUNTRY_CODE];
  }
  if (typeof countryOrCalibration === "string") {
    return COUNTRY_CALIBRATIONS[countryOrCalibration] ?? COUNTRY_CALIBRATIONS[DEFAULT_COUNTRY_CODE];
  }
  return countryOrCalibration;
}
