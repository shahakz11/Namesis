/**
 * Shared country metadata configuration map for Namesis (`"IL"` | `"US"`).
 *
 * Single source of truth for country-specific dataset attribution, population
 * phrasing, `#inp-guess` direction/language/placeholder, finalizing copy, and
 * How to Play examples so screens cannot drift out of sync.
 *
 * UI copy resolves against the active or requested UI locale (`"he"` | `"en"`),
 * while `#inp-guess` direction (`inputDir`) and script (`inputLang`) stay
 * strictly bound to the game country dataset (`"IL"` -> RTL/he, `"US"` -> LTR/en).
 */

import {
  getLocale,
  getNumberLocale,
  isDeferredEnglishCatalogLoaded,
  type TranslationKey,
  type TranslationParams,
  tLocale,
  type UiLocale,
} from "@/i18n";
import { type GameCountry, resolveGameCountry, resolveUiLocale } from "@/types";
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
  /** @deprecated Use `renderCountryLabel(meta)` from `@/ui/dom` so the flag emoji is `aria-hidden="true"`. */
  selectorLabel: string;
  /** @deprecated Use `renderCountryLabel(meta)` from `@/ui/dom` so the flag emoji is `aria-hidden="true"`. */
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
  inputLabel: string;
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

export const US_NAMES_DB_COUNT = 105940 as const;

