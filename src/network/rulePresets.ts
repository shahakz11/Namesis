/**
 * Local custom rule presets storage and stateless shareable `?preset=` URL helpers.
 *
 * Kept in a dedicated leaf module so deferred UI (`lobby.ts` and `importedPresetBanner.ts`)
 * can load preset storage, bitmask encoding/decoding, and canonical rule ID tables without
 * inflating the initial landing bundle.
 */

import { classifyErrorKind, reportDiagnostic } from "@/telemetry/diagnostics";
import {
  type ConstraintId,
  type CountryCode,
  DEFAULT_COUNTRY_CODE,
  type GameCountry,
  isValidGameCountry,
  resolveGameCountry,
  type UiLocale,
} from "@/types";
import { getCustomRulePresetsStorageKey } from "./storageKeys";
import { resolveShareLocaleParam, sanitizeBaseUrl } from "./url";

const URL_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z\d+\-.]*:/;
const STRICT_PRESET_BITMASK_PATTERN = /^[0-9a-f]{1,5}$/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional check to block ASCII control characters in untrusted URL params
const UNSAFE_PRESET_NAME_PATTERN = /[<>"'`\\\u0000-\u001F\u007F]/;

export const MAX_RULE_PRESET_NAME_LENGTH = 24;
export const MAX_RULE_PRESET_URL_LENGTH = 240;
export const MAX_SAVED_RULE_PRESETS_PER_COUNTRY = 12;

export interface RulePresetDeepLink {
  country: GameCountry;
  ruleIds: ConstraintId[];
  name?: string;
}

export interface SavedRulePreset {
  id: string;
  name: string;
  country: GameCountry;
  ruleIds: ConstraintId[];
  updatedAt: number;
}

export type SaveRulePresetErrorReason = "invalid_name" | "empty_rules" | "limit_reached";

export interface SaveRulePresetResult {
  presets: SavedRulePreset[];
  saved: SavedRulePreset | null;
  reason?: SaveRulePresetErrorReason;
}

/**
 * Canonical ordered list of the 17 active (non-`none`) Israel constraints.
 * Used for compact stateless bitmask encoding in `?preset=` URLs and localStorage validation
 * without importing the full `src/engine/constraints` module into the entry bundle.
 */
export const IL_ACTIVE_CONSTRAINT_IDS: readonly ConstraintId[] = Object.freeze([
  "starts_alef",
  "starts_yod",
  "starts_shin",
  "starts_mem",
  "starts_ayin",
  "short_3",
  "long_5",
  "ends_he",
  "ends_vowel",
  "unisex",
  "ends_final_letter",
  "no_repeated_letters",
  "has_repeated_letter",
  "no_yod_vav",
  "contains_het_or_tet",
  "contains_el_or_yah",
  "starts_rare_letter",
]);

/**
 * Canonical ordered list of the 17 active (non-`none`) US constraints.
 */
export const US_ACTIVE_CONSTRAINT_IDS: readonly ConstraintId[] = Object.freeze([
  "starts_a",
  "starts_j",
  "starts_m",
  "starts_s",
  "starts_c",
  "short_4",
  "long_7",
  "ends_a",
  "ends_vowel",
  "unisex",
  "ends_consonant",
  "no_repeated_letters",
  "has_double_letter",
  "no_e_or_a",
  "contains_rare_letter",
  "ends_y",
  "starts_rare_letter",
]);

export function getActiveConstraintIdsForCountry(
  country: CountryCode = "IL",
): readonly ConstraintId[] {
  return country === "US" ? US_ACTIVE_CONSTRAINT_IDS : IL_ACTIVE_CONSTRAINT_IDS;
}

/**
 * Sanitizes a custom rule preset name for URLs and local storage.
 * Matches `sanitizeChallengerName` XSS/control-character checks with a 24-character cap.
 * Returns `null` when unsafe HTML/script/control characters are present,
 * `undefined` when empty/omitted, or a trimmed safe string up to 24 characters.
 */
export function sanitizeRulePresetName(raw: unknown): string | null | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw !== "string") return null;
  if (UNSAFE_PRESET_NAME_PATTERN.test(raw)) {
    return null;
  }
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  return collapsed.slice(0, MAX_RULE_PRESET_NAME_LENGTH);
}

