/**
 * Lazy chunk entry point for the front-coded U.S. SSA names dataset.
 *
 * Isolated into the dedicated `names-db-us` Vite async chunk so Israel sessions
 * and the initial entry bundle never download or parse U.S. SSA data.
 */

import {
  decodeFrontCodedNames,
  decodeFrontCodedNamesTable,
  type FrontCodedNamesPayload,
  type SortedNamesTable,
} from "./frontCode";
import rawUsaNamesPayload from "./namesDbData.json";

export function loadUsaNamesDbData(): Readonly<Record<string, number>> {
  return decodeFrontCodedNames(rawUsaNamesPayload as FrontCodedNamesPayload);
}

export function loadUsaNamesDbTable(): SortedNamesTable {
  return decodeFrontCodedNamesTable(rawUsaNamesPayload as FrontCodedNamesPayload);
}
