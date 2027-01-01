/**
 * Hebrew and Latin name predicates, unisex lookup indexes, and raw constraint
 * construction helpers shared by the IL and US constraint catalogs.
 */

import {
  AT_UNISEX_NAMES,
  CA_UNISEX_NAMES,
  CH_UNISEX_NAMES,
  FR_UNISEX_NAMES,
  IE_UNISEX_NAMES,
  UK_UNISEX_NAMES,
  UNISEX_NAMES,
  USA_UNISEX_NAMES,
} from "@/data/unisexNames";
import type { ConstraintDefinition, ConstraintId, CountryCode, UiLocale } from "@/types";
import { getDefaultLocaleForGameCountry } from "../../../shared/countries";
import {
  foldLatinForMatching,
  getFuzzyHebrewNameVariants,
  getHebrewNameVariants,
  latinLettersOnly,
  lettersOnly,
  normalizeHebrewName,
  normalizeLatinName,
  unifyFinalLetters,
} from "../normalize";

/**
 * Final-letter-unified index of the 333 CBS-verified unisex Israeli names.
 * Used exclusively by the IL `unisex` matcher during server-side scoring
 * and bot selection (never invoked by `validateLiveInput`).
 */
const UNISEX_FUZZY_SET: ReadonlySet<string> = new Set<string>(
  Array.from(UNISEX_NAMES, (name) => unifyFinalLetters(normalizeHebrewName(name))),
);

function buildLatinUnisexSet(source: ReadonlySet<string>): ReadonlySet<string> {
  return new Set<string>(
    Array.from(source, (name) => foldLatinForMatching(normalizeLatinName(name))),
  );
}

/**
 * Case-folded lowercase indexes of the SSA (US), UK (ONS/NRS/NISRA), and INSEE (FR) unisex names.
 * Used exclusively by country `unisex` matchers during server-side scoring
 * and bot selection (never invoked by `validateLiveInput`).
 */
const US_UNISEX_LOWER_SET: ReadonlySet<string> = buildLatinUnisexSet(USA_UNISEX_NAMES);
const UK_UNISEX_LOWER_SET: ReadonlySet<string> = buildLatinUnisexSet(UK_UNISEX_NAMES);
const FR_UNISEX_LOWER_SET: ReadonlySet<string> = buildLatinUnisexSet(FR_UNISEX_NAMES);
const CA_UNISEX_LOWER_SET: ReadonlySet<string> = buildLatinUnisexSet(CA_UNISEX_NAMES);
const IE_UNISEX_LOWER_SET: ReadonlySet<string> = buildLatinUnisexSet(IE_UNISEX_NAMES);
const CH_UNISEX_LOWER_SET: ReadonlySet<string> = buildLatinUnisexSet(CH_UNISEX_NAMES);
const AT_UNISEX_LOWER_SET: ReadonlySet<string> = buildLatinUnisexSet(AT_UNISEX_NAMES);

/**
 * Precomputed, deduplicated candidate keys derived from `UNISEX_NAMES`
 * (normalized exact forms, space/hyphen variants, and final-letter-unified
 * medial forms) so bot pool construction can intersect against `NameDatabase`
 * directly without scanning all 19,734 keys.
 */
export const UNISEX_CANDIDATE_KEYS: readonly string[] = Object.freeze(
  Array.from(
    (() => {
      const candidates = new Set<string>();
      for (const name of UNISEX_NAMES) {
        const norm = normalizeHebrewName(name);
        for (const variant of getHebrewNameVariants(norm)) {
          candidates.add(variant);
          candidates.add(unifyFinalLetters(variant));
        }
      }
      return candidates;
    })(),
  ),
);

export function matchesIlUnisex(norm: string): boolean {
  return getFuzzyHebrewNameVariants(norm).some((variant) => UNISEX_FUZZY_SET.has(variant));
}

function matchesLatinUnisexSet(norm: string, set: ReadonlySet<string>): boolean {
  const folded = foldLatinForMatching(norm);
  if (set.has(folded)) return true;
  const compact = latinLettersOnly(norm);
  return compact.length > 0 && set.has(compact);
}

export function matchesUsUnisex(norm: string): boolean {
  return matchesLatinUnisexSet(norm, US_UNISEX_LOWER_SET);
}

export function matchesUkUnisex(norm: string): boolean {
  return matchesLatinUnisexSet(norm, UK_UNISEX_LOWER_SET);
}

export function matchesFrUnisex(norm: string): boolean {
  return matchesLatinUnisexSet(norm, FR_UNISEX_LOWER_SET);
}

export function matchesCaUnisex(norm: string): boolean {
  return matchesLatinUnisexSet(norm, CA_UNISEX_LOWER_SET);
}

