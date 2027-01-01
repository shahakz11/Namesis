/**
 * Canonical, zero-dependency shared country definitions and metadata for Namesis.
 *
 * Shared across the browser client (`src/`), Node.js server (`server/`), and
 * Netlify Edge Functions (`netlify/edge-functions/`).
 *
 * Runtime-neutral ES2022 only: no DOM globals, no Node built-ins, no `src/` imports.
 */

export const GAME_COUNTRIES = ["IL", "US", "GB", "FR"] as const;

export type GameCountry = (typeof GAME_COUNTRIES)[number];

export const DEFAULT_GAME_COUNTRY: GameCountry = "IL";

export type SharedCountryLocale = "he" | "en";

export interface SharedCountrySocialLabels {
  /** Adjective/short country label used in English social preview copy (e.g. "Israeli", "U.S."). */
  readonly en: string;
  /** Short country label used in Hebrew social preview copy (e.g. "ישראל", "ארה״ב"). */
  readonly he: string;
  /** Country-specific English home page social preview title. */
  readonly homeTitleEn: string;
  /** Country-specific Hebrew home page social preview title. */
  readonly homeTitleHe: string;
  /** Country-specific English home page social preview description. */
  readonly homeDescriptionEn: string;
  /** Country-specific Hebrew home page social preview description. */
  readonly homeDescriptionHe: string;
}

export interface SharedCountryConfig {
  readonly code: GameCountry;
  readonly slug: "il" | "us" | "gb" | "fr";
  readonly defaultLocale: SharedCountryLocale;
  readonly dailyTimezone: string;
  readonly idlePrefetchEligible: boolean;
}

const VALID_GAME_COUNTRIES: ReadonlySet<string> = new Set<string>(GAME_COUNTRIES);

export const SHARED_COUNTRIES: Readonly<Record<GameCountry, SharedCountryConfig>> = {
  IL: {
    code: "IL",
    slug: "il",
    defaultLocale: "he",
    dailyTimezone: "Asia/Jerusalem",
    idlePrefetchEligible: false,
  },
  US: {
    code: "US",
    slug: "us",
    defaultLocale: "en",
    dailyTimezone: "America/New_York",
    idlePrefetchEligible: true,
  },
  GB: {
    code: "GB",
    slug: "gb",
    defaultLocale: "en",
    dailyTimezone: "Europe/London",
    idlePrefetchEligible: true,
  },
  FR: {
    code: "FR",
    slug: "fr",
    defaultLocale: "en",
    dailyTimezone: "Europe/Paris",
    idlePrefetchEligible: true,
  },
};

const SHARED_COUNTRY_TIMEZONE_LABELS: Readonly<
  Record<GameCountry, Readonly<Record<SharedCountryLocale, string>>>
> = {
  IL: {
    he: "שעון ישראל",
    en: "Israel Time (IST)",
  },
  US: {
    he: "שעון החוף המזרחי (ארה״ב)",
    en: "ET (US Eastern)",
  },
  GB: {
    he: "שעון בריטניה (GMT/BST)",
    en: "UK Time (GMT/BST)",
  },
  FR: {
    he: "שעון צרפת (CET/CEST)",
    en: "France Time (CET/CEST)",
  },
};

export const SHARED_COUNTRY_SOCIAL_LABELS: Readonly<
  Record<GameCountry, SharedCountrySocialLabels>
> = /*#__PURE__*/ Object.freeze({
  IL: /*#__PURE__*/ Object.freeze({
    en: "Israeli",
    he: "ישראל",
    homeTitleEn: "Namesis — The Rare Names Party Game",
    homeTitleHe: "Namesis — משחק השמות הנדירים",
    homeDescriptionEn:
      "Real-time multiplayer rare names party game. Pick the rarest real first name across 5 timed rounds and beat your friends — duplicate guesses score 0!",
    homeDescriptionHe: "משחק מסיבות בזמן אמת לבחירת השם הפרטי הכי נדיר — כפילות מעניקה 0 נקודות!",
  }),
  US: /*#__PURE__*/ Object.freeze({
    en: "U.S.",
    he: "ארה״ב",
    homeTitleEn: "Namesis — U.S. Rare Names Party Game",
    homeTitleHe: "Namesis — משחק השמות הנדירים (מאגר ארה״ב)",
    homeDescriptionEn:
      "Real-time multiplayer party game powered by U.S. SSA baby name data. Pick the rarest real first name across 5 timed rounds — duplicate guesses score 0!",
    homeDescriptionHe:
      "משחק מסיבות בזמן אמת עם מאגר השמות הרשמי של ארה״ב (SSA) — בחרו את השם הפרטי הכי נדיר ונצחו את החברים!",
  }),
  GB: /*#__PURE__*/ Object.freeze({
    en: "UK",
    he: "בריטניה",
    homeTitleEn: "Namesis — UK Rare Names Party Game",
    homeTitleHe: "Namesis — משחק השמות הנדירים (מאגר בריטניה)",
    homeDescriptionEn:
      "Real-time multiplayer party game powered by official UK baby name data (ONS, NRS & NISRA). Pick the rarest real first name across 5 timed rounds — duplicate guesses score 0!",
    homeDescriptionHe:
      "משחק מסיבות בזמן אמת עם מאגר השמות הרשמי של בריטניה (ONS, NRS ו-NISRA) — בחרו את השם הפרטי הכי נדיר ונצחו את החברים!",
  }),
  FR: /*#__PURE__*/ Object.freeze({
    en: "French",
    he: "צרפת",
    homeTitleEn: "Namesis — France Rare Names Party Game",
    homeTitleHe: "Namesis — משחק השמות הנדירים (מאגר צרפת)",
    homeDescriptionEn:
      "Real-time multiplayer party game powered by France INSEE first name data. Pick the rarest real first name across 5 timed rounds — duplicate guesses score 0!",
    homeDescriptionHe:
      "משחק מסיבות בזמן אמת עם מאגר השמות הרשמי של צרפת (INSEE) — בחרו את השם הפרטי הכי נדיר ונצחו את החברים!",
  }),
});

export function isValidGameCountry(value: unknown): value is GameCountry {
  return typeof value === "string" && VALID_GAME_COUNTRIES.has(value);
}

export function resolveGameCountry(value: unknown): GameCountry {
  return isValidGameCountry(value) ? value : DEFAULT_GAME_COUNTRY;
}

export function getSharedCountryConfig(country: GameCountry): SharedCountryConfig {
  return SHARED_COUNTRIES[country];
}

export function getSharedCountrySocialLabels(country: GameCountry): SharedCountrySocialLabels {
  return SHARED_COUNTRY_SOCIAL_LABELS[country];
}

export function getDefaultLocaleForGameCountry(
  country?: GameCountry | string | null,
): SharedCountryLocale {
  if (typeof country === "string") {
    const normalized = country.trim().toUpperCase();
    if (isValidGameCountry(normalized)) {
      return SHARED_COUNTRIES[normalized].defaultLocale;
    }
  }
  return SHARED_COUNTRIES[DEFAULT_GAME_COUNTRY].defaultLocale;
}

export function getDailyTimezoneForGameCountry(
  country: GameCountry = DEFAULT_GAME_COUNTRY,
): string {
  return SHARED_COUNTRIES[country].dailyTimezone;
}

export function getDailyTimezoneLabelsForGameCountry(
  country: GameCountry = DEFAULT_GAME_COUNTRY,
): Readonly<Record<SharedCountryLocale, string>> {
  return SHARED_COUNTRY_TIMEZONE_LABELS[country];
}
