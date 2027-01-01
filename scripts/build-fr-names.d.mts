export const FR_INSEE_SOURCE_NAME: string;
export const FR_INSEE_SOURCE_LABEL: string;
export const FR_INSEE_SOURCE_URL: string;
export const FR_INSEE_LICENSE: string;
export const FR_PLACEHOLDER_LIST: readonly string[];

export interface FrAnnualRecord {
  name: string;
  sex: "M" | "F";
  year: number | null;
  count: number;
}

export interface AggregatedFrStats {
  count: number;
  unisexCount: number;
  minCount: number;
  maxCount: number;
  totalBirths: number;
  totalRawBirths: number;
  minYear: number;
  maxYear: number;
}

export interface AggregatedFrResult {
  sortedNames: string[];
  filteredCounts: Map<string, number>;
  unisexNames: string[];
  excludedPlaceholders: string[];
  excludedNonNames: string[];
  insights: Record<string, number[]>;
  stats: AggregatedFrStats;
}

export function canonicalizeFrName(rawName: string): string;
export function parseInseeCsv(csvText: string): FrAnnualRecord[];
export function readInseeCsvFromPath(inputPath: string): string;
export function aggregateFrRecords(records: readonly FrAnnualRecord[]): AggregatedFrResult;
export function renderFrUnisexNamesTs(
  stats: AggregatedFrStats,
  unisexNames: readonly string[],
): string;
export function renderFrNamesMetaTs(stats: AggregatedFrStats): string;
