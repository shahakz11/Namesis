/**
 * Lazy chunk entry point for the compact binary United Kingdom (ONS, NRS, and NISRA) names dataset.
 *
 * Isolated into the dedicated `names-db-gb` Vite async chunk so other country
 * sessions and the initial entry bundle never download or parse UK dataset data.
 */

import { loadNamesDbBinaryInTest, NAMES_DB_URL } from "virtual:names-db-gb";
import {
  decodeFrontCodedBinaryNames,
  decodeFrontCodedBinaryTable,
  type SortedNamesTable,
} from "../binaryNamesCodec";

async function fetchUkNamesDbBinary(): Promise<Uint8Array> {
  if (loadNamesDbBinaryInTest) {
    return loadNamesDbBinaryInTest();
  }
  const response = await fetch(NAMES_DB_URL);
  if (!response.ok) {
    throw new Error(`Failed to fetch UK names database: HTTP ${response.status}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

export async function loadUkNamesDbData(): Promise<Readonly<Record<string, number>>> {
  const bytes = await fetchUkNamesDbBinary();
  return decodeFrontCodedBinaryNames(bytes);
}

export async function loadUkNamesDbTable(): Promise<SortedNamesTable> {
  const bytes = await fetchUkNamesDbBinary();
  return decodeFrontCodedBinaryTable(bytes);
}
