/**
 * Self-contained server-side Open Graph, Twitter Card, and canonical metadata
 * rewriter for shared Namesis links (`?daily=`, `?preset=`, `?room=`, `?country=`, `?lang=`).
 *
 * Kept intentionally free of `src/` imports so `tsconfig.server.json`
 * (`rootDir: "server"`) compiles cleanly with zero extra runtime dependencies.
 */

export const DEFAULT_CANONICAL_ORIGIN = "https://namesis.netlify.app";
export const MAX_DAILY_CHALLENGE_TARGET_SCORE = 100_000;
export const MAX_CHALLENGER_NAME_LENGTH = 18;
export const MAX_RULE_PRESET_NAME_LENGTH = 24;
export const RULE_PRESET_BIT_COUNT = 17;
export const MAX_RULE_PRESET_MASK = (1 << RULE_PRESET_BIT_COUNT) - 1;

export type SocialGameCountry = "IL" | "US";
export type SocialLocale = "he" | "en";

export interface ParsedDailyChallengeParams {
  readonly dateKey: string;
  readonly country: SocialGameCountry;
  readonly targetScore: number;
  readonly challengerName?: string;
}

export interface ParsedRulePresetParams {
  readonly maskHex: string;
  readonly country: SocialGameCountry;
  readonly ruleCount: number;
  readonly name?: string;
}

export interface ParsedSocialQuery {
  readonly daily: ParsedDailyChallengeParams | null;
  readonly preset: ParsedRulePresetParams | null;
  readonly roomCode: string | null;
  readonly country: SocialGameCountry | null;
  readonly lang: SocialLocale | null;
}

