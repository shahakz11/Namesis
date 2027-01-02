/**
 * Lazy chunk entry point for the compact binary Switzerland BFS names dataset.
 *
 * Isolated into the dedicated `names-db-ch` Vite async chunk so other country
 * sessions and the initial entry bundle never download or parse Switzerland data.
 */

import { loadNamesDbBinaryInTest, NAMES_DB_URL } from "virtual:names-db-ch";
import {
  decodeFrontCodedBinaryNames,
  decodeFrontCodedBinaryTable,
  type SortedNamesTable,
} from "../binaryNamesCodec";

async function fetchChNamesDbBinary(): Promise<Uint8Array> {
  if (loadNamesDbBinaryInTest) {
    return loadNamesDbBinaryInTest();
  }
  const response = await fetch(NAMES_DB_URL);
  if (!response.ok) {
    throw new Error(`Failed to fetch Switzerland names database: HTTP ${response.status}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

export async function loadChNamesDbData(): Promise<Readonly<Record<string, number>>> {
  const bytes = await fetchChNamesDbBinary();
  return decodeFrontCodedBinaryNames(bytes);
}

export async function loadChNamesDbTable(): Promise<SortedNamesTable> {
  const bytes = await fetchChNamesDbBinary();
  return decodeFrontCodedBinaryTable(bytes);
}
