/**
 * Self-contained server-side Open Graph, Twitter Card, and canonical metadata
 * rewriter for shared Namesis links (`?daily=`, `?preset=`, `?room=`, `?country=`, `?lang=`).
 *
 * Kept intentionally free of `src/` imports so `tsconfig.server.json`
 * (`rootDir: "server"`) compiles cleanly with zero extra runtime dependencies.
 */

import {
  DEFAULT_GAME_COUNTRY,
  type GameCountry,
  getDefaultLocaleForGameCountry,
  getSharedCountryConfig,
  getSharedCountrySocialLabels,
  isValidGameCountry,
} from "../shared/countries.js";

export const DEFAULT_CANONICAL_ORIGIN = "https://namesis.netlify.app";
const MAX_DAILY_CHALLENGE_TARGET_SCORE = 100_000;
const MAX_CHALLENGER_NAME_LENGTH = 18;
const MAX_RULE_PRESET_NAME_LENGTH = 24;
const RULE_PRESET_BIT_COUNT = 17;
const MAX_RULE_PRESET_MASK = (1 << RULE_PRESET_BIT_COUNT) - 1;

type SocialGameCountry = GameCountry;
type SocialLocale = "he" | "en";

interface ParsedDailyChallengeParams {
  readonly dateKey: string;
  readonly country: SocialGameCountry;
  readonly targetScore: number;
  readonly challengerName?: string;
}

interface ParsedRulePresetParams {
  readonly maskHex: string;
  readonly country: SocialGameCountry;
  readonly ruleCount: number;
  readonly name?: string;
}

interface ParsedSocialQuery {
  readonly daily: ParsedDailyChallengeParams | null;
  readonly preset: ParsedRulePresetParams | null;
  readonly roomCode: string | null;
  readonly country: SocialGameCountry | null;
  readonly lang: SocialLocale | null;
}

interface SocialPreviewMetadata {
  readonly locale: SocialLocale;
  readonly title: string;
  readonly description: string;
  readonly canonicalUrl: string;
  readonly ogUrl: string;
  readonly ogLocale: "he_IL" | "en_US";
  readonly ogLocaleAlternate: "he_IL" | "en_US";
  readonly ogTitle: string;
  readonly ogDescription: string;
  readonly ogImageUrl: string;
  readonly ogImageAlt: string;
  readonly twitterTitle: string;
  readonly twitterDescription: string;
  readonly twitterImageUrl: string;
  readonly twitterImageAlt: string;
}

const DATE_KEY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const ROOM_CODE_PATTERN = /^[A-Za-z0-9]{4,6}$/;
const STRICT_NON_NEGATIVE_INT_PATTERN = /^\d{1,6}$/;
const STRICT_PRESET_BITMASK_PATTERN = /^[0-9a-f]{1,5}$/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional check to block ASCII control characters in untrusted URL params
const UNSAFE_CHALLENGER_NAME_PATTERN = /[<>"'`\\\u0000-\u001F\u007F]/;

const CANONICAL_LINK_PATTERN = /<link\s+[^>]*rel=["']canonical["'][^>]*>/i;
const CANONICAL_HREF_PATTERN = /href=["']([^"']+)["']/i;
const MANIFEST_LINK_PATTERN = /<link\s+[^>]*rel=["']manifest["'][^>]*>/i;

/**
 * Escapes HTML special characters (`&`, `"`, `'`, `<`, `>`) for safe injection
 * into `<head>` text nodes and quoted attribute values.
 */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Validates and normalizes an `http` or `https` origin with no non-root path,
 * query string, hash fragment, credentials, or trailing slash.
 */
export function normalizeCanonicalOrigin(raw?: string | null): string | null {
  if (typeof raw !== "string") {
    return null;
  }

  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("?") || trimmed.includes("#")) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    // benign-catch: invalid URL string returns null
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }

  if (parsed.username !== "" || parsed.password !== "") {
    return null;
  }

  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
    return null;
  }

  return parsed.origin;
}

