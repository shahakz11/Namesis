/**
 * Lazy chunk entry point for the compact binary Israeli CBS names dataset.
 *
 * Isolated into the dedicated `names-db` Vite async chunk so the initial entry
 * bundle never downloads or parses the Israeli CBS names dataset, and the
 * compact `NFCB` v1 binary payload is fetched as a hashed static `.bin` asset.
 */

import { IL_NAMES_DB_URL, loadIlNamesDbBinaryInTest } from "virtual:il-names-db";
import {
  decodeFrontCodedBinaryNames,
  decodeFrontCodedBinaryTable,
  type SortedNamesTable,
} from "./frontCode";

async function fetchIlNamesDbBinary(): Promise<Uint8Array> {
  if (loadIlNamesDbBinaryInTest) {
    return loadIlNamesDbBinaryInTest();
  }
  const response = await fetch(IL_NAMES_DB_URL);
  if (!response.ok) {
    throw new Error(`Failed to fetch Israel names database: HTTP ${response.status}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

export async function loadIlNamesDbData(): Promise<Readonly<Record<string, number>>> {
  const bytes = await fetchIlNamesDbBinary();
  return decodeFrontCodedBinaryNames(bytes);
}

export async function loadIlNamesDbTable(): Promise<SortedNamesTable> {
  const bytes = await fetchIlNamesDbBinary();
  return decodeFrontCodedBinaryTable(bytes);
}
