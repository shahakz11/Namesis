// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type ActiveLogLevel,
  type BaseStructuredLogRecord,
  createStructuredLogger,
  getActiveTraceContext,
  LOG_LEVEL_WEIGHT,
  parseCloudTraceContext,
  parseLogLevel,
  resolveGoogleCloudProjectId,
  runWithTraceContext,
} from "./logger.js";

interface TestLogRecord extends BaseStructuredLogRecord {
  readonly level: ActiveLogLevel;
  readonly event: string;
  readonly detail?: string;
}

describe("server/logger", () => {
  const trackedEnvKeys = [
    "TEST_PRIMARY_LOG_LEVEL",
    "TEST_FALLBACK_LOG_LEVEL",
    "GOOGLE_CLOUD_PROJECT",
  ] as const;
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

  it("matches shouldEmit with emit across log levels, env vars, sink defaults, and setLevelForTests", () => {
    const activeLevels: readonly ActiveLogLevel[] = ["debug", "info", "warn", "error"];
    const logger = createStructuredLogger<TestLogRecord>([
      "TEST_PRIMARY_LOG_LEVEL",
      "TEST_FALLBACK_LOG_LEVEL",
    ]);

    // Default in VITEST with no sink or level override is silent
    for (const level of activeLevels) {
      expect(logger.shouldEmit(level)).toBe(false);
    }

    // Attaching a test sink defaults effective threshold to info
    const emitted: ActiveLogLevel[] = [];
    logger.setSinkForTests((_line, record) => emitted.push(record.level));
    expect(activeLevels.map((l) => logger.shouldEmit(l))).toEqual([false, true, true, true]);

    // Env var precedence and invalid fallback
    process.env["TEST_FALLBACK_LOG_LEVEL"] = "warn";
    expect(activeLevels.map((l) => logger.shouldEmit(l))).toEqual([false, false, true, true]);

    process.env["TEST_PRIMARY_LOG_LEVEL"] = "invalid-level";
    expect(activeLevels.map((l) => logger.shouldEmit(l))).toEqual([false, false, true, true]);

    process.env["TEST_PRIMARY_LOG_LEVEL"] = "debug";
    expect(activeLevels.map((l) => logger.shouldEmit(l))).toEqual([true, true, true, true]);

    // Explicit setLevelForTests overrides env vars and matches emit() for every threshold
    const thresholds = ["debug", "info", "warn", "error", "silent"] as const;
    for (const threshold of thresholds) {
      logger.setLevelForTests(threshold);
      for (const level of activeLevels) {
        const before = emitted.length;
        const expected = logger.shouldEmit(level);
        logger.emit({ level, event: `evt-${threshold}-${level}` });
        const didEmit = emitted.length > before;
        expect(didEmit).toBe(expected);
        expect(expected).toBe(
          threshold !== "silent" && LOG_LEVEL_WEIGHT[level] >= LOG_LEVEL_WEIGHT[threshold],
        );
      }
    }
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

  it("strictly parses valid X-Cloud-Trace-Context headers and rejects malformed or injection inputs", () => {
    expect(parseCloudTraceContext("105445aa7843bc8bf206b12000100000/1234567890;o=1")).toEqual({
      traceId: "105445aa7843bc8bf206b12000100000",
      spanId: "1234567890",
      traceSampled: true,
    });
    expect(parseCloudTraceContext("  ABCDEF0123456789ABCDEF0123456789/42;o=0  ")).toEqual({
      traceId: "abcdef0123456789abcdef0123456789",
      spanId: "42",
      traceSampled: false,
    });
    expect(parseCloudTraceContext("105445aa7843bc8bf206b12000100000;o=1")).toEqual({
      traceId: "105445aa7843bc8bf206b12000100000",
      traceSampled: true,
    });
    expect(parseCloudTraceContext("105445aa7843bc8bf206b12000100000")).toEqual({
      traceId: "105445aa7843bc8bf206b12000100000",
      traceSampled: false,
    });
    expect(
      parseCloudTraceContext([
        "105445aa7843bc8bf206b12000100000/18446744073709551615;o=1",
        "ignored",
      ]),
    ).toEqual({
      traceId: "105445aa7843bc8bf206b12000100000",
      spanId: "18446744073709551615",
      traceSampled: true,
    });

    // Reject malformed, empty, all-zero, overflow, or injection attempts
    expect(parseCloudTraceContext(undefined)).toBeNull();
    expect(parseCloudTraceContext(null)).toBeNull();
    expect(parseCloudTraceContext("")).toBeNull();
    expect(parseCloudTraceContext("00000000000000000000000000000000/1;o=1")).toBeNull();
    expect(parseCloudTraceContext("short-trace-id/1;o=1")).toBeNull();
    expect(parseCloudTraceContext("105445aa7843bc8bf206b12000100000/notanumber;o=1")).toBeNull();
    expect(
      parseCloudTraceContext("105445aa7843bc8bf206b12000100000/18446744073709551616;o=1"),
    ).toBeNull();
    expect(parseCloudTraceContext("105445aa7843bc8bf206b12000100000/1;o=2")).toBeNull();
    expect(
      parseCloudTraceContext('105445aa7843bc8bf206b12000100000/1;o=1\n{"injected":true}'),
    ).toBeNull();
    expect(parseCloudTraceContext("105445aa7843bc8bf206b12000100000/../evil")).toBeNull();

    expect(resolveGoogleCloudProjectId("famous-continuum-5c43l")).toBe("famous-continuum-5c43l");
    expect(resolveGoogleCloudProjectId("bad/project\nid")).toBeNull();
    expect(resolveGoogleCloudProjectId("   ")).toBeNull();
  });

  it("attaches Cloud Trace fields inside runWithTraceContext when GOOGLE_CLOUD_PROJECT is valid, and omits them when absent or malformed", async () => {
    const logger = createStructuredLogger<TestLogRecord>(["TEST_PRIMARY_LOG_LEVEL"]);
    const records: TestLogRecord[] = [];
    logger.setSinkForTests((_line, record) => records.push(record));

    process.env["GOOGLE_CLOUD_PROJECT"] = "famous-continuum-5c43l";
    const ctx = parseCloudTraceContext("105445aa7843bc8bf206b12000100000/987654321;o=1");

    await runWithTraceContext(ctx, async () => {
      expect(getActiveTraceContext()).toEqual(ctx);
      await Promise.resolve();
      logger.emit({ level: "info", event: "traced.event" });
    });

    expect(getActiveTraceContext()).toBeUndefined();
    expect(records[0]).toMatchObject({
      level: "info",
      severity: "INFO",
      event: "traced.event",
      "logging.googleapis.com/trace":
        "projects/famous-continuum-5c43l/traces/105445aa7843bc8bf206b12000100000",
      "logging.googleapis.com/spanId": "987654321",
      "logging.googleapis.com/trace_sampled": true,
    });

    // Without spanId, spanId field is omitted while trace and trace_sampled are still attached
    const ctxNoSpan = parseCloudTraceContext("abcdef0123456789abcdef0123456789;o=0");
    runWithTraceContext(ctxNoSpan, () => {
      logger.emit({ level: "info", event: "traced.no-span" });
    });
    expect(records[1]).toMatchObject({
      event: "traced.no-span",
      "logging.googleapis.com/trace":
        "projects/famous-continuum-5c43l/traces/abcdef0123456789abcdef0123456789",
      "logging.googleapis.com/trace_sampled": false,
    });
    expect(records[1]?.["logging.googleapis.com/spanId"]).toBeUndefined();

    // Missing GOOGLE_CLOUD_PROJECT omits trace fields
    delete process.env["GOOGLE_CLOUD_PROJECT"];
    runWithTraceContext(ctx, () => {
      logger.emit({ level: "info", event: "no-project" });
    });
    expect(records[2]?.["logging.googleapis.com/trace"]).toBeUndefined();
    expect(records[2]?.["logging.googleapis.com/spanId"]).toBeUndefined();
    expect(records[2]?.["logging.googleapis.com/trace_sampled"]).toBeUndefined();

    // Malformed GOOGLE_CLOUD_PROJECT omits trace fields safely
    process.env["GOOGLE_CLOUD_PROJECT"] = "evil/project\ninjection";
    runWithTraceContext(ctx, () => {
      logger.emit({ level: "info", event: "bad-project" });
    });
    expect(records[3]?.["logging.googleapis.com/trace"]).toBeUndefined();

    // Malformed manually constructed trace context omits trace fields safely
    process.env["GOOGLE_CLOUD_PROJECT"] = "famous-continuum-5c43l";
    runWithTraceContext({ traceId: "not-hex\ninjected", spanId: "abc", traceSampled: true }, () => {
      logger.emit({ level: "info", event: "bad-context" });
    });
    expect(records[4]?.["logging.googleapis.com/trace"]).toBeUndefined();
    expect(records[4]?.["logging.googleapis.com/spanId"]).toBeUndefined();

    // Outside trace context omits trace fields
    logger.emit({ level: "info", event: "outside-context" });
    expect(records[5]?.["logging.googleapis.com/trace"]).toBeUndefined();
  });
});

describe("server/relayLogger RELAY_LOG_HASH_SALT consistency and production startup warning", () => {
  const trackedEnvKeys = ["RELAY_LOG_HASH_SALT", "NODE_ENV", "K_SERVICE"] as const;
  const savedEnv = new Map<string, string | undefined>();

  for (const key of trackedEnvKeys) {
    savedEnv.set(key, process.env[key]);
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const key of trackedEnvKeys) {
      const original = savedEnv.get(key);
      if (original === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = original;
      }
    }
    const relayLogger = await import("./relayLogger.js");
    relayLogger.setRelayLogSinkForTests(null);
    relayLogger.setRelayLogLevelForTests(null);
    relayLogger.resetFallbackHashSaltWarningForTests();
  });

  it("produces identical 12-character room and IP hashes across separate process contexts when RELAY_LOG_HASH_SALT is set", async () => {
    process.env["RELAY_LOG_HASH_SALT"] = "shared-cloud-run-secret-salt-value";

    vi.resetModules();
    const processA = await import("./relayLogger.js");
    vi.resetModules();
    const processB = await import("./relayLogger.js");
    expect(processA).not.toBe(processB);

    const roomHashA = processA.hashRelayIdentifier("room", "ABCD1");
    const roomHashB = processB.hashRelayIdentifier("room", "ABCD1");
    const ipHashA = processA.hashRelayIdentifier("ip", "198.51.100.42");
    const ipHashB = processB.hashRelayIdentifier("ip", "198.51.100.42");

    expect(roomHashA).toMatch(/^[0-9a-f]{12}$/);
    expect(roomHashA).toBe(roomHashB);
    expect(ipHashA).toMatch(/^[0-9a-f]{12}$/);
    expect(ipHashA).toBe(ipHashB);
    expect(roomHashA).not.toBe(ipHashA);

    // Without RELAY_LOG_HASH_SALT, separate process contexts diverge due to random processHashSalt
    delete process.env["RELAY_LOG_HASH_SALT"];
    const fallbackHashA = processA.hashRelayIdentifier("room", "ABCD1");
    const fallbackHashB = processB.hashRelayIdentifier("room", "ABCD1");
    expect(fallbackHashA).not.toBe(fallbackHashB);
  });

  it("logs a single production warning when RELAY_LOG_HASH_SALT is unset without leaking salt, room codes, or IPs", async () => {
    delete process.env["RELAY_LOG_HASH_SALT"];
    process.env["NODE_ENV"] = "production";

    const relayLogger = await import("./relayLogger.js");
    relayLogger.resetFallbackHashSaltWarningForTests();

    const records: Array<{ line: string; record: unknown }> = [];
    relayLogger.setRelayLogLevelForTests("warn");
    relayLogger.setRelayLogSinkForTests((line, record) => {
      records.push({ line, record });
    });

    expect(relayLogger.checkRelayHashSaltConfiguration()).toBe(false);
    // Repeated checks or hashing emit the warning only once per process
    expect(relayLogger.checkRelayHashSaltConfiguration()).toBe(false);
    relayLogger.hashRelayIdentifier("room", "SECRET_ROOM");
    relayLogger.hashRelayIdentifier("ip", "203.0.113.77");

    expect(records).toHaveLength(1);
    const entry = records[0];
    expect(entry?.record).toMatchObject({
      level: "warn",
      event: "relay.diagnostic",
      scope: "server.relay_logger.hash_salt",
      metadata: {
        subsystem: "relay_logger",
        reason: "fallback_process_hash_salt",
      },
    });
    expect(entry?.line).not.toContain("SECRET_ROOM");
    expect(entry?.line).not.toContain("203.0.113.77");

    // When RELAY_LOG_HASH_SALT is configured, no warning is emitted
    records.length = 0;
    relayLogger.resetFallbackHashSaltWarningForTests();
    process.env["RELAY_LOG_HASH_SALT"] = "super-secret-salt-should-never-log";
    expect(relayLogger.checkRelayHashSaltConfiguration()).toBe(true);
    expect(records).toHaveLength(0);
  });
});
