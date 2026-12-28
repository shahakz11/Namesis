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

interface LocalizedConstraintText {
  readonly labels: Readonly<Record<UiLocale, string>>;
  readonly descriptions: Readonly<Record<UiLocale, string>>;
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
  text: LocalizedConstraintText,
  liveClientCheck: boolean,
  matcher: (normalizedName: string) => boolean,
): RawConstraintDefinition {
  return Object.freeze({
    id,
    tier,
    labels: Object.freeze(text.labels),
    descriptions: Object.freeze(text.descriptions),
    liveClientCheck,
    matcher,
  });
}

const IL_RAW_CONSTRAINTS: readonly RawConstraintDefinition[] = Object.freeze([
  // 0. Open / Warm-up
  makeConstraint(
    "none",
    "classic",
    {
      labels: { he: "ללא הגבלה", en: "No Restriction" },
      descriptions: { he: "כל שם פרטי ישראלי תקף", en: "Any valid Israeli first name" },
    },
    true,
    () => true,
  ),

  // Classic (10)
  makeConstraint(
    "starts_alef",
    "classic",
    {
      labels: { he: "מתחיל באות א׳", en: "Starts with Alef" },
      descriptions: {
        he: "השם חייב להתחיל באות א",
        en: "Name must start with the Hebrew letter Alef",
      },
    },
    true,
    (norm: string) => norm.startsWith("א"),
  ),
  makeConstraint(
    "starts_yod",
    "classic",
    {
      labels: { he: "מתחיל באות י׳", en: "Starts with Yod" },
      descriptions: {
        he: "השם חייב להתחיל באות י",
        en: "Name must start with the Hebrew letter Yod",
      },
    },
    true,
    (norm: string) => norm.startsWith("י"),
  ),
  makeConstraint(
    "starts_shin",
    "classic",
    {
      labels: { he: "מתחיל באות ש׳", en: "Starts with Shin" },
      descriptions: {
        he: "השם חייב להתחיל באות ש",
        en: "Name must start with the Hebrew letter Shin",
      },
    },
    true,
    (norm: string) => norm.startsWith("ש"),
  ),
  makeConstraint(
    "starts_mem",
    "classic",
    {
      labels: { he: "מתחיל באות מ׳", en: "Starts with Mem" },
      descriptions: {
        he: "השם חייב להתחיל באות מ",
        en: "Name must start with the Hebrew letter Mem",
      },
    },
    true,
    (norm: string) => norm.startsWith("מ"),
  ),
  makeConstraint(
    "starts_ayin",
    "classic",
    {
      labels: { he: "מתחיל באות ע׳", en: "Starts with Ayin" },
      descriptions: {
        he: "השם חייב להתחיל באות ע",
        en: "Name must start with the Hebrew letter Ayin",
      },
    },
    true,
    (norm: string) => norm.startsWith("ע"),
  ),
  makeConstraint(
    "short_3",
    "classic",
    {
      labels: { he: "שם קצר (עד 3 אותיות)", en: "Short Name (2–3 letters)" },
      descriptions: {
        he: "שם פרטי באורך של 2 עד 3 אותיות",
        en: "First name with 2 to 3 Hebrew letters",
      },
    },
    true,
    (norm: string) => {
      const len = countLetters(norm);
      return len >= 2 && len <= 3;
    },
  ),
  makeConstraint(
    "long_5",
    "classic",
    {
      labels: { he: "שם ארוך (5 אותיות ומעלה)", en: "Long Name (5+ letters)" },
      descriptions: {
        he: "שם פרטי עם 5 אותיות עבריות לפחות",
        en: "First name with at least 5 Hebrew letters",
      },
    },
    true,
    (norm: string) => countLetters(norm) >= 5,
  ),
  makeConstraint(
    "ends_he",
    "classic",
    {
      labels: { he: "נגמר באות ה׳", en: "Ends with He" },
      descriptions: {
        he: "השם חייב להסתיים באות ה",
        en: "Name must end with the Hebrew letter He",
      },
    },
    true,
    (norm: string) => norm.endsWith("ה"),
  ),
  makeConstraint(
    "ends_vowel",
    "classic",
    {
      labels: { he: "נגמר באם קריאה", en: "Ends with a Vowel Letter" },
      descriptions: {
        he: "השם מסתיים באחת האותיות א / ה / ו / י",
        en: "Name ends with Alef, He, Vav, or Yod",
      },
    },
    true,
    (norm: string) => /[אהוי]$/.test(norm),
  ),
  makeConstraint(
    "unisex",
    "classic",
    {
      labels: { he: "שם יוניסקס", en: "Unisex Name" },
      descriptions: {
        he: "שם הנפוץ אצל בנים ובנות כאחד",
        en: "Popular for both boys and girls in Israel",
      },
    },
    false,
    matchesIlUnisex,
  ),

  // Spicy (7)
  makeConstraint(
    "ends_final_letter",
    "spicy",
    {
      labels: { he: "אות סופית בסוף", en: "Ends with a Final Letter" },
      descriptions: {
        he: "השם מסתיים באות סופית (ך / ם / ן / ף / ץ)",
        en: "Name ends with a Hebrew final letter (Kaf, Mem, Nun, Pe, or Tsadi sofit)",
      },
    },
    true,
    (norm: string) => /[ךםןףץ]$/.test(norm),
  ),
  makeConstraint(
    "no_repeated_letters",
    "spicy",
    {
      labels: { he: "בלי אותיות חוזרות", en: "All Unique Letters" },
      descriptions: {
        he: "4 אותיות לפחות, וכל אות מופיעה פעם אחת בלבד",
        en: "At least 4 letters with no repeated letters",
      },
    },
    true,
    hasNoRepeatedLetters,
  ),
  makeConstraint(
    "has_repeated_letter",
    "spicy",
    {
      labels: { he: "אות שחוזרת פעמיים", en: "Repeated Letter" },
      descriptions: {
        he: "לפחות אות אחת בשם מופיעה פעמיים או יותר (למשל: דוד, מרים)",
        en: "At least one letter appears twice or more",
      },
    },
    true,
    hasRepeatedLetter,
  ),
  makeConstraint(
    "no_yod_vav",
    "spicy",
    {
      labels: { he: "בלי י׳ ובלי ו׳", en: "No Yod or Vav" },
      descriptions: {
        he: "שם שלא מכיל את האותיות י או ו בכלל",
        en: "Name contains neither Yod nor Vav",
      },
    },
    true,
    (norm: string) => norm.length > 0 && !/[יו]/.test(norm),
  ),
  makeConstraint(
    "contains_het_or_tet",
    "spicy",
    {
      labels: { he: "מכיל ח׳ או ט׳", en: "Contains Chet or Tet" },
      descriptions: {
        he: "השם כולל לפחות פעם אחת את האות ח או ט",
        en: "Name includes at least one Chet or Tet",
      },
    },
    true,
    (norm: string) => /[חט]/.test(norm),
  ),
  makeConstraint(
    "contains_el_or_yah",
    "spicy",
    {
      labels: { he: 'מכיל "אל" או "יה"', en: 'Contains "El" or "Yah"' },
      descriptions: {
        he: 'שם הכולל את הצירוף "אל" או "יה" (למשל: דניאל, הודיה)',
        en: 'Name includes the Hebrew "El" or "Yah" combination',
      },
    },
    true,
    (norm: string) => norm.includes("אל") || norm.includes("יה"),
  ),
  makeConstraint(
    "starts_rare_letter",
    "spicy",
    {
      labels: { he: "אות פתיחה נדירה", en: "Rare Starting Letter" },
      descriptions: {
        he: "השם מתחיל באחת האותיות: ה / ו / ז / ט / כ / ק",
        en: "Name starts with He, Vav, Zayin, Tet, Kaf, or Qof",
      },
    },
    true,
    (norm: string) => /^[הוזטכק]/.test(norm),
  ),
]);

