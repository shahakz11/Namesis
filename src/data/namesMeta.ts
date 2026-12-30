/**
 * Lightweight CBS (למ"ס) metadata and country-keyed lazy dataset loader so Home
 * screen and Israel sessions never pull bundled name datasets, unisex name sets,
 * or U.S. SSA assets into the initial bundle.
 */

export const US_NAMES_DB_COUNT = 105940 as const;

export {
  findSortedNameIndex,
  getLoadedNameCount,
  loadNamesDb,
  loadNamesTable,
} from "./namesLoader";
export {
  __resetLoadedNamesDbForTests,
  type CountryCode,
  DEFAULT_COUNTRY_CODE,
  getLoadedNamesDb,
  getLoadedNamesTable,
  NAMES_DB_COUNT,
  NAMES_DB_META,
  registerLoadedNamesDb,
  type SortedNamesTable,
  UNISEX_NAMES_COUNT,
} from "./namesStore";