/**
 * Encodes a country-specific custom rule pool as a compact stateless shareable URL:
 * `https://example.com/?preset=<hexBitmask>&c=IL|US[&n=<name>][&lang=he|en]`
 *
 * Uses a 17-bit mask against the country's canonical active constraint list so URLs
 * remain stateless and strictly under 240 characters. Appends `lang` only when a valid
 * locale differs from the country's default locale, dropping optional `n` first if needed
 * to stay within `MAX_RULE_PRESET_URL_LENGTH`.
 * Returns `null` if `baseUrl`, `country`, `ruleIds`, or `name` is invalid.
 */
export function buildRulePresetUrl(
  baseUrl: string,
  params: RulePresetDeepLink & { locale?: UiLocale | string | null },
  locale?: UiLocale | string | null,
): string | null {
  const cleanBase = sanitizeBaseUrl(baseUrl);
  if (!cleanBase) return null;

  const country = String(params.country || "")
    .trim()
    .toUpperCase();
  if (!isValidGameCountry(country)) return null;

  if (!Array.isArray(params.ruleIds) || params.ruleIds.length === 0) {
    return null;
  }

  const activeIds = getActiveConstraintIdsForCountry(country);
  const indexById = new Map<ConstraintId, number>(activeIds.map((id, idx) => [id, idx]));
  let mask = 0;
  for (const id of params.ruleIds) {
    const bitIndex = indexById.get(id);
    if (bitIndex !== undefined) {
      mask |= 1 << bitIndex;
    }
  }
  if (mask <= 0) {
    return null;
  }

  let safeName: string | undefined;
  if (params.name !== undefined) {
    const sanitized = sanitizeRulePresetName(params.name);
    if (sanitized === null) {
      return null;
    }
    safeName = sanitized;
  }

  const search = new URLSearchParams();
  search.set("preset", mask.toString(16));
  search.set("c", country);
  if (safeName) {
    search.set("n", safeName);
  }
  const mismatchLocale = resolveShareLocaleParam(country, locale ?? params.locale);
  if (mismatchLocale) {
    search.set("lang", mismatchLocale);
  }

  let fullUrl = `${cleanBase}?${search.toString()}`;
  if (fullUrl.length > MAX_RULE_PRESET_URL_LENGTH && safeName) {
    search.delete("n");
    fullUrl = `${cleanBase}?${search.toString()}`;
  }
  return fullUrl.length <= MAX_RULE_PRESET_URL_LENGTH ? fullUrl : null;
}

/**
 * Safely extracts and strictly validates stateless `?preset=` rule pack query params
 * (`?preset=<hexBitmask>&c=IL|US[&n=<name>]`) from a full URL or query string.
 * Rejects non-http(s) protocols, unknown countries, zero/out-of-range rule masks,
 * and unsafe HTML/control characters in preset names.
 */
