/**
 * Lazy chunk entry point for the compact binary Canada Statistics Canada names dataset.
 *
 * Isolated into the dedicated `names-db-ca` Vite async chunk so other country
 * sessions and the initial entry bundle never download or parse Canada data.
 */

import { loadNamesDbBinaryInTest, NAMES_DB_URL } from "virtual:names-db-ca";
import {
  decodeFrontCodedBinaryNames,
  decodeFrontCodedBinaryTable,
  type SortedNamesTable,
} from "../binaryNamesCodec";

async function fetchCaNamesDbBinary(): Promise<Uint8Array> {
  if (loadNamesDbBinaryInTest) {
    return loadNamesDbBinaryInTest();
  }
  const response = await fetch(NAMES_DB_URL);
  if (!response.ok) {
    throw new Error(`Failed to fetch Canada names database: HTTP ${response.status}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

export async function loadCaNamesDbData(): Promise<Readonly<Record<string, number>>> {
  const bytes = await fetchCaNamesDbBinary();
  return decodeFrontCodedBinaryNames(bytes);
}

export async function loadCaNamesDbTable(): Promise<SortedNamesTable> {
  const bytes = await fetchCaNamesDbBinary();
  return decodeFrontCodedBinaryTable(bytes);
}