/**
 * Reads `VITE_CANONICAL_ORIGIN` from Node's `process.env` when available,
 * returning `undefined` safely in non-Node edge runtimes (e.g. Deno/Netlify Edge).
 */
function readDefaultCanonicalOriginEnv(): string | undefined {
  const maybeProcess = (
    globalThis as { readonly process?: { readonly env?: Record<string, string | undefined> } }
  ).process;
  return maybeProcess?.env?.["VITE_CANONICAL_ORIGIN"];
}

/**
 * Resolves the canonical origin from an explicit/env origin first, then from the
 * built HTML `<link rel="canonical">` tag, falling back to `DEFAULT_CANONICAL_ORIGIN`.
 */
export function resolveCanonicalOrigin(
  html?: string,
  rawOrigin: string | null | undefined = readDefaultCanonicalOriginEnv(),
): string {
  const fromEnv = normalizeCanonicalOrigin(rawOrigin);
  if (fromEnv) {
    return fromEnv;
  }

  if (typeof html === "string") {
    const linkMatch = CANONICAL_LINK_PATTERN.exec(html);
    if (linkMatch) {
      const hrefMatch = CANONICAL_HREF_PATTERN.exec(linkMatch[0]);
      if (hrefMatch?.[1]) {
        try {
          const parsed = new URL(hrefMatch[1]);
          const fromHtml = normalizeCanonicalOrigin(parsed.origin);
          if (fromHtml) {
            return fromHtml;
          }
        } catch {
          // benign-catch: ignore malformed canonical href in template HTML
        }
      }
    }
  }

  return DEFAULT_CANONICAL_ORIGIN;
}

function isValidDailyDateKey(value: string): boolean {
  const match = DATE_KEY_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function parseGameCountry(raw: string | null): SocialGameCountry | null {
  if (raw === null) return null;
  const normalized = raw.trim().toUpperCase();
  return isValidGameCountry(normalized) ? normalized : null;
}

function parseLocale(raw: string | null): SocialLocale | null {
  if (raw === null) return null;
  const normalized = raw.trim().toLowerCase();
  return normalized === "he" || normalized === "en" ? normalized : null;
}

function parseRoomCode(raw: string | null): string | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!ROOM_CODE_PATTERN.test(trimmed)) {
    return null;
  }
  return trimmed.toUpperCase();
}

function sanitizePreviewLabel(raw: string | null, maxLength: number): string | null | undefined {
  if (raw === null) return undefined;
  if (UNSAFE_CHALLENGER_NAME_PATTERN.test(raw)) {
    return null;
  }
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  return collapsed.slice(0, maxLength);
}

function countMaskBits(mask: number): number {
  let n = mask;
  let count = 0;
  while (n > 0) {
    count += n & 1;
    n >>>= 1;
  }
  return count;
}

function parseRulePreset(searchParams: URLSearchParams): ParsedRulePresetParams | null {
  const rawMask = (searchParams.get("preset") ?? "").trim();
  if (!STRICT_PRESET_BITMASK_PATTERN.test(rawMask)) {
    return null;
  }

  const country = parseGameCountry(searchParams.get("c"));
  if (!country) {
    return null;
  }

  const mask = Number.parseInt(rawMask, 16);
  if (!Number.isSafeInteger(mask) || mask < 1 || mask > MAX_RULE_PRESET_MASK) {
    return null;
  }

  const ruleCount = countMaskBits(mask);
  if (ruleCount < 1) {
    return null;
  }

  const safeName = sanitizePreviewLabel(searchParams.get("n"), MAX_RULE_PRESET_NAME_LENGTH);
  if (safeName === null) {
    return null;
  }

  const maskHex = mask.toString(16);
  return safeName
    ? { maskHex, country, ruleCount, name: safeName }
    : { maskHex, country, ruleCount };
}

