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

export interface BaseStructuredLogRecord {
  readonly level: ActiveLogLevel;
  readonly event?: string;
  readonly severity?: CloudLogSeverity;
  readonly message?: string | null;
}

export type StructuredLogSink<TRecord> = (line: string, record: TRecord) => void;

export interface StructuredLogger<TRecord extends BaseStructuredLogRecord> {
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

  function emit(record: TRecord): void {
    try {
      const threshold = getEffectiveLogLevel();
      if (threshold === "silent" || LOG_LEVEL_WEIGHT[record.level] < LOG_LEVEL_WEIGHT[threshold]) {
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
      const enrichedRecord = {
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
    emit,
    setSinkForTests,
    setLevelForTests,
  };
}
