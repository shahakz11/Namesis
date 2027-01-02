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
import { getCountryBootMeta } from "./countryBootMeta";
import {
  COUNTRY_DATASET_MANIFEST,
  type CountryFuzzyStrategy,
  type CountryInsightsDecadeSpec,
  type InsightsTupleLayout,
} from "./countryDatasetManifest";
import { type CountryRarityExample, getCountryRarityExamples } from "./countryRarityExamples";
import { COUNTRY_UI_COPY, type CountryUiLocaleTokens } from "./countryRegistryCopy";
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

const TONE_COMMON = "border-rose-400/30 bg-rose-500/10 text-rose-200";
const TONE_GREAT = "border-amber-400/35 bg-amber-500/10 text-amber-200";
const TONE_ULTRA = "border-violet-400/45 bg-violet-500/15 text-violet-200";

function buildHowToPlayExamples(
  examples: readonly [CountryRarityExample, CountryRarityExample, CountryRarityExample],
  dir: "rtl" | "ltr",
): readonly CountryHowToPlayExampleSpec[] {
  const [common, great, ultra] = examples;
  return Object.freeze([
    Object.freeze({
      name: common.name,
      fallbackCount: common.fallbackCount,
      badgeKey: "country.example.tooCommon",
      badgeGlyph: "😅",
      tone: TONE_COMMON,
      dir,
    }),
    Object.freeze({
      name: great.name,
      fallbackCount: great.fallbackCount,
      badgeKey: "country.example.greatPick",
      badgeGlyph: "✨",
      tone: TONE_GREAT,
      dir,
    }),
    Object.freeze({
      name: ultra.name,
      fallbackCount: ultra.fallbackCount,
      badgeKey: "country.example.ultraRare",
      badgeGlyph: "💎",
      tone: TONE_ULTRA,
      dir,
    }),
  ]);
}

function buildCountryDescriptor(config: {
  readonly code: GameCountry;
  readonly loadDb: () => Promise<Readonly<Record<string, number>>>;
  readonly loadTable: () => Promise<SortedNamesTable>;
  readonly databaseOverrides?: {
    defaultSkipNetwork?: boolean;
    supportsRemoteFallback?: boolean;
    supportsLatinCaseFallback?: boolean;
  };
  readonly hebrewDefiniteArticlePrefix?: boolean;
  readonly ultraRareThreshold: number;
  readonly constraintScript: CountryConstraintScript;
  readonly explorerSearchPlaceholderKey: TranslationKey;
}): CountryDescriptor {
  const boot = getCountryBootMeta(config.code);
  const rarityMeta = getCountryRarityExamples(config.code);
  const manifest = COUNTRY_DATASET_MANIFEST[config.code];
  const copy = COUNTRY_UI_COPY[config.code];
  return Object.freeze({
    code: config.code,
    shared: SHARED_COUNTRIES[config.code],
    defaultNameCount: boot.nameCount,
    activeConstraintIds: boot.constraints,
    activeConstraintIdSet: boot.constraintSet,
    database: buildDatabaseCapabilities(manifest, config.databaseOverrides),
    loadDb: config.loadDb,
    loadTable: config.loadTable,
    insights: buildInsightsDescriptor(manifest, config.hebrewDefiniteArticlePrefix ?? false),
    ui: Object.freeze({
      flag: boot.flag,
      copy,
      onlyInCountryEnFallback: (formattedCount: string) =>
        `only ${formattedCount} ${copy.en.inCountry}`,
      ultraRareThreshold: config.ultraRareThreshold,
      constraintScript: config.constraintScript,
      inputDir: rarityMeta.inputDir,
      inputLang: rarityMeta.inputLang,
      explorerSearchPlaceholderKey: config.explorerSearchPlaceholderKey,
      howToPlayExamples: buildHowToPlayExamples(rarityMeta.rarityExamples, rarityMeta.inputDir),
    }),
  });
}

