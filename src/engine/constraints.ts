/**
 * Country-partitioned round constraints (18 IL Hebrew + 18 US English),
 * live client input hints (spoiler-free), and non-repeating constraint
 * selection across game modes.
 */

import { UNISEX_NAMES, USA_UNISEX_NAMES } from "@/data/namesMeta";
import {
  type ConstraintDefinition,
  type ConstraintId,
  type CountryCode,
  DEFAULT_COUNTRY_CODE,
  type LiveInputValidation,
  type RoomState,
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

function hasNoRepeatedLetters(norm: string): boolean {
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
      if ((mask & bit) !== 0) return false;
      mask |= bit;
      letterCount += 1;
    } else if (!isSeparatorCode(code)) {
      const s = unifyFinalLetters(lettersOnly(norm));
      return s.length >= 4 && new Set(s).size === s.length;
    }
  }
  return letterCount >= 4;
}

function hasRepeatedLetter(norm: string): boolean {
  let mask = 0;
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
      if ((mask & bit) !== 0) return true;
      mask |= bit;
    } else if (!isSeparatorCode(code)) {
      const s = unifyFinalLetters(lettersOnly(norm));
      return s.length >= 2 && new Set(s).size < s.length;
    }
  }
  return false;
}

const IL_OPEN_CONSTRAINT: ConstraintDefinition = {
  id: "none",
  tier: "classic",
  label: "ללא הגבלה",
  description: "כל שם פרטי ישראלי תקף",
  liveClientCheck: true,
  matcher: () => true,
};

const US_OPEN_CONSTRAINT: ConstraintDefinition = {
  id: "none",
  tier: "classic",
  label: "No Restriction",
  description: "Any valid US first name",
  liveClientCheck: true,
  matcher: () => true,
};

/**
 * All 18 verified Israel constraints per docs/GAME_SPEC.md §4.1:
 * `none` + 10 Classic + 7 Spicy (every constraint matches >= 97 names in NAMES_DB).
 */
