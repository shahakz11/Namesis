/**
 * Canonical, zero-dependency shared country definitions and metadata for Namesis.
 *
 * Shared across the browser client (`src/`), Node.js server (`server/`), and
 * Netlify Edge Functions (`netlify/edge-functions/`).
 *
 * Runtime-neutral ES2022 only: no DOM globals, no Node built-ins, no `src/` imports.
 */

export const GAME_COUNTRIES = ["IL", "US", "GB", "FR", "CA", "IE", "CH", "AT"] as const;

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
  readonly slug: "il" | "us" | "gb" | "fr" | "ca" | "ie" | "ch" | "at";
  readonly defaultLocale: SharedCountryLocale;
  readonly dailyTimezone: string;
  readonly idlePrefetchEligible: boolean;
}

const TZ_HE_PREFIX = "שעון ";

type SharedCountryTuple = readonly [
  dailyTimezone: string,
  tzHe: string,
  tzEn: string,
  tzAbbr?: string,
];

export const SHARED_COUNTRY_TUPLES: Readonly<Record<GameCountry, SharedCountryTuple>> = {
  IL: ["Asia/Jerusalem", "ישראל", "Israel Time (IST)"],
  US: ["America/New_York", "החוף המזרחי (ארה״ב)", "ET (US Eastern)"],
  GB: ["Europe/London", "בריטניה", "UK", "GMT/BST"],
  FR: ["Europe/Paris", "צרפת", "France", "CET/CEST"],
  CA: ["America/Toronto", "קנדה", "Canada", "ET"],
  IE: ["Europe/Dublin", "אירלנד", "Ireland", "GMT/IST"],
  CH: ["Europe/Zurich", "שווייץ", "Switzerland", "CET/CEST"],
  AT: ["Europe/Vienna", "אוסטריה", "Austria", "CET/CEST"],
};

export const SHARED_COUNTRIES: Readonly<Record<GameCountry, SharedCountryConfig>> =
  Object.fromEntries(
    GAME_COUNTRIES.map((code) => [
      code,
      {
        code,
        slug: code.toLowerCase() as SharedCountryConfig["slug"],
        defaultLocale: (code === "IL" ? "he" : "en") as SharedCountryLocale,
        dailyTimezone: SHARED_COUNTRY_TUPLES[code][0],
        idlePrefetchEligible: code !== "IL",
      },
    ]),
  ) as Readonly<Record<GameCountry, SharedCountryConfig>>;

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
  CA: /*#__PURE__*/ Object.freeze({
    en: "Canadian",
    he: "קנדה",
    homeTitleEn: "Namesis — Canada Rare Names Party Game",
    homeTitleHe: "Namesis — משחק השמות הנדירים (מאגר קנדה)",
    homeDescriptionEn:
      "Real-time multiplayer party game powered by Statistics Canada baby name data. Pick the rarest real first name across 5 timed rounds — duplicate guesses score 0!",
    homeDescriptionHe:
      "משחק מסיבות בזמן אמת עם מאגר השמות הרשמי של קנדה (Statistics Canada) — בחרו את השם הפרטי הכי נדיר ונצחו את החברים!",
  }),
  IE: /*#__PURE__*/ Object.freeze({
    en: "Irish",
    he: "אירלנד",
    homeTitleEn: "Namesis — Ireland Rare Names Party Game",
    homeTitleHe: "Namesis — משחק השמות הנדירים (מאגר אירלנד)",
    homeDescriptionEn:
      "Real-time multiplayer party game powered by CSO Ireland baby name data. Pick the rarest real first name across 5 timed rounds — duplicate guesses score 0!",
    homeDescriptionHe:
      "משחק מסיבות בזמן אמת עם מאגר השמות הרשמי של אירלנד (CSO) — בחרו את השם הפרטי הכי נדיר ונצחו את החברים!",
  }),
  CH: /*#__PURE__*/ Object.freeze({
    en: "Swiss",
    he: "שווייץ",
    homeTitleEn: "Namesis — Switzerland Rare Names Party Game",
    homeTitleHe: "Namesis — משחק השמות הנדירים (מאגר שווייץ)",
    homeDescriptionEn:
      "Real-time multiplayer party game powered by Swiss BFS official first name data. Pick the rarest real first name across 5 timed rounds — duplicate guesses score 0!",
    homeDescriptionHe:
      "משחק מסיבות בזמן אמת עם מאגר השמות הרשמי של שווייץ (BFS) — בחרו את השם הפרטי הכי נדיר ונצחו את החברים!",
  }),
  AT: /*#__PURE__*/ Object.freeze({
    en: "Austrian",
    he: "אוסטריה",
    homeTitleEn: "Namesis — Austria Rare Names Party Game",
    homeTitleHe: "Namesis — משחק השמות הנדירים (מאגר אוסטריה)",
    homeDescriptionEn:
      "Real-time multiplayer party game powered by Statistik Austria baby name data. Pick the rarest real first name across 5 timed rounds — duplicate guesses score 0!",
    homeDescriptionHe:
      "משחק מסיבות בזמן אמת עם מאגר השמות הרשמי של אוסטריה (Statistik Austria) — בחרו את השם הפרטי הכי נדיר ונצחו את החברים!",
  }),
});

export function isValidGameCountry(value: unknown): value is GameCountry {
  return typeof value === "string" && Object.hasOwn(SHARED_COUNTRIES, value);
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
  const [, he, en, abbr] = SHARED_COUNTRY_TUPLES[country];
  return abbr
    ? { he: `${TZ_HE_PREFIX}${he} (${abbr})`, en: `${en} Time (${abbr})` }
    : { he: `${TZ_HE_PREFIX}${he}`, en };
}
