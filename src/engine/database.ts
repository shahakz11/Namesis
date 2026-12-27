/**
 * NameDatabase with multi-stage lookup and strict-timeout `data.gov.il`
 * fallback with session caching.
 */

import { getLoadedNamesDb, loadNamesDb } from "@/data/namesMeta";
import type { GameCountry, LookupSource, NameLookupResult } from "@/types";
import {
  getFuzzyHebrewNameVariants,
  isValidHebrewName,
  normalizeHebrewName,
  resolveHebrewName,
  unifyFinalLetters,
} from "./normalize";

export const DATA_GOV_RESOURCE_ID = "c4fb2685-381f-4e99-a88e-b9b7ed703117";
export const DATA_GOV_ENDPOINT = "https://data.gov.il/api/3/action/datastore_search";
export const DEFAULT_LOOKUP_TIMEOUT_MS = 2500;

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
]);

const KNOWN_NAME_COLUMNS: readonly string[] = [
  "שם",
  "שם פרטי",
  "name",
  "first_name",
  "firstname",
  "hebrew_name",
];

const KNOWN_COUNT_COLUMNS: readonly string[] = [
  'סה"כ',
  "סה״כ",
  "סהכ",
  "סך הכל",
  "סך הכול",
  "סך_הכל",
  "total",
  "count",
  "population",
  "frequency",
  "total_count",
  "כמות",
  "מספר",
  "שכיחות",
];

const EXCLUDED_COUNT_COLUMNS: ReadonlySet<string> = new Set([
  "_id",
  "id",
  "rank",
  "year",
  "שנה",
  "דירוג",
  "מזהה",
  "מספר סידורי",
  "gender",
  "מין",
  "religion",
  "דת",
  "sector",
  "מגזר",
  "_full_text",
  "index",
  "row",
]);

const YEAR_COLUMN_REGEX = /^(?:19|20)\d{2}$/;

export interface NameDatabase {
  lookup(rawName: string): NameLookupResult;
  lookupWithFallback(
    rawName: string,
    options?: { timeoutMs?: number; skipNetwork?: boolean },
  ): Promise<NameLookupResult>;
  getCount(): number;
  getAllKeys(): readonly string[];
  getCountForKey(key: string): number | undefined;
}

function parsePositiveCount(raw: unknown): number | null {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 1) return null;
    return Math.round(raw);
  }
  if (typeof raw === "string") {
    const cleaned = raw.trim().replace(/[,\s_]/g, "");
    if (!cleaned || !/^\d+(?:\.\d+)?$/.test(cleaned)) return null;
    const parsed = Number(cleaned);
    if (!Number.isFinite(parsed) || parsed < 1) return null;
    return Math.round(parsed);
  }
  return null;
}

function isSafeKey(rawKey: string): boolean {
  return !FORBIDDEN_KEYS.has(rawKey);
}

function findRecordNameField(record: Record<string, unknown>): string | null {
  const keys = Object.keys(record);
  for (const preferred of KNOWN_NAME_COLUMNS) {
    const matchKey = keys.find((k) => k.trim().toLowerCase() === preferred);
    if (matchKey && typeof record[matchKey] === "string") {
      const val = record[matchKey] as string;
      if (val.trim()) return val;
    }
  }
  return null;
}

/**
 * Extracts a population count from a CKAN (`data.gov.il`) or JSON record.
 *
 * Explicitly inspects known count columns first and ALWAYS excludes
 * metadata/identifier fields (`_id`, `id`, `rank`, `year`, `שנה`, etc.) so
 * CKAN row IDs or years are never mistaken for population counts.
 */
export function extractRecordCount(record: Record<string, unknown>): number | null {
  const keys = Object.keys(record);

  // 1. Explicit known count columns first
  for (const preferred of KNOWN_COUNT_COLUMNS) {
    const matchKey = keys.find((k) => k.trim().toLowerCase() === preferred);
    if (matchKey) {
      const count = parsePositiveCount(record[matchKey]);
      if (count !== null) return count;
    }
  }

  // 2. Safe heuristic over remaining non-metadata, non-year columns
  for (const key of keys) {
    const lower = key.trim().toLowerCase();
    if (
      EXCLUDED_COUNT_COLUMNS.has(lower) ||
      lower.startsWith("_") ||
      lower.endsWith("_id") ||
      lower.includes("year") ||
      lower.includes("שנה") ||
      lower.includes("rank") ||
      lower.includes("דירוג") ||
      YEAR_COLUMN_REGEX.test(lower)
    ) {
      continue;
    }
    const count = parsePositiveCount(record[key]);
    if (count !== null) return count;
  }

  return null;
}