export const ROUND_CONSTRAINTS: readonly ConstraintDefinition[] = Object.freeze([
  // 0. Open / Warm-up
  IL_OPEN_CONSTRAINT,

  // Classic (10)
  {
    id: "starts_alef",
    tier: "classic",
    label: "מתחיל באות א׳",
    description: "השם חייב להתחיל באות א",
    liveClientCheck: true,
    matcher: (norm: string) => norm.startsWith("א"),
  },
  {
    id: "starts_yod",
    tier: "classic",
    label: "מתחיל באות י׳",
    description: "השם חייב להתחיל באות י",
    liveClientCheck: true,
    matcher: (norm: string) => norm.startsWith("י"),
  },
  {
    id: "starts_shin",
    tier: "classic",
    label: "מתחיל באות ש׳",
    description: "השם חייב להתחיל באות ש",
    liveClientCheck: true,
    matcher: (norm: string) => norm.startsWith("ש"),
  },
  {
    id: "starts_mem",
    tier: "classic",
    label: "מתחיל באות מ׳",
    description: "השם חייב להתחיל באות מ",
    liveClientCheck: true,
    matcher: (norm: string) => norm.startsWith("מ"),
  },
  {
    id: "starts_ayin",
    tier: "classic",
    label: "מתחיל באות ע׳",
    description: "השם חייב להתחיל באות ע",
    liveClientCheck: true,
    matcher: (norm: string) => norm.startsWith("ע"),
  },
  {
    id: "short_3",
    tier: "classic",
    label: "שם קצר (עד 3 אותיות)",
    description: "שם פרטי באורך של 2 עד 3 אותיות",
    liveClientCheck: true,
    matcher: (norm: string) => {
      const len = countLetters(norm);
      return len >= 2 && len <= 3;
    },
  },
  {
    id: "long_5",
    tier: "classic",
    label: "שם ארוך (5 אותיות ומעלה)",
    description: "שם פרטי עם 5 אותיות עבריות לפחות",
    liveClientCheck: true,
    matcher: (norm: string) => countLetters(norm) >= 5,
  },
  {
    id: "ends_he",
    tier: "classic",
    label: "נגמר באות ה׳",
    description: "השם חייב להסתיים באות ה",
    liveClientCheck: true,
    matcher: (norm: string) => norm.endsWith("ה"),
  },
  {
    id: "ends_vowel",
    tier: "classic",
    label: "נגמר באם קריאה",
    description: "השם מסתיים באחת האותיות א / ה / ו / י",
    liveClientCheck: true,
    matcher: (norm: string) => /[אהוי]$/.test(norm),
  },
  {
    id: "unisex",
    tier: "classic",
    label: "שם יוניסקס",
    description: "שם הנפוץ אצל בנים ובנות כאחד",
    liveClientCheck: false,
    matcher: matchesIlUnisex,
  },

  // Spicy (7)
  {
    id: "ends_final_letter",
    tier: "spicy",
    label: "אות סופית בסוף",
    description: "השם מסתיים באות סופית (ך / ם / ן / ף / ץ)",
    liveClientCheck: true,
    matcher: (norm: string) => /[ךםןףץ]$/.test(norm),
  },
  {
    id: "no_repeated_letters",
    tier: "spicy",
    label: "בלי אותיות חוזרות",
    description: "4 אותיות לפחות, וכל אות מופיעה פעם אחת בלבד",
    liveClientCheck: true,
    matcher: hasNoRepeatedLetters,
  },
  {
    id: "has_repeated_letter",
    tier: "spicy",
    label: "אות שחוזרת פעמיים",
    description: "לפחות אות אחת בשם מופיעה פעמיים או יותר (למשל: דוד, מרים)",
    liveClientCheck: true,
    matcher: hasRepeatedLetter,
  },
  {
    id: "no_yod_vav",
    tier: "spicy",
    label: "בלי י׳ ובלי ו׳",
    description: "שם שלא מכיל את האותיות י או ו בכלל",
    liveClientCheck: true,
    matcher: (norm: string) => norm.length > 0 && !/[יו]/.test(norm),
  },
  {
    id: "contains_het_or_tet",
    tier: "spicy",
    label: "מכיל ח׳ או ט׳",
    description: "השם כולל לפחות פעם אחת את האות ח או ט",
    liveClientCheck: true,
    matcher: (norm: string) => /[חט]/.test(norm),
  },
  {
    id: "contains_el_or_yah",
    tier: "spicy",
    label: 'מכיל "אל" או "יה"',
    description: 'שם הכולל את הצירוף "אל" או "יה" (למשל: דניאל, הודיה)',
    liveClientCheck: true,
    matcher: (norm: string) => norm.includes("אל") || norm.includes("יה"),
  },
  {
    id: "starts_rare_letter",
    tier: "spicy",
    label: "אות פתיחה נדירה",
    description: "השם מתחיל באחת האותיות: ה / ו / ז / ט / כ / ק",
    liveClientCheck: true,
    matcher: (norm: string) => /^[הוזטכק]/.test(norm),
  },
]);

/**
 * All 18 verified US English constraints:
 * `none` + 10 Classic + 7 Spicy (every constraint matches >= 100 names in the SSA dataset).
 */
