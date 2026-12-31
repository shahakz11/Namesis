/**
 * All 18 verified Israel (`IL`) Hebrew round constraints:
 * `none` + 10 Classic + 7 Spicy (every constraint matches >= 97 names in NAMES_DB).
 */

import type { ConstraintId } from "@/types";
import {
  countLetters,
  hasNoRepeatedLetters,
  hasRepeatedLetter,
  makeConstraint,
  matchesIlUnisex,
  type RawConstraintDefinition,
} from "./matchers";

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

export const IL_RAW_CONSTRAINTS: readonly RawConstraintDefinition[] = Object.freeze([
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
