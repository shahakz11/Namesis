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

import { loadShardInTest, SHARD_URLS } from "virtual:name-insights-shards";
import { normalizeHebrewName, unifyFinalLetters } from "@/engine/normalize";
import { getNameInsightsShardIndex } from "./nameInsightsShard";

export interface NameInsightsDecade {
  label: string;
  shortLabel: string;
  startYear: number;
  endYear: number;
  count: number;
}

export interface NameInsights {
  name: string;
  total: number;
  gender: { male: number; female: number };
  sectors: { jewish: number; muslim: number; christian: number; druze: number };
  decades: NameInsightsDecade[];
  peakYear: number | null;
  peakYearCount: number;
}

/**
 * Packed 16-integer tuple layout in `nameInsightsData.json`:
 * [0] male
 * [1] female
 * [2] jewish
 * [3] muslim
 * [4] christian
 * [5] druze
 * [6] peakYearOr0 (0 when all yearly cells are CBS privacy-suppressed `< 5`)
 * [7] peakYearCount
 * [8..15] 8 decade bucket counts (1949-1959 .. 2020-2024)
 */
type PackedInsightRow = readonly number[];

interface DecadeMeta {
  readonly label: string;
  readonly shortLabel: string;
  readonly startYear: number;
  readonly endYear: number;
}

const DECADE_META: readonly DecadeMeta[] = Object.freeze([
  { label: "שנות ה-50", shortLabel: "50s", startYear: 1949, endYear: 1959 },
  { label: "שנות ה-60", shortLabel: "60s", startYear: 1960, endYear: 1969 },
  { label: "שנות ה-70", shortLabel: "70s", startYear: 1970, endYear: 1979 },
  { label: "שנות ה-80", shortLabel: "80s", startYear: 1980, endYear: 1989 },
  { label: "שנות ה-90", shortLabel: "90s", startYear: 1990, endYear: 1999 },
  { label: "שנות ה-2000", shortLabel: "2000s", startYear: 2000, endYear: 2009 },
  { label: "שנות ה-2010", shortLabel: "2010s", startYear: 2010, endYear: 2019 },
  { label: "2020–2024", shortLabel: "2020+", startYear: 2020, endYear: 2024 },
]);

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
) => Promise<Record<string, PackedInsightRow>>;

const shardCache = new Map<number, Promise<ShardEntry>>();
let customShardFetcher: ShardFetcher | null = null;

async function defaultFetchShard(
  shardIndex: number,
  url: string,
): Promise<Record<string, PackedInsightRow>> {
  if (loadShardInTest) {
    return loadShardInTest(shardIndex);
  }
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(
      `Failed to fetch name insights shard ${shardIndex}: HTTP ${response.status}`,
    );
  }
  return (await response.json()) as Record<string, PackedInsightRow>;
}

function getShard(shardIndex: number): Promise<ShardEntry> {
  const existing = shardCache.get(shardIndex);
  if (existing) {
    return existing;
  }

  const url = SHARD_URLS[shardIndex];
  if (!url) {
    return Promise.reject(
      new Error(`Invalid name insights shard index: ${shardIndex}`),
    );
  }

  const fetcher = customShardFetcher ?? defaultFetchShard;
  const promise = fetcher(shardIndex, url)
    .then((raw): ShardEntry => ({ raw, fuzzy: null }))
    .catch((err) => {
      shardCache.delete(shardIndex);
      throw err;
    });

  shardCache.set(shardIndex, promise);
  return promise;
}

function getExactRow(
  raw: Record<string, PackedInsightRow>,
  key: string,
): PackedInsightRow | undefined {
  return Object.prototype.hasOwnProperty.call(raw, key) ? raw[key] : undefined;
}

function getShardFuzzyIndex(shard: ShardEntry): ReadonlyMap<string, FuzzyHit> {
  if (!shard.fuzzy) {
    const fuzzy = new Map<string, FuzzyHit>();
    for (const [canonical, row] of Object.entries(shard.raw)) {
      const total = (row[0] ?? 0) + (row[1] ?? 0);
      const fuzzyKey = unifyFinalLetters(canonical);
      const existing = fuzzy.get(fuzzyKey);
      const existingTotal = existing
        ? (existing.row[0] ?? 0) + (existing.row[1] ?? 0)
        : -1;
      if (!existing || total > existingTotal) {
        fuzzy.set(fuzzyKey, { canonical, row });
      }
    }
    shard.fuzzy = fuzzy;
  }
  return shard.fuzzy;
}

