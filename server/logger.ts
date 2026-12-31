import { AsyncLocalStorage } from "node:async_hooks";

export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";

export type ActiveLogLevel = Exclude<LogLevel, "silent">;

export type CloudLogSeverity = "DEBUG" | "INFO" | "WARNING" | "ERROR";

export const LOG_LEVEL_TO_SEVERITY: Readonly<Record<ActiveLogLevel, CloudLogSeverity>> = {
  debug: "DEBUG",
  info: "INFO",
  warn: "WARNING",
  error: "ERROR",
};

export function mapLogLevelToSeverity(level: ActiveLogLevel): CloudLogSeverity {
  return LOG_LEVEL_TO_SEVERITY[level];
}

export interface CloudTraceContext {
  readonly traceId: string;
  readonly spanId?: string;
  readonly traceSampled: boolean;
}

export interface BaseStructuredLogRecord {
  readonly level: ActiveLogLevel;
  readonly event?: string;
  readonly severity?: CloudLogSeverity;
  readonly message?: string | null;
  readonly "logging.googleapis.com/trace"?: string;
  readonly "logging.googleapis.com/spanId"?: string;
  readonly "logging.googleapis.com/trace_sampled"?: boolean;
}

const CLOUD_TRACE_HEADER_REGEX = /^([0-9a-fA-F]{32})(?:\/(\d{1,20}))?(?:;o=([01]))?$/;
const VALID_TRACE_ID_REGEX = /^[0-9a-fA-F]{32}$/;
const ALL_ZERO_TRACE_ID_REGEX = /^0{32}$/;
const VALID_SPAN_ID_REGEX = /^\d{1,20}$/;
const SAFE_GCP_PROJECT_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_UINT64 = 18446744073709551615n;

const traceContextStorage = new AsyncLocalStorage<CloudTraceContext>();

function isValidSpanId(raw: string): boolean {
  if (!VALID_SPAN_ID_REGEX.test(raw)) return false;
  try {
    return BigInt(raw) <= MAX_UINT64;
  } catch {
    // benign-catch: invalid BigInt literal cannot be a valid uint64 spanId
    return false;
  }
}

function normalizeTraceId(raw: string): string | null {
  if (!VALID_TRACE_ID_REGEX.test(raw) || ALL_ZERO_TRACE_ID_REGEX.test(raw)) {
    return null;
  }
  return raw.toLowerCase();
}

export function resolveGoogleCloudProjectId(
  raw: string | undefined = process.env["GOOGLE_CLOUD_PROJECT"],
): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_GCP_PROJECT_ID_REGEX.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function parseCloudTraceContext(
  rawHeader: string | string[] | null | undefined,
): CloudTraceContext | null {
  const value =
    typeof rawHeader === "string"
      ? rawHeader
      : Array.isArray(rawHeader) && typeof rawHeader[0] === "string"
        ? rawHeader[0]
        : null;
  if (value === null) return null;

  const trimmed = value.trim();
  if (!trimmed) return null;

  const match = CLOUD_TRACE_HEADER_REGEX.exec(trimmed);
  if (!match) return null;

  const rawTraceId = match[1];
  const rawSpanId = match[2];
  const rawSampled = match[3];
  if (!rawTraceId) return null;

  const traceId = normalizeTraceId(rawTraceId);
  if (traceId === null) return null;

  if (rawSpanId !== undefined && !isValidSpanId(rawSpanId)) {
    return null;
  }

  return rawSpanId !== undefined
    ? {
        traceId,
        spanId: rawSpanId,
        traceSampled: rawSampled === "1",
      }
    : {
        traceId,
        traceSampled: rawSampled === "1",
      };
}

export function runWithTraceContext<T>(
  context: CloudTraceContext | null | undefined,
  fn: () => T,
): T {
  if (!context) {
    return fn();
  }
  return traceContextStorage.run(context, fn);
}

export function getActiveTraceContext(): CloudTraceContext | undefined {
  return traceContextStorage.getStore();
}

function buildCloudTraceLogFields(
  context: CloudTraceContext | undefined,
  rawProjectId: string | undefined,
): Partial<
  Pick<
    BaseStructuredLogRecord,
    | "logging.googleapis.com/trace"
    | "logging.googleapis.com/spanId"
    | "logging.googleapis.com/trace_sampled"
  >
