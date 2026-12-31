/**
 * Live spoiler-free client input validation during the `input` phase.
 */

import type { ConstraintDefinition, CountryCode, LiveInputValidation, UiLocale } from "@/types";
import { getCountryNormalizer, stripInvisibleBidiMarks } from "../normalize";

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
 * Validates live user typing against a resolved constraint definition.
 *
 * Strictly checks country-specific syntax (Hebrew for `IL`, Latin/English for `US`)
 * and deterministic constraint rules only: NEVER touches NAMES_DB and NEVER evaluates
 * dictionary-backed constraints (`liveClientCheck === false`, such as `unisex`) so zero spoilers leak.
 */
export function validateLiveInputWithConstraint(
  rawInput: string,
  constraint: ConstraintDefinition,
  country: CountryCode,
  resolvedLocale: UiLocale,
): LiveInputValidation {
  const normalizer = getCountryNormalizer(country);
  const raw = stripInvisibleBidiMarks(rawInput);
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
