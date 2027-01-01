export const IE_CSO_SOURCE_NAME: string;
export const IE_CSO_SOURCE_LABEL: string;
export const IE_CSO_SOURCE_URL: string;
export const IE_CSO_LICENSE: string;
export const IE_PLACEHOLDER_LIST: readonly string[];

export interface IeAnnualRecord {
  name: string;
  sex: "M" | "F";
  year: number | null;
  count: number;
}

export interface AggregatedIeStats {
  count: number;
  unisexCount: number;
  minCount: number;
  maxCount: number;
  totalBirths: number;
  totalRawBirths: number;
  minYear: number;
  maxYear: number;
}

export interface AggregatedIeResult {
  sortedNames: string[];
  filteredCounts: Map<string, number>;
  unisexNames: string[];
  excludedPlaceholders: string[];
  excludedNonNames: string[];
  insights: Record<string, number[]>;
  stats: AggregatedIeStats;
}

export function canonicalizeIeName(rawName: string): string;
export function parseCsoPxStatCsv(csvText: string, sex: "M" | "F"): IeAnnualRecord[];
export function aggregateIeRecords(records: readonly IeAnnualRecord[]): AggregatedIeResult;
export function renderIeUnisexNamesTs(
  stats: AggregatedIeStats,
  unisexNames: readonly string[],
): string;
export function renderIeNamesMetaTs(stats: AggregatedIeStats): string;
