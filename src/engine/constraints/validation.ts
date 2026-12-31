/**
 * Live spoiler-free client input validation during the `input` phase.
 */

import type { ConstraintDefinition, CountryCode, LiveInputValidation, UiLocale } from "@/types";
import {
  type CountryNormalizer,
  getCountryNormalizer,
  stripInvisibleBidiMarks,
} from "../normalize";

function makeValidation(
  validSyntax: boolean,
  matchesConstraintValue: boolean | "deferred",
  level: LiveInputValidation["level"],
  message: string,
  canSubmit: boolean,
): LiveInputValidation {
  return { validSyntax, matchesConstraint: matchesConstraintValue, level, message, canSubmit };
}

function indefiniteArticleEn(word: string): string {
  return /^[AEIOU]/i.test(word) ? "an" : "a";
}

/**
 * Validates live user typing against a resolved constraint definition.
 *
 * Strictly checks country-specific syntax driven by `CountryNormalizer` metadata
 * and deterministic constraint rules only: NEVER touches NAMES_DB and NEVER evaluates
 * dictionary-backed constraints (`liveClientCheck === false`, such as `unisex`) so zero spoilers leak.
 */
export function validateLiveInputWithConstraint(
  rawInput: string,
  constraint: ConstraintDefinition,
  country: CountryCode,
  resolvedLocale: UiLocale,
  normalizerOverride?: CountryNormalizer<string>,
): LiveInputValidation {
  const normalizer = normalizerOverride ?? getCountryNormalizer(country);
  const raw = stripInvisibleBidiMarks(rawInput);
  const isEn = resolvedLocale === "en";
  const scriptName = normalizer.scriptLabels[resolvedLocale];
  const isHebrew = normalizer.script === "hebrew";

  const norm = normalizer.normalize(raw);
  const checkTarget = normalizer.preservesSeparators ? norm : raw;

  if (normalizer.preservesSeparators ? !norm : !raw.trim()) {
    return makeValidation(
      false,
      constraint.liveClientCheck ? true : "deferred",
      "neutral",
      isEn
        ? `Enter ${indefiniteArticleEn(scriptName)} ${scriptName} first name`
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
        ? isHebrew
          ? "Use Hebrew letters only (no numbers or English)"
          : `Use ${scriptName} letters only (no numbers or symbols)`
        : isHebrew
          ? "אותיות בעברית בלבד (ללא מספרים או אנגלית)"
          : `אותיות ${scriptName} בלבד (ללא מספרים או סמלים)`,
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

  if (letters.length > normalizer.maxLetters) {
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
    const hasQuotes = normalizer.allowedSeparators.includes('"');
    return makeValidation(
      false,
      false,
      "error",
      isEn
        ? normalizer.preservesSeparators
          ? hasQuotes
            ? "Invalid name format — check spaces, hyphens, and quotes"
            : "Invalid name format — check spaces, hyphens, and apostrophes"
          : `Invalid name format — use ${scriptName} letters only`
        : normalizer.preservesSeparators
          ? hasQuotes
            ? "פורמט שם לא תקין — בדקו רווחים, מקפים וגרשיים"
            : "פורמט שם לא תקין — בדקו רווחים, מקפים וגרש"
          : `פורמט שם לא תקין — אותיות ${scriptName} בלבד`,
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
