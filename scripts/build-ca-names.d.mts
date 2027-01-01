export const CA_STATCAN_SOURCE_NAME: string;
export const CA_STATCAN_SOURCE_LABEL: string;
export const CA_STATCAN_SOURCE_URL: string;
export const CA_STATCAN_LICENSE: string;
export const CA_PLACEHOLDER_LIST: readonly string[];

export interface CaAnnualRecord {
  name: string;
  sex: "M" | "F";
  year: number | null;
  count: number;
}

export interface AggregatedCaStats {
  count: number;
  unisexCount: number;
  minCount: number;
  maxCount: number;
  totalBirths: number;
  totalRawBirths: number;
  minYear: number;
  maxYear: number;
}

export interface AggregatedCaResult {
  sortedNames: string[];
  filteredCounts: Map<string, number>;
  unisexNames: string[];
  excludedPlaceholders: string[];
  excludedNonNames: string[];
  insights: Record<string, number[]>;
  stats: AggregatedCaStats;
}

export function canonicalizeCaName(rawName: string): string;
export function parseStatCanCsv(csvText: string): CaAnnualRecord[];
export function parseStatCanCsvBuffer(csvBuffer: Buffer): CaAnnualRecord[];
export function readStatCanRecordsFromPath(inputPath: string): CaAnnualRecord[];
export function aggregateCaRecords(records: readonly CaAnnualRecord[]): AggregatedCaResult;
export function renderCaUnisexNamesTs(
  stats: AggregatedCaStats,
  unisexNames: readonly string[],
): string;
export function renderCaNamesMetaTs(stats: AggregatedCaStats): string;