function parseDailyChallenge(searchParams: URLSearchParams): ParsedDailyChallengeParams | null {
  const rawDate = (searchParams.get("daily") ?? "").trim();
  if (!isValidDailyDateKey(rawDate)) {
    return null;
  }

  const country = parseGameCountry(searchParams.get("c"));
  if (!country) {
    return null;
  }

  const rawTarget = (searchParams.get("target") ?? "").trim();
  if (!STRICT_NON_NEGATIVE_INT_PATTERN.test(rawTarget)) {
    return null;
  }
  const targetScore = Number(rawTarget);
  if (
    !Number.isSafeInteger(targetScore) ||
    targetScore < 0 ||
    targetScore > MAX_DAILY_CHALLENGE_TARGET_SCORE
  ) {
    return null;
  }

  const safeBy = sanitizePreviewLabel(searchParams.get("by"), MAX_CHALLENGER_NAME_LENGTH);
  if (safeBy === null) {
    return null;
  }

  return safeBy
    ? { dateKey: rawDate, country, targetScore, challengerName: safeBy }
    : { dateKey: rawDate, country, targetScore };
}

/**
 * Parses and strictly validates supported social preview query parameters.
 */
export function parseSocialQuery(searchParams: URLSearchParams): ParsedSocialQuery {
  return {
    daily: parseDailyChallenge(searchParams),
    preset: parseRulePreset(searchParams),
    roomCode: parseRoomCode(searchParams.get("room")),
    country: parseGameCountry(searchParams.get("country")),
    lang: parseLocale(searchParams.get("lang")),
  };
}

/**
 * Returns `true` when the parsed query triggers dynamic social preview rewriting.
 */
export function hasDynamicSocialQuery(parsed: ParsedSocialQuery): boolean {
  return (
    parsed.daily !== null ||
    parsed.preset !== null ||
    parsed.roomCode !== null ||
    parsed.lang === "en" ||
    (parsed.country !== null && parsed.country !== DEFAULT_GAME_COUNTRY)
  );
}

/**
 * Builds a deterministic, collision-free canonical cache key strictly from the
 * validated `ParsedSocialQuery` fields that determine the rendered HTML and the
 * resolved canonical origin. Returns `null` when no dynamic preview applies.
 */
export function buildSocialPreviewCacheKey(
  parsed: ParsedSocialQuery,
  origin: string,
): string | null {
  if (parsed.daily) {
    const { dateKey, country, targetScore, challengerName } = parsed.daily;
    return JSON.stringify([
      "daily",
      origin,
      dateKey,
      country,
      targetScore,
      challengerName ?? "",
      parsed.lang ?? "",
    ]);
  }

  if (parsed.preset) {
    const { maskHex, country, ruleCount, name } = parsed.preset;
    return JSON.stringify([
      "preset",
      origin,
      maskHex,
      country,
      ruleCount,
      name ?? "",
      parsed.lang ?? "",
    ]);
  }

  if (parsed.roomCode) {
    return JSON.stringify([
      "room",
      origin,
      parsed.roomCode,
      parsed.country ?? "",
      parsed.lang ?? "",
    ]);
  }

  if (
    parsed.lang === "en" ||
    (parsed.country !== null && parsed.country !== DEFAULT_GAME_COUNTRY)
  ) {
    return JSON.stringify(["locale", origin, parsed.country ?? "", parsed.lang ?? ""]);
  }

  return null;
}

const IMAGE_ALT_EN =
  "Namesis — Real-time rare names party game powered by official U.S. SSA and Israeli CBS name registries";
const IMAGE_ALT_HE =
  "Namesis — משחק מסיבות בזמן אמת לבחירת השם הכי נדיר | Real-time rare names party game";

interface SocialPreviewMetadataInput {
  readonly origin: string;
  readonly locale: SocialLocale;
  readonly title: string;
  readonly description: string;
  readonly ogUrl: string;
  readonly canonicalUrl?: string;
}

