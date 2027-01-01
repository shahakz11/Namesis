/**
 * Typed client country descriptor registry (`Record<GameCountry, CountryDescriptor>`).
 *
 * Centralizes per-country dataset loaders, database capabilities, active constraint
 * sets, insights metadata, prefetch/offline policies, and locale interpolation tokens
 * so adding any new country code to `GAME_COUNTRIES` triggers TypeScript compile-time
 * exhaustiveness checks everywhere a descriptor entry is incomplete.
 *
 * Static imports are strictly limited to initial-bundle-safe leaf modules; heavy
 * per-country datasets remain behind lazy dynamic `import()` calls to preserve
 * isolated async chunks.
 */

import type { TranslationKey, UiLocale } from "@/i18n";
import type { ConstraintId } from "@/types";
import {
  type GameCountry,
  resolveGameCountry,
  SHARED_COUNTRIES,
  type SharedCountryConfig,
} from "../../shared/countries";
import { type CountryBootLocaleTokens, getCountryBootMeta } from "./countryBootMeta";
import {
  COUNTRY_DATASET_MANIFEST,
  type CountryFuzzyStrategy,
  type CountryInsightsDecadeSpec,
  type InsightsTupleLayout,
} from "./countryDatasetManifest";
import type { SortedNamesTable } from "./namesStore";

export type { CountryInsightsDecadeSpec };

interface CountryHowToPlayExampleSpec {
  readonly name: string;
  readonly fallbackCount: number;
  readonly badgeKey: TranslationKey;
  readonly badgeGlyph: string;
  readonly tone: string;
  readonly dir: "rtl" | "ltr";
}

interface CountryInsightsDescriptor {
  readonly available: boolean;
  readonly sourceNameKey: TranslationKey;
  readonly shortNameKey: TranslationKey;
  readonly yearRange: string;
  readonly metricKind: "residents" | "births";
  readonly hasSectors: boolean;
  readonly hebrewDefiniteArticlePrefix: boolean;
  readonly shareTriviaKey: TranslationKey;
  readonly totalBadgeKey: TranslationKey;
  readonly tupleLayout: InsightsTupleLayout;
  readonly decadeSpecs: readonly CountryInsightsDecadeSpec[];
}

interface CountryUiLocaleTokens extends CountryBootLocaleTokens {
  readonly sourceShort: string;
  readonly datasetName: string;
  readonly inCountry: string;
  readonly metricUnit: string;
  readonly adjective: string;
  readonly inputPrompt: string;
  readonly inputHint: string;
  readonly inputPlaceholderSuffix: string;
  readonly datasetBannerName: string;
  readonly howToPlayStep2Pick: string;
  readonly howToPlayStep2Location: string;
  readonly howToPlayDataset: string;
  readonly lobbyPackLabel: string;
  readonly lobbyTierSuffix: string;
  readonly lobbyRulesQualifier: string;
  readonly lobbyUnisexQualifier: string;
  readonly lobbyOpenPreviewName: string;
  readonly lobbyCustomRulesQualifier: string;
}

type CountryConstraintScript = "hebrew" | "latin";

interface CountryUiDescriptor {
  readonly flag: string;
  readonly copy: Readonly<Record<UiLocale, CountryUiLocaleTokens>>;
  readonly onlyInCountryEnFallback: (formattedCount: string) => string;
  readonly ultraRareThreshold: number;
  readonly constraintScript: CountryConstraintScript;
  readonly inputDir: "rtl" | "ltr";
  readonly inputLang: string;
  readonly explorerSearchPlaceholderKey: TranslationKey;
  readonly howToPlayExamples: readonly CountryHowToPlayExampleSpec[];
}

interface CountryDatabaseCapabilities {
  readonly defaultSkipNetwork: boolean;
  readonly supportsRemoteFallback: boolean;
  readonly fuzzyStrategy: CountryFuzzyStrategy;
  readonly supportsLatinCaseFallback: boolean;
  readonly hasBundledOfflineCoreDataset: boolean;
  readonly supportsIdleDatasetPrefetch: boolean;
}

