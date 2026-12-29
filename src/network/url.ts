/**
 * Safe URL, invite-link, and localhost-warning helpers for QR & room sharing.
 *
 * Fixes Audit #6 P0-1 (`?room=` sanitization) and P1-14 (`#hash` before `?room=`,
 * `javascript:` URL blocking, and localhost LAN warning detection).
 */

import { isValidDailyDateKey } from "@/engine/dailyDate";
import {
  type ConstraintId,
  type GameCountry,
  getActiveConstraintIdsForCountry,
  isValidGameCountry,
  isValidRoomCode,
  sanitizeRoomCode,
} from "@/types";

const LOCALHOST_HOSTNAMES = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"]);
const URL_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z\d+\-.]*:/;
const STRICT_NON_NEGATIVE_INT_PATTERN = /^\d{1,6}$/;
const STRICT_PRESET_BITMASK_PATTERN = /^[0-9a-f]{1,5}$/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional check to block ASCII control characters in untrusted URL params
const UNSAFE_CHALLENGER_NAME_PATTERN = /[<>"'`\\\u0000-\u001F\u007F]/;

export const MAX_DAILY_CHALLENGE_TARGET_SCORE = 100_000;
export const MAX_CHALLENGER_NAME_LENGTH = 18;
export const MAX_RULE_PRESET_NAME_LENGTH = 24;
export const MAX_RULE_PRESET_URL_LENGTH = 240;

export interface DailyChallengeDeepLink {
  dateKey: string;
  country: GameCountry;
  targetScore: number;
  challengerName?: string;
}

export interface RulePresetDeepLink {
  country: GameCountry;
  ruleIds: ConstraintId[];
  name?: string;
}

/**
 * Validates and normalizes an http(s) base URL, stripping `#hash` fragments and `?query` params.
 * Returns `null` for non-http(s) protocols (e.g. `javascript:`, `file:`, `data:`) or malformed URLs.
 */
export function sanitizeBaseUrl(rawUrl: string): string | null {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    // benign-catch: invalid URL string returns null
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }

  parsed.search = "";
  parsed.hash = "";

  // Preserve origin + normalized pathname without redundant trailing slash (except root)
  const cleanPath = parsed.pathname.replace(/\/+$/, "") || "/";
  return `${parsed.origin}${cleanPath}`;
}

/**
 * Detects a safe http(s) base URL from the current browser location (or an explicit location-like object).
 * Returns `null` when running from `file://`, `about:blank`, or non-browser environments.
 */
export function detectSafeBaseUrl(loc?: Pick<Location, "href"> | null): string | null {
  try {
    const target =
      loc ?? (typeof window !== "undefined" && window.location ? window.location : null);
    if (!target || typeof target.href !== "string") {
      return null;
    }
    return sanitizeBaseUrl(target.href);
  } catch {
    // benign-catch: invalid share URL returns null
    return null;
  }
}

/**
 * Returns `true` when the URL is empty, malformed, non-http(s), or points to a loopback /
 * local-only host (`localhost`, `127.0.0.1`, `0.0.0.0`, `::1`, `[::1]`, `*.localhost`, `*.local`)
 * so the Lobby UI can warn the host that phones on other networks cannot scan that QR link.
 */
export function isLocalhostUrl(rawUrl: string): boolean {
  const sanitized = sanitizeBaseUrl(rawUrl);
  if (!sanitized) return true;

  try {
    const { hostname } = new URL(sanitized);
    const lower = hostname.toLowerCase();
    if (LOCALHOST_HOSTNAMES.has(lower)) return true;
    if (lower.endsWith(".localhost") || lower.endsWith(".local")) return true;
    return false;
  } catch {
    // benign-catch: unparseable origin treated as local/untrusted
    return true;
  }
}

/**
 * Builds a clean, XSS-safe invite URL (`https://example.com/?room=ABCDE` or
 * `https://example.com/path?room=ABCDE`) with `#hash` stripped.
 * Returns `null` if either `baseUrl` or `roomCode` is invalid.
 */
export function buildInviteUrl(baseUrl: string, roomCode: string): string | null {
  const cleanBase = sanitizeBaseUrl(baseUrl);
  const cleanCode = sanitizeRoomCode(roomCode);
  if (!cleanBase || !isValidRoomCode(cleanCode)) {
    return null;
  }
  return `${cleanBase}?room=${encodeURIComponent(cleanCode)}`;
}

