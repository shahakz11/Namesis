/**
 * Search text normalization and bilingual alias indexing for the compact country picker.
 */

import { getCountryBootMeta } from "@/data/countryBootMeta";
import type { GameCountry } from "@/types";
import type { CountryPickerOption } from "./countryPickerInline";

const STRIP_DIACRITICS_AND_QUOTES_RE = /[\u0300-\u036f"'\u05f3\u05f4\u2018-\u201d]/g;

const COUNTRY_SEARCH_ALIASES: Readonly<Record<GameCountry, string>> = {
  IL: "",
  US: "ארצות הברית|united states",
  GB: "united kingdom",
  FR: "",
  CA: "",
  IE: "eire",
  CH: "שוויץ|suisse|schweiz|svizzera",
  AT: "osterreich",
};

export function normalizeCountrySearchText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(STRIP_DIACRITICS_AND_QUOTES_RE, "")
    .toLowerCase()
    .trim()
    .replace(/\s+/g, " ");
}

export function buildCountrySearchTerms(
  option: Pick<CountryPickerOption<string>, "code" | "shortLabel" | "searchTerms">,
): readonly string[] {
  const terms = [
    normalizeCountrySearchText(option.shortLabel),
    normalizeCountrySearchText(option.code),
  ];
  const push = (raw: string): void => {
    const normalized = normalizeCountrySearchText(raw);
    if (normalized && !terms.includes(normalized)) terms.push(normalized);
  };
  if (Object.hasOwn(COUNTRY_SEARCH_ALIASES, option.code)) {
    const code = option.code as GameCountry;
    const { bootCopy } = getCountryBootMeta(code);
    push(bootCopy.he.short);
    push(bootCopy.en.short);
    for (const alias of COUNTRY_SEARCH_ALIASES[code].split("|")) push(alias);
  }
  for (const term of option.searchTerms ?? []) push(term);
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
