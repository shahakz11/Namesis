/**
 * Curated bilingual friendly nickname generator for Namesis (`"he"` | `"en"`).
 *
 * - Produces family-safe, classroom-ready adjective + noun pairs in both locales.
 * - Guarantees every generated pair is 2–18 characters long.
 * - Never repeats the excluded/current nickname on consecutive rolls.
 */

import type { Player, UiLocale } from "@/types";

export const MIN_FRIENDLY_NICKNAME_LENGTH = 2;
export const MAX_FRIENDLY_NICKNAME_LENGTH = 18;
export const MAX_NICKNAME_REROLLS = 3;

export interface FriendlyNicknamePool {
  readonly adjectives: readonly string[];
  readonly nouns: readonly string[];
}

export const FRIENDLY_NICKNAME_POOLS: Readonly<Record<UiLocale, FriendlyNicknamePool>> =
  Object.freeze({
    en: Object.freeze({
      adjectives: Object.freeze([
        "Lucky",
        "Brave",
        "Clever",
        "Sunny",
        "Swift",
        "Bright",
        "Jolly",
        "Cosmic",
        "Mighty",
        "Gentle",
        "Bold",
        "Calm",
        "Witty",
        "Zesty",
        "Nimble",
        "Happy",
        "Sparkly",
        "Breezy",
        "Golden",
        "Lively",
      ]),
      nouns: Object.freeze([
        "Falcon",
        "Fox",
        "Panda",
        "Otter",
        "Koala",
        "Owl",
        "Tiger",
        "Dolphin",
        "Robin",
        "Badger",
        "Rabbit",
        "Turtle",
        "Puffin",
        "Lynx",
        "Gecko",
        "Bison",
        "Toucan",
        "Alpaca",
        "Walrus",
        "Sparrow",
      ]),
    }),
    he: Object.freeze({
      adjectives: Object.freeze([
        "זריז",
        "חכם",
        "אמיץ",
        "עליז",
        "זוהר",
        "שמח",
        "חמוד",
        "נבון",
        "מהיר",
        "שובב",
        "נועז",
        "רגוע",
        "קופצני",
        "חברותי",
        "נוצץ",
        "מבריק",
        "יצירתי",
        "אנרגטי",
        "נחמד",
        "אדיב",
      ]),
      nouns: Object.freeze([
        "שועל",
        "נץ",
        "ינשוף",
        "דולפין",
        "דוב",
        "נמר",
        "צב",
        "תוכי",
        "ארנב",
        "אריה",
        "זאב",
        "לווייתן",
        "פיל",
        "פינגווין",
        "אייל",
        "בז",
        "סנאי",
        "קיפוד",
        "ברבור",
        "יגואר",
      ]),
    }),
  });

export interface GenerateFriendlyNicknameOptions {
  /** Single nickname or list of nicknames to avoid repeating (case-insensitive). */
  exclude?: string | readonly string[];
  /** Injectable PRNG returning a number in `[0, 1)`. Defaults to `Math.random`. */
  rng?: () => number;
}

function formatPair(locale: UiLocale, adjective: string, noun: string): string {
  return locale === "he" ? `${noun} ${adjective}` : `${adjective} ${noun}`;
}

function normalizeNicknameKey(nickname: string): string {
  return nickname.trim().replace(/\s+/g, " ").toLowerCase();
}

function toExcludedSet(exclude?: string | readonly string[]): Set<string> {
  const excluded = new Set<string>();
  if (!exclude) return excluded;
  if (typeof exclude === "string") {
    const key = normalizeNicknameKey(exclude);
    if (key) excluded.add(key);
    return excluded;
  }
  for (const item of exclude) {
    const key = normalizeNicknameKey(item);
    if (key) excluded.add(key);
  }
  return excluded;
}

function pickIndex(len: number, rng: () => number): number {
  const raw = rng();
  const clamped = Number.isFinite(raw) ? Math.min(0.999999999999, Math.max(0, raw)) : 0;
  return Math.floor(clamped * len);
}

/**
 * Generates a curated family-safe nickname in `locale` (`"he"` | `"en"`),
 * guaranteed to be 2–18 characters long and never repeating any excluded value
 * whenever at least one non-excluded combination exists.
 */