export interface CountryDescriptor {
  readonly code: GameCountry;
  readonly shared: SharedCountryConfig;
  readonly defaultNameCount: number;
  readonly activeConstraintIds: readonly ConstraintId[];
  readonly activeConstraintIdSet: ReadonlySet<string>;
  readonly database: CountryDatabaseCapabilities;
  readonly loadDb: () => Promise<Readonly<Record<string, number>>>;
  readonly loadTable: () => Promise<SortedNamesTable>;
  readonly insights: CountryInsightsDescriptor;
  readonly ui: CountryUiDescriptor;
}

function buildLocaleCopy(
  bootCopy: Readonly<Record<UiLocale, CountryBootLocaleTokens>>,
  extra: Readonly<Record<UiLocale, Omit<CountryUiLocaleTokens, keyof CountryBootLocaleTokens>>>,
): Readonly<Record<UiLocale, CountryUiLocaleTokens>> {
  return Object.freeze({
    he: Object.freeze({ ...bootCopy.he, ...extra.he }),
    en: Object.freeze({ ...bootCopy.en, ...extra.en }),
  });
}

type CountryManifestEntry = (typeof COUNTRY_DATASET_MANIFEST)[GameCountry];

function buildDatabaseCapabilities(
  manifest: CountryManifestEntry,
  overrides?: {
    defaultSkipNetwork?: boolean;
    supportsRemoteFallback?: boolean;
    supportsLatinCaseFallback?: boolean;
  },
): CountryDatabaseCapabilities {
  return Object.freeze({
    defaultSkipNetwork: overrides?.defaultSkipNetwork ?? true,
    supportsRemoteFallback: overrides?.supportsRemoteFallback ?? false,
    fuzzyStrategy: manifest.fuzzyStrategy,
    supportsLatinCaseFallback: overrides?.supportsLatinCaseFallback ?? false,
    hasBundledOfflineCoreDataset: manifest.offlinePackPolicy === "default",
    supportsIdleDatasetPrefetch: manifest.idlePrefetchEligible,
  });
}

function buildInsightsDescriptor(
  manifest: CountryManifestEntry,
  hebrewDefiniteArticlePrefix = false,
): CountryInsightsDescriptor {
  return Object.freeze({
    available: true,
    sourceNameKey: manifest.insights.sourceNameKey,
    shortNameKey: manifest.insights.shortNameKey,
    yearRange: manifest.insights.yearRange,
    metricKind: manifest.insights.metricKind,
    hasSectors: manifest.insights.tupleLayout === "sectors",
    hebrewDefiniteArticlePrefix,
    shareTriviaKey: manifest.insights.shareTriviaKey,
    totalBadgeKey: manifest.insights.totalBadgeKey,
    tupleLayout: manifest.insights.tupleLayout,
    decadeSpecs: manifest.insights.decadeSpecs,
  });
}

const IL_BOOT = getCountryBootMeta("IL");
const US_BOOT = getCountryBootMeta("US");
const GB_BOOT = getCountryBootMeta("GB");
const FR_BOOT = getCountryBootMeta("FR");
const CA_BOOT = getCountryBootMeta("CA");
const IE_BOOT = getCountryBootMeta("IE");
const IL_MANIFEST = COUNTRY_DATASET_MANIFEST.IL;
const US_MANIFEST = COUNTRY_DATASET_MANIFEST.US;
const GB_MANIFEST = COUNTRY_DATASET_MANIFEST.GB;
const FR_MANIFEST = COUNTRY_DATASET_MANIFEST.FR;
const CA_MANIFEST = COUNTRY_DATASET_MANIFEST.CA;
const IE_MANIFEST = COUNTRY_DATASET_MANIFEST.IE;

