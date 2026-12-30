/**
 * Lazy-loaded official CBS (למ"ס) demographic & historical trend insights
 * for all 19,734 Israeli first names in `NAMES_DB` (born 1949–2024).
 *
 * Source: Central Bureau of Statistics of Israel (CBS / הלשכה המרכזית לסטטיסטיקה),
 * Media Release 2025/391 — "Current First Names of People Born 1949-2024"
 * (`https://www.cbs.gov.il/he/mediarelease/DocLib/2025/391/11_25_391t1.xlsx`),
 * aggregated across all 8 population × gender sheets (Jewish, Muslim, Christian-Arab,
 * and Druze; Male & Female).
 *
 * The dataset (`./nameInsightsData.json`) is partitioned at build/dev time into
 * 64 deterministic hash-sharded static JSON assets so initial page load adds
 * 0 KB and each results reveal fetches only the single shard (~15 KB raw,
 * ~4.5 KB gzip) containing the winning name.
 */

import { loadShardInTest, SHARD_URLS_BY_COUNTRY } from "virtual:name-insights-shards";
import {
  type CountryCode,
  DEFAULT_COUNTRY_CODE,
  getCountryNormalizer,
  unifyFinalLetters,
} from "@/engine/normalize";
import { getLocale, t } from "@/i18n";
import { recordShardFetch } from "@/telemetry/rumState";
import { getNameInsightsShardIndex } from "./nameInsightsShard";

export interface NameInsightsDecade {
  label: string;
  shortLabel: string;
  startYear: number;
  endYear: number;
  count: number;
}

export interface NameInsightsAttribution {
  readonly sourceName: string;
  readonly shortSource: string;
  readonly yearRange: string;
  readonly metricKind: "residents" | "births";
}

export interface NameInsights {
  name: string;
  country?: CountryCode;
  total: number;
  gender: { male: number; female: number };
  sectors?: { jewish: number; muslim: number; christian: number; druze: number };
  decades: NameInsightsDecade[];
  peakYear: number | null;
  peakYearCount: number;
  attribution?: NameInsightsAttribution;
}

const IL_YEAR_RANGE = "1949–2024";
const US_YEAR_RANGE = "1880–2025";

function createDynamicAttribution(
  country: CountryCode,
  yearRange: string,
  metricKind: "residents" | "births",
): NameInsightsAttribution {
  const sourceNameKey = country === "US" ? "iUsS" : "iIlS";
  const shortNameKey = country === "US" ? "iUsN" : "iIlN";
  return Object.freeze({
    get sourceName(): string {
      return t(sourceNameKey);
    },
    get shortSource(): string {
      return `${t(shortNameKey)} (${yearRange})`;
    },
    yearRange,
    metricKind,
  });
}

export const IL_INSIGHTS_ATTRIBUTION: NameInsightsAttribution = createDynamicAttribution(
  "IL",
  IL_YEAR_RANGE,
  "residents",
);

export const US_INSIGHTS_ATTRIBUTION: NameInsightsAttribution = createDynamicAttribution(
  "US",
  US_YEAR_RANGE,
  "births",
);

export function getNameInsightsAttribution(country: CountryCode): NameInsightsAttribution {
  return country === "US" ? US_INSIGHTS_ATTRIBUTION : IL_INSIGHTS_ATTRIBUTION;
}

/**
 * Packed tuple layouts:
 * - IL (16 ints): [male, female, jewish, muslim, christian, druze, peakYearOr0, peakYearCount, ...8 decades 1949-2024]
 * - US (19 ints): [male, female, peakYearOr0, peakYearCount, ...15 decades 1880s-2020s]
 */
type PackedInsightRow = readonly number[];

interface DecadeSpec {
  readonly heToken?: string;
  readonly enToken?: string;
  readonly fixedLabel?: string;
  readonly fixedShortLabel?: string;
  readonly startYear: number;
  readonly endYear: number;
}

const IL_DECADE_SPECS: readonly DecadeSpec[] = Object.freeze([
  { heToken: "50", enToken: "1950", startYear: 1949, endYear: 1959 },
  { heToken: "60", enToken: "1960", startYear: 1960, endYear: 1969 },
  { heToken: "70", enToken: "1970", startYear: 1970, endYear: 1979 },
  { heToken: "80", enToken: "1980", startYear: 1980, endYear: 1989 },
  { heToken: "90", enToken: "1990", startYear: 1990, endYear: 1999 },
  { heToken: "2000", enToken: "2000", startYear: 2000, endYear: 2009 },
  { heToken: "2010", enToken: "2010", startYear: 2010, endYear: 2019 },
  { fixedLabel: "2020–2024", fixedShortLabel: "2020+", startYear: 2020, endYear: 2024 },
]);

