#!/usr/bin/env node
/**
 * Declarative Google Cloud Monitoring & Cloud Logging synchronization and drift audit.
 *
 * Compares declarative JSON definitions under `monitoring/` against live Google Cloud
 * resources (log-based metrics, uptime checks, alert policies, and Cloud Run SLOs),
 * normalizing server-managed fields and sorting array fields deterministically to
 * prevent false-positive drift.
 *
 * Safety guardrails:
 *   - Never deletes any Google Cloud Monitoring or Logging resource.
 *   - Never modifies unmanaged resources outside the configured managed prefix/label.
 *   - Notification channels are injected from environment variables / GitHub Actions
 *     secrets or variables rather than hardcoded in repository JSON files.
 *
 * Environment variables (CLI mode):
 *   - MONITORING_DIR: Directory containing declarative monitoring JSON files (default: "monitoring")
 *   - DRY_RUN: "true" for read-only drift audit, "false" to apply changes (default: "true")
 *   - VALIDATE_ONLY: "true" (or --validate-only CLI flag) to validate JSON definitions offline
 *   - GOOGLE_OAUTH_ACCESS_TOKEN: Optional OAuth2 access token (falls back to `gcloud auth print-access-token`)
 *   - MONITORING_SERVICE_HOST: Optional Cloud Run service hostname or HTTPS URL for `${SERVICE_HOST}`
 *   - MONITORING_NOTIFICATION_CHANNELS: Optional comma/newline-separated Cloud Monitoring notification channel resource names
 *   - GITHUB_STEP_SUMMARY: Optional path to GitHub Actions step summary file
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const LOGGING_API_BASE = "https://logging.googleapis.com/v2";
const MONITORING_API_BASE = "https://monitoring.googleapis.com/v3";
const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const TEMPLATE_PATTERN = /\$\{([A-Z0-9_]+)(?::([^}]+))?\}/g;
const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const PHONE_PATTERN = /\+?[0-9][0-9()\-\s]{7,}[0-9]/;
const RUNBOOK_PATH_PATTERN = /\bdocs\/runbooks\/([a-z0-9]+(?:-[a-z0-9]+)*\.md)\b/g;

function compareStrings(a, b) {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Recursively canonicalizes JSON-compatible values by sorting object keys
 * and array items deterministically.
 */
export function canonicalize(value) {
  if (Array.isArray(value)) {
    return value
      .map(canonicalize)
      .sort((a, b) => compareStrings(JSON.stringify(a), JSON.stringify(b)));
  }
  if (isPlainObject(value)) {
    const entries = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort(compareStrings)
      .map((key) => [key, canonicalize(value[key])]);
    return Object.fromEntries(entries);
  }
  return value;
}

/**
 * Extracts a clean hostname from either a bare host string or an http(s) URL.
 */
export function resolveServiceHost(rawHostOrUrl) {
  const trimmed = (rawHostOrUrl ?? "").trim();
  if (!trimmed) {
    return "";
  }
  if (trimmed.includes("://")) {
    const parsed = new URL(trimmed);
    return parsed.hostname;
  }
  return trimmed.replace(/\/.*$/, "").replace(/:\d+$/, "");
}

/**
 * Parses and validates Cloud Monitoring notification channel resource names
 * from a comma- or newline-separated environment variable.
 */
export function parseNotificationChannels(rawChannels, projectId) {
  const trimmed = (rawChannels ?? "").trim();
  if (!trimmed) {
    return [];
  }
  const expectedPrefix = `projects/${projectId}/notificationChannels/`;
  const channels = trimmed
    .split(/[\n,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);

  for (const channel of channels) {
    if (!channel.startsWith(expectedPrefix) || channel.length <= expectedPrefix.length) {
      throw new Error(
        `Invalid notification channel "${channel}". Expected format "${expectedPrefix}<channel_id>".`,
      );
    }
  }

  return [...new Set(channels)].sort(compareStrings);
}

/**
 * Validates Cloud Logging / Cloud Monitoring filter syntax for balanced quotes,
 * balanced parentheses, non-empty clauses, and valid boolean operator placement.
 */
export function validateFilterSyntax(filter, options = {}) {
  const allowTemplates = options.allowTemplates ?? true;
  const errors = [];

  if (typeof filter !== "string" || filter.trim().length === 0) {
    return ["Filter must be a non-empty string."];
  }

  const trimmed = filter.trim();
  if (!allowTemplates && trimmed.includes("${")) {
    errors.push("Filter contains unresolved template placeholder(s).");
  }

  let inQuotes = false;
  let escaped = false;
  let parenDepth = 0;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inQuotes) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes) {
      if (ch === "(") {
        parenDepth += 1;
      } else if (ch === ")") {
        parenDepth -= 1;
        if (parenDepth < 0) {
          errors.push("Filter has an unmatched closing parenthesis ')'.");
          break;
        }
      }
    }
  }

  if (inQuotes) {
    errors.push("Filter has an unclosed double-quoted string.");
  }
  if (parenDepth > 0) {
    errors.push("Filter has an unclosed opening parenthesis '('.");
  }

  if (/^(AND|OR)\b/i.test(trimmed) || /\b(AND|OR)$/i.test(trimmed)) {
    errors.push("Filter cannot start or end with a boolean operator (AND/OR).");
  }
  if (/\b(AND|OR)\s+(AND|OR)\b/i.test(trimmed)) {
    errors.push("Filter contains consecutive boolean operators.");
  }

  return errors;
}

