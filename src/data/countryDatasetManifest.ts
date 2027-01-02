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

import {
  GAME_COUNTRIES,
  type GameCountry,
  SHARED_COUNTRIES,
  type SharedCountryConfig,
} from "../../shared/countries.ts";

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

function capitalizeSlug<TSlug extends string>(slug: TSlug): Capitalize<TSlug> {
  return (slug.charAt(0).toUpperCase() + slug.slice(1)) as Capitalize<TSlug>;
}

interface CountryInsightsAttributionKeys<TSlug extends string = string> {
  readonly sourceNameKey: `i${Capitalize<TSlug>}S`;
  readonly shortNameKey: `i${Capitalize<TSlug>}N`;
  readonly shareTriviaKey: `iSh${Capitalize<TSlug>}`;
  readonly totalBadgeKey: `iT${Capitalize<TSlug>}`;
}

export function deriveCountryInsightsAttributionKeys<TSlug extends string>(
  slug: TSlug,
): CountryInsightsAttributionKeys<TSlug> {
  const cap = capitalizeSlug(slug);
  return /* @__PURE__ */ Object.freeze({
    sourceNameKey: `i${cap}S` as `i${Capitalize<TSlug>}S`,
    shortNameKey: `i${cap}N` as `i${Capitalize<TSlug>}N`,
    shareTriviaKey: `iSh${cap}` as `iSh${Capitalize<TSlug>}`,
    totalBadgeKey: `iT${cap}` as `iT${Capitalize<TSlug>}`,
  });
}

interface CountryInsightsManifestSpec<TSlug extends string = string>
  extends CountryInsightsAttributionKeys<TSlug> {
  readonly shardCount: number;
  readonly shardKeyNormalizer: InsightsShardKeyNormalizer;
  readonly sourceFilePath: string;
  readonly compression: InsightsSourceCompression;
  readonly yearRange: string;
  readonly metricKind: "residents" | "births";
  readonly tupleLayout: InsightsTupleLayout;
  readonly decadeSpecs: readonly CountryInsightsDecadeSpec[];
}

export interface CountryDatasetManifestEntry<
  TCode extends string = GameCountry,
  TSlug extends string = TCode extends GameCountry ? SharedCountryConfig["slug"] : string,
> {
  readonly code: TCode;
  readonly slug: TSlug;
  readonly datasetFormat: CountryDatasetFormat;
  readonly sourceFilePath: string;
  readonly virtualModuleId: string;
  readonly binaryAssetName: string;
  readonly chunkName: string;
  readonly chunkModuleMatchers: readonly string[];
  readonly offlinePackPolicy: CountryOfflinePackPolicy;
  readonly idlePrefetchEligible: boolean;
  readonly fuzzyStrategy: CountryFuzzyStrategy;
  readonly insights: CountryInsightsManifestSpec<TSlug>;
}

export const DATASET_CACHE_VERSION = "v3";
const DATASET_CACHE_PREFIX = "namesis-names-db-";
export const SHARED_DATASET_CACHE_NAME = `${DATASET_CACHE_PREFIX}${DATASET_CACHE_VERSION}`;
const DATASET_CACHE_MAX_AGE_SECONDS = 2_592_000;
export const INSIGHTS_CACHE_VERSION = "v2";
const INSIGHTS_CACHE_PREFIX = "namesis-name-insights-";
export const SHARED_INSIGHTS_CACHE_NAME = `${INSIGHTS_CACHE_PREFIX}${INSIGHTS_CACHE_VERSION}`;
const LAZY_ASSETS_CACHE_BASE_ENTRIES = 128;
const LAZY_ASSETS_CACHE_ENTRIES_PER_COUNTRY = 8;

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

function buildFixedDecadeSpecs(
  startYear: number,
  endYear: number,
  firstSpec?: CountryInsightsDecadeSpec,
): readonly CountryInsightsDecadeSpec[] {
  const specs: CountryInsightsDecadeSpec[] = [];
  let year = startYear;
  if (firstSpec) {
    specs.push(firstSpec);
    year = firstSpec.endYear + 1;
  }
  while (year <= endYear) {
    const decEnd = Math.min(year + 9, endYear);
    specs.push({
      fixedLabel: decEnd < year + 9 ? `${year}–${decEnd}` : `${year}s`,
      fixedShortLabel: `${year}s`,
      startYear: year,
      endYear: decEnd,
    });
    year += 10;
  }
  return /* @__PURE__ */ Object.freeze(specs);
}

const US_DECADE_SPECS: readonly CountryInsightsDecadeSpec[] = buildFixedDecadeSpecs(1880, 2025);

const GB_DECADE_SPECS: readonly CountryInsightsDecadeSpec[] = buildFixedDecadeSpecs(1996, 2025, {
  fixedLabel: "1996–1999",
  fixedShortLabel: "1996–99",
  startYear: 1996,
  endYear: 1999,
});

const FR_DECADE_SPECS: readonly CountryInsightsDecadeSpec[] = buildFixedDecadeSpecs(1900, 2025);

