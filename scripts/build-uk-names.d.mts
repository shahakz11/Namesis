export const UK_ONS_SOURCE_NAME: string;
export const UK_ONS_SOURCE_LABEL: string;
export const UK_ONS_SOURCE_URL: string;
export const UK_ONS_LICENSE: string;
export const UK_PLACEHOLDER_LIST: readonly string[];

export interface UkAnnualRecord {
  name: string;
  sex: "M" | "F";
  year: number;
  count: number;
}

export interface AggregatedUkStats {
  count: number;
  unisexCount: number;
  minCount: number;
  maxCount: number;
  totalBirths: number;
  totalRawBirths: number;
  minYear: number;
  maxYear: number;
}

export interface AggregatedUkResult {
  sortedNames: string[];
  filteredCounts: Map<string, number>;
  unisexNames: string[];
  excludedPlaceholders: string[];
  excludedNonNames: string[];
  insights: Record<string, number[]>;
  stats: AggregatedUkStats;
}

export function canonicalizeUkName(rawName: string): string;
export function parseOnsXlsxBuffer(xlsxBuffer: Buffer): UkAnnualRecord[];
export function aggregateUkRecords(records: readonly UkAnnualRecord[]): AggregatedUkResult;
export function renderUkUnisexNamesTs(
  stats: AggregatedUkStats,
  unisexNames: readonly string[],
): string;
export function renderUkNamesMetaTs(stats: AggregatedUkStats): string;