/**
 * Safely extracts and validates a `?room=` code from a full URL or query string.
 * Enforces strict raw alphanumeric validation (`/^[A-Za-z0-9]{4,6}$/`) so malformed
 * or XSS payloads return `null` instead of producing synthetic room codes.
 */
export function extractRoomCodeFromUrl(urlOrSearch: string): string | null {
  const input = String(urlOrSearch || "").trim();
  if (!input) return null;

  let rawRoom: string | null = null;
  try {
    if (input.startsWith("?")) {
      const hashIdx = input.indexOf("#");
      const cleanSearch = hashIdx >= 0 ? input.slice(0, hashIdx) : input;
      rawRoom = new URLSearchParams(cleanSearch).get("room");
    } else if (/^https?:\/\//i.test(input)) {
      rawRoom = new URL(input).searchParams.get("room");
    } else {
      const qIdx = input.indexOf("?");
      const searchPart = qIdx >= 0 ? input.slice(qIdx) : input;
      const hashIdx = searchPart.indexOf("#");
      const cleanSearch = hashIdx >= 0 ? searchPart.slice(0, hashIdx) : searchPart;
      rawRoom = new URLSearchParams(cleanSearch).get("room");
    }
  } catch {
    // benign-catch: malformed URL query string returns null
    return null;
  }

  const trimmedRoom = (rawRoom ?? "").trim();
  if (!/^[A-Za-z0-9]{4,6}$/.test(trimmedRoom)) {
    return null;
  }
  const clean = sanitizeRoomCode(trimmedRoom);
  return isValidRoomCode(clean) ? clean : null;
}

export type LaunchMode = "solo" | "daily";

/**
 * Safely extracts and validates a `?mode=` shortcut query parameter (`solo` or `daily`)
 * from a full URL or query string. Rejects non-http(s) protocols and returns `null`
 * for missing or unsupported values.
 */
export function extractLaunchModeFromUrl(urlOrSearch: string): LaunchMode | null {
  const input = String(urlOrSearch || "").trim();
  if (!input) return null;

  let rawMode: string | null = null;
  try {
    if (input.startsWith("?")) {
      const hashIdx = input.indexOf("#");
      const cleanSearch = hashIdx >= 0 ? input.slice(0, hashIdx) : input;
      rawMode = new URLSearchParams(cleanSearch).get("mode");
    } else if (/^https?:\/\//i.test(input)) {
      rawMode = new URL(input).searchParams.get("mode");
    } else if (URL_SCHEME_PATTERN.test(input)) {
      return null;
    } else {
      const qIdx = input.indexOf("?");
      const searchPart = qIdx >= 0 ? input.slice(qIdx) : input;
      const hashIdx = searchPart.indexOf("#");
      const cleanSearch = hashIdx >= 0 ? searchPart.slice(0, hashIdx) : searchPart;
      rawMode = new URLSearchParams(cleanSearch).get("mode");
    }
  } catch {
    // benign-catch: malformed URL query string returns null
    return null;
  }

  const normalized = (rawMode ?? "").trim().toLowerCase();
  if (normalized === "solo" || normalized === "daily") {
    return normalized;
  }
  return null;
}

/**
 * Safely extracts and validates a `?country=` query parameter from a full URL or query string.
 * Rejects non-http(s) protocols and returns `null` for missing or unsupported country codes.
 */
export function extractCountryFromUrl(urlOrSearch: string): GameCountry | null {
  const input = String(urlOrSearch || "").trim();
  if (!input) return null;

  let rawCountry: string | null = null;
  try {
    if (input.startsWith("?")) {
      const hashIdx = input.indexOf("#");
      const cleanSearch = hashIdx >= 0 ? input.slice(0, hashIdx) : input;
      rawCountry = new URLSearchParams(cleanSearch).get("country");
    } else if (/^https?:\/\//i.test(input)) {
      rawCountry = new URL(input).searchParams.get("country");
    } else if (URL_SCHEME_PATTERN.test(input)) {
      return null;
    } else {
      const qIdx = input.indexOf("?");
      const searchPart = qIdx >= 0 ? input.slice(qIdx) : input;
      const hashIdx = searchPart.indexOf("#");
      const cleanSearch = hashIdx >= 0 ? searchPart.slice(0, hashIdx) : searchPart;
      rawCountry = new URLSearchParams(cleanSearch).get("country");
    }
  } catch {
    // benign-catch: malformed URL query string returns null
    return null;
  }

  const normalized = (rawCountry ?? "").trim().toUpperCase();
  return isValidGameCountry(normalized) ? normalized : null;
}

