/**
 * Pure suggestion ranking and caching helpers for the Name Explorer modal.
 */

import type { CountryFuzzyStrategy } from "@/data/countryDatasetManifest";
import { getCountryDescriptor } from "@/data/countryRegistry";
import { getCountryCalibration } from "@/engine/calibration";
import type { NameDatabase } from "@/engine/database";
import { foldLatinForMatching, getCountryNormalizer, unifyFinalLetters } from "@/engine/normalize";

export const MAX_NAME_EXPLORER_SUGGESTIONS = 8;

const IDLE_BUILD_CHUNK_SIZE = 2048;
const IDLE_FALLBACK_BUDGET_MS = 6;
const IDLE_FALLBACK_DELAY_MS = 16;
const IDLE_MIN_REMAINING_MS = 2;

export interface NameExplorerSuggestion {
  readonly name: string;
  readonly count: number;
}

interface SortedPrefixIndex {
  readonly sortedKeys: readonly string[];
  readonly indices: Uint32Array;
}

interface PrefixIndexState {
  readonly keyCount: number;
  readonly strategy: CountryFuzzyStrategy;
  cursor: number;
  isSortedTitleCaseAscii: boolean;
  rawKeys: string[] | null;
  index: SortedPrefixIndex | null;
  ready: boolean;
  lookupWarmed: boolean;
}

interface IdleDeadlineLike {
  timeRemaining(): number;
}

interface IdleGlobalLike {
  requestIdleCallback?: (callback: (deadline: IdleDeadlineLike) => void) => number;
  cancelIdleCallback?: (handle: number) => void;
}

const featuredSuggestionsCache = new WeakMap<NameDatabase, readonly NameExplorerSuggestion[]>();
const prefixIndexCache = new WeakMap<NameDatabase, PrefixIndexState>();

function foldPrefixKey(input: string): string {
  return foldLatinForMatching(input).replace(/[\s-]+/g, " ");
}

function isTitleCaseAscii(value: string): boolean {
  if (value.length === 0) return false;
  const first = value.charCodeAt(0);
  if (first < 65 || first > 90) return false;
  for (let i = 1; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 97 || code > 122) return false;
  }
  return true;
}

function isAsciiLowercase(value: string): boolean {
  if (value.length === 0) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 97 || code > 122) return false;
  }
  return true;
}