function findMatchingCkanRecord(
  records: unknown[],
  targetFuzzy: string,
): { canonical: string; count: number } | null {
  for (const item of records) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;

    // Check explicit name columns first
    let matchedName: string | null = null;
    const preferredName = findRecordNameField(rec);
    if (preferredName) {
      const normPreferred = normalizeHebrewName(preferredName);
      if (getFuzzyHebrewNameVariants(normPreferred).includes(targetFuzzy)) {
        matchedName = normPreferred;
      }
    }

    // Fallback: inspect string values in non-metadata fields
    if (!matchedName) {
      for (const key of Object.keys(rec)) {
        if (key.startsWith("_")) continue;
        const val = rec[key];
        if (typeof val !== "string") continue;
        const normVal = normalizeHebrewName(val);
        if (getFuzzyHebrewNameVariants(normVal).includes(targetFuzzy)) {
          matchedName = normVal;
          break;
        }
      }
    }

    if (!matchedName) continue;

    const count = extractRecordCount(rec);
    if (count !== null && count >= 1) {
      return { canonical: matchedName, count };
    }
  }
  return null;
}

interface IndexedEntry {
  canonical: string;
  count: number;
  source: LookupSource;
}

export interface CreateNameDatabaseOptions {
  /**
   * Internal optimization when `baseDb` keys are pre-audited canonical Hebrew names
   * with positive integer counts (e.g. bundled `namesDbData.json`).
   */
  preNormalized?: boolean;
}

/**
 * Creates a NameDatabase backed by `baseDb` (defaults to the loaded bundled CBS dataset
 * when available, otherwise `{}`), supporting live `data.gov.il` fallback with session caching.
 */
