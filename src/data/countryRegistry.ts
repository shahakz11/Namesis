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
import type { SortedNamesTable } from "./namesStore";

interface CountryHowToPlayExampleSpec {
  readonly name: string;
  readonly fallbackCount: number;
  readonly badgeKey: TranslationKey;
  readonly badgeGlyph: string;
  readonly tone: string;
  readonly dir: "rtl" | "ltr";
}

export interface CountryInsightsDecadeSpec {
  readonly heToken?: string;
  readonly enToken?: string;
  readonly fixedLabel?: string;
  readonly fixedShortLabel?: string;
  readonly startYear: number;
  readonly endYear: number;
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
  readonly packedLayout: "il_sectors" | "us_births";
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

type CountryFuzzyStrategy = "hebrew_final_letters" | "dedupe_key" | "none";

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

const IL_DECADE_SPECS: readonly CountryInsightsDecadeSpec[] = Object.freeze([
  { heToken: "50", enToken: "1950", startYear: 1949, endYear: 1959 },
  { heToken: "60", enToken: "1960", startYear: 1960, endYear: 1969 },
  { heToken: "70", enToken: "1970", startYear: 1970, endYear: 1979 },
  { heToken: "80", enToken: "1980", startYear: 1980, endYear: 1989 },
  { heToken: "90", enToken: "1990", startYear: 1990, endYear: 1999 },
  { heToken: "2000", enToken: "2000", startYear: 2000, endYear: 2009 },
  { heToken: "2010", enToken: "2010", startYear: 2010, endYear: 2019 },
  { fixedLabel: "2020–2024", fixedShortLabel: "2020+", startYear: 2020, endYear: 2024 },
]);

const US_DECADE_SPECS: readonly CountryInsightsDecadeSpec[] = Object.freeze([
  { fixedLabel: "1880s", fixedShortLabel: "1880s", startYear: 1880, endYear: 1889 },
  { fixedLabel: "1890s", fixedShortLabel: "1890s", startYear: 1890, endYear: 1899 },
  { fixedLabel: "1900s", fixedShortLabel: "1900s", startYear: 1900, endYear: 1909 },
  { fixedLabel: "1910s", fixedShortLabel: "1910s", startYear: 1910, endYear: 1919 },
  { fixedLabel: "1920s", fixedShortLabel: "1920s", startYear: 1920, endYear: 1929 },
  { fixedLabel: "1930s", fixedShortLabel: "1930s", startYear: 1930, endYear: 1939 },
  { fixedLabel: "1940s", fixedShortLabel: "1940s", startYear: 1940, endYear: 1949 },
  { fixedLabel: "1950s", fixedShortLabel: "1950s", startYear: 1950, endYear: 1959 },
  { fixedLabel: "1960s", fixedShortLabel: "1960s", startYear: 1960, endYear: 1969 },
  { fixedLabel: "1970s", fixedShortLabel: "1970s", startYear: 1970, endYear: 1979 },
  { fixedLabel: "1980s", fixedShortLabel: "1980s", startYear: 1980, endYear: 1989 },
  { fixedLabel: "1990s", fixedShortLabel: "1990s", startYear: 1990, endYear: 1999 },
  { fixedLabel: "2000s", fixedShortLabel: "2000s", startYear: 2000, endYear: 2009 },
  { fixedLabel: "2010s", fixedShortLabel: "2010s", startYear: 2010, endYear: 2019 },
  { fixedLabel: "2020–2025", fixedShortLabel: "2020s", startYear: 2020, endYear: 2025 },
]);

const IL_BOOT = getCountryBootMeta("IL");
const US_BOOT = getCountryBootMeta("US");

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
      fuzzyStrategy: "hebrew_final_letters",
      supportsLatinCaseFallback: true,
      hasBundledOfflineCoreDataset: true,
      supportsIdleDatasetPrefetch: IL_BOOT.prefetch,
    }),
    loadDb: async () => (await import("./loadIlNamesDb")).loadIlNamesDbData(),
    loadTable: async () => (await import("./loadIlNamesDb")).loadIlNamesDbTable(),
    insights: Object.freeze({
      available: true,
      sourceNameKey: "iIlS",
      shortNameKey: "iIlN",
      yearRange: "1949–2024",
      metricKind: "residents",
      hasSectors: true,
      hebrewDefiniteArticlePrefix: true,
      shareTriviaKey: "iShIl",
      totalBadgeKey: "iTIl",
      packedLayout: "il_sectors",
      decadeSpecs: IL_DECADE_SPECS,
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
      fuzzyStrategy: "none",
      supportsLatinCaseFallback: false,
      hasBundledOfflineCoreDataset: false,
      supportsIdleDatasetPrefetch: US_BOOT.prefetch,
    }),
    loadDb: async () => (await import("./usa/loadUsaNamesDb")).loadUsaNamesDbData(),
    loadTable: async () => (await import("./usa/loadUsaNamesDb")).loadUsaNamesDbTable(),
    insights: Object.freeze({
      available: true,
      sourceNameKey: "iUsS",
      shortNameKey: "iUsN",
      yearRange: "1880–2025",
      metricKind: "births",
      hasSectors: false,
      hebrewDefiniteArticlePrefix: false,
      shareTriviaKey: "iShUs",
      totalBadgeKey: "iTUs",
      packedLayout: "us_births",
      decadeSpecs: US_DECADE_SPECS,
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