const US_RAW_CONSTRAINTS: readonly RawConstraintDefinition[] = Object.freeze([
  // 0. Open / Warm-up
  makeConstraint(
    "none",
    "classic",
    {
      labels: { he: "ללא הגבלה", en: "No Restriction" },
      descriptions: { he: "כל שם פרטי אמריקאי תקף", en: "Any valid US first name" },
    },
    true,
    () => true,
  ),

  // Classic (10)
  makeConstraint(
    "starts_a",
    "classic",
    {
      labels: { he: "מתחיל באות A", en: "Starts with A" },
      descriptions: { he: "השם חייב להתחיל באות A", en: "Name must start with the letter A" },
    },
    true,
    (norm: string) => latinLettersOnly(norm).startsWith("a"),
  ),
  makeConstraint(
    "starts_j",
    "classic",
    {
      labels: { he: "מתחיל באות J", en: "Starts with J" },
      descriptions: { he: "השם חייב להתחיל באות J", en: "Name must start with the letter J" },
    },
    true,
    (norm: string) => latinLettersOnly(norm).startsWith("j"),
  ),
  makeConstraint(
    "starts_m",
    "classic",
    {
      labels: { he: "מתחיל באות M", en: "Starts with M" },
      descriptions: { he: "השם חייב להתחיל באות M", en: "Name must start with the letter M" },
    },
    true,
    (norm: string) => latinLettersOnly(norm).startsWith("m"),
  ),
  makeConstraint(
    "starts_s",
    "classic",
    {
      labels: { he: "מתחיל באות S", en: "Starts with S" },
      descriptions: { he: "השם חייב להתחיל באות S", en: "Name must start with the letter S" },
    },
    true,
    (norm: string) => latinLettersOnly(norm).startsWith("s"),
  ),
  makeConstraint(
    "starts_c",
    "classic",
    {
      labels: { he: "מתחיל באות C", en: "Starts with C" },
      descriptions: { he: "השם חייב להתחיל באות C", en: "Name must start with the letter C" },
    },
    true,
    (norm: string) => latinLettersOnly(norm).startsWith("c"),
  ),
  makeConstraint(
    "short_4",
    "classic",
    {
      labels: { he: "שם קצר (2–4 אותיות)", en: "Short Name (2–4 letters)" },
      descriptions: { he: "שם פרטי באורך של 2 עד 4 אותיות", en: "First name with 2 to 4 letters" },
    },
    true,
    (norm: string) => {
      const len = latinLettersOnly(norm).length;
      return len >= 2 && len <= 4;
    },
  ),
  makeConstraint(
    "long_7",
    "classic",
    {
      labels: { he: "שם ארוך (7 אותיות ומעלה)", en: "Long Name (7+ letters)" },
      descriptions: { he: "שם פרטי עם 7 אותיות לפחות", en: "First name with at least 7 letters" },
    },
    true,
    (norm: string) => latinLettersOnly(norm).length >= 7,
  ),
  makeConstraint(
    "ends_a",
    "classic",
    {
      labels: { he: "נגמר באות A", en: "Ends with A" },
      descriptions: { he: "השם חייב להסתיים באות A", en: "Name must end with the letter A" },
    },
    true,
    (norm: string) => latinLettersOnly(norm).endsWith("a"),
  ),
  makeConstraint(
    "ends_vowel",
    "classic",
    {
      labels: { he: "נגמר באות ניקוד", en: "Ends with a Vowel" },
      descriptions: {
        he: "השם מסתיים באחת האותיות A, E, I, O או U",
        en: "Name ends with A, E, I, O, or U",
      },
    },
    true,
    (norm: string) => /[aeiou]$/.test(latinLettersOnly(norm)),
  ),
  makeConstraint(
    "unisex",
    "classic",
    {
      labels: { he: "שם יוניסקס", en: "Unisex Name" },
      descriptions: {
        he: "שם הנפוץ אצל בנים ובנות בארה״ב",
        en: "Popular for both boys and girls in the US",
      },
    },
    false,
    matchesUsUnisex,
  ),

  // Spicy (7)
  makeConstraint(
    "ends_consonant",
    "spicy",
    {
      labels: { he: "נגמר בעיצור", en: "Ends with a Consonant" },
      descriptions: {
        he: "השם מסתיים בעיצור (לא A, E, I, O או U)",
        en: "Name ends with a consonant (not A, E, I, O, or U)",
      },
    },
    true,
    (norm: string) => {
      const s = latinLettersOnly(norm);
      return s.length > 0 && /[^aeiou]$/.test(s);
    },
  ),
  makeConstraint(
    "no_repeated_letters",
    "spicy",
    {
      labels: { he: "בלי אותיות חוזרות", en: "All Unique Letters" },
      descriptions: {
        he: "5 אותיות לפחות, וכל אות מופיעה פעם אחת בלבד",
        en: "At least 5 letters with no repeated letters",
      },
    },
    true,
    (norm: string) => {
      const s = latinLettersOnly(norm);
      return s.length >= 5 && new Set(s).size === s.length;
    },
  ),
  makeConstraint(
    "has_double_letter",
    "spicy",
    {
      labels: { he: "אות כפולה ברצף", en: "Double Letter" },
      descriptions: {
        he: "מכיל שתי אותיות זהות זו אחר זו",
        en: "Contains two identical letters in a row (e.g. Emma, Aaron)",
      },
    },
    true,
    (norm: string) => /([a-z])\1/.test(latinLettersOnly(norm)),
  ),
  makeConstraint(
    "no_e_or_a",
    "spicy",
    {
      labels: { he: "בלי A ובלי E", en: "No A or E" },
      descriptions: {
        he: "שם שלא מכיל את האותיות A או E בכלל",
        en: "Name contains neither the letter A nor E",
      },
    },
    true,
    (norm: string) => {
      const s = latinLettersOnly(norm);
      return s.length > 0 && !/[ae]/.test(s);
    },
  ),
  makeConstraint(
    "contains_rare_letter",
    "spicy",
    {
      labels: { he: "מכיל Q, X, Z או V", en: "Contains Q, X, Z, or V" },
      descriptions: {
        he: "השם כולל לפחות פעם אחת את האות Q, X, Z או V",
        en: "Name includes at least one Q, X, Z, or V",
      },
    },
    true,
    (norm: string) => /[qxzv]/.test(latinLettersOnly(norm)),
  ),
  makeConstraint(
    "ends_y",
    "spicy",
    {
      labels: { he: "נגמר באות Y", en: "Ends with Y" },
      descriptions: { he: "השם חייב להסתיים באות Y", en: "Name must end with the letter Y" },
    },
    true,
    (norm: string) => latinLettersOnly(norm).endsWith("y"),
  ),
  makeConstraint(
    "starts_rare_letter",
    "spicy",
    {
      labels: { he: "אות פתיחה נדירה", en: "Rare Starting Letter" },
      descriptions: {
        he: "השם מתחיל באחת האותיות: Q, U, V, X, Y או Z",
        en: "Name starts with Q, U, V, X, Y, or Z",
      },
    },
    true,
    (norm: string) => /^[quvxyz]/.test(latinLettersOnly(norm)),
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

export const CONSTRAINTS_BY_COUNTRY: Readonly<
  Record<CountryCode, readonly ConstraintDefinition[]>
> = Object.freeze({
  IL: ROUND_CONSTRAINTS,
  US: US_ROUND_CONSTRAINTS,
});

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

export const CLASSIC_ACTIVE_CONSTRAINT_IDS: readonly ConstraintId[] =
  COUNTRY_PACKS.IL.classicActiveIds;

export const SPICY_ACTIVE_CONSTRAINT_IDS: readonly ConstraintId[] = COUNTRY_PACKS.IL.spicyActiveIds;

export const ALL_ACTIVE_CONSTRAINT_IDS: readonly ConstraintId[] = COUNTRY_PACKS.IL.allActiveIds;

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

interface LiveInputCopy {
  readonly empty: string;
  readonly tooLongRaw: (maxRawLength: number) => string;
  readonly invalidChars: string;
  readonly tooShort: (minLetters: number) => string;
  readonly tooLongLetters: (maxLetters: number) => string;
  readonly invalidFormat: string;
  readonly deferred: (constraintLabel: string) => string;
  readonly validOpen: string;
  readonly matchesConstraint: string;
}

const LIVE_INPUT_COPY: Readonly<Record<CountryCode, Readonly<Record<UiLocale, LiveInputCopy>>>> =
  Object.freeze({
    IL: Object.freeze({
      he: Object.freeze({
        empty: "הקלידו שם פרטי בעברית",
        tooLongRaw: (maxRawLength: number) => `השם ארוך מדי (עד ${maxRawLength} תווים)`,
        invalidChars: "אותיות בעברית בלבד (ללא מספרים או אנגלית)",
        tooShort: (minLetters: number) => `הקלידו לפחות ${minLetters} אותיות בעברית`,
        tooLongLetters: (maxLetters: number) => `השם ארוך מדי (עד ${maxLetters} אותיות)`,
        invalidFormat: "פורמט שם לא תקין — בדקו רווחים, מקפים וגרשיים",
        deferred: (label: string) => `${label} — נבדק בסיום הסיבוב`,
        validOpen: "✓ שם תקין בעברית — אפשר לשלוח",
        matchesConstraint: "✓ עומד באילוץ הסיבוב",
      }),
      en: Object.freeze({
        empty: "Enter a Hebrew first name",
        tooLongRaw: (maxRawLength: number) => `Name is too long (max ${maxRawLength} characters)`,
        invalidChars: "Use Hebrew letters only (no numbers or English)",
        tooShort: (minLetters: number) => `Enter at least ${minLetters} Hebrew letters`,
        tooLongLetters: (maxLetters: number) => `Name is too long (max ${maxLetters} letters)`,
        invalidFormat: "Invalid name format — check spaces, hyphens, and quotes",
        deferred: (label: string) => `${label} — checked at end of round`,
        validOpen: "✓ Valid Hebrew name — ready to submit",
        matchesConstraint: "✓ Matches round constraint",
      }),
    }),
    US: Object.freeze({
      he: Object.freeze({
        empty: "הקלידו שם פרטי באנגלית",
        tooLongRaw: (maxRawLength: number) => `השם ארוך מדי (עד ${maxRawLength} תווים)`,
        invalidChars: "אותיות באנגלית בלבד (ללא מספרים או סמלים)",
        tooShort: (minLetters: number) => `הקלידו לפחות ${minLetters} אותיות באנגלית`,
        tooLongLetters: (maxLetters: number) => `השם ארוך מדי (עד ${maxLetters} אותיות)`,
        invalidFormat: "פורמט שם לא תקין — אותיות באנגלית בלבד",
        deferred: (label: string) => `${label} — נבדק בסיום הסיבוב`,
        validOpen: "✓ שם תקין באנגלית — אפשר לשלוח",
        matchesConstraint: "✓ עומד באילוץ הסיבוב",
      }),
      en: Object.freeze({
        empty: "Enter an English first name",
        tooLongRaw: (maxRawLength: number) => `Name is too long (max ${maxRawLength} characters)`,
        invalidChars: "Use English letters only (no numbers or symbols)",
        tooShort: (minLetters: number) => `Enter at least ${minLetters} English letters`,
        tooLongLetters: (maxLetters: number) => `Name is too long (max ${maxLetters} letters)`,
        invalidFormat: "Invalid name format — use English letters only",
        deferred: (label: string) => `${label} — checked at end of round`,
        validOpen: "✓ Valid English name — ready to submit",
        matchesConstraint: "✓ Matches round constraint",
      }),
    }),
  });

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
  const copy = LIVE_INPUT_COPY[normalizer.country][resolvedLocale];
  const raw = String(rawInput ?? "");
  const isUs = normalizer.country === "US";

  if (isUs) {
    if (!raw.trim()) {
      return {
        validSyntax: false,
        matchesConstraint: constraint.liveClientCheck ? true : "deferred",
        level: "neutral",
        message: copy.empty,
        canSubmit: false,
      };
    }

    if (raw.length > normalizer.maxRawLength) {
      return {
        validSyntax: false,
        matchesConstraint: false,
        level: "error",
        message: copy.tooLongRaw(normalizer.maxRawLength),
        canSubmit: false,
      };
    }

    if (normalizer.hasInvalidChars(raw)) {
      return {
        validSyntax: false,
        matchesConstraint: false,
        level: "error",
        message: copy.invalidChars,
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
        message: copy.tooShort(normalizer.minLetters),
        canSubmit: false,
      };
    }

    if (letters.length > normalizer.maxLetters) {
      return {
        validSyntax: false,
        matchesConstraint: false,
        level: "error",
        message: copy.tooLongLetters(normalizer.maxLetters),
        canSubmit: false,
      };
    }

    if (!normalizer.isValid(raw)) {
      return {
        validSyntax: false,
        matchesConstraint: false,
        level: "error",
        message: copy.invalidFormat,
        canSubmit: false,
      };
    }

    if (!constraint.liveClientCheck) {
      return {
        validSyntax: true,
        matchesConstraint: "deferred",
        level: "valid",
        message: copy.deferred(constraint.label),
        canSubmit: true,
      };
    }

    if (constraint.id === "none") {
      return {
        validSyntax: true,
        matchesConstraint: true,
        level: "valid",
        message: copy.validOpen,
        canSubmit: true,
      };
    }

    if (constraint.matcher(norm)) {
      return {
        validSyntax: true,
        matchesConstraint: true,
        level: "valid",
        message: copy.matchesConstraint,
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
      message: copy.empty,
      canSubmit: false,
    };
  }

  if (norm.length > normalizer.maxRawLength) {
    return {
      validSyntax: false,
      matchesConstraint: false,
      level: "error",
      message: copy.tooLongRaw(normalizer.maxRawLength),
      canSubmit: false,
    };
  }

  if (normalizer.hasInvalidChars(norm)) {
    return {
      validSyntax: false,
      matchesConstraint: false,
      level: "error",
      message: copy.invalidChars,
      canSubmit: false,
    };
  }

  const letters = normalizer.lettersOnly(norm);
  if (letters.length < normalizer.minLetters) {
    return {
      validSyntax: false,
      matchesConstraint: false,
      level: "neutral",
      message: copy.tooShort(normalizer.minLetters),
      canSubmit: false,
    };
  }

  if (!normalizer.isValid(norm)) {
    return {
      validSyntax: false,
      matchesConstraint: false,
      level: "error",
      message: copy.invalidFormat,
      canSubmit: false,
    };
  }

  if (!constraint.liveClientCheck) {
    return {
      validSyntax: true,
      matchesConstraint: "deferred",
      level: "valid",
      message: copy.deferred(constraint.label),
      canSubmit: true,
    };
  }

  if (constraint.id === "none") {
    return {
      validSyntax: true,
      matchesConstraint: true,
      level: "valid",
      message: copy.validOpen,
      canSubmit: true,
    };
  }

  if (constraint.matcher(norm)) {
    return {
      validSyntax: true,
      matchesConstraint: true,
      level: "valid",
      message: copy.matchesConstraint,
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