function unpackInsight(canonical: string, row: PackedInsightRow): NameInsights {
  const male = row[0] ?? 0;
  const female = row[1] ?? 0;
  const jewish = row[2] ?? 0;
  const muslim = row[3] ?? 0;
  const christian = row[4] ?? 0;
  const druze = row[5] ?? 0;
  const peakYearOr0 = row[6] ?? 0;
  const peakYearCount = peakYearOr0 > 0 ? (row[7] ?? 0) : 0;

  const decades: NameInsightsDecade[] = DECADE_META.map((meta, idx) => ({
    label: meta.label,
    shortLabel: meta.shortLabel,
    startYear: meta.startYear,
    endYear: meta.endYear,
    count: row[8 + idx] ?? 0,
  }));

  return {
    name: canonical,
    total: male + female,
    gender: { male, female },
    sectors: { jewish, muslim, christian, druze },
    decades,
    peakYear: peakYearOr0 > 0 ? peakYearOr0 : null,
    peakYearCount,
  };
}

function resolveInShard(shard: ShardEntry, norm: string): FuzzyHit | null {
  // 1. Exact normalized match (zero fuzzy indexing)
  const exactRow = getExactRow(shard.raw, norm);
  if (exactRow) {
    return { canonical: norm, row: exactRow };
  }

  // 2. Bidirectional space <-> hyphen fallback (e.g. "בת-שבע" -> "בת שבע")
  if (norm.includes(" ")) {
    const hyphenKey = norm.replace(/ /g, "-");
    const hyphenRow = getExactRow(shard.raw, hyphenKey);
    if (hyphenRow) {
      return { canonical: hyphenKey, row: hyphenRow };
    }
  }
  if (norm.includes("-")) {
    const spacedKey = norm.replace(/-/g, " ");
    const spacedRow = getExactRow(shard.raw, spacedKey);
    if (spacedRow) {
      return { canonical: spacedKey, row: spacedRow };
    }
  }

  // 3. Lazily build per-shard final-letter unified index only on exact miss
  const fuzzy = getShardFuzzyIndex(shard);
  const fuzzyHit = fuzzy.get(unifyFinalLetters(norm));
  if (fuzzyHit) {
    return fuzzyHit;
  }

  // 4. Bidirectional space <-> hyphen + final-letter unified lookup
  if (norm.includes(" ")) {
    const hyphenFuzzy = fuzzy.get(unifyFinalLetters(norm.replace(/ /g, "-")));
    if (hyphenFuzzy) {
      return hyphenFuzzy;
    }
  }
  if (norm.includes("-")) {
    const spacedFuzzy = fuzzy.get(unifyFinalLetters(norm.replace(/-/g, " ")));
    if (spacedFuzzy) {
      return spacedFuzzy;
    }
  }

  return null;
}

/**
 * Triggers background loading of the single CBS name insights shard for `rawName`
 * so subsequent `loadNameInsights(rawName)` calls resolve immediately from cache.
 * Calling without a name (or with an empty name) is a safe no-op.
 */
export function preloadNameInsights(rawName?: string): void {
  if (!rawName) return;
  const norm = normalizeHebrewName(rawName);
  if (!norm) return;

  const shardIndex = getNameInsightsShardIndex(norm);
  void getShard(shardIndex).catch(() => {
    // Swallow preload errors; explicit `loadNameInsights` calls will retry.
  });
}

/**
 * Lazy-loads the official CBS 1949–2024 demographic & decade trend insights
 * for a Hebrew first name, returning `null` if the name is not in the dataset.
 */
export async function loadNameInsights(rawName: string): Promise<NameInsights | null> {
  const norm = normalizeHebrewName(rawName);
  if (!norm) return null;

  const shardIndex = getNameInsightsShardIndex(norm);
  const shard = await getShard(shardIndex);
  const hit = resolveInShard(shard, norm);
  if (!hit) return null;

  return unpackInsight(hit.canonical, hit.row);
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