export function matchesIeUnisex(norm: string): boolean {
  return matchesLatinUnisexSet(norm, IE_UNISEX_LOWER_SET);
}

export function matchesChUnisex(norm: string): boolean {
  return matchesLatinUnisexSet(norm, CH_UNISEX_LOWER_SET);
}

export function matchesAtUnisex(norm: string): boolean {
  return matchesLatinUnisexSet(norm, AT_UNISEX_LOWER_SET);
}

function isSeparatorCode(code: number): boolean {
  if (code >= 0x05d0 && code <= 0x05ea) return false;
  return (
    code === 0x20 ||
    code === 0x2d ||
    code === 0x22 ||
    code === 0x27 ||
    (code >= 0x09 && code <= 0x0d) ||
    code === 0xa0 ||
    code === 0xfeff ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  );
}

export function countLetters(norm: string): number {
  let count = 0;
  for (let i = 0; i < norm.length; i += 1) {
    const code = norm.charCodeAt(i);
    if ((code >= 0x05d0 && code <= 0x05ea) || !isSeparatorCode(code)) {
      count += 1;
    }
  }
  return count;
}

function scanUniqueHebrewLetters(norm: string): number {
  let mask = 0;
  let letterCount = 0;
  for (let i = 0; i < norm.length; i += 1) {
    let code = norm.charCodeAt(i);
    if (code >= 0x05d0 && code <= 0x05ea) {
      if (
        code === 0x05da ||
        code === 0x05dd ||
        code === 0x05df ||
        code === 0x05e3 ||
        code === 0x05e5
      ) {
        code += 1;
      }
      const bit = 1 << (code - 0x05d0);
      if ((mask & bit) !== 0) return -1;
      mask |= bit;
      letterCount += 1;
    } else if (!isSeparatorCode(code)) {
      const s = unifyFinalLetters(lettersOnly(norm));
      return new Set(s).size === s.length ? s.length : -1;
    }
  }
  return letterCount;
}

export function hasNoRepeatedLetters(norm: string): boolean {
  return scanUniqueHebrewLetters(norm) >= 4;
}

export function hasRepeatedLetter(norm: string): boolean {
  return scanUniqueHebrewLetters(norm) < 0;
}

function buildLowerAsciiMask(letters: string): number {
  let mask = 0;
  const lower = letters.toLowerCase();
  for (let i = 0; i < lower.length; i += 1) {
    const code = lower.charCodeAt(i);
    if (code >= 97 && code <= 122) {
      mask |= 1 << (code - 97);
    }
  }
  return mask;
}

/**
 * Builds a configurable lowercase ASCII code predicate (e.g. per-country vowels
 * or rare starting letters) backed by a 26-bit integer bitmask.
 */
export function createLowerAsciiCodePredicate(letters: string): (code: number) => boolean {
  const mask = buildLowerAsciiMask(letters);
  return (code: number): boolean => code >= 97 && code <= 122 && (mask & (1 << (code - 97))) !== 0;
}

/**
 * Builds a configurable Latin letter-presence predicate that folds accented and
 * non-NFD Latin characters via `latinLettersOnly` when non-ASCII code units appear.
 */
export function createContainsLatinLetterPredicate(letters: string): (norm: string) => boolean {
  const mask = buildLowerAsciiMask(letters);
  const containsInFolded = (s: string): boolean => {
    for (let i = 0; i < s.length; i += 1) {
      const code = s.charCodeAt(i);
      if (code >= 97 && code <= 122 && (mask & (1 << (code - 97))) !== 0) {
        return true;
      }
    }
    return false;
  };

  return (norm: string): boolean => {
    for (let i = 0; i < norm.length; i += 1) {
      const code = norm.charCodeAt(i);
      if (code >= 97 && code <= 122) {
        if ((mask & (1 << (code - 97))) !== 0) return true;
      } else if (code >= 65 && code <= 90) {
        if ((mask & (1 << (code - 65))) !== 0) return true;
      } else if (code >= 128) {
        return containsInFolded(latinLettersOnly(norm));
      }
    }
    return false;
  };
}

export const isLowerAsciiVowel = createLowerAsciiCodePredicate("aeiou");

export const isLowerAsciiRareStart = createLowerAsciiCodePredicate("quvxyz");

function hasNoRepeatedAsciiLetters(s: string): boolean {
  if (s.length < 5) return false;
  let mask = 0;
  for (let i = 0; i < s.length; i += 1) {
    const bit = 1 << (s.charCodeAt(i) - 97);
    if ((mask & bit) !== 0) return false;
    mask |= bit;
  }
  return true;
}