function createSocialPreviewMetadata({
  origin,
  locale,
  title,
  description,
  ogUrl,
  canonicalUrl = `${origin}/`,
}: SocialPreviewMetadataInput): SocialPreviewMetadata {
  const isEnglish = locale === "en";
  const imageUrl = `${origin}/${isEnglish ? "og-image-en.jpg" : "og-image.jpg"}`;
  const imageAlt = isEnglish ? IMAGE_ALT_EN : IMAGE_ALT_HE;

  return {
    locale,
    title,
    description,
    canonicalUrl,
    ogUrl,
    ogLocale: isEnglish ? "en_US" : "he_IL",
    ogLocaleAlternate: isEnglish ? "he_IL" : "en_US",
    ogTitle: title,
    ogDescription: description,
    ogImageUrl: imageUrl,
    ogImageAlt: imageAlt,
    twitterTitle: title,
    twitterDescription: description,
    twitterImageUrl: imageUrl,
    twitterImageAlt: imageAlt,
  };
}

/**
 * Builds localized social preview metadata from an already-parsed query.
 * Returns `null` when no recognized dynamic preview parameters are present so
 * callers can serve the default Hebrew-first HTML verbatim.
 */
function buildSocialPreviewMetadataFromQuery(
  parsed: ParsedSocialQuery,
  origin: string,
): SocialPreviewMetadata | null {
  const rootUrl = `${origin}/`;

  if (parsed.daily) {
    const { dateKey, country, targetScore, challengerName } = parsed.daily;
    const countryConfig = getSharedCountryConfig(country);
    const locale: SocialLocale = parsed.lang ?? countryConfig.defaultLocale;
    const isEnglish = locale === "en";

    const ogSearch = new URLSearchParams();
    ogSearch.set("daily", dateKey);
    ogSearch.set("c", country);
    ogSearch.set("target", String(targetScore));
    if (challengerName) {
      ogSearch.set("by", challengerName);
    }
    if (parsed.lang) {
      ogSearch.set("lang", parsed.lang);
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

    return createSocialPreviewMetadata({
      origin,
      locale,
      title,
      description,
      ogUrl,
    });
  }

  if (parsed.preset) {
    const { maskHex, country, ruleCount, name } = parsed.preset;
    const countryConfig = getSharedCountryConfig(country);
    const locale: SocialLocale = parsed.lang ?? countryConfig.defaultLocale;
    const isEnglish = locale === "en";

    const ogSearch = new URLSearchParams();
    ogSearch.set("preset", maskHex);
    ogSearch.set("c", country);
    if (name) {
      ogSearch.set("n", name);
    }
    if (parsed.lang) {
      ogSearch.set("lang", parsed.lang);
    }
    const ogUrl = `${rootUrl}?${ogSearch.toString()}`;

    const socialLabels = getSharedCountrySocialLabels(country);
    const countryLabelEn = socialLabels.en;
    const countryLabelHe = socialLabels.he;
    const ruleCountEn = ruleCount === 1 ? "1 rule" : `${ruleCount} rules`;
    const ruleCountHe = ruleCount === 1 ? "חוק אחד" : `${ruleCount} חוקים`;

    const title = isEnglish
      ? name
        ? `Namesis Rule Pack: ${name} (${ruleCountEn}) — ${countryLabelEn} Names`
        : `Namesis Custom Rule Pack (${ruleCountEn}) — ${countryLabelEn} Names`
      : name
        ? `חבילת חוקים ב-Namesis: ${name} (${ruleCountHe}) — מאגר ${countryLabelHe}`
        : `חבילת חוקים מותאמת ב-Namesis (${ruleCountHe}) — מאגר ${countryLabelHe}`;

    const description = isEnglish
      ? name
        ? `Play "${name}" on Namesis with ${ruleCountEn} for ${countryLabelEn} first names. Open the link to load this custom rule pack in one click!`
        : `Play this custom Namesis rule pack with ${ruleCountEn} for ${countryLabelEn} first names. Open the link to load these rules in one click!`
      : name
        ? `שחקו בחבילת החוקים "${name}" ב-Namesis עם ${ruleCountHe} למאגר ${countryLabelHe}. פתחו את הקישור כדי לטעון את החוקים בלחיצה אחת!`
        : `שחקו בחבילת חוקים מותאמת ב-Namesis עם ${ruleCountHe} למאגר ${countryLabelHe}. פתחו את הקישור כדי לטעון את החוקים בלחיצה אחת!`;

    return createSocialPreviewMetadata({
      origin,
      locale,
      title,
      description,
      ogUrl,
    });
  }

  if (parsed.roomCode) {
    const roomCode = parsed.roomCode;
    const locale: SocialLocale = parsed.lang ?? getDefaultLocaleForGameCountry(parsed.country);
    const isEnglish = locale === "en";

    const ogSearch = new URLSearchParams();
    ogSearch.set("room", roomCode);
    if (parsed.country) {
      ogSearch.set("country", parsed.country);
    }
    if (parsed.lang) {
      ogSearch.set("lang", parsed.lang);
    }
    const ogUrl = `${rootUrl}?${ogSearch.toString()}`;

    const title = isEnglish
      ? `Join Namesis Room ${roomCode} — Live Rare Names Party Game`
      : `הצטרפו לחדר ${roomCode} ב-Namesis — משחק השמות הנדירים`;

    const description = isEnglish
      ? `You're invited to live multiplayer room ${roomCode} on Namesis! Pick the rarest real first names across 5 timed rounds — duplicate guesses score 0.`
      : `הוזמנתם לחדר ${roomCode} בזמן אמת ב-Namesis! בחרו את השם הפרטי הכי נדיר ב-5 סיבובים קצובים בזמן — כפילות מעניקה 0 נקודות.`;

    return createSocialPreviewMetadata({
      origin,
      locale,
      title,
      description,
      ogUrl,
    });
  }

  const nonDefaultCountry =
    parsed.country !== null && parsed.country !== DEFAULT_GAME_COUNTRY ? parsed.country : null;
  if (parsed.lang === "en" || nonDefaultCountry !== null) {
    const locale: SocialLocale =
      parsed.lang ??
      (nonDefaultCountry ? getSharedCountryConfig(nonDefaultCountry).defaultLocale : "en");
    const isEnglish = locale === "en";

    const selfSearch = new URLSearchParams();
    if (nonDefaultCountry !== null) {
      selfSearch.set("country", nonDefaultCountry);
    }
    if (parsed.lang === "en") {
      selfSearch.set("lang", "en");
    } else if (parsed.lang === "he") {
      selfSearch.set("lang", "he");
    }
    const selfUrl = `${rootUrl}?${selfSearch.toString()}`;
    const canonicalUrl = isEnglish ? `${rootUrl}?lang=en` : rootUrl;

    const countryLabels = nonDefaultCountry
      ? getSharedCountrySocialLabels(nonDefaultCountry)
      : null;
    const defaultLabels = getSharedCountrySocialLabels(DEFAULT_GAME_COUNTRY);
    const activeLabels = countryLabels ?? defaultLabels;

    const title = isEnglish ? activeLabels.homeTitleEn : activeLabels.homeTitleHe;
    const description = isEnglish ? activeLabels.homeDescriptionEn : activeLabels.homeDescriptionHe;

    return createSocialPreviewMetadata({
      origin,
      locale,
      title,
      description,
      canonicalUrl,
      ogUrl: selfUrl,
    });
  }

  return null;
}

/**
 * Builds localized social preview metadata for validated query parameters.
 * Returns `null` when no recognized dynamic preview parameters are present so
 * callers can serve the default Hebrew-first HTML verbatim.
 */
export function buildSocialPreviewMetadata(
  searchParams: URLSearchParams,
  origin: string,
): SocialPreviewMetadata | null {
  return buildSocialPreviewMetadataFromQuery(parseSocialQuery(searchParams), origin);
}

type HeadTagSlotKind =
  | "manifest"
  | "title"
  | "description"
  | "canonical"
  | "ogUrl"
  | "ogLocale"
  | "ogLocaleAlternate"
  | "ogTitle"
  | "ogDescription"
  | "ogImage"
  | "ogImageSecureUrl"
  | "ogImageAlt"
  | "twitterTitle"
  | "twitterDescription"
  | "twitterImage"
  | "twitterImageAlt";

const HTML_OPEN_TAG_PATTERN = /<html(\s[^>]*)?>/i;
const CLOSE_HEAD_TAG_PATTERN = /<\/head>/i;
const JSON_LD_SCRIPT_PATTERN =
  /(<script\s+type=["']application\/ld\+json["'][^>]*>)([\s\S]*?)(<\/script>)/i;

const HEAD_TAG_SPECS: readonly { readonly kind: HeadTagSlotKind; readonly pattern: RegExp }[] = [
  { kind: "manifest", pattern: MANIFEST_LINK_PATTERN },
  { kind: "title", pattern: /<title>[\s\S]*?<\/title>/i },
  { kind: "description", pattern: /<meta\s+[^>]*name=["']description["'][^>]*>/i },
  { kind: "canonical", pattern: CANONICAL_LINK_PATTERN },
  { kind: "ogUrl", pattern: /<meta\s+[^>]*property=["']og:url["'][^>]*>/i },
  { kind: "ogLocale", pattern: /<meta\s+[^>]*property=["']og:locale["'][^>]*>/i },
  {
    kind: "ogLocaleAlternate",
    pattern: /<meta\s+[^>]*property=["']og:locale:alternate["'][^>]*>/i,
  },
  { kind: "ogTitle", pattern: /<meta\s+[^>]*property=["']og:title["'][^>]*>/i },
  { kind: "ogDescription", pattern: /<meta\s+[^>]*property=["']og:description["'][^>]*>/i },
  { kind: "ogImage", pattern: /<meta\s+[^>]*property=["']og:image["'][^>]*>/i },
  { kind: "ogImageSecureUrl", pattern: /<meta\s+[^>]*property=["']og:image:secure_url["'][^>]*>/i },
  { kind: "ogImageAlt", pattern: /<meta\s+[^>]*property=["']og:image:alt["'][^>]*>/i },
  { kind: "twitterTitle", pattern: /<meta\s+[^>]*name=["']twitter:title["'][^>]*>/i },
  { kind: "twitterDescription", pattern: /<meta\s+[^>]*name=["']twitter:description["'][^>]*>/i },
  { kind: "twitterImage", pattern: /<meta\s+[^>]*name=["']twitter:image["'][^>]*>/i },
  { kind: "twitterImageAlt", pattern: /<meta\s+[^>]*name=["']twitter:image:alt["'][^>]*>/i },
];

type CompiledSlot =
  | { readonly kind: "html"; readonly enTag: string; readonly heTag: string }
  | { readonly kind: "manifest"; readonly originalTag: string }
  | { readonly kind: Exclude<HeadTagSlotKind, "manifest"> }
  | {
      readonly kind: "jsonLd";
      readonly openTag: string;
      readonly closeTag: string;
      readonly baseRecord: Readonly<Record<string, unknown>>;
    }
  | { readonly kind: "closeHead"; readonly missingHeadTags: readonly HeadTagSlotKind[] };

export interface CompiledSocialPreviewTemplate {
  readonly rawHtml: string;
  readonly canonicalOrigin: string;
  readonly staticSlices: readonly string[];
  readonly slots: readonly CompiledSlot[];
}

function serializeJsonLd(value: unknown): string {
  return JSON.stringify(value, null, 2)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function buildHtmlOpenTag(rawAttrs: string | undefined, locale: SocialLocale): string {
  const dir = locale === "en" ? "ltr" : "rtl";
  let attrs = rawAttrs ?? "";
  if (/\blang=["'][^"']*["']/i.test(attrs)) {
    attrs = attrs.replace(/\blang=["'][^"']*["']/i, `lang="${locale}"`);
  } else {
    attrs = `${attrs} lang="${locale}"`;
  }
  if (/\bdir=["'][^"']*["']/i.test(attrs)) {
    attrs = attrs.replace(/\bdir=["'][^"']*["']/i, `dir="${dir}"`);
  } else {
    attrs = `${attrs} dir="${dir}"`;
  }
  return `<html${attrs}>`;
}

function renderHeadTag(kind: HeadTagSlotKind, metadata: SocialPreviewMetadata): string {
  switch (kind) {
    case "manifest":
      return '<link rel="manifest" href="/manifest.en.webmanifest" />';
    case "title":
      return `<title>${escapeHtml(metadata.title)}</title>`;
    case "description":
      return `<meta name="description" content="${escapeHtml(metadata.description)}" />`;
    case "canonical":
      return `<link rel="canonical" href="${escapeHtml(metadata.canonicalUrl)}" />`;
    case "ogUrl":
      return `<meta property="og:url" content="${escapeHtml(metadata.ogUrl)}" />`;
    case "ogLocale":
      return `<meta property="og:locale" content="${escapeHtml(metadata.ogLocale)}" />`;
    case "ogLocaleAlternate":
      return `<meta property="og:locale:alternate" content="${escapeHtml(metadata.ogLocaleAlternate)}" />`;
    case "ogTitle":
      return `<meta property="og:title" content="${escapeHtml(metadata.ogTitle)}" />`;
    case "ogDescription":
      return `<meta property="og:description" content="${escapeHtml(metadata.ogDescription)}" />`;
    case "ogImage":
      return `<meta property="og:image" content="${escapeHtml(metadata.ogImageUrl)}" />`;
    case "ogImageSecureUrl":
      return `<meta property="og:image:secure_url" content="${escapeHtml(metadata.ogImageUrl)}" />`;
    case "ogImageAlt":
      return `<meta property="og:image:alt" content="${escapeHtml(metadata.ogImageAlt)}" />`;
    case "twitterTitle":
      return `<meta name="twitter:title" content="${escapeHtml(metadata.twitterTitle)}" />`;
    case "twitterDescription":
      return `<meta name="twitter:description" content="${escapeHtml(metadata.twitterDescription)}" />`;
    case "twitterImage":
      return `<meta name="twitter:image" content="${escapeHtml(metadata.twitterImageUrl)}" />`;
    case "twitterImageAlt":
      return `<meta name="twitter:image:alt" content="${escapeHtml(metadata.twitterImageAlt)}" />`;
  }
}

function renderSlot(slot: CompiledSlot, metadata: SocialPreviewMetadata): string {
  switch (slot.kind) {
    case "html":
      return metadata.locale === "en" ? slot.enTag : slot.heTag;
    case "manifest":
      return metadata.locale === "en"
        ? '<link rel="manifest" href="/manifest.en.webmanifest" />'
        : slot.originalTag;
    case "jsonLd": {
      const record: Record<string, unknown> = {
        ...slot.baseRecord,
        url: metadata.canonicalUrl,
        image: metadata.ogImageUrl,
        description: metadata.description,
        inLanguage: metadata.locale,
      };
      const formatted = serializeJsonLd(record)
        .split("\n")
        .map((line) => `    ${line}`)
        .join("\n");
      return `${slot.openTag}\n${formatted}\n  ${slot.closeTag}`;
    }
    case "closeHead": {
      let inserted = "";
      for (const kind of slot.missingHeadTags) {
        if (kind === "manifest" && metadata.locale !== "en") {
          continue;
        }
        inserted += `  ${renderHeadTag(kind, metadata)}\n`;
      }
      return inserted;
    }
    default:
      return renderHeadTag(slot.kind, metadata);
  }
}

/**
 * Pre-compiles `index.html` once into static slices and dynamic head slots,
 * resolving `canonicalOrigin` and parsing the base JSON-LD object once.
 * Minimal fixtures that omit head tags automatically fall back to inserting
 * missing tags immediately before `</head>`.
 */
export function compileSocialPreviewTemplate(
  html: string,
  options?: { readonly canonicalOrigin?: string | null },
): CompiledSocialPreviewTemplate {
  const canonicalOrigin = resolveCanonicalOrigin(html, options?.canonicalOrigin);
  const matchedSpans: {
    readonly start: number;
    readonly end: number;
    readonly slot: CompiledSlot;
  }[] = [];
  const missingHeadTags: HeadTagSlotKind[] = [];

  const htmlMatch = HTML_OPEN_TAG_PATTERN.exec(html);
  if (htmlMatch) {
    matchedSpans.push({
      start: htmlMatch.index,
      end: htmlMatch.index + htmlMatch[0].length,
      slot: {
        kind: "html",
        enTag: buildHtmlOpenTag(htmlMatch[1], "en"),
        heTag: buildHtmlOpenTag(htmlMatch[1], "he"),
      },
    });
  }

  for (const spec of HEAD_TAG_SPECS) {
    const match = spec.pattern.exec(html);
    if (match) {
      matchedSpans.push({
        start: match.index,
        end: match.index + match[0].length,
        slot:
          spec.kind === "manifest"
            ? { kind: "manifest", originalTag: match[0] }
            : { kind: spec.kind },
      });
    } else {
      missingHeadTags.push(spec.kind);
    }
  }

  const jsonLdMatch = JSON_LD_SCRIPT_PATTERN.exec(html);
  if (jsonLdMatch?.[1] && jsonLdMatch[2] !== undefined && jsonLdMatch[3]) {
    try {
      const parsed = JSON.parse(jsonLdMatch[2]) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        matchedSpans.push({
          start: jsonLdMatch.index,
          end: jsonLdMatch.index + jsonLdMatch[0].length,
          slot: {
            kind: "jsonLd",
            openTag: jsonLdMatch[1],
            closeTag: jsonLdMatch[3],
            baseRecord: parsed as Record<string, unknown>,
          },
        });
      }
    } catch {
      // benign-catch: preserve original JSON-LD block untouched if not valid JSON
    }
  }

  if (missingHeadTags.length > 0) {
    const closeHeadMatch = CLOSE_HEAD_TAG_PATTERN.exec(html);
    if (closeHeadMatch) {
      matchedSpans.push({
        start: closeHeadMatch.index,
        end: closeHeadMatch.index,
        slot: {
          kind: "closeHead",
          missingHeadTags,
        },
      });
    }
  }

  matchedSpans.sort((a, b) => a.start - b.start || a.end - b.end);

  const staticSlices: string[] = [];
  const slots: CompiledSlot[] = [];
  let cursor = 0;

  for (const span of matchedSpans) {
    if (span.start < cursor) {
      continue;
    }
    staticSlices.push(html.slice(cursor, span.start));
    slots.push(span.slot);
    cursor = span.end;
  }
  staticSlices.push(html.slice(cursor));

  return {
    rawHtml: html,
    canonicalOrigin,
    staticSlices,
    slots,
  };
}

/**
 * Renders a pre-compiled `index.html` template for an already-parsed social
 * query without running full-document regex passes or `JSON.parse`.
 */
export function renderSocialPreviewTemplate(
  template: CompiledSocialPreviewTemplate,
  query: ParsedSocialQuery,
): string {
  const metadata = buildSocialPreviewMetadataFromQuery(query, template.canonicalOrigin);
  if (!metadata) {
    return template.rawHtml;
  }

  let output = template.staticSlices[0] ?? "";
  for (let i = 0; i < template.slots.length; i++) {
    const slot = template.slots[i];
    if (slot) {
      output += renderSlot(slot, metadata);
    }
    output += template.staticSlices[i + 1] ?? "";
  }
  return output;
}

/**
 * Rewrites `<html lang dir>`, `<head>` Open Graph, Twitter Card, `<title>`,
 * description, `<link rel="manifest">`, `<link rel="canonical">`, and
 * `application/ld+json` tags for the given request query string.
 * Returns `html` unchanged when no recognized valid query parameters are present.
 */
export function rewriteSocialPreviewHtml(
  html: string,
  searchParams: URLSearchParams,
  options?: { readonly canonicalOrigin?: string | null },
): string {
  if (searchParams.entries().next().done) {
    return html;
  }

  const parsed = parseSocialQuery(searchParams);
  if (!hasDynamicSocialQuery(parsed)) {
    return html;
  }

  const compiled = compileSocialPreviewTemplate(html, options);
  return renderSocialPreviewTemplate(compiled, parsed);
}