export function generateFriendlyNickname(
  locale: UiLocale = "he",
  options: GenerateFriendlyNicknameOptions = {},
): string {
  const resolvedLocale: UiLocale = locale === "en" ? "en" : "he";
  const pool = FRIENDLY_NICKNAME_POOLS[resolvedLocale];
  const rng = options.rng ?? Math.random;
  const excluded = toExcludedSet(options.exclude);

  const adjLen = pool.adjectives.length;
  const nounLen = pool.nouns.length;
  const startAdj = pickIndex(adjLen, rng);
  const startNoun = pickIndex(nounLen, rng);

  const firstAdj = pool.adjectives[0] ?? "";
  const firstNoun = pool.nouns[0] ?? "";

  // Fast path: try up to 12 random samples first
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const adjIdx = attempt === 0 ? startAdj : pickIndex(adjLen, rng);
    const nounIdx = attempt === 0 ? startNoun : pickIndex(nounLen, rng);
    const adj = pool.adjectives[adjIdx] ?? firstAdj;
    const noun = pool.nouns[nounIdx] ?? firstNoun;
    const candidate = formatPair(resolvedLocale, adj, noun);
    if (
      candidate.length >= MIN_FRIENDLY_NICKNAME_LENGTH &&
      candidate.length <= MAX_FRIENDLY_NICKNAME_LENGTH &&
      !excluded.has(normalizeNicknameKey(candidate))
    ) {
      return candidate;
    }
  }

  // Deterministic scan fallback so consecutive rolls never repeat an excluded value
  for (let offsetA = 0; offsetA < adjLen; offsetA += 1) {
    const adj = pool.adjectives[(startAdj + offsetA) % adjLen] ?? firstAdj;
    for (let offsetN = 0; offsetN < nounLen; offsetN += 1) {
      const noun = pool.nouns[(startNoun + offsetN) % nounLen] ?? firstNoun;
      const candidate = formatPair(resolvedLocale, adj, noun);
      if (
        candidate.length >= MIN_FRIENDLY_NICKNAME_LENGTH &&
        candidate.length <= MAX_FRIENDLY_NICKNAME_LENGTH &&
        !excluded.has(normalizeNicknameKey(candidate))
      ) {
        return candidate;
      }
    }
  }

  const fallbackAdj = pool.adjectives[startAdj] ?? firstAdj;
  const fallbackNoun = pool.nouns[startNoun] ?? firstNoun;
  return formatPair(resolvedLocale, fallbackAdj, fallbackNoun);
}

const CURATED_NICKNAME_SETS: Readonly<Record<UiLocale, ReadonlySet<string>>> = (() => {
  const buildSet = (locale: UiLocale): ReadonlySet<string> => {
    const pool = FRIENDLY_NICKNAME_POOLS[locale];
    const set = new Set<string>();
    for (const adj of pool.adjectives) {
      for (const noun of pool.nouns) {
        set.add(normalizeNicknameKey(formatPair(locale, adj, noun)));
      }
    }
    return set;
  };
  return Object.freeze({
    he: buildSet("he"),
    en: buildSet("en"),
  });
})();

const DISAMBIGUATION_SUFFIX_RE = /\s+\d+$/;

/**
 * Returns `true` when `nickname` matches a curated friendly nickname pair
 * (optionally followed by a numeric disambiguation suffix such as `" 2"`).
 */
export function isCuratedFriendlyNickname(nickname: string, locale?: UiLocale): boolean {
  const normalized = normalizeNicknameKey(nickname);
  if (!normalized) return false;
  const base = normalized.replace(DISAMBIGUATION_SUFFIX_RE, "");
  if (locale) {
    return CURATED_NICKNAME_SETS[locale].has(base);
  }
  return CURATED_NICKNAME_SETS.he.has(base) || CURATED_NICKNAME_SETS.en.has(base);
}

export interface PickUniqueFriendlyNicknameOptions {
  excludePlayerId?: string;
  excludeNicknames?: readonly string[];
  rng?: () => number;
}

/**
 * Picks a curated nickname in `locale` avoiding all existing room players'
 * nicknames (except `excludePlayerId`) plus any extra `excludeNicknames`.
 */
export function pickUniqueFriendlyNickname(
  players: Readonly<Record<string, Pick<Player, "id" | "nickname">>>,
  locale: UiLocale = "he",
  options: PickUniqueFriendlyNicknameOptions = {},
): string {
  const excluded: string[] = [];
  for (const player of Object.values(players)) {
    if (options.excludePlayerId && player.id === options.excludePlayerId) continue;
    excluded.push(player.nickname);
  }
  if (options.excludeNicknames) {
    for (const nick of options.excludeNicknames) {
      if (nick) excluded.push(nick);
    }
  }
  return generateFriendlyNickname(locale, {
    exclude: excluded,
    rng: options.rng,
  });
}
