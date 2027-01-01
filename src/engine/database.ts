/**
 * NameDatabase with multi-stage lookup and strict-timeout `data.gov.il`
 * fallback with session caching.
 */

import { getCountryDescriptor } from "@/data/countryRegistry";
import {
  findSortedNameIndex,
  getLoadedNamesDb,
  getLoadedNamesTable,
  loadNamesTable,
  type SortedNamesTable,
} from "@/data/namesMeta";
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/diagnostics";
import {
  type CountryCode,
  DEFAULT_COUNTRY_CODE,
  type GameCountry,
  type LookupSource,
  type NameLookupResult,
} from "@/types";
import {
  foldLatinForMatching,
  getCountryNormalizer,
  getFuzzyHebrewNameVariants,
  hasFinalEligibleLetter,
  normalizeHebrewName,
  unifyFinalLetters,
} from "./normalize";

export { getCountryNormalizer };

const DATA_GOV_RESOURCE_ID = "c4fb2685-381f-4e99-a88e-b9b7ed703117";
const DATA_GOV_ENDPOINT = "https://data.gov.il/api/3/action/datastore_search";
const DEFAULT_LOOKUP_TIMEOUT_MS = 2500;
const MAX_DIRECT_FUZZY_POSITIONS = 6;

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

type NameDatabaseSource = Readonly<Record<string, number>> | SortedNamesTable;

function isSortedNamesTable(value: unknown): value is SortedNamesTable {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as SortedNamesTable).names) &&
    (value as SortedNamesTable).counts instanceof Uint32Array
  );
}

