/**
 * Shared country metadata configuration map for Namesis (`"IL"` | `"US"` | `"GB"` | `"FR"`).
 *
 * Single source of truth for country-specific dataset attribution, population
 * phrasing, `#inp-guess` direction/language/placeholder, finalizing copy, and
 * How to Play examples so screens cannot drift out of sync.
 *
 * UI copy resolves against the active or requested UI locale (`"he"` | `"en"`),
 * while `#inp-guess` direction (`inputDir`) and script (`inputLang`) stay
 * strictly bound to the game country dataset (`"IL"` -> RTL/he, `"US"` -> LTR/en, etc.).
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
  const tokens = ui.copy[lang];
  const isHebrewScript = ui.constraintScript === "hebrew";

  return Object.freeze({
    code: descriptor.code,
    flag: ui.flag,
    shortLabel: tokens.short,
    datasetSourceShort: tokens.sourceShort,
    datasetName: tokens.datasetName,
    defaultNameCount,
    formatHomeBadge: (count?: number) => {
      const n = (count ?? defaultNameCount).toLocaleString(numLocale);
      return tr("country.homeBadge", {
        datasetName: tokens.badgeDatasetName,
        count: n,
        badgeQualifier: tokens.badgeQualifier,
      });
    },
    homeTagline: tr("country.homeTagline", {
      taglineAdjective: tokens.taglineAdjective,
      taglineLocation: tokens.taglineLocation,
    }),
    inCountryPhrase: tokens.inCountry,
    formatPeopleInCountry: (formattedCount: string) =>
      tr("country.peopleInCountry", {
        count: formattedCount,
        metricUnit: tokens.metricUnit,
        inCountry: tokens.inCountry,
      }),
    formatOnlyInCountry: (formattedCount: string, locale?: UiLocale) => {
      const effectiveLocale = locale ? resolveUiLocale(locale) : lang;
      if (effectiveLocale === "en" && !isDeferredEnglishCatalogLoaded()) {
        return ui.onlyInCountryEnFallback(formattedCount);
      }
      return tLocale(effectiveLocale, "country.onlyInCountry", {
        count: formattedCount,
        inCountry: ui.copy[effectiveLocale].inCountry,
      });
    },
    formatCountInCountry: (formattedCount: string) =>
      tr("country.countInCountry", {
        count: formattedCount,
        inCountry: tokens.inCountry,
      }),
    formatUltraRareBonus: (bonusPoints: number, threshold: number, namesList: string) =>
      tr("country.ultraRareBonus", {
        bonusPoints,
        threshold,
        metricUnit: tokens.metricUnit,
        inCountry: tokens.inCountry,
        namesList,
      }),
    inputDir: ui.inputDir,
    inputLang: ui.inputLang,
    get inputLabel() {
      return tr("country.inputLabel", { inputPrompt: tokens.inputPrompt });
    },
    get inputPlaceholder() {
      return tr("country.inputPlaceholder", {
        inputPrompt: tokens.inputPrompt,
        inputHint: tokens.inputHint,
        inputPlaceholderSuffix: tokens.inputPlaceholderSuffix,
      });
    },
    get openConstraintDescription() {
      return tr("country.openConstraint", { adjective: tokens.adjective });
    },
    get finalizingBannerText() {
      return tr("country.finalizingBanner", { datasetBannerName: tokens.datasetBannerName });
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
        classicTier: tr("lobby.mode.classic.tier", {
          packLabel: tokens.lobbyPackLabel,
          tierSuffix: tokens.lobbyTierSuffix,
        }),
        classicPreview: isHebrewScript
          ? tr("lobby.mode.classic.previewHebrew")
          : tr("lobby.mode.classic.previewLatin", {
              rulesQualifier: tokens.lobbyRulesQualifier,
              unisexQualifier: tokens.lobbyUnisexQualifier,
            }),
        spicyTier: tr("lobby.mode.spicy.tier", {
          packLabel: tokens.lobbyPackLabel,
          tierSuffix: tokens.lobbyTierSuffix,
        }),
        spicyPreview: isHebrewScript
          ? tr("lobby.mode.spicy.previewHebrew")
          : tr("lobby.mode.spicy.previewLatin", {
              rulesQualifier: tokens.lobbyRulesQualifier,
            }),
        nonePreview: tr("lobby.mode.none.preview", {
          openPreviewName: tokens.lobbyOpenPreviewName,
        }),
        customTier: tr("lobby.mode.custom.tier", {
          packLabel: tokens.lobbyPackLabel,
          tierSuffix: tokens.lobbyTierSuffix,
        }),
        customPreview: tr("lobby.mode.custom.preview", {
          rulesQualifier: tokens.lobbyRulesQualifier,
          customRulesQualifier: tokens.lobbyCustomRulesQualifier,
        }),
      });
    },
    get insightsButtonLabel() {
      return tr("country.insightsBtn", { source: tokens.sourceShort });
    },
    formatInsightsButtonAriaLabel: (name: string) =>
      tr("country.insightsBtnAria", { source: tokens.sourceShort, name }),
    get roundInsightsSwitcherAriaLabel() {
      return tr("country.roundInsightsAria", { source: tokens.sourceShort });
    },
    get podiumInsightsSwitcherAriaLabel() {
      return tr("country.podiumInsightsAria", { source: tokens.sourceShort });
    },
    get howToPlay() {
      return Object.freeze({
        step2Desc: tr("country.howToPlayStep2", {
          howToPlayStep2Pick: tokens.howToPlayStep2Pick,
          howToPlayStep2Location: tokens.howToPlayStep2Location,
        }),
        step4Desc: tr("country.howToPlayStep4", {
          threshold: ui.ultraRareThreshold,
          metricUnit: tokens.metricUnit,
          inCountry: tokens.inCountry,
        }),
        exampleHeading: tr("country.howToPlayHeading", {
          howToPlayDataset: tokens.howToPlayDataset,
          adjective: tokens.adjective,
          source: tokens.sourceShort,
        }),
        examples: Object.freeze<CountryHowToPlayExample[]>(
          ui.howToPlayExamples.map((example) => ({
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
