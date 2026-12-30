/**
 * Lazy chunk entry point for the Israeli CBS names dataset.
 *
 * Isolated into the dedicated `names-db` Vite async chunk so the initial entry
 * bundle never downloads or parses the Israeli CBS names dataset, and Vite emits
 * a single `JSON.parse(...)` payload with one exported function instead of
 * per-key named JSON exports.
 */

import rawIlNamesDb from "./namesDbData.json";

export function loadIlNamesDbData(): Readonly<Record<string, number>> {
  return Object.freeze(rawIlNamesDb as Record<string, number>);
}