export interface NameDatabase {
  readonly country: CountryCode;
  lookup(rawName: string): NameLookupResult;
  lookupWithFallback(
    rawName: string,
    options?: { timeoutMs?: number; skipNetwork?: boolean },
  ): Promise<NameLookupResult>;
  getCount(): number;
  getAllKeys(): readonly string[];
  getCountForKey(key: string): number | undefined;
  /**
   * Optional parallel-array counts aligned 1:1 with `getAllKeys()` when backed
   * by a sorted parallel-array table without remote overrides.
   */
  getAllCounts?(): Uint32Array | undefined;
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

interface CreateNameDatabaseOptions {
  /**
   * Internal optimization when `baseDb` keys are pre-audited canonical names
   * with positive integer counts (e.g. bundled CBS or SSA datasets).
   */
  preNormalized?: boolean;
  /**
   * Country dataset backing this database (defaults to `"IL"`).
   * `"US"` databases are offline-only and never invoke `data.gov.il`.
   */
  country?: CountryCode;
  /**
   * Default `skipNetwork` behavior for `lookupWithFallback()`.
   * Defaults to `true` for `"US"` and `false` for `"IL"`.
   */
  skipNetwork?: boolean;
}

/**
 * Creates a NameDatabase backed by `baseDb` (defaults to the loaded bundled dataset
 * for `options.country` when available, otherwise `{}`), supporting live `data.gov.il`
 * fallback with session caching for Israel (`"IL"`) and strict offline lookup for USA (`"US"`).
 */
export function createNameDatabase(
  baseDb?: NameDatabaseSource,
  options?: CreateNameDatabaseOptions,
): NameDatabase {
  const country: CountryCode = options?.country ?? DEFAULT_COUNTRY_CODE;
  const descriptor = getCountryDescriptor(country);
  const {
    defaultSkipNetwork: descriptorDefaultSkipNetwork,
    supportsRemoteFallback,
    fuzzyStrategy,
    supportsLatinCaseFallback,
  } = descriptor.database;
  const isHebrewFuzzy = fuzzyStrategy === "hebrew_final_letters";
  const normalizer = getCountryNormalizer(country);
  const defaultSkipNetwork = options?.skipNetwork ?? descriptorDefaultSkipNetwork;
  const loadedBundledDb = getLoadedNamesDb(country);
  const loadedBundledTable = getLoadedNamesTable(country);
  const effectiveBase: NameDatabaseSource = baseDb ?? loadedBundledDb ?? loadedBundledTable ?? {};
  const sortedTable: SortedNamesTable | null = isSortedNamesTable(effectiveBase)
    ? effectiveBase
    : null;
  if (sortedTable && sortedTable.names.length !== sortedTable.counts.length) {
    throw new Error(
      `Sorted names table mismatch: ${sortedTable.names.length} names vs ${sortedTable.counts.length} counts`,
    );
  }
  const baseRecord: Readonly<Record<string, number>> | null = sortedTable
    ? null
    : (effectiveBase as Readonly<Record<string, number>>);
  const isPreNormalizedBase =
    sortedTable !== null ||
    Boolean(options?.preNormalized) ||
    (loadedBundledDb !== null && effectiveBase === loadedBundledDb);
  const baseEntries = isPreNormalizedBase ? null : new Map<string, IndexedEntry>();
  const remoteEntries = new Map<string, IndexedEntry>();
  const remoteFuzzyEntries = new Map<string, IndexedEntry>();
  const remoteMissCache = new Set<string>();
  const inFlightLookups = new Map<string, Promise<NameLookupResult | null>>();

  if (baseEntries && baseRecord) {
    for (const rawKey of Object.keys(baseRecord)) {
      if (!isSafeKey(rawKey)) continue;
      const count = parsePositiveCount(baseRecord[rawKey]);
      if (count === null) continue;
      const norm = normalizer.normalize(rawKey);
      if (!norm) continue;
      baseEntries.set(norm, { canonical: norm, count, source: "local_db" });
    }
  }

  let fuzzyIndex: Map<string, IndexedEntry> | null = null;
  let latinLowerIndex: Map<string, IndexedEntry> | null = null;
  let cachedKeys: readonly string[] | null = sortedTable
    ? Object.isFrozen(sortedTable.names)
      ? sortedTable.names
      : Object.freeze(sortedTable.names.slice())
    : null;
  let baseCount = sortedTable ? sortedTable.names.length : baseEntries ? baseEntries.size : -1;
  let remoteNewCount = 0;

  function hasBaseKey(key: string): boolean {
    if (sortedTable) {
      return findSortedNameIndex(sortedTable.names, key) !== -1;
    }
    if (baseEntries) {
      return baseEntries.has(key);
    }
    return baseRecord !== null && Object.hasOwn(baseRecord, key);
  }

  function ensureCachedKeys(): readonly string[] {
    if (cachedKeys === null) {
      if (baseEntries) {
        cachedKeys = Object.freeze(Array.from(baseEntries.keys()));
      } else {
        const keys = baseRecord ? Object.keys(baseRecord) : [];
        baseCount = keys.length;
        cachedKeys = Object.freeze(keys);
      }
    }
    return cachedKeys;
  }

  function lookupExact(variant: string): IndexedEntry | undefined {
    const remote = remoteEntries.get(variant);
    if (remote) return remote;
    if (sortedTable) {
      const idx = findSortedNameIndex(sortedTable.names, variant);
      if (idx !== -1) {
        const count = sortedTable.counts[idx];
        if (count !== undefined) {
          return {
            canonical: variant,
            count,
            source: "local_db",
          };
        }
      }
      return undefined;
    }
    if (baseEntries) {
      return baseEntries.get(variant);
    }
    if (baseRecord !== null && Object.hasOwn(baseRecord, variant)) {
      const count = baseRecord[variant];
      if (count !== undefined) {
        return {
          canonical: variant,
          count,
          source: "local_db",
        };
      }
    }
    return undefined;
  }

  function lookupCountExact(key: string): number | undefined {
    const remote = remoteEntries.get(key);
    if (remote) return remote.count;
    if (sortedTable) {
      const idx = findSortedNameIndex(sortedTable.names, key);
      return idx !== -1 ? sortedTable.counts[idx] : undefined;
    }
    if (baseEntries) {
      return baseEntries.get(key)?.count;
    }
    return baseRecord !== null && Object.hasOwn(baseRecord, key) ? baseRecord[key] : undefined;
  }

  function lookupHebrewFuzzyDirect(variant: string): IndexedEntry | undefined {
    const remoteHit = remoteFuzzyEntries.get(variant);
    if (remoteHit) return remoteHit;

    if (fuzzyIndex) {
      return fuzzyIndex.get(variant) ?? lookupExact(variant);
    }

    const positions: number[] = [];
    for (let i = 0; i < variant.length; i += 1) {
      const code = variant.charCodeAt(i);
      if (
        code === 0x05db ||
        code === 0x05de ||
        code === 0x05e0 ||
        code === 0x05e4 ||
        code === 0x05e6
      ) {
        positions.push(i);
        if (positions.length > MAX_DIRECT_FUZZY_POSITIONS) {
          return ensureFuzzyIndex().get(variant) ?? lookupExact(variant);
        }
      }
    }

    let matchedEntry: IndexedEntry | undefined = lookupExact(variant);
    const total = 1 << positions.length;
    if (total === 1) return matchedEntry;

    const chars = variant.split("");
    for (let mask = 1; mask < total; mask += 1) {
      for (let bit = 0; bit < positions.length; bit += 1) {
        const pos = positions[bit];
        if (pos === undefined) continue;
        const medialCode = variant.charCodeAt(pos);
        chars[pos] = String.fromCharCode((mask & (1 << bit)) !== 0 ? medialCode - 1 : medialCode);
      }
      const hit = lookupExact(chars.join(""));
      if (hit) {
        if (matchedEntry) {
          return ensureFuzzyIndex().get(variant);
        }
        matchedEntry = hit;
      }
    }

    return matchedEntry;
  }

  function ensureFuzzyIndex(): Map<string, IndexedEntry> {
    if (fuzzyIndex) return fuzzyIndex;
    const next = new Map<string, IndexedEntry>();
    const toFuzzyKey = isHebrewFuzzy
      ? unifyFinalLetters
      : isPreNormalizedBase && normalizer.script === "latin"
        ? foldLatinForMatching
        : normalizer.toDedupeKey;
    const preferHighestCount = !isHebrewFuzzy && fuzzyStrategy === "dedupe_key";

    const upsert = (key: string, entry: IndexedEntry) => {
      const unified = toFuzzyKey(key);
      if (preferHighestCount) {
        const existing = next.get(unified);
        if (!existing || entry.count > existing.count) {
          next.set(unified, entry);
        }
        return;
      }
      // Sparse base pass for Hebrew: only index keys whose fuzzy key differs (`unified !== key`)
      // or keys that overwrite an earlier collision (`next.has(key)`),
      // preserving exact last-key-wins semantics of a full scan.
      if (unified !== key || next.has(key)) {
        next.set(unified, entry);
      }
    };

    if (baseEntries) {
      for (const [key, entry] of baseEntries.entries()) {
        upsert(key, entry);
      }
    } else if (sortedTable) {
      const { names, counts } = sortedTable;
      for (let i = 0; i < names.length; i += 1) {
        const key = names[i];
        if (key === undefined) continue;
        const count = counts[i];
        if (count !== undefined) {
          upsert(key, { canonical: key, count, source: "local_db" });
        }
      }
    } else if (baseRecord) {
      const keys = ensureCachedKeys();
      for (const key of keys) {
        const count = baseRecord[key];
        if (count !== undefined) {
          upsert(key, { canonical: key, count, source: "local_db" });
        }
      }
    }

    // Always apply remote entries after base keys so `data_gov_il` hits keep precedence
    // on fuzzy-key collisions.
    if (remoteEntries.size > 0) {
      for (const [key, entry] of remoteEntries.entries()) {
        next.set(normalizer.toDedupeKey(key), entry);
      }
    }

    fuzzyIndex = next;
    return next;
  }

  function ensureLatinLowerIndex(): Map<string, IndexedEntry> {
    if (latinLowerIndex) return latinLowerIndex;
    const next = new Map<string, IndexedEntry>();
    if (baseEntries) {
      for (const [key, entry] of baseEntries.entries()) {
        if (/[A-Za-z]/.test(key)) {
          next.set(key.toLowerCase(), entry);
        }
      }
    } else if (sortedTable) {
      const { names, counts } = sortedTable;
      for (let i = 0; i < names.length; i += 1) {
        const key = names[i];
        if (key === undefined) continue;
        if (/[A-Za-z]/.test(key)) {
          const count = counts[i];
          if (count !== undefined) {
            next.set(key.toLowerCase(), {
              canonical: key,
              count,
              source: "local_db",
            });
          }
        }
      }
    } else if (baseRecord) {
      const keys = ensureCachedKeys();
      for (const key of keys) {
        if (/[A-Za-z]/.test(key)) {
          const count = baseRecord[key];
          if (count !== undefined) {
            next.set(key.toLowerCase(), {
              canonical: key,
              count,
              source: "local_db",
            });
          }
        }
      }
    }
    latinLowerIndex = next;
    return next;
  }

  function lookup(rawName: string): NameLookupResult {
    const norm = normalizer.normalize(rawName);
    if (!norm) {
      return { found: false, canonical: "", count: 0, source: "none" };
    }

    const canMatchFuzzy = isHebrewFuzzy
      ? hasFinalEligibleLetter(norm)
      : fuzzyStrategy === "dedupe_key";
    const hit = normalizer.resolve(
      norm,
      lookupExact,
      canMatchFuzzy
        ? isHebrewFuzzy
          ? lookupHebrewFuzzyDirect
          : (variant) => ensureFuzzyIndex().get(variant) ?? lookupExact(variant)
        : undefined,
    );
    if (hit) {
      return {
        found: true,
        canonical: hit.canonical,
        count: hit.count,
        source: hit.source,
      };
    }

    if (supportsLatinCaseFallback && /[A-Za-z]/.test(norm)) {
      const titleCase = norm.charAt(0).toUpperCase() + norm.slice(1).toLowerCase();
      const titleHit = lookupExact(titleCase);
      if (titleHit) {
        return {
          found: true,
          canonical: titleHit.canonical,
          count: titleHit.count,
          source: titleHit.source,
        };
      }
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
    lookupOptions?: { timeoutMs?: number; skipNetwork?: boolean },
  ): Promise<NameLookupResult> {
    const localResult = lookup(rawName);
    if (localResult.found) return localResult;

    // Live remote fallback is enabled only for countries whose descriptor opts in.
    const shouldSkipNetwork =
      !supportsRemoteFallback || (lookupOptions?.skipNetwork ?? defaultSkipNetwork);
    const norm = localResult.canonical;
    if (shouldSkipNetwork || !normalizer.isValid(norm)) {
      return localResult;
    }

    const cacheKey = normalizer.toDedupeKey(norm);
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

    const timeoutMs = Math.max(100, lookupOptions?.timeoutMs ?? DEFAULT_LOOKUP_TIMEOUT_MS);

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
        if (!remoteEntries.has(entry.canonical) && !hasBaseKey(entry.canonical)) {
          remoteNewCount += 1;
        }
        remoteEntries.set(entry.canonical, entry);
        remoteFuzzyEntries.set(normalizer.toDedupeKey(entry.canonical), entry);
        if (fuzzyIndex) {
          fuzzyIndex.set(normalizer.toDedupeKey(entry.canonical), entry);
        }

        return {
          found: true,
          canonical: entry.canonical,
          count: entry.count,
          source: "data_gov_il",
        };
      } catch (err) {
        reportDiagnostic("engine.database.remote_lookup", err, {
          failureStage: "remote_lookup",
          country: "IL",
          errorKind: classifyErrorKind(err),
          source: "data_gov_il",
        });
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
    if (baseCount < 0) {
      ensureCachedKeys();
    }
    return baseCount + remoteNewCount;
  }

  function getAllKeys(): readonly string[] {
    return ensureCachedKeys();
  }

  function getCountForKey(key: string): number | undefined {
    const direct = lookupCountExact(key);
    if (direct !== undefined) return direct;
    const norm = normalizer.normalize(key);
    return norm === key ? undefined : lookupCountExact(norm);
  }

  function getAllCounts(): Uint32Array | undefined {
    return sortedTable && remoteEntries.size === 0 ? sortedTable.counts : undefined;
  }

  return {
    country,
    lookup,
    lookupWithFallback,
    getCount,
    getAllKeys,
    getCountForKey,
    getAllCounts,
  };
}

type DefaultNamesDbLoader = (country: CountryCode) => Promise<NameDatabaseSource>;
type UsNamesDbLoader = () => Promise<NameDatabaseSource>;

const defaultDbPromises = new Map<CountryCode, Promise<NameDatabase>>();
const loadedDbByCountry = new Map<CountryCode, NameDatabase>();
const customCountryDbLoaders = new Map<CountryCode, UsNamesDbLoader>();
let customDefaultDbLoader: DefaultNamesDbLoader | null = null;

/**
 * Returns the already-loaded `NameDatabase` instance for `country` if one has
 * resolved in this runtime, or `null` otherwise.
 */
export function getLoadedNameDatabase(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): NameDatabase | null {
  return loadedDbByCountry.get(country) ?? null;
}

function loadCachedNameDatabase(
  country: CountryCode,
  rawLoader: () => Promise<NameDatabaseSource>,
  preNormalized = true,
): Promise<NameDatabase> {
  const existing = defaultDbPromises.get(country);
  if (existing) {
    return existing;
  }
  const pending = rawLoader()
    .then((raw) => {
      const db = createNameDatabase(raw, { preNormalized, country });
      loadedDbByCountry.set(country, db);
      return db;
    })
    .catch((err) => {
      if (defaultDbPromises.get(country) === pending) {
        defaultDbPromises.delete(country);
      }
      throw err;
    });
  defaultDbPromises.set(country, pending);
  return pending;
}

/**
 * Lazily loads the bundled names dataset for `country` (defaults to `"IL"`) via
 * dynamic `import()` and caches the resulting `NameDatabase` instance per country.
 *
 * If loading fails (e.g., transient network chunk error), only that country's cached
 * promise is cleared so a subsequent call can retry cleanly.
 */
export function loadDefaultNameDatabase(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): Promise<NameDatabase> {
  const countryOverride = customCountryDbLoaders.get(country);
  if (countryOverride && customDefaultDbLoader === null) {
    return loadCachedNameDatabase(country, countryOverride, false);
  }
  if (customDefaultDbLoader !== null) {
    const loader = customDefaultDbLoader;
    return loadCachedNameDatabase(country, () => loader(country), false);
  }
  return loadCachedNameDatabase(country, () => loadNamesTable(country), true);
}

/**
 * Lazily loads and caches the `NameDatabase` for the requested country via the
 * country registry's lazy sorted-table loader without bundling other countries.
 */
export function loadNameDatabaseForCountry(
  country: GameCountry = DEFAULT_COUNTRY_CODE,
): Promise<NameDatabase> {
  const countryOverride = customCountryDbLoaders.get(country);
  if (countryOverride) {
    return loadCachedNameDatabase(country, countryOverride, false);
  }
  if (country === DEFAULT_COUNTRY_CODE && customDefaultDbLoader !== null) {
    const loader = customDefaultDbLoader;
    return loadCachedNameDatabase(country, () => loader(country), false);
  }
  return loadCachedNameDatabase(country, () => loadNamesTable(country), true);
}

/**
 * Test-only helper to reset the cached default `NameDatabase` loader and optionally
 * inject a custom loader to test retry recovery after failure.
 */
export function __resetDefaultNameDatabaseForTests(loader?: DefaultNamesDbLoader | null): void {
  defaultDbPromises.clear();
  loadedDbByCountry.clear();
  if (loader !== undefined) {
    customDefaultDbLoader = loader;
  }
}

/**
 * Test-only helper to reset the cached US `NameDatabase` loader and optionally
 * inject a custom loader.
 */
export function __resetUsNameDatabaseForTests(loader?: UsNamesDbLoader | null): void {
  defaultDbPromises.delete("US");
  loadedDbByCountry.delete("US");
  if (loader === null) {
    customCountryDbLoaders.delete("US");
  } else if (loader !== undefined) {
    customCountryDbLoaders.set("US", loader);
  }
}