export function extractRulePresetFromUrl(urlOrSearch: string): RulePresetDeepLink | null {
  const input = String(urlOrSearch || "").trim();
  if (!input) return null;

  let searchParams: URLSearchParams;
  try {
    if (input.startsWith("?")) {
      const hashIdx = input.indexOf("#");
      const cleanSearch = hashIdx >= 0 ? input.slice(0, hashIdx) : input;
      searchParams = new URLSearchParams(cleanSearch);
    } else if (/^https?:\/\//i.test(input)) {
      searchParams = new URL(input).searchParams;
    } else if (URL_SCHEME_PATTERN.test(input)) {
      // Reject non-http(s) protocols (e.g. javascript:, file:, data:)
      return null;
    } else {
      const qIdx = input.indexOf("?");
      const searchPart = qIdx >= 0 ? input.slice(qIdx) : input;
      const hashIdx = searchPart.indexOf("#");
      const cleanSearch = hashIdx >= 0 ? searchPart.slice(0, hashIdx) : searchPart;
      searchParams = new URLSearchParams(cleanSearch);
    }
  } catch {
    // benign-catch: malformed URL query string returns null
    return null;
  }

  const rawMask = (searchParams.get("preset") ?? "").trim();
  if (!STRICT_PRESET_BITMASK_PATTERN.test(rawMask)) {
    return null;
  }

  const rawCountry = (searchParams.get("c") ?? "").trim().toUpperCase();
  if (!isValidGameCountry(rawCountry)) {
    return null;
  }

  const activeIds = getActiveConstraintIdsForCountry(rawCountry);
  const maxMask = (1 << activeIds.length) - 1;
  const mask = Number.parseInt(rawMask, 16);
  if (!Number.isSafeInteger(mask) || mask < 1 || mask > maxMask) {
    return null;
  }

  const ruleIds: ConstraintId[] = [];
  for (let i = 0; i < activeIds.length; i += 1) {
    if ((mask & (1 << i)) !== 0) {
      const id = activeIds[i];
      if (id) {
        ruleIds.push(id);
      }
    }
  }
  if (ruleIds.length === 0) {
    return null;
  }

  const rawName = searchParams.get("n");
  const safeName = sanitizeRulePresetName(rawName);
  if (safeName === null) {
    return null;
  }

  return safeName
    ? { country: rawCountry, ruleIds, name: safeName }
    : { country: rawCountry, ruleIds };
}

function getLocalStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis) {
      return globalThis.localStorage;
    }
  } catch {
    // benign-catch: storage getter throws SecurityError in restricted/private browsing
    return null;
  }
  return null;
}

function readStorageItem(storage: Storage | null, key: string): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    // benign-catch: getItem throws SecurityError in restricted/private browsing
    return null;
  }
}

function writeStorageItem(storage: Storage | null, key: string, value: string): boolean {
  if (!storage) return false;
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    // benign-catch: ignore QuotaExceededError / SecurityError in private browsing
    return false;
  }
}

function removeStorageItem(storage: Storage | null, key: string): void {
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    // benign-catch: ignore storage removal errors in restricted environments
  }
}

function normalizePresetRuleIds(ruleIds: unknown, country: GameCountry): ConstraintId[] {
  if (!Array.isArray(ruleIds) || ruleIds.length === 0) return [];
  const activeIds = getActiveConstraintIdsForCountry(country);
  const selected = new Set<ConstraintId>();
  for (const rawId of ruleIds) {
    if (typeof rawId === "string") {
      selected.add(rawId as ConstraintId);
    }
  }
  return activeIds.filter((id) => selected.has(id));
}

