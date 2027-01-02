/**
 * All 18 verified US (`US`) English round constraints:
 * `none` + 10 Classic + 7 Spicy (every constraint matches >= 100 names in the SSA dataset).
 */

import type { ConstraintId } from "@/types";
import { latinLettersOnly } from "../normalize";
import {
  containsRareLatinLetter,
  countLatinLetters,
  hasDoubleLatinLetter,
  hasNoLatinEOrA,
  hasNoRepeatedLatinLetters,
  isLowerAsciiRareStart,
  isLowerAsciiVowel,
  lastLowerLatinCode,
  makeConstraint,
  matchesAtUnisex,
  matchesCaUnisex,
  matchesChUnisex,
  matchesFrUnisex,
  matchesIeUnisex,
  matchesUkUnisex,
  matchesUsUnisex,
  type RawConstraintDefinition,
} from "./matchers";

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

function buildLatinRawConstraints(config: {
  openDescHe: string;
  openDescEn: string;
  unisexDescHe: string;
  unisexDescEn: string;
  matchesUnisex: (norm: string) => boolean;
  excludeIds?: readonly ConstraintId[];
}): readonly RawConstraintDefinition[] {
  const excluded = config.excludeIds ? new Set<ConstraintId>(config.excludeIds) : null;
  const all: RawConstraintDefinition[] = [
    // 0. Open / Warm-up
    makeConstraint(
      "none",
      "classic",
      "ללא הגבלה",
      "No Restriction",
      config.openDescHe,
      config.openDescEn,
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
      config.unisexDescHe,
      config.unisexDescEn,
      config.matchesUnisex,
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
  ];
  return Object.freeze(excluded ? all.filter((c) => !excluded.has(c.id)) : all);
}

export const US_RAW_CONSTRAINTS: readonly RawConstraintDefinition[] = buildLatinRawConstraints({
  openDescHe: "כל שם פרטי אמריקאי תקף",
  openDescEn: "Any valid US first name",
  unisexDescHe: "שם הנפוץ אצל בנים ובנות בארה״ב",
  unisexDescEn: "Popular for both boys and girls in the US",
  matchesUnisex: matchesUsUnisex,
});

export const GB_RAW_CONSTRAINTS: readonly RawConstraintDefinition[] = buildLatinRawConstraints({
  openDescHe: "כל שם פרטי בריטי תקף",
  openDescEn: "Any valid UK first name",
  unisexDescHe: "שם הנפוץ אצל בנים ובנות בבריטניה",
  unisexDescEn: "Popular for both boys and girls in the UK",
  matchesUnisex: matchesUkUnisex,
});

export const FR_RAW_CONSTRAINTS: readonly RawConstraintDefinition[] = buildLatinRawConstraints({
  openDescHe: "כל שם פרטי צרפתי תקף",
  openDescEn: "Any valid French first name",
  unisexDescHe: "שם הנפוץ אצל בנים ובנות בצרפת",
  unisexDescEn: "Popular for both boys and girls in France",
  matchesUnisex: matchesFrUnisex,
});

export const CA_RAW_CONSTRAINTS: readonly RawConstraintDefinition[] = buildLatinRawConstraints({
  openDescHe: "כל שם פרטי קנדי תקף",
  openDescEn: "Any valid Canadian first name",
  unisexDescHe: "שם הנפוץ אצל בנים ובנות בקנדה",
  unisexDescEn: "Popular for both boys and girls in Canada",
  matchesUnisex: matchesCaUnisex,
});

/**
 * Ireland (`IE`) verified constraints (`none` + 9 Classic + 7 Spicy = 17 total).
 * Excludes `unisex` after auditing Ireland's 6,051-name CSO pool (< 100 unisex names),
 * ensuring every active constraint matches >= 250 valid Irish names.
 */
export const IE_RAW_CONSTRAINTS: readonly RawConstraintDefinition[] = buildLatinRawConstraints({
  openDescHe: "כל שם פרטי אירי תקף",
  openDescEn: "Any valid Irish first name",
  unisexDescHe: "שם הנפוץ אצל בנים ובנות באירלנד",
  unisexDescEn: "Popular for both boys and girls in Ireland",
  matchesUnisex: matchesIeUnisex,
  excludeIds: ["unisex"],
});

/**
 * Switzerland (`CH`) verified constraints (`none` + 9 Classic + 7 Spicy = 17 total).
 * Excludes `unisex` because Switzerland's BFS dataset has fewer than 100 unisex names
 * at the >= 1,000 / >= 10% threshold, keeping every active constraint well populated.
 */
export const CH_RAW_CONSTRAINTS: readonly RawConstraintDefinition[] = buildLatinRawConstraints({
  openDescHe: "כל שם פרטי שווייצרי תקף",
  openDescEn: "Any valid Swiss first name",
  unisexDescHe: "שם הנפוץ אצל בנים ובנות בשווייץ",
  unisexDescEn: "Popular for both boys and girls in Switzerland",
  matchesUnisex: matchesChUnisex,
  excludeIds: ["unisex"],
});

/**
 * Austria (`AT`) verified constraints (`none` + 9 Classic + 7 Spicy = 17 total).
 * Excludes `unisex` because Austria's Statistik Austria dataset has fewer than 100
 * unisex names, keeping every active constraint well populated.
 */
export const AT_RAW_CONSTRAINTS: readonly RawConstraintDefinition[] = buildLatinRawConstraints({
  openDescHe: "כל שם פרטי אוסטרי תקף",
  openDescEn: "Any valid Austrian first name",
  unisexDescHe: "שם הנפוץ אצל בנים ובנות באוסטריה",
  unisexDescEn: "Popular for both boys and girls in Austria",
  matchesUnisex: matchesAtUnisex,
  excludeIds: ["unisex"],
});
