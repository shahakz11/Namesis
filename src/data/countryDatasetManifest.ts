/**
 * Single shared country dataset manifest driving:
 * - Vite virtual binary dataset assets (`names-db-<slug>.bin`)
 * - Rolldown `codeSplitting.groups` (`names-db` / `names-db-<slug>`)
 * - `offlinePackManifestPlugin` inclusion/exclusion rules (`offline-pack.json`)
 * - Workbox precache `globIgnores` and `runtimeCaching` rules
 * - Runtime dataset loaders, sharded demographic insights, and idle prefetch
 *
 * Intentionally free of `@/` path aliases so Node and `vite.config.ts` can
 * import this module directly.
 */

import { GAME_COUNTRIES, type GameCountry, SHARED_COUNTRIES } from "../../shared/countries.ts";

type CountryDatasetFormat = "binary" | "json";
type CountryOfflinePackPolicy = "default" | "on-demand";
export type CountryFuzzyStrategy = "hebrew_final_letters" | "dedupe_key" | "none";
export type InsightsShardKeyNormalizer = "hebrew" | "latin" | "latin_nfc";
export type InsightsTupleLayout = "sectors" | "decades-only";
export type InsightsSourceCompression = "none" | "br";

export interface CountryInsightsDecadeSpec {
  readonly heToken?: string;
  readonly enToken?: string;
  readonly fixedLabel?: string;
  readonly fixedShortLabel?: string;
  readonly startYear: number;
  readonly endYear: number;
}

interface CountryInsightsManifestSpec {
  readonly shardCount: number;
  readonly shardKeyNormalizer: InsightsShardKeyNormalizer;
  readonly sourceFilePath: string;
  readonly compression: InsightsSourceCompression;
  readonly sourceNameKey: "iIlS" | "iUsS" | "iGbS" | "iFrS";
  readonly shortNameKey: "iIlN" | "iUsN" | "iGbN" | "iFrN";
  readonly shareTriviaKey: "iShIl" | "iShUs" | "iShGb" | "iShFr";
  readonly totalBadgeKey: "iTIl" | "iTUs" | "iTGb" | "iTFr";
  readonly yearRange: string;
  readonly metricKind: "residents" | "births";
  readonly tupleLayout: InsightsTupleLayout;
  readonly decadeSpecs: readonly CountryInsightsDecadeSpec[];
}

export interface CountryDatasetManifestEntry<TCode extends string = GameCountry> {
  readonly code: TCode;
  readonly slug: string;
  readonly datasetFormat: CountryDatasetFormat;
  readonly sourceFilePath: string;
  readonly virtualModuleId: string;
  readonly binaryAssetName: string;
  readonly chunkName: string;
  readonly chunkModuleMatchers: readonly string[];
  readonly offlinePackPolicy: CountryOfflinePackPolicy;
  readonly idlePrefetchEligible: boolean;
  readonly fuzzyStrategy: CountryFuzzyStrategy;
  readonly insights: CountryInsightsManifestSpec;
}

export const DATASET_CACHE_VERSION = "v2";
const DATASET_CACHE_PREFIX = "namesis-names-db-";
const DATASET_CACHE_MAX_AGE_SECONDS = 2_592_000;

const IL_DECADE_SPECS: readonly CountryInsightsDecadeSpec[] = /* @__PURE__ */ Object.freeze([
  { heToken: "50", enToken: "1950", startYear: 1949, endYear: 1959 },
  { heToken: "60", enToken: "1960", startYear: 1960, endYear: 1969 },
  { heToken: "70", enToken: "1970", startYear: 1970, endYear: 1979 },
  { heToken: "80", enToken: "1980", startYear: 1980, endYear: 1989 },
  { heToken: "90", enToken: "1990", startYear: 1990, endYear: 1999 },
  { heToken: "2000", enToken: "2000", startYear: 2000, endYear: 2009 },
  { heToken: "2010", enToken: "2010", startYear: 2010, endYear: 2019 },
  { fixedLabel: "2020–2024", fixedShortLabel: "2020+", startYear: 2020, endYear: 2024 },
]);

