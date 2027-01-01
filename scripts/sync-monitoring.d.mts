export type MonitoringResourceKind = "uptimeCheck" | "logMetric" | "alertPolicy" | "slo";

export interface MonitoringConfig {
  projectId: string;
  region: string;
  serviceName: string;
  managedDisplayNamePrefix: string;
  managedLabelKey: string;
  managedLabelValue: string;
  managedMetricPrefix: string;
}

export interface MonitoringDefinitionFile<T = Record<string, unknown>> {
  fileName: string;
  filePath: string;
  data: T;
}

export interface MonitoringDefinitionBundle {
  config: MonitoringConfig;
  uptimeChecks: MonitoringDefinitionFile[];
  logMetrics: MonitoringDefinitionFile[];
  alertPolicies: MonitoringDefinitionFile[];
  slos: MonitoringDefinitionFile[];
}

export interface MonitoringFieldDiff {
  path: string;
  expected: unknown;
  actual: unknown;
}

export interface MonitoringResourceComparison {
  inSync: boolean;
  desiredNormalized: Record<string, unknown>;
  liveNormalized: Record<string, unknown> | null;
  diffs: MonitoringFieldDiff[];
}

export interface SyncedResourceReport {
  kind: MonitoringResourceKind;
  identifier: string;
  status: "in-sync" | "missing" | "drifted" | "created" | "updated";
  diffs: MonitoringFieldDiff[];
}

export interface MonitoringSyncReport {
  projectId: string;
  region: string;
  serviceName: string;
  dryRun: boolean;
  hasDrift: boolean;
  resources: SyncedResourceReport[];
}

export interface ValidateMonitoringOptions {
  repoRoot?: string;
  fileExists?: (path: string) => boolean;
}

export interface SyncMonitoringOptions {
  monitoringDir?: string;
  dryRun?: boolean;
  accessToken?: string;
  getAccessToken?: () => string;
  serviceHost?: string;
  notificationChannels?: string | string[];
  summaryPath?: string;
  fetchImpl?: typeof fetch;
  logger?: Pick<Console, "log">;
  appendSummary?: (path: string, data: string) => void;
  readFile?: (path: string, encoding: BufferEncoding) => string;
  readdir?: (path: string) => string[];
  repoRoot?: string;
  fileExists?: (path: string) => boolean;
}

export interface SyncMonitoringResult extends MonitoringSyncReport {
  exitCode: 0 | 1;
  summaryMarkdown: string;
}

export function canonicalize<T>(value: T): T;
export function resolveServiceHost(rawHostOrUrl: string | undefined): string;
export function parseNotificationChannels(
  rawChannels: string | undefined,
  projectId: string,
): string[];
export function validateFilterSyntax(
  filter: unknown,
  options?: { allowTemplates?: boolean },
): string[];
export function resolveTemplateVariables<T>(
  value: T,
  context?: { serviceHost?: string; uptimeCheckIds?: Record<string, string> },
): T;
export function loadMonitoringDefinitions(
  monitoringDir: string,
  options?: {
    readFile?: (path: string, encoding: BufferEncoding) => string;
    readdir?: (path: string) => string[];
  },
): MonitoringDefinitionBundle;
export function isManagedResource(
  kind: MonitoringResourceKind,
  resource: Record<string, unknown> | null | undefined,
  config: MonitoringConfig,
): boolean;
export function validateMonitoringDefinitions(
  bundle: MonitoringDefinitionBundle,
  options?: ValidateMonitoringOptions,
): string[];
export function normalizeUptimeCheck(raw: Record<string, unknown>): Record<string, unknown>;
export function normalizeLogMetric(raw: Record<string, unknown>): Record<string, unknown>;
export function normalizeAlertPolicy(raw: Record<string, unknown>): Record<string, unknown>;
export function normalizeSlo(raw: Record<string, unknown>): Record<string, unknown>;
export function diffObjects(
  desiredNormalized: Record<string, unknown>,
  liveNormalized: Record<string, unknown>,
): MonitoringFieldDiff[];
export function compareMonitoringResource(
  kind: MonitoringResourceKind,
  desired: Record<string, unknown>,
  live: Record<string, unknown> | null,
): MonitoringResourceComparison;
export function formatMonitoringDiff(
  diffs: readonly MonitoringFieldDiff[],
  options?: { markdown?: boolean },
): string[];
export function formatMonitoringSummary(report: MonitoringSyncReport): string;
export function syncMonitoring(options?: SyncMonitoringOptions): Promise<SyncMonitoringResult>;
