export const DEFAULT_MAX_FILE_LINES: number;
export const DEFAULT_MAX_TEST_FILE_LINES: number;

export type ArchitectureLayer =
  | "shared"
  | "server"
  | "src/types"
  | "src/engine"
  | "src/network"
  | "src/telemetry"
  | "src/ui"
  | "src/i18n"
  | "src/other"
  | "other";

export type ImportKind = "static" | "type-only" | "re-export" | "dynamic" | "import-type";

export interface LayerViolation {
  file: string;
  line: number;
  target: string;
  specifier: string;
  sourceLayer: ArchitectureLayer;
  targetLayer: string;
  kind: ImportKind;
  rule: string;
}

export interface FileSizeViolation {
  file: string;
  lines: number;
  limit: number;
  defaultLimit: number;
  isGrandfathered: boolean;
}

export interface FileSizeRatchetOpportunity {
  file: string;
  currentLines: number;
  baselineLimit: number;
  action: "remove" | "lower";
  suggestedLimit: number | null;
}

export type StaleTestFileLineReason = "deleted" | "below-cap" | "shrunk";

export interface StaleTestFileLineViolation extends FileSizeRatchetOpportunity {
  reason: StaleTestFileLineReason;
}

export interface ArchitectureAuditResult {
  ok: boolean;
  scannedFiles: number;
  scannedTestFiles: number;
  maxFileLines: number;
  maxTestFileLines: number;
  violations: {
    layer: LayerViolation[];
    cycles: string[][];
    fileSize: FileSizeViolation[];
    testFileSize: FileSizeViolation[];
    staleTestFileLines: StaleTestFileLineViolation[];
  };
  ratchetOpportunities: {
    fileSizes: FileSizeRatchetOpportunity[];
    cycles: string[][];
    layerViolations: string[];
  };
}

export interface ArchitectureAuditCliOptions {
  rootDir: string;
  baselinePath: string | undefined;
  json: boolean;
}

export interface RunArchitectureAuditOptions {
  rootDir?: string;
  baselinePath?: string;
  json?: boolean;
  logger?: Pick<Console, "log" | "error">;
}

export function classifyLayer(relPath: string): ArchitectureLayer;
export function findStronglyConnectedComponents(
  files: readonly string[],
  edges: ReadonlyMap<string, ReadonlySet<string>>,
): string[][];
export function auditArchitecture(options?: {
  rootDir?: string;
  baselinePath?: string;
}): ArchitectureAuditResult;
export function formatAuditReport(result: ArchitectureAuditResult): string;
export function parseCliArgs(argv: readonly string[]): ArchitectureAuditCliOptions;
export function runArchitectureAudit(
  options?: RunArchitectureAuditOptions,
): ArchitectureAuditResult;