const IL_COPY = buildLocaleCopy(IL_BOOT.bootCopy, {
  he: {
    sourceShort: "למ״ס",
    datasetName: "מאגר הלמ״ס המלא",
    inCountry: "בישראל",
    metricUnit: "אנשים",
    adjective: "ישראלי",
    inputPrompt: "בעברית",
    inputHint: "",
    inputPlaceholderSuffix: " בעברית",
    datasetBannerName: "מאגר הלמ״ס",
    howToPlayStep2Pick: "ישראלי אמיתי",
    howToPlayStep2Location: " בארץ",
    howToPlayDataset: "ישראלי",
    lobbyPackLabel: "IL",
    lobbyTierSuffix: "",
    lobbyRulesQualifier: "",
    lobbyUnisexQualifier: "",
    lobbyOpenPreviewName: "תקין בעברית",
    lobbyCustomRulesQualifier: "",
  },
  en: {
    sourceShort: "CBS",
    datasetName: "Israeli CBS Names Dataset",
    inCountry: "in Israel",
    metricUnit: "people",
    adjective: "Israeli",
    inputPrompt: "a Hebrew",
    inputHint: "",
    inputPlaceholderSuffix: "",
    datasetBannerName: "Israeli CBS",
    howToPlayStep2Pick: "Israeli first name",
    howToPlayStep2Location: " in Israel",
    howToPlayDataset: "Israeli",
    lobbyPackLabel: "IL",
    lobbyTierSuffix: "",
    lobbyRulesQualifier: "Hebrew",
    lobbyUnisexQualifier: "",
    lobbyOpenPreviewName: "Israeli Hebrew first name",
    lobbyCustomRulesQualifier: "",
  },
});

const US_COPY = buildLocaleCopy(US_BOOT.bootCopy, {
  he: {
    sourceShort: "SSA",
    datasetName: "מאגר השמות האמריקאי (SSA)",
    inCountry: "בארה״ב",
    metricUnit: "אנשים",
    adjective: "אמריקאי",
    inputPrompt: "באנגלית",
    inputHint: "",
    inputPlaceholderSuffix: " באנגלית",
    datasetBannerName: "מאגר השמות של ארה״ב (SSA)",
    howToPlayStep2Pick: "אמריקאי אמיתי באנגלית",
    howToPlayStep2Location: " בארה״ב",
    howToPlayDataset: "אמריקאי",
    lobbyPackLabel: "US",
    lobbyTierSuffix: " (ארה״ב)",
    lobbyRulesQualifier: "באנגלית",
    lobbyUnisexQualifier: "",
    lobbyOpenPreviewName: "תקין באנגלית (ארה״ב)",
    lobbyCustomRulesQualifier: " באנגלית",
  },
  en: {
    sourceShort: "SSA",
    datasetName: "US SSA Names Dataset",
    inCountry: "in the US",
    metricUnit: "people",
    adjective: "US",
    inputPrompt: "an English",
    inputHint: "",
    inputPlaceholderSuffix: "",
    datasetBannerName: "US SSA",
    howToPlayStep2Pick: "US first name in English",
    howToPlayStep2Location: " in the US",
    howToPlayDataset: "US",
    lobbyPackLabel: "US",
    lobbyTierSuffix: "",
    lobbyRulesQualifier: "English",
    lobbyUnisexQualifier: "US",
    lobbyOpenPreviewName: "US English first name",
    lobbyCustomRulesQualifier: "",
  },
});