/**
 * Deeply resolves `${SERVICE_HOST}` and `${UPTIME_CHECK_ID:<id>}` placeholders.
 */
export function resolveTemplateVariables(value, context = {}) {
  if (typeof value === "string") {
    return value.replace(TEMPLATE_PATTERN, (fullMatch, key, arg) => {
      if (key === "SERVICE_HOST") {
        return context.serviceHost ?? fullMatch;
      }
      if (key === "UPTIME_CHECK_ID" && arg) {
        return context.uptimeCheckIds?.[arg] ?? fullMatch;
      }
      return fullMatch;
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveTemplateVariables(item, context));
  }
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, resolveTemplateVariables(v, context)]),
    );
  }
  return value;
}

function readJsonDirectory(dirPath, { readFile, readdir }) {
  const entries = readdir(dirPath)
    .filter((name) => name.endsWith(".json"))
    .sort(compareStrings);
  return entries.map((fileName) => {
    const filePath = join(dirPath, fileName);
    const data = JSON.parse(readFile(filePath, "utf8"));
    return { fileName, filePath, data };
  });
}

/**
 * Loads all declarative monitoring definitions from `monitoringDir`.
 */
export function loadMonitoringDefinitions(
  monitoringDir,
  { readFile = readFileSync, readdir = readdirSync } = {},
) {
  const configPath = join(monitoringDir, "config.json");
  const config = JSON.parse(readFile(configPath, "utf8"));

  return {
    config,
    uptimeChecks: readJsonDirectory(join(monitoringDir, "uptime-checks"), { readFile, readdir }),
    logMetrics: readJsonDirectory(join(monitoringDir, "log-metrics"), { readFile, readdir }),
    alertPolicies: readJsonDirectory(join(monitoringDir, "alert-policies"), { readFile, readdir }),
    slos: readJsonDirectory(join(monitoringDir, "slos"), { readFile, readdir }),
  };
}

/**
 * Determines whether a live or desired Google Cloud resource belongs to this
 * managed sync configuration. Resources returning `false` are never modified or deleted.
 */
export function isManagedResource(kind, resource, config) {
  if (!resource || typeof resource !== "object") {
    return false;
  }
  if (kind === "logMetric") {
    return (
      typeof resource.name === "string" && resource.name.startsWith(config.managedMetricPrefix)
    );
  }
  if (kind === "uptimeCheck") {
    return (
      typeof resource.displayName === "string" &&
      resource.displayName.startsWith(config.managedDisplayNamePrefix)
    );
  }
  if (kind === "alertPolicy" || kind === "slo") {
    return (
      typeof resource.displayName === "string" &&
      resource.displayName.startsWith(config.managedDisplayNamePrefix) &&
      resource.userLabels?.[config.managedLabelKey] === config.managedLabelValue
    );
  }
  return false;
}

/**
 * Validates every declarative monitoring definition in a loaded bundle.
 * Returns an array of validation error strings (empty when valid).
 */
