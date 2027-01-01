/**
 * Lazy chunk entry point for the compact binary France INSEE names dataset.
 *
 * Isolated into the dedicated `names-db-fr` Vite async chunk so other country
 * sessions and the initial entry bundle never download or parse France INSEE data.
 */

import { loadNamesDbBinaryInTest, NAMES_DB_URL } from "virtual:names-db-fr";
import {
  decodeFrontCodedBinaryNames,
  decodeFrontCodedBinaryTable,
  type SortedNamesTable,
} from "../binaryNamesCodec";

async function fetchFrNamesDbBinary(): Promise<Uint8Array> {
  if (loadNamesDbBinaryInTest) {
    return loadNamesDbBinaryInTest();
  }
  const response = await fetch(NAMES_DB_URL);
  if (!response.ok) {
    throw new Error(`Failed to fetch France names database: HTTP ${response.status}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

export async function loadFrNamesDbData(): Promise<Readonly<Record<string, number>>> {
  const bytes = await fetchFrNamesDbBinary();
  return decodeFrontCodedBinaryNames(bytes);
}

export async function loadFrNamesDbTable(): Promise<SortedNamesTable> {
  const bytes = await fetchFrNamesDbBinary();
  return decodeFrontCodedBinaryTable(bytes);
}
