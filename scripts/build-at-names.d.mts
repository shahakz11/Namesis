export const AT_STATISTIK_SOURCE_NAME: string;
export const AT_STATISTIK_SOURCE_LABEL: string;
export const AT_STATISTIK_SOURCE_URL: string;
export const AT_STATISTIK_LICENSE: string;
export const AT_PLACEHOLDER_LIST: readonly string[];

export interface AtNameRecord {
  readonly name: string;
  readonly sex: "M" | "F";
  readonly year: number | null;
  readonly count: number;
}

export interface AtAggregateStats {
  readonly count: number;
  readonly unisexCount: number;
  readonly minCount: number;
  readonly maxCount: number;
  readonly totalBirths: number;
  readonly totalRawBirths: number;
  readonly minYear: number;
  readonly maxYear: number;
}

export interface AtAggregateResult {
  readonly sortedNames: string[];
  readonly filteredCounts: Map<string, number>;
  readonly unisexNames: string[];
  readonly excludedPlaceholders: string[];
  readonly excludedNonNames: string[];
  readonly insights: Record<string, number[]>;
  readonly enrichedSpellings: number;
  readonly stats: AtAggregateStats;
}

export function canonicalizeAtName(rawName: string): string;
export function parseAtOriginalSpellingOds(odsBuffer: Buffer): Map<string, string>;
export function parseStatistikAustriaCsv(csvText: string): AtNameRecord[];
export function aggregateAtRecords(
  records: readonly AtNameRecord[],
  originalSpellingMap?: ReadonlyMap<string, string> | null,
): AtAggregateResult;
export function renderAtUnisexNamesTs(
  stats: AtAggregateStats,
  unisexNames: readonly string[],
): string;
export function renderAtNamesMetaTs(stats: AtAggregateStats): string;