export const US_ROUND_CONSTRAINTS: readonly ConstraintDefinition[] = Object.freeze([
  // 0. Open / Warm-up
  US_OPEN_CONSTRAINT,

  // Classic (10)
  {
    id: "starts_a",
    tier: "classic",
    label: "Starts with A",
    description: "Name must start with the letter A",
    liveClientCheck: true,
    matcher: (norm: string) => latinLettersOnly(norm).startsWith("a"),
  },
  {
    id: "starts_j",
    tier: "classic",
    label: "Starts with J",
    description: "Name must start with the letter J",
    liveClientCheck: true,
    matcher: (norm: string) => latinLettersOnly(norm).startsWith("j"),
  },
  {
    id: "starts_m",
    tier: "classic",
    label: "Starts with M",
    description: "Name must start with the letter M",
    liveClientCheck: true,
    matcher: (norm: string) => latinLettersOnly(norm).startsWith("m"),
  },
  {
    id: "starts_s",
    tier: "classic",
    label: "Starts with S",
    description: "Name must start with the letter S",
    liveClientCheck: true,
    matcher: (norm: string) => latinLettersOnly(norm).startsWith("s"),
  },
  {
    id: "starts_c",
    tier: "classic",
    label: "Starts with C",
    description: "Name must start with the letter C",
    liveClientCheck: true,
    matcher: (norm: string) => latinLettersOnly(norm).startsWith("c"),
  },
  {
    id: "short_4",
    tier: "classic",
    label: "Short Name (2–4 letters)",
    description: "First name with 2 to 4 letters",
    liveClientCheck: true,
    matcher: (norm: string) => {
      const len = latinLettersOnly(norm).length;
      return len >= 2 && len <= 4;
    },
  },
  {
    id: "long_7",
    tier: "classic",
    label: "Long Name (7+ letters)",
    description: "First name with at least 7 letters",
    liveClientCheck: true,
    matcher: (norm: string) => latinLettersOnly(norm).length >= 7,
  },
  {
    id: "ends_a",
    tier: "classic",
    label: "Ends with A",
    description: "Name must end with the letter A",
    liveClientCheck: true,
    matcher: (norm: string) => latinLettersOnly(norm).endsWith("a"),
  },
  {
    id: "ends_vowel",
    tier: "classic",
    label: "Ends with a Vowel",
    description: "Name ends with A, E, I, O, or U",
    liveClientCheck: true,
    matcher: (norm: string) => /[aeiou]$/.test(latinLettersOnly(norm)),
  },
  {
    id: "unisex",
    tier: "classic",
    label: "Unisex Name",
    description: "Popular for both boys and girls in the US",
    liveClientCheck: false,
    matcher: matchesUsUnisex,
  },

  // Spicy (7)
  {
    id: "ends_consonant",
    tier: "spicy",
    label: "Ends with a Consonant",
    description: "Name ends with a consonant (not A, E, I, O, or U)",
    liveClientCheck: true,
    matcher: (norm: string) => {
      const s = latinLettersOnly(norm);
      return s.length > 0 && /[^aeiou]$/.test(s);
    },
  },
  {
    id: "no_repeated_letters",
    tier: "spicy",
    label: "All Unique Letters",
    description: "At least 5 letters with no repeated letters",
    liveClientCheck: true,
    matcher: (norm: string) => {
      const s = latinLettersOnly(norm);
      return s.length >= 5 && new Set(s).size === s.length;
    },
  },
  {
    id: "has_double_letter",
    tier: "spicy",
    label: "Double Letter",
    description: "Contains two identical letters in a row (e.g. Emma, Aaron)",
    liveClientCheck: true,
    matcher: (norm: string) => /([a-z])\1/.test(latinLettersOnly(norm)),
  },
  {
    id: "no_e_or_a",
    tier: "spicy",
    label: "No A or E",
    description: "Name contains neither the letter A nor E",
    liveClientCheck: true,
    matcher: (norm: string) => {
      const s = latinLettersOnly(norm);
      return s.length > 0 && !/[ae]/.test(s);
    },
  },
  {
    id: "contains_rare_letter",
    tier: "spicy",
    label: "Contains Q, X, Z, or V",
    description: "Name includes at least one Q, X, Z, or V",
    liveClientCheck: true,
    matcher: (norm: string) => /[qxzv]/.test(latinLettersOnly(norm)),
  },
  {
    id: "ends_y",
    tier: "spicy",
    label: "Ends with Y",
    description: "Name must end with the letter Y",
    liveClientCheck: true,
    matcher: (norm: string) => latinLettersOnly(norm).endsWith("y"),
  },
  {
    id: "starts_rare_letter",
    tier: "spicy",
    label: "Rare Starting Letter",
    description: "Name starts with Q, U, V, X, Y, or Z",
    liveClientCheck: true,
    matcher: (norm: string) => /^[quvxyz]/.test(latinLettersOnly(norm)),
  },
]);

export const CONSTRAINTS_BY_COUNTRY: Readonly<
  Record<CountryCode, readonly ConstraintDefinition[]>
> = Object.freeze({
  IL: ROUND_CONSTRAINTS,
  US: US_ROUND_CONSTRAINTS,
});