const GB_COPY = buildLocaleCopy(GB_BOOT.bootCopy, {
  he: {
    sourceShort: "ONS · NRS · NISRA",
    datasetName: "מאגר השמות הבריטי (ONS · NRS · NISRA)",
    inCountry: "בבריטניה",
    metricUnit: "לידות",
    adjective: "בריטי",
    inputPrompt: "באנגלית (בריטניה)",
    inputHint: "",
    inputPlaceholderSuffix: " באנגלית",
    datasetBannerName: "מאגר השמות של בריטניה (ONS · NRS · NISRA)",
    howToPlayStep2Pick: "בריטי אמיתי",
    howToPlayStep2Location: " בבריטניה",
    howToPlayDataset: "בריטי",
    lobbyPackLabel: "UK",
    lobbyTierSuffix: " (בריטניה)",
    lobbyRulesQualifier: "לבריטניה",
    lobbyUnisexQualifier: "",
    lobbyOpenPreviewName: "בריטי תקין",
    lobbyCustomRulesQualifier: " לבריטניה",
  },
  en: {
    sourceShort: "ONS · NRS · NISRA",
    datasetName: "UK Names Dataset (ONS · NRS · NISRA)",
    inCountry: "in the UK",
    metricUnit: "births",
    adjective: "UK",
    inputPrompt: "a UK",
    inputHint: "",
    inputPlaceholderSuffix: "",
    datasetBannerName: "UK (ONS · NRS · NISRA)",
    howToPlayStep2Pick: "UK first name",
    howToPlayStep2Location: " in the UK",
    howToPlayDataset: "UK",
    lobbyPackLabel: "UK",
    lobbyTierSuffix: "",
    lobbyRulesQualifier: "UK",
    lobbyUnisexQualifier: "UK",
    lobbyOpenPreviewName: "UK first name",
    lobbyCustomRulesQualifier: "",
  },
});

const FR_COPY = buildLocaleCopy(FR_BOOT.bootCopy, {
  he: {
    sourceShort: "INSEE",
    datasetName: "מאגר השמות הצרפתי (INSEE)",
    inCountry: "בצרפת",
    metricUnit: "לידות",
    adjective: "צרפתי",
    inputPrompt: "בצרפתית",
    inputHint: "",
    inputPlaceholderSuffix: " (למשל Chloé או Chloe)",
    datasetBannerName: "מאגר השמות של צרפת (INSEE)",
    howToPlayStep2Pick: "צרפתי אמיתי (עם או בלי אקסנטים)",
    howToPlayStep2Location: " בצרפת",
    howToPlayDataset: "צרפתי",
    lobbyPackLabel: "France",
    lobbyTierSuffix: " (צרפת)",
    lobbyRulesQualifier: "לצרפת",
    lobbyUnisexQualifier: "",
    lobbyOpenPreviewName: "צרפתי תקין (עם או בלי אקסנטים)",
    lobbyCustomRulesQualifier: " לצרפת",
  },
  en: {
    sourceShort: "INSEE",
    datasetName: "France INSEE Names Dataset",
    inCountry: "in France",
    metricUnit: "births",
    adjective: "French",
    inputPrompt: "a French",
    inputHint: " (e.g. Chloé or Chloe)",
    inputPlaceholderSuffix: "",
    datasetBannerName: "France INSEE",
    howToPlayStep2Pick: "French first name (accented or plain ASCII)",
    howToPlayStep2Location: " in France",
    howToPlayDataset: "France",
    lobbyPackLabel: "France",
    lobbyTierSuffix: "",
    lobbyRulesQualifier: "French",
    lobbyUnisexQualifier: "French",
    lobbyOpenPreviewName: "French first name (accented or plain ASCII)",
    lobbyCustomRulesQualifier: "",
  },
});