export const COUNTRY_REGISTRY: Readonly<Record<GameCountry, CountryDescriptor>> = Object.freeze({
  IL: buildCountryDescriptor({
    code: "IL",
    databaseOverrides: {
      defaultSkipNetwork: false,
      supportsRemoteFallback: true,
      supportsLatinCaseFallback: true,
    },
    hebrewDefiniteArticlePrefix: true,
    loadDb: async () => (await import("./loadIlNamesDb")).loadIlNamesDbData(),
    loadTable: async () => (await import("./loadIlNamesDb")).loadIlNamesDbTable(),
    ultraRareThreshold: 15,
    constraintScript: "hebrew",
    explorerSearchPlaceholderKey: "modals.explorer.searchPlaceholderIl",
  }),
  US: buildCountryDescriptor({
    code: "US",
    loadDb: async () => (await import("./usa/loadUsaNamesDb")).loadUsaNamesDbData(),
    loadTable: async () => (await import("./usa/loadUsaNamesDb")).loadUsaNamesDbTable(),
    ultraRareThreshold: 50,
    constraintScript: "latin",
    explorerSearchPlaceholderKey: "modals.explorer.searchPlaceholderUs",
  }),
  GB: buildCountryDescriptor({
    code: "GB",
    loadDb: async () => (await import("./uk/loadUkNamesDb")).loadUkNamesDbData(),
    loadTable: async () => (await import("./uk/loadUkNamesDb")).loadUkNamesDbTable(),
    ultraRareThreshold: 15,
    constraintScript: "latin",
    explorerSearchPlaceholderKey: "modals.explorer.searchPlaceholderGb",
  }),
  FR: buildCountryDescriptor({
    code: "FR",
    loadDb: async () => (await import("./fr/loadFrNamesDb")).loadFrNamesDbData(),
    loadTable: async () => (await import("./fr/loadFrNamesDb")).loadFrNamesDbTable(),
    ultraRareThreshold: 30,
    constraintScript: "latin",
    explorerSearchPlaceholderKey: "modals.explorer.searchPlaceholderFr",
  }),
  CA: buildCountryDescriptor({
    code: "CA",
    loadDb: async () => (await import("./ca/loadCaNamesDb")).loadCaNamesDbData(),
    loadTable: async () => (await import("./ca/loadCaNamesDb")).loadCaNamesDbTable(),
    ultraRareThreshold: 35,
    constraintScript: "latin",
    explorerSearchPlaceholderKey: "modals.explorer.searchPlaceholderCa",
  }),
  IE: buildCountryDescriptor({
    code: "IE",
    loadDb: async () => (await import("./ie/loadIeNamesDb")).loadIeNamesDbData(),
    loadTable: async () => (await import("./ie/loadIeNamesDb")).loadIeNamesDbTable(),
    ultraRareThreshold: 20,
    constraintScript: "latin",
    explorerSearchPlaceholderKey: "modals.explorer.searchPlaceholderIe",
  }),
  CH: buildCountryDescriptor({
    code: "CH",
    loadDb: async () => (await import("./ch/loadChNamesDb")).loadChNamesDbData(),
    loadTable: async () => (await import("./ch/loadChNamesDb")).loadChNamesDbTable(),
    ultraRareThreshold: 7,
    constraintScript: "latin",
    explorerSearchPlaceholderKey: "modals.explorer.searchPlaceholderCh",
  }),
  AT: buildCountryDescriptor({
    code: "AT",
    loadDb: async () => (await import("./at/loadAtNamesDb")).loadAtNamesDbData(),
    loadTable: async () => (await import("./at/loadAtNamesDb")).loadAtNamesDbTable(),
    ultraRareThreshold: 5,
    constraintScript: "latin",
    explorerSearchPlaceholderKey: "modals.explorer.searchPlaceholderAt",
  }),
});

export function getCountryDescriptor(country?: GameCountry | null): CountryDescriptor {
  return COUNTRY_REGISTRY[resolveGameCountry(country)];
}