export function validateMonitoringDefinitions(
  bundle,
  { repoRoot = DEFAULT_REPO_ROOT, fileExists = existsSync } = {},
) {
  const errors = [];
  const { config, uptimeChecks, logMetrics, alertPolicies, slos } = bundle;

  for (const field of [
    "projectId",
    "region",
    "serviceName",
    "managedDisplayNamePrefix",
    "managedLabelKey",
    "managedLabelValue",
    "managedMetricPrefix",
  ]) {
    if (typeof config?.[field] !== "string" || config[field].trim().length === 0) {
      errors.push(`config.json: missing required string field "${field}".`);
    }
  }

  if (errors.length > 0) {
    return errors;
  }

  const uptimeCheckIds = new Set();
  for (const { fileName, data } of uptimeChecks) {
    if (typeof data.id !== "string" || data.id.trim().length === 0) {
      errors.push(`uptime-checks/${fileName}: missing required "id".`);
    } else {
      uptimeCheckIds.add(data.id);
    }
    if (!isManagedResource("uptimeCheck", data, config)) {
      errors.push(
        `uptime-checks/${fileName}: displayName must start with "${config.managedDisplayNamePrefix}".`,
      );
    }
    if (data.monitoredResource?.type !== "uptime_url") {
      errors.push(`uptime-checks/${fileName}: monitoredResource.type must be "uptime_url".`);
    }
    if (data.monitoredResource?.labels?.project_id !== config.projectId) {
      errors.push(
        `uptime-checks/${fileName}: monitoredResource.labels.project_id must equal "${config.projectId}".`,
      );
    }
    if (!data.httpCheck?.useSsl || !data.httpCheck?.validateSsl) {
      errors.push(`uptime-checks/${fileName}: httpCheck must enforce HTTPS with SSL validation.`);
    }
    if (typeof data.httpCheck?.path !== "string" || !data.httpCheck.path.startsWith("/")) {
      errors.push(`uptime-checks/${fileName}: httpCheck.path must start with "/".`);
    }
    if (!Array.isArray(data.selectedRegions) || data.selectedRegions.length < 2) {
      errors.push(
        `uptime-checks/${fileName}: selectedRegions must include at least 2 regions for multi-region alerting.`,
      );
    }
  }

  const definedMetricNames = new Set();
  for (const { fileName, data } of logMetrics) {
    if (!isManagedResource("logMetric", data, config)) {
      errors.push(
        `log-metrics/${fileName}: metric name must start with "${config.managedMetricPrefix}".`,
      );
    } else {
      definedMetricNames.add(data.name);
    }
    for (const filterErr of validateFilterSyntax(data.filter, { allowTemplates: false })) {
      errors.push(`log-metrics/${fileName}: ${filterErr}`);
    }
    if (
      typeof data.filter === "string" &&
      (!data.filter.includes(`service_name="${config.serviceName}"`) ||
        !data.filter.includes(`location="${config.region}"`))
    ) {
      errors.push(
        `log-metrics/${fileName}: filter must scope to service_name="${config.serviceName}" and location="${config.region}".`,
      );
    }
    if (!data.metricDescriptor?.metricKind || !data.metricDescriptor?.valueType) {
      errors.push(
        `log-metrics/${fileName}: metricDescriptor must define metricKind and valueType.`,
      );
    }
    if (data.metricDescriptor?.valueType === "DISTRIBUTION") {
      if (typeof data.valueExtractor !== "string" || data.valueExtractor.trim().length === 0) {
        errors.push(`log-metrics/${fileName}: DISTRIBUTION metric requires valueExtractor.`);
      }
      if (!isPlainObject(data.bucketOptions)) {
        errors.push(`log-metrics/${fileName}: DISTRIBUTION metric requires bucketOptions.`);
      }
    }
  }

  for (const { fileName, data } of alertPolicies) {
    if (!isManagedResource("alertPolicy", data, config)) {
      errors.push(
        `alert-policies/${fileName}: must have displayName starting with "${config.managedDisplayNamePrefix}" and userLabels.${config.managedLabelKey}="${config.managedLabelValue}".`,
      );
    }
    if (Array.isArray(data.notificationChannels) && data.notificationChannels.length > 0) {
      errors.push(
        `alert-policies/${fileName}: notificationChannels must be empty in declarative JSON (inject via MONITORING_NOTIFICATION_CHANNELS secret/variable).`,
      );
    }
    const serialized = JSON.stringify(data);
    if (
      EMAIL_PATTERN.test(serialized) ||
      PHONE_PATTERN.test(data.notificationChannels?.join("") ?? "")
    ) {
      errors.push(
        `alert-policies/${fileName}: must not contain hardcoded personal contact addresses.`,
      );
    }
    const docContent =
      typeof data.documentation?.content === "string" ? data.documentation.content : "";
    const runbookMatches = [...docContent.matchAll(RUNBOOK_PATH_PATTERN)].map(
      (match) => `docs/runbooks/${match[1]}`,
    );
    const uniqueRunbooks = [...new Set(runbookMatches)].sort(compareStrings);
    if (uniqueRunbooks.length === 0) {
      errors.push(
        `alert-policies/${fileName}: documentation.content must reference a runbook under "docs/runbooks/<slug>.md".`,
      );
    } else {
      for (const runbookPath of uniqueRunbooks) {
        if (!fileExists(resolve(repoRoot, runbookPath))) {
          errors.push(
            `alert-policies/${fileName}: referenced runbook "${runbookPath}" does not exist.`,
          );
        }
      }
    }
    if (!Array.isArray(data.conditions) || data.conditions.length === 0) {
      errors.push(`alert-policies/${fileName}: must define at least one condition.`);
      continue;
    }
    for (const [idx, condition] of data.conditions.entries()) {
      const filter = condition?.conditionThreshold?.filter;
      for (const filterErr of validateFilterSyntax(filter, { allowTemplates: true })) {
        errors.push(`alert-policies/${fileName}: conditions[${idx}]: ${filterErr}`);
      }
      if (typeof filter === "string") {
        const userMetricMatch = filter.match(/logging\.googleapis\.com\/user\/([a-zA-Z0-9_]+)/);
        if (userMetricMatch?.[1] && !definedMetricNames.has(userMetricMatch[1])) {
          errors.push(
            `alert-policies/${fileName}: conditions[${idx}] references unknown log-based metric "${userMetricMatch[1]}".`,
          );
        }
        const uptimeRefMatch = filter.match(/\$\{UPTIME_CHECK_ID:([^}]+)\}/);
        if (uptimeRefMatch?.[1] && !uptimeCheckIds.has(uptimeRefMatch[1])) {
          errors.push(
            `alert-policies/${fileName}: conditions[${idx}] references unknown uptime check id "${uptimeRefMatch[1]}".`,
          );
        }
      }
    }
  }

  for (const { fileName, data } of slos) {
    if (typeof data.id !== "string" || data.id.trim().length === 0) {
      errors.push(`slos/${fileName}: missing required "id".`);
    }
    if (!isManagedResource("slo", data, config)) {
      errors.push(
        `slos/${fileName}: must have displayName starting with "${config.managedDisplayNamePrefix}" and userLabels.${config.managedLabelKey}="${config.managedLabelValue}".`,
      );
    }
    if (typeof data.goal !== "number" || data.goal <= 0 || data.goal >= 1) {
      errors.push(`slos/${fileName}: goal must be a number strictly between 0 and 1.`);
    }
    if (typeof data.rollingPeriod !== "string" || !/^\d+s$/.test(data.rollingPeriod)) {
      errors.push(`slos/${fileName}: rollingPeriod must be a duration string ending in "s".`);
    }
    const ratio = data.serviceLevelIndicator?.requestBased?.goodTotalRatio;
    if (!ratio) {
      errors.push(
        `slos/${fileName}: serviceLevelIndicator.requestBased.goodTotalRatio is required.`,
      );
    } else {
      for (const key of ["goodServiceFilter", "totalServiceFilter"]) {
        for (const filterErr of validateFilterSyntax(ratio[key], { allowTemplates: false })) {
          errors.push(`slos/${fileName}: ${key}: ${filterErr}`);
        }
      }
    }
  }

  return errors;
}

