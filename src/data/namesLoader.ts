/**
 * Country-keyed async dataset loaders and sorted-table lookup helpers.
 *
 * Kept separate from `namesStore.ts` so entry chunks that only read
 * `getLoadedNamesDb` / `NAMES_DB_COUNT` tree-shake these loaders into
 * deferred chunks.
 */

import {
  type CountryCode,
  DEFAULT_COUNTRY_CODE,
  loadedNamesDbByCountry,
  loadedNamesTableByCountry,
  pendingNamesDbByCountry,
  pendingNamesTableByCountry,
  type SortedNamesTable,
} from "./namesStore";

/**
 * O(log N) binary search over a strictly lexicographically sorted `names` array.
 * Returns the matching index or `-1` if absent.
 */
export function findSortedNameIndex(names: readonly string[], target: string): number {
  let lo = 0;
  let hi = names.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const midVal = names[mid];
    if (midVal === undefined) return -1;
    if (midVal === target) return mid;
    if (midVal < target) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return -1;
}

function loadCachedCountryAsset<T>(
  country: CountryCode,
  cache: Map<CountryCode, T>,
  pendingMap: Map<CountryCode, Promise<T>>,
  fetcher: () => Promise<T>,
): Promise<T> {
  const cached = cache.get(country);
  if (cached) return Promise.resolve(cached);
  let pending = pendingMap.get(country);
  if (!pending) {
    pending = fetcher()
      .then((val) => {
        cache.set(country, val);
        return val;
      })
      .catch((err) => {
        if (pendingMap.get(country) === pending) {
          pendingMap.delete(country);
        }
        throw err;
      });
    pendingMap.set(country, pending);
  }
  return pending;
}

/**
 * Looks up a single canonical name's count from whichever loaded dataset backing
 * store is currently cached for `country` (plain record or sorted parallel-array
 * table), without forcing dictionary materialization.
 */
export function getLoadedNameCount(country: CountryCode, name: string): number | undefined {
  const record = loadedNamesDbByCountry.get(country);
  if (record !== undefined) {
    return Object.hasOwn(record, name) ? record[name] : undefined;
  }
  const table = loadedNamesTableByCountry.get(country);
  if (table !== undefined) {
    const idx = findSortedNameIndex(table.names, name);
    return idx !== -1 ? table.counts[idx] : undefined;
  }
  return undefined;
}

/**
 * Lazily loads the bundled names dataset for `country` (defaults to `"IL"`) via
 * dynamic `import()` so each country's dataset stays in its own isolated async chunk.
 */
export function loadNamesDb(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): Promise<Readonly<Record<string, number>>> {
  return loadCachedCountryAsset(
    country,
    loadedNamesDbByCountry,
    pendingNamesDbByCountry,
    async () =>
      country === "US"
        ? (await import("./usa/loadUsaNamesDb")).loadUsaNamesDbData()
        : (await import("./loadIlNamesDb")).loadIlNamesDbData(),
  );
}

/**
 * Lazily loads and caches the sorted parallel-array names table for `country`
 * without materializing a plain dictionary object.
 */
export function loadNamesTable(country: CountryCode = "US"): Promise<SortedNamesTable> {
  return loadCachedCountryAsset(
    country,
    loadedNamesTableByCountry,
    pendingNamesTableByCountry,
    async () =>
      country === "US"
        ? (await import("./usa/loadUsaNamesDb")).loadUsaNamesDbTable()
        : (await import("./loadIlNamesDb")).loadIlNamesDbTable(),
  );
}

/**
 * Loads the primary names dataset backing store for `country` (`loadNamesTable(country)`)
 * so callers can fetch it in parallel with `src/engine/database`.
 */
export function loadCountryNamesDataset(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): Promise<Readonly<Record<string, number>> | SortedNamesTable> {
  return loadNamesTable(country);
}
