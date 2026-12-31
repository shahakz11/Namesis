export const SSA_PLACEHOLDER_LIST: readonly string[];

export interface YobEntry {
  year: number;
  fileName: string;
  content: string;
}

export interface AggregatedSsaStats {
  rawNameCount: number;
  count: number;
  unisexCount: number;
  minCount: number;
  maxCount: number;
  totalBirths: number;
  totalRawBirths: number;
  minYear: number;
  maxYear: number;
  fileCount: number;
}

export interface AggregatedSsaResult {
  sortedNames: string[];
  filteredCounts: Map<string, number>;
  unisexNames: string[];
  excludedPlaceholders: string[];
  stats: AggregatedSsaStats;
}

export function canonicalizeSsaName(rawName: string): string;
export function readYobFilesFromZipBuffer(zipBuffer: Buffer): YobEntry[];
export function readYobEntriesFromPath(inputPath: string): YobEntry[];
export function aggregateSsaRecords(yobEntries: readonly YobEntry[]): AggregatedSsaResult;
export const BINARY_NAMES_MAGIC: readonly [number, number, number, number];
export const BINARY_NAMES_VERSION: number;
export const BINARY_NAMES_HEADER_BYTES: number;
export const BINARY_NAMES_SEPARATOR: number;
export function encodeFrontCoded(
  sortedNames: readonly string[],
  countsMap: ReadonlyMap<string, number>,
): { n: string; c: number[] };
export function encodeFrontCodedBinary(payload: {
  readonly n: string;
  readonly c: readonly number[];
}): Uint8Array;
export function verifyFrontCodedBinary(
  bytes: Uint8Array,
  sortedNames: readonly string[],
  countsMap: ReadonlyMap<string, number>,
): void;
export function renderUsaUnisexNamesTs(
  stats: AggregatedSsaStats,
  unisexNames: readonly string[],
): string;
export function renderUsaNamesMetaTs(
  stats: AggregatedSsaStats,
  unisexNames: readonly string[],
): string;
export function buildUsaNameInsights(yobEntries: readonly YobEntry[]): Record<string, number[]>;