export function hasNoRepeatedLatinLetters(norm: string): boolean {
  let mask = 0;
  let letterCount = 0;
  for (let i = 0; i < norm.length; i += 1) {
    const code = norm.charCodeAt(i);
    if (code >= 97 && code <= 122) {
      const bit = 1 << (code - 97);
      if ((mask & bit) !== 0) return false;
      mask |= bit;
      letterCount += 1;
    } else if (code >= 65 && code <= 90) {
      const bit = 1 << (code - 65);
      if ((mask & bit) !== 0) return false;
      mask |= bit;
      letterCount += 1;
    } else if (code >= 128) {
      return hasNoRepeatedAsciiLetters(latinLettersOnly(norm));
    }
  }
  return letterCount >= 5;
}

export function countLatinLetters(norm: string): number {
  let count = 0;
  for (let i = 0; i < norm.length; i += 1) {
    const code = norm.charCodeAt(i);
    if ((code >= 97 && code <= 122) || (code >= 65 && code <= 90)) {
      count += 1;
    } else if (code >= 128) {
      return latinLettersOnly(norm).length;
    }
  }
  return count;
}

export function lastLowerLatinCode(norm: string): number {
  for (let i = norm.length - 1; i >= 0; i -= 1) {
    const code = norm.charCodeAt(i);
    if (code >= 97 && code <= 122) {
      return code;
    }
    if (code >= 65 && code <= 90) {
      return code + 32;
    }
    if (code >= 128) {
      const s = latinLettersOnly(norm);
      return s.length > 0 ? s.charCodeAt(s.length - 1) : -1;
    }
  }
  return -1;
}

function hasDoubleAsciiLetter(s: string): boolean {
  for (let i = 1; i < s.length; i += 1) {
    if (s.charCodeAt(i) === s.charCodeAt(i - 1)) return true;
  }
  return false;
}

export function hasDoubleLatinLetter(norm: string): boolean {
  let prev = -1;
  for (let i = 0; i < norm.length; i += 1) {
    const code = norm.charCodeAt(i);
    if (code >= 97 && code <= 122) {
      if (code === prev) return true;
      prev = code;
    } else if (code >= 65 && code <= 90) {
      const lower = code + 32;
      if (lower === prev) return true;
      prev = lower;
    } else if (code >= 128) {
      return hasDoubleAsciiLetter(latinLettersOnly(norm));
    }
  }
  return false;
}

function hasNoAsciiEOrA(s: string): boolean {
  if (s.length === 0) return false;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code === 97 || code === 101) return false;
  }
  return true;
}

export function hasNoLatinEOrA(norm: string): boolean {
  let hasLetter = false;
  for (let i = 0; i < norm.length; i += 1) {
    const code = norm.charCodeAt(i);
    if (code >= 97 && code <= 122) {
      if (code === 97 || code === 101) return false;
      hasLetter = true;
    } else if (code >= 65 && code <= 90) {
      if (code === 65 || code === 69) return false;
      hasLetter = true;
    } else if (code >= 128) {
      return hasNoAsciiEOrA(latinLettersOnly(norm));
    }
  }
  return hasLetter;
}

export const containsRareLatinLetter = createContainsLatinLetterPredicate("qvxz");

export interface RawConstraintDefinition {
  readonly id: ConstraintId;
  readonly tier: ConstraintDefinition["tier"];
  readonly labels: Readonly<Record<UiLocale, string>>;
  readonly descriptions: Readonly<Record<UiLocale, string>>;
  readonly liveClientCheck: boolean;
  readonly matcher: (normalizedName: string) => boolean;
}

export function defaultLocaleForCountry(country: CountryCode): UiLocale {
  return getDefaultLocaleForGameCountry(country);
}

export function materializeConstraint(
  raw: RawConstraintDefinition,
  locale: UiLocale,
): ConstraintDefinition {
  return Object.freeze({
    id: raw.id,
    tier: raw.tier,
    label: raw.labels[locale],
    description: raw.descriptions[locale],
    labels: raw.labels,
    descriptions: raw.descriptions,
    liveClientCheck: raw.liveClientCheck,
    matcher: raw.matcher,
  });
}

export function makeConstraint(
  id: ConstraintId,
  tier: ConstraintDefinition["tier"],
  heLabel: string,
  enLabel: string,
  heDesc: string,
  enDesc: string,
  matcher: (normalizedName: string) => boolean,
  liveClientCheck = true,
): RawConstraintDefinition {
  return Object.freeze({
    id,
    tier,
    labels: Object.freeze({ he: heLabel, en: enLabel }),
    descriptions: Object.freeze({ he: heDesc, en: enDesc }),
    liveClientCheck,
    matcher,
  });
}
