/**
 * Verified 18 round constraints, live client input hints (spoiler-free),
 * and non-repeating constraint selection across game modes.
 */

import { UNISEX_NAMES } from "@/data/namesMeta";
import {
  type ConstraintDefinition,
  type ConstraintId,
  type CountryCode,
  DEFAULT_COUNTRY_CODE,
  type LiveInputValidation,
  type RoomState,
} from "@/types";
import {
  getCountryNormalizer,
  getFuzzyHebrewNameVariants,
  getHebrewNameVariants,
  lettersOnly,
  normalizeHebrewName,
  unifyFinalLetters,
} from "./normalize";

/**
 * Final-letter-unified index of the 333 CBS-verified unisex Israeli names.
 * Used exclusively by the `unisex` matcher during server-side scoring
 * and bot selection (never invoked by `validateLiveInput`).
 */
const UNISEX_FUZZY_SET: ReadonlySet<string> = new Set<string>(
  Array.from(UNISEX_NAMES, (name) => unifyFinalLetters(normalizeHebrewName(name))),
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

function matchesUnisex(norm: string): boolean {
  return getFuzzyHebrewNameVariants(norm).some((variant) => UNISEX_FUZZY_SET.has(variant));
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

const OPEN_CONSTRAINT: ConstraintDefinition = {
  id: "none",
  tier: "classic",
  label: "ללא הגבלה",
  description: "כל שם פרטי ישראלי תקף",
  liveClientCheck: true,
  matcher: () => true,
};

/**
 * All 18 verified constraints per docs/GAME_SPEC.md §4.1:
 * `none` + 10 Classic + 7 Spicy (every constraint matches >= 97 names in NAMES_DB).
 */
export const ROUND_CONSTRAINTS: readonly ConstraintDefinition[] = Object.freeze([
  // 0. Open / Warm-up
  OPEN_CONSTRAINT,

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
    matcher: matchesUnisex,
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

const CONSTRAINT_BY_ID: ReadonlyMap<ConstraintId, ConstraintDefinition> = new Map(
  ROUND_CONSTRAINTS.map((c) => [c.id, c]),
);

export const CLASSIC_ACTIVE_CONSTRAINT_IDS: readonly ConstraintId[] = Object.freeze(
  ROUND_CONSTRAINTS.filter((c) => c.tier === "classic" && c.id !== "none").map((c) => c.id),
);

export const SPICY_ACTIVE_CONSTRAINT_IDS: readonly ConstraintId[] = Object.freeze(
  ROUND_CONSTRAINTS.filter((c) => c.tier === "spicy").map((c) => c.id),
);

export const ALL_ACTIVE_CONSTRAINT_IDS: readonly ConstraintId[] = Object.freeze(
  ROUND_CONSTRAINTS.filter((c) => c.id !== "none").map((c) => c.id),
);

const CLASSIC_ACTIVE_IDS = CLASSIC_ACTIVE_CONSTRAINT_IDS;
const SPICY_ACTIVE_IDS = SPICY_ACTIVE_CONSTRAINT_IDS;
const ALL_ACTIVE_IDS = ALL_ACTIVE_CONSTRAINT_IDS;

export function getConstraintById(id: ConstraintId): ConstraintDefinition {
  return CONSTRAINT_BY_ID.get(id) ?? OPEN_CONSTRAINT;
}

export function matchesConstraint(
  name: string,
  constraintId: ConstraintId,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): boolean {
  const norm = getCountryNormalizer(country).normalize(name);
  return getConstraintById(constraintId).matcher(norm);
}

/**
 * Validates live user typing during the `input` phase.
 *
 * Strictly checks country-specific syntax and deterministic constraint rules only:
 * NEVER touches NAMES_DB and NEVER evaluates dictionary-backed constraints
 * (`liveClientCheck === false`, such as `unisex`) so zero spoilers leak.
 */
export function validateLiveInput(
  rawInput: string,
  constraintId: ConstraintId,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): LiveInputValidation {
  const constraint = getConstraintById(constraintId);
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
 * constraints already present in `room.usedConstraints` whenever possible.
 */
export function selectNextConstraint(
  room: RoomState,
  roundNum: number,
  rng: () => number = Math.random,
): ConstraintId {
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
      pickFromPool(CLASSIC_ACTIVE_IDS, used, rng) ??
      pickFromPool(CLASSIC_ACTIVE_IDS, new Set(), rng) ??
      "none"
    );
  }

  if (mode === "spicy") {
    const preferSpicy = rng() < 0.7;
    const primary = preferSpicy ? SPICY_ACTIVE_IDS : CLASSIC_ACTIVE_IDS;
    const secondary = preferSpicy ? CLASSIC_ACTIVE_IDS : SPICY_ACTIVE_IDS;

    return (
      pickFromPool(primary, used, rng) ??
      pickFromPool(secondary, used, rng) ??
      pickFromPool(ALL_ACTIVE_IDS, new Set(), rng) ??
      "none"
    );
  }

  // mode === "custom"
  const rawPool = room.settings.customConstraintPool;
  const validPool: ConstraintId[] = [];
  if (Array.isArray(rawPool) && rawPool.length > 0) {
    const seen = new Set<ConstraintId>();
    for (const id of rawPool) {
      if (id !== "none" && CONSTRAINT_BY_ID.has(id) && !seen.has(id)) {
        seen.add(id);
        validPool.push(id);
      }
    }
  }

  const customId = room.settings.customConstraintId;
  if (roundNum <= 1 && customId !== "none" && CONSTRAINT_BY_ID.has(customId)) {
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
    pickFromPool(ALL_ACTIVE_IDS, used, rng) ??
    pickFromPool(ALL_ACTIVE_IDS, new Set(), rng) ??
    "none"
  );
}
