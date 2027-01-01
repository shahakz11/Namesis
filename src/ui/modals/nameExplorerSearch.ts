/**
 * Pure suggestion ranking and caching helpers for the Name Explorer modal.
 */

import { getCountryDescriptor } from "@/data/countryRegistry";
import type { NameDatabase } from "@/engine/database";
import { foldLatinForMatching, getCountryNormalizer, unifyFinalLetters } from "@/engine/normalize";

export const MAX_NAME_EXPLORER_SUGGESTIONS = 8;

interface NameExplorerSuggestion {
  readonly name: string;
  readonly count: number;
}

const featuredSuggestionsCache = new WeakMap<NameDatabase, readonly NameExplorerSuggestion[]>();
const foldedPrefixKeysCache = new WeakMap<NameDatabase, readonly string[]>();

function foldPrefixKey(input: string): string {
  return foldLatinForMatching(input).replace(/[\s-]+/g, " ");
}

function getFoldedPrefixKeys(db: NameDatabase, keys: readonly string[]): readonly string[] {
  const cached = foldedPrefixKeysCache.get(db);
  if (cached && cached.length === keys.length) {
    return cached;
  }
  const folded = keys.map((key) => foldPrefixKey(key));
  foldedPrefixKeysCache.set(db, folded);
  return folded;
}

export function getTopSuggestionsForDatabase(
  db: NameDatabase,
  limit: number,
): readonly NameExplorerSuggestion[] {
  const cached = featuredSuggestionsCache.get(db);
  if (cached && cached.length >= limit) {
    return cached.slice(0, limit);
  }

  const keys = db.getAllKeys();
  const counts = db.getAllCounts?.();
  const top: NameExplorerSuggestion[] = [];

  for (let i = 0; i < keys.length; i += 1) {
    const name = keys[i];
    if (!name) continue;
    const count = counts ? (counts[i] ?? 0) : (db.getCountForKey(name) ?? 0);
    if (count <= 0) continue;

    if (top.length < limit) {
      top.push({ name, count });
      if (top.length === limit) {
        top.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
      }
      continue;
    }

    const last = top[top.length - 1];
    if (last && count > last.count) {
      top[top.length - 1] = { name, count };
      top.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    }
  }

  top.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  if (limit >= MAX_NAME_EXPLORER_SUGGESTIONS) {
    featuredSuggestionsCache.set(db, top);
  }
  return top;
}

/**
 * Searches a `NameDatabase` using exact/normalized lookup plus prefix matching,
 * returning up to `limit` suggestions ranked by exact match first and population
 * count descending.
 */
export function searchNameDatabaseSuggestions(
  db: NameDatabase,
  rawQuery: string,
  limit: number = MAX_NAME_EXPLORER_SUGGESTIONS,
): NameExplorerSuggestion[] {
  if (limit <= 0) return [];
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    return [...getTopSuggestionsForDatabase(db, limit)];
  }

  const results: NameExplorerSuggestion[] = [];
  const seen = new Set<string>();

  const exactLookup = db.lookup(trimmed);
  if (exactLookup.found && exactLookup.count > 0 && exactLookup.canonical) {
    results.push({ name: exactLookup.canonical, count: exactLookup.count });
    seen.add(exactLookup.canonical);
  }

  const normalizer = getCountryNormalizer(db.country);
  const normalized = normalizer.normalize(trimmed);
  const queryBase = normalized || trimmed;
  const fuzzyStrategy = getCountryDescriptor(db.country).database.fuzzyStrategy;
  const useHebrewFuzzy = fuzzyStrategy === "hebrew_final_letters";
  const useDedupeKeyFuzzy = fuzzyStrategy === "dedupe_key";
  const lowerPrefix = useHebrewFuzzy || useDedupeKeyFuzzy ? "" : queryBase.toLowerCase();
  const hebrewFuzzyPrefix = useHebrewFuzzy ? unifyFinalLetters(queryBase) : "";
  const dedupeFuzzyPrefix = useDedupeKeyFuzzy ? foldPrefixKey(queryBase) : "";

  const keys = db.getAllKeys();
  const counts = db.getAllCounts?.();
  const foldedKeys = useDedupeKeyFuzzy ? getFoldedPrefixKeys(db, keys) : null;
  const prefixMatches: NameExplorerSuggestion[] = [];

  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (!key || seen.has(key)) continue;

    let matches = false;
    if (useHebrewFuzzy) {
      matches =
        (queryBase.length > 0 && key.startsWith(queryBase)) ||
        (hebrewFuzzyPrefix.length > 0 && unifyFinalLetters(key).startsWith(hebrewFuzzyPrefix));
    } else if (useDedupeKeyFuzzy) {
      const foldedKey = foldedKeys?.[i] ?? "";
      matches = dedupeFuzzyPrefix.length > 0 && foldedKey.startsWith(dedupeFuzzyPrefix);
    } else {
      matches = lowerPrefix.length > 0 && key.toLowerCase().startsWith(lowerPrefix);
    }
    if (!matches) continue;

    const count = counts ? (counts[i] ?? 0) : (db.getCountForKey(key) ?? 0);
    if (count <= 0) continue;
    prefixMatches.push({ name: key, count });
  }

  prefixMatches.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  const remaining = Math.max(0, limit - results.length);
  for (let i = 0; i < Math.min(remaining, prefixMatches.length); i += 1) {
    const match = prefixMatches[i];
    if (match) {
      results.push(match);
    }
  }

  return results;
}
