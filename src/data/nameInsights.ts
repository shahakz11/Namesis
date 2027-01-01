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

import { loadShardInTest, loadShardUrlsForCountry } from "virtual:name-insights-shards";
import {
  type CountryCode,
  DEFAULT_COUNTRY_CODE,
  getCountryNormalizer,
  unifyFinalLetters,
} from "@/engine/normalize";
import { getLocale, t } from "@/i18n";
import { recordShardFetch } from "@/telemetry/rumState";
import { GAME_COUNTRIES } from "@/types";
import type { InsightsTupleLayout } from "./countryDatasetManifest";
import { type CountryInsightsDecadeSpec, getCountryDescriptor } from "./countryRegistry";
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

function createDynamicAttribution(country: CountryCode): NameInsightsAttribution {
  const { sourceNameKey, shortNameKey, yearRange, metricKind } =
    getCountryDescriptor(country).insights;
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

const INSIGHTS_ATTRIBUTION_BY_COUNTRY: Readonly<Record<CountryCode, NameInsightsAttribution>> =
  Object.freeze(
    Object.fromEntries(
      GAME_COUNTRIES.map((country) => [country, createDynamicAttribution(country)]),
    ) as Record<CountryCode, NameInsightsAttribution>,
  );

export const IL_INSIGHTS_ATTRIBUTION: NameInsightsAttribution = INSIGHTS_ATTRIBUTION_BY_COUNTRY.IL;

export const US_INSIGHTS_ATTRIBUTION: NameInsightsAttribution = INSIGHTS_ATTRIBUTION_BY_COUNTRY.US;

export function getNameInsightsAttribution(country: CountryCode): NameInsightsAttribution {
  return INSIGHTS_ATTRIBUTION_BY_COUNTRY[country];
}

/**
 * Packed tuple layouts declared by `COUNTRY_DATASET_MANIFEST`:
 * - `sectors`: [male, female, jewish, muslim, christian, druze, peakYearOr0, peakYearCount, ...decades]
 * - `decades-only`: [male, female, peakYearOr0, peakYearCount, ...decades]
 */
type PackedInsightRow = readonly number[];

function resolveDecadeMeta(spec: CountryInsightsDecadeSpec): { label: string; shortLabel: string } {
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
const shardUrlsCache = new Map<CountryCode, Promise<readonly string[]>>();
let customShardFetcher: ShardFetcher | null = null;

function getShardUrls(country: CountryCode): Promise<readonly string[]> {
  const existing = shardUrlsCache.get(country);
  if (existing) {
    return existing;
  }
  const promise = loadShardUrlsForCountry(country).catch((err) => {
    shardUrlsCache.delete(country);
    throw err;
  });
  shardUrlsCache.set(country, promise);
  return promise;
}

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

function getShard(country: CountryCode, shardIndex: number): Promise<ShardEntry> {
  const cacheKey = getShardCacheKey(country, shardIndex);
  const existing = shardCache.get(cacheKey);
  if (existing) {
    return existing;
  }

  const promise = (async (): Promise<ShardEntry> => {
    if (!customShardFetcher && loadShardInTest) {
      const raw = await loadShardInTest(country, shardIndex);
      return { raw, fuzzy: null };
    }
    const urls = await getShardUrls(country);
    const url = urls[shardIndex];
    if (!url) {
      throw new Error(`Invalid name insights shard index: ${country}:${shardIndex}`);
    }
    const raw = customShardFetcher
      ? country === DEFAULT_COUNTRY_CODE
        ? await customShardFetcher(shardIndex, url)
        : await customShardFetcher(shardIndex, url, country)
      : await fetchNameInsightsShard(country, shardIndex, url);
    return { raw, fuzzy: null };
  })().catch((err) => {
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
    const fuzzyStrategy = getCountryDescriptor(country).database.fuzzyStrategy;
    const normalizer = getCountryNormalizer(country);
    for (const [canonical, row] of Object.entries(shard.raw)) {
      const total = (row[0] ?? 0) + (row[1] ?? 0);
      const fuzzyKey =
        fuzzyStrategy === "hebrew_final_letters"
          ? unifyFinalLetters(canonical)
          : fuzzyStrategy === "dedupe_key"
            ? normalizer.toDedupeKey(canonical)
            : canonical.toLowerCase();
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

export interface InsightUnpackSpec {
  readonly tupleLayout: InsightsTupleLayout;
  readonly decadeSpecs: readonly CountryInsightsDecadeSpec[];
  readonly attribution?: NameInsightsAttribution;
}

export function unpackInsightTuple(
  canonical: string,
  row: PackedInsightRow,
  spec: InsightUnpackSpec,
  country?: CountryCode,
): NameInsights {
  const male = row[0] ?? 0;
  const female = row[1] ?? 0;
  const { tupleLayout, decadeSpecs, attribution } = spec;

  if (tupleLayout === "decades-only") {
    const peakYearOr0 = row[2] ?? 0;
    const peakYearCount = peakYearOr0 > 0 ? (row[3] ?? 0) : 0;
    const decades: NameInsightsDecade[] = decadeSpecs.map((decadeSpec, idx) => {
      const { label, shortLabel } = resolveDecadeMeta(decadeSpec);
      return {
        label,
        shortLabel,
        startYear: decadeSpec.startYear,
        endYear: decadeSpec.endYear,
        count: row[4 + idx] ?? 0,
      };
    });

    return {
      name: canonical,
      ...(country ? { country } : {}),
      total: male + female,
      gender: { male, female },
      decades,
      peakYear: peakYearOr0 > 0 ? peakYearOr0 : null,
      peakYearCount,
      ...(attribution ? { attribution } : {}),
    };
  }

  const jewish = row[2] ?? 0;
  const muslim = row[3] ?? 0;
  const christian = row[4] ?? 0;
  const druze = row[5] ?? 0;
  const peakYearOr0 = row[6] ?? 0;
  const peakYearCount = peakYearOr0 > 0 ? (row[7] ?? 0) : 0;

  const decades: NameInsightsDecade[] = decadeSpecs.map((decadeSpec, idx) => {
    const { label, shortLabel } = resolveDecadeMeta(decadeSpec);
    return {
      label,
      shortLabel,
      startYear: decadeSpec.startYear,
      endYear: decadeSpec.endYear,
      count: row[8 + idx] ?? 0,
    };
  });

  return {
    name: canonical,
    ...(country ? { country } : {}),
    total: male + female,
    gender: { male, female },
    sectors: { jewish, muslim, christian, druze },
    decades,
    peakYear: peakYearOr0 > 0 ? peakYearOr0 : null,
    peakYearCount,
    ...(attribution ? { attribution } : {}),
  };
}

function unpackInsight(
  canonical: string,
  row: PackedInsightRow,
  country: CountryCode,
): NameInsights {
  const { tupleLayout, decadeSpecs } = getCountryDescriptor(country).insights;
  return unpackInsightTuple(
    canonical,
    row,
    {
      tupleLayout,
      decadeSpecs,
      attribution: getNameInsightsAttribution(country),
    },
    country,
  );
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
  shardUrlsCache.clear();
  if (fetcher !== undefined) {
    customShardFetcher = fetcher;
  }
}
