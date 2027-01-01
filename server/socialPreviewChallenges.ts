/**
 * Self-contained Daily Challenge and Solo Challenge query parsers and localized
 * social preview copy builders shared by `server/socialPreview.ts` and Netlify
 * Edge Functions.
 *
 * Kept free of `src/` imports so `tsconfig.server.json` and edge functions
 * compile with zero extra runtime dependencies.
 */

import {
  type GameCountry,
  getSharedCountrySocialLabels,
  isValidGameCountry,
} from "../shared/countries.js";

const DATE_KEY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const STRICT_SOLO_SEED_PATTERN = /^[A-Za-z0-9]{4,12}$/;
const STRICT_NON_NEGATIVE_INT_PATTERN = /^\d{1,6}$/;
const MAX_CHALLENGE_TARGET_SCORE = 100_000;
const MAX_CHALLENGER_NAME_LENGTH = 18;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional check to block ASCII control characters in untrusted URL params
const UNSAFE_CHALLENGER_NAME_PATTERN = /[<>"'`\\\u0000-\u001F\u007F]/;

type SoloChallengeConstraintMode = "classic" | "spicy" | "none";
type SoloChallengeRoundsCount = 3 | 5 | 7;
type ChallengePreviewLocale = "he" | "en";

export interface ParsedDailyChallengeParams {
  readonly dateKey: string;
  readonly country: GameCountry;
  readonly targetScore: number;
  readonly challengerName?: string;
}

export interface ParsedSoloChallengeParams {
  readonly seed: string;
  readonly country: GameCountry;
  readonly roundsCount: SoloChallengeRoundsCount;
  readonly constraintMode: SoloChallengeConstraintMode;
  readonly targetScore: number;
  readonly challengerName?: string;
}

const MODE_LABELS_EN: Readonly<Record<SoloChallengeConstraintMode, string>> = {
  classic: "Classic",
  spicy: "Spicy",
  none: "Open",
};

const MODE_LABELS_HE: Readonly<Record<SoloChallengeConstraintMode, string>> = {
  classic: "קלאסי",
  spicy: "חריף",
  none: "פתוח",
};

function isValidDailyDateKey(value: string): boolean {
  const match = DATE_KEY_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function parseChallengeCountry(raw: string | null): GameCountry | null {
  if (raw === null) return null;
  const normalized = raw.trim().toUpperCase();
  return isValidGameCountry(normalized) ? normalized : null;
}

function parseChallengeTargetScore(raw: string | null): number | null {
  const trimmed = (raw ?? "").trim();
  if (!STRICT_NON_NEGATIVE_INT_PATTERN.test(trimmed)) {
    return null;
  }
  const targetScore = Number(trimmed);
  if (
    !Number.isSafeInteger(targetScore) ||
    targetScore < 0 ||
    targetScore > MAX_CHALLENGE_TARGET_SCORE
  ) {
    return null;
  }
  return targetScore;
}

function sanitizeChallengerName(raw: string | null): string | null | undefined {
  if (raw === null) return undefined;
  if (UNSAFE_CHALLENGER_NAME_PATTERN.test(raw)) {
    return null;
  }
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  return collapsed.slice(0, MAX_CHALLENGER_NAME_LENGTH);
}

function parseStrictSoloRoundsCount(raw: string | null): SoloChallengeRoundsCount | null {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "3") return 3;
  if (trimmed === "5") return 5;
  if (trimmed === "7") return 7;
  return null;
}

function isValidSoloConstraintMode(value: string): value is SoloChallengeConstraintMode {
  return value === "classic" || value === "spicy" || value === "none";
}

export function parseDailyChallenge(
  searchParams: URLSearchParams,
): ParsedDailyChallengeParams | null {
  const rawDate = (searchParams.get("daily") ?? "").trim();
  if (!isValidDailyDateKey(rawDate)) {
    return null;
  }

  const country = parseChallengeCountry(searchParams.get("c"));
  if (!country) {
    return null;
  }

  const targetScore = parseChallengeTargetScore(searchParams.get("target"));
  if (targetScore === null) {
    return null;
  }

  const safeBy = sanitizeChallengerName(searchParams.get("by"));
  if (safeBy === null) {
    return null;
  }

  return safeBy
    ? { dateKey: rawDate, country, targetScore, challengerName: safeBy }
    : { dateKey: rawDate, country, targetScore };
}

/**
 * Parses and strictly validates Solo Challenge query parameters
 * (`?solo=SEED&c=COUNTRY&r=3|5|7&m=classic|spicy|none&target=SCORE[&by=NAME]`)
 * matching the bounds in `src/network/soloChallengeUrl.ts`.
 */
export function parseSoloChallenge(
  searchParams: URLSearchParams,
): ParsedSoloChallengeParams | null {
  const rawSeed = (searchParams.get("solo") ?? "").trim();
  if (!STRICT_SOLO_SEED_PATTERN.test(rawSeed)) {
    return null;
  }
  const seed = rawSeed.toUpperCase();

  const country = parseChallengeCountry(searchParams.get("c"));
  if (!country) {
    return null;
  }

  const roundsCount = parseStrictSoloRoundsCount(searchParams.get("r"));
  if (roundsCount === null) {
    return null;
  }

  const rawMode = (searchParams.get("m") ?? "").trim().toLowerCase();
  if (!isValidSoloConstraintMode(rawMode)) {
    return null;
  }

  const targetScore = parseChallengeTargetScore(searchParams.get("target"));
  if (targetScore === null) {
    return null;
  }

  const safeBy = sanitizeChallengerName(searchParams.get("by"));
  if (safeBy === null) {
    return null;
  }

  return safeBy
    ? {
        seed,
        country,
        roundsCount,
        constraintMode: rawMode,
        targetScore,
        challengerName: safeBy,
      }
    : {
        seed,
        country,
        roundsCount,
        constraintMode: rawMode,
        targetScore,
      };
}

export function buildDailyChallengePreviewFields(
  daily: ParsedDailyChallengeParams,
  locale: ChallengePreviewLocale,
  explicitLang: ChallengePreviewLocale | null,
  rootUrl: string,
): { readonly title: string; readonly description: string; readonly ogUrl: string } {
  const { dateKey, country, targetScore, challengerName } = daily;
  const isEnglish = locale === "en";

  const ogSearch = new URLSearchParams();
  ogSearch.set("daily", dateKey);
  ogSearch.set("c", country);
  ogSearch.set("target", String(targetScore));
  if (challengerName) {
    ogSearch.set("by", challengerName);
  }
  if (explicitLang) {
    ogSearch.set("lang", explicitLang);
  }
  const ogUrl = `${rootUrl}?${ogSearch.toString()}`;

  const socialLabels = getSharedCountrySocialLabels(country);
  const countryLabelEn = socialLabels.en;
  const countryLabelHe = socialLabels.he;

  const title = isEnglish
    ? challengerName
      ? `Namesis Daily (${dateKey}) — Beat ${challengerName}'s ${targetScore} pts!`
      : `Namesis Daily Challenge (${dateKey}) — Beat ${targetScore} pts!`
    : challengerName
      ? `Namesis אתגר יומי (${dateKey}) — עקפו את ${challengerName} (${targetScore} נק׳)!`
      : `Namesis אתגר יומי (${dateKey}) — עקפו ${targetScore} נק׳!`;

  const description = isEnglish
    ? challengerName
      ? `${challengerName} scored ${targetScore} points in the ${countryLabelEn} Daily Challenge (${dateKey}). Pick the rarest real names across 5 rounds to beat their score!`
      : `Can you beat ${targetScore} points in the ${countryLabelEn} Daily Challenge (${dateKey})? Pick the rarest real names across 5 rounds — duplicates score 0!`
    : challengerName
      ? `${challengerName} צבר/ה ${targetScore} נקודות באתגר היומי (${countryLabelHe}, ${dateKey}). בחרו את השמות הפרטיים הכי נדירים ב-5 סיבובים ונסו לנצח!`
      : `האם תצליחו לעקוף ${targetScore} נקודות באתגר היומי (${countryLabelHe}, ${dateKey})? בחרו את השמות הפרטיים הכי נדירים ב-5 סיבובים!`;

  return { title, description, ogUrl };
}

/**
 * Builds localized Hebrew or English title, description, and sanitized `og:url`
 * for a validated Solo Challenge query.
 */
export function buildSoloChallengePreviewFields(
  solo: ParsedSoloChallengeParams,
  locale: ChallengePreviewLocale,
  explicitLang: ChallengePreviewLocale | null,
  rootUrl: string,
): { readonly title: string; readonly description: string; readonly ogUrl: string } {
  const { seed, country, roundsCount, constraintMode, targetScore, challengerName } = solo;
  const isEnglish = locale === "en";

  const ogSearch = new URLSearchParams();
  ogSearch.set("solo", seed);
  ogSearch.set("c", country);
  ogSearch.set("r", String(roundsCount));
  ogSearch.set("m", constraintMode);
  ogSearch.set("target", String(targetScore));
  if (challengerName) {
    ogSearch.set("by", challengerName);
  }
  if (explicitLang) {
    ogSearch.set("lang", explicitLang);
  }
  const ogUrl = `${rootUrl}?${ogSearch.toString()}`;

  const socialLabels = getSharedCountrySocialLabels(country);
  const countryLabelEn = socialLabels.en;
  const countryLabelHe = socialLabels.he;
  const modeLabelEn = MODE_LABELS_EN[constraintMode];
  const modeLabelHe = MODE_LABELS_HE[constraintMode];

  const title = isEnglish
    ? challengerName
      ? `Namesis Solo Challenge — Beat ${challengerName}'s ${targetScore} pts!`
      : `Namesis Solo Challenge — Beat ${targetScore} pts!`
    : challengerName
      ? `Namesis אתגר סולו — עקפו את ${challengerName} (${targetScore} נק׳)!`
      : `Namesis אתגר סולו — עקפו ${targetScore} נק׳!`;

  const description = isEnglish
    ? challengerName
      ? `${challengerName} scored ${targetScore} points in a ${roundsCount}-round ${countryLabelEn} Solo Challenge (${modeLabelEn} mode). Play the same seed and beat their score!`
      : `Can you beat ${targetScore} points in this ${roundsCount}-round ${countryLabelEn} Solo Challenge (${modeLabelEn} mode)? Pick the rarest real names on the same seed!`
    : challengerName
      ? `${challengerName} צבר/ה ${targetScore} נקודות באתגר סולו של ${roundsCount} סיבובים (מאגר ${countryLabelHe}, מצב ${modeLabelHe}). שחקו באותו זרע ונסו לנצח!`
      : `האם תצליחו לעקוף ${targetScore} נקודות באתגר סולו של ${roundsCount} סיבובים (מאגר ${countryLabelHe}, מצב ${modeLabelHe})? בחרו את השמות הפרטיים הכי נדירים!`;

  return { title, description, ogUrl };
}
