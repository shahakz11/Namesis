/**
 * Country-dispatched text normalization and syntax validation utilities for Namesis.
 *
 * Pure functions with zero DB coupling so client-side live validation
 * never spoils database existence or rarity.
 */

import { DEFAULT_GAME_COUNTRY, type GameCountry } from "../../shared/countries.ts";

export type CountryCode = GameCountry;

export const DEFAULT_COUNTRY_CODE: CountryCode = DEFAULT_GAME_COUNTRY;

const INVISIBLE_BIDI_MARKS_REGEX = /[\u061C\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g;

const NIKUD_REGEX = /[\u0591-\u05BD\u05BF\u05C1-\u05C2\u05C4-\u05C7]/g;
const GERSHAYIM_REGEX = /[״“”„‟]/g;
const GERESH_REGEX = /[׳‘’‚‛]/g;
const DASH_REGEX = /[־–—‒―]/g;

const LATIN_APOSTROPHE_REGEX = /[׳‘’‚‛ʼ]/g;
const LATIN_DASH_REGEX = /[־‐‑‒–—―]/g;
const US_SEPARATOR_REGEX = /[\s\-']/g;
const VALID_ENGLISH_NAME_REGEX = /^[A-Za-z]{2,15}$/;
const NON_ENGLISH_CHAR_REGEX = /[^A-Za-z\s\-']/;

const VALID_HEBREW_NAME_REGEX = /^[\u05D0-\u05EA]+(?:[\s\-"'][\u05D0-\u05EA]+)*$/;
const NON_HEBREW_CHAR_REGEX = /[^\u05D0-\u05EA\s\-"']/;

const COMBINING_MARKS_REGEX = /[\u0300-\u036f]/g;

const NON_NFD_LATIN_FOLD_MAP: Readonly<Record<string, string>> = Object.freeze({
  æ: "ae",
  Æ: "AE",
  œ: "oe",
  Œ: "OE",
  ø: "o",
  Ø: "O",
  ł: "l",
  Ł: "L",
  ß: "ss",
  ẞ: "SS",
  ð: "d",
  Ð: "D",
  þ: "th",
  Þ: "TH",
  đ: "d",
  Đ: "D",
  ı: "i",
  Ħ: "H",
  ħ: "h",
  Ĳ: "IJ",
  ĳ: "ij",
  Ŀ: "L",
  ŀ: "l",
});

const MAX_NAME_LENGTH = 30;
const MIN_NAME_LETTERS = 2;
const US_MAX_NAME_LETTERS = 15;
const DEFAULT_LATIN_SEPARATORS: readonly string[] = Object.freeze([" ", "-", "'"]);
const HEBREW_SEPARATORS: readonly string[] = Object.freeze([" ", "-", "'", '"']);

type NormalizerScript = "hebrew" | "latin";
type LatinCanonicalMode = "nfc" | "ascii-compact";

interface NormalizerScriptLabels {
  readonly en: string;
  readonly he: string;
}

export interface CountryNormalizer<TCountry extends string = CountryCode> {
  readonly country: TCountry;
  readonly script: NormalizerScript;
  readonly scriptLabels: NormalizerScriptLabels;
  readonly preservesSeparators: boolean;
  readonly allowedSeparators: readonly string[];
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

interface LatinNormalizerConfig<TCountry extends string = CountryCode> {
  readonly country: TCountry;
  readonly canonicalMode: LatinCanonicalMode;
  readonly preserveSeparators?: boolean;
  readonly allowedSeparators?: readonly string[];
  readonly minLetters?: number;
  readonly maxLetters?: number;
  readonly maxRawLength?: number;
  readonly foldNonNfdLetters?: boolean;
  readonly scriptLabels?: NormalizerScriptLabels;
}

/**
 * Removes invisible Unicode BiDi formatting/control marks and zero-width format characters
 * (ALM, ZWSP/ZWNJ/ZWJ/LRM/RLM, LRE/RLE/PDF/LRO/RLO, WJ, LRI/RLI/FSI/PDI, BOM).
 */
export function stripInvisibleBidiMarks(input: string): string {
  return String(input ?? "").replace(INVISIBLE_BIDI_MARKS_REGEX, "");
}

/**
 * Strips invisible BiDi/zero-width marks, nikud/cantillation, normalizes punctuation
 * (maqaf/dashes/gershayim/geresh), collapses internal whitespace, and tightens spacing
 * around hyphens.
 */
export function normalizeHebrewName(input: string): string {
  return stripInvisibleBidiMarks(input)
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
  return NON_HEBREW_CHAR_REGEX.test(stripInvisibleBidiMarks(normalizedName));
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
 * Folds non-NFD Latin ligatures and stroked/special letters (`æ`, `œ`, `ø`, `ł`,
 * `ß`, `ð`, `þ`, `đ`, `ı`, `ħ`, `ĳ`, `ŀ`, plus uppercase forms) to their
 * deterministic ASCII equivalents.
 *
 * Returns the input string unchanged without allocation when no non-NFD letter is present.
 */
function foldNonNfdLatinChars(input: string): string {
  let out = "";
  let last = 0;
  for (let i = 0; i < input.length; i += 1) {
    if (input.charCodeAt(i) < 128) continue;
    const ch = input.charAt(i);
    const mapped = NON_NFD_LATIN_FOLD_MAP[ch];
    if (mapped !== undefined) {
      out += input.slice(last, i) + mapped;
      last = i + 1;
    }
  }
  if (last === 0) return input;
  return last < input.length ? out + input.slice(last) : out;
}

/**
 * Normalizes a Latin/English first name: Unicode NFC, trims whitespace,
 * normalizes dashes and curly apostrophes, collapses internal spaces,
 * and tightens spacing around hyphens.
 */
export function normalizeLatinName(input: string): string {
  return stripInvisibleBidiMarks(input)
    .normalize("NFC")
    .trim()
    .replace(LATIN_DASH_REGEX, "-")
    .replace(LATIN_APOSTROPHE_REGEX, "'")
    .replace(/\s+/g, " ")
    .replace(/\s*-\s*/g, "-");
}

/**
 * Folds a Latin name to lowercase ASCII by folding non-NFD Latin ligatures/letters
 * and stripping combining diacritical marks
 * (e.g. "Zoë" -> "zoe", "José" -> "jose", "Lætitia" -> "laetitia", "Weiß" -> "weiss").
 */
export function foldLatinForMatching(input: string): string {
  const str = String(input ?? "");
  let hasUpper = false;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 128) {
      return foldNonNfdLatinChars(str)
        .normalize("NFD")
        .replace(COMBINING_MARKS_REGEX, "")
        .toLowerCase();
    }
    if (code >= 65 && code <= 90) {
      hasUpper = true;
    }
  }
  return hasUpper ? str.toLowerCase() : str;
}

/**
 * Returns only folded lowercase ASCII letters (`a-z`) from a Latin name so
 * length, boundary, and letter-frequency constraints ignore spaces, hyphens,
 * apostrophes, and diacritics.
 */
export function latinLettersOnly(normalizedName: string): string {
  const str = String(normalizedName ?? "");
  let hasUpper = false;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 97 && code <= 122) {
      continue;
    }
    if (code >= 65 && code <= 90) {
      hasUpper = true;
    } else {
      return foldLatinForMatching(str).replace(/[^a-z]/g, "");
    }
  }
  return hasUpper ? str.toLowerCase() : str;
}

function foldLatinDiacriticsAndPunctuation(input: string, foldNonNfd: boolean): string {
  const cleaned = stripInvisibleBidiMarks(input).trim().replace(/\s+/g, " ");
  const preFolded = foldNonNfd ? foldNonNfdLatinChars(cleaned) : cleaned;
  return preFolded
    .normalize("NFD")
    .replace(COMBINING_MARKS_REGEX, "")
    .replace(LATIN_APOSTROPHE_REGEX, "'")
    .replace(LATIN_DASH_REGEX, "-");
}

function foldEnglishDiacriticsAndPunctuation(input: string): string {
  return foldLatinDiacriticsAndPunctuation(input, true);
}

/**
 * Normalizes a US English first name to match official SSA merged keys (`^[A-Z][a-z]+$`):
 * 1. Trim leading/trailing whitespace and collapse internal spaces.
 * 2. Fold non-NFD Latin ligatures/letters, apply Unicode NFD decomposition, and strip combining diacritical marks (`U+0300..U+036F`).
 * 3. Normalize typographic apostrophes and dashes, then strip spaces, hyphens, and apostrophes.
 * 4. Canonicalize to Title Case (first letter uppercase, remaining letters lowercase).
 */
export function normalizeEnglishName(input: string): string {
  const stripped = foldEnglishDiacriticsAndPunctuation(input).replace(US_SEPARATOR_REGEX, "");
  if (!stripped) return "";
  return stripped.charAt(0).toUpperCase() + stripped.slice(1).toLowerCase();
}

/**
 * Returns true if the input contains characters outside foldable Latin/ASCII letters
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
  const raw = stripInvisibleBidiMarks(input);
  if (raw.length > MAX_NAME_LENGTH) return false;
  const norm = normalizeEnglishName(raw);
  if (!norm) return false;
  return VALID_ENGLISH_NAME_REGEX.test(norm);
}

function escapeCharClassToken(sep: string, allowWhitespaceClass: boolean): string {
  if (sep === " ") return allowWhitespaceClass ? "\\s" : " ";
  return sep.replace(/[\\\]^-]/g, "\\$&");
}

function buildLatinSeparatorRegexes(allowedSeparators: readonly string[]): {
  invalidCharRegex: RegExp;
  stripSeparatorRegex: RegExp;
  validSegmentedRegex: RegExp;
} {
  if (allowedSeparators.length === 0) {
    return {
      invalidCharRegex: /[^A-Za-z]/,
      stripSeparatorRegex: /[\s\-']/g,
      validSegmentedRegex: /^[A-Za-z]+$/,
    };
  }
  const invalidClass = allowedSeparators.map((s) => escapeCharClassToken(s, true)).join("");
  const strictClass = allowedSeparators.map((s) => escapeCharClassToken(s, false)).join("");
  return {
    invalidCharRegex: new RegExp(`[^A-Za-z${invalidClass}]`),
    stripSeparatorRegex: new RegExp(`[${invalidClass}]`, "g"),
    validSegmentedRegex: new RegExp(`^[A-Za-z]+(?:[${strictClass}][A-Za-z]+)*$`),
  };
}

/**
 * Converts each segment separated by space, hyphen, or apostrophe to Title-Case
 * in Unicode NFC, matching the canonical key casing of bundled GB and FR tables.
 */
function titleCaseLatinSegments(input: string): string {
  const str = String(input ?? "");
  if (!str) return "";
  return str
    .split(/([ \-'])/)
    .map((part) => {
      if (!part || part === " " || part === "-" || part === "'") {
        return part;
      }
      const chars = Array.from(part);
      const first = chars[0] ?? "";
      return first.toUpperCase() + chars.slice(1).join("").toLowerCase();
    })
    .join("")
    .normalize("NFC");
}

/**
 * Factory creating a pure `CountryNormalizer` for Latin-script registries.
 *
 * - `"ascii-compact"` mode (e.g. US SSA): NFD diacritic folding, separator stripping,
 *   and Title-Case canonicalization.
 * - `"nfc"` mode (e.g. European / bilingual registries): Unicode NFC preservation,
 *   optional separator preservation, non-NFD ligature/letter folding, and multi-stage
 *   resolution (exact NFC -> bidirectional space/hyphen exact -> segment Title-Case exact ->
 *   diacritic-and-ligature-folded fuzzy).
 */
export function createLatinNormalizer<TCountry extends string = CountryCode>(
  config: LatinNormalizerConfig<TCountry>,
): CountryNormalizer<TCountry> {
  const isNfc = config.canonicalMode === "nfc";
  const preservesSeparators = config.preserveSeparators ?? isNfc;
  const allowedSeparators = Object.freeze(
    config.allowedSeparators ? [...config.allowedSeparators] : [...DEFAULT_LATIN_SEPARATORS],
  );
  const minLetters = config.minLetters ?? MIN_NAME_LETTERS;
  const maxRawLength = config.maxRawLength ?? MAX_NAME_LENGTH;
  const maxLetters = config.maxLetters ?? (isNfc ? maxRawLength : US_MAX_NAME_LETTERS);
  const foldNonNfdLetters = config.foldNonNfdLetters ?? isNfc;
  const scriptLabels: NormalizerScriptLabels = Object.freeze(
    config.scriptLabels
      ? { en: config.scriptLabels.en, he: config.scriptLabels.he }
      : isNfc
        ? { en: "Latin", he: "בלטינית" }
        : { en: "English", he: "באנגלית" },
  );

  const { invalidCharRegex, stripSeparatorRegex, validSegmentedRegex } =
    buildLatinSeparatorRegexes(allowedSeparators);

  if (!isNfc) {
    const normalizeCompact = (input: string): string => {
      const folded = foldLatinDiacriticsAndPunctuation(input, foldNonNfdLetters);
      const stripped = preservesSeparators ? folded : folded.replace(stripSeparatorRegex, "");
      if (!stripped) return "";
      return stripped.charAt(0).toUpperCase() + stripped.slice(1).toLowerCase();
    };

    const hasInvalidCompactChars = (input: string): boolean =>
      invalidCharRegex.test(foldLatinDiacriticsAndPunctuation(input, foldNonNfdLetters));

    const lettersOnlyCompact = (normalizedName: string): string =>
      foldNonNfdLetters
        ? latinLettersOnly(normalizedName)
        : foldLatinDiacriticsAndPunctuation(normalizedName, false).replace(stripSeparatorRegex, "");

    const isValidCompact = (input: string): boolean => {
      const raw = stripInvisibleBidiMarks(input);
      if (raw.length > maxRawLength) return false;
      const norm = normalizeCompact(raw);
      if (!norm) return false;
      if (!validSegmentedRegex.test(norm)) return false;
      const letterCount = norm.replace(stripSeparatorRegex, "").length;
      return letterCount >= minLetters && letterCount <= maxLetters;
    };

    return Object.freeze({
      country: config.country,
      script: "latin" as const,
      scriptLabels,
      preservesSeparators,
      allowedSeparators,
      maxRawLength,
      minLetters,
      maxLetters,
      normalize: normalizeCompact,
      toDedupeKey: (input: string) => normalizeCompact(input).toLowerCase(),
      lettersOnly: lettersOnlyCompact,
      hasInvalidChars: hasInvalidCompactChars,
      isValid: isValidCompact,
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
  }

  const normalizeNfc = (input: string): string => {
    const nfc = normalizeLatinName(input);
    return preservesSeparators ? nfc : nfc.replace(stripSeparatorRegex, "");
  };

  const hasInvalidNfcChars = (input: string): boolean =>
    invalidCharRegex.test(foldLatinDiacriticsAndPunctuation(input, foldNonNfdLetters));

  const isValidNfc = (input: string): boolean => {
    const norm = normalizeNfc(input);
    if (!norm || norm.length > maxRawLength) return false;
    const folded = foldLatinDiacriticsAndPunctuation(norm, foldNonNfdLetters);
    if (!folded || invalidCharRegex.test(folded)) return false;
    if (!validSegmentedRegex.test(folded)) return false;
    const letters = latinLettersOnly(norm);
    return letters.length >= minLetters && letters.length <= maxLetters;
  };

  return Object.freeze({
    country: config.country,
    script: "latin" as const,
    scriptLabels,
    preservesSeparators,
    allowedSeparators,
    maxRawLength,
    minLetters,
    maxLetters,
    normalize: normalizeNfc,
    toDedupeKey: (input: string) => foldLatinForMatching(normalizeNfc(input)),
    lettersOnly: latinLettersOnly,
    hasInvalidChars: hasInvalidNfcChars,
    isValid: isValidNfc,
    resolve<T>(
      normalizedName: string,
      exactLookup: (variant: string) => T | null | undefined,
      fuzzyLookup?: (variant: string) => T | null | undefined,
    ): T | null {
      if (!normalizedName) return null;

      // Stages 1 & 2: exact NFC form first, then bidirectional space <-> hyphen exact variants
      const variants = getHebrewNameVariants(normalizedName);
      for (const variant of variants) {
        const hit = exactLookup(variant);
        if (hit !== null && hit !== undefined) {
          return hit;
        }
      }

      // Stage 2b: segment Title-Case exact fallback (space, hyphen, and apostrophe boundaries)
      for (const variant of variants) {
        const titleCased = titleCaseLatinSegments(variant);
        if (!titleCased || titleCased === variant || variants.includes(titleCased)) {
          continue;
        }
        const hit = exactLookup(titleCased);
        if (hit !== null && hit !== undefined) {
          return hit;
        }
      }

      // Stage 3: diacritic-and-ligature-folded fuzzy lookup across normalized + space/hyphen variants
      if (fuzzyLookup) {
        const seen = new Set<string>();
        for (const variant of variants) {
          const folded = foldLatinForMatching(variant);
          if (!folded || seen.has(folded)) continue;
          seen.add(folded);
          const hit = fuzzyLookup(folded);
          if (hit !== null && hit !== undefined) {
            return hit;
          }
        }
      }

      return null;
    },
  });
}

const IL_NORMALIZER: CountryNormalizer = Object.freeze({
  country: "IL",
  script: "hebrew",
  scriptLabels: Object.freeze({ en: "Hebrew", he: "בעברית" }),
  preservesSeparators: true,
  allowedSeparators: HEBREW_SEPARATORS,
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

const US_NORMALIZER: CountryNormalizer = createLatinNormalizer({
  country: "US",
  canonicalMode: "ascii-compact",
  preserveSeparators: false,
  allowedSeparators: DEFAULT_LATIN_SEPARATORS,
  minLetters: MIN_NAME_LETTERS,
  maxLetters: US_MAX_NAME_LETTERS,
  maxRawLength: MAX_NAME_LENGTH,
  foldNonNfdLetters: true,
  scriptLabels: { en: "English", he: "באנגלית" },
});

const GB_NORMALIZER: CountryNormalizer = createLatinNormalizer({
  country: "GB",
  canonicalMode: "nfc",
  preserveSeparators: true,
  allowedSeparators: DEFAULT_LATIN_SEPARATORS,
  minLetters: MIN_NAME_LETTERS,
  maxLetters: MAX_NAME_LENGTH,
  maxRawLength: MAX_NAME_LENGTH,
  foldNonNfdLetters: true,
  scriptLabels: { en: "English", he: "באנגלית" },
});

const FR_NORMALIZER: CountryNormalizer = createLatinNormalizer({
  country: "FR",
  canonicalMode: "nfc",
  preserveSeparators: true,
  allowedSeparators: DEFAULT_LATIN_SEPARATORS,
  minLetters: MIN_NAME_LETTERS,
  maxLetters: MAX_NAME_LENGTH,
  maxRawLength: MAX_NAME_LENGTH,
  foldNonNfdLetters: true,
  scriptLabels: { en: "French / Latin", he: "בצרפתית / לטינית" },
});

const CA_NORMALIZER: CountryNormalizer = createLatinNormalizer({
  country: "CA",
  canonicalMode: "nfc",
  preserveSeparators: true,
  allowedSeparators: DEFAULT_LATIN_SEPARATORS,
  minLetters: MIN_NAME_LETTERS,
  maxLetters: MAX_NAME_LENGTH,
  maxRawLength: MAX_NAME_LENGTH,
  foldNonNfdLetters: true,
  scriptLabels: { en: "English / French", he: "באנגלית / צרפתית" },
});

const IE_NORMALIZER: CountryNormalizer = createLatinNormalizer({
  country: "IE",
  canonicalMode: "nfc",
  preserveSeparators: true,
  allowedSeparators: DEFAULT_LATIN_SEPARATORS,
  minLetters: MIN_NAME_LETTERS,
  maxLetters: MAX_NAME_LENGTH,
  maxRawLength: MAX_NAME_LENGTH,
  foldNonNfdLetters: true,
  scriptLabels: { en: "English / Irish", he: "באנגלית / אירית" },
});

const CH_NORMALIZER: CountryNormalizer = createLatinNormalizer({
  country: "CH",
  canonicalMode: "nfc",
  preserveSeparators: true,
  allowedSeparators: DEFAULT_LATIN_SEPARATORS,
  minLetters: MIN_NAME_LETTERS,
  maxLetters: MAX_NAME_LENGTH,
  maxRawLength: MAX_NAME_LENGTH,
  foldNonNfdLetters: true,
  scriptLabels: { en: "German / French / Italian", he: "בגרמנית / צרפתית / איטלקית" },
});

const AT_NORMALIZER: CountryNormalizer = createLatinNormalizer({
  country: "AT",
  canonicalMode: "nfc",
  preserveSeparators: true,
  allowedSeparators: DEFAULT_LATIN_SEPARATORS,
  minLetters: MIN_NAME_LETTERS,
  maxLetters: MAX_NAME_LENGTH,
  maxRawLength: MAX_NAME_LENGTH,
  foldNonNfdLetters: true,
  scriptLabels: { en: "German / Latin", he: "בגרמנית / לטינית" },
});

const COUNTRY_NORMALIZERS: Readonly<Record<CountryCode, CountryNormalizer>> = Object.freeze({
  IL: IL_NORMALIZER,
  US: US_NORMALIZER,
  GB: GB_NORMALIZER,
  FR: FR_NORMALIZER,
  CA: CA_NORMALIZER,
  IE: IE_NORMALIZER,
  CH: CH_NORMALIZER,
  AT: AT_NORMALIZER,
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
