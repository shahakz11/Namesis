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

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { decodeFrontCodedBinaryNames } from "./frontCode";
import { registerLoadedNamesDb } from "./namesMeta";

const namesDbBinPath = resolve(import.meta.dirname, "namesDbData.bin");
const rawNamesDbBytes = readFileSync(namesDbBinPath);

export const NAMES_DB: Readonly<Record<string, number>> = decodeFrontCodedBinaryNames(
  new Uint8Array(rawNamesDbBytes.buffer, rawNamesDbBytes.byteOffset, rawNamesDbBytes.byteLength),
);

registerLoadedNamesDb(NAMES_DB);

export { NAMES_DB_COUNT, NAMES_DB_META, UNISEX_NAMES_COUNT } from "./namesMeta";
export { UNISEX_NAMES } from "./unisexNames";