interface CountryConstraintPack {
  openConstraint: ConstraintDefinition;
  constraints: readonly ConstraintDefinition[];
  byId: ReadonlyMap<ConstraintId, ConstraintDefinition>;
  classicActiveIds: readonly ConstraintId[];
  spicyActiveIds: readonly ConstraintId[];
  allActiveIds: readonly ConstraintId[];
}

function buildCountryPack(
  constraints: readonly ConstraintDefinition[],
  openConstraint: ConstraintDefinition,
): CountryConstraintPack {
  return {
    openConstraint,
    constraints,
    byId: new Map(constraints.map((c) => [c.id, c])),
    classicActiveIds: Object.freeze(
      constraints.filter((c) => c.tier === "classic" && c.id !== "none").map((c) => c.id),
    ),
    spicyActiveIds: Object.freeze(constraints.filter((c) => c.tier === "spicy").map((c) => c.id)),
    allActiveIds: Object.freeze(constraints.filter((c) => c.id !== "none").map((c) => c.id)),
  };
}

const COUNTRY_PACKS: Readonly<Record<CountryCode, CountryConstraintPack>> = Object.freeze({
  IL: buildCountryPack(ROUND_CONSTRAINTS, IL_OPEN_CONSTRAINT),
  US: buildCountryPack(US_ROUND_CONSTRAINTS, US_OPEN_CONSTRAINT),
});

function getCountryPack(country: CountryCode = DEFAULT_COUNTRY_CODE): CountryConstraintPack {
  return COUNTRY_PACKS[country] ?? COUNTRY_PACKS[DEFAULT_COUNTRY_CODE];
}

export const CLASSIC_ACTIVE_CONSTRAINT_IDS: readonly ConstraintId[] =
  COUNTRY_PACKS.IL.classicActiveIds;

export const SPICY_ACTIVE_CONSTRAINT_IDS: readonly ConstraintId[] = COUNTRY_PACKS.IL.spicyActiveIds;

export const ALL_ACTIVE_CONSTRAINT_IDS: readonly ConstraintId[] = COUNTRY_PACKS.IL.allActiveIds;