function generateRulePresetId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `rp_${crypto.randomUUID().slice(0, 10)}`;
    }
  } catch {
    // benign-catch: fall back to timestamp/random id when crypto.randomUUID is unavailable
  }
  return `rp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function parseStoredRulePresets(raw: string, country: GameCountry): SavedRulePreset[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seenIds = new Set<string>();
    const results: SavedRulePreset[] = [];
    for (const item of parsed) {
      if (results.length >= MAX_SAVED_RULE_PRESETS_PER_COUNTRY) break;
      if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      const rawId = typeof obj["id"] === "string" ? obj["id"].trim() : "";
      if (!rawId || rawId.length > 48 || seenIds.has(rawId)) continue;
      const safeName = sanitizeRulePresetName(obj["name"]);
      if (!safeName) continue;
      const normalizedRules = normalizePresetRuleIds(obj["ruleIds"], country);
      if (normalizedRules.length === 0) continue;
      const updatedAt =
        typeof obj["updatedAt"] === "number" &&
        Number.isFinite(obj["updatedAt"]) &&
        obj["updatedAt"] >= 0
          ? Math.floor(obj["updatedAt"])
          : 0;
      seenIds.add(rawId);
      results.push({
        id: rawId,
        name: safeName,
        country,
        ruleIds: normalizedRules,
        updatedAt,
      });
    }
    return results;
  } catch (err) {
    reportDiagnostic("network.storage", err, {
      level: "debug",
      failureStage: "parse_rule_presets",
      errorKind: classifyErrorKind(err),
    });
    return [];
  }
}

/**
 * Safely loads saved custom rule presets for a specific country pack from `localStorage`.
 * Filters out malformed records, unknown rules, and caps results at 12 per country.
 */
export function loadRulePresets(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  storageOverride?: Storage | null,
): SavedRulePreset[] {
  const resolvedCountry = resolveGameCountry(country);
  const storage = storageOverride === undefined ? getLocalStorage() : storageOverride;
  const raw = readStorageItem(storage, getCustomRulePresetsStorageKey(resolvedCountry));
  if (!raw) return [];
  return parseStoredRulePresets(raw, resolvedCountry);
}

/**
 * Saves or updates a named custom rule preset for a country pack in `localStorage`.
 * Overwrites an existing preset when `id` or case-insensitive `name` matches; enforces
 * the 12-preset per-country cap for new entries.
 */
export function saveRulePreset(
  input: {
    name: string;
    country: CountryCode;
    ruleIds: readonly ConstraintId[];
    id?: string;
  },
  storageOverride?: Storage | null,
): SaveRulePresetResult {
  const resolvedCountry = resolveGameCountry(input.country);
  const storage = storageOverride === undefined ? getLocalStorage() : storageOverride;
  const existing = loadRulePresets(resolvedCountry, storage);

  const safeName = sanitizeRulePresetName(input.name);
  if (!safeName) {
    return { presets: existing, saved: null, reason: "invalid_name" };
  }

  const normalizedRules = normalizePresetRuleIds(input.ruleIds, resolvedCountry);
  if (normalizedRules.length === 0) {
    return { presets: existing, saved: null, reason: "empty_rules" };
  }

  const nameKey = safeName.toLocaleLowerCase();
  const matchIdx = existing.findIndex(
    (preset) => (input.id && preset.id === input.id) || preset.name.toLocaleLowerCase() === nameKey,
  );

  if (matchIdx < 0 && existing.length >= MAX_SAVED_RULE_PRESETS_PER_COUNTRY) {
    return { presets: existing, saved: null, reason: "limit_reached" };
  }

  const existingMatch = matchIdx >= 0 ? existing[matchIdx] : undefined;
  const saved: SavedRulePreset = {
    id: existingMatch?.id ?? (input.id?.trim() || generateRulePresetId()),
    name: safeName,
    country: resolvedCountry,
    ruleIds: normalizedRules,
    updatedAt: Date.now(),
  };

  const next = [saved, ...existing.filter((_, idx) => idx !== matchIdx)].slice(
    0,
    MAX_SAVED_RULE_PRESETS_PER_COUNTRY,
  );

  writeStorageItem(storage, getCustomRulePresetsStorageKey(resolvedCountry), JSON.stringify(next));
  return { presets: next, saved };
}

/**
 * Deletes a saved custom rule preset by `id` for the specified country pack.
 */
export function deleteRulePreset(
  presetId: string,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  storageOverride?: Storage | null,
): SavedRulePreset[] {
  const resolvedCountry = resolveGameCountry(country);
  const storage = storageOverride === undefined ? getLocalStorage() : storageOverride;
  const existing = loadRulePresets(resolvedCountry, storage);
  const next = existing.filter((preset) => preset.id !== presetId);
  const key = getCustomRulePresetsStorageKey(resolvedCountry);
  if (next.length === 0) {
    removeStorageItem(storage, key);
  } else {
    writeStorageItem(storage, key, JSON.stringify(next));
  }
  return next;
}

/**
 * Removes all saved custom rule presets for the specified country pack.
 */
export function clearRulePresets(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  storageOverride?: Storage | null,
): void {
  const resolvedCountry = resolveGameCountry(country);
  const storage = storageOverride === undefined ? getLocalStorage() : storageOverride;
  removeStorageItem(storage, getCustomRulePresetsStorageKey(resolvedCountry));
}
