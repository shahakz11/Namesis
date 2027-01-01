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
import { getCountryDescriptor } from "./countryRegistry";
import { US_NAMES_DB_COUNT } from "./namesMeta";

interface CountryHowToPlayExample {
  name: string;
  fallbackCount: number;
  badge: string;
  badgeGlyph: string;
  tone: string;
  dir: "rtl" | "ltr";
}

export interface CountryMetadata {
  code: GameCountry;
  flag: string;
  shortLabel: string;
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
  inputLang: string;
  inputLabel: string;
  inputPlaceholder: string;
  openConstraintDescription: string;
  finalizingBannerText: string;
  hasInsightsData: boolean;
  defaultUiLocale: UiLocale;
  hasSectors: boolean;
  defaultYearRange: string;
  insightsSourceLabel: string;
  insightsShortSource: string;
  formatInsightsTotal: (formattedCount: string, yearRange?: string) => string;
  lobbyModePresets: Readonly<{
    classicTier: string;
    classicPreview: string;
    spicyTier: string;
    spicyPreview: string;
    nonePreview: string;
    customTier: string;
    customPreview: string;
  }>;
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

export { US_NAMES_DB_COUNT };

function buildCountryMeta(code: GameCountry, lang: UiLocale): CountryMetadata {
  const numLocale = getNumberLocale(lang);
  const tr = (key: TranslationKey, params?: TranslationParams) => tLocale(lang, key, params);
  const descriptor = getCountryDescriptor(code);
  const { ui, insights, defaultNameCount } = descriptor;

  return Object.freeze({
    code: descriptor.code,
    flag: ui.flag,
    shortLabel: tr(ui.shortLabelKey),
    datasetSourceShort: tr(ui.datasetSourceShortKey),
    datasetName: tr(ui.datasetNameKey),
    defaultNameCount,
    formatHomeBadge: (count?: number) => {
      const n = (count ?? defaultNameCount).toLocaleString(numLocale);
      return tr(ui.homeBadgeKey, { count: n });
    },
    homeTagline: tr(ui.homeTaglineKey),
    inCountryPhrase: tr(ui.inCountryKey),
    formatPeopleInCountry: (formattedCount: string) =>
      tr(ui.peopleInCountryKey, { count: formattedCount }),
    formatOnlyInCountry: (formattedCount: string, locale?: UiLocale) => {
      const effectiveLocale = locale ? resolveUiLocale(locale) : lang;
      if (effectiveLocale === "en" && !isDeferredEnglishCatalogLoaded()) {
        return ui.onlyInCountryEnFallback(formattedCount);
      }
      return tLocale(effectiveLocale, ui.onlyInCountryKey, {
        count: formattedCount,
      });
    },
    formatCountInCountry: (formattedCount: string) =>
      tr(ui.countInCountryKey, { count: formattedCount }),
    formatUltraRareBonus: (bonusPoints: number, threshold: number, namesList: string) =>
      tr(ui.ultraRareBonusKey, { bonusPoints, threshold, namesList }),
    inputDir: ui.inputDir,
    inputLang: ui.inputLang,
    get inputLabel() {
      return tr(ui.inputLabelKey);
    },
    get inputPlaceholder() {
      return tr(ui.inputPlaceholderKey);
    },
    get openConstraintDescription() {
      return tr(ui.openConstraintKey);
    },
    get finalizingBannerText() {
      return tr(ui.finalizingBannerKey);
    },
    hasInsightsData: insights.available,
    defaultUiLocale: descriptor.shared.defaultLocale,
    hasSectors: insights.hasSectors,
    defaultYearRange: insights.yearRange,
    get insightsSourceLabel() {
      return tr(insights.sourceNameKey);
    },
    get insightsShortSource() {
      return tr(insights.shortNameKey);
    },
    formatInsightsTotal: (formattedCount: string, yearRange?: string) =>
      tr(insights.totalBadgeKey, {
        count: formattedCount,
        range: yearRange ?? insights.yearRange,
      }),
    get lobbyModePresets() {
      return Object.freeze({
        classicTier: tr(ui.lobbyModeKeys.classicTier),
        classicPreview: tr(ui.lobbyModeKeys.classicPreview),
        spicyTier: tr(ui.lobbyModeKeys.spicyTier),
        spicyPreview: tr(ui.lobbyModeKeys.spicyPreview),
        nonePreview: tr(ui.lobbyModeKeys.nonePreview),
        customTier: tr(ui.lobbyModeKeys.customTier),
        customPreview: tr(ui.lobbyModeKeys.customPreview),
      });
    },
    get insightsButtonLabel() {
      return tr(ui.insightsButtonKey);
    },
    formatInsightsButtonAriaLabel: (name: string) => tr(ui.insightsButtonAriaKey, { name }),
    get roundInsightsSwitcherAriaLabel() {
      return tr(ui.roundInsightsAriaKey);
    },
    get podiumInsightsSwitcherAriaLabel() {
      return tr(ui.podiumInsightsAriaKey);
    },
    get howToPlay() {
      return Object.freeze({
        step2Desc: tr(ui.howToPlay.step2DescKey),
        step4Desc: tr(ui.howToPlay.step4DescKey),
        exampleHeading: tr(ui.howToPlay.exampleHeadingKey),
        examples: Object.freeze<CountryHowToPlayExample[]>(
          ui.howToPlay.examples.map((example) => ({
            name: example.name,
            fallbackCount: example.fallbackCount,
            badge: tr(example.badgeKey),
            badgeGlyph: example.badgeGlyph,
            tone: example.tone,
            dir: example.dir,
          })),
        ),
      });
    },
  });
}

export function getCountryMeta(country?: GameCountry | null, lang?: UiLocale): CountryMetadata {
  return buildCountryMeta(resolveGameCountry(country), lang ? resolveUiLocale(lang) : getLocale());
}