> {
  if (!context) return {};
  const projectId = resolveGoogleCloudProjectId(rawProjectId);
  if (projectId === null) return {};

  const traceId = typeof context.traceId === "string" ? normalizeTraceId(context.traceId) : null;
  if (traceId === null) return {};

  if (context.spanId !== undefined) {
    if (typeof context.spanId !== "string" || !isValidSpanId(context.spanId)) {
      return {};
    }
    return {
      "logging.googleapis.com/trace": `projects/${projectId}/traces/${traceId}`,
      "logging.googleapis.com/spanId": context.spanId,
      "logging.googleapis.com/trace_sampled": Boolean(context.traceSampled),
    };
  }

  return {
    "logging.googleapis.com/trace": `projects/${projectId}/traces/${traceId}`,
    "logging.googleapis.com/trace_sampled": Boolean(context.traceSampled),
  };
}

export type StructuredLogSink<TRecord> = (line: string, record: TRecord) => void;

export interface StructuredLogger<TRecord extends BaseStructuredLogRecord> {
  shouldEmit(level: ActiveLogLevel): boolean;
  emit(record: TRecord): void;
  setSinkForTests(sink: StructuredLogSink<TRecord> | null): void;
  setLevelForTests(level: LogLevel | null): void;
}

export const LOG_LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

export function parseLogLevel(raw: string | undefined): LogLevel | null {
  if (!raw) return null;
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === "debug" ||
    normalized === "info" ||
    normalized === "warn" ||
    normalized === "error" ||
    normalized === "silent"
  ) {
    return normalized;
  }
  return null;
}

export function createStructuredLogger<TRecord extends BaseStructuredLogRecord>(
  envVarNames: readonly string[],
): StructuredLogger<TRecord> {
  const orderedEnvVars = [...envVarNames];
  let sinkOverrideForTests: StructuredLogSink<TRecord> | null = null;
  let levelOverrideForTests: LogLevel | null = null;

  function getEffectiveLogLevel(): LogLevel {
    if (levelOverrideForTests !== null) {
      return levelOverrideForTests;
    }
    for (const envName of orderedEnvVars) {
      const envLevel = parseLogLevel(process.env[envName]);
      if (envLevel !== null) {
        return envLevel;
      }
    }
    if (sinkOverrideForTests !== null) {
      return "info";
    }
    if (process.env["VITEST"] === "true" || process.env["NODE_ENV"] === "test") {
      return "silent";
    }
    return "info";
  }

  function shouldEmit(level: ActiveLogLevel): boolean {
    const threshold = getEffectiveLogLevel();
    return threshold !== "silent" && LOG_LEVEL_WEIGHT[level] >= LOG_LEVEL_WEIGHT[threshold];
  }

  function emit(record: TRecord): void {
    try {
      if (!shouldEmit(record.level)) {
        return;
      }
      const severity = record.severity ?? mapLogLevelToSeverity(record.level);
      const fallbackMessage =
        typeof record.event === "string" && record.event.trim().length > 0
          ? record.event.trim()
          : `${record.level} log`;
      const message =
        typeof record.message === "string" && record.message.trim().length > 0
          ? record.message
          : fallbackMessage;
      const traceFields = buildCloudTraceLogFields(
        traceContextStorage.getStore(),
        process.env["GOOGLE_CLOUD_PROJECT"],
      );
      const enrichedRecord = {
        ...traceFields,
        ...record,
        severity,
        message,
      } as TRecord;
      const line = JSON.stringify(enrichedRecord);
      if (sinkOverrideForTests !== null) {
        sinkOverrideForTests(line, enrichedRecord);
        return;
      }
      // Always write structured JSON logs to stdout so Cloud Logging reads the JSON `severity`
      // field instead of reclassifying stderr lines as ERROR.
      console.log(line);
    } catch {
      // benign-catch: logging must never abort or fail a server response
    }
  }

  function setSinkForTests(sink: StructuredLogSink<TRecord> | null): void {
    sinkOverrideForTests = sink;
  }

  function setLevelForTests(level: LogLevel | null): void {
    levelOverrideForTests = level;
  }

  return {
    shouldEmit,
    emit,
    setSinkForTests,
    setLevelForTests,
  };
}
