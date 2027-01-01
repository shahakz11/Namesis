/**
 * Stateless Solo Challenge URL encoding and strict validation helpers.
 *
 * Kept in a dedicated module (mirroring `rulePresets.ts`) so Rollup keeps
 * Solo Challenge URL encoding/parsing and `soloSeedFormat` out of the
 * initial Home entry bundle.
 */

import { isValidSoloChallengeConstraintMode, normalizeSoloSeed } from "@/engine/soloSeedFormat";
import type { UiLocale } from "@/i18n";
import type { RoundDurationSec, SoloChallengeDeepLink } from "@/types";
import { isValidGameCountry, type RoundsCount } from "@/types";
import {
  extractQueryParams,
  resolveShareLocaleParam,
  sanitizeBaseUrl,
  sanitizeChallengerName,
} from "./url";

const STRICT_NON_NEGATIVE_INT_PATTERN = /^\d{1,6}$/;
const MAX_SOLO_CHALLENGE_TARGET_SCORE = 100_000;

function parseStrictSoloRoundsCount(raw: string | null): RoundsCount | null {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "3") return 3;
  if (trimmed === "5") return 5;
  if (trimmed === "7") return 7;
  return null;
}

function parseStrictSoloRoundDurationSec(raw: string): RoundDurationSec | null {
  const trimmed = raw.trim();
  if (trimmed === "0") return 0;
  if (trimmed === "20") return 20;
  if (trimmed === "30") return 30;
  if (trimmed === "45") return 45;
  return null;
}

function isValidSoloRoundDurationSec(value: unknown): value is RoundDurationSec {
  return value === 0 || value === 20 || value === 30 || value === 45;
}

function parseStrictFinalRoundMultiplier(raw: string): boolean | null {
  const trimmed = raw.trim();
  if (trimmed === "1") return true;
  if (trimmed === "0") return false;
  return null;
}

/**
 * Builds a clean, XSS-safe stateless Solo Challenge deep link:
 * `https://example.com/?solo=SEED&c=IL|US&r=3|5|7&m=classic|spicy|none&target=SCORE[&t=0|20|30|45][&x=0|1][&by=NAME][&lang=he|en]`
 * Appends `lang` only when a valid locale differs from the country's default locale.
 * Returns `null` if `baseUrl`, `seed`, `country`, `roundsCount`, `constraintMode`, `targetScore`,
 * `roundDurationSec`, or `finalRoundMultiplier` is invalid.
 */
export function buildSoloChallengeUrl(
  baseUrl: string,
  params: SoloChallengeDeepLink & { locale?: UiLocale | string | null },
  locale?: UiLocale | string | null,
): string | null {
  const cleanBase = sanitizeBaseUrl(baseUrl);
  if (!cleanBase) return null;

  const seed = normalizeSoloSeed(params.seed);
  if (!seed) return null;

  const country = String(params.country || "")
    .trim()
    .toUpperCase();
  if (!isValidGameCountry(country)) return null;

  if (params.roundsCount !== 3 && params.roundsCount !== 5 && params.roundsCount !== 7) {
    return null;
  }

  if (!isValidSoloChallengeConstraintMode(params.constraintMode)) {
    return null;
  }

  if (
    typeof params.targetScore !== "number" ||
    !Number.isSafeInteger(params.targetScore) ||
    params.targetScore < 0 ||
    params.targetScore > MAX_SOLO_CHALLENGE_TARGET_SCORE
  ) {
    return null;
  }

  if (
    params.roundDurationSec !== undefined &&
    !isValidSoloRoundDurationSec(params.roundDurationSec)
  ) {
    return null;
  }

  if (
    params.finalRoundMultiplier !== undefined &&
    typeof params.finalRoundMultiplier !== "boolean"
  ) {
    return null;
  }

  const search = new URLSearchParams();
  search.set("solo", seed);
  search.set("c", country);
  search.set("r", String(params.roundsCount));
  search.set("m", params.constraintMode);
  search.set("target", String(params.targetScore));

  if (params.roundDurationSec !== undefined) {
    search.set("t", String(params.roundDurationSec));
  }

  if (params.finalRoundMultiplier !== undefined) {
    search.set("x", params.finalRoundMultiplier ? "1" : "0");
  }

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
 * Safely extracts and strictly validates stateless Solo Challenge query params
 * (`?solo=SEED&c=IL|US&r=3|5|7&m=classic|spicy|none&target=SCORE[&t=0|20|30|45][&x=0|1][&by=NAME]`)
 * from a full URL or query string. Rejects non-http(s) protocols, invalid seeds, unsupported
 * countries/rules, negative/out-of-range scores, invalid timer/multiplier params, and unsafe
 * characters in challenger names. Legacy links omitting `t` or `x` remain valid.
 */
export function extractSoloChallengeFromUrl(urlOrSearch: string): SoloChallengeDeepLink | null {
  const searchParams = extractQueryParams(urlOrSearch);
  if (!searchParams) return null;

  const seed = normalizeSoloSeed(searchParams.get("solo"));
  if (!seed) {
    return null;
  }

  const rawCountry = (searchParams.get("c") ?? "").trim().toUpperCase();
  if (!isValidGameCountry(rawCountry)) {
    return null;
  }

  const roundsCount = parseStrictSoloRoundsCount(searchParams.get("r"));
  if (roundsCount === null) {
    return null;
  }

  const rawMode = (searchParams.get("m") ?? "").trim().toLowerCase();
  if (!isValidSoloChallengeConstraintMode(rawMode)) {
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
    targetScore > MAX_SOLO_CHALLENGE_TARGET_SCORE
  ) {
    return null;
  }

  let roundDurationSec: RoundDurationSec | undefined;
  const rawTimer = searchParams.get("t");
  if (rawTimer !== null) {
    const parsedTimer = parseStrictSoloRoundDurationSec(rawTimer);
    if (parsedTimer === null) {
      return null;
    }
    roundDurationSec = parsedTimer;
  }

  let finalRoundMultiplier: boolean | undefined;
  const rawMultiplier = searchParams.get("x");
  if (rawMultiplier !== null) {
    const parsedMultiplier = parseStrictFinalRoundMultiplier(rawMultiplier);
    if (parsedMultiplier === null) {
      return null;
    }
    finalRoundMultiplier = parsedMultiplier;
  }

  const rawBy = searchParams.get("by");
  const safeBy = sanitizeChallengerName(rawBy);
  if (safeBy === null) {
    return null;
  }

  return {
    seed,
    country: rawCountry,
    roundsCount,
    constraintMode: rawMode,
    targetScore,
    ...(roundDurationSec !== undefined ? { roundDurationSec } : {}),
    ...(finalRoundMultiplier !== undefined ? { finalRoundMultiplier } : {}),
    ...(safeBy ? { challengerName: safeBy } : {}),
  };
}
