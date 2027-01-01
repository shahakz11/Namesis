/**
 * Lazy chunk entry point for the compact binary U.S. SSA names dataset.
 *
 * Isolated into the dedicated `names-db-us` Vite async chunk so Israel sessions
 * and the initial entry bundle never download or parse U.S. SSA data.
 */

import { loadUsaNamesDbBinaryInTest, USA_NAMES_DB_URL } from "virtual:usa-names-db";
import {
  decodeFrontCodedBinaryNames,
  decodeFrontCodedBinaryTable,
  type SortedNamesTable,
} from "../frontCode";

async function fetchUsaNamesDbBinary(): Promise<Uint8Array> {
  if (loadUsaNamesDbBinaryInTest) {
    return loadUsaNamesDbBinaryInTest();
  }
  const response = await fetch(USA_NAMES_DB_URL);
  if (!response.ok) {
    throw new Error(`Failed to fetch U.S. names database: HTTP ${response.status}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

export async function loadUsaNamesDbData(): Promise<Readonly<Record<string, number>>> {
  const bytes = await fetchUsaNamesDbBinary();
  return decodeFrontCodedBinaryNames(bytes);
}

export async function loadUsaNamesDbTable(): Promise<SortedNamesTable> {
  const bytes = await fetchUsaNamesDbBinary();
  return decodeFrontCodedBinaryTable(bytes);
}
