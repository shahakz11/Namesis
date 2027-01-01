/**
 * Lazy chunk entry point for the compact binary Ireland CSO PxStat names dataset.
 *
 * Isolated into the dedicated `names-db-ie` Vite async chunk so other country
 * sessions and the initial entry bundle never download or parse Ireland data.
 */

import { loadNamesDbBinaryInTest, NAMES_DB_URL } from "virtual:names-db-ie";
import {
  decodeFrontCodedBinaryNames,
  decodeFrontCodedBinaryTable,
  type SortedNamesTable,
} from "../binaryNamesCodec";

async function fetchIeNamesDbBinary(): Promise<Uint8Array> {
  if (loadNamesDbBinaryInTest) {
    return loadNamesDbBinaryInTest();
  }
  const response = await fetch(NAMES_DB_URL);
  if (!response.ok) {
    throw new Error(`Failed to fetch Ireland names database: HTTP ${response.status}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

export async function loadIeNamesDbData(): Promise<Readonly<Record<string, number>>> {
  const bytes = await fetchIeNamesDbBinary();
  return decodeFrontCodedBinaryNames(bytes);
}

export async function loadIeNamesDbTable(): Promise<SortedNamesTable> {
  const bytes = await fetchIeNamesDbBinary();
  return decodeFrontCodedBinaryTable(bytes);
}
