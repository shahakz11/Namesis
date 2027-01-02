/**
 * Search text normalization and bilingual alias indexing for the compact country picker.
 */

import { getCountryBootMeta } from "@/data/countryBootMeta";
import type { GameCountry } from "@/types";
import type { CountryPickerOption } from "./countryPickerInline";

const STRIP_DIACRITICS_AND_QUOTES_RE = /[\u0300-\u036f"'\u05f3\u05f4\u2018\u2019\u201c\u201d]/g;
const WHITESPACE_RUN_RE = /\s+/g;

const COUNTRY_SEARCH_ALIASES: Readonly<Record<GameCountry, readonly string[]>> = {
  IL: [],
  US: ["ארצות הברית", "United States"],
  GB: ["United Kingdom"],
  FR: [],
  CA: [],
  IE: ["Éire"],
  CH: ["שוויץ", "Suisse", "Schweiz", "Svizzera"],
  AT: ["Österreich"],
};

export function normalizeCountrySearchText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(STRIP_DIACRITICS_AND_QUOTES_RE, "")
    .toLowerCase()
    .trim()
    .replace(WHITESPACE_RUN_RE, " ");
}

export function buildCountrySearchTerms(
  option: Pick<CountryPickerOption<string>, "code" | "shortLabel" | "searchTerms">,
): readonly string[] {
  const terms = [
    normalizeCountrySearchText(option.shortLabel),
    normalizeCountrySearchText(option.code),
  ];
  const seen = new Set(terms);
  const push = (raw: string): void => {
    const normalized = normalizeCountrySearchText(raw);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      terms.push(normalized);
    }
  };
  if (Object.hasOwn(COUNTRY_SEARCH_ALIASES, option.code)) {
    const code = option.code as GameCountry;
    const { bootCopy } = getCountryBootMeta(code);
    push(bootCopy.he.short);
    push(bootCopy.en.short);
    for (const alias of COUNTRY_SEARCH_ALIASES[code]) push(alias);
  }
  if (option.searchTerms) {
    for (const term of option.searchTerms) push(term);
  }
  return terms;
}

export function matchesCountrySearchTerms(
  terms: readonly string[],
  query: string,
  typeahead = false,
): boolean {
  const normalized = typeahead ? query : normalizeCountrySearchText(query);
  if (!normalized) return !typeahead && !query.trim();
  return terms.some((term, idx) =>
    typeahead
      ? term.startsWith(normalized)
      : idx < 2
        ? term.includes(normalized)
        : term.startsWith(normalized) || term.includes(` ${normalized}`),
  );
}
