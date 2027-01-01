/**
 * Deterministic hash-sharding utilities for `nameInsightsData.json`.
 *
 * Shared between build/dev tooling (`vite.config.ts`) and runtime lookup
 * (`src/data/nameInsights.ts`). Uses a relative import so Node/Vite config
 * loading does not depend on `@/` path aliases.
 */

import {
  type CountryCode,
  DEFAULT_COUNTRY_CODE,
  foldLatinForMatching,
  normalizeEnglishName,
  normalizeLatinName,
  unifyFinalLetters,
} from "../engine/normalize.ts";
import {
  COUNTRY_DATASET_LIST,
  COUNTRY_DATASET_MANIFEST,
  type InsightsShardKeyNormalizer,
} from "./countryDatasetManifest.ts";

export const NAME_INSIGHTS_SHARD_COUNT =
  COUNTRY_DATASET_MANIFEST[DEFAULT_COUNTRY_CODE].insights.shardCount;

export const NAME_INSIGHTS_SHARD_COUNTS: Readonly<Record<CountryCode, number>> = Object.freeze(
  Object.fromEntries(
    COUNTRY_DATASET_LIST.map((entry) => [entry.code, entry.insights.shardCount]),
  ) as Record<CountryCode, number>,
);

const FNV1A_32_OFFSET_BASIS = 0x811c9dc5;
const FNV1A_32_PRIME = 0x01000193;

/**
 * Returns the configured shard count for the requested country from the shared manifest.
 */
export function getNameInsightsShardCount(country: CountryCode = DEFAULT_COUNTRY_CODE): number {
  return COUNTRY_DATASET_MANIFEST[country]?.insights.shardCount ?? NAME_INSIGHTS_SHARD_COUNT;
}

/**
 * Returns the zero-padding width for shard IDs (3 digits when `shardCount > 99`, else 2).
 */
export function getShardIdWidth(shardCount: number = NAME_INSIGHTS_SHARD_COUNT): number {
  return shardCount > 99 ? 3 : 2;
}

const SHARD_KEY_NORMALIZER_FNS: Readonly<
  Record<InsightsShardKeyNormalizer, (value: string) => string>
> = Object.freeze({
  hebrew: (value: string) => unifyFinalLetters(value).replace(/-/g, " "),
  latin: (value: string) => normalizeEnglishName(value).toLowerCase(),
  latin_nfc: (value: string) => foldLatinForMatching(normalizeLatinName(value)).replace(/-/g, " "),
});

/**
 * Computes the unified shard routing key for an explicit manifest normalization
 * strategy (`"hebrew"` or `"latin"`).
 */
export function getNameInsightsShardKeyForNormalizer(
  canonicalOrNormalized: string,
  normalizer: InsightsShardKeyNormalizer,
): string {
  return SHARD_KEY_NORMALIZER_FNS[normalizer](canonicalOrNormalized);
}

/**
 * Computes the unified shard routing key so country-specific variants always
 * route to the exact same shard, selecting normalization declaratively from
 * `COUNTRY_DATASET_MANIFEST[country].insights.shardKeyNormalizer`.
 */
function getNameInsightsShardKey(
  canonicalOrNormalized: string,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): string {
  const normalizer =
    COUNTRY_DATASET_MANIFEST[country]?.insights.shardKeyNormalizer ??
    COUNTRY_DATASET_MANIFEST[DEFAULT_COUNTRY_CODE].insights.shardKeyNormalizer;
  return getNameInsightsShardKeyForNormalizer(canonicalOrNormalized, normalizer);
}

/**
 * Deterministic 32-bit FNV-1a hash over UTF-16 code units.
 */
function hashNameInsightsShardKey(key: string): number {
  let hash = FNV1A_32_OFFSET_BASIS;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, FNV1A_32_PRIME);
  }
  return hash >>> 0;
}

/**
 * Maps a canonical or normalized name to a shard index in `[0, shardCount - 1]`.
 */
export function getNameInsightsShardIndex(
  canonicalOrNormalized: string,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  shardCount: number = getNameInsightsShardCount(country),
): number {
  const key = getNameInsightsShardKey(canonicalOrNormalized, country);
  return hashNameInsightsShardKey(key) % shardCount;
}

/**
 * Formats a shard index as a zero-padded string:
 * - 2 digits (`"00"` .. `"63"`) when `shardCount <= 99`
 * - 3 digits (`"000"` .. `"255"`) when `shardCount > 99`
 */
export function formatShardId(
  shardIndex: number,
  shardCount: number = NAME_INSIGHTS_SHARD_COUNT,
): string {
  return String(shardIndex).padStart(getShardIdWidth(shardCount), "0");
}

/**
 * Partitions a monolithic insights dictionary into deterministic country shards,
 * preserving original entry insertion order within each shard so fuzzy
 * collision tie-breaking remains identical to the monolithic index.
 */
export function partitionNameInsightsData<T>(
  raw: Record<string, T>,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  shardCount: number = getNameInsightsShardCount(country),
): Record<string, T>[] {
  const shards: Record<string, T>[] = Array.from({ length: shardCount }, () => ({}));

  for (const [canonical, row] of Object.entries(raw)) {
    const shardIndex = getNameInsightsShardIndex(canonical, country, shardCount);
    const bucket = shards[shardIndex];
    if (bucket) {
      bucket[canonical] = row;
    }
  }

  return shards;
}