const CA_DECADE_SPECS: readonly CountryInsightsDecadeSpec[] = buildFixedDecadeSpecs(1991, 2025, {
  fixedLabel: "1991–1999",
  fixedShortLabel: "1991–99",
  startYear: 1991,
  endYear: 1999,
});

const IE_DECADE_SPECS: readonly CountryInsightsDecadeSpec[] = buildFixedDecadeSpecs(1964, 2025, {
  fixedLabel: "1964–1969",
  fixedShortLabel: "1964–69",
  startYear: 1964,
  endYear: 1969,
});

const CH_DECADE_SPECS: readonly CountryInsightsDecadeSpec[] = buildFixedDecadeSpecs(1915, 2025, {
  fixedLabel: "1915–1919",
  fixedShortLabel: "1915–19",
  startYear: 1915,
  endYear: 1919,
});

const AT_DECADE_SPECS: readonly CountryInsightsDecadeSpec[] = buildFixedDecadeSpecs(1984, 2025, {
  fixedLabel: "1984–1989",
  fixedShortLabel: "1984–89",
  startYear: 1984,
  endYear: 1989,
});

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
        shardCount: 32,
        shardKeyNormalizer: "hebrew",
        sourceFilePath: "src/data/nameInsightsData.json.br",
        compression: "br",
        ...deriveCountryInsightsAttributionKeys(SHARED_COUNTRIES.IL.slug),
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
        ...deriveCountryInsightsAttributionKeys(SHARED_COUNTRIES.US.slug),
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
        shardCount: 64,
        shardKeyNormalizer: "latin_nfc",
        sourceFilePath: "src/data/uk/nameInsightsData.json.br",
        compression: "br",
        ...deriveCountryInsightsAttributionKeys(SHARED_COUNTRIES.GB.slug),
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
        shardCount: 64,
        shardKeyNormalizer: "latin_nfc",
        sourceFilePath: "src/data/fr/nameInsightsData.json.br",
        compression: "br",
        ...deriveCountryInsightsAttributionKeys(SHARED_COUNTRIES.FR.slug),
        yearRange: "1900–2025",
        metricKind: "births",
        tupleLayout: "decades-only",
        decadeSpecs: FR_DECADE_SPECS,
      }),
    }),
    CA: /* @__PURE__ */ Object.freeze({
      code: "CA",
      slug: SHARED_COUNTRIES.CA.slug,
      datasetFormat: "binary",
      sourceFilePath: "src/data/ca/namesDbData.bin",
      virtualModuleId: "virtual:names-db-ca",
      binaryAssetName: "names-db-ca.bin",
      chunkName: "names-db-ca",
      chunkModuleMatchers: /* @__PURE__ */ Object.freeze(["src/data/ca/"]),
      offlinePackPolicy: "on-demand",
      idlePrefetchEligible: SHARED_COUNTRIES.CA.idlePrefetchEligible,
      fuzzyStrategy: "dedupe_key",
      insights: /* @__PURE__ */ Object.freeze({
        shardCount: 32,
        shardKeyNormalizer: "latin_nfc",
        sourceFilePath: "src/data/ca/nameInsightsData.json.br",
        compression: "br",
        ...deriveCountryInsightsAttributionKeys(SHARED_COUNTRIES.CA.slug),
        yearRange: "1991–2025",
        metricKind: "births",
        tupleLayout: "decades-only",
        decadeSpecs: CA_DECADE_SPECS,
      }),
    }),
    IE: /* @__PURE__ */ Object.freeze({
      code: "IE",
      slug: SHARED_COUNTRIES.IE.slug,
      datasetFormat: "binary",
      sourceFilePath: "src/data/ie/namesDbData.bin",
      virtualModuleId: "virtual:names-db-ie",
      binaryAssetName: "names-db-ie.bin",
      chunkName: "names-db-ie",
      chunkModuleMatchers: /* @__PURE__ */ Object.freeze(["src/data/ie/"]),
      offlinePackPolicy: "on-demand",
      idlePrefetchEligible: SHARED_COUNTRIES.IE.idlePrefetchEligible,
      fuzzyStrategy: "dedupe_key",
      insights: /* @__PURE__ */ Object.freeze({
        shardCount: 16,
        shardKeyNormalizer: "latin_nfc",
        sourceFilePath: "src/data/ie/nameInsightsData.json.br",
        compression: "br",
        ...deriveCountryInsightsAttributionKeys(SHARED_COUNTRIES.IE.slug),
        yearRange: "1964–2025",
        metricKind: "births",
        tupleLayout: "decades-only",
        decadeSpecs: IE_DECADE_SPECS,
      }),
    }),
    CH: /* @__PURE__ */ Object.freeze({
      code: "CH",
      slug: SHARED_COUNTRIES.CH.slug,
      datasetFormat: "binary",
      sourceFilePath: "src/data/ch/namesDbData.bin",
      virtualModuleId: "virtual:names-db-ch",
      binaryAssetName: "names-db-ch.bin",
      chunkName: "names-db-ch",
      chunkModuleMatchers: /* @__PURE__ */ Object.freeze(["src/data/ch/"]),
      offlinePackPolicy: "on-demand",
      idlePrefetchEligible: SHARED_COUNTRIES.CH.idlePrefetchEligible,
      fuzzyStrategy: "dedupe_key",
      insights: /* @__PURE__ */ Object.freeze({
        shardCount: 64,
        shardKeyNormalizer: "latin_nfc",
        sourceFilePath: "src/data/ch/nameInsightsData.json.br",
        compression: "br",
        ...deriveCountryInsightsAttributionKeys(SHARED_COUNTRIES.CH.slug),
        yearRange: "1915–2025",
        metricKind: "residents",
        tupleLayout: "decades-only",
        decadeSpecs: CH_DECADE_SPECS,
      }),
    }),
    AT: /* @__PURE__ */ Object.freeze({
      code: "AT",
      slug: SHARED_COUNTRIES.AT.slug,
      datasetFormat: "binary",
      sourceFilePath: "src/data/at/namesDbData.bin",
      virtualModuleId: "virtual:names-db-at",
      binaryAssetName: "names-db-at.bin",
      chunkName: "names-db-at",
      chunkModuleMatchers: /* @__PURE__ */ Object.freeze(["src/data/at/"]),
      offlinePackPolicy: "on-demand",
      idlePrefetchEligible: SHARED_COUNTRIES.AT.idlePrefetchEligible,
      fuzzyStrategy: "dedupe_key",
      insights: /* @__PURE__ */ Object.freeze({
        shardCount: 16,
        shardKeyNormalizer: "latin_nfc",
        sourceFilePath: "src/data/at/nameInsightsData.json.br",
        compression: "br",
        ...deriveCountryInsightsAttributionKeys(SHARED_COUNTRIES.AT.slug),
        yearRange: "1984–2025",
        metricKind: "births",
        tupleLayout: "decades-only",
        decadeSpecs: AT_DECADE_SPECS,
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

export function computeDatasetCacheMaxEntries<TCode extends string>(
  datasets: readonly CountryDatasetManifestEntry<TCode>[],
): number {
  return datasets.reduce((total, entry) => total + (entry.datasetFormat === "binary" ? 2 : 1), 0);
}

export function computeInsightsCacheMaxEntries<TCode extends string>(
  datasets: readonly CountryDatasetManifestEntry<TCode>[],
): number {
  return datasets.reduce((total, entry) => total + entry.insights.shardCount, 0);
}

export function computeLazyAssetsCacheMaxEntries<TCode extends string>(
  datasets: readonly CountryDatasetManifestEntry<TCode>[],
): number {
  return LAZY_ASSETS_CACHE_BASE_ENTRIES + datasets.length * LAZY_ASSETS_CACHE_ENTRIES_PER_COUNTRY;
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
  if (datasets.length === 0) {
    return [];
  }

  const chunkNames = [...new Set(datasets.map((entry) => entry.chunkName))]
    .sort((a, b) => b.length - a.length || a.localeCompare(b))
    .map(escapeRegex);
  const binarySlugs = [
    ...new Set(
      datasets.filter((entry) => entry.datasetFormat === "binary").map((entry) => entry.slug),
    ),
  ]
    .sort((a, b) => a.localeCompare(b))
    .map(escapeRegex);

  const assetPatternParts: string[] = [];
  if (chunkNames.length > 0) {
    assetPatternParts.push(`(?:${chunkNames.join("|")})-[^/]+\\.js`);
  }
  if (binarySlugs.length > 0) {
    assetPatternParts.push(`names-db-(?:${binarySlugs.join("|")})-[^/]+\\.bin`);
  }

  return [
    {
      urlPattern: new RegExp(`\\/assets\\/(?:${assetPatternParts.join("|")})$`, "i"),
      handler: "CacheFirst" as const,
      options: {
        cacheName: SHARED_DATASET_CACHE_NAME,
        expiration: {
          maxEntries: computeDatasetCacheMaxEntries(datasets),
          maxAgeSeconds: DATASET_CACHE_MAX_AGE_SECONDS,
        },
        cacheableResponse: {
          statuses: [0, 200],
        },
      },
    },
  ];
}

export function buildCountryInsightsWorkboxRuntimeCaching<TCode extends string>(
  datasets: readonly CountryDatasetManifestEntry<TCode>[],
): CountryWorkboxRuntimeCacheRule[] {
  if (datasets.length === 0) {
    return [];
  }

  const slugs = [...new Set(datasets.map((entry) => entry.slug))]
    .sort((a, b) => a.localeCompare(b))
    .map(escapeRegex);

  return [
    {
      urlPattern: new RegExp(
        `\\/assets\\/name-insights-(?:${slugs.join("|")})-shard-\\d+(?:-[^./]+)?\\.json$`,
        "i",
      ),
      handler: "CacheFirst" as const,
      options: {
        cacheName: SHARED_INSIGHTS_CACHE_NAME,
        expiration: {
          maxEntries: computeInsightsCacheMaxEntries(datasets),
          maxAgeSeconds: DATASET_CACHE_MAX_AGE_SECONDS,
        },
        cacheableResponse: {
          statuses: [0, 200],
        },
      },
    },
  ];
}