export function createNameDatabase(
  baseDb?: Readonly<Record<string, number>>,
  options?: CreateNameDatabaseOptions,
): NameDatabase {
  const loadedBundledDb = getLoadedNamesDb();
  const effectiveBase = baseDb ?? loadedBundledDb ?? {};
  const isPreNormalizedBase =
    Boolean(options?.preNormalized) ||
    (loadedBundledDb !== null && effectiveBase === loadedBundledDb);
  const baseEntries = isPreNormalizedBase ? null : new Map<string, IndexedEntry>();
  const remoteEntries = new Map<string, IndexedEntry>();
  const remoteMissCache = new Set<string>();
  const inFlightLookups = new Map<string, Promise<NameLookupResult | null>>();

  if (baseEntries) {
    for (const rawKey of Object.keys(effectiveBase)) {
      if (!isSafeKey(rawKey)) continue;
      const count = parsePositiveCount(effectiveBase[rawKey]);
      if (count === null) continue;
      const norm = normalizeHebrewName(rawKey);
      if (!norm) continue;
      baseEntries.set(norm, { canonical: norm, count, source: "local_db" });
    }
  }

  let exactIndex = new Map<string, IndexedEntry>();
  let fuzzyIndex: Map<string, IndexedEntry> | null = null;
  let latinLowerIndex: Map<string, IndexedEntry> | null = null;
  let cachedKeys: readonly string[] = [];

  function rebuildIndexes(): void {
    exactIndex = new Map<string, IndexedEntry>();
    fuzzyIndex = null;
    latinLowerIndex = null;

    const applyLayer = (layer: Map<string, IndexedEntry>): void => {
      for (const [key, entry] of layer.entries()) {
        exactIndex.set(key, entry);
      }
    };

    // Precedence: local_db -> data_gov_il (session)
    if (isPreNormalizedBase) {
      // Pre-audited bundled dataset with canonical keys and positive integer counts.
      const bundledKeys = Object.keys(effectiveBase);
      for (let i = 0; i < bundledKeys.length; i += 1) {
        const key = bundledKeys[i];
        if (key === undefined) continue;
        const count = effectiveBase[key];
        if (count === undefined) continue;
        exactIndex.set(key, {
          canonical: key,
          count,
          source: "local_db",
        });
      }
      if (remoteEntries.size === 0) {
        cachedKeys = Object.freeze(bundledKeys);
        return;
      }
    } else if (baseEntries) {
      applyLayer(baseEntries);
    }

    applyLayer(remoteEntries);

    cachedKeys = Object.freeze(Array.from(exactIndex.keys()));
  }

  function ensureFuzzyIndex(): Map<string, IndexedEntry> {
    if (fuzzyIndex) return fuzzyIndex;
    const next = new Map<string, IndexedEntry>();
    for (const [key, entry] of exactIndex.entries()) {
      next.set(unifyFinalLetters(key), entry);
    }
    // Re-apply overlays in precedence order so a higher-priority layer always wins
    // on final-letter collisions even when exactIndex key insertion order differs.
    if (remoteEntries.size > 0) {
      for (const [key, entry] of remoteEntries.entries()) {
        next.set(unifyFinalLetters(key), entry);
      }
    }
    fuzzyIndex = next;
    return next;
  }

  function ensureLatinLowerIndex(): Map<string, IndexedEntry> {
    if (latinLowerIndex) return latinLowerIndex;
    const next = new Map<string, IndexedEntry>();
    for (const [key, entry] of exactIndex.entries()) {
      if (/[A-Za-z]/.test(key)) {
        next.set(key.toLowerCase(), entry);
      }
    }
    latinLowerIndex = next;
    return next;
  }

  rebuildIndexes();

  function lookup(rawName: string): NameLookupResult {
    const norm = normalizeHebrewName(rawName);
    if (!norm) {
      return { found: false, canonical: "", count: 0, source: "none" };
    }

    const hit = resolveHebrewName(
      norm,
      (variant) => exactIndex.get(variant),
      (variant) => ensureFuzzyIndex().get(variant),
    );
    if (hit) {
      return {
        found: true,
        canonical: hit.canonical,
        count: hit.count,
        source: hit.source,
      };
    }

    if (/[A-Za-z]/.test(norm)) {
      const latinHit = ensureLatinLowerIndex().get(norm.toLowerCase());
      if (latinHit) {
        return {
          found: true,
          canonical: latinHit.canonical,
          count: latinHit.count,
          source: latinHit.source,
        };
      }
    }

    return { found: false, canonical: norm, count: 0, source: "none" };
  }

  async function lookupWithFallback(
    rawName: string,
    options?: { timeoutMs?: number; skipNetwork?: boolean },
  ): Promise<NameLookupResult> {
    const localResult = lookup(rawName);
    if (localResult.found) return localResult;

    const norm = localResult.canonical;
    if (options?.skipNetwork || !isValidHebrewName(norm)) {
      return localResult;
    }

    const cacheKey = unifyFinalLetters(norm);
    if (remoteMissCache.has(cacheKey)) {
      return localResult;
    }

    // Graceful offline short-circuit
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      return localResult;
    }

    if (typeof fetch !== "function") {
      return localResult;
    }

    const existingInFlight = inFlightLookups.get(cacheKey);
    if (existingInFlight) {
      const sharedResult = await existingInFlight;
      return sharedResult ? { ...sharedResult } : localResult;
    }

    const timeoutMs = Math.max(100, options?.timeoutMs ?? DEFAULT_LOOKUP_TIMEOUT_MS);

    const fetchRemote = async (): Promise<NameLookupResult | null> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const url = `${DATA_GOV_ENDPOINT}?resource_id=${encodeURIComponent(
          DATA_GOV_RESOURCE_ID,
        )}&q=${encodeURIComponent(norm)}&limit=10`;

        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) {
          remoteMissCache.add(cacheKey);
          return null;
        }

        const payload: unknown = await response.json();
        const records =
          typeof payload === "object" &&
          payload !== null &&
          "result" in payload &&
          typeof (payload as { result?: unknown }).result === "object" &&
          (payload as { result?: unknown }).result !== null &&
          Array.isArray((payload as { result: { records?: unknown } }).result.records)
            ? (payload as { result: { records: unknown[] } }).result.records
            : null;

        if (!records || records.length === 0) {
          remoteMissCache.add(cacheKey);
          return null;
        }

        const matched = findMatchingCkanRecord(records, cacheKey);
        if (!matched) {
          remoteMissCache.add(cacheKey);
          return null;
        }

        const entry: IndexedEntry = {
          canonical: matched.canonical,
          count: matched.count,
          source: "data_gov_il",
        };
        remoteEntries.set(entry.canonical, entry);
        exactIndex.set(entry.canonical, entry);
        if (fuzzyIndex) {
          fuzzyIndex.set(unifyFinalLetters(entry.canonical), entry);
        }

        return {
          found: true,
          canonical: entry.canonical,
          count: entry.count,
          source: "data_gov_il",
        };
      } catch {
        remoteMissCache.add(cacheKey);
        return null;
      } finally {
        clearTimeout(timer);
      }
    };

    const requestPromise = fetchRemote();
    inFlightLookups.set(cacheKey, requestPromise);

    try {
      const sharedResult = await requestPromise;
      return sharedResult ? { ...sharedResult } : localResult;
    } finally {
      if (inFlightLookups.get(cacheKey) === requestPromise) {
        inFlightLookups.delete(cacheKey);
      }
    }
  }

  function getCount(): number {
    return exactIndex.size;
  }

  function getAllKeys(): readonly string[] {
    return cachedKeys;
  }

  function getCountForKey(key: string): number | undefined {
    const direct = exactIndex.get(key);
    if (direct) return direct.count;
    const norm = normalizeHebrewName(key);
    return exactIndex.get(norm)?.count;
  }

  return {
    lookup,
    lookupWithFallback,
    getCount,
    getAllKeys,
    getCountForKey,
  };
}