const CA_COPY = buildLocaleCopy(CA_BOOT.bootCopy, {
  he: {
    sourceShort: "Statistics Canada",
    datasetName: "מאגר השמות הקנדי (Statistics Canada)",
    inCountry: "בקנדה",
    metricUnit: "לידות",
    adjective: "קנדי",
    inputPrompt: "באנגלית או צרפתית (קנדה)",
    inputHint: "",
    inputPlaceholderSuffix: " (למשל Chloé או William)",
    datasetBannerName: "מאגר השמות של קנדה (Statistics Canada)",
    howToPlayStep2Pick: "קנדי אמיתי (עם או בלי אקסנטים)",
    howToPlayStep2Location: " בקנדה",
    howToPlayDataset: "קנדי",
    lobbyPackLabel: "Canada",
    lobbyTierSuffix: " (קנדה)",
    lobbyRulesQualifier: "לקנדה",
    lobbyUnisexQualifier: "",
    lobbyOpenPreviewName: "קנדי תקין (עם או בלי אקסנטים)",
    lobbyCustomRulesQualifier: " לקנדה",
  },
  en: {
    sourceShort: "Statistics Canada",
    datasetName: "Canada Statistics Canada Dataset",
    inCountry: "in Canada",
    metricUnit: "births",
    adjective: "Canadian",
    inputPrompt: "a Canadian",
    inputHint: " (e.g. Chloé or Chloe)",
    inputPlaceholderSuffix: "",
    datasetBannerName: "Statistics Canada",
    howToPlayStep2Pick: "Canadian first name (accented or plain ASCII)",
    howToPlayStep2Location: " in Canada",
    howToPlayDataset: "Canadian",
    lobbyPackLabel: "Canada",
    lobbyTierSuffix: "",
    lobbyRulesQualifier: "Canadian",
    lobbyUnisexQualifier: "Canadian",
    lobbyOpenPreviewName: "Canadian first name (accented or plain ASCII)",
    lobbyCustomRulesQualifier: "",
  },
});

const IE_COPY = buildLocaleCopy(IE_BOOT.bootCopy, {
  he: {
    sourceShort: "CSO Ireland",
    datasetName: "מאגר השמות האירי (CSO)",
    inCountry: "באירלנד",
    metricUnit: "לידות",
    adjective: "אירי",
    inputPrompt: "באנגלית או אירית",
    inputHint: "",
    inputPlaceholderSuffix: " (למשל Seán או Siobhán)",
    datasetBannerName: "מאגר השמות של אירלנד (CSO)",
    howToPlayStep2Pick: "אירי אמיתי (עם או בלי פאדה)",
    howToPlayStep2Location: " באירלנד",
    howToPlayDataset: "אירי",
    lobbyPackLabel: "Ireland",
    lobbyTierSuffix: " (אירלנד)",
    lobbyRulesQualifier: "לאירלנד",
    lobbyUnisexQualifier: "",
    lobbyOpenPreviewName: "אירי תקין (עם או בלי פאדה)",
    lobbyCustomRulesQualifier: " לאירלנד",
  },
  en: {
    sourceShort: "CSO Ireland",
    datasetName: "Ireland CSO Names Dataset",
    inCountry: "in Ireland",
    metricUnit: "births",
    adjective: "Irish",
    inputPrompt: "an Irish",
    inputHint: " (e.g. Seán or Sean)",
    inputPlaceholderSuffix: "",
    datasetBannerName: "CSO Ireland",
    howToPlayStep2Pick: "Irish first name (with or without fada)",
    howToPlayStep2Location: " in Ireland",
    howToPlayDataset: "Irish",
    lobbyPackLabel: "Ireland",
    lobbyTierSuffix: "",
    lobbyRulesQualifier: "Irish",
    lobbyUnisexQualifier: "Irish",
    lobbyOpenPreviewName: "Irish first name (with or without fada)",
    lobbyCustomRulesQualifier: "",
  },
});

