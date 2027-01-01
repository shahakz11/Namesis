/**
 * Typed client country descriptor registry (`Record<GameCountry, CountryDescriptor>`).
 *
 * Centralizes per-country dataset loaders, database capabilities, active constraint
 * sets, insights metadata, prefetch/offline policies, and UI copy keys so adding any
 * new country code to `GAME_COUNTRIES` triggers TypeScript compile-time exhaustiveness
 * checks everywhere a descriptor entry is incomplete.
 *
 * Static imports are strictly limited to initial-bundle-safe leaf modules; heavy
 * per-country datasets remain behind lazy dynamic `import()` calls to preserve
 * isolated async chunks.
 */

import type { TranslationKey } from "@/i18n";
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

interface CountryLobbyModeKeys {
  readonly classicTier: TranslationKey;
  readonly classicPreview: TranslationKey;
  readonly spicyTier: TranslationKey;
  readonly spicyPreview: TranslationKey;
  readonly nonePreview: TranslationKey;
  readonly customTier: TranslationKey;
  readonly customPreview: TranslationKey;
}

interface CountryUiDescriptor {
  readonly flag: string;
  readonly shortLabelKey: TranslationKey;
  readonly datasetSourceShortKey: TranslationKey;
  readonly datasetNameKey: TranslationKey;
  readonly homeBadgeKey: TranslationKey;
  readonly homeTaglineKey: TranslationKey;
  readonly inCountryKey: TranslationKey;
  readonly peopleInCountryKey: TranslationKey;
  readonly onlyInCountryKey: TranslationKey;
  readonly onlyInCountryEnFallback: (formattedCount: string) => string;
  readonly countInCountryKey: TranslationKey;
  readonly ultraRareBonusKey: TranslationKey;
  readonly inputDir: "rtl" | "ltr";
  readonly inputLang: string;
  readonly inputLabelKey: TranslationKey;
  readonly inputPlaceholderKey: TranslationKey;
  readonly openConstraintKey: TranslationKey;
  readonly finalizingBannerKey: TranslationKey;
  readonly insightsButtonKey: TranslationKey;
  readonly insightsButtonAriaKey: TranslationKey;
  readonly roundInsightsAriaKey: TranslationKey;
  readonly podiumInsightsAriaKey: TranslationKey;
  readonly explorerSearchPlaceholderKey: TranslationKey;
  readonly howToPlay: {
    readonly step2DescKey: TranslationKey;
    readonly step4DescKey: TranslationKey;
    readonly exampleHeadingKey: TranslationKey;
    readonly examples: readonly CountryHowToPlayExampleSpec[];
  };
  readonly lobbyModeKeys: CountryLobbyModeKeys;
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

const IL_BOOT = getCountryBootMeta("IL");
const US_BOOT = getCountryBootMeta("US");
const IL_MANIFEST = COUNTRY_DATASET_MANIFEST.IL;
const US_MANIFEST = COUNTRY_DATASET_MANIFEST.US;

export const COUNTRY_REGISTRY: Readonly<Record<GameCountry, CountryDescriptor>> = Object.freeze({
  IL: Object.freeze({
    code: "IL",
    shared: SHARED_COUNTRIES.IL,
    defaultNameCount: IL_BOOT.nameCount,
    activeConstraintIds: IL_BOOT.constraints,
    activeConstraintIdSet: IL_BOOT.constraintSet,
    database: Object.freeze({
      defaultSkipNetwork: false,
      supportsRemoteFallback: true,
      fuzzyStrategy: IL_MANIFEST.fuzzyStrategy,
      supportsLatinCaseFallback: true,
      hasBundledOfflineCoreDataset: IL_MANIFEST.offlinePackPolicy === "default",
      supportsIdleDatasetPrefetch: IL_MANIFEST.idlePrefetchEligible,
    }),
    loadDb: async () => (await import("./loadIlNamesDb")).loadIlNamesDbData(),
    loadTable: async () => (await import("./loadIlNamesDb")).loadIlNamesDbTable(),
    insights: Object.freeze({
      available: true,
      sourceNameKey: IL_MANIFEST.insights.sourceNameKey,
      shortNameKey: IL_MANIFEST.insights.shortNameKey,
      yearRange: IL_MANIFEST.insights.yearRange,
      metricKind: IL_MANIFEST.insights.metricKind,
      hasSectors: IL_MANIFEST.insights.tupleLayout === "sectors",
      hebrewDefiniteArticlePrefix: true,
      shareTriviaKey: IL_MANIFEST.insights.shareTriviaKey,
      totalBadgeKey: IL_MANIFEST.insights.totalBadgeKey,
      tupleLayout: IL_MANIFEST.insights.tupleLayout,
      decadeSpecs: IL_MANIFEST.insights.decadeSpecs,
    }),
    ui: Object.freeze({
      flag: IL_BOOT.flag,
      shortLabelKey: IL_BOOT.shortKey,
      datasetSourceShortKey: "country.il.sourceShort",
      datasetNameKey: "country.il.datasetName",
      homeBadgeKey: IL_BOOT.badgeKey,
      homeTaglineKey: IL_BOOT.taglineKey,
      inCountryKey: "country.il.inCountry",
      peopleInCountryKey: "country.il.peopleInCountry",
      onlyInCountryKey: "country.il.onlyInCountry",
      onlyInCountryEnFallback: (formattedCount: string) => `only ${formattedCount} in Israel`,
      countInCountryKey: "country.il.countInCountry",
      ultraRareBonusKey: "country.il.ultraRareBonus",
      inputDir: "rtl",
      inputLang: "he",
      inputLabelKey: "country.il.inputLabel",
      inputPlaceholderKey: "country.il.inputPlaceholder",
      openConstraintKey: "country.il.openConstraint",
      finalizingBannerKey: "country.il.finalizingBanner",
      insightsButtonKey: "country.il.insightsBtn",
      insightsButtonAriaKey: "country.il.insightsBtnAria",
      roundInsightsAriaKey: "country.il.roundInsightsAria",
      podiumInsightsAriaKey: "country.il.podiumInsightsAria",
      explorerSearchPlaceholderKey: "modals.explorer.searchPlaceholderIl",
      howToPlay: Object.freeze({
        step2DescKey: "country.il.howToPlayStep2",
        step4DescKey: "country.il.howToPlayStep4",
        exampleHeadingKey: "country.il.howToPlayHeading",
        examples: Object.freeze<CountryHowToPlayExampleSpec[]>([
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
      lobbyModeKeys: Object.freeze({
        classicTier: "lobby.mode.classic.ilTier",
        classicPreview: "lobby.mode.classic.ilPreview",
        spicyTier: "lobby.mode.spicy.ilTier",
        spicyPreview: "lobby.mode.spicy.ilPreview",
        nonePreview: "lobby.mode.none.ilPreview",
        customTier: "lobby.mode.custom.ilTier",
        customPreview: "lobby.mode.custom.ilPreview",
      }),
    }),
  }),
  US: Object.freeze({
    code: "US",
    shared: SHARED_COUNTRIES.US,
    defaultNameCount: US_BOOT.nameCount,
    activeConstraintIds: US_BOOT.constraints,
    activeConstraintIdSet: US_BOOT.constraintSet,
    database: Object.freeze({
      defaultSkipNetwork: true,
      supportsRemoteFallback: false,
      fuzzyStrategy: US_MANIFEST.fuzzyStrategy,
      supportsLatinCaseFallback: false,
      hasBundledOfflineCoreDataset: US_MANIFEST.offlinePackPolicy === "default",
      supportsIdleDatasetPrefetch: US_MANIFEST.idlePrefetchEligible,
    }),
    loadDb: async () => (await import("./usa/loadUsaNamesDb")).loadUsaNamesDbData(),
    loadTable: async () => (await import("./usa/loadUsaNamesDb")).loadUsaNamesDbTable(),
    insights: Object.freeze({
      available: true,
      sourceNameKey: US_MANIFEST.insights.sourceNameKey,
      shortNameKey: US_MANIFEST.insights.shortNameKey,
      yearRange: US_MANIFEST.insights.yearRange,
      metricKind: US_MANIFEST.insights.metricKind,
      hasSectors: US_MANIFEST.insights.tupleLayout === "sectors",
      hebrewDefiniteArticlePrefix: false,
      shareTriviaKey: US_MANIFEST.insights.shareTriviaKey,
      totalBadgeKey: US_MANIFEST.insights.totalBadgeKey,
      tupleLayout: US_MANIFEST.insights.tupleLayout,
      decadeSpecs: US_MANIFEST.insights.decadeSpecs,
    }),
    ui: Object.freeze({
      flag: US_BOOT.flag,
      shortLabelKey: US_BOOT.shortKey,
      datasetSourceShortKey: "country.us.sourceShort",
      datasetNameKey: "country.us.datasetName",
      homeBadgeKey: US_BOOT.badgeKey,
      homeTaglineKey: US_BOOT.taglineKey,
      inCountryKey: "country.us.inCountry",
      peopleInCountryKey: "country.us.peopleInCountry",
      onlyInCountryKey: "country.us.onlyInCountry",
      onlyInCountryEnFallback: (formattedCount: string) => `only ${formattedCount} in the US`,
      countInCountryKey: "country.us.countInCountry",
      ultraRareBonusKey: "country.us.ultraRareBonus",
      inputDir: "ltr",
      inputLang: "en",
      inputLabelKey: "country.us.inputLabel",
      inputPlaceholderKey: "country.us.inputPlaceholder",
      openConstraintKey: "country.us.openConstraint",
      finalizingBannerKey: "country.us.finalizingBanner",
      insightsButtonKey: "country.us.insightsBtn",
      insightsButtonAriaKey: "country.us.insightsBtnAria",
      roundInsightsAriaKey: "country.us.roundInsightsAria",
      podiumInsightsAriaKey: "country.us.podiumInsightsAria",
      explorerSearchPlaceholderKey: "modals.explorer.searchPlaceholderUs",
      howToPlay: Object.freeze({
        step2DescKey: "country.us.howToPlayStep2",
        step4DescKey: "country.us.howToPlayStep4",
        exampleHeadingKey: "country.us.howToPlayHeading",
        examples: Object.freeze<CountryHowToPlayExampleSpec[]>([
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
      lobbyModeKeys: Object.freeze({
        classicTier: "lobby.mode.classic.usTier",
        classicPreview: "lobby.mode.classic.usPreview",
        spicyTier: "lobby.mode.spicy.usTier",
        spicyPreview: "lobby.mode.spicy.usPreview",
        nonePreview: "lobby.mode.none.usPreview",
        customTier: "lobby.mode.custom.usTier",
        customPreview: "lobby.mode.custom.usPreview",
      }),
    }),
  }),
});

export function getCountryDescriptor(country?: GameCountry | null): CountryDescriptor {
  return COUNTRY_REGISTRY[resolveGameCountry(country)];
}
