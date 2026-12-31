export interface InternalExportFinding {
  file: string;
  line: number;
  symbol: string;
  kind: "declaration" | "re-export";
}

export interface ExportAuditResult {
  scannedFiles: number;
  findings: InternalExportFinding[];
}

export interface ExportAuditCliOptions {
  rootDir: string;
  json: boolean;
}

export interface RunExportAuditOptions {
  rootDir?: string;
  json?: boolean;
  logger?: Pick<Console, "log" | "error">;
}

export function auditInternalExports(options?: { rootDir?: string }): ExportAuditResult;
export function formatFindings(findings: readonly InternalExportFinding[]): string;
export function parseCliArgs(argv: readonly string[]): ExportAuditCliOptions;
export function runExportAudit(options?: RunExportAuditOptions): ExportAuditResult;