function buildCountryMeta(code: GameCountry, lang: UiLocale): CountryMetadata {
  const numLocale = getNumberLocale(lang);
  const tr = (key: TranslationKey, params?: TranslationParams) => tLocale(lang, key, params);

  if (code === "US") {
    const selector = tr("country.us.selector");
    return Object.freeze({
      code: "US",
      flag: "🇺🇸",
      shortLabel: tr("country.us.short"),
      selectorLabel: selector,
      guestBadge: selector,
      datasetSourceShort: tr("country.us.sourceShort"),
      datasetName: tr("country.us.datasetName"),
      defaultNameCount: US_NAMES_DB_COUNT,
      formatHomeBadge: (count?: number) => {
        const n = (count ?? US_NAMES_DB_COUNT).toLocaleString(numLocale);
        return tr("country.us.homeBadge", { count: n });
      },
      homeTagline: tr("country.us.homeTagline"),
      inCountryPhrase: tr("country.us.inCountry"),
      formatPeopleInCountry: (formattedCount: string) =>
        tr("country.us.peopleInCountry", { count: formattedCount }),
      formatOnlyInCountry: (formattedCount: string, locale?: UiLocale) => {
        const effectiveLocale = locale ? resolveUiLocale(locale) : lang;
        if (effectiveLocale === "en" && !isDeferredEnglishCatalogLoaded()) {
          return `only ${formattedCount} in the US`;
        }
        return tLocale(effectiveLocale, "country.us.onlyInCountry", {
          count: formattedCount,
        });
      },
      formatCountInCountry: (formattedCount: string) =>
        tr("country.us.countInCountry", { count: formattedCount }),
      formatUltraRareBonus: (bonusPoints: number, threshold: number, namesList: string) =>
        tr("country.us.ultraRareBonus", { bonusPoints, threshold, namesList }),
      inputDir: "ltr",
      inputLang: "en",
      inputLabel: tr("country.us.inputLabel"),
      inputPlaceholder: tr("country.us.inputPlaceholder"),
      openConstraintDescription: tr("country.us.openConstraint"),
      finalizingBannerText: tr("country.us.finalizingBanner"),
      hasInsightsData: true,
      insightsButtonLabel: tr("country.us.insightsBtn"),
      formatInsightsButtonAriaLabel: (name: string) => tr("country.us.insightsBtnAria", { name }),
      roundInsightsSwitcherAriaLabel: tr("country.us.roundInsightsAria"),
      podiumInsightsSwitcherAriaLabel: tr("country.us.podiumInsightsAria"),
      howToPlay: Object.freeze({
        step2Desc: tr("country.us.howToPlayStep2"),
        step4Desc: tr("country.us.howToPlayStep4"),
        exampleHeading: tr("country.us.howToPlayHeading"),
        examples: Object.freeze<CountryHowToPlayExample[]>([
          {
            name: "James",
            fallbackCount: 5274520,
            badge: tr("country.example.tooCommon"),
            tone: "border-rose-400/30 bg-rose-500/10 text-rose-200",
            dir: "ltr",
          },
          {
            name: "Calliope",
            fallbackCount: 6098,
            badge: tr("country.example.greatPick"),
            tone: "border-amber-400/35 bg-amber-500/10 text-amber-200",
            dir: "ltr",
          },
          {
            name: "Methuselah",
            fallbackCount: 5,
            badge: tr("country.example.ultraRare"),
            tone: "border-violet-400/45 bg-violet-500/15 text-violet-200",
            dir: "ltr",
          },
        ]),
      }),
    });
  }

  const selector = tr("country.il.selector");
  return Object.freeze({
    code: "IL",
    flag: "🇮🇱",
    shortLabel: tr("country.il.short"),
    selectorLabel: selector,
    guestBadge: selector,
    datasetSourceShort: tr("country.il.sourceShort"),
    datasetName: tr("country.il.datasetName"),
    defaultNameCount: NAMES_DB_COUNT,
    formatHomeBadge: (count?: number) => {
      const n = (count ?? NAMES_DB_COUNT).toLocaleString(numLocale);
      return tr("country.il.homeBadge", { count: n });
    },
    homeTagline: tr("country.il.homeTagline"),
    inCountryPhrase: tr("country.il.inCountry"),
    formatPeopleInCountry: (formattedCount: string) =>
      tr("country.il.peopleInCountry", { count: formattedCount }),
    formatOnlyInCountry: (formattedCount: string, locale?: UiLocale) => {
      const effectiveLocale = locale ? resolveUiLocale(locale) : lang;
      if (effectiveLocale === "en" && !isDeferredEnglishCatalogLoaded()) {
        return `only ${formattedCount} in Israel`;
      }
      return tLocale(effectiveLocale, "country.il.onlyInCountry", {
        count: formattedCount,
      });
    },
    formatCountInCountry: (formattedCount: string) =>
      tr("country.il.countInCountry", { count: formattedCount }),
    formatUltraRareBonus: (bonusPoints: number, threshold: number, namesList: string) =>
      tr("country.il.ultraRareBonus", { bonusPoints, threshold, namesList }),
    inputDir: "rtl",
    inputLang: "he",
    inputLabel: tr("country.il.inputLabel"),
    inputPlaceholder: tr("country.il.inputPlaceholder"),
    openConstraintDescription: tr("country.il.openConstraint"),
    finalizingBannerText: tr("country.il.finalizingBanner"),
    hasInsightsData: true,
    insightsButtonLabel: tr("country.il.insightsBtn"),
    formatInsightsButtonAriaLabel: (name: string) => tr("country.il.insightsBtnAria", { name }),
    roundInsightsSwitcherAriaLabel: tr("country.il.roundInsightsAria"),
    podiumInsightsSwitcherAriaLabel: tr("country.il.podiumInsightsAria"),
    howToPlay: Object.freeze({
      step2Desc: tr("country.il.howToPlayStep2"),
      step4Desc: tr("country.il.howToPlayStep4"),
      exampleHeading: tr("country.il.howToPlayHeading"),
      examples: Object.freeze<CountryHowToPlayExample[]>([
        {
          name: "דוד",
          fallbackCount: 97354,
          badge: tr("country.example.tooCommon"),
          tone: "border-rose-400/30 bg-rose-500/10 text-rose-200",
          dir: "rtl",
        },
        {
          name: "עתליה",
          fallbackCount: 615,
          badge: tr("country.example.greatPick"),
          tone: "border-amber-400/35 bg-amber-500/10 text-amber-200",
          dir: "rtl",
        },
        {
          name: "מתושלח",
          fallbackCount: 5,
          badge: tr("country.example.ultraRare"),
          tone: "border-violet-400/45 bg-violet-500/15 text-violet-200",
          dir: "rtl",
        },
      ]),
    }),
  });
}

export const COUNTRY_META: Readonly<Record<GameCountry, CountryMetadata>> = Object.freeze({
  get IL(): CountryMetadata {
    return buildCountryMeta("IL", "he");
  },
  get US(): CountryMetadata {
    return buildCountryMeta("US", "he");
  },
});

export function getCountryMeta(country?: GameCountry | null, lang?: UiLocale): CountryMetadata {
  return buildCountryMeta(resolveGameCountry(country), lang ? resolveUiLocale(lang) : getLocale());
}
