/**
 * Official Israeli CBS (למ"ס) first-names frequency database & verified unisex reference set.
 *
 * Source: Central Bureau of Statistics of Israel (CBS / הלשכה המרכזית לסטטיסטיקה),
 * Media Release 2025/391 (Dec 2025) — "Current First Names of People Born 1949-2024"
 * (`https://www.cbs.gov.il/he/mediarelease/DocLib/2025/391/11_25_391t1.xlsx`),
 * aggregated across all 8 population × gender sheets (Jewish, Muslim, Christian-Arab,
 * and Druze; Male & Female).
 *
 * Audited: 19,734 unique canonical Hebrew entries, 0 duplicates, 0 malformed keys.
 * Count range: 5 – 130,529.
 */

import rawNamesDb from "./namesDbData.json";
import { registerLoadedNamesDb } from "./namesMeta";

export const NAMES_DB: Readonly<Record<string, number>> = Object.freeze(
  rawNamesDb as Record<string, number>,
);

registerLoadedNamesDb(NAMES_DB);

export {
  type CountryCode,
  DEFAULT_COUNTRY_CODE,
  getLoadedNamesDb,
  loadNamesDb,
  NAMES_DB_COUNT,
  NAMES_DB_META,
  UNISEX_NAMES_COUNT,
} from "./namesMeta";
export { UNISEX_NAMES } from "./unisexNames";
