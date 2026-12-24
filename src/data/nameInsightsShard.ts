/**
 * Deterministic hash-sharding utilities for `nameInsightsData.json`.
 *
 * Shared between build/dev tooling (`vite.config.ts`) and runtime lookup
 * (`src/data/nameInsights.ts`). Uses a relative import so Node/Vite config
 * loading does not depend on `@/` path aliases.
 */

import { unifyFinalLetters } from "../engine/normalize";

export const NAME_INSIGHTS_SHARD_COUNT = 64;

const FNV1A_32_OFFSET_BASIS = 0x811c9dc5;
const FNV1A_32_PRIME = 0x01000193;

/**
 * Computes the unified shard routing key so exact, space<->hyphen, and
 * Hebrew final-letter variants always route to the exact same shard.
 */
export function getNameInsightsShardKey(canonicalOrNormalized: string): string {
  return unifyFinalLetters(canonicalOrNormalized).replace(/-/g, " ");
}

/**
 * Deterministic 32-bit FNV-1a hash over UTF-16 code units.
 */
export function hashNameInsightsShardKey(key: string): number {
  let hash = FNV1A_32_OFFSET_BASIS;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, FNV1A_32_PRIME);
  }
  return hash >>> 0;
}

/**
 * Maps a canonical or normalized Hebrew name to a shard index in `[0, 63]`.
 */
export function getNameInsightsShardIndex(canonicalOrNormalized: string): number {
  const key = getNameInsightsShardKey(canonicalOrNormalized);
  return hashNameInsightsShardKey(key) % NAME_INSIGHTS_SHARD_COUNT;
}

/**
 * Formats a shard index as a zero-padded 2-digit string (`"00"` .. `"63"`).
 */
export function formatShardId(shardIndex: number): string {
  return String(shardIndex).padStart(2, "0");
}

/**
 * Partitions a monolithic insights dictionary into 64 deterministic shards,
 * preserving original entry insertion order within each shard so fuzzy
 * collision tie-breaking remains identical to the monolithic index.
 */
export function partitionNameInsightsData<T>(
  raw: Record<string, T>,
): Record<string, T>[] {
  const shards: Record<string, T>[] = Array.from(
    { length: NAME_INSIGHTS_SHARD_COUNT },
    () => ({}),
  );

  for (const [canonical, row] of Object.entries(raw)) {
    const shardIndex = getNameInsightsShardIndex(canonical);
    const bucket = shards[shardIndex];
    if (bucket) {
      bucket[canonical] = row;
    }
  }

  return shards;
}