type DefaultNamesDbLoader = () => Promise<Readonly<Record<string, number>>>;

let defaultDbPromise: Promise<NameDatabase> | null = null;
let customDefaultDbLoader: DefaultNamesDbLoader | null = null;
let usDbPromise: Promise<NameDatabase> | null = null;
let customUsDbLoader: DefaultNamesDbLoader | null = null;

/**
 * Lazily loads the bundled 19,734-name CBS dataset via dynamic `import()` and caches
 * the resulting `NameDatabase` instance across host sessions.
 *
 * If loading fails (e.g., transient network chunk error), the cached promise is cleared
 * so a subsequent call can retry cleanly.
 */
export function loadDefaultNameDatabase(): Promise<NameDatabase> {
  if (!defaultDbPromise) {
    const loader = customDefaultDbLoader ?? loadNamesDb;
    defaultDbPromise = loader()
      .then((raw) => createNameDatabase(raw, { preNormalized: true }))
      .catch((err) => {
        defaultDbPromise = null;
        throw err;
      });
  }
  return defaultDbPromise;
}

async function loadUsNamesRaw(): Promise<Readonly<Record<string, number>>> {
  const mod = await import("@/data/usNamesDb");
  return mod.US_NAMES_DB;
}

/**
 * Lazily loads and caches the `NameDatabase` for the requested country (`"IL"` or `"US"`).
 * Loading `"US"` never loads the Israeli CBS dataset unnecessarily.
 */
export function loadNameDatabaseForCountry(country: GameCountry = "IL"): Promise<NameDatabase> {
  if (country === "IL") {
    return loadDefaultNameDatabase();
  }
  if (!usDbPromise) {
    const loader = customUsDbLoader ?? loadUsNamesRaw;
    usDbPromise = loader()
      .then((raw) => createNameDatabase(raw, { preNormalized: true }))
      .catch((err) => {
        usDbPromise = null;
        throw err;
      });
  }
  return usDbPromise;
}

/**
 * Lazily loads the bundled CBS names dataset and creates a fresh NameDatabase instance.
 */
export async function loadNameDatabase(): Promise<NameDatabase> {
  const baseDb = await loadNamesDb();
  return createNameDatabase(baseDb, { preNormalized: true });
}

/**
 * Test-only helper to reset the cached default `NameDatabase` loader and optionally
 * inject a custom loader to test retry recovery after failure.
 */
export function __resetDefaultNameDatabaseForTests(loader?: DefaultNamesDbLoader | null): void {
  defaultDbPromise = null;
  usDbPromise = null;
  if (loader !== undefined) {
    customDefaultDbLoader = loader;
  }
}

/**
 * Test-only helper to reset the cached US `NameDatabase` loader and optionally
 * inject a custom loader.
 */
export function __resetUsNameDatabaseForTests(loader?: DefaultNamesDbLoader | null): void {
  usDbPromise = null;
  if (loader !== undefined) {
    customUsDbLoader = loader;
  }
}
