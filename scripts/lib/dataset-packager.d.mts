export const BINARY_NAMES_MAGIC: readonly [number, number, number, number];
export const BINARY_NAMES_VERSION: number;
export const BINARY_NAMES_HEADER_BYTES: number;
export const BINARY_NAMES_SEPARATOR: number;
export const DEFAULT_UNISEX_MIN_TOTAL: number;
export const DEFAULT_UNISEX_MIN_MINORITY_RATIO: number;
export const SHARED_CLERICAL_PLACEHOLDERS: readonly string[];

export type LatinHygieneReason =
  "repeated_chars" | "roman_numeral" | "spaced_initial_pair" | "placeholder";

export interface LatinHygieneOptions {
  readonly extraPlaceholders?: Iterable<string>;
  readonly includeSharedPlaceholders?: boolean;
  readonly allowlist?: Iterable<string>;
  readonly checkPlaceholders?: boolean;
}

export interface LatinHygieneResult {
  readonly valid: boolean;
  readonly reason?: LatinHygieneReason;
  readonly folded: string;
}

export interface MergeClericalPlaceholdersOptions {
  readonly asciiOnly?: boolean;
}

export function foldLatinForKey(input: string): string;

export function mergeClericalPlaceholders(
  extraPlaceholders?: Iterable<string>,
  options?: MergeClericalPlaceholdersOptions,
): readonly string[];

export function createLatinHygieneValidator(
  options?: LatinHygieneOptions,
): (name: string) => LatinHygieneResult;

export function validateLatinNameToken(
  name: string,
  options?: LatinHygieneOptions,
): LatinHygieneResult;

export interface ZipEntry {
  fileName: string;
  data: Buffer;
}

export interface FrontCodedPayload {
  n: string;
  c: number[];
}

export interface UnisexDerivationOptions {
  minTotal?: number;
  minMinorityRatio?: number;
}

export interface PackagedDatasetStats {
  count: number;
  unisexCount: number;
  minCount: number;
  maxCount: number;
  totalBirths: number;
}

export interface RenderUnisexNamesConfig {
  scriptName: string;
  description: string;
  sourceLabel: string;
  sourceUrl: string;
  license: string;
  exportName: string;
  countExportName: string;
  unisexNames: readonly string[];
}

export interface RenderNamesMetaConfig {
  scriptName: string;
  description: string;
  sourceLabel: string;
  sourceName: string;
  sourceUrl: string;
  license: string;
  yearRange: string;
  unisexImportPath: string;
  unisexExportName: string;
  unisexCountExportName: string;
  placeholderExportName?: string;
  placeholders?: readonly string[];
  countExportName: string;
  metaExportName: string;
  stats: PackagedDatasetStats;
}

export function readZipEntries(
  zipBuffer: Buffer,
  filter?: (fileName: string) => boolean,
): ZipEntry[];

export function sortLexicographically(names: Iterable<string>): string[];

export function deriveUnisexNames(
  sortedNames: readonly string[],
  filteredCounts: ReadonlyMap<string, number>,
  maleCounts: ReadonlyMap<string, number>,
  femaleCounts: ReadonlyMap<string, number>,
  options?: UnisexDerivationOptions,
): string[];

export function encodeFrontCoded(
  sortedNames: readonly string[],
  countsMap: ReadonlyMap<string, number>,
): FrontCodedPayload;

export function encodeFrontCodedBinary(payload: {
  readonly n: string;
  readonly c: readonly number[];
}): Uint8Array;

export function verifyFrontCodedBinary(
  bytes: Uint8Array,
  sortedNames: readonly string[],
  countsMap: ReadonlyMap<string, number>,
): void;

export function packageFrontCodedBinary(
  sortedNames: readonly string[],
  countsMap: ReadonlyMap<string, number>,
): { payload: FrontCodedPayload; binary: Uint8Array };

export function compressInsightsBrotli(
  insightsMap: Readonly<Record<string, readonly number[]>>,
): Buffer;

export function renderUnisexNamesTs(config: RenderUnisexNamesConfig): string;

export function renderNamesMetaTs(config: RenderNamesMetaConfig): string;

export function writeOutputFile(
  filePath: string,
  content: string | Uint8Array | Buffer,
  encoding?: BufferEncoding,
): void;