export interface SocialPreviewMetadata {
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
 * Resolves the canonical origin from an explicit/env origin first, then from the
 * built HTML `<link rel="canonical">` tag, falling back to `DEFAULT_CANONICAL_ORIGIN`.
 */
export function resolveCanonicalOrigin(
  html?: string,
  rawOrigin: string | null | undefined = process.env["VITE_CANONICAL_ORIGIN"],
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
  return normalized === "IL" || normalized === "US" ? normalized : null;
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

function sanitizeChallengerName(raw: string | null): string | null | undefined {
  if (raw === null) return undefined;
  if (UNSAFE_CHALLENGER_NAME_PATTERN.test(raw)) {
    return null;
  }
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  return collapsed.slice(0, MAX_CHALLENGER_NAME_LENGTH);
}

function sanitizeRulePresetName(raw: string | null): string | null | undefined {
  if (raw === null) return undefined;
  if (UNSAFE_CHALLENGER_NAME_PATTERN.test(raw)) {
    return null;
  }
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  return collapsed.slice(0, MAX_RULE_PRESET_NAME_LENGTH);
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

  const safeName = sanitizeRulePresetName(searchParams.get("n"));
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

  const safeBy = sanitizeChallengerName(searchParams.get("by"));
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

const IMAGE_ALT_EN =
  "Namesis — Real-time rare names party game powered by official U.S. SSA and Israeli CBS name registries";
const IMAGE_ALT_HE =
  "Namesis — משחק מסיבות בזמן אמת לבחירת השם הכי נדיר | Real-time rare names party game";

/**
 * Builds localized social preview metadata for validated query parameters.
 * Returns `null` when no recognized dynamic preview parameters are present so
 * callers can serve the default Hebrew-first HTML verbatim.
 */
export function buildSocialPreviewMetadata(
  searchParams: URLSearchParams,
  origin: string,
): SocialPreviewMetadata | null {
  const parsed = parseSocialQuery(searchParams);
  const rootUrl = `${origin}/`;

  if (parsed.daily) {
    const { dateKey, country, targetScore, challengerName } = parsed.daily;
    const locale: SocialLocale = parsed.lang ?? (country === "US" ? "en" : "he");
    const isEnglish = locale === "en";
    const imageUrl = `${origin}/${isEnglish ? "og-image-en.jpg" : "og-image.jpg"}`;
    const imageAlt = isEnglish ? IMAGE_ALT_EN : IMAGE_ALT_HE;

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

    const countryLabelEn = country === "US" ? "U.S." : "Israeli";
    const countryLabelHe = country === "US" ? "ארה״ב" : "ישראל";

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

    return {
      locale,
      title,
      description,
      canonicalUrl: rootUrl,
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

  if (parsed.preset) {
    const { maskHex, country, ruleCount, name } = parsed.preset;
    const locale: SocialLocale = parsed.lang ?? (country === "US" ? "en" : "he");
    const isEnglish = locale === "en";
    const imageUrl = `${origin}/${isEnglish ? "og-image-en.jpg" : "og-image.jpg"}`;
    const imageAlt = isEnglish ? IMAGE_ALT_EN : IMAGE_ALT_HE;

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

    const countryLabelEn = country === "US" ? "U.S." : "Israeli";
    const countryLabelHe = country === "US" ? "ארה״ב" : "ישראל";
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

    return {
      locale,
      title,
      description,
      canonicalUrl: rootUrl,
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

  if (parsed.roomCode) {
    const roomCode = parsed.roomCode;
    const locale: SocialLocale = parsed.lang ?? (parsed.country === "US" ? "en" : "he");
    const isEnglish = locale === "en";
    const imageUrl = `${origin}/${isEnglish ? "og-image-en.jpg" : "og-image.jpg"}`;
    const imageAlt = isEnglish ? IMAGE_ALT_EN : IMAGE_ALT_HE;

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

    return {
      locale,
      title,
      description,
      canonicalUrl: rootUrl,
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

  if (parsed.lang === "en" || parsed.country === "US") {
    const isEnglish = parsed.lang !== "he";
    const locale: SocialLocale = isEnglish ? "en" : "he";
    const imageUrl = `${origin}/${isEnglish ? "og-image-en.jpg" : "og-image.jpg"}`;
    const imageAlt = isEnglish ? IMAGE_ALT_EN : IMAGE_ALT_HE;

    const selfSearch = new URLSearchParams();
    if (parsed.country === "US") {
      selfSearch.set("country", "US");
    }
    if (parsed.lang === "en") {
      selfSearch.set("lang", "en");
    } else if (parsed.lang === "he") {
      selfSearch.set("lang", "he");
    }
    const selfUrl = `${rootUrl}?${selfSearch.toString()}`;
    const canonicalUrl = isEnglish ? `${rootUrl}?lang=en` : rootUrl;

    const title = isEnglish
      ? parsed.country === "US"
        ? "Namesis — U.S. Rare Names Party Game"
        : "Namesis — The Rare Names Party Game"
      : "Namesis — משחק השמות הנדירים (מאגר ארה״ב)";

    const description = isEnglish
      ? parsed.country === "US"
        ? "Real-time multiplayer party game powered by U.S. SSA baby name data. Pick the rarest real first name across 5 timed rounds — duplicate guesses score 0!"
        : "Real-time multiplayer rare names party game. Pick the rarest real first name across 5 timed rounds and beat your friends — duplicate guesses score 0!"
      : "משחק מסיבות בזמן אמת עם מאגר השמות הרשמי של ארה״ב (SSA) — בחרו את השם הפרטי הכי נדיר ונצחו את החברים!";

    return {
      locale,
      title,
      description,
      canonicalUrl,
      ogUrl: selfUrl,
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

  return null;
}

function upsertHeadTag(html: string, pattern: RegExp, replacement: string): string {
  if (pattern.test(html)) {
    return html.replace(pattern, () => replacement);
  }
  return html.replace(/<\/head>/i, (closeHead) => `  ${replacement}\n${closeHead}`);
}

function serializeJsonLd(value: unknown): string {
  return JSON.stringify(value, null, 2)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function rewriteHtmlLangDir(html: string, locale: SocialLocale): string {
  const dir = locale === "en" ? "ltr" : "rtl";
  return html.replace(/<html(\s[^>]*)?>/i, (_match, rawAttrs?: string) => {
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
  });
}

function rewriteJsonLd(html: string, metadata: SocialPreviewMetadata): string {
  return html.replace(
    /(<script\s+type=["']application\/ld\+json["'][^>]*>)([\s\S]*?)(<\/script>)/i,
    (fullMatch, openTag: string, jsonBody: string, closeTag: string) => {
      try {
        const parsed = JSON.parse(jsonBody) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return fullMatch;
        }
        const record = parsed as Record<string, unknown>;
        record["url"] = metadata.canonicalUrl;
        record["image"] = metadata.ogImageUrl;
        record["description"] = metadata.description;
        record["inLanguage"] = metadata.locale;
        const formatted = serializeJsonLd(record)
          .split("\n")
          .map((line) => `    ${line}`)
          .join("\n");
        return `${openTag}\n${formatted}\n  ${closeTag}`;
      } catch {
        // benign-catch: preserve original JSON-LD block untouched if not valid JSON
        return fullMatch;
      }
    },
  );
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
  if ([...searchParams.keys()].length === 0) {
    return html;
  }

  const origin = resolveCanonicalOrigin(html, options?.canonicalOrigin);
  const metadata = buildSocialPreviewMetadata(searchParams, origin);
  if (!metadata) {
    return html;
  }

  let next = rewriteHtmlLangDir(html, metadata.locale);

  if (metadata.locale === "en") {
    next = upsertHeadTag(
      next,
      MANIFEST_LINK_PATTERN,
      '<link rel="manifest" href="/manifest.en.webmanifest" />',
    );
  }

  next = upsertHeadTag(
    next,
    /<title>[\s\S]*?<\/title>/i,
    `<title>${escapeHtml(metadata.title)}</title>`,
  );
  next = upsertHeadTag(
    next,
    /<meta\s+[^>]*name=["']description["'][^>]*>/i,
    `<meta name="description" content="${escapeHtml(metadata.description)}" />`,
  );
  next = upsertHeadTag(
    next,
    CANONICAL_LINK_PATTERN,
    `<link rel="canonical" href="${escapeHtml(metadata.canonicalUrl)}" />`,
  );
  next = upsertHeadTag(
    next,
    /<meta\s+[^>]*property=["']og:url["'][^>]*>/i,
    `<meta property="og:url" content="${escapeHtml(metadata.ogUrl)}" />`,
  );
  next = upsertHeadTag(
    next,
    /<meta\s+[^>]*property=["']og:locale["'][^>]*>/i,
    `<meta property="og:locale" content="${escapeHtml(metadata.ogLocale)}" />`,
  );
  next = upsertHeadTag(
    next,
    /<meta\s+[^>]*property=["']og:locale:alternate["'][^>]*>/i,
    `<meta property="og:locale:alternate" content="${escapeHtml(metadata.ogLocaleAlternate)}" />`,
  );
  next = upsertHeadTag(
    next,
    /<meta\s+[^>]*property=["']og:title["'][^>]*>/i,
    `<meta property="og:title" content="${escapeHtml(metadata.ogTitle)}" />`,
  );
  next = upsertHeadTag(
    next,
    /<meta\s+[^>]*property=["']og:description["'][^>]*>/i,
    `<meta property="og:description" content="${escapeHtml(metadata.ogDescription)}" />`,
  );
  next = upsertHeadTag(
    next,
    /<meta\s+[^>]*property=["']og:image["'][^>]*>/i,
    `<meta property="og:image" content="${escapeHtml(metadata.ogImageUrl)}" />`,
  );
  next = upsertHeadTag(
    next,
    /<meta\s+[^>]*property=["']og:image:secure_url["'][^>]*>/i,
    `<meta property="og:image:secure_url" content="${escapeHtml(metadata.ogImageUrl)}" />`,
  );
  next = upsertHeadTag(
    next,
    /<meta\s+[^>]*property=["']og:image:alt["'][^>]*>/i,
    `<meta property="og:image:alt" content="${escapeHtml(metadata.ogImageAlt)}" />`,
  );
  next = upsertHeadTag(
    next,
    /<meta\s+[^>]*name=["']twitter:title["'][^>]*>/i,
    `<meta name="twitter:title" content="${escapeHtml(metadata.twitterTitle)}" />`,
  );
  next = upsertHeadTag(
    next,
    /<meta\s+[^>]*name=["']twitter:description["'][^>]*>/i,
    `<meta name="twitter:description" content="${escapeHtml(metadata.twitterDescription)}" />`,
  );
  next = upsertHeadTag(
    next,
    /<meta\s+[^>]*name=["']twitter:image["'][^>]*>/i,
    `<meta name="twitter:image" content="${escapeHtml(metadata.twitterImageUrl)}" />`,
  );
  next = upsertHeadTag(
    next,
    /<meta\s+[^>]*name=["']twitter:image:alt["'][^>]*>/i,
    `<meta name="twitter:image:alt" content="${escapeHtml(metadata.twitterImageAlt)}" />`,
  );

  next = rewriteJsonLd(next, metadata);

  return next;
}
