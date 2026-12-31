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
import {
  extractQueryParams,
  resolveShareLocaleParam,
  sanitizeBaseUrl,
  sanitizeUrlLabel,
} from "./url";

const STRICT_PRESET_BITMASK_PATTERN = /^[0-9a-f]{1,5}$/i;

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

export type RulePresetCollisionPolicy = "error" | "auto_suffix" | "overwrite";

export type SaveRulePresetErrorReason =
  "invalid_name" | "empty_rules" | "limit_reached" | "name_collision" | "storage_failed";

export interface SaveRulePresetResult {
  presets: SavedRulePreset[];
  saved: SavedRulePreset | null;
  reason?: SaveRulePresetErrorReason;
  conflictingPreset?: SavedRulePreset;
}

export interface DeleteRulePresetResult {
  presets: SavedRulePreset[];
  deleted: SavedRulePreset | null;
  ok: boolean;
  reason?: "not_found" | "storage_failed";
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
  return sanitizeUrlLabel(raw, MAX_RULE_PRESET_NAME_LENGTH);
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
  const searchParams = extractQueryParams(urlOrSearch);
  if (!searchParams) return null;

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

function removeStorageItem(storage: Storage | null, key: string): boolean {
  if (!storage) return false;
  try {
    storage.removeItem(key);
    return true;
  } catch {
    // benign-catch: ignore storage removal errors in restricted environments
    return false;
  }
}

/**
 * Slices `value` to at most `maxCodeUnits` UTF-16 code units without splitting
 * surrogate pairs or multi-byte characters, then trims trailing whitespace.
 */
function sliceToMaxCodeUnits(value: string, maxCodeUnits: number): string {
  if (maxCodeUnits <= 0) return "";
  let out = "";
  for (const char of Array.from(value)) {
    if (out.length + char.length > maxCodeUnits) {
      break;
    }
    out += char;
  }
  return out.trimEnd();
}

const TRAILING_NUMBER_SUFFIX_PATTERN = /\s+\(\d+\)$/;

/**
 * Generates a unique numbered preset name (e.g. `Shared Rule Pack (2)`) within
 * `MAX_RULE_PRESET_NAME_LENGTH` without splitting multi-byte or Hebrew characters.
 */
function generateUniquePresetName(baseName: string, existing: readonly SavedRulePreset[]): string {
  const existingKeys = new Set(existing.map((preset) => preset.name.toLocaleLowerCase()));
  const strippedBase = baseName.replace(TRAILING_NUMBER_SUFFIX_PATTERN, "").trim();
  const rootName = strippedBase || baseName;

  for (let n = 2; n <= MAX_SAVED_RULE_PRESETS_PER_COUNTRY + 100; n += 1) {
    const suffix = ` (${n})`;
    const maxBaseUnits = MAX_RULE_PRESET_NAME_LENGTH - suffix.length;
    const trimmedBase = sliceToMaxCodeUnits(rootName, maxBaseUnits);
    const candidate = `${trimmedBase}${suffix}`.trim();
    if (
      candidate.length > 0 &&
      candidate.length <= MAX_RULE_PRESET_NAME_LENGTH &&
      !existingKeys.has(candidate.toLocaleLowerCase())
    ) {
      return candidate;
    }
  }
  return sliceToMaxCodeUnits(baseName, MAX_RULE_PRESET_NAME_LENGTH);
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

export function parseStoredRulePresets(raw: string, country: GameCountry): SavedRulePreset[] {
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
 *
 * Collision handling is controlled by `input.onCollision` (default `"error"`):
 * - `"error"`: returns `{ presets: existing, saved: null, reason: "name_collision", conflictingPreset }`
 *   when another preset with a matching case-insensitive name already exists.
 * - `"auto_suffix"`: generates a unique numbered name (e.g., `Shared Rule Pack (2)`) within
 *   `MAX_RULE_PRESET_NAME_LENGTH` without overwriting the existing preset.
 * - `"overwrite"`: replaces the matching preset in place, preserving its ID.
 *
 * Verifies the `localStorage` write result and returns `reason: "storage_failed"` if
 * persistence fails (e.g., `QuotaExceededError` or `SecurityError`).
 */
export function saveRulePreset(
  input: {
    name: string;
    country: CountryCode;
    ruleIds: readonly ConstraintId[];
    id?: string;
    onCollision?: RulePresetCollisionPolicy;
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

  const collisionPolicy: RulePresetCollisionPolicy = input.onCollision ?? "error";
  const trimmedInputId = input.id?.trim() || "";
  const idMatchIdx = trimmedInputId
    ? existing.findIndex((preset) => preset.id === trimmedInputId)
    : -1;
  const nameKey = safeName.toLocaleLowerCase();
  const nameMatchIdx = existing.findIndex(
    (preset, idx) => idx !== idMatchIdx && preset.name.toLocaleLowerCase() === nameKey,
  );

  let replaceIdx = idMatchIdx;
  let finalName = safeName;

  if (nameMatchIdx >= 0) {
    const conflictingPreset = existing[nameMatchIdx];
    if (collisionPolicy === "error") {
      return {
        presets: existing,
        saved: null,
        reason: "name_collision",
        ...(conflictingPreset ? { conflictingPreset } : {}),
      };
    }
    if (collisionPolicy === "auto_suffix") {
      finalName = generateUniquePresetName(safeName, existing);
    } else if (replaceIdx < 0) {
      replaceIdx = nameMatchIdx;
    }
  }

  if (replaceIdx < 0 && existing.length >= MAX_SAVED_RULE_PRESETS_PER_COUNTRY) {
    return { presets: existing, saved: null, reason: "limit_reached" };
  }

  const existingMatch = replaceIdx >= 0 ? existing[replaceIdx] : undefined;
  const saved: SavedRulePreset = {
    id: existingMatch?.id ?? (trimmedInputId || generateRulePresetId()),
    name: finalName,
    country: resolvedCountry,
    ruleIds: normalizedRules,
    updatedAt: Date.now(),
  };

  const next = [saved, ...existing.filter((_, idx) => idx !== replaceIdx)].slice(
    0,
    MAX_SAVED_RULE_PRESETS_PER_COUNTRY,
  );

  const persisted = writeStorageItem(
    storage,
    getCustomRulePresetsStorageKey(resolvedCountry),
    JSON.stringify(next),
  );
  if (!persisted) {
    return { presets: existing, saved: null, reason: "storage_failed" };
  }
  return { presets: next, saved };
}

/**
 * Deletes a saved custom rule preset by `id` for the specified country pack.
 * Verifies storage removal/update so callers never remove UI state when persistence fails.
 */
export function deleteRulePreset(
  presetId: string,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  storageOverride?: Storage | null,
): DeleteRulePresetResult {
  const resolvedCountry = resolveGameCountry(country);
  const storage = storageOverride === undefined ? getLocalStorage() : storageOverride;
  const existing = loadRulePresets(resolvedCountry, storage);
  const target = existing.find((preset) => preset.id === presetId);
  if (!target) {
    return { presets: existing, deleted: null, ok: false, reason: "not_found" };
  }
  const next = existing.filter((preset) => preset.id !== presetId);
  const key = getCustomRulePresetsStorageKey(resolvedCountry);
  const persisted =
    next.length === 0
      ? removeStorageItem(storage, key)
      : writeStorageItem(storage, key, JSON.stringify(next));
  if (!persisted) {
    return { presets: existing, deleted: null, ok: false, reason: "storage_failed" };
  }
  return { presets: next, deleted: target, ok: true };
}
