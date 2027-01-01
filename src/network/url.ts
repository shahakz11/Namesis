/**
 * Safe URL, invite-link, and localhost-warning helpers for QR & room sharing.
 *
 * Fixes Audit #6 P0-1 (`?room=` sanitization) and P1-14 (`#hash` before `?room=`,
 * `javascript:` URL blocking, and localhost LAN warning detection).
 */

import { isValidDailyDateKey } from "@/engine/dailyDate";
import type { SoloChallengeConstraintMode } from "@/engine/soloSeedFormat";
import {
  DEFAULT_COUNTRY_CODE,
  DEFAULT_UI_LOCALE,
  type GameCountry,
  isValidGameCountry,
  isValidRoomCode,
  isValidUiLocale,
  type RoundsCount,
  sanitizeRoomCode,
  type UiLocale,
} from "@/types";

const LOCALHOST_HOSTNAMES = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"]);
const URL_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z\d+\-.]*:/;
const EMBEDDED_HTTP_URL_PATTERN = /https?:\/\/\S+/gi;
const EMBEDDED_NON_HTTP_SCHEME_PATTERN =
  /(?:^|\s)(?:javascript|data|vbscript|file|blob):|[a-zA-Z][a-zA-Z\d+\-.]*:\/\//i;
const TRAILING_URL_PUNCTUATION_PATTERN =
  /[.,!?;:'")\]}”’״׳\u200e\u200f\u202a-\u202e\u2066-\u2069]+$/;
const STRICT_NON_NEGATIVE_INT_PATTERN = /^\d{1,6}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional check to block ASCII control characters in untrusted URL params
const UNSAFE_URL_LABEL_PATTERN = /[<>"'`\\\u0000-\u001F\u007F]/;

export const MAX_DAILY_CHALLENGE_TARGET_SCORE = 100_000;
export const MAX_CHALLENGER_NAME_LENGTH = 18;

export interface DailyChallengeDeepLink {
  dateKey: string;
  country: GameCountry;
  targetScore: number;
  challengerName?: string;
}

export interface SoloChallengeDeepLink {
  seed: string;
  country: GameCountry;
  roundsCount: RoundsCount;
  constraintMode: SoloChallengeConstraintMode;
  targetScore: number;
  challengerName?: string;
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

function normalizeNonDefaultCountry(country?: GameCountry | string | null): GameCountry | null {
  const normalizedCountry = typeof country === "string" ? country.trim().toUpperCase() : "";
  if (!isValidGameCountry(normalizedCountry) || normalizedCountry === DEFAULT_COUNTRY_CODE) {
    return null;
  }
  return normalizedCountry;
}

/**
 * Maps a country code to its default UI locale (`"US"` -> `"en"`, `"IL"` or omitted -> `"he"`),
 * matching `server/socialPreview.ts`.
 */
export function getDefaultLocaleForCountry(country?: GameCountry | string | null): UiLocale {
  const normalizedCountry = typeof country === "string" ? country.trim().toUpperCase() : "";
  return normalizedCountry === "US" ? "en" : DEFAULT_UI_LOCALE;
}

/**
 * Validates an optional locale input and returns it only when it differs from the URL's
 * country default locale. Invalid or untrusted values always return `null`.
 */
export function resolveShareLocaleParam(
  country?: GameCountry | string | null,
  locale?: UiLocale | string | null,
): UiLocale | null {
  if (typeof locale !== "string") return null;
  const normalizedLocale = locale.trim().toLowerCase();
  if (!isValidUiLocale(normalizedLocale)) return null;
  return normalizedLocale !== getDefaultLocaleForCountry(country) ? normalizedLocale : null;
}

/**
 * Builds a clean, XSS-safe invite URL (`https://example.com/?room=ABCDE`,
 * `https://example.com/?room=ABCDE&country=US`, `https://example.com/?room=ABCDE&lang=en`,
 * or `https://example.com/?room=ABCDE&country=US&lang=he`) with `#hash` stripped.
 * Appends `&country=<CODE>` for valid non-default countries (`US`), and appends `&lang=<LOCALE>`
 * only when a valid locale differs from the URL's country default locale.
 * Returns `null` if either `baseUrl` or `roomCode` is invalid.
 */
export function buildInviteUrl(
  baseUrl: string,
  roomCode: string,
  country?: GameCountry | string | null,
  locale?: UiLocale | string | null,
): string | null {
  const cleanBase = sanitizeBaseUrl(baseUrl);
  const cleanCode = sanitizeRoomCode(roomCode);
  if (!cleanBase || !isValidRoomCode(cleanCode)) {
    return null;
  }
  const nonDefaultCountry = normalizeNonDefaultCountry(country);
  const mismatchLocale = resolveShareLocaleParam(nonDefaultCountry, locale);
  const countrySuffix = nonDefaultCountry ? `&country=${nonDefaultCountry}` : "";
  const langSuffix = mismatchLocale ? `&lang=${mismatchLocale}` : "";
  return `${cleanBase}?room=${encodeURIComponent(cleanCode)}${countrySuffix}${langSuffix}`;
}

function normalizeValidRoomParam(rawRoom: string | null): string | null {
  const trimmedRoom = (rawRoom ?? "").trim();
  if (!/^[A-Za-z0-9]{4,6}$/.test(trimmedRoom)) {
    return null;
  }
  const clean = sanitizeRoomCode(trimmedRoom);
  return isValidRoomCode(clean) ? clean : null;
}

/**
 * Builds a clean, XSS-safe share URL for a country dataset (`https://example.com/?country=US`,
 * `https://example.com/?lang=en`, or `https://example.com/?country=US&lang=he`) with untrusted
 * query params and `#hash` stripped.
 * Omits `country` for the default country (`IL`) or missing/invalid country values, and appends
 * `lang` only when a valid locale differs from the URL's country default locale.
 * Returns `null` if `baseUrl` is invalid or non-http(s).
 */
export function buildCountryShareUrl(
  baseUrl: string,
  country?: GameCountry | string | null,
  locale?: UiLocale | string | null,
): string | null {
  const cleanBase = sanitizeBaseUrl(baseUrl);
  if (!cleanBase) {
    return null;
  }
  const nonDefaultCountry = normalizeNonDefaultCountry(country);
  const mismatchLocale = resolveShareLocaleParam(nonDefaultCountry, locale);
  if (nonDefaultCountry && mismatchLocale) {
    return `${cleanBase}?country=${nonDefaultCountry}&lang=${mismatchLocale}`;
  }
  if (nonDefaultCountry) {
    return `${cleanBase}?country=${nonDefaultCountry}`;
  }
  return mismatchLocale ? `${cleanBase}?lang=${mismatchLocale}` : cleanBase;
}

/**
 * Safely extracts and validates a `?room=` code from a full URL, query string,
 * or share message containing an embedded `http(s)://` URL.
 * Enforces strict raw alphanumeric validation (`/^[A-Za-z0-9]{4,6}$/`) so malformed
 * or XSS payloads return `null` instead of producing synthetic room codes.
 */
export function extractRoomCodeFromUrl(urlOrSearch: string): string | null {
  const input = String(urlOrSearch || "").trim();
  if (!input) return null;

  try {
    if (input.startsWith("?")) {
      return normalizeValidRoomParam(extractQueryParams(input)?.get("room") ?? null);
    }

    const urlMatches = input.match(EMBEDDED_HTTP_URL_PATTERN);
    if (urlMatches) {
      for (const rawToken of urlMatches) {
        const cleanedToken = rawToken.replace(TRAILING_URL_PUNCTUATION_PATTERN, "");
        try {
          const parsed = new URL(cleanedToken);
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            continue;
          }
          const code = normalizeValidRoomParam(parsed.searchParams.get("room"));
          if (code !== null) {
            return code;
          }
        } catch {
          // benign-catch: ignore malformed URL token and continue scanning remaining tokens
        }
      }
      return null;
    }

    if (URL_SCHEME_PATTERN.test(input) || EMBEDDED_NON_HTTP_SCHEME_PATTERN.test(input)) {
      return null;
    }

    return normalizeValidRoomParam(extractQueryParams(input)?.get("room") ?? null);
  } catch {
    // benign-catch: malformed URL query string returns null
    return null;
  }
}

type LaunchMode = "solo" | "daily";

/**
 * Safely extracts `URLSearchParams` from a full `http(s)://` URL or query string.
 * Strips `#hash` fragments and rejects empty inputs, malformed URLs, and non-http(s)
 * protocols (e.g. `javascript:`, `file:`, `data:`).
 */
export function extractQueryParams(urlOrSearch: string): URLSearchParams | null {
  const input = String(urlOrSearch || "").trim();
  if (!input) return null;

  try {
    if (/^https?:\/\//i.test(input)) {
      return new URL(input).searchParams;
    }
    if (URL_SCHEME_PATTERN.test(input)) {
      return null;
    }
    const qIdx = input.indexOf("?");
    const searchPart = qIdx >= 0 ? input.slice(qIdx) : input;
    const hashIdx = searchPart.indexOf("#");
    return new URLSearchParams(hashIdx >= 0 ? searchPart.slice(0, hashIdx) : searchPart);
  } catch {
    // benign-catch: malformed URL query string returns null
    return null;
  }
}

function readQueryParam(urlOrSearch: string, key: string): string | null {
  return extractQueryParams(urlOrSearch)?.get(key) ?? null;
}

/**
 * Safely extracts and validates a `?mode=` shortcut query parameter (`solo` or `daily`)
 * from a full URL or query string. Rejects non-http(s) protocols and returns `null`
 * for missing or unsupported values.
 */
export function extractLaunchModeFromUrl(urlOrSearch: string): LaunchMode | null {
  const normalized = (readQueryParam(urlOrSearch, "mode") ?? "").trim().toLowerCase();
  return normalized === "solo" || normalized === "daily" ? normalized : null;
}

/**
 * Safely extracts and validates a `?country=` query parameter from a full URL or query string.
 * Rejects non-http(s) protocols and returns `null` for missing or unsupported country codes.
 */
export function extractCountryFromUrl(urlOrSearch: string): GameCountry | null {
  const normalized = (readQueryParam(urlOrSearch, "country") ?? "").trim().toUpperCase();
  return isValidGameCountry(normalized) ? normalized : null;
}

/**
 * Safely extracts and validates a `?country=` or `?c=` query parameter from a full URL or
 * query string (`country` takes precedence over `c`). Rejects non-http(s) protocols and
 * returns `null` for missing or unsupported country codes.
 */
export function extractCountryHintFromUrl(urlOrSearch: string): GameCountry | null {
  const params = extractQueryParams(urlOrSearch);
  if (!params) return null;
  const explicit = (params.get("country") ?? "").trim().toUpperCase();
  if (isValidGameCountry(explicit)) return explicit;
  const shortCode = (params.get("c") ?? "").trim().toUpperCase();
  return isValidGameCountry(shortCode) ? shortCode : null;
}

/**
 * Safely extracts and validates a `?lang=` query parameter (`he` or `en`) from a full URL
 * or query string. Rejects non-http(s) protocols and returns `null` for missing or unsupported values.
 */
export function extractLocaleFromUrl(urlOrSearch: string): UiLocale | null {
  const normalized = (readQueryParam(urlOrSearch, "lang") ?? "").trim().toLowerCase();
  return isValidUiLocale(normalized) ? normalized : null;
}

/**
 * Sanitizes an untrusted URL label (e.g. challenger nickname or custom rule preset name).
 * Returns `null` for non-string values or when unsafe HTML/script/control characters are present,
 * `undefined` when null/undefined/whitespace-only, or a whitespace-collapsed string up to `maxLength`.
 */
export function sanitizeUrlLabel(raw: unknown, maxLength: number): string | null | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw !== "string") return null;
  if (UNSAFE_URL_LABEL_PATTERN.test(raw)) {
    return null;
  }
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  return collapsed.slice(0, maxLength);
}

/**
 * Sanitizes an optional challenger nickname for Daily Challenge deep links.
 * Returns `null` when unsafe HTML/script/control characters are present,
 * `undefined` when empty/omitted, or a trimmed safe string up to 18 characters.
 */
export function sanitizeChallengerName(raw: unknown): string | null | undefined {
  return sanitizeUrlLabel(raw, MAX_CHALLENGER_NAME_LENGTH);
}

/**
 * Builds a clean, XSS-safe stateless Daily Challenge deep link:
 * `https://example.com/?daily=YYYY-MM-DD&c=IL|US&target=SCORE[&by=NAME][&lang=he|en]`
 * Appends `lang` only when a valid locale differs from the country's default locale.
 * Returns `null` if `baseUrl`, `dateKey`, `country`, or `targetScore` is invalid.
 */
export function buildDailyChallengeUrl(
  baseUrl: string,
  params: DailyChallengeDeepLink & { locale?: UiLocale | string | null },
  locale?: UiLocale | string | null,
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

  const mismatchLocale = resolveShareLocaleParam(country, locale ?? params.locale);
  if (mismatchLocale) {
    search.set("lang", mismatchLocale);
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
  const searchParams = extractQueryParams(urlOrSearch);
  if (!searchParams) return null;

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
