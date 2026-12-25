/**
 * NameDatabase with multi-stage lookup, custom CSV/JSON overlay parsing,
 * and strict-timeout `data.gov.il` fallback with session caching.
 */

import { getLoadedNamesDb, loadNamesDb } from "@/data/namesMeta";
import type { LookupSource, NameLookupResult } from "@/types";
import { isValidHebrewName, normalizeHebrewName, unifyFinalLetters } from "./normalize";

export const DATA_GOV_RESOURCE_ID = "c4fb2685-381f-4e99-a88e-b9b7ed703117";
export const DATA_GOV_ENDPOINT = "https://data.gov.il/api/3/action/datastore_search";
export const DEFAULT_LOOKUP_TIMEOUT_MS = 2500;
export const MAX_CUSTOM_DB_BYTES = 5 * 1024 * 1024; // 5 MB
export const MAX_CUSTOM_DB_ROWS = 100_000;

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

export interface CustomDbParseResult {
  entries: Record<string, number>;
  skipped: number;
  error?: string;
}

export interface NameDatabase {
  lookup(rawName: string): NameLookupResult;
  lookupWithFallback(
    rawName: string,
    options?: { timeoutMs?: number; skipNetwork?: boolean },
  ): Promise<NameLookupResult>;
  loadCustomEntries(entries: Record<string, number>): number;
  resetCustomDb(): void;
  getCount(): number;
  getCustomCount(): number;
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

/**
 * RFC-4180 compliant single CSV line parser.
 * Properly handles quoted fields containing commas (`"1,234"`) and escaped quotes (`""`).
 */
export function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

function isLikelyHeaderRow(fields: string[]): boolean {
  if (fields.length < 2) return false;
  const normalizedCells = fields.map((f) => f.trim().toLowerCase());
  const hasNameHeader = normalizedCells.some((cell) => KNOWN_NAME_COLUMNS.includes(cell));
  const hasCountHeader = normalizedCells.some((cell) => KNOWN_COUNT_COLUMNS.includes(cell));
  if (hasNameHeader || hasCountHeader) return true;
  // Also treat as header if col 1+ has no numeric value at all and col 0 is not a valid Hebrew name
  const hasNumeric = fields.slice(1).some((f) => parsePositiveCount(f) !== null);
  return !hasNumeric;
}

/**
 * Parses a custom CSV or JSON Hebrew names dataset into validated `{ [name]: count }` entries.
 *
 * Security & correctness guarantees:
 * - Enforces 5 MB file size cap and 100,000 row cap.
 * - Handles RFC-4180 quoted CSV fields including comma-formatted numbers (`"1,234"`).
 * - Replaces duplicate keys idempotently (never sums/doubles on re-upload).
 * - Blocks prototype-pollution keys (`__proto__`, `constructor`, `prototype`, etc.).
 * - Validates Hebrew name syntax and positive finite counts.
 */
export function parseCustomDbFile(
  text: string,
  fileName: string,
  fileSizeBytes?: number,
): CustomDbParseResult {
  const rawText = String(text ?? "");
  const effectiveSize = fileSizeBytes ?? rawText.length;

  if (effectiveSize > MAX_CUSTOM_DB_BYTES) {
    return {
      entries: {},
      skipped: 0,
      error: "הקובץ גדול מדי (מקסימום 5MB)",
    };
  }

  const stripped = rawText.replace(/^\uFEFF/, "").trim();
  if (!stripped) {
    return {
      entries: {},
      skipped: 0,
      error: "הקובץ ריק",
    };
  }

  const lowerName = String(fileName ?? "").toLowerCase();
  const isJson =
    lowerName.endsWith(".json") || stripped.startsWith("{") || stripped.startsWith("[");

  const entries: Record<string, number> = {};
  let skipped = 0;

  if (isJson) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(stripped);
    } catch {
      return {
        entries: {},
        skipped: 0,
        error: "קובץ JSON לא תקין",
      };
    }

