/**
 * Lightweight CBS (למ"ס) metadata and country-keyed lazy dataset loader so Home
 * screen and Israel sessions never pull bundled name datasets, unisex name sets,
 * or U.S. SSA assets into the initial bundle.
 */

import { type CountryCode, DEFAULT_COUNTRY_CODE } from "@/types";

export { type CountryCode, DEFAULT_COUNTRY_CODE };

export const NAMES_DB_COUNT = 19734 as const;

export const UNISEX_NAMES_COUNT = 333 as const;

export const NAMES_DB_META = Object.freeze({
  count: 19734,
  unisexCount: 333,
  minCount: 5,
  maxCount: 130529,
});
const loadedNamesDbByCountry = new Map<CountryCode, Readonly<Record<string, number>>>();
const pendingNamesDbByCountry = new Map<CountryCode, Promise<Readonly<Record<string, number>>>>();

async function fetchCountryNamesDb(
  country: CountryCode,
): Promise<Readonly<Record<string, number>>> {
  if (country === "US") {
    const mod = await import("./usa/loadUsaNamesDb");
    return mod.loadUsaNamesDbData();
  }
  const mod = await import("./namesDbData.json");
  const raw = (mod.default ?? mod) as Record<string, number>;
  return Object.freeze(raw);
}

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
  if (typeof countryOrData === "string") {
    if (!maybeData) {
      throw new Error(`Missing dataset for country "${countryOrData}"`);
    }
    loadedNamesDbByCountry.set(countryOrData, maybeData);
    return;
  }
  loadedNamesDbByCountry.set(DEFAULT_COUNTRY_CODE, countryOrData);
}

/**
 * Returns the cached bundled names dataset for `country` (defaults to `"IL"`)
 * if it has already been loaded.
 */
export function getLoadedNamesDb(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): Readonly<Record<string, number>> | null {
  return loadedNamesDbByCountry.get(country) ?? null;
}

/**
 * Lazily loads the bundled names dataset for `country` (defaults to `"IL"`) via
 * dynamic `import()` so each country's dataset stays in its own isolated async chunk.
 */
export async function loadNamesDb(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): Promise<Readonly<Record<string, number>>> {
  const cached = loadedNamesDbByCountry.get(country);
  if (cached) {
    return cached;
  }
  let pending = pendingNamesDbByCountry.get(country);
  if (!pending) {
    pending = fetchCountryNamesDb(country)
      .then((frozen) => {
        loadedNamesDbByCountry.set(country, frozen);
        return frozen;
      })
      .catch((err) => {
        if (pendingNamesDbByCountry.get(country) === pending) {
          pendingNamesDbByCountry.delete(country);
        }
        throw err;
      });
    pendingNamesDbByCountry.set(country, pending);
  }
  return pending;
}

/**
 * Test-only helper to clear cached country datasets and in-flight promises.
 */
export function __resetLoadedNamesDbForTests(country?: CountryCode): void {
  if (country !== undefined) {
    loadedNamesDbByCountry.delete(country);
    pendingNamesDbByCountry.delete(country);
    return;
  }
  loadedNamesDbByCountry.clear();
  pendingNamesDbByCountry.clear();
}
