// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type ActiveLogLevel,
  createStructuredLogger,
  LOG_LEVEL_WEIGHT,
  parseLogLevel,
} from "./logger.js";

interface TestLogRecord {
  readonly level: ActiveLogLevel;
  readonly event: string;
  readonly detail?: string;
}

describe("server/logger", () => {
  const trackedEnvKeys = ["TEST_PRIMARY_LOG_LEVEL", "TEST_FALLBACK_LOG_LEVEL"] as const;
  const savedEnv = new Map<string, string | undefined>();

  for (const key of trackedEnvKeys) {
    savedEnv.set(key, process.env[key]);
  }

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of trackedEnvKeys) {
      const original = savedEnv.get(key);
      if (original === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = original;
      }
    }
  });

  it("orders LOG_LEVEL_WEIGHT monotonically from debug to silent", () => {
    expect(LOG_LEVEL_WEIGHT.debug).toBeLessThan(LOG_LEVEL_WEIGHT.info);
    expect(LOG_LEVEL_WEIGHT.info).toBeLessThan(LOG_LEVEL_WEIGHT.warn);
    expect(LOG_LEVEL_WEIGHT.warn).toBeLessThan(LOG_LEVEL_WEIGHT.error);
    expect(LOG_LEVEL_WEIGHT.error).toBeLessThan(LOG_LEVEL_WEIGHT.silent);
  });

  it("parses valid log levels case-insensitively and rejects invalid inputs", () => {
    expect(parseLogLevel("debug")).toBe("debug");
    expect(parseLogLevel(" INFO ")).toBe("info");
    expect(parseLogLevel("Warn")).toBe("warn");
    expect(parseLogLevel("ERROR")).toBe("error");
    expect(parseLogLevel("silent")).toBe("silent");

    expect(parseLogLevel(undefined)).toBeNull();
    expect(parseLogLevel("")).toBeNull();
    expect(parseLogLevel("   ")).toBeNull();
    expect(parseLogLevel("verbose")).toBeNull();
  });

  it("resolves ordered environment variable precedence and falls back when primary is invalid", () => {
    const logger = createStructuredLogger<TestLogRecord>([
      "TEST_PRIMARY_LOG_LEVEL",
      "TEST_FALLBACK_LOG_LEVEL",
    ]);
    const records: TestLogRecord[] = [];
    logger.setSinkForTests((_line, record) => records.push(record));

    process.env["TEST_FALLBACK_LOG_LEVEL"] = "warn";
    logger.emit({ level: "info", event: "skip-info" });
    logger.emit({ level: "warn", event: "emit-warn" });
    expect(records.map((r) => r.event)).toEqual(["emit-warn"]);

    // Invalid primary value falls back to secondary env var
    process.env["TEST_PRIMARY_LOG_LEVEL"] = "not-a-level";
    logger.emit({ level: "info", event: "still-skipped" });
    logger.emit({ level: "error", event: "emit-error" });
    expect(records.map((r) => r.event)).toEqual(["emit-warn", "emit-error"]);

    // Valid primary value overrides fallback
    process.env["TEST_PRIMARY_LOG_LEVEL"] = "debug";
    logger.emit({ level: "debug", event: "emit-debug" });
    expect(records.map((r) => r.event)).toEqual(["emit-warn", "emit-error", "emit-debug"]);

    // Explicit test level override takes highest precedence
    logger.setLevelForTests("silent");
    logger.emit({ level: "error", event: "silenced" });
    expect(records.map((r) => r.event)).toEqual(["emit-warn", "emit-error", "emit-debug"]);
  });

  it("keeps sink and level overrides strictly isolated across logger instances", () => {
    const loggerA = createStructuredLogger<TestLogRecord>(["TEST_PRIMARY_LOG_LEVEL"]);
    const loggerB = createStructuredLogger<TestLogRecord>(["TEST_FALLBACK_LOG_LEVEL"]);

    const recordsA: TestLogRecord[] = [];
    const recordsB: TestLogRecord[] = [];

    loggerA.setSinkForTests((_line, record) => recordsA.push(record));
    loggerA.setLevelForTests("error");
    loggerB.setSinkForTests((_line, record) => recordsB.push(record));

    loggerA.emit({ level: "info", event: "a-info" });
    loggerA.emit({ level: "error", event: "a-error" });
    loggerB.emit({ level: "info", event: "b-info" });

    expect(recordsA.map((r) => r.event)).toEqual(["a-error"]);
    expect(recordsB.map((r) => r.event)).toEqual(["b-info"]);
  });

  it("routes all structured JSON logs to stdout (console.log) with Cloud Logging severity and message, and stays silent by default in tests", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const logger = createStructuredLogger<TestLogRecord>(["TEST_PRIMARY_LOG_LEVEL"]);

    // Default in VITEST is silent when no sink or level override is set
    logger.emit({ level: "error", event: "default-silent" });
    expect(logSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();

    logger.setLevelForTests("debug");
    logger.emit({ level: "debug", event: "evt-debug" });
    logger.emit({ level: "info", event: "evt-info" });
    logger.emit({ level: "warn", event: "evt-warn" });
    logger.emit({ level: "error", event: "evt-error" });

    expect(logSpy).toHaveBeenCalledTimes(4);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();

    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toEqual({
      level: "debug",
      severity: "DEBUG",
      message: "evt-debug",
      event: "evt-debug",
    });
    expect(JSON.parse(String(logSpy.mock.calls[1]?.[0]))).toEqual({
      level: "info",
      severity: "INFO",
      message: "evt-info",
      event: "evt-info",
    });
    expect(JSON.parse(String(logSpy.mock.calls[2]?.[0]))).toEqual({
      level: "warn",
      severity: "WARNING",
      message: "evt-warn",
      event: "evt-warn",
    });
    expect(JSON.parse(String(logSpy.mock.calls[3]?.[0]))).toEqual({
      level: "error",
      severity: "ERROR",
      message: "evt-error",
      event: "evt-error",
    });
  });

  it("swallows sink or serialization errors so logging never throws", () => {
    const logger = createStructuredLogger<TestLogRecord>(["TEST_PRIMARY_LOG_LEVEL"]);
    logger.setSinkForTests(() => {
      throw new Error("sink failure");
    });

    expect(() => logger.emit({ level: "error", event: "safe-emit" })).not.toThrow();
  });
});