function lowerBound(sortedKeys: readonly string[], target: string): number {
  let lo = 0;
  let hi = sortedKeys.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((sortedKeys[mid] ?? "") < target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function nextPrefixBound(prefix: string): string | null {
  for (let i = prefix.length - 1; i >= 0; i -= 1) {
    const code = prefix.charCodeAt(i);
    if (code < 0xffff) {
      return prefix.slice(0, i) + String.fromCharCode(code + 1);
    }
  }
  return null;
}

function shouldRankBefore(
  nameA: string,
  countA: number,
  nameB: string,
  countB: number,
  collationLocale: string,
): boolean {
  if (countA !== countB) {
    return countA > countB;
  }
  return nameA.localeCompare(nameB, collationLocale) < 0;
}

function insertTopK(
  top: NameExplorerSuggestion[],
  limit: number,
  name: string,
  count: number,
  collationLocale: string,
): void {
  if (limit <= 0) return;

  if (top.length === limit) {
    const last = top[limit - 1];
    if (last && !shouldRankBefore(name, count, last.name, last.count, collationLocale)) {
      return;
    }
    let idx = limit - 1;
    while (idx > 0) {
      const prev = top[idx - 1];
      if (!prev || !shouldRankBefore(name, count, prev.name, prev.count, collationLocale)) {
        break;
      }
      top[idx] = prev;
      idx -= 1;
    }
    top[idx] = { name, count };
    return;
  }

  let idx = top.length;
  const entry: NameExplorerSuggestion = { name, count };
  top.push(entry);
  while (idx > 0) {
    const prev = top[idx - 1];
    if (!prev || !shouldRankBefore(name, count, prev.name, prev.count, collationLocale)) {
      break;
    }
    top[idx] = prev;
    idx -= 1;
  }
  top[idx] = entry;
}

function getOrCreatePrefixIndexState(
  db: NameDatabase,
  keys: readonly string[],
  strategy: CountryFuzzyStrategy,
): PrefixIndexState {
  const cached = prefixIndexCache.get(db);
  if (cached && cached.keyCount === keys.length && cached.strategy === strategy) {
    return cached;
  }
  const state: PrefixIndexState = {
    keyCount: keys.length,
    strategy,
    cursor: 0,
    isSortedTitleCaseAscii: true,
    rawKeys: strategy === "none" ? null : new Array<string>(keys.length),
    index: null,
    ready: keys.length === 0,
    lookupWarmed: keys.length === 0 || strategy !== "dedupe_key",
  };
  if (state.ready && strategy !== "none") {
    state.rawKeys = null;
    state.index = {
      sortedKeys: [],
      indices: new Uint32Array(0),
    };
  }
  prefixIndexCache.set(db, state);
  return state;
}

function advancePrefixIndexChunk(
  state: PrefixIndexState,
  keys: readonly string[],
  maxItems: number,
): void {
  if (state.ready) return;

  const end = Math.min(keys.length, state.cursor + maxItems);
  if (state.strategy === "none") {
    for (let i = state.cursor; i < end; i += 1) {
      const key = keys[i] ?? "";
      if (!isTitleCaseAscii(key) || (i > 0 && key <= (keys[i - 1] ?? ""))) {
        state.isSortedTitleCaseAscii = false;
        state.cursor = keys.length;
        state.ready = true;
        return;
      }
    }
    state.cursor = end;
    if (state.cursor >= keys.length) {
      state.ready = true;
    }
    return;
  }

  const rawKeys = state.rawKeys;
  if (!rawKeys) {
    state.ready = true;
    return;
  }

  if (state.strategy === "dedupe_key") {
    for (let i = state.cursor; i < end; i += 1) {
      rawKeys[i] = foldPrefixKey(keys[i] ?? "");
    }
  } else {
    for (let i = state.cursor; i < end; i += 1) {
      rawKeys[i] = unifyFinalLetters(keys[i] ?? "");
    }
  }

  state.cursor = end;
  if (state.cursor < keys.length) return;

  const count = rawKeys.length;
  const order = new Array<number>(count);
  for (let i = 0; i < count; i += 1) {
    order[i] = i;
  }
  order.sort((a, b) => {
    const ka = rawKeys[a] ?? "";
    const kb = rawKeys[b] ?? "";
    return ka < kb ? -1 : ka > kb ? 1 : a - b;
  });

  const indices = new Uint32Array(count);
  const sortedKeys = new Array<string>(count);
  for (let i = 0; i < count; i += 1) {
    const origIdx = order[i] ?? 0;
    indices[i] = origIdx;
    sortedKeys[i] = rawKeys[origIdx] ?? "";
  }

  state.index = { sortedKeys, indices };
  state.rawKeys = null;
  state.ready = true;
}

function ensurePrefixIndexReady(
  db: NameDatabase,
  keys: readonly string[],
  strategy: CountryFuzzyStrategy,
): PrefixIndexState {
  const state = getOrCreatePrefixIndexState(db, keys, strategy);
  if (!state.ready) {
    advancePrefixIndexChunk(state, keys, keys.length - state.cursor);
  }
  return state;
}

/**
 * Incrementally pre-warms the sorted prefix index for `db` during browser idle
 * time (`requestIdleCallback` with a `setTimeout` fallback). Returns a cancel
 * callback to abort any scheduled work when switching countries or closing.
 */
export function scheduleNameExplorerIndexWarmup(db: NameDatabase): () => void {
  const keys = db.getAllKeys();
  const strategy = getCountryDescriptor(db.country).database.fuzzyStrategy;
  const state = getOrCreatePrefixIndexState(db, keys, strategy);
  if (state.ready && state.lookupWarmed) {
    return () => {};
  }

  const idleGlobal = globalThis as unknown as IdleGlobalLike;
  let cancelled = false;
  let idleHandle: number | null = null;
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

  const runSlice = (deadline?: IdleDeadlineLike): void => {
    idleHandle = null;
    timeoutHandle = null;
    if (cancelled || (state.ready && state.lookupWarmed)) return;

    const currentKeys = db.getAllKeys();
    if (currentKeys.length !== state.keyCount) return;

    if (state.ready && !state.lookupWarmed) {
      state.lookupWarmed = true;
      db.lookup("__warmup__");
      return;
    }

    const startTime = typeof performance !== "undefined" ? performance.now() : Date.now();
    do {
      advancePrefixIndexChunk(state, currentKeys, IDLE_BUILD_CHUNK_SIZE);
      if (state.ready || cancelled) break;
      if (deadline) {
        if (deadline.timeRemaining() <= IDLE_MIN_REMAINING_MS) break;
      } else {
        const now = typeof performance !== "undefined" ? performance.now() : Date.now();
        if (now - startTime >= IDLE_FALLBACK_BUDGET_MS) break;
      }
    } while (!state.ready);

    if (!cancelled && (!state.ready || !state.lookupWarmed)) {
      scheduleNext();
    }
  };

  const scheduleNext = (): void => {
    if (typeof idleGlobal.requestIdleCallback === "function") {
      idleHandle = idleGlobal.requestIdleCallback((deadline) => {
        runSlice(deadline);
      });
    } else {
      timeoutHandle = setTimeout(() => {
        runSlice();
      }, IDLE_FALLBACK_DELAY_MS);
    }
  };

  scheduleNext();

  return () => {
    cancelled = true;
    if (idleHandle !== null && typeof idleGlobal.cancelIdleCallback === "function") {
      idleGlobal.cancelIdleCallback(idleHandle);
      idleHandle = null;
    }
    if (timeoutHandle !== null) {
      clearTimeout(timeoutHandle);
      timeoutHandle = null;
    }
  };
}

export function getTopSuggestionsForDatabase(
  db: NameDatabase,
  limit: number,
): readonly NameExplorerSuggestion[] {
  const cached = featuredSuggestionsCache.get(db);
  if (cached && cached.length >= limit) {
    return cached.slice(0, limit);
  }

  const collationLocale = getCountryCalibration(db.country).collationLocale;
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
        top.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, collationLocale));
      }
      continue;
    }

    const last = top[top.length - 1];
    if (last && shouldRankBefore(name, count, last.name, last.count, collationLocale)) {
      top[top.length - 1] = { name, count };
      top.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, collationLocale));
    }
  }

  top.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, collationLocale));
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
  let exactName: string | null = null;

  const exactLookup = db.lookup(trimmed);
  if (exactLookup.found && exactLookup.count > 0 && exactLookup.canonical) {
    results.push({ name: exactLookup.canonical, count: exactLookup.count });
    exactName = exactLookup.canonical;
  }

  const remaining = Math.max(0, limit - results.length);
  if (remaining === 0) return results;

  const normalizer = getCountryNormalizer(db.country);
  const collationLocale = getCountryCalibration(db.country).collationLocale;
  const normalized = normalizer.normalize(trimmed);
  const queryBase = normalized || trimmed;
  const fuzzyStrategy = getCountryDescriptor(db.country).database.fuzzyStrategy;
  const keys = db.getAllKeys();
  if (keys.length === 0) return results;

  const counts = db.getAllCounts?.();
  const top: NameExplorerSuggestion[] = [];
  let minTopCount = 0;

  if (fuzzyStrategy === "none") {
    const lowerPrefix = queryBase.toLowerCase();
    if (lowerPrefix.length === 0) return results;

    const state = ensurePrefixIndexReady(db, keys, fuzzyStrategy);
    if (state.isSortedTitleCaseAscii) {
      if (!isAsciiLowercase(lowerPrefix)) {
        return results;
      }
      const titlePrefix =
        String.fromCharCode(lowerPrefix.charCodeAt(0) - 32) + lowerPrefix.slice(1);
      const start = lowerBound(keys, titlePrefix);
      const upper = nextPrefixBound(titlePrefix);
      const end = upper === null ? keys.length : lowerBound(keys, upper);

      for (let i = start; i < end; i += 1) {
        const count = counts ? (counts[i] ?? 0) : (db.getCountForKey(keys[i] ?? "") ?? 0);
        if (count <= 0) continue;
        if (top.length === remaining && count < minTopCount) continue;
        const key = keys[i];
        if (!key || (exactName !== null && key === exactName)) continue;
        insertTopK(top, remaining, key, count, collationLocale);
        if (top.length === remaining) {
          minTopCount = top[remaining - 1]?.count ?? 0;
        }
      }
    } else {
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i];
        if (!key || (exactName !== null && key === exactName)) continue;
        if (!key.toLowerCase().startsWith(lowerPrefix)) continue;
        const count = counts ? (counts[i] ?? 0) : (db.getCountForKey(key) ?? 0);
        if (count <= 0) continue;
        if (top.length === remaining && count < minTopCount) continue;
        insertTopK(top, remaining, key, count, collationLocale);
        if (top.length === remaining) {
          minTopCount = top[remaining - 1]?.count ?? 0;
        }
      }
    }
  } else {
    const searchPrefix =
      fuzzyStrategy === "hebrew_final_letters"
        ? unifyFinalLetters(queryBase)
        : foldPrefixKey(queryBase);
    if (searchPrefix.length === 0) return results;

    const state = ensurePrefixIndexReady(db, keys, fuzzyStrategy);
    const prefixIndex = state.index;
    if (prefixIndex) {
      const { sortedKeys, indices } = prefixIndex;
      const start = lowerBound(sortedKeys, searchPrefix);
      const upper = nextPrefixBound(searchPrefix);
      const end = upper === null ? sortedKeys.length : lowerBound(sortedKeys, upper);

      for (let pos = start; pos < end; pos += 1) {
        const origIdx = indices[pos] ?? 0;
        const count = counts
          ? (counts[origIdx] ?? 0)
          : (db.getCountForKey(keys[origIdx] ?? "") ?? 0);
        if (count <= 0) continue;
        if (top.length === remaining && count < minTopCount) continue;
        const key = keys[origIdx];
        if (!key || (exactName !== null && key === exactName)) continue;
        insertTopK(top, remaining, key, count, collationLocale);
        if (top.length === remaining) {
          minTopCount = top[remaining - 1]?.count ?? 0;
        }
      }
    }
  }

  for (let i = 0; i < top.length; i += 1) {
    const match = top[i];
    if (match) {
      results.push(match);
    }
  }

  return results;
}
