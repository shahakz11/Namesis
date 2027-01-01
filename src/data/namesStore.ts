/**
 * Lightweight country-keyed dataset cache and metadata constants.
 *
 * Kept free of dynamic dataset loaders so initial entry chunks importing
 * `getLoadedNamesDb` or `NAMES_DB_COUNT` never pull async loader code into
 * the initial bundle.
 */

import { type CountryCode, DEFAULT_COUNTRY_CODE } from "@/types";
import type { SortedNamesTable } from "./binaryNamesCodec";

export { type CountryCode, DEFAULT_COUNTRY_CODE, type SortedNamesTable };

export const NAMES_DB_COUNT = 19734 as const;

export const US_NAMES_DB_COUNT = 105937 as const;

export const UNISEX_NAMES_COUNT = 333 as const;

export const NAMES_DB_META = /* @__PURE__ */ Object.freeze({
  count: 19734,
  unisexCount: 333,
  minCount: 5,
  maxCount: 130529,
});

export const loadedNamesDbByCountry = /* @__PURE__ */ new Map<
  CountryCode,
  Readonly<Record<string, number>>
>();
export const pendingNamesDbByCountry = /* @__PURE__ */ new Map<
  CountryCode,
  Promise<Readonly<Record<string, number>>>
>();
export const loadedNamesTableByCountry = /* @__PURE__ */ new Map<CountryCode, SortedNamesTable>();
export const pendingNamesTableByCountry = /* @__PURE__ */ new Map<
  CountryCode,
  Promise<SortedNamesTable>
>();

/**
 * Registers an already-loaded bundled names dataset for a country
 * (defaults to `"IL"` for backward compatibility, e.g. from `namesDb.ts`).
 */
export function registerLoadedNamesDb(data: Readonly<Record<string, number>>): void;
export function registerLoadedNamesDb(
  country: CountryCode,
  data: Readonly<Record<string, number>>,
): void;
export function registerLoadedNamesDb(
  countryOrData: CountryCode | Readonly<Record<string, number>>,
  maybeData?: Readonly<Record<string, number>>,
): void {
  const country = typeof countryOrData === "string" ? countryOrData : DEFAULT_COUNTRY_CODE;
  const data = typeof countryOrData === "string" ? maybeData : countryOrData;
  if (!data) {
    throw new Error(`Missing dataset for country "${country}"`);
  }
  loadedNamesDbByCountry.set(country, data);
  loadedNamesTableByCountry.delete(country);
  pendingNamesTableByCountry.delete(country);
}

/**
 * Returns the cached bundled names dataset for `country` (defaults to `"IL"`)
 * if it has already been loaded as a plain record.
 */
export function getLoadedNamesDb(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): Readonly<Record<string, number>> | null {
  return loadedNamesDbByCountry.get(country) ?? null;
}

/**
 * Returns the cached sorted parallel-array names table for `country` if it has
 * already been loaded.
 */
export function getLoadedNamesTable(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): SortedNamesTable | null {
  return loadedNamesTableByCountry.get(country) ?? null;
}

/**
 * Test-only helper to clear cached country datasets and in-flight promises.
 */
export function __resetLoadedNamesDbForTests(country?: CountryCode): void {
  if (country !== undefined) {
    loadedNamesDbByCountry.delete(country);
    pendingNamesDbByCountry.delete(country);
    loadedNamesTableByCountry.delete(country);
    pendingNamesTableByCountry.delete(country);
    return;
  }
  loadedNamesDbByCountry.clear();
  pendingNamesDbByCountry.clear();
  loadedNamesTableByCountry.clear();
  pendingNamesTableByCountry.clear();
}
