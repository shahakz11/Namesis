export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";

export type ActiveLogLevel = Exclude<LogLevel, "silent">;

export type StructuredLogSink<TRecord> = (line: string, record: TRecord) => void;

export interface StructuredLogger<TRecord extends { readonly level: ActiveLogLevel }> {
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

export function createStructuredLogger<TRecord extends { readonly level: ActiveLogLevel }>(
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
      const line = JSON.stringify(record);
      if (sinkOverrideForTests !== null) {
        sinkOverrideForTests(line, record);
        return;
      }
      if (record.level === "error") {
        console.error(line);
      } else if (record.level === "warn") {
        console.warn(line);
      } else {
        console.log(line);
      }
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