export function getConstraintsForCountry(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): readonly ConstraintDefinition[] {
  return getCountryPack(country).constraints;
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

export function getConstraintById(
  id: ConstraintId,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): ConstraintDefinition {
  const pack = getCountryPack(country);
  return pack.byId.get(id) ?? pack.openConstraint;
}

export function matchesConstraint(
  name: string,
  constraintId: ConstraintId,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): boolean {
  const norm = getCountryNormalizer(country).normalize(name);
  return getConstraintById(constraintId, country).matcher(norm);
}

/**
 * Validates live user typing during the `input` phase.
 *
 * Strictly checks country-specific syntax (Hebrew for `IL`, Latin/English for `US`)
 * and deterministic constraint rules only: NEVER touches NAMES_DB and NEVER evaluates
 * dictionary-backed constraints (`liveClientCheck === false`, such as `unisex`) so zero spoilers leak.
 */
export function validateLiveInput(
  rawInput: string,
  constraintId: ConstraintId,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): LiveInputValidation {
  const constraint = getConstraintById(constraintId, country);
  const normalizer = getCountryNormalizer(country);
  const raw = String(rawInput ?? "");
  const isUs = normalizer.country === "US";

  if (isUs) {
    if (!raw.trim()) {
      return {
        validSyntax: false,
        matchesConstraint: constraint.liveClientCheck ? true : "deferred",
        level: "neutral",
        message: "Enter an English first name",
        canSubmit: false,
      };
    }

    if (raw.length > normalizer.maxRawLength) {
      return {
        validSyntax: false,
        matchesConstraint: false,
        level: "error",
        message: `Name is too long (max ${normalizer.maxRawLength} characters)`,
        canSubmit: false,
      };
    }

    if (normalizer.hasInvalidChars(raw)) {
      return {
        validSyntax: false,
        matchesConstraint: false,
        level: "error",
        message: "Use English letters only (no numbers or symbols)",
        canSubmit: false,
      };
    }

    const norm = normalizer.normalize(raw);
    const letters = normalizer.lettersOnly(norm);

    if (letters.length < normalizer.minLetters) {
      return {
        validSyntax: false,
        matchesConstraint: false,
        level: "neutral",
        message: `Enter at least ${normalizer.minLetters} English letters`,
        canSubmit: false,
      };
    }

    if (letters.length > normalizer.maxLetters) {
      return {
        validSyntax: false,
        matchesConstraint: false,
        level: "error",
        message: `Name is too long (max ${normalizer.maxLetters} letters)`,
        canSubmit: false,
      };
    }

    if (!normalizer.isValid(raw)) {
      return {
        validSyntax: false,
        matchesConstraint: false,
        level: "error",
        message: "Invalid name format — use English letters only",
        canSubmit: false,
      };
    }

    if (!constraint.liveClientCheck) {
      return {
        validSyntax: true,
        matchesConstraint: "deferred",
        level: "valid",
        message: `${constraint.label} — checked at end of round`,
        canSubmit: true,
      };
    }

    if (constraint.id === "none") {
      return {
        validSyntax: true,
        matchesConstraint: true,
        level: "valid",
        message: "✓ Valid English name — ready to submit",
        canSubmit: true,
      };
    }

    if (constraint.matcher(norm)) {
      return {
        validSyntax: true,
        matchesConstraint: true,
        level: "valid",
        message: "✓ Matches round constraint",
        canSubmit: true,
      };
    }

    return {
      validSyntax: true,
      matchesConstraint: false,
      level: "warning",
      message: `⚠ ${constraint.description}`,
      canSubmit: false,
    };
  }

  const norm = normalizer.normalize(raw);

  if (!norm) {
    return {
      validSyntax: false,
      matchesConstraint: constraint.liveClientCheck ? true : "deferred",
      level: "neutral",
      message: "הקלידו שם פרטי בעברית",
      canSubmit: false,
    };
  }

  if (norm.length > normalizer.maxRawLength) {
    return {
      validSyntax: false,
      matchesConstraint: false,
      level: "error",
      message: `השם ארוך מדי (עד ${normalizer.maxRawLength} תווים)`,
      canSubmit: false,
    };
  }

  if (normalizer.hasInvalidChars(norm)) {
    return {
      validSyntax: false,
      matchesConstraint: false,
      level: "error",
      message: "אותיות בעברית בלבד (ללא מספרים או אנגלית)",
      canSubmit: false,
    };
  }

  const letters = normalizer.lettersOnly(norm);
  if (letters.length < normalizer.minLetters) {
    return {
      validSyntax: false,
      matchesConstraint: false,
      level: "neutral",
      message: `הקלידו לפחות ${normalizer.minLetters} אותיות בעברית`,
      canSubmit: false,
    };
  }

  if (!normalizer.isValid(norm)) {
    return {
      validSyntax: false,
      matchesConstraint: false,
      level: "error",
      message: "פורמט שם לא תקין — בדקו רווחים, מקפים וגרשיים",
      canSubmit: false,
    };
  }

  if (!constraint.liveClientCheck) {
    return {
      validSyntax: true,
      matchesConstraint: "deferred",
      level: "valid",
      message: `${constraint.label} — נבדק בסיום הסיבוב`,
      canSubmit: true,
    };
  }

  if (constraint.id === "none") {
    return {
      validSyntax: true,
      matchesConstraint: true,
      level: "valid",
      message: "✓ שם תקין בעברית — אפשר לשלוח",
      canSubmit: true,
    };
  }

  if (constraint.matcher(norm)) {
    return {
      validSyntax: true,
      matchesConstraint: true,
      level: "valid",
      message: "✓ עומד באילוץ הסיבוב",
      canSubmit: true,
    };
  }

  return {
    validSyntax: true,
    matchesConstraint: false,
    level: "warning",
    message: `⚠ ${constraint.description}`,
    canSubmit: false,
  };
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
  const rawPool = room.settings.customConstraintPool;
  const validPool: ConstraintId[] = [];
  if (Array.isArray(rawPool) && rawPool.length > 0) {
    const seen = new Set<ConstraintId>();
    for (const id of rawPool) {
      if (id !== "none" && pack.byId.has(id) && !seen.has(id)) {
        seen.add(id);
        validPool.push(id);
      }
    }
  }

  const customId = room.settings.customConstraintId;
  if (roundNum <= 1 && customId !== "none" && pack.byId.has(customId)) {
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