export const COUNTRY_REGISTRY: Readonly<Record<GameCountry, CountryDescriptor>> = Object.freeze({
  IL: Object.freeze({
    code: "IL",
    shared: SHARED_COUNTRIES.IL,
    defaultNameCount: IL_BOOT.nameCount,
    activeConstraintIds: IL_BOOT.constraints,
    activeConstraintIdSet: IL_BOOT.constraintSet,
    database: buildDatabaseCapabilities(IL_MANIFEST, {
      defaultSkipNetwork: false,
      supportsRemoteFallback: true,
      supportsLatinCaseFallback: true,
    }),
    loadDb: async () => (await import("./loadIlNamesDb")).loadIlNamesDbData(),
    loadTable: async () => (await import("./loadIlNamesDb")).loadIlNamesDbTable(),
    insights: buildInsightsDescriptor(IL_MANIFEST, true),
    ui: Object.freeze({
      flag: IL_BOOT.flag,
      copy: IL_COPY,
      onlyInCountryEnFallback: (formattedCount: string) =>
        `only ${formattedCount} ${IL_COPY.en.inCountry}`,
      ultraRareThreshold: 15,
      constraintScript: "hebrew",
      inputDir: "rtl",
      inputLang: "he",
      explorerSearchPlaceholderKey: "modals.explorer.searchPlaceholderIl",
      howToPlayExamples: Object.freeze<CountryHowToPlayExampleSpec[]>([
        Object.freeze({
          name: "דוד",
          fallbackCount: 97354,
          badgeKey: "country.example.tooCommon",
          badgeGlyph: "😅",
          tone: "border-rose-400/30 bg-rose-500/10 text-rose-200",
          dir: "rtl",
        }),
        Object.freeze({
          name: "עתליה",
          fallbackCount: 615,
          badgeKey: "country.example.greatPick",
          badgeGlyph: "✨",
          tone: "border-amber-400/35 bg-amber-500/10 text-amber-200",
          dir: "rtl",
        }),
        Object.freeze({
          name: "מתושלח",
          fallbackCount: 5,
          badgeKey: "country.example.ultraRare",
          badgeGlyph: "💎",
          tone: "border-violet-400/45 bg-violet-500/15 text-violet-200",
          dir: "rtl",
        }),
      ]),
    }),
  }),
  US: Object.freeze({
    code: "US",
    shared: SHARED_COUNTRIES.US,
    defaultNameCount: US_BOOT.nameCount,
    activeConstraintIds: US_BOOT.constraints,
    activeConstraintIdSet: US_BOOT.constraintSet,
    database: buildDatabaseCapabilities(US_MANIFEST),
    loadDb: async () => (await import("./usa/loadUsaNamesDb")).loadUsaNamesDbData(),
    loadTable: async () => (await import("./usa/loadUsaNamesDb")).loadUsaNamesDbTable(),
    insights: buildInsightsDescriptor(US_MANIFEST),
    ui: Object.freeze({
      flag: US_BOOT.flag,
      copy: US_COPY,
      onlyInCountryEnFallback: (formattedCount: string) =>
        `only ${formattedCount} ${US_COPY.en.inCountry}`,
      ultraRareThreshold: 50,
      constraintScript: "latin",
      inputDir: "ltr",
      inputLang: "en",
      explorerSearchPlaceholderKey: "modals.explorer.searchPlaceholderUs",
      howToPlayExamples: Object.freeze<CountryHowToPlayExampleSpec[]>([
        Object.freeze({
          name: "James",
          fallbackCount: 5274520,
          badgeKey: "country.example.tooCommon",
          badgeGlyph: "😅",
          tone: "border-rose-400/30 bg-rose-500/10 text-rose-200",
          dir: "ltr",
        }),
        Object.freeze({
          name: "Calliope",
          fallbackCount: 6098,
          badgeKey: "country.example.greatPick",
          badgeGlyph: "✨",
          tone: "border-amber-400/35 bg-amber-500/10 text-amber-200",
          dir: "ltr",
        }),
        Object.freeze({
          name: "Methuselah",
          fallbackCount: 5,
          badgeKey: "country.example.ultraRare",
          badgeGlyph: "💎",
          tone: "border-violet-400/45 bg-violet-500/15 text-violet-200",
          dir: "ltr",
        }),
      ]),
    }),
  }),
  GB: Object.freeze({
    code: "GB",
    shared: SHARED_COUNTRIES.GB,
    defaultNameCount: GB_BOOT.nameCount,
    activeConstraintIds: GB_BOOT.constraints,
    activeConstraintIdSet: GB_BOOT.constraintSet,
    database: buildDatabaseCapabilities(GB_MANIFEST),
    loadDb: async () => (await import("./uk/loadUkNamesDb")).loadUkNamesDbData(),
    loadTable: async () => (await import("./uk/loadUkNamesDb")).loadUkNamesDbTable(),
    insights: buildInsightsDescriptor(GB_MANIFEST),
    ui: Object.freeze({
      flag: GB_BOOT.flag,
      copy: GB_COPY,
      onlyInCountryEnFallback: (formattedCount: string) =>
        `only ${formattedCount} ${GB_COPY.en.inCountry}`,
      ultraRareThreshold: 15,
      constraintScript: "latin",
      inputDir: "ltr",
      inputLang: "en",
      explorerSearchPlaceholderKey: "modals.explorer.searchPlaceholderGb",
      howToPlayExamples: Object.freeze<CountryHowToPlayExampleSpec[]>([
        Object.freeze({
          name: "Jack",
          fallbackCount: 216053,
          badgeKey: "country.example.tooCommon",
          badgeGlyph: "😅",
          tone: "border-rose-400/30 bg-rose-500/10 text-rose-200",
          dir: "ltr",
        }),
        Object.freeze({
          name: "Zephyr",
          fallbackCount: 434,
          badgeKey: "country.example.greatPick",
          badgeGlyph: "✨",
          tone: "border-amber-400/35 bg-amber-500/10 text-amber-200",
          dir: "ltr",
        }),
        Object.freeze({
          name: "Zyren",
          fallbackCount: 3,
          badgeKey: "country.example.ultraRare",
          badgeGlyph: "💎",
          tone: "border-violet-400/45 bg-violet-500/15 text-violet-200",
          dir: "ltr",
        }),
      ]),
    }),
  }),
  FR: Object.freeze({
    code: "FR",
    shared: SHARED_COUNTRIES.FR,
    defaultNameCount: FR_BOOT.nameCount,
    activeConstraintIds: FR_BOOT.constraints,
    activeConstraintIdSet: FR_BOOT.constraintSet,
    database: buildDatabaseCapabilities(FR_MANIFEST),
    loadDb: async () => (await import("./fr/loadFrNamesDb")).loadFrNamesDbData(),
    loadTable: async () => (await import("./fr/loadFrNamesDb")).loadFrNamesDbTable(),
    insights: buildInsightsDescriptor(FR_MANIFEST),
    ui: Object.freeze({
      flag: FR_BOOT.flag,
      copy: FR_COPY,
      onlyInCountryEnFallback: (formattedCount: string) =>
        `only ${formattedCount} ${FR_COPY.en.inCountry}`,
      ultraRareThreshold: 30,
      constraintScript: "latin",
      inputDir: "ltr",
      inputLang: "fr",
      explorerSearchPlaceholderKey: "modals.explorer.searchPlaceholderFr",
      howToPlayExamples: Object.freeze<CountryHowToPlayExampleSpec[]>([
        Object.freeze({
          name: "Marie",
          fallbackCount: 2256975,
          badgeKey: "country.example.tooCommon",
          badgeGlyph: "😅",
          tone: "border-rose-400/30 bg-rose-500/10 text-rose-200",
          dir: "ltr",
        }),
        Object.freeze({
          name: "Anne-France",
          fallbackCount: 1000,
          badgeKey: "country.example.greatPick",
          badgeGlyph: "✨",
          tone: "border-amber-400/35 bg-amber-500/10 text-amber-200",
          dir: "ltr",
        }),
        Object.freeze({
          name: "Émée",
          fallbackCount: 5,
          badgeKey: "country.example.ultraRare",
          badgeGlyph: "💎",
          tone: "border-violet-400/45 bg-violet-500/15 text-violet-200",
          dir: "ltr",
        }),
      ]),
    }),
  }),
  CA: Object.freeze({
    code: "CA",
    shared: SHARED_COUNTRIES.CA,
    defaultNameCount: CA_BOOT.nameCount,
    activeConstraintIds: CA_BOOT.constraints,
    activeConstraintIdSet: CA_BOOT.constraintSet,
    database: buildDatabaseCapabilities(CA_MANIFEST),
    loadDb: async () => (await import("./ca/loadCaNamesDb")).loadCaNamesDbData(),
    loadTable: async () => (await import("./ca/loadCaNamesDb")).loadCaNamesDbTable(),
    insights: buildInsightsDescriptor(CA_MANIFEST),
    ui: Object.freeze({
      flag: CA_BOOT.flag,
      copy: CA_COPY,
      onlyInCountryEnFallback: (formattedCount: string) =>
        `only ${formattedCount} ${CA_COPY.en.inCountry}`,
      ultraRareThreshold: 35,
      constraintScript: "latin",
      inputDir: "ltr",
      inputLang: "en",
      explorerSearchPlaceholderKey: "modals.explorer.searchPlaceholderCa",
      howToPlayExamples: Object.freeze<CountryHowToPlayExampleSpec[]>([
        Object.freeze({
          name: "William",
          fallbackCount: 68025,
          badgeKey: "country.example.tooCommon",
          badgeGlyph: "😅",
          tone: "border-rose-400/30 bg-rose-500/10 text-rose-200",
          dir: "ltr",
        }),
        Object.freeze({
          name: "Zephyr",
          fallbackCount: 351,
          badgeKey: "country.example.greatPick",
          badgeGlyph: "✨",
          tone: "border-amber-400/35 bg-amber-500/10 text-amber-200",
          dir: "ltr",
        }),
        Object.freeze({
          name: "Aabir",
          fallbackCount: 5,
          badgeKey: "country.example.ultraRare",
          badgeGlyph: "💎",
          tone: "border-violet-400/45 bg-violet-500/15 text-violet-200",
          dir: "ltr",
        }),
      ]),
    }),
  }),
  IE: Object.freeze({
    code: "IE",
    shared: SHARED_COUNTRIES.IE,
    defaultNameCount: IE_BOOT.nameCount,
    activeConstraintIds: IE_BOOT.constraints,
    activeConstraintIdSet: IE_BOOT.constraintSet,
    database: buildDatabaseCapabilities(IE_MANIFEST),
    loadDb: async () => (await import("./ie/loadIeNamesDb")).loadIeNamesDbData(),
    loadTable: async () => (await import("./ie/loadIeNamesDb")).loadIeNamesDbTable(),
    insights: buildInsightsDescriptor(IE_MANIFEST),
    ui: Object.freeze({
      flag: IE_BOOT.flag,
      copy: IE_COPY,
      onlyInCountryEnFallback: (formattedCount: string) =>
        `only ${formattedCount} ${IE_COPY.en.inCountry}`,
      ultraRareThreshold: 20,
      constraintScript: "latin",
      inputDir: "ltr",
      inputLang: "en",
      explorerSearchPlaceholderKey: "modals.explorer.searchPlaceholderIe",
      howToPlayExamples: Object.freeze<CountryHowToPlayExampleSpec[]>([
        Object.freeze({
          name: "John",
          fallbackCount: 73225,
          badgeKey: "country.example.tooCommon",
          badgeGlyph: "😅",
          tone: "border-rose-400/30 bg-rose-500/10 text-rose-200",
          dir: "ltr",
        }),
        Object.freeze({
          name: "Croíadh",
          fallbackCount: 211,
          badgeKey: "country.example.greatPick",
          badgeGlyph: "✨",
          tone: "border-amber-400/35 bg-amber-500/10 text-amber-200",
          dir: "ltr",
        }),
        Object.freeze({
          name: "Abigeál",
          fallbackCount: 3,
          badgeKey: "country.example.ultraRare",
          badgeGlyph: "💎",
          tone: "border-violet-400/45 bg-violet-500/15 text-violet-200",
          dir: "ltr",
        }),
      ]),
    }),
  }),
});

export function getCountryDescriptor(country?: GameCountry | null): CountryDescriptor {
  return COUNTRY_REGISTRY[resolveGameCountry(country)];
}