const US_DECADE_SPECS: readonly CountryInsightsDecadeSpec[] = /* @__PURE__ */ Object.freeze([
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

const GB_DECADE_SPECS: readonly CountryInsightsDecadeSpec[] = /* @__PURE__ */ Object.freeze([
  { fixedLabel: "1996–1999", fixedShortLabel: "1996–99", startYear: 1996, endYear: 1999 },
  { fixedLabel: "2000s", fixedShortLabel: "2000s", startYear: 2000, endYear: 2009 },
  { fixedLabel: "2010s", fixedShortLabel: "2010s", startYear: 2010, endYear: 2019 },
  { fixedLabel: "2020–2025", fixedShortLabel: "2020s", startYear: 2020, endYear: 2025 },
]);

const FR_DECADE_SPECS: readonly CountryInsightsDecadeSpec[] = /* @__PURE__ */ Object.freeze([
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

export const COUNTRY_DATASET_MANIFEST: Readonly<Record<GameCountry, CountryDatasetManifestEntry>> =
  /* @__PURE__ */ Object.freeze({
    IL: /* @__PURE__ */ Object.freeze({
      code: "IL",
      slug: SHARED_COUNTRIES.IL.slug,
      datasetFormat: "binary",
      sourceFilePath: "src/data/namesDbData.bin",
      virtualModuleId: "virtual:names-db-il",
      binaryAssetName: "names-db-il.bin",
      chunkName: "names-db",
      chunkModuleMatchers: /* @__PURE__ */ Object.freeze([
        "src/data/namesDbData",
        "src/data/namesDb.ts",
        "src/data/loadIlNamesDb.ts",
      ]),
      offlinePackPolicy: "default",
      idlePrefetchEligible: SHARED_COUNTRIES.IL.idlePrefetchEligible,
      fuzzyStrategy: "hebrew_final_letters",
      insights: /* @__PURE__ */ Object.freeze({
        shardCount: 64,
        shardKeyNormalizer: "hebrew",
        sourceFilePath: "src/data/nameInsightsData.json",
        compression: "none",
        sourceNameKey: "iIlS",
        shortNameKey: "iIlN",
        shareTriviaKey: "iShIl",
        totalBadgeKey: "iTIl",
        yearRange: "1949–2024",
        metricKind: "residents",
        tupleLayout: "sectors",
        decadeSpecs: IL_DECADE_SPECS,
      }),
    }),
    US: /* @__PURE__ */ Object.freeze({
      code: "US",
      slug: SHARED_COUNTRIES.US.slug,
      datasetFormat: "binary",
      sourceFilePath: "src/data/usa/namesDbData.bin",
      virtualModuleId: "virtual:names-db-us",
      binaryAssetName: "names-db-us.bin",
      chunkName: "names-db-us",
      chunkModuleMatchers: /* @__PURE__ */ Object.freeze(["src/data/usa/"]),
      offlinePackPolicy: "on-demand",
      idlePrefetchEligible: SHARED_COUNTRIES.US.idlePrefetchEligible,
      fuzzyStrategy: "none",
      insights: /* @__PURE__ */ Object.freeze({
        shardCount: 256,
        shardKeyNormalizer: "latin",
        sourceFilePath: "src/data/usa/nameInsightsData.json.br",
        compression: "br",
        sourceNameKey: "iUsS",
        shortNameKey: "iUsN",
        shareTriviaKey: "iShUs",
        totalBadgeKey: "iTUs",
        yearRange: "1880–2025",
        metricKind: "births",
        tupleLayout: "decades-only",
        decadeSpecs: US_DECADE_SPECS,
      }),
    }),
    GB: /* @__PURE__ */ Object.freeze({
      code: "GB",
      slug: SHARED_COUNTRIES.GB.slug,
      datasetFormat: "binary",
      sourceFilePath: "src/data/uk/namesDbData.bin",
      virtualModuleId: "virtual:names-db-gb",
      binaryAssetName: "names-db-gb.bin",
      chunkName: "names-db-gb",
      chunkModuleMatchers: /* @__PURE__ */ Object.freeze(["src/data/uk/"]),
      offlinePackPolicy: "on-demand",
      idlePrefetchEligible: SHARED_COUNTRIES.GB.idlePrefetchEligible,
      fuzzyStrategy: "dedupe_key",
      insights: /* @__PURE__ */ Object.freeze({
        shardCount: 128,
        shardKeyNormalizer: "latin_nfc",
        sourceFilePath: "src/data/uk/nameInsightsData.json.br",
        compression: "br",
        sourceNameKey: "iGbS",
        shortNameKey: "iGbN",
        shareTriviaKey: "iShGb",
        totalBadgeKey: "iTGb",
        yearRange: "1996–2025",
        metricKind: "births",
        tupleLayout: "decades-only",
        decadeSpecs: GB_DECADE_SPECS,
      }),
    }),
    FR: /* @__PURE__ */ Object.freeze({
      code: "FR",
      slug: SHARED_COUNTRIES.FR.slug,
      datasetFormat: "binary",
      sourceFilePath: "src/data/fr/namesDbData.bin",
      virtualModuleId: "virtual:names-db-fr",
      binaryAssetName: "names-db-fr.bin",
      chunkName: "names-db-fr",
      chunkModuleMatchers: /* @__PURE__ */ Object.freeze(["src/data/fr/"]),
      offlinePackPolicy: "on-demand",
      idlePrefetchEligible: SHARED_COUNTRIES.FR.idlePrefetchEligible,
      fuzzyStrategy: "dedupe_key",
      insights: /* @__PURE__ */ Object.freeze({
        shardCount: 128,
        shardKeyNormalizer: "latin_nfc",
        sourceFilePath: "src/data/fr/nameInsightsData.json.br",
        compression: "br",
        sourceNameKey: "iFrS",
        shortNameKey: "iFrN",
        shareTriviaKey: "iShFr",
        totalBadgeKey: "iTFr",
        yearRange: "1900–2025",
        metricKind: "births",
        tupleLayout: "decades-only",
        decadeSpecs: FR_DECADE_SPECS,
      }),
    }),
  });

export const COUNTRY_DATASET_LIST: readonly CountryDatasetManifestEntry[] =
  /* @__PURE__ */ Object.freeze(GAME_COUNTRIES.map((code) => COUNTRY_DATASET_MANIFEST[code]));

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function getOtherChunkDisambiguatingPrefixes<TCode extends string>(
  entry: CountryDatasetManifestEntry<TCode>,
  datasets: readonly CountryDatasetManifestEntry<TCode>[],
): string[] {
  const prefix = `${entry.chunkName}-`;
  const suffixes = new Set<string>();
  for (const other of datasets) {
    if (other.slug === entry.slug) continue;
    if (other.chunkName.startsWith(prefix)) {
      const remainder = other.chunkName.slice(prefix.length);
      if (remainder.length > 0) {
        suffixes.add(remainder);
      }
    }
  }
  return [...suffixes].sort((a, b) => a.localeCompare(b));
}

function buildChunkFilenamePatternBody<TCode extends string>(
  entry: CountryDatasetManifestEntry<TCode>,
  datasets: readonly CountryDatasetManifestEntry<TCode>[],
): string {
  const escapedChunk = escapeRegex(entry.chunkName);
  const collisions = getOtherChunkDisambiguatingPrefixes(entry, datasets);
  if (collisions.length === 0) {
    return `${escapedChunk}-[^/]+\\.js`;
  }
  const excludedAlt = collisions.map(escapeRegex).join("|");
  return `${escapedChunk}-(?!(?:${excludedAlt})-)[^/]+\\.js`;
}

function buildBinaryFilenamePatternBody<TCode extends string>(
  entry: CountryDatasetManifestEntry<TCode>,
): string {
  return `names-db-${escapeRegex(entry.slug)}-[^/]+\\.bin`;
}

export function getCountryDatasetCacheName(countryOrSlug: GameCountry | string): string {
  const normalized = countryOrSlug.trim();
  const entry =
    normalized in COUNTRY_DATASET_MANIFEST
      ? COUNTRY_DATASET_MANIFEST[normalized as GameCountry]
      : undefined;
  const slug = entry ? entry.slug : normalized.toLowerCase();
  return `${DATASET_CACHE_PREFIX}${slug}-${DATASET_CACHE_VERSION}`;
}

interface CountryDatasetAssetMatchers {
  readonly chunkPattern: RegExp;
  readonly binaryPattern: RegExp | null;
  readonly anyAssetPattern: RegExp;
}

export function getCountryDatasetAssetMatchers<TCode extends string>(
  entry: CountryDatasetManifestEntry<TCode>,
  datasets: readonly CountryDatasetManifestEntry<TCode>[] = COUNTRY_DATASET_LIST as readonly CountryDatasetManifestEntry<TCode>[],
): CountryDatasetAssetMatchers {
  const chunkBody = buildChunkFilenamePatternBody(entry, datasets);
  const chunkPattern = new RegExp(`\\/assets\\/${chunkBody}$`, "i");
  if (entry.datasetFormat === "binary") {
    const binBody = buildBinaryFilenamePatternBody(entry);
    const binaryPattern = new RegExp(`\\/assets\\/${binBody}$`, "i");
    const anyAssetPattern = new RegExp(`\\/assets\\/(?:${chunkBody}|${binBody})$`, "i");
    return { chunkPattern, binaryPattern, anyAssetPattern };
  }
  return {
    chunkPattern,
    binaryPattern: null,
    anyAssetPattern: chunkPattern,
  };
}

interface CountryCodeSplittingGroup {
  readonly name: string;
  readonly test: RegExp;
  readonly includeDependenciesRecursively: false;
}

export function buildCountryCodeSplittingGroups<TCode extends string>(
  datasets: readonly CountryDatasetManifestEntry<TCode>[],
): CountryCodeSplittingGroup[] {
  return datasets.map((entry) => {
    const parts: string[] = [];
    for (const rawMatcher of entry.chunkModuleMatchers) {
      const escaped = escapeRegex(rawMatcher).replace(/\\\//g, "[\\\\/]");
      parts.push(rawMatcher.endsWith(".ts") ? `${escaped}$` : escaped);
    }
    if (entry.datasetFormat === "binary") {
      parts.push(escapeRegex(entry.virtualModuleId));
    }
    return {
      name: entry.chunkName,
      test: new RegExp(parts.join("|")),
      includeDependenciesRecursively: false,
    };
  });
}

interface CountryOfflinePackRules {
  readonly rootChunkPatterns: readonly RegExp[];
  readonly assetPatterns: readonly RegExp[];
  readonly excludedPatterns: readonly RegExp[];
}

export function buildCountryOfflinePackRules<TCode extends string>(
  datasets: readonly CountryDatasetManifestEntry<TCode>[],
): CountryOfflinePackRules {
  const rootChunkPatterns: RegExp[] = [];
  const assetPatterns: RegExp[] = [];
  const excludedPatterns: RegExp[] = [];
  const defaultBinarySlugs: string[] = [];

  for (const entry of datasets) {
    if (entry.offlinePackPolicy === "default") {
      const chunkBody = buildChunkFilenamePatternBody(entry, datasets);
      rootChunkPatterns.push(new RegExp(`^assets\\/${chunkBody}$`));
      if (entry.datasetFormat === "binary") {
        defaultBinarySlugs.push(entry.slug);
        assetPatterns.push(new RegExp(`^assets\\/${buildBinaryFilenamePatternBody(entry)}$`));
      }
    } else {
      const chunkBody = buildChunkFilenamePatternBody(entry, datasets);
      excludedPatterns.push(new RegExp(`^assets\\/${chunkBody}$`, "i"));
      excludedPatterns.push(new RegExp(`^assets\\/${escapeRegex(entry.chunkName)}-`, "i"));
      if (entry.datasetFormat === "binary") {
        excludedPatterns.push(
          new RegExp(`^assets\\/${buildBinaryFilenamePatternBody(entry)}$`, "i"),
        );
      }
    }
  }

  // Exclude all non-default `.bin` dataset payloads so future/unlisted binary datasets
  // can never sneak into the default offline pack without their manifest policy.
  if (defaultBinarySlugs.length > 0) {
    const allowedAlt = defaultBinarySlugs.map(escapeRegex).join("|");
    excludedPatterns.push(new RegExp(`^assets\\/names-db-(?!(?:${allowedAlt})-)[^/]+\\.bin$`, "i"));
  } else {
    excludedPatterns.push(/\.bin$/i);
  }

  return {
    rootChunkPatterns,
    assetPatterns,
    excludedPatterns,
  };
}

export function buildCountryWorkboxGlobIgnores<TCode extends string>(
  datasets: readonly CountryDatasetManifestEntry<TCode>[],
): string[] {
  const ignores = new Set<string>();
  for (const entry of datasets) {
    ignores.add(`**/${entry.chunkName}-*.js`);
    if (entry.datasetFormat === "binary") {
      ignores.add(`**/names-db-${entry.slug}-*.bin`);
    }
  }
  return [...ignores];
}

interface CountryWorkboxRuntimeCacheRule {
  readonly urlPattern: RegExp;
  readonly handler: "CacheFirst";
  readonly options: {
    readonly cacheName: string;
    readonly expiration: {
      readonly maxEntries: number;
      readonly maxAgeSeconds: number;
    };
    readonly cacheableResponse: {
      readonly statuses: number[];
    };
  };
}

export function buildCountryWorkboxRuntimeCaching<TCode extends string>(
  datasets: readonly CountryDatasetManifestEntry<TCode>[],
): CountryWorkboxRuntimeCacheRule[] {
  // Register more specific (e.g. `names-db-us`) routes before shorter prefix routes (`names-db`).
  const ordered = [...datasets].sort((a, b) => {
    if (a.offlinePackPolicy !== b.offlinePackPolicy) {
      return a.offlinePackPolicy === "on-demand" ? -1 : 1;
    }
    return b.chunkName.length - a.chunkName.length;
  });

  return ordered.map((entry) => {
    const { anyAssetPattern } = getCountryDatasetAssetMatchers(entry, datasets);
    const maxEntries = entry.datasetFormat === "binary" ? 2 : 1;
    return {
      urlPattern: anyAssetPattern,
      handler: "CacheFirst" as const,
      options: {
        cacheName: getCountryDatasetCacheName(entry.slug),
        expiration: {
          maxEntries,
          maxAgeSeconds: DATASET_CACHE_MAX_AGE_SECONDS,
        },
        cacheableResponse: {
          statuses: [0, 200],
        },
      },
    };
  });
}
