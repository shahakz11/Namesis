/**
 * Country-dispatched text normalization and syntax validation utilities for Namesis.
 *
 * Pure functions with zero DB coupling so client-side live validation
 * never spoils database existence or rarity.
 */

export type CountryCode = "IL" | "US";

export const DEFAULT_COUNTRY_CODE: CountryCode = "IL";

const NIKUD_REGEX = /[\u0591-\u05BD\u05BF\u05C1-\u05C2\u05C4-\u05C7]/g;
const GERSHAYIM_REGEX = /[״“”„‟]/g;
const GERESH_REGEX = /[׳‘’‚‛]/g;
const DASH_REGEX = /[־–—‒―]/g;

const US_DIACRITIC_REGEX = /[\u0300-\u036f]/g;
const US_APOSTROPHE_REGEX = /[׳‘’‚‛ʼ]/g;
const US_DASH_REGEX = /[־‐‑‒–—―]/g;
const US_SEPARATOR_REGEX = /[\s\-']/g;
const VALID_ENGLISH_NAME_REGEX = /^[A-Za-z]{2,15}$/;
const NON_ENGLISH_CHAR_REGEX = /[^A-Za-z\s\-']/;

const VALID_HEBREW_NAME_REGEX = /^[\u05D0-\u05EA]+(?:[\s\-"'][\u05D0-\u05EA]+)*$/;
const NON_HEBREW_CHAR_REGEX = /[^\u05D0-\u05EA\s\-"']/;

const COMBINING_MARKS_REGEX = /[\u0300-\u036f]/g;
const VALID_LATIN_NAME_REGEX =
  /^(?:[\p{Script=Latin}][\u0300-\u036f]*)+(?:[\s\-'](?:[\p{Script=Latin}][\u0300-\u036f]*)+)*$/u;
const NON_LATIN_CHAR_REGEX = /[^\p{Script=Latin}\s\-']/u;

export const MAX_NAME_LENGTH = 30;
export const MIN_NAME_LETTERS = 2;
export const US_MAX_NAME_LETTERS = 15;

export interface CountryNormalizer {
  readonly country: CountryCode;
  readonly maxRawLength: number;
  readonly minLetters: number;
  readonly maxLetters: number;
  normalize(input: string): string;
  toDedupeKey(input: string): string;
  lettersOnly(normalizedName: string): string;
  hasInvalidChars(input: string): boolean;
  isValid(input: string): boolean;
  resolve<T>(
    normalizedName: string,
    exactLookup: (variant: string) => T | null | undefined,
    fuzzyLookup?: (variant: string) => T | null | undefined,
  ): T | null;
}

/**
 * Strips nikud/cantillation, normalizes punctuation (maqaf/dashes/gershayim/geresh),
 * collapses internal whitespace, and tightens spacing around hyphens.
 */
export function normalizeHebrewName(input: string): string {
  return String(input ?? "")
    .trim()
    .replace(DASH_REGEX, "-")
    .replace(NIKUD_REGEX, "")
    .replace(GERSHAYIM_REGEX, '"')
    .replace(GERESH_REGEX, "'")
    .replace(/\s+/g, " ")
    .replace(/\s*-\s*/g, "-");
}

/**
 * Maps Hebrew final letters (ךםןףץ) to their standard medial forms (כמנפצ)
 * for fuzzy database lookups, repeated-letter checks, and duplicate detection.
 *
 * Returns the input string unchanged without allocation when no final letter exists.
 */
export function unifyFinalLetters(input: string): string {
  const str = String(input ?? "");
  let out = "";
  let last = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (
      code === 0x05da ||
      code === 0x05dd ||
      code === 0x05df ||
      code === 0x05e3 ||
      code === 0x05e5
    ) {
      out += str.slice(last, i) + String.fromCharCode(code + 1);
      last = i + 1;
    }
  }
  if (last === 0) return str;
  return last < str.length ? out + str.slice(last) : out;
}

/**
 * Returns true if the input contains any Hebrew letter with a distinct final/medial
 * form (`[כמנפצךםןףץ]`), indicating a final-letter fuzzy mismatch is possible.
 */
export function hasFinalEligibleLetter(input: string): boolean {
  const str = String(input ?? "");
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (
      code === 0x05da ||
      code === 0x05db ||
      (code >= 0x05dd && code <= 0x05e0) ||
      (code >= 0x05e3 && code <= 0x05e6)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Returns deterministic exact space/hyphen variants for an already-normalized
 * Hebrew name:
 * 1. The normalized name itself
 * 2. Spaces replaced with hyphens (if spaces exist)
 * 3. Hyphens replaced with spaces (if hyphens exist)
 */
export function getHebrewNameVariants(normalizedName: string): string[] {
  if (!normalizedName) return [];
  const variants: string[] = [normalizedName];
  if (normalizedName.includes(" ")) {
    variants.push(normalizedName.replace(/ /g, "-"));
  }
  if (normalizedName.includes("-")) {
    variants.push(normalizedName.replace(/-/g, " "));
  }
  return variants;
}

/**
 * Returns deterministic final-letter-unified variants for an already-normalized
 * Hebrew name, preserving the exact variant precedence order.
 */
export function getFuzzyHebrewNameVariants(normalizedName: string): string[] {
  return getHebrewNameVariants(normalizedName).map(unifyFinalLetters);
}

/**
 * Resolves an already-normalized Hebrew name using the canonical 4-stage order:
 * 1. Exact normalized match
 * 2. Bidirectional space <-> hyphen exact fallback (space-to-hyphen, then hyphen-to-space)
 * 3. Final-letter-unified fuzzy match
 * 4. Bidirectional space <-> hyphen fuzzy fallback (space-to-hyphen, then hyphen-to-space)
 *
 * `fuzzyLookup` is only invoked if all exact variants miss, preserving lazy
 * fuzzy-index initialization in callers.
 */
export function resolveHebrewName<T>(
  normalizedName: string,
  exactLookup: (variant: string) => T | null | undefined,
  fuzzyLookup: (variant: string) => T | null | undefined,
): T | null {
  if (!normalizedName) return null;

  for (const variant of getHebrewNameVariants(normalizedName)) {
    const hit = exactLookup(variant);
    if (hit !== null && hit !== undefined) {
      return hit;
    }
  }

  for (const variant of getFuzzyHebrewNameVariants(normalizedName)) {
    const hit = fuzzyLookup(variant);
    if (hit !== null && hit !== undefined) {
      return hit;
    }
  }

  return null;
}

/**
 * Strips spaces, hyphens, and quote characters so length/letter constraints
 * count only actual Hebrew letters.
 */
export function lettersOnly(normalizedName: string): string {
  return String(normalizedName ?? "").replace(/[\s\-"']/g, "");
}

/**
 * Returns true if the string contains characters outside Hebrew letters and
 * allowed name separators (space, hyphen, geresh/gershayim).
 */
export function hasInvalidHebrewChars(normalizedName: string): boolean {
  return NON_HEBREW_CHAR_REGEX.test(normalizedName);
}

/**
 * Validates that an input is a syntactically legal Hebrew first name:
 * 2+ Hebrew letters, <= 30 chars total, only Hebrew letters with optional
 * single separators (space, hyphen, quote) between letter segments.
 */
export function isValidHebrewName(input: string): boolean {
  const norm = normalizeHebrewName(input);
  if (!norm || norm.length > MAX_NAME_LENGTH) return false;
  const letters = lettersOnly(norm);
  if (letters.length < MIN_NAME_LETTERS) return false;
  return VALID_HEBREW_NAME_REGEX.test(norm);
}

/**
 * Normalizes a Latin/English first name: Unicode NFC, trims whitespace,
 * normalizes dashes and curly apostrophes, collapses internal spaces,
 * and tightens spacing around hyphens.
 */
export function normalizeLatinName(input: string): string {
  return String(input ?? "")
    .normalize("NFC")
    .trim()
    .replace(DASH_REGEX, "-")
    .replace(GERESH_REGEX, "'")
    .replace(/\s+/g, " ")
    .replace(/\s*-\s*/g, "-");
}

/**
 * Folds a Latin name to lowercase ASCII by stripping combining diacritical marks
 * (e.g. "Zoë" -> "zoe", "José" -> "jose", "MARY" -> "mary").
 */
export function foldLatinForMatching(input: string): string {
  return String(input ?? "")
    .normalize("NFD")
    .replace(COMBINING_MARKS_REGEX, "")
    .toLowerCase();
}

/**
 * Returns only folded lowercase ASCII letters (`a-z`) from a Latin name so
 * length, boundary, and letter-frequency constraints ignore spaces, hyphens,
 * apostrophes, and diacritics.
 */
export function latinLettersOnly(normalizedName: string): string {
  return foldLatinForMatching(normalizedName).replace(/[^a-z]/g, "");
}

/**
 * Returns true if the string contains characters outside Latin letters
 * (including diacritics) and allowed name separators (space, hyphen, apostrophe).
 */
export function hasInvalidLatinChars(normalizedName: string): boolean {
  const withoutCombining = normalizedName.normalize("NFD").replace(COMBINING_MARKS_REGEX, "");
  return NON_LATIN_CHAR_REGEX.test(withoutCombining);
}

/**
 * Validates that an input is a syntactically legal Latin/English first name:
 * 2+ Latin letters, <= 30 chars total, only Latin letters (including diacritics)
 * with optional single separators (space, hyphen, apostrophe) between segments.
 */
export function isValidLatinName(input: string): boolean {
  const norm = normalizeLatinName(input);
  if (!norm || norm.length > MAX_NAME_LENGTH) return false;
  if (hasInvalidLatinChars(norm)) return false;
  const letters = latinLettersOnly(norm);
  if (letters.length < MIN_NAME_LETTERS) return false;
  return VALID_LATIN_NAME_REGEX.test(norm);
}

/**
 * Normalizes a raw name according to the active country pack (`IL` -> Hebrew, `US` -> Latin).
 */
export function normalizeNameForCountry(input: string, country: CountryCode = "IL"): string {
  return country === "US" ? normalizeLatinName(input) : normalizeHebrewName(input);
}

function foldEnglishDiacriticsAndPunctuation(input: string): string {
  return String(input ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .normalize("NFD")
    .replace(US_DIACRITIC_REGEX, "")
    .replace(US_APOSTROPHE_REGEX, "'")
    .replace(US_DASH_REGEX, "-");
}

/**
 * Normalizes a US English first name to match official SSA merged keys (`^[A-Z][a-z]+$`):
 * 1. Trim leading/trailing whitespace and collapse internal spaces.
 * 2. Apply Unicode NFD decomposition and strip combining diacritical marks (`U+0300..U+036F`).
 * 3. Normalize typographic apostrophes and dashes, then strip spaces, hyphens, and apostrophes.
 * 4. Canonicalize to Title Case (first letter uppercase, remaining letters lowercase).
 */
export function normalizeEnglishName(input: string): string {
  const stripped = foldEnglishDiacriticsAndPunctuation(input).replace(US_SEPARATOR_REGEX, "");
  if (!stripped) return "";
  return stripped.charAt(0).toUpperCase() + stripped.slice(1).toLowerCase();
}

/**
 * Returns true if the input contains characters outside NFD-foldable ASCII letters
 * and allowed US name separators (space, hyphen, apostrophe).
 */
export function hasInvalidEnglishChars(input: string): boolean {
  return NON_ENGLISH_CHAR_REGEX.test(foldEnglishDiacriticsAndPunctuation(input));
}

/**
 * Validates that an input is a syntactically legal US SSA first name:
 * - Raw length <= 30 characters BEFORE stripping separators
 * - Normalized token is 2 to 15 ASCII letters (`^[A-Za-z]{2,15}$`)
 */
export function isValidEnglishName(input: string): boolean {
  const raw = String(input ?? "");
  if (raw.length > MAX_NAME_LENGTH) return false;
  const norm = normalizeEnglishName(raw);
  if (!norm) return false;
  return VALID_ENGLISH_NAME_REGEX.test(norm);
}

const IL_NORMALIZER: CountryNormalizer = Object.freeze({
  country: "IL",
  maxRawLength: MAX_NAME_LENGTH,
  minLetters: MIN_NAME_LETTERS,
  maxLetters: MAX_NAME_LENGTH,
  normalize: normalizeHebrewName,
  toDedupeKey: (input: string) => unifyFinalLetters(normalizeHebrewName(input)),
  lettersOnly,
  hasInvalidChars: hasInvalidHebrewChars,
  isValid: isValidHebrewName,
  resolve<T>(
    normalizedName: string,
    exactLookup: (variant: string) => T | null | undefined,
    fuzzyLookup?: (variant: string) => T | null | undefined,
  ): T | null {
    return resolveHebrewName(normalizedName, exactLookup, fuzzyLookup ?? (() => null));
  },
});

const US_NORMALIZER: CountryNormalizer = Object.freeze({
  country: "US",
  maxRawLength: MAX_NAME_LENGTH,
  minLetters: MIN_NAME_LETTERS,
  maxLetters: US_MAX_NAME_LETTERS,
  normalize: normalizeEnglishName,
  toDedupeKey: (input: string) => normalizeEnglishName(input).toLowerCase(),
  lettersOnly: (normalizedName: string) =>
    foldEnglishDiacriticsAndPunctuation(normalizedName).replace(US_SEPARATOR_REGEX, ""),
  hasInvalidChars: hasInvalidEnglishChars,
  isValid: isValidEnglishName,
  resolve<T>(
    normalizedName: string,
    exactLookup: (variant: string) => T | null | undefined,
    fuzzyLookup?: (variant: string) => T | null | undefined,
  ): T | null {
    if (!normalizedName) return null;

    const exactHit = exactLookup(normalizedName);
    if (exactHit !== null && exactHit !== undefined) {
      return exactHit;
    }

    if (fuzzyLookup) {
      const fuzzyHit = fuzzyLookup(normalizedName.toLowerCase());
      if (fuzzyHit !== null && fuzzyHit !== undefined) {
        return fuzzyHit;
      }
    }

    return null;
  },
});

const COUNTRY_NORMALIZERS: Readonly<Record<CountryCode, CountryNormalizer>> = Object.freeze({
  IL: IL_NORMALIZER,
  US: US_NORMALIZER,
});

/**
 * Returns the pure `CountryNormalizer` strategy for the requested country.
 * Defaults to `"IL"` when no country code is supplied.
 */
export function getCountryNormalizer(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): CountryNormalizer {
  return COUNTRY_NORMALIZERS[country] ?? IL_NORMALIZER;
}
