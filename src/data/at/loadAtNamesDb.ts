/**
 * Lazy chunk entry point for the compact binary Austria Statistik Austria names dataset.
 *
 * Isolated into the dedicated `names-db-at` Vite async chunk so other country
 * sessions and the initial entry bundle never download or parse Austria data.
 */

import { loadNamesDbBinaryInTest, NAMES_DB_URL } from "virtual:names-db-at";
import {
  decodeFrontCodedBinaryNames,
  decodeFrontCodedBinaryTable,
  type SortedNamesTable,
} from "../binaryNamesCodec";

async function fetchAtNamesDbBinary(): Promise<Uint8Array> {
  if (loadNamesDbBinaryInTest) {
    return loadNamesDbBinaryInTest();
  }
  const response = await fetch(NAMES_DB_URL);
  if (!response.ok) {
    throw new Error(`Failed to fetch Austria names database: HTTP ${response.status}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

export async function loadAtNamesDbData(): Promise<Readonly<Record<string, number>>> {
  const bytes = await fetchAtNamesDbBinary();
  return decodeFrontCodedBinaryNames(bytes);
}

export async function loadAtNamesDbTable(): Promise<SortedNamesTable> {
  const bytes = await fetchAtNamesDbBinary();
  return decodeFrontCodedBinaryTable(bytes);
}