/**
 * Normalizes a Cloud Monitoring UptimeCheckConfig, stripping server-managed fields.
 */
export function normalizeUptimeCheck(raw) {
  const acceptedCodes = (raw.httpCheck?.acceptedResponseStatusCodes ?? []).map((entry) =>
    entry.statusClass !== undefined
      ? { statusClass: entry.statusClass }
      : { statusValue: Number(entry.statusValue) },
  );

  return canonicalize({
    displayName: raw.displayName,
    monitoredResource: {
      type: raw.monitoredResource?.type,
      labels: raw.monitoredResource?.labels ?? {},
    },
    httpCheck: {
      requestMethod: raw.httpCheck?.requestMethod ?? "GET",
      path: raw.httpCheck?.path ?? "/",
      port: Number(raw.httpCheck?.port ?? 443),
      useSsl: Boolean(raw.httpCheck?.useSsl),
      validateSsl: Boolean(raw.httpCheck?.validateSsl),
      acceptedResponseStatusCodes: acceptedCodes,
    },
    contentMatchers: (raw.contentMatchers ?? []).map((matcher) => ({
      content: matcher.content,
      matcher: matcher.matcher ?? "CONTAINS_STRING",
    })),
    period: raw.period,
    timeout: raw.timeout,
    checkerType: raw.checkerType ?? "STATIC_IP_CHECKERS",
    selectedRegions: [...(raw.selectedRegions ?? [])],
  });
}

/**
 * Normalizes a Cloud Logging LogMetric, stripping server-managed metadata.
 */
export function normalizeLogMetric(raw) {
  const normalized = {
    name: raw.name,
    description: raw.description ?? "",
    filter: raw.filter,
    metricDescriptor: {
      metricKind: raw.metricDescriptor?.metricKind,
      valueType: raw.metricDescriptor?.valueType,
      unit: raw.metricDescriptor?.unit ?? "1",
      ...(raw.metricDescriptor?.labels?.length
        ? {
            labels: raw.metricDescriptor.labels.map((label) => ({
              key: label.key,
              valueType: label.valueType ?? "STRING",
              description: label.description ?? "",
            })),
          }
        : {}),
    },
  };

  if (raw.labelExtractors && Object.keys(raw.labelExtractors).length > 0) {
    normalized.labelExtractors = raw.labelExtractors;
  }
  if (raw.valueExtractor) {
    normalized.valueExtractor = raw.valueExtractor;
  }
  if (raw.bucketOptions) {
    normalized.bucketOptions = raw.bucketOptions;
  }

  return canonicalize(normalized);
}

/**
 * Normalizes a Cloud Monitoring AlertPolicy, stripping server-managed fields
 * such as `name`, `creationRecord`, `mutationRecord`, `validity`, and condition names.
 */
export function normalizeAlertPolicy(raw) {
  const conditions = (raw.conditions ?? []).map((condition) => {
    const threshold = condition.conditionThreshold;
    return {
      displayName: condition.displayName,
      ...(threshold
        ? {
            conditionThreshold: {
              filter: threshold.filter,
              aggregations: (threshold.aggregations ?? []).map((agg) => ({
                alignmentPeriod: agg.alignmentPeriod,
                perSeriesAligner: agg.perSeriesAligner,
                ...(agg.crossSeriesReducer ? { crossSeriesReducer: agg.crossSeriesReducer } : {}),
                ...(agg.groupByFields?.length ? { groupByFields: [...agg.groupByFields] } : {}),
              })),
              comparison: threshold.comparison,
              thresholdValue: Number(threshold.thresholdValue),
              duration: threshold.duration,
              trigger: threshold.trigger ?? { count: 1 },
            },
          }
        : {}),
    };
  });

  return canonicalize({
    displayName: raw.displayName,
    documentation: raw.documentation
      ? {
          content: raw.documentation.content ?? "",
          mimeType: raw.documentation.mimeType ?? "text/markdown",
        }
      : undefined,
    userLabels: raw.userLabels ?? {},
    combiner: raw.combiner ?? "OR",
    enabled: raw.enabled ?? true,
    notificationChannels: [...(raw.notificationChannels ?? [])],
    conditions,
    alertStrategy: raw.alertStrategy
      ? {
          autoClose: raw.alertStrategy.autoClose,
        }
      : undefined,
  });
}

/**
 * Normalizes a Cloud Monitoring ServiceLevelObjective, stripping server-managed fields.
 */