const US_DECADE_SPECS: readonly DecadeSpec[] = Object.freeze([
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

function resolveDecadeMeta(spec: DecadeSpec): { label: string; shortLabel: string } {
  if (spec.fixedLabel) {
    return {
      label: spec.fixedLabel,
      shortLabel: spec.fixedShortLabel ?? spec.fixedLabel,
    };
  }
  const token = getLocale() === "en" ? (spec.enToken ?? "") : (spec.heToken ?? "");
  return {
    label: t("iDec", { decade: token }),
    shortLabel: t("iDecS", { decade: token }),
  };
}

interface FuzzyHit {
  readonly canonical: string;
  readonly row: PackedInsightRow;
}

interface ShardEntry {
  readonly raw: Record<string, PackedInsightRow>;
  fuzzy: Map<string, FuzzyHit> | null;
}

type ShardFetcher = (
  shardIndex: number,
  url: string,
  country?: CountryCode,
) => Promise<Record<string, PackedInsightRow>>;

const shardCache = new Map<string, Promise<ShardEntry>>();
let customShardFetcher: ShardFetcher | null = null;

function getShardCacheKey(country: CountryCode, shardIndex: number): string {
  return `${country}:${shardIndex}`;
}

function nowPerfMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

export async function fetchNameInsightsShard(
  country: CountryCode,
  shardIndex: number,
  url: string,
  fetchFn: typeof fetch = fetch,
): Promise<Record<string, PackedInsightRow>> {
  const startMs = nowPerfMs();
  let response: Response;
  try {
    response = await fetchFn(url);
  } catch (err) {
    recordShardFetch(country, Math.max(0, nowPerfMs() - startMs), "network_error", 0);
    throw err;
  }
  if (!response.ok) {
    recordShardFetch(country, Math.max(0, nowPerfMs() - startMs), "http_error", response.status);
    throw new Error(
      `Failed to fetch name insights shard ${country}:${shardIndex}: HTTP ${response.status}`,
    );
  }
  try {
    const data = (await response.json()) as Record<string, PackedInsightRow>;
    recordShardFetch(country, Math.max(0, nowPerfMs() - startMs), "ok", response.status);
    return data;
  } catch (err) {
    recordShardFetch(country, Math.max(0, nowPerfMs() - startMs), "network_error", response.status);
    throw err;
  }
}

async function defaultFetchShard(
  country: CountryCode,
  shardIndex: number,
  url: string,
): Promise<Record<string, PackedInsightRow>> {
  if (loadShardInTest) {
    return loadShardInTest(country, shardIndex);
  }
  return fetchNameInsightsShard(country, shardIndex, url);
}

function getShard(country: CountryCode, shardIndex: number): Promise<ShardEntry> {
  const cacheKey = getShardCacheKey(country, shardIndex);
  const existing = shardCache.get(cacheKey);
  if (existing) {
    return existing;
  }

  const urls = SHARD_URLS_BY_COUNTRY[country];
  const url = urls?.[shardIndex];
  if (!url) {
    return Promise.reject(new Error(`Invalid name insights shard index: ${country}:${shardIndex}`));
  }

  const fetchPromise = customShardFetcher
    ? country === DEFAULT_COUNTRY_CODE
      ? customShardFetcher(shardIndex, url)
      : customShardFetcher(shardIndex, url, country)
    : defaultFetchShard(country, shardIndex, url);

  const promise = fetchPromise
    .then((raw): ShardEntry => ({ raw, fuzzy: null }))
    .catch((err) => {
      shardCache.delete(cacheKey);
      throw err;
    });

  shardCache.set(cacheKey, promise);
  return promise;
}

function getExactRow(
  raw: Record<string, PackedInsightRow>,
  key: string,
): PackedInsightRow | undefined {
  return Object.hasOwn(raw, key) ? raw[key] : undefined;
}

function getShardFuzzyIndex(
  shard: ShardEntry,
  country: CountryCode,
): ReadonlyMap<string, FuzzyHit> {
  if (!shard.fuzzy) {
    const fuzzy = new Map<string, FuzzyHit>();
    for (const [canonical, row] of Object.entries(shard.raw)) {
      const total = (row[0] ?? 0) + (row[1] ?? 0);
      const fuzzyKey = country === "US" ? canonical.toLowerCase() : unifyFinalLetters(canonical);
      const existing = fuzzy.get(fuzzyKey);
      const existingTotal = existing ? (existing.row[0] ?? 0) + (existing.row[1] ?? 0) : -1;
      if (!existing || total > existingTotal) {
        fuzzy.set(fuzzyKey, { canonical, row });
      }
    }
    shard.fuzzy = fuzzy;
  }
  return shard.fuzzy;
}

function unpackInsight(
  canonical: string,
  row: PackedInsightRow,
  country: CountryCode,
): NameInsights {
  const male = row[0] ?? 0;
  const female = row[1] ?? 0;

  if (country === "US") {
    const peakYearOr0 = row[2] ?? 0;
    const peakYearCount = peakYearOr0 > 0 ? (row[3] ?? 0) : 0;
    const decades: NameInsightsDecade[] = US_DECADE_SPECS.map((spec, idx) => {
      const { label, shortLabel } = resolveDecadeMeta(spec);
      return {
        label,
        shortLabel,
        startYear: spec.startYear,
        endYear: spec.endYear,
        count: row[4 + idx] ?? 0,
      };
    });

    return {
      name: canonical,
      country: "US",
      total: male + female,
      gender: { male, female },
      decades,
      peakYear: peakYearOr0 > 0 ? peakYearOr0 : null,
      peakYearCount,
      attribution: US_INSIGHTS_ATTRIBUTION,
    };
  }

  const jewish = row[2] ?? 0;
  const muslim = row[3] ?? 0;
  const christian = row[4] ?? 0;
  const druze = row[5] ?? 0;
  const peakYearOr0 = row[6] ?? 0;
  const peakYearCount = peakYearOr0 > 0 ? (row[7] ?? 0) : 0;

  const decades: NameInsightsDecade[] = IL_DECADE_SPECS.map((spec, idx) => {
    const { label, shortLabel } = resolveDecadeMeta(spec);
    return {
      label,
      shortLabel,
      startYear: spec.startYear,
      endYear: spec.endYear,
      count: row[8 + idx] ?? 0,
    };
  });

  return {
    name: canonical,
    country: "IL",
    total: male + female,
    gender: { male, female },
    sectors: { jewish, muslim, christian, druze },
    decades,
    peakYear: peakYearOr0 > 0 ? peakYearOr0 : null,
    peakYearCount,
    attribution: IL_INSIGHTS_ATTRIBUTION,
  };
}

function resolveInShard(shard: ShardEntry, norm: string, country: CountryCode): FuzzyHit | null {
  return getCountryNormalizer(country).resolve(
    norm,
    (variant) => {
      const row = getExactRow(shard.raw, variant);
      return row ? { canonical: variant, row } : null;
    },
    (variant) => getShardFuzzyIndex(shard, country).get(variant),
  );
}

/**
 * Triggers background loading of the single name insights shard for `rawName`
 * in the requested country so subsequent `loadNameInsights` calls resolve from cache.
 * Calling without a name (or with an empty name) is a safe no-op.
 */
export function preloadNameInsights(
  rawName?: string,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): void {
  if (!rawName) return;
  const norm = getCountryNormalizer(country).normalize(rawName);
  if (!norm) return;

  const shardIndex = getNameInsightsShardIndex(norm, country);
  void getShard(country, shardIndex).catch(() => {
    // benign-catch: swallow preload errors; explicit loadNameInsights calls will retry
  });
}

/**
 * Lazy-loads demographic & decade trend insights for a first name in the
 * requested country (`IL` CBS 1949–2024 or `US` SSA 1880–2025), returning `null`
 * if the name is not in the dataset.
 */
export async function loadNameInsights(
  rawName: string,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): Promise<NameInsights | null> {
  const norm = getCountryNormalizer(country).normalize(rawName);
  if (!norm) return null;

  const shardIndex = getNameInsightsShardIndex(norm, country);
  const shard = await getShard(country, shardIndex);
  const hit = resolveInShard(shard, norm, country);
  if (!hit) return null;

  return unpackInsight(hit.canonical, hit.row, country);
}

/**
 * Test-only helper to clear the per-shard cache and optionally install a custom
 * shard fetcher for verifying single-shard isolation and retry recovery.
 */
export function __resetNameInsightsForTests(fetcher?: ShardFetcher | null): void {
  shardCache.clear();
  if (fetcher !== undefined) {
    customShardFetcher = fetcher;
  }
}
