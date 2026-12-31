/**
 * Country-partitioned round constraints (18 IL Hebrew + 18 US English),
 * live client input hints (spoiler-free), and non-repeating constraint
 * selection across game modes.
 */

import { UNISEX_NAMES, USA_UNISEX_NAMES } from "@/data/unisexNames";
import {
  type ConstraintDefinition,
  type ConstraintId,
  type CountryCode,
  DEFAULT_COUNTRY_CODE,
  DEFAULT_UI_LOCALE,
  type LiveInputValidation,
  type RoomState,
  type UiLocale,
} from "@/types";
import {
  foldLatinForMatching,
  getCountryNormalizer,
  getFuzzyHebrewNameVariants,
  getHebrewNameVariants,
  latinLettersOnly,
  lettersOnly,
  normalizeHebrewName,
  normalizeLatinName,
  unifyFinalLetters,
} from "./normalize";

/**
 * Final-letter-unified index of the 333 CBS-verified unisex Israeli names.
 * Used exclusively by the IL `unisex` matcher during server-side scoring
 * and bot selection (never invoked by `validateLiveInput`).
 */
const UNISEX_FUZZY_SET: ReadonlySet<string> = new Set<string>(
  Array.from(UNISEX_NAMES, (name) => unifyFinalLetters(normalizeHebrewName(name))),
);

/**
 * Case-folded lowercase index of the SSA-derived US unisex names (1880-2025).
 * Used exclusively by the US `unisex` matcher during server-side scoring
 * and bot selection (never invoked by `validateLiveInput`).
 */
const US_UNISEX_LOWER_SET: ReadonlySet<string> = new Set<string>(
  Array.from(USA_UNISEX_NAMES, (name) => foldLatinForMatching(normalizeLatinName(name))),
);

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

function matchesIlUnisex(norm: string): boolean {
  return getFuzzyHebrewNameVariants(norm).some((variant) => UNISEX_FUZZY_SET.has(variant));
}