export function normalizeSlo(raw) {
  const ratio = raw.serviceLevelIndicator?.requestBased?.goodTotalRatio;
  return canonicalize({
    displayName: raw.displayName,
    userLabels: raw.userLabels ?? {},
    goal: Number(raw.goal),
    rollingPeriod: raw.rollingPeriod,
    serviceLevelIndicator: {
      requestBased: {
        goodTotalRatio: {
          goodServiceFilter: ratio?.goodServiceFilter,
          totalServiceFilter: ratio?.totalServiceFilter,
        },
      },
    },
  });
}

function normalizeByKind(kind, resource) {
  if (kind === "uptimeCheck") {
    return normalizeUptimeCheck(resource);
  }
  if (kind === "logMetric") {
    return normalizeLogMetric(resource);
  }
  if (kind === "alertPolicy") {
    return normalizeAlertPolicy(resource);
  }
  if (kind === "slo") {
    return normalizeSlo(resource);
  }
  throw new Error(`Unsupported monitoring resource kind: ${kind}`);
}

function diffValues(expected, actual, path, diffs) {
  if (JSON.stringify(expected) === JSON.stringify(actual)) {
    return;
  }
  if (isPlainObject(expected) && isPlainObject(actual)) {
    const keys = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort(
      compareStrings,
    );
    for (const key of keys) {
      const nextPath = path ? `${path}.${key}` : key;
      diffValues(expected[key], actual[key], nextPath, diffs);
    }
    return;
  }
  diffs.push({ path, expected, actual });
}

/**
 * Computes field-level diffs between two normalized monitoring objects.
 */
export function diffObjects(desiredNormalized, liveNormalized) {
  const diffs = [];
  diffValues(desiredNormalized, liveNormalized, "", diffs);
  return diffs;
}

/**
 * Normalizes and compares a desired monitoring resource against its live counterpart.
 */
export function compareMonitoringResource(kind, desired, live) {
  const desiredNormalized = normalizeByKind(kind, desired);
  const liveNormalized = live ? normalizeByKind(kind, live) : null;
  const diffs = liveNormalized ? diffObjects(desiredNormalized, liveNormalized) : [];
  const inSync =
    liveNormalized !== null && JSON.stringify(desiredNormalized) === JSON.stringify(liveNormalized);

  return {
    inSync,
    desiredNormalized,
    liveNormalized,
    diffs,
  };
}

function formatDiffValue(value) {
  return value === undefined ? "undefined" : JSON.stringify(value);
}

/**
 * Formats field-level diffs for console logs or Markdown step summaries.
 */
export function formatMonitoringDiff(diffs, options = {}) {
  const markdown = Boolean(options.markdown);
  return diffs.map(({ path, expected, actual }) => {
    const expectedText = formatDiffValue(expected);
    const actualText = formatDiffValue(actual);
    if (markdown) {
      return `  - \`${path}\`: expected \`${expectedText}\`, live \`${actualText}\``;
    }
    return `    - ${path}: expected ${expectedText}, live ${actualText}`;
  });
}

/**
 * Renders a Markdown summary of the monitoring sync / drift audit report.
 */
export function formatMonitoringSummary(report) {
  const heading = report.dryRun
    ? "### Cloud Monitoring Drift Audit (Dry Run)"
    : "### Cloud Monitoring Sync";
  const lines = [
    heading,
    `- Project: \`${report.projectId}\` | Service: \`${report.serviceName}\` (\`${report.region}\`)`,
    `- Status: **${report.hasDrift ? (report.dryRun ? "Drift Detected" : "Applied Changes") : "In Sync"}**`,
    "",
    "| Resource Type | Identifier | Status |",
    "| --- | --- | --- |",
  ];

  for (const item of report.resources) {
    lines.push(`| ${item.kind} | \`${item.identifier}\` | ${item.status} |`);
  }

  const driftedItems = report.resources.filter(
    (item) => item.status === "drifted" || item.status === "updated",
  );
  if (driftedItems.length > 0) {
    lines.push("", "#### Field-level diffs");
    for (const item of driftedItems) {
      lines.push(`- **${item.kind}** \`${item.identifier}\`:`);
      lines.push(...formatMonitoringDiff(item.diffs, { markdown: true }));
    }
  }

  const missingItems = report.resources.filter((item) => item.status === "missing");
  if (missingItems.length > 0) {
    lines.push("", "#### Missing resources");
    for (const item of missingItems) {
      lines.push(`- **${item.kind}** \`${item.identifier}\` does not exist in Google Cloud.`);
    }
  }

  if (report.dryRun && report.hasDrift) {
    lines.push(
      "",
      "Run **Sync Cloud Monitoring** on `main` (`dry_run: false`) to reconcile these resources.",
    );
  }

  lines.push("");
  return lines.join("\n");
}

function buildGcpHeaders(accessToken, hasBody = false) {
  return {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    ...(hasBody ? { "Content-Type": "application/json" } : {}),
  };
}