/**
 * Sanitizes an optional challenger nickname for Daily Challenge deep links.
 * Returns `null` when unsafe HTML/script/control characters are present,
 * `undefined` when empty/omitted, or a trimmed safe string up to 18 characters.
 */
export function sanitizeChallengerName(raw: unknown): string | null | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw !== "string") return null;
  if (UNSAFE_CHALLENGER_NAME_PATTERN.test(raw)) {
    return null;
  }
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  return collapsed.slice(0, MAX_CHALLENGER_NAME_LENGTH);
}

/**
 * Builds a clean, XSS-safe stateless Daily Challenge deep link:
 * `https://example.com/?daily=YYYY-MM-DD&c=IL|US&target=SCORE[&by=NAME]`
 * Returns `null` if `baseUrl`, `dateKey`, `country`, or `targetScore` is invalid.
 */
export function buildDailyChallengeUrl(
  baseUrl: string,
  params: DailyChallengeDeepLink,
): string | null {
  const cleanBase = sanitizeBaseUrl(baseUrl);
  if (!cleanBase) return null;

  const dateKey = String(params.dateKey || "").trim();
  if (!isValidDailyDateKey(dateKey)) return null;

  const country = String(params.country || "")
    .trim()
    .toUpperCase();
  if (!isValidGameCountry(country)) return null;

  if (
    typeof params.targetScore !== "number" ||
    !Number.isSafeInteger(params.targetScore) ||
    params.targetScore < 0 ||
    params.targetScore > MAX_DAILY_CHALLENGE_TARGET_SCORE
  ) {
    return null;
  }

  const search = new URLSearchParams();
  search.set("daily", dateKey);
  search.set("c", country);
  search.set("target", String(params.targetScore));

  if (params.challengerName !== undefined) {
    const safeName = sanitizeChallengerName(params.challengerName);
    if (safeName) {
      search.set("by", safeName);
    }
  }

  return `${cleanBase}?${search.toString()}`;
}

/**
 * Safely extracts and strictly validates stateless Daily Challenge query params
 * (`?daily=YYYY-MM-DD&c=IL|US&target=SCORE[&by=NAME]`) from a full URL or query string.
 * Rejects non-http(s) protocols, invalid dates, unsupported countries, negative/out-of-range
 * scores, and unsafe characters in challenger names.
 */
export function extractDailyChallengeFromUrl(urlOrSearch: string): DailyChallengeDeepLink | null {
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

  const rawDate = (searchParams.get("daily") ?? "").trim();
  if (!isValidDailyDateKey(rawDate)) {
    return null;
  }

  const rawCountry = (searchParams.get("c") ?? "").trim().toUpperCase();
  if (!isValidGameCountry(rawCountry)) {
    return null;
  }

  const rawTarget = (searchParams.get("target") ?? "").trim();
  if (!STRICT_NON_NEGATIVE_INT_PATTERN.test(rawTarget)) {
    return null;
  }
  const targetScore = Number(rawTarget);
  if (
    !Number.isSafeInteger(targetScore) ||
    targetScore < 0 ||
    targetScore > MAX_DAILY_CHALLENGE_TARGET_SCORE
  ) {
    return null;
  }

  const rawBy = searchParams.get("by");
  const safeBy = sanitizeChallengerName(rawBy);
  if (safeBy === null) {
    return null;
  }

  return safeBy
    ? { dateKey: rawDate, country: rawCountry, targetScore, challengerName: safeBy }
    : { dateKey: rawDate, country: rawCountry, targetScore };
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
  if (UNSAFE_CHALLENGER_NAME_PATTERN.test(raw)) {
    return null;
  }
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  return collapsed.slice(0, MAX_RULE_PRESET_NAME_LENGTH);
}

/**
 * Encodes a country-specific custom rule pool as a compact stateless shareable URL:
 * `https://example.com/?preset=<hexBitmask>&c=IL|US[&n=<name>]`
 *
 * Uses a 17-bit mask against the country's canonical active constraint list so URLs
 * remain stateless and strictly under 240 characters.
 * Returns `null` if `baseUrl`, `country`, `ruleIds`, or `name` is invalid.
 */
export function buildRulePresetUrl(baseUrl: string, params: RulePresetDeepLink): string | null {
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
