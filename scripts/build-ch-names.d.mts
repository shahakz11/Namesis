export const CH_BFS_SOURCE_NAME: string;
export const CH_BFS_SOURCE_LABEL: string;
export const CH_BFS_SOURCE_URL: string;
export const CH_BFS_LICENSE: string;
export const CH_PLACEHOLDER_LIST: readonly string[];

export interface ChNameRecord {
  readonly name: string;
  readonly sex: "M" | "F";
  readonly year: number | null;
  readonly count: number;
}

export interface ChAggregateStats {
  readonly count: number;
  readonly unisexCount: number;
  readonly minCount: number;
  readonly maxCount: number;
  readonly totalBirths: number;
  readonly totalRawBirths: number;
  readonly minYear: number;
  readonly maxYear: number;
}

export interface ChAggregateResult {
  readonly sortedNames: string[];
  readonly filteredCounts: Map<string, number>;
  readonly unisexNames: string[];
  readonly excludedPlaceholders: string[];
  readonly excludedNonNames: string[];
  readonly insights: Record<string, number[]>;
  readonly stats: ChAggregateStats;
}

export function canonicalizeChName(rawName: string): string;
export function parseBfsCsv(csvText: string, sex: "M" | "F"): ChNameRecord[];
export function aggregateChRecords(records: readonly ChNameRecord[]): ChAggregateResult;
export function renderChUnisexNamesTs(
  stats: ChAggregateStats,
  unisexNames: readonly string[],
): string;
export function renderChNamesMetaTs(stats: ChAggregateStats): string;