async function fetchJson(fetchImpl, url, { method = "GET", accessToken, body } = {}) {
  const res = await fetchImpl(url, {
    method,
    headers: buildGcpHeaders(accessToken, body !== undefined),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GCP API ${method} ${url} failed (HTTP ${res.status}): ${text}`);
  }
  if (res.status === 204) {
    return null;
  }
  return res.json();
}

function extractTrailingSegment(resourceName) {
  if (typeof resourceName !== "string") {
    return "";
  }
  const parts = resourceName.split("/");
  return parts[parts.length - 1] ?? "";
}

function getDefaultAccessToken() {
  const envToken = (process.env.GOOGLE_OAUTH_ACCESS_TOKEN ?? "").trim();
  if (envToken) {
    return envToken;
  }
  return execFileSync("gcloud", ["auth", "print-access-token"], {
    encoding: "utf8",
  }).trim();
}

/**
 * Runs the Cloud Monitoring & Cloud Logging drift audit or idempotent sync flow.
 */
export async function syncMonitoring({
  monitoringDir = "monitoring",
  dryRun = true,
  accessToken,
  getAccessToken = getDefaultAccessToken,
  serviceHost = "",
  notificationChannels = [],
  summaryPath,
  fetchImpl = fetch,
  logger = console,
  appendSummary = appendFileSync,
  readFile = readFileSync,
  readdir = readdirSync,
  repoRoot = DEFAULT_REPO_ROOT,
  fileExists = existsSync,
} = {}) {
  const bundle = loadMonitoringDefinitions(monitoringDir, { readFile, readdir });
  const validationErrors = validateMonitoringDefinitions(bundle, { repoRoot, fileExists });
  if (validationErrors.length > 0) {
    throw new Error(`Invalid monitoring definitions:\n- ${validationErrors.join("\n- ")}`);
  }

  const { config } = bundle;
  const { projectId, region, serviceName } = config;
  const resolvedHost = resolveServiceHost(serviceHost);
  if (!resolvedHost) {
    throw new Error(
      "MONITORING_SERVICE_HOST (or serviceHost option) is required to resolve the SERVICE_HOST placeholder in uptime checks.",
    );
  }

  const normalizedChannels = Array.isArray(notificationChannels)
    ? parseNotificationChannels(notificationChannels.join(","), projectId)
    : parseNotificationChannels(notificationChannels, projectId);

  const token = (accessToken ?? "").trim() || getAccessToken();
  if (!token) {
    throw new Error(
      "Google Cloud access token is required (set GOOGLE_OAUTH_ACCESS_TOKEN or authenticate with gcloud).",
    );
  }

  const resources = [];

  // 1. Reconcile Cloud Logging Log-Based Metrics
  const liveMetricsRes = await fetchJson(
    fetchImpl,
    `${LOGGING_API_BASE}/projects/${projectId}/metrics`,
    { accessToken: token },
  );
  const liveMetrics = (liveMetricsRes?.metrics ?? []).filter((m) =>
    isManagedResource("logMetric", m, config),
  );
  const liveMetricsByName = new Map(liveMetrics.map((m) => [m.name, m]));

  for (const { data: desired } of bundle.logMetrics) {
    const live = liveMetricsByName.get(desired.name) ?? null;
    const comparison = compareMonitoringResource("logMetric", desired, live);

    if (comparison.inSync) {
      logger.log(`[in-sync] logMetric "${desired.name}"`);
      resources.push({
        kind: "logMetric",
        identifier: desired.name,
        status: "in-sync",
        diffs: [],
      });
      continue;
    }

    if (dryRun) {
      const status = live ? "drifted" : "missing";
      logger.log(`[${status}] logMetric "${desired.name}"`);
      for (const line of formatMonitoringDiff(comparison.diffs)) {
        logger.log(line);
      }
      resources.push({
        kind: "logMetric",
        identifier: desired.name,
        status,
        diffs: comparison.diffs,
      });
      continue;
    }

    if (live) {
      await fetchJson(
        fetchImpl,
        `${LOGGING_API_BASE}/projects/${projectId}/metrics/${encodeURIComponent(desired.name)}`,
        { method: "PUT", accessToken: token, body: desired },
      );
      logger.log(`[updated] logMetric "${desired.name}"`);
      resources.push({
        kind: "logMetric",
        identifier: desired.name,
        status: "updated",
        diffs: comparison.diffs,
      });
    } else {
      await fetchJson(fetchImpl, `${LOGGING_API_BASE}/projects/${projectId}/metrics`, {
        method: "POST",
        accessToken: token,
        body: desired,
      });
      logger.log(`[created] logMetric "${desired.name}"`);
      resources.push({
        kind: "logMetric",
        identifier: desired.name,
        status: "created",
        diffs: [],
      });
    }
  }

  // 2. Reconcile Cloud Monitoring Uptime Checks
  const liveUptimeRes = await fetchJson(
    fetchImpl,
    `${MONITORING_API_BASE}/projects/${projectId}/uptimeCheckConfigs`,
    { accessToken: token },
  );
  const liveUptimes = (liveUptimeRes?.uptimeCheckConfigs ?? []).filter((u) =>
    isManagedResource("uptimeCheck", u, config),
  );
  const liveUptimeByDisplayName = new Map(liveUptimes.map((u) => [u.displayName, u]));
  const uptimeCheckIdMap = {};

  for (const { data: rawDesired } of bundle.uptimeChecks) {
    const { id: logicalId, ...desiredPayload } = resolveTemplateVariables(rawDesired, {
      serviceHost: resolvedHost,
    });
    const live = liveUptimeByDisplayName.get(desiredPayload.displayName) ?? null;
    if (live?.name) {
      uptimeCheckIdMap[logicalId] = extractTrailingSegment(live.name);
    }

    const comparison = compareMonitoringResource("uptimeCheck", desiredPayload, live);

    if (comparison.inSync) {
      logger.log(`[in-sync] uptimeCheck "${desiredPayload.displayName}"`);
      resources.push({
        kind: "uptimeCheck",
        identifier: desiredPayload.displayName,
        status: "in-sync",
        diffs: [],
      });
      continue;
    }

    if (dryRun) {
      if (!uptimeCheckIdMap[logicalId]) {
        uptimeCheckIdMap[logicalId] = `<pending:${logicalId}>`;
      }
      const status = live ? "drifted" : "missing";
      logger.log(`[${status}] uptimeCheck "${desiredPayload.displayName}"`);
      for (const line of formatMonitoringDiff(comparison.diffs)) {
        logger.log(line);
      }
      resources.push({
        kind: "uptimeCheck",
        identifier: desiredPayload.displayName,
        status,
        diffs: comparison.diffs,
      });
      continue;
    }

    if (live) {
      const updateMask = [
        "displayName",
        "httpCheck",
        "contentMatchers",
        "period",
        "timeout",
        "checkerType",
        "selectedRegions",
      ].join(",");
      const updated = await fetchJson(
        fetchImpl,
        `${MONITORING_API_BASE}/${live.name}?updateMask=${encodeURIComponent(updateMask)}`,
        { method: "PATCH", accessToken: token, body: { ...desiredPayload, name: live.name } },
      );
      if (updated?.name) {
        uptimeCheckIdMap[logicalId] = extractTrailingSegment(updated.name);
      }
      logger.log(`[updated] uptimeCheck "${desiredPayload.displayName}"`);
      resources.push({
        kind: "uptimeCheck",
        identifier: desiredPayload.displayName,
        status: "updated",
        diffs: comparison.diffs,
      });
    } else {
      const created = await fetchJson(
        fetchImpl,
        `${MONITORING_API_BASE}/projects/${projectId}/uptimeCheckConfigs`,
        { method: "POST", accessToken: token, body: desiredPayload },
      );
      if (created?.name) {
        uptimeCheckIdMap[logicalId] = extractTrailingSegment(created.name);
      }
      logger.log(`[created] uptimeCheck "${desiredPayload.displayName}"`);
      resources.push({
        kind: "uptimeCheck",
        identifier: desiredPayload.displayName,
        status: "created",
        diffs: [],
      });
    }
  }

  // 3. Reconcile Cloud Monitoring Alert Policies
  const liveAlertsRes = await fetchJson(
    fetchImpl,
    `${MONITORING_API_BASE}/projects/${projectId}/alertPolicies`,
    { accessToken: token },
  );
  const liveAlerts = (liveAlertsRes?.alertPolicies ?? []).filter((a) =>
    isManagedResource("alertPolicy", a, config),
  );
  const liveAlertByDisplayName = new Map(liveAlerts.map((a) => [a.displayName, a]));

  for (const { data: rawDesired } of bundle.alertPolicies) {
    const resolvedPolicy = {
      ...resolveTemplateVariables(rawDesired, {
        serviceHost: resolvedHost,
        uptimeCheckIds: uptimeCheckIdMap,
      }),
      notificationChannels: normalizedChannels,
    };
    const live = liveAlertByDisplayName.get(resolvedPolicy.displayName) ?? null;
    const comparison = compareMonitoringResource("alertPolicy", resolvedPolicy, live);

    if (comparison.inSync) {
      logger.log(`[in-sync] alertPolicy "${resolvedPolicy.displayName}"`);
      resources.push({
        kind: "alertPolicy",
        identifier: resolvedPolicy.displayName,
        status: "in-sync",
        diffs: [],
      });
      continue;
    }

    if (dryRun) {
      const status = live ? "drifted" : "missing";
      logger.log(`[${status}] alertPolicy "${resolvedPolicy.displayName}"`);
      for (const line of formatMonitoringDiff(comparison.diffs)) {
        logger.log(line);
      }
      resources.push({
        kind: "alertPolicy",
        identifier: resolvedPolicy.displayName,
        status,
        diffs: comparison.diffs,
      });
      continue;
    }

    if (live) {
      const updateMask = [
        "displayName",
        "documentation",
        "userLabels",
        "combiner",
        "enabled",
        "notificationChannels",
        "conditions",
        "alertStrategy",
      ].join(",");
      await fetchJson(
        fetchImpl,
        `${MONITORING_API_BASE}/${live.name}?updateMask=${encodeURIComponent(updateMask)}`,
        { method: "PATCH", accessToken: token, body: { ...resolvedPolicy, name: live.name } },
      );
      logger.log(`[updated] alertPolicy "${resolvedPolicy.displayName}"`);
      resources.push({
        kind: "alertPolicy",
        identifier: resolvedPolicy.displayName,
        status: "updated",
        diffs: comparison.diffs,
      });
    } else {
      await fetchJson(fetchImpl, `${MONITORING_API_BASE}/projects/${projectId}/alertPolicies`, {
        method: "POST",
        accessToken: token,
        body: resolvedPolicy,
      });
      logger.log(`[created] alertPolicy "${resolvedPolicy.displayName}"`);
      resources.push({
        kind: "alertPolicy",
        identifier: resolvedPolicy.displayName,
        status: "created",
        diffs: [],
      });
    }
  }

  // 4. Reconcile Cloud Run Service Level Objectives (SLOs)
  const liveServicesRes = await fetchJson(
    fetchImpl,
    `${MONITORING_API_BASE}/projects/${projectId}/services`,
    { accessToken: token },
  );
  const cloudRunService = (liveServicesRes?.services ?? []).find(
    (svc) => svc.cloudRun?.serviceName === serviceName && svc.cloudRun?.location === region,
  );

  let liveSlos = [];
  if (cloudRunService?.name) {
    const liveSlosRes = await fetchJson(
      fetchImpl,
      `${MONITORING_API_BASE}/${cloudRunService.name}/serviceLevelObjectives`,
      { accessToken: token },
    );
    liveSlos = (liveSlosRes?.serviceLevelObjectives ?? []).filter((s) =>
      isManagedResource("slo", s, config),
    );
  }
  const liveSloByDisplayName = new Map(liveSlos.map((s) => [s.displayName, s]));

  for (const { data: rawDesired } of bundle.slos) {
    const { id: sloId, ...desiredPayload } = rawDesired;
    const live = liveSloByDisplayName.get(desiredPayload.displayName) ?? null;
    const comparison = compareMonitoringResource("slo", desiredPayload, live);

    if (comparison.inSync) {
      logger.log(`[in-sync] slo "${desiredPayload.displayName}"`);
      resources.push({
        kind: "slo",
        identifier: desiredPayload.displayName,
        status: "in-sync",
        diffs: [],
      });
      continue;
    }

    if (dryRun) {
      const status = live ? "drifted" : "missing";
      logger.log(`[${status}] slo "${desiredPayload.displayName}"`);
      for (const line of formatMonitoringDiff(comparison.diffs)) {
        logger.log(line);
      }
      resources.push({
        kind: "slo",
        identifier: desiredPayload.displayName,
        status,
        diffs: comparison.diffs,
      });
      continue;
    }

    if (!cloudRunService?.name) {
      throw new Error(
        `Cloud Monitoring service for Cloud Run "${serviceName}" in "${region}" was not found in project "${projectId}". Deploy the service first so Cloud Monitoring registers it.`,
      );
    }

    if (live) {
      const updateMask = [
        "displayName",
        "userLabels",
        "goal",
        "rollingPeriod",
        "serviceLevelIndicator",
      ].join(",");
      await fetchJson(
        fetchImpl,
        `${MONITORING_API_BASE}/${live.name}?updateMask=${encodeURIComponent(updateMask)}`,
        { method: "PATCH", accessToken: token, body: { ...desiredPayload, name: live.name } },
      );
      logger.log(`[updated] slo "${desiredPayload.displayName}"`);
      resources.push({
        kind: "slo",
        identifier: desiredPayload.displayName,
        status: "updated",
        diffs: comparison.diffs,
      });
    } else {
      await fetchJson(
        fetchImpl,
        `${MONITORING_API_BASE}/${cloudRunService.name}/serviceLevelObjectives?serviceLevelObjectiveId=${encodeURIComponent(sloId)}`,
        { method: "POST", accessToken: token, body: desiredPayload },
      );
      logger.log(`[created] slo "${desiredPayload.displayName}"`);
      resources.push({
        kind: "slo",
        identifier: desiredPayload.displayName,
        status: "created",
        diffs: [],
      });
    }
  }

  const hasDrift = resources.some((item) => item.status !== "in-sync");
  const report = {
    projectId,
    region,
    serviceName,
    dryRun,
    hasDrift,
    resources,
  };

  const summaryMarkdown = formatMonitoringSummary(report);
  if (summaryPath) {
    appendSummary(summaryPath, summaryMarkdown);
  }

  if (dryRun && hasDrift) {
    logger.log(
      "::error::Cloud Monitoring drift detected. Review the step summary for missing or drifted resources.",
    );
    return { exitCode: 1, ...report, summaryMarkdown };
  }

  return { exitCode: 0, ...report, summaryMarkdown };
}

async function runCli() {
  const args = process.argv.slice(2);
  const validateOnly = args.includes("--validate-only") || process.env.VALIDATE_ONLY === "true";
  const monitoringDir = process.env.MONITORING_DIR ?? "monitoring";

  if (validateOnly) {
    const bundle = loadMonitoringDefinitions(monitoringDir);
    const errors = validateMonitoringDefinitions(bundle);
    if (errors.length > 0) {
      for (const err of errors) {
        console.error(`::error::${err}`);
      }
      process.exit(1);
    }
    console.log(
      `Validated ${bundle.logMetrics.length} log metrics, ${bundle.uptimeChecks.length} uptime checks, ${bundle.alertPolicies.length} alert policies, and ${bundle.slos.length} SLOs in ${monitoringDir}/.`,
    );
    process.exit(0);
  }

  const result = await syncMonitoring({
    monitoringDir,
    dryRun: process.env.DRY_RUN !== "false",
    accessToken: process.env.GOOGLE_OAUTH_ACCESS_TOKEN ?? "",
    serviceHost: process.env.MONITORING_SERVICE_HOST ?? "",
    notificationChannels: process.env.MONITORING_NOTIFICATION_CHANNELS ?? "",
    summaryPath: process.env.GITHUB_STEP_SUMMARY,
  });
  process.exit(result.exitCode);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  await runCli();
}
