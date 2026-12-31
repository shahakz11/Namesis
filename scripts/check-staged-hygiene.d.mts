export type HygieneRule =
  | "trailing-whitespace"
  | "end-of-file-fixer"
  | "check-merge-conflict"
  | "check-json"
  | "check-added-large-files";

export interface HygieneViolation {
  file: string;
  rule: HygieneRule;
  line?: number;
  message: string;
}

export interface StagedHygieneResult {
  checkedFiles: number;
  violations: HygieneViolation[];
}

export interface CheckFileHygieneOptions {
  rootDir?: string;
  maxBytes?: number;
}

export interface CheckStagedHygieneOptions {
  rootDir?: string;
  files?: readonly string[];
  maxBytes?: number;
}

export interface StagedHygieneCliOptions {
  rootDir: string;
  staged: boolean;
  showHint: boolean;
  json: boolean;
  files: string[];
}

export interface RunStagedHygieneCheckOptions {
  rootDir?: string;
  staged?: boolean;
  showHint?: boolean;
  json?: boolean;
  files?: readonly string[];
  maxBytes?: number;
  logger?: Pick<Console, "log" | "error">;
}

export const MAX_FILE_SIZE_KB: number;
export const MAX_FILE_SIZE_BYTES: number;
export const EOF_NEWLINE_EXCLUDE: RegExp;
export const JSON_SYNTAX_EXCLUDE: RegExp;
export const MERGE_CONFLICT_PATTERN: RegExp;
export const PRE_COMMIT_INSTALL_HINT: string;

export function getStagedFiles(rootDir?: string): string[];
export function checkFileHygiene(
  filePath: string,
  options?: CheckFileHygieneOptions,
): HygieneViolation[];
export function checkStagedHygiene(options?: CheckStagedHygieneOptions): StagedHygieneResult;
export function formatViolations(violations: readonly HygieneViolation[]): string;
export function parseCliArgs(argv: readonly string[]): StagedHygieneCliOptions;
export function runStagedHygieneCheck(options?: RunStagedHygieneCheckOptions): StagedHygieneResult;