    if (Array.isArray(parsed)) {
      if (parsed.length > MAX_CUSTOM_DB_ROWS) {
        return {
          entries: {},
          skipped: 0,
          error: `יותר מדי שורות בקובץ (מקסימום ${MAX_CUSTOM_DB_ROWS.toLocaleString("he-IL")})`,
        };
      }
      for (const item of parsed) {
        if (typeof item !== "object" || item === null || Array.isArray(item)) {
          skipped += 1;
          continue;
        }
        const rec = item as Record<string, unknown>;
        const rawKey = findRecordNameField(rec);
        const count = extractRecordCount(rec);
        if (!rawKey || !isSafeKey(rawKey) || count === null) {
          skipped += 1;
          continue;
        }
        const norm = normalizeHebrewName(rawKey);
        if (!isSafeKey(norm) || !isValidHebrewName(norm)) {
          skipped += 1;
          continue;
        }
        entries[norm] = count;
      }
    } else if (typeof parsed === "object" && parsed !== null) {
      const obj = parsed as Record<string, unknown>;
      const ownKeys = Object.keys(obj);
      if (ownKeys.length > MAX_CUSTOM_DB_ROWS) {
        return {
          entries: {},
          skipped: 0,
          error: `יותר מדי רשומות בקובץ (מקסימום ${MAX_CUSTOM_DB_ROWS.toLocaleString("he-IL")})`,
        };
      }
      for (const rawKey of ownKeys) {
        if (!isSafeKey(rawKey)) {
          skipped += 1;
          continue;
        }
        const norm = normalizeHebrewName(rawKey);
        const count = parsePositiveCount(obj[rawKey]);
        if (!isSafeKey(norm) || !isValidHebrewName(norm) || count === null) {
          skipped += 1;
          continue;
        }
        entries[norm] = count;
      }
    } else {
      return {
        entries: {},
        skipped: 0,
        error: "מבנה JSON לא נתמך",
      };
    }
  } else {
    const lines = stripped.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length > MAX_CUSTOM_DB_ROWS + 1) {
      return {
        entries: {},
        skipped: 0,
        error: `יותר מדי שורות בקובץ (מקסימום ${MAX_CUSTOM_DB_ROWS.toLocaleString("he-IL")})`,
      };
    }

    let startIndex = 0;
    let nameColIdx = 0;
    let countColIdx = 1;

    if (lines.length > 0) {
      const firstRow = parseCsvLine(lines[0]!);
      if (isLikelyHeaderRow(firstRow)) {
        startIndex = 1;
        const lowerCells = firstRow.map((c) => c.trim().toLowerCase());
        const detectedNameIdx = lowerCells.findIndex((c) => KNOWN_NAME_COLUMNS.includes(c));
        const detectedCountIdx = lowerCells.findIndex((c) => KNOWN_COUNT_COLUMNS.includes(c));
        if (detectedNameIdx >= 0) nameColIdx = detectedNameIdx;
        if (detectedCountIdx >= 0) countColIdx = detectedCountIdx;
      }
    }

    for (let i = startIndex; i < lines.length; i++) {
      const fields = parseCsvLine(lines[i]!);
      if (fields.length < 2) {
        skipped += 1;
        continue;
      }
      const rawName = fields[nameColIdx] ?? "";
      let count = parsePositiveCount(fields[countColIdx]);
      if (count === null && countColIdx === 1 && fields.length > 2) {
        // Fallback: scan remaining cells for a positive count if column layout varies
        for (let c = 1; c < fields.length; c++) {
          if (c === nameColIdx) continue;
          const candidate = parsePositiveCount(fields[c]);
          if (candidate !== null) {
            count = candidate;
            break;
          }
        }
      }
      if (!isSafeKey(rawName) || count === null) {
        skipped += 1;
        continue;
      }
      const norm = normalizeHebrewName(rawName);
      if (!isSafeKey(norm) || !isValidHebrewName(norm)) {
        skipped += 1;
        continue;
      }
      entries[norm] = count;
    }
  }

  if (Object.keys(entries).length === 0) {
    return {
      entries: {},
      skipped,
      error: "לא נמצאו שמות תקינים בקובץ",
    };
  }

  return { entries, skipped };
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
      if (
        unifyFinalLetters(normPreferred) === targetFuzzy ||
        (normPreferred.includes(" ") &&
          unifyFinalLetters(normPreferred.replace(/ /g, "-")) === targetFuzzy) ||
        (normPreferred.includes("-") &&
          unifyFinalLetters(normPreferred.replace(/-/g, " ")) === targetFuzzy)
      ) {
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
        if (
          unifyFinalLetters(normVal) === targetFuzzy ||
          (normVal.includes(" ") &&
            unifyFinalLetters(normVal.replace(/ /g, "-")) === targetFuzzy) ||
          (normVal.includes("-") && unifyFinalLetters(normVal.replace(/-/g, " ")) === targetFuzzy)
        ) {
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
 * when available, otherwise `{}`), supporting custom overlays and live `data.gov.il` fallback
 * with session caching.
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
  const customEntries = new Map<string, IndexedEntry>();
  const remoteEntries = new Map<string, IndexedEntry>();
  const remoteMissCache = new Set<string>();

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
  let cachedKeys: readonly string[] = [];

  function rebuildIndexes(): void {
    exactIndex = new Map<string, IndexedEntry>();
    fuzzyIndex = null;

    const applyLayer = (layer: Map<string, IndexedEntry>): void => {
      for (const [key, entry] of layer.entries()) {
        exactIndex.set(key, entry);
      }
    };

    // Precedence: local_db -> data_gov_il (session) -> custom_db (highest priority)
    if (isPreNormalizedBase) {
      // Pre-audited bundled dataset with canonical keys and positive integer counts.
      const bundledKeys = Object.keys(effectiveBase);
      for (let i = 0; i < bundledKeys.length; i += 1) {
        const key = bundledKeys[i]!;
        exactIndex.set(key, {
          canonical: key,
          count: effectiveBase[key]!,
          source: "local_db",
        });
      }
      if (remoteEntries.size === 0 && customEntries.size === 0) {
        cachedKeys = Object.freeze(bundledKeys);
        return;
      }
    } else if (baseEntries) {
      applyLayer(baseEntries);
    }

    applyLayer(remoteEntries);
    applyLayer(customEntries);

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
        if (!customEntries.has(key)) {
          next.set(unifyFinalLetters(key), entry);
        }
      }
    }
    if (customEntries.size > 0) {
      for (const [key, entry] of customEntries.entries()) {
        next.set(unifyFinalLetters(key), entry);
      }
    }
    fuzzyIndex = next;
    return next;
  }

  rebuildIndexes();

  function lookup(rawName: string): NameLookupResult {
    const norm = normalizeHebrewName(rawName);
    if (!norm) {
      return { found: false, canonical: "", count: 0, source: "none" };
    }

    // 1. Exact normalized match
    const exactHit = exactIndex.get(norm);
    if (exactHit) {
      return {
        found: true,
        canonical: exactHit.canonical,
        count: exactHit.count,
        source: exactHit.source,
      };
    }

    // 2. Bidirectional space <-> hyphen fallback (e.g. "טל יה" -> "טל-יה", "בת-שבע" -> "בת שבע")
    if (norm.includes(" ")) {
      const hyphenExact = exactIndex.get(norm.replace(/ /g, "-"));
      if (hyphenExact) {
        return {
          found: true,
          canonical: hyphenExact.canonical,
          count: hyphenExact.count,
          source: hyphenExact.source,
        };
      }
    }
    if (norm.includes("-")) {
      const spacedExact = exactIndex.get(norm.replace(/-/g, " "));
      if (spacedExact) {
        return {
          found: true,
          canonical: spacedExact.canonical,
          count: spacedExact.count,
          source: spacedExact.source,
        };
      }
    }

    // 3. Final-letter unified lookup (e.g. "אברהמ" -> "אברהם")
    const fuzzy = ensureFuzzyIndex();
    const fuzzyHit = fuzzy.get(unifyFinalLetters(norm));
    if (fuzzyHit) {
      return {
        found: true,
        canonical: fuzzyHit.canonical,
        count: fuzzyHit.count,
        source: fuzzyHit.source,
      };
    }

    // 4. Bidirectional space <-> hyphen + final-letter unified lookup
    if (norm.includes(" ")) {
      const hyphenFuzzy = fuzzy.get(unifyFinalLetters(norm.replace(/ /g, "-")));
      if (hyphenFuzzy) {
        return {
          found: true,
          canonical: hyphenFuzzy.canonical,
          count: hyphenFuzzy.count,
          source: hyphenFuzzy.source,
        };
      }
    }
    if (norm.includes("-")) {
      const spacedFuzzy = fuzzy.get(unifyFinalLetters(norm.replace(/-/g, " ")));
      if (spacedFuzzy) {
        return {
          found: true,
          canonical: spacedFuzzy.canonical,
          count: spacedFuzzy.count,
          source: spacedFuzzy.source,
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

    const timeoutMs = Math.max(100, options?.timeoutMs ?? DEFAULT_LOOKUP_TIMEOUT_MS);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const url = `${DATA_GOV_ENDPOINT}?resource_id=${encodeURIComponent(
        DATA_GOV_RESOURCE_ID,
      )}&q=${encodeURIComponent(norm)}&limit=10`;

      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) {
        remoteMissCache.add(cacheKey);
        return localResult;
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
        return localResult;
      }

      const matched = findMatchingCkanRecord(records, cacheKey);
      if (!matched) {
        remoteMissCache.add(cacheKey);
        return localResult;
      }

      const entry: IndexedEntry = {
        canonical: matched.canonical,
        count: matched.count,
        source: "data_gov_il",
      };
      remoteEntries.set(entry.canonical, entry);
      if (!customEntries.has(entry.canonical)) {
        const isNewKey = !exactIndex.has(entry.canonical);
        exactIndex.set(entry.canonical, entry);
        if (fuzzyIndex) {
          fuzzyIndex.set(unifyFinalLetters(entry.canonical), entry);
        }
        if (isNewKey) {
          cachedKeys = Object.freeze([...cachedKeys, entry.canonical]);
        }
      }

      return {
        found: true,
        canonical: entry.canonical,
        count: entry.count,
        source: "data_gov_il",
      };
    } catch {
      remoteMissCache.add(cacheKey);
      return localResult;
    } finally {
      clearTimeout(timer);
    }
  }

  function loadCustomEntries(entries: Record<string, number>): number {
    let added = 0;
    for (const rawKey of Object.keys(entries)) {
      if (!isSafeKey(rawKey)) continue;
      const norm = normalizeHebrewName(rawKey);
      if (!isSafeKey(norm) || !isValidHebrewName(norm)) continue;
      const count = parsePositiveCount(entries[rawKey]);
      if (count === null) continue;

      // Replace count idempotently (never sum/double on re-upload)
      customEntries.set(norm, {
        canonical: norm,
        count,
        source: "custom_db",
      });
      added += 1;
    }
    if (added > 0) {
      rebuildIndexes();
    }
    return added;
  }

  function resetCustomDb(): void {
    customEntries.clear();
    rebuildIndexes();
  }

  function getCount(): number {
    return exactIndex.size;
  }

  function getCustomCount(): number {
    return customEntries.size;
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
    loadCustomEntries,
    resetCustomDb,
    getCount,
    getCustomCount,
    getAllKeys,
    getCountForKey,
  };
}

type DefaultNamesDbLoader = () => Promise<Readonly<Record<string, number>>>;

let defaultDbPromise: Promise<NameDatabase> | null = null;
let customDefaultDbLoader: DefaultNamesDbLoader | null = null;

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
  if (loader !== undefined) {
    customDefaultDbLoader = loader;
  }
}