function matchesUsUnisex(norm: string): boolean {
  const folded = foldLatinForMatching(norm);
  if (US_UNISEX_LOWER_SET.has(folded)) return true;
  const compact = latinLettersOnly(norm);
  return compact.length > 0 && US_UNISEX_LOWER_SET.has(compact);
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

function countLetters(norm: string): number {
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

function hasNoRepeatedLetters(norm: string): boolean {
  return scanUniqueHebrewLetters(norm) >= 4;
}

function hasRepeatedLetter(norm: string): boolean {
  return scanUniqueHebrewLetters(norm) < 0;
}

function isLowerAsciiVowel(code: number): boolean {
  return (
    code === 97 || // a
    code === 101 || // e
    code === 105 || // i
    code === 111 || // o
    code === 117 // u
  );
}

function isLowerAsciiRareStart(code: number): boolean {
  return (
    code === 113 || // q
    code === 117 || // u
    code === 118 || // v
    code === 120 || // x
    code === 121 || // y
    code === 122 // z
  );
}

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

function hasNoRepeatedLatinLetters(norm: string): boolean {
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

function countLatinLetters(norm: string): number {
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

function lastLowerLatinCode(norm: string): number {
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

function hasDoubleLatinLetter(norm: string): boolean {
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

function hasNoLatinEOrA(norm: string): boolean {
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

function containsRareAsciiLetter(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code === 113 || code === 118 || code === 120 || code === 122) return true;
  }
  return false;
}

function containsRareLatinLetter(norm: string): boolean {
  for (let i = 0; i < norm.length; i += 1) {
    const code = norm.charCodeAt(i);
    if (code >= 97 && code <= 122) {
      if (code === 113 || code === 118 || code === 120 || code === 122) return true;
    } else if (code >= 65 && code <= 90) {
      if (code === 81 || code === 86 || code === 88 || code === 90) return true;
    } else if (code >= 128) {
      return containsRareAsciiLetter(latinLettersOnly(norm));
    }
  }
  return false;
}

interface RawConstraintDefinition {
  readonly id: ConstraintId;
  readonly tier: ConstraintDefinition["tier"];
  readonly labels: Readonly<Record<UiLocale, string>>;
  readonly descriptions: Readonly<Record<UiLocale, string>>;
  readonly liveClientCheck: boolean;
  readonly matcher: (normalizedName: string) => boolean;
}

function defaultLocaleForCountry(country: CountryCode): UiLocale {
  return country === "US" ? "en" : "he";
}

function materializeConstraint(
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

function makeConstraint(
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

const makeIlStarts = (id: ConstraintId, ch: string, enName: string): RawConstraintDefinition =>
  makeConstraint(
    id,
    "classic",
    `מתחיל באות ${ch}׳`,
    `Starts with ${enName}`,
    `השם חייב להתחיל באות ${ch}`,
    `Name must start with the Hebrew letter ${enName}`,
    (norm: string) => norm.startsWith(ch),
  );

const makeUsStarts = (id: ConstraintId, ch: string): RawConstraintDefinition => {
  const lower = ch.toLowerCase();
  const lowerCode = lower.charCodeAt(0);
  const upperCode = ch.toUpperCase().charCodeAt(0);
  return makeConstraint(
    id,
    "classic",
    `מתחיל באות ${ch}`,
    `Starts with ${ch}`,
    `השם חייב להתחיל באות ${ch}`,
    `Name must start with the letter ${ch}`,
    (norm: string) => {
      if (norm.length === 0) return false;
      const first = norm.charCodeAt(0);
      if ((first >= 65 && first <= 90) || (first >= 97 && first <= 122)) {
        return first === upperCode || first === lowerCode;
      }
      return latinLettersOnly(norm).startsWith(lower);
    },
  );
};

const IL_RAW_CONSTRAINTS: readonly RawConstraintDefinition[] = Object.freeze([
  // 0. Open / Warm-up
  makeConstraint(
    "none",
    "classic",
    "ללא הגבלה",
    "No Restriction",
    "כל שם פרטי ישראלי תקף",
    "Any valid Israeli first name",
    () => true,
  ),

  // Classic (10)
  makeIlStarts("starts_alef", "א", "Alef"),
  makeIlStarts("starts_yod", "י", "Yod"),
  makeIlStarts("starts_shin", "ש", "Shin"),
  makeIlStarts("starts_mem", "מ", "Mem"),
  makeIlStarts("starts_ayin", "ע", "Ayin"),
  makeConstraint(
    "short_3",
    "classic",
    "שם קצר (עד 3 אותיות)",
    "Short Name (2–3 letters)",
    "שם פרטי באורך של 2 עד 3 אותיות",
    "First name with 2 to 3 Hebrew letters",
    (norm: string) => {
      const len = countLetters(norm);
      return len >= 2 && len <= 3;
    },
  ),
  makeConstraint(
    "long_5",
    "classic",
    "שם ארוך (5 אותיות ומעלה)",
    "Long Name (5+ letters)",
    "שם פרטי עם 5 אותיות עבריות לפחות",
    "First name with at least 5 Hebrew letters",
    (norm: string) => countLetters(norm) >= 5,
  ),
  makeConstraint(
    "ends_he",
    "classic",
    "נגמר באות ה׳",
    "Ends with He",
    "השם חייב להסתיים באות ה",
    "Name must end with the Hebrew letter He",
    (norm: string) => norm.endsWith("ה"),
  ),
  makeConstraint(
    "ends_vowel",
    "classic",
    "נגמר באם קריאה",
    "Ends with a Vowel Letter",
    "השם מסתיים באחת האותיות א / ה / ו / י",
    "Name ends with Alef, He, Vav, or Yod",
    (norm: string) => /[אהוי]$/.test(norm),
  ),
  makeConstraint(
    "unisex",
    "classic",
    "שם יוניסקס",
    "Unisex Name",
    "שם הנפוץ אצל בנים ובנות כאחד",
    "Popular for both boys and girls in Israel",
    matchesIlUnisex,
    false,
  ),

  // Spicy (7)
  makeConstraint(
    "ends_final_letter",
    "spicy",
    "אות סופית בסוף",
    "Ends with a Final Letter",
    "השם מסתיים באות סופית (ך / ם / ן / ף / ץ)",
    "Name ends with a Hebrew final letter (Kaf, Mem, Nun, Pe, or Tsadi sofit)",
    (norm: string) => /[ךםןףץ]$/.test(norm),
  ),
  makeConstraint(
    "no_repeated_letters",
    "spicy",
    "בלי אותיות חוזרות",
    "All Unique Letters",
    "4 אותיות לפחות, וכל אות מופיעה פעם אחת בלבד",
    "At least 4 letters with no repeated letters",
    hasNoRepeatedLetters,
  ),
  makeConstraint(
    "has_repeated_letter",
    "spicy",
    "אות שחוזרת פעמיים",
    "Repeated Letter",
    "לפחות אות אחת בשם מופיעה פעמיים או יותר (למשל: דוד, מרים)",
    "At least one letter appears twice or more",
    hasRepeatedLetter,
  ),
  makeConstraint(
    "no_yod_vav",
    "spicy",
    "בלי י׳ ובלי ו׳",
    "No Yod or Vav",
    "שם שלא מכיל את האותיות י או ו בכלל",
    "Name contains neither Yod nor Vav",
    (norm: string) => norm.length > 0 && !/[יו]/.test(norm),
  ),
  makeConstraint(
    "contains_het_or_tet",
    "spicy",
    "מכיל ח׳ או ט׳",
    "Contains Chet or Tet",
    "השם כולל לפחות פעם אחת את האות ח או ט",
    "Name includes at least one Chet or Tet",
    (norm: string) => /[חט]/.test(norm),
  ),
  makeConstraint(
    "contains_el_or_yah",
    "spicy",
    'מכיל "אל" או "יה"',
    'Contains "El" or "Yah"',
    'שם הכולל את הצירוף "אל" או "יה" (למשל: דניאל, הודיה)',
    'Name includes the Hebrew "El" or "Yah" combination',
    (norm: string) => norm.includes("אל") || norm.includes("יה"),
  ),
  makeConstraint(
    "starts_rare_letter",
    "spicy",
    "אות פתיחה נדירה",
    "Rare Starting Letter",
    "השם מתחיל באחת האותיות: ה / ו / ז / ט / כ / ק",
    "Name starts with He, Vav, Zayin, Tet, Kaf, or Qof",
    (norm: string) => /^[הוזטכק]/.test(norm),
  ),
]);

const US_RAW_CONSTRAINTS: readonly RawConstraintDefinition[] = Object.freeze([
  // 0. Open / Warm-up
  makeConstraint(
    "none",
    "classic",
    "ללא הגבלה",
    "No Restriction",
    "כל שם פרטי אמריקאי תקף",
    "Any valid US first name",
    () => true,
  ),

  // Classic (10)
  makeUsStarts("starts_a", "A"),
  makeUsStarts("starts_j", "J"),
  makeUsStarts("starts_m", "M"),
  makeUsStarts("starts_s", "S"),
  makeUsStarts("starts_c", "C"),
  makeConstraint(
    "short_4",
    "classic",
    "שם קצר (2–4 אותיות)",
    "Short Name (2–4 letters)",
    "שם פרטי באורך של 2 עד 4 אותיות",
    "First name with 2 to 4 letters",
    (norm: string) => {
      const len = countLatinLetters(norm);
      return len >= 2 && len <= 4;
    },
  ),
  makeConstraint(
    "long_7",
    "classic",
    "שם ארוך (7 אותיות ומעלה)",
    "Long Name (7+ letters)",
    "שם פרטי עם 7 אותיות לפחות",
    "First name with at least 7 letters",
    (norm: string) => countLatinLetters(norm) >= 7,
  ),
  makeConstraint(
    "ends_a",
    "classic",
    "נגמר באות A",
    "Ends with A",
    "השם חייב להסתיים באות A",
    "Name must end with the letter A",
    (norm: string) => lastLowerLatinCode(norm) === 97,
  ),
  makeConstraint(
    "ends_vowel",
    "classic",
    "נגמר באות ניקוד",
    "Ends with a Vowel",
    "השם מסתיים באחת האותיות A, E, I, O או U",
    "Name ends with A, E, I, O, or U",
    (norm: string) => {
      const last = lastLowerLatinCode(norm);
      return last >= 0 && isLowerAsciiVowel(last);
    },
  ),
  makeConstraint(
    "unisex",
    "classic",
    "שם יוניסקס",
    "Unisex Name",
    "שם הנפוץ אצל בנים ובנות בארה״ב",
    "Popular for both boys and girls in the US",
    matchesUsUnisex,
    false,
  ),

  // Spicy (7)
  makeConstraint(
    "ends_consonant",
    "spicy",
    "נגמר בעיצור",
    "Ends with a Consonant",
    "השם מסתיים בעיצור (לא A, E, I, O או U)",
    "Name ends with a consonant (not A, E, I, O, or U)",
    (norm: string) => {
      const last = lastLowerLatinCode(norm);
      return last >= 0 && !isLowerAsciiVowel(last);
    },
  ),
  makeConstraint(
    "no_repeated_letters",
    "spicy",
    "בלי אותיות חוזרות",
    "All Unique Letters",
    "5 אותיות לפחות, וכל אות מופיעה פעם אחת בלבד",
    "At least 5 letters with no repeated letters",
    hasNoRepeatedLatinLetters,
  ),
  makeConstraint(
    "has_double_letter",
    "spicy",
    "אות כפולה ברצף",
    "Double Letter",
    "מכיל שתי אותיות זהות זו אחר זו",
    "Contains two identical letters in a row (e.g. Emma, Aaron)",
    hasDoubleLatinLetter,
  ),
  makeConstraint(
    "no_e_or_a",
    "spicy",
    "בלי A ובלי E",
    "No A or E",
    "שם שלא מכיל את האותיות A או E בכלל",
    "Name contains neither the letter A nor E",
    hasNoLatinEOrA,
  ),
  makeConstraint(
    "contains_rare_letter",
    "spicy",
    "מכיל Q, X, Z או V",
    "Contains Q, X, Z, or V",
    "השם כולל לפחות פעם אחת את האות Q, X, Z או V",
    "Name includes at least one Q, X, Z, or V",
    containsRareLatinLetter,
  ),
  makeConstraint(
    "ends_y",
    "spicy",
    "נגמר באות Y",
    "Ends with Y",
    "השם חייב להסתיים באות Y",
    "Name must end with the letter Y",
    (norm: string) => lastLowerLatinCode(norm) === 121,
  ),
  makeConstraint(
    "starts_rare_letter",
    "spicy",
    "אות פתיחה נדירה",
    "Rare Starting Letter",
    "השם מתחיל באחת האותיות: Q, U, V, X, Y או Z",
    "Name starts with Q, U, V, X, Y, or Z",
    (norm: string) => {
      if (norm.length === 0) return false;
      const first = norm.charCodeAt(0);
      if ((first >= 65 && first <= 90) || (first >= 97 && first <= 122)) {
        return isLowerAsciiRareStart(first | 32);
      }
      const s = latinLettersOnly(norm);
      return s.length > 0 && isLowerAsciiRareStart(s.charCodeAt(0));
    },
  ),
]);

/**
 * All 18 verified Israel constraints per docs/GAME_SPEC.md §4.1:
 * `none` + 10 Classic + 7 Spicy (every constraint matches >= 97 names in NAMES_DB).
 */
export const ROUND_CONSTRAINTS: readonly ConstraintDefinition[] = Object.freeze(
  IL_RAW_CONSTRAINTS.map((raw) => materializeConstraint(raw, "he")),
);

const IL_EN_ROUND_CONSTRAINTS: readonly ConstraintDefinition[] = Object.freeze(
  IL_RAW_CONSTRAINTS.map((raw) => materializeConstraint(raw, "en")),
);

/**
 * All 18 verified US English constraints:
 * `none` + 10 Classic + 7 Spicy (every constraint matches >= 100 names in the SSA dataset).
 */
export const US_ROUND_CONSTRAINTS: readonly ConstraintDefinition[] = Object.freeze(
  US_RAW_CONSTRAINTS.map((raw) => materializeConstraint(raw, "en")),
);

const US_HE_ROUND_CONSTRAINTS: readonly ConstraintDefinition[] = Object.freeze(
  US_RAW_CONSTRAINTS.map((raw) => materializeConstraint(raw, "he")),
);

interface LocalizedConstraintLookup {
  openConstraint: ConstraintDefinition;
  constraints: readonly ConstraintDefinition[];
  byId: ReadonlyMap<ConstraintId, ConstraintDefinition>;
}

interface CountryConstraintPack {
  defaultLocale: UiLocale;
  byLocale: Readonly<Record<UiLocale, LocalizedConstraintLookup>>;
  classicActiveIds: readonly ConstraintId[];
  spicyActiveIds: readonly ConstraintId[];
  allActiveIds: readonly ConstraintId[];
}

function buildLocalizedLookup(
  constraints: readonly ConstraintDefinition[],
): LocalizedConstraintLookup {
  const openConstraint = constraints[0];
  if (!openConstraint) {
    throw new Error("Constraint list must include an open constraint");
  }
  return Object.freeze({
    openConstraint,
    constraints,
    byId: new Map(constraints.map((c) => [c.id, c])),
  });
}

function buildCountryPack(
  defaultLocale: UiLocale,
  heConstraints: readonly ConstraintDefinition[],
  enConstraints: readonly ConstraintDefinition[],
): CountryConstraintPack {
  const defaultConstraints = defaultLocale === "en" ? enConstraints : heConstraints;
  return Object.freeze({
    defaultLocale,
    byLocale: Object.freeze({
      he: buildLocalizedLookup(heConstraints),
      en: buildLocalizedLookup(enConstraints),
    }),
    classicActiveIds: Object.freeze(
      defaultConstraints.filter((c) => c.tier === "classic" && c.id !== "none").map((c) => c.id),
    ),
    spicyActiveIds: Object.freeze(
      defaultConstraints.filter((c) => c.tier === "spicy").map((c) => c.id),
    ),
    allActiveIds: Object.freeze(defaultConstraints.filter((c) => c.id !== "none").map((c) => c.id)),
  });
}

const COUNTRY_PACKS: Readonly<Record<CountryCode, CountryConstraintPack>> = Object.freeze({
  IL: buildCountryPack("he", ROUND_CONSTRAINTS, IL_EN_ROUND_CONSTRAINTS),
  US: buildCountryPack("en", US_HE_ROUND_CONSTRAINTS, US_ROUND_CONSTRAINTS),
});

function getCountryPack(country: CountryCode = DEFAULT_COUNTRY_CODE): CountryConstraintPack {
  return COUNTRY_PACKS[country] ?? COUNTRY_PACKS[DEFAULT_COUNTRY_CODE];
}

function getLocalizedLookup(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  locale?: UiLocale,
): LocalizedConstraintLookup {
  const pack = getCountryPack(country);
  const resolvedLocale = locale ?? pack.defaultLocale;
  return pack.byLocale[resolvedLocale] ?? pack.byLocale[pack.defaultLocale];
}

export function getConstraintsForCountry(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  locale?: UiLocale,
): readonly ConstraintDefinition[] {
  return getLocalizedLookup(country, locale).constraints;
}

export function getClassicActiveConstraintIds(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): readonly ConstraintId[] {
  return getCountryPack(country).classicActiveIds;
}

export function getSpicyActiveConstraintIds(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): readonly ConstraintId[] {
  return getCountryPack(country).spicyActiveIds;
}

export function getAllActiveConstraintIds(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): readonly ConstraintId[] {
  return getCountryPack(country).allActiveIds;
}

export function normalizeCustomConstraintPool(
  pool?: readonly ConstraintId[],
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): ConstraintId[] {
  if (!Array.isArray(pool) || pool.length === 0) return [];
  const activeSet = new Set<ConstraintId>(getAllActiveConstraintIds(country));
  const seen = new Set<ConstraintId>();
  const normalized: ConstraintId[] = [];
  for (const id of pool) {
    if (activeSet.has(id) && !seen.has(id)) {
      seen.add(id);
      normalized.push(id);
    }
  }
  return normalized;
}

export type CountrySwitchPoolReconciliationKind =
  "unchanged" | "all_preserved" | "partial_adjusted" | "fallback_all";

export interface CountrySwitchPoolReconciliation {
  nextPool: ConstraintId[];
  kind: CountrySwitchPoolReconciliationKind;
  keptCount: number;
  droppedCount: number;
  totalNextCount: number;
}

/**
 * Reconciles a room's custom constraint pool when switching between countries:
 * - Full-pool (or empty/unset) selections stay full-pool for `nextCountry`.
 * - Partial custom subsets preserve overlapping rules; if country-specific rules
 *   were dropped, reports `"partial_adjusted"` (or `"fallback_all"` if zero
 *   overlapping rules remain).
 */
export function reconcileCustomConstraintPoolForCountrySwitch(
  previousPool: readonly ConstraintId[] | undefined,
  prevCountry: CountryCode,
  nextCountry: CountryCode,
): CountrySwitchPoolReconciliation {
  const nextAllIds = getAllActiveConstraintIds(nextCountry);
  if (prevCountry === nextCountry) {
    const normalized = normalizeCustomConstraintPool(previousPool, nextCountry);
    return {
      nextPool: normalized,
      kind: "unchanged",
      keptCount: normalized.length,
      droppedCount: 0,
      totalNextCount: nextAllIds.length,
    };
  }

  const prevAllIds = getAllActiveConstraintIds(prevCountry);
  const prevNormalized = normalizeCustomConstraintPool(previousPool, prevCountry);

  if (prevNormalized.length === 0 || prevNormalized.length === prevAllIds.length) {
    return {
      nextPool: [...nextAllIds],
      kind: "all_preserved",
      keptCount: nextAllIds.length,
      droppedCount: 0,
      totalNextCount: nextAllIds.length,
    };
  }

  const remappedPool = normalizeCustomConstraintPool(prevNormalized, nextCountry);
  const droppedCount = prevNormalized.length - remappedPool.length;
  if (remappedPool.length === 0) {
    return {
      nextPool: [...nextAllIds],
      kind: "fallback_all",
      keptCount: 0,
      droppedCount,
      totalNextCount: nextAllIds.length,
    };
  }

  return {
    nextPool: remappedPool,
    kind: droppedCount > 0 ? "partial_adjusted" : "unchanged",
    keptCount: remappedPool.length,
    droppedCount,
    totalNextCount: nextAllIds.length,
  };
}

export function getConstraintById(
  id: ConstraintId,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  locale?: UiLocale,
): ConstraintDefinition {
  const lookup = getLocalizedLookup(country, locale);
  return lookup.byId.get(id) ?? lookup.openConstraint;
}

/**
 * Returns a localized constraint definition for the given `country` and `locale`
 * (defaulting `locale` to `DEFAULT_UI_LOCALE`).
 */
export function getLocalizedConstraint(
  id: ConstraintId,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  locale: UiLocale = DEFAULT_UI_LOCALE,
): ConstraintDefinition {
  return getConstraintById(id, country, locale);
}

export function matchesConstraint(
  name: string,
  constraintId: ConstraintId,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): boolean {
  const norm = getCountryNormalizer(country).normalize(name);
  return getConstraintById(constraintId, country).matcher(norm);
}

function makeValidation(
  validSyntax: boolean,
  matchesConstraintValue: boolean | "deferred",
  level: LiveInputValidation["level"],
  message: string,
  canSubmit: boolean,
): LiveInputValidation {
  return { validSyntax, matchesConstraint: matchesConstraintValue, level, message, canSubmit };
}

/**
 * Validates live user typing during the `input` phase.
 *
 * Strictly checks country-specific syntax (Hebrew for `IL`, Latin/English for `US`)
 * and deterministic constraint rules only: NEVER touches NAMES_DB and NEVER evaluates
 * dictionary-backed constraints (`liveClientCheck === false`, such as `unisex`) so zero spoilers leak.
 *
 * Feedback copy is localized independently via `locale` (defaulting to the country's
 * default locale when omitted for backward compatibility).
 */
export function validateLiveInput(
  rawInput: string,
  constraintId: ConstraintId,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  locale?: UiLocale,
): LiveInputValidation {
  const normalizer = getCountryNormalizer(country);
  const resolvedLocale: UiLocale = locale ?? defaultLocaleForCountry(normalizer.country);
  const constraint = getConstraintById(constraintId, normalizer.country, resolvedLocale);
  const raw = String(rawInput ?? "");
  const isUs = normalizer.country === "US";
  const isEn = resolvedLocale === "en";
  const scriptName = isEn ? (isUs ? "English" : "Hebrew") : isUs ? "באנגלית" : "בעברית";

  const norm = normalizer.normalize(raw);
  const checkTarget = isUs ? raw : norm;

  if (isUs ? !raw.trim() : !norm) {
    return makeValidation(
      false,
      constraint.liveClientCheck ? true : "deferred",
      "neutral",
      isEn
        ? `Enter ${isUs ? "an English" : "a Hebrew"} first name`
        : `הקלידו שם פרטי ${scriptName}`,
      false,
    );
  }

  if (checkTarget.length > normalizer.maxRawLength) {
    return makeValidation(
      false,
      false,
      "error",
      isEn
        ? `Name is too long (max ${normalizer.maxRawLength} characters)`
        : `השם ארוך מדי (עד ${normalizer.maxRawLength} תווים)`,
      false,
    );
  }

  if (normalizer.hasInvalidChars(checkTarget)) {
    return makeValidation(
      false,
      false,
      "error",
      isEn
        ? isUs
          ? "Use English letters only (no numbers or symbols)"
          : "Use Hebrew letters only (no numbers or English)"
        : isUs
          ? "אותיות באנגלית בלבד (ללא מספרים או סמלים)"
          : "אותיות בעברית בלבד (ללא מספרים או אנגלית)",
      false,
    );
  }

  const letters = normalizer.lettersOnly(norm);
  if (letters.length < normalizer.minLetters) {
    return makeValidation(
      false,
      false,
      "neutral",
      isEn
        ? `Enter at least ${normalizer.minLetters} ${scriptName} letters`
        : `הקלידו לפחות ${normalizer.minLetters} אותיות ${scriptName}`,
      false,
    );
  }

  if (isUs && letters.length > normalizer.maxLetters) {
    return makeValidation(
      false,
      false,
      "error",
      isEn
        ? `Name is too long (max ${normalizer.maxLetters} letters)`
        : `השם ארוך מדי (עד ${normalizer.maxLetters} אותיות)`,
      false,
    );
  }

  if (!normalizer.isValid(checkTarget)) {
    return makeValidation(
      false,
      false,
      "error",
      isEn
        ? isUs
          ? "Invalid name format — use English letters only"
          : "Invalid name format — check spaces, hyphens, and quotes"
        : isUs
          ? "פורמט שם לא תקין — אותיות באנגלית בלבד"
          : "פורמט שם לא תקין — בדקו רווחים, מקפים וגרשיים",
      false,
    );
  }

  if (!constraint.liveClientCheck) {
    return makeValidation(
      true,
      "deferred",
      "valid",
      isEn
        ? `${constraint.label} — checked at end of round`
        : `${constraint.label} — נבדק בסיום הסיבוב`,
      true,
    );
  }

  if (constraint.id === "none") {
    return makeValidation(
      true,
      true,
      "valid",
      isEn
        ? `✓ Valid ${scriptName} name — ready to submit`
        : `✓ שם תקין ${scriptName} — אפשר לשלוח`,
      true,
    );
  }

  if (constraint.matcher(norm)) {
    return makeValidation(
      true,
      true,
      "valid",
      isEn ? "✓ Matches round constraint" : "✓ עומד באילוץ הסיבוב",
      true,
    );
  }

  return makeValidation(true, false, "warning", `⚠ ${constraint.description}`, false);
}

function pickFromPool(
  pool: readonly ConstraintId[],
  used: ReadonlySet<ConstraintId>,
  rng: () => number,
): ConstraintId | null {
  const available = pool.filter((id) => !used.has(id));
  if (available.length === 0) return null;
  const idx = Math.floor(rng() * available.length);
  return available[Math.min(idx, available.length - 1)] ?? available[0] ?? null;
}

/**
 * Selects the next constraint for `roundNum` (1-indexed) without repeating
 * constraints already present in `room.usedConstraints` whenever possible,
 * drawing strictly from the active country's constraint pack.
 */
export function selectNextConstraint(
  room: RoomState,
  roundNum: number,
  rng: () => number = Math.random,
  country?: CountryCode,
): ConstraintId {
  const effectiveCountry: CountryCode = country ?? room.settings.country ?? DEFAULT_COUNTRY_CODE;
  const pack = getCountryPack(effectiveCountry);
  const mode = room.settings.constraintMode;
  const used = new Set<ConstraintId>(room.usedConstraints);

  if (mode === "none") {
    return "none";
  }

  if (mode === "classic") {
    if (roundNum <= 1) {
      return "none";
    }
    return (
      pickFromPool(pack.classicActiveIds, used, rng) ??
      pickFromPool(pack.classicActiveIds, new Set(), rng) ??
      "none"
    );
  }

  if (mode === "spicy") {
    const preferSpicy = rng() < 0.7;
    const primary = preferSpicy ? pack.spicyActiveIds : pack.classicActiveIds;
    const secondary = preferSpicy ? pack.classicActiveIds : pack.spicyActiveIds;

    return (
      pickFromPool(primary, used, rng) ??
      pickFromPool(secondary, used, rng) ??
      pickFromPool(pack.allActiveIds, new Set(), rng) ??
      "none"
    );
  }

  // mode === "custom"
  const byId = pack.byLocale[pack.defaultLocale].byId;
  const rawPool = room.settings.customConstraintPool;
  const validPool: ConstraintId[] = [];
  if (Array.isArray(rawPool) && rawPool.length > 0) {
    const seen = new Set<ConstraintId>();
    for (const id of rawPool) {
      if (id !== "none" && byId.has(id) && !seen.has(id)) {
        seen.add(id);
        validPool.push(id);
      }
    }
  }

  const customId = room.settings.customConstraintId;
  if (roundNum <= 1 && customId !== "none" && byId.has(customId)) {
    return customId;
  }

  if (validPool.length > 0) {
    return (
      pickFromPool(validPool, used, rng) ??
      pickFromPool(validPool, new Set(), rng) ??
      validPool[0] ??
      "none"
    );
  }

  return (
    pickFromPool(pack.allActiveIds, used, rng) ??
    pickFromPool(pack.allActiveIds, new Set(), rng) ??
    "none"
  );
}
