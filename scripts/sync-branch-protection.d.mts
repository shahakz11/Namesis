export interface RulesetRule {
  type: string;
  parameters?: Record<string, unknown>;
}

export interface RulesetInput {
  id?: number;
  name: string;
  target: string;
  enforcement: string;
  conditions?: Record<string, unknown>;
  bypass_actors?: unknown[];
  rules?: RulesetRule[];
  [key: string]: unknown;
}

export interface NormalizedRuleset {
  bypass_actors: unknown[];
  conditions: Record<string, unknown>;
  enforcement: string;
  name: string;
  rules: RulesetRule[];
  target: string;
}

export interface RulesetFieldDiff {
  path: string;
  expected: unknown;
  actual: unknown;
}

export interface RulesetComparison {
  inSync: boolean;
  desiredNormalized: NormalizedRuleset;
  liveNormalized: NormalizedRuleset | null;
  diffs: RulesetFieldDiff[];
}

export interface SyncBranchProtectionOptions {
  token?: string;
  readToken?: string;
  writeToken?: string;
  repo: string;
  dryRun: boolean;
  rulesetFile: string;
  summaryPath?: string;
  fetchImpl?: typeof fetch;
  logger?: Pick<Console, "log">;
  appendSummary?: (path: string, data: string) => void;
  readFile?: (path: string, encoding: BufferEncoding) => string;
}

export interface SyncBranchProtectionResult extends RulesetComparison {
  exitCode: 0 | 1;
  action: "noop" | "drift" | "updated" | "created";
}

export function canonicalize<T>(value: T): T;
export function normalizeRuleset(rs: RulesetInput): NormalizedRuleset;
export function diffRulesets(
  desiredNormalized: NormalizedRuleset,
  liveNormalized: NormalizedRuleset,
): RulesetFieldDiff[];
export function compareRulesets(
  desired: RulesetInput,
  live: RulesetInput | null,
): RulesetComparison;
export function formatRulesetDiff(
  diffs: readonly RulesetFieldDiff[],
  options?: { markdown?: boolean },
): string[];
export function syncBranchProtection(
  options: SyncBranchProtectionOptions,
): Promise<SyncBranchProtectionResult>;
