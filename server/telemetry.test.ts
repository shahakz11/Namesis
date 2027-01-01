// @vitest-environment node
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_TELEMETRY_TS_MS } from "../shared/telemetry.js";
import { ALLOWED_DIAGNOSTIC_METADATA_KEYS as CLIENT_ALLOWED_DIAGNOSTIC_METADATA_KEYS } from "../src/telemetry/diagnostics.js";
import { createAppServer } from "./index.js";
import handleTelemetryRequest, {
  ALLOWED_DIAGNOSTIC_METADATA_KEYS,
  MAX_TELEMETRY_BODY_BYTES,
  resetTelemetryRateLimitForTests,
  setTelemetryLogLevelForTests,
  setTelemetryLogSinkForTests,
  TELEMETRY_RATE_LIMIT_MAX_REQUESTS,
  TELEMETRY_RATE_LIMIT_WINDOW_MS,
  type TelemetryLogRecord,
  validateTelemetryPayload,
} from "./telemetry.js";

function makeValidPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    kind: "error",
    name: "TypeError",
    message: "Cannot read properties of undefined",
    stack:
      "TypeError: Cannot read properties of undefined\n    at mount (https://namesis.app/assets/index.js:1:100)",
    phase: "room:input",
    release: "a1b2c3d4e5f6",
    path: "/",
    ts: 1234,
    ...overrides,
  };
}

function makeTelemetryRequest(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("http://localhost:8080/api/telemetry", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function startTestServer(): Promise<{ server: Server; baseUrl: string }> {
  const server = createAppServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function stopTestServer(server: Server | null): Promise<void> {
  if (!server) return;
  await new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

describe("server/telemetry ingestion handler", () => {
  beforeEach(() => {
    resetTelemetryRateLimitForTests();
    setTelemetryLogSinkForTests(null);
    setTelemetryLogLevelForTests(null);
  });

  afterEach(() => {
    resetTelemetryRateLimitForTests();
    setTelemetryLogSinkForTests(null);
    setTelemetryLogLevelForTests(null);
  });

  it("returns HTTP 204 for valid events with Cache-Control: no-store and structured JSON logs", async () => {
    const logs: Array<{ line: string; record: TelemetryLogRecord }> = [];
    setTelemetryLogSinkForTests((line, record) => {
      logs.push({ line, record });
    });

    const req = makeTelemetryRequest(makeValidPayload(), {
      "x-forwarded-for": "203.0.113.99, 10.0.0.2",
      "x-request-id": "req-tel-001",
    });
    const res = await handleTelemetryRequest(req);

    expect(res.status).toBe(204);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Request-Id")).toBe("req-tel-001");
    expect(await res.text()).toBe("");

    expect(logs).toHaveLength(1);
    const entry = logs[0]!;
    expect(entry.record.event).toBe("telemetry.error");
    expect(entry.record.level).toBe("error");
    expect(entry.record.severity).toBe("ERROR");
    expect(entry.record.message).toBe("Cannot read properties of undefined");
    expect(entry.record.status).toBe(204);
    expect(entry.record.ok).toBe(true);
    expect(entry.record.kind).toBe("error");
    expect(entry.record.name).toBe("TypeError");
    expect(entry.record.phase).toBe("room:input");
    expect(entry.record.release).toBe("a1b2c3d4e5f6");
    expect(entry.record.ipHash).toMatch(/^[a-f0-9]{12}$/);
    expect(entry.line).not.toContain("203.0.113.99");
  });

  it("re-scrubs ?room=ABCDE, tokens, hash fragments, and player nicknames server-side before logging", async () => {
    const logs: Array<{ line: string; record: TelemetryLogRecord }> = [];
    setTelemetryLogSinkForTests((line, record) => {
      logs.push({ line, record });
    });

    const dirtyPayload = makeValidPayload({
      message:
        'Crash at https://namesis.app/join?room=ABCDE#secret with hostToken=htok_999 clientToken="ctok_888" reconnectToken=rtok_777 nickname="דנה" hostNickname=YaelPrivate challengerName=RivalKvSecret',
      stack:
        'Error: boom\n    at join (https://namesis.app/assets/app.js?room=ABCDE&reconnectToken=rtok_stack#frag:10:5)\n    at payload ({"hostToken":"htok_json","clientToken":"ctok_json","reconnectToken":"rtok_json","nickname":"NoamSecret","challengerName":"RivalJsonSecret"})',
      path: "/room?room=ABCDE#hash",
    });

    const res = await handleTelemetryRequest(makeTelemetryRequest(dirtyPayload));
    expect(res.status).toBe(204);
    expect(logs).toHaveLength(1);

    const logLine = logs[0]!.line;
    expect(logs[0]!.record.path).toBe("/room");
    expect(logLine).not.toContain("ABCDE");
    expect(logLine).not.toContain("?room=");
    expect(logLine).not.toContain("#secret");
    expect(logLine).not.toContain("#frag");
    expect(logLine).not.toContain("#hash");
    expect(logLine).not.toContain("htok_999");
    expect(logLine).not.toContain("ctok_888");
    expect(logLine).not.toContain("rtok_777");
    expect(logLine).not.toContain("htok_json");
    expect(logLine).not.toContain("ctok_json");
    expect(logLine).not.toContain("rtok_json");
    expect(logLine).not.toContain("rtok_stack");
    expect(logLine).not.toContain("דנה");
    expect(logLine).not.toContain("YaelPrivate");
    expect(logLine).not.toContain("NoamSecret");
    expect(logLine).not.toContain("RivalKvSecret");
    expect(logLine).not.toContain("RivalJsonSecret");
  });

  it("rejects non-POST methods with 405 Method Not Allowed", async () => {
    for (const method of ["GET", "HEAD", "PUT", "DELETE", "PATCH"]) {
      const res = await handleTelemetryRequest(
        new Request("http://localhost:8080/api/telemetry", { method }),
      );
      expect(res.status).toBe(405);
      expect(res.headers.get("Allow")).toBe("POST");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    }
  });

  it("rejects malformed, empty, non-JSON, and schema-invalid payloads with 400", async () => {
    const emptyRes = await handleTelemetryRequest(makeTelemetryRequest(""));
    expect(emptyRes.status).toBe(400);
    expect(await emptyRes.json()).toEqual({ ok: false, error: "EMPTY_BODY" });

    const invalidJsonRes = await handleTelemetryRequest(makeTelemetryRequest("{bad-json"));
    expect(invalidJsonRes.status).toBe(400);
    expect(await invalidJsonRes.json()).toEqual({ ok: false, error: "INVALID_JSON" });

    const formContentTypeRes = await handleTelemetryRequest(
      makeTelemetryRequest("a=1&b=2", { "Content-Type": "application/x-www-form-urlencoded" }),
    );
    expect(formContentTypeRes.status).toBe(400);
    expect(await formContentTypeRes.json()).toEqual({
      ok: false,
      error: "UNSUPPORTED_CONTENT_TYPE",
    });

    const unknownFieldRes = await handleTelemetryRequest(
      makeTelemetryRequest(makeValidPayload({ nickname: "Dana" })),
    );
    expect(unknownFieldRes.status).toBe(400);
    expect(await unknownFieldRes.json()).toEqual({ ok: false, error: "UNKNOWN_FIELD" });

    const invalidKindRes = await handleTelemetryRequest(
      makeTelemetryRequest(makeValidPayload({ kind: "unknown_kind" })),
    );
    expect(invalidKindRes.status).toBe(400);
    expect(await invalidKindRes.json()).toEqual({ ok: false, error: "INVALID_KIND" });

    const invalidPhaseRes = await handleTelemetryRequest(
      makeTelemetryRequest(makeValidPayload({ phase: "room:secret" })),
    );
    expect(invalidPhaseRes.status).toBe(400);
    expect(await invalidPhaseRes.json()).toEqual({ ok: false, error: "INVALID_PHASE" });
  });

  it("clamps finite non-negative timestamps exceeding MAX_TELEMETRY_TS_MS while rejecting negative or non-finite timestamps", async () => {
    const logs: Array<{ line: string; record: TelemetryLogRecord }> = [];
    setTelemetryLogSinkForTests((line, record) => {
      logs.push({ line, record });
    });

    const longTabPayload = makeValidPayload({
      ts: MAX_TELEMETRY_TS_MS + 86_400_000,
    });
    const validated = validateTelemetryPayload(longTabPayload);
    expect(validated.ok).toBe(true);
    if (validated.ok) {
      expect(validated.payload.ts).toBe(MAX_TELEMETRY_TS_MS);
    }

    const res = await handleTelemetryRequest(makeTelemetryRequest(longTabPayload), {
      requestId: "req-long-tab-telemetry",
    });
    expect(res.status).toBe(204);
    expect(logs).toHaveLength(1);
    expect(logs[0]!.record.ts).toBe(MAX_TELEMETRY_TS_MS);

    // Negative and non-finite timestamps are still rejected with INVALID_TIMESTAMP
    const negativeRes = await handleTelemetryRequest(
      makeTelemetryRequest(makeValidPayload({ ts: -10 })),
    );
    expect(negativeRes.status).toBe(400);
    expect(await negativeRes.json()).toEqual({ ok: false, error: "INVALID_TIMESTAMP" });

    expect(validateTelemetryPayload(makeValidPayload({ ts: Number.NaN }))).toEqual({
      ok: false,
      error: "INVALID_TIMESTAMP",
    });
    expect(validateTelemetryPayload(makeValidPayload({ ts: Number.POSITIVE_INFINITY }))).toEqual({
      ok: false,
      error: "INVALID_TIMESTAMP",
    });
  });

  it("rejects oversized payloads with 413 PAYLOAD_TOO_LARGE", async () => {
    const oversized = JSON.stringify(
      makeValidPayload({ stack: "x".repeat(MAX_TELEMETRY_BODY_BYTES + 100) }),
    );
    const res = await handleTelemetryRequest(makeTelemetryRequest(oversized));
    expect(res.status).toBe(413);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({ ok: false, error: "PAYLOAD_TOO_LARGE" });
  });

  it("enforces per-IP rate limiting with 429 and Retry-After", async () => {
    let currentTime = Date.UTC(2026, 6, 1, 12, 0, 0);
    const now = () => currentTime;

    for (let i = 0; i < TELEMETRY_RATE_LIMIT_MAX_REQUESTS; i += 1) {
      const res = await handleTelemetryRequest(makeTelemetryRequest(makeValidPayload()), {
        ip: "198.51.100.20",
        now,
      });
      expect(res.status).toBe(204);
    }

    const limitedRes = await handleTelemetryRequest(makeTelemetryRequest(makeValidPayload()), {
      ip: "198.51.100.20",
      now,
    });
    expect(limitedRes.status).toBe(429);
    expect(limitedRes.headers.get("Cache-Control")).toBe("no-store");
    expect(Number(limitedRes.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    expect(await limitedRes.json()).toEqual({ ok: false, error: "RATE_LIMITED" });

    // Different IP is unaffected
    const otherIpRes = await handleTelemetryRequest(makeTelemetryRequest(makeValidPayload()), {
      ip: "198.51.100.21",
      now,
    });
    expect(otherIpRes.status).toBe(204);

    // Recovers after window elapses
    currentTime += TELEMETRY_RATE_LIMIT_WINDOW_MS + 1;
    const recoveredRes = await handleTelemetryRequest(makeTelemetryRequest(makeValidPayload()), {
      ip: "198.51.100.20",
      now,
    });
    expect(recoveredRes.status).toBe(204);
  });

  it("accepts kind: diagnostic with validated scope, level, and allowlisted scrubbed metadata while returning 204", async () => {
    expect(ALLOWED_DIAGNOSTIC_METADATA_KEYS).toEqual(CLIENT_ALLOWED_DIAGNOSTIC_METADATA_KEYS);

    const logs: Array<{ line: string; record: TelemetryLogRecord }> = [];
    setTelemetryLogSinkForTests((line, record) => {
      logs.push({ line, record });
    });

    const diagPayload = {
      v: 1,
      kind: "diagnostic",
      scope: "network.relay_post",
      level: "warn",
      name: "TypeError",
      message: "Failed at https://namesis.app/join?room=ABCDE#frag with hostToken=htok_secret_123",
      phase: "room:input",
      release: "a1b2c3d4e5f6",
      path: "/?room=ABCDE",
      ts: 4321,
      metadata: {
        failureStage: "fetch",
        country: "IL",
        httpStatus: 503,
        transportMode: "relay",
        errorKind: "network",
        recoverable: true,
        reason: "redirect https://namesis.app/play?room=ABCDE&clientToken=ctok_meta_999",
      },
    };

    const res = await handleTelemetryRequest(makeTelemetryRequest(diagPayload));
    expect(res.status).toBe(204);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(logs).toHaveLength(1);

    const entry = logs[0]!;
    expect(entry.record.event).toBe("telemetry.error");
    expect(entry.record.level).toBe("warn");
    expect(entry.record.severity).toBe("WARNING");
    expect(entry.record.kind).toBe("diagnostic");
    expect(entry.record.scope).toBe("network.relay_post");
    expect(entry.record.diagnosticLevel).toBe("warn");
    expect(entry.record.phase).toBe("room:input");
    expect(entry.record.release).toBe("a1b2c3d4e5f6");
    expect(entry.record.path).toBe("/");
    expect(entry.record.metadata).toEqual({
      failureStage: "fetch",
      country: "IL",
      httpStatus: 503,
      transportMode: "relay",
      errorKind: "network",
      recoverable: true,
      reason: "redirect https://namesis.app/play",
    });

    expect(entry.line).not.toContain("ABCDE");
    expect(entry.line).not.toContain("?room=");
    expect(entry.line).not.toContain("htok_secret_123");
    expect(entry.line).not.toContain("ctok_meta_999");
  });

  it("rejects kind: diagnostic with invalid scope, invalid level, unknown/prototype-pollution metadata keys, or non-flat metadata values", async () => {
    const baseDiagnostic = {
      v: 1,
      kind: "diagnostic",
      scope: "ui.db_preload",
      level: "error",
      name: "Error",
      message: "DB chunk failed",
      phase: "home",
      release: "a1b2c3d4e5f6",
    };

    const invalidScopeRes = await handleTelemetryRequest(
      makeTelemetryRequest({ ...baseDiagnostic, scope: "bad scope with spaces!" }),
    );
    expect(invalidScopeRes.status).toBe(400);
    expect(await invalidScopeRes.json()).toEqual({ ok: false, error: "INVALID_SCOPE" });

    const invalidLevelRes = await handleTelemetryRequest(
      makeTelemetryRequest({ ...baseDiagnostic, level: "debug" }),
    );
    expect(invalidLevelRes.status).toBe(400);
    expect(await invalidLevelRes.json()).toEqual({ ok: false, error: "INVALID_LEVEL" });

    const unknownMetaKeyRes = await handleTelemetryRequest(
      makeTelemetryRequest({
        ...baseDiagnostic,
        metadata: { failureStage: "fetch", nickname: "DanaSecret" },
      }),
    );
    expect(unknownMetaKeyRes.status).toBe(400);
    expect(await unknownMetaKeyRes.json()).toEqual({ ok: false, error: "INVALID_METADATA_KEY" });

    const protoMetaKeyRaw = JSON.stringify(baseDiagnostic).replace(
      /\}$/,
      ',"metadata":{"__proto__":"polluted"}}',
    );
    const protoMetaKeyRes = await handleTelemetryRequest(makeTelemetryRequest(protoMetaKeyRaw));
    expect(protoMetaKeyRes.status).toBe(400);
    expect(await protoMetaKeyRes.json()).toEqual({ ok: false, error: "INVALID_METADATA_KEY" });

    const nestedMetaValRes = await handleTelemetryRequest(
      makeTelemetryRequest({
        ...baseDiagnostic,
        metadata: { failureStage: { nested: true } },
      }),
    );
    expect(nestedMetaValRes.status).toBe(400);
    expect(await nestedMetaValRes.json()).toEqual({ ok: false, error: "INVALID_METADATA_VALUE" });

    const arrayMetaRes = await handleTelemetryRequest(
      makeTelemetryRequest({
        ...baseDiagnostic,
        metadata: ["not-an-object"],
      }),
    );
    expect(arrayMetaRes.status).toBe(400);
    expect(await arrayMetaRes.json()).toEqual({ ok: false, error: "INVALID_METADATA" });
  });

  it("accepts and logs valid sessionId, metadata.requestId, and metadata.roomIdHash while rejecting invalid formats", async () => {
    const logs: Array<{ line: string; record: TelemetryLogRecord }> = [];
    setTelemetryLogSinkForTests((line, record) => {
      logs.push({ line, record });
    });

    const validDiag = {
      v: 1,
      kind: "diagnostic",
      sessionId: "sess_corr_12345678",
      scope: "network.transport.client",
      level: "error",
      name: "TransportOffline",
      message: "Transport offline (relay_poll_failed)",
      phase: "room:input",
      release: "a1b2c3d4e5f6",
      metadata: {
        failureStage: "offline",
        transportMode: "relay",
        httpStatus: 504,
        requestId: "req_relay-001.abc",
        roomIdHash: "r_0123456789abcdef",
      },
    };

    const validated = validateTelemetryPayload(validDiag);
    expect(validated.ok).toBe(true);
    if (validated.ok) {
      expect(validated.payload.sessionId).toBe("sess_corr_12345678");
      expect(validated.payload.metadata?.requestId).toBe("req_relay-001.abc");
      expect(validated.payload.metadata?.roomIdHash).toBe("r_0123456789abcdef");
    }

    const res = await handleTelemetryRequest(makeTelemetryRequest(validDiag));
    expect(res.status).toBe(204);
    expect(logs).toHaveLength(1);
    expect(logs[0]?.record.level).toBe("error");
    expect(logs[0]?.record.severity).toBe("ERROR");
    expect(logs[0]?.record.sessionId).toBe("sess_corr_12345678");
    expect(logs[0]?.record.metadata).toEqual({
      failureStage: "offline",
      transportMode: "relay",
      httpStatus: 504,
      requestId: "req_relay-001.abc",
      roomIdHash: "r_0123456789abcdef",
    });

    // Reject invalid sessionId formats (too short, unsafe chars, wrong type)
    for (const badSessionId of ["short", "bad session!", 12345]) {
      const badRes = await handleTelemetryRequest(
        makeTelemetryRequest({ ...validDiag, sessionId: badSessionId }),
      );
      expect(badRes.status).toBe(400);
      expect(await badRes.json()).toEqual({ ok: false, error: "INVALID_SESSION_ID" });
    }

    // Reject invalid metadata.requestId formats
    for (const badRequestId of ["", "req with spaces", "req/slash", 42]) {
      const badRes = await handleTelemetryRequest(
        makeTelemetryRequest({
          ...validDiag,
          metadata: { ...validDiag.metadata, requestId: badRequestId },
        }),
      );
      expect(badRes.status).toBe(400);
      expect(await badRes.json()).toEqual({ ok: false, error: "INVALID_METADATA_VALUE" });
    }

    // Reject invalid metadata.roomIdHash formats (including raw room codes)
    for (const badRoomHash of ["ABCDE", "r_short", "r_ZZZZZZZZZZZZZZZZ", 99]) {
      const badRes = await handleTelemetryRequest(
        makeTelemetryRequest({
          ...validDiag,
          metadata: { ...validDiag.metadata, roomIdHash: badRoomHash },
        }),
      );
      expect(badRes.status).toBe(400);
      expect(await badRes.json()).toEqual({ ok: false, error: "INVALID_METADATA_VALUE" });
    }
  });

  it("uses the right-most proxy-appended X-Forwarded-For IP rather than spoofed left-most entries", async () => {
    let currentTime = Date.UTC(2026, 6, 1, 13, 0, 0);
    const now = () => currentTime;

    for (let i = 0; i < TELEMETRY_RATE_LIMIT_MAX_REQUESTS; i += 1) {
      const res = await handleTelemetryRequest(
        makeTelemetryRequest(makeValidPayload(), {
          "x-forwarded-for": `192.0.2.${i + 1}, 203.0.113.88`,
        }),
        { now },
      );
      expect(res.status).toBe(204);
    }

    const limitedRes = await handleTelemetryRequest(
      makeTelemetryRequest(makeValidPayload(), {
        "x-forwarded-for": "192.0.2.250, 203.0.113.88",
      }),
      { now },
    );
    expect(limitedRes.status).toBe(429);
    expect(await limitedRes.json()).toEqual({ ok: false, error: "RATE_LIMITED" });
    currentTime += 1;
  });

  it("logs ERROR for all crash kinds and diagnostic errors, and WARNING for diagnostic warn or omitted level on stdout", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      setTelemetryLogLevelForTests("debug");

      const cases: ReadonlyArray<{
        kind:
          | "mount_error"
          | "boot_timeout"
          | "error"
          | "unhandledrejection"
          | "preload_error"
          | "diagnostic";
        diagnosticLevel?: "error" | "warn";
        expectedLevel: "error" | "warn";
        expectedSeverity: "ERROR" | "WARNING";
      }> = [
        { kind: "mount_error", expectedLevel: "error", expectedSeverity: "ERROR" },
        { kind: "boot_timeout", expectedLevel: "error", expectedSeverity: "ERROR" },
        { kind: "error", expectedLevel: "error", expectedSeverity: "ERROR" },
        { kind: "unhandledrejection", expectedLevel: "error", expectedSeverity: "ERROR" },
        { kind: "preload_error", expectedLevel: "error", expectedSeverity: "ERROR" },
        {
          kind: "diagnostic",
          diagnosticLevel: "error",
          expectedLevel: "error",
          expectedSeverity: "ERROR",
        },
        {
          kind: "diagnostic",
          diagnosticLevel: "warn",
          expectedLevel: "warn",
          expectedSeverity: "WARNING",
        },
        {
          kind: "diagnostic",
          expectedLevel: "warn",
          expectedSeverity: "WARNING",
        },
      ];

      for (let i = 0; i < cases.length; i += 1) {
        const testCase = cases[i]!;
        const payload = makeValidPayload({
          kind: testCase.kind,
          ...(testCase.diagnosticLevel !== undefined ? { level: testCase.diagnosticLevel } : {}),
        });
        const res = await handleTelemetryRequest(makeTelemetryRequest(payload), {
          requestId: `req-${testCase.kind}-${i}`,
        });
        expect(res.status).toBe(204);
      }

      expect(logSpy).toHaveBeenCalledTimes(cases.length);
      expect(warnSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();

      for (let i = 0; i < cases.length; i += 1) {
        const testCase = cases[i]!;
        const parsed = JSON.parse(String(logSpy.mock.calls[i]?.[0])) as TelemetryLogRecord;
        expect(parsed.level).toBe(testCase.expectedLevel);
        expect(parsed.severity).toBe(testCase.expectedSeverity);
        expect(parsed.kind).toBe(testCase.kind);
        expect(parsed.diagnosticLevel).toBe(testCase.diagnosticLevel);
        expect(parsed.status).toBe(204);
        expect(parsed.message).toBe("Cannot read properties of undefined");
      }
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("evicts a 10% batch of oldest IP buckets at saturation while preserving 429 Retry-After on recent IPs", async () => {
    let currentTime = Date.UTC(2026, 6, 1, 14, 0, 0);
    const now = () => currentTime;

    // Exhaust the oldest IP up to TELEMETRY_RATE_LIMIT_MAX_REQUESTS
    for (let i = 0; i < TELEMETRY_RATE_LIMIT_MAX_REQUESTS; i += 1) {
      const res = await handleTelemetryRequest(makeTelemetryRequest(makeValidPayload()), {
        ip: "10.70.0.0",
        now,
      });
      expect(res.status).toBe(204);
    }
    const oldestLimited = await handleTelemetryRequest(makeTelemetryRequest(makeValidPayload()), {
      ip: "10.70.0.0",
      now,
    });
    expect(oldestLimited.status).toBe(429);
    expect(Number(oldestLimited.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);

    // Fill the remaining 1,999 buckets (reaching MAX_TELEMETRY_RATE_LIMIT_BUCKETS = 2,000)
    for (let i = 1; i < 2000; i += 1) {
      const ip = `10.70.${Math.floor(i / 256)}.${i % 256}`;
      const res = await handleTelemetryRequest(makeTelemetryRequest(makeValidPayload()), {
        ip,
        now,
      });
      expect(res.status).toBe(204);
    }

    // Exhaust a recent IP (index 1999) so we can verify it stays rate-limited after batch eviction
    const recentIp = `10.70.${Math.floor(1999 / 256)}.${1999 % 256}`;
    for (let i = 1; i < TELEMETRY_RATE_LIMIT_MAX_REQUESTS; i += 1) {
      const res = await handleTelemetryRequest(makeTelemetryRequest(makeValidPayload()), {
        ip: recentIp,
        now,
      });
      expect(res.status).toBe(204);
    }
    expect(
      (
        await handleTelemetryRequest(makeTelemetryRequest(makeValidPayload()), {
          ip: recentIp,
          now,
        })
      ).status,
    ).toBe(429);

    // 2,001st unique IP triggers a 10% batch eviction (200 oldest IPs, including 10.70.0.0)
    currentTime += 50;
    const overflowRes = await handleTelemetryRequest(makeTelemetryRequest(makeValidPayload()), {
      ip: "10.80.0.1",
      now,
    });
    expect(overflowRes.status).toBe(204);

    // Evicted oldest IP is allowed again, while recentIp remains 429 with Retry-After
    const oldestAfterEvict = await handleTelemetryRequest(
      makeTelemetryRequest(makeValidPayload()),
      { ip: "10.70.0.0", now },
    );
    expect(oldestAfterEvict.status).toBe(204);

    const recentStillLimited = await handleTelemetryRequest(
      makeTelemetryRequest(makeValidPayload()),
      { ip: recentIp, now },
    );
    expect(recentStillLimited.status).toBe(429);
    expect(Number(recentStillLimited.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);

    // After the window elapses, expired buckets are swept and recentIp recovers
    currentTime += TELEMETRY_RATE_LIMIT_WINDOW_MS + 1;
    const recentRecovered = await handleTelemetryRequest(makeTelemetryRequest(makeValidPayload()), {
      ip: recentIp,
      now,
    });
    expect(recentRecovered.status).toBe(204);
  });
});

describe("server/index HTTP routing for /api/telemetry and .map blocking", () => {
  let server: Server | null = null;
  let baseUrl = "";

  beforeEach(async () => {
    resetTelemetryRateLimitForTests();
    const started = await startTestServer();
    server = started.server;
    baseUrl = started.baseUrl;
  });

  afterEach(async () => {
    await stopTestServer(server);
    server = null;
    resetTelemetryRateLimitForTests();
  });

  it("routes POST /api/telemetry with 204, security headers, Cache-Control: no-store, and 413 cap", async () => {
    const okRes = await fetch(`${baseUrl}/api/telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(makeValidPayload()),
    });
    expect(okRes.status).toBe(204);
    expect(okRes.headers.get("cache-control")).toBe("no-store");
    expect(okRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(okRes.headers.get("x-frame-options")).toBe("DENY");

    const oversizedRes = await fetch(`${baseUrl}/api/telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "a".repeat(MAX_TELEMETRY_BODY_BYTES + 256),
    });
    expect(oversizedRes.status).toBe(413);
    expect(oversizedRes.headers.get("cache-control")).toBe("no-store");
    expect(await oversizedRes.json()).toEqual({ ok: false, error: "PAYLOAD_TOO_LARGE" });
  });

  it("never serves .map sourcemap files publicly (returns 404)", async () => {
    const mapRes = await fetch(`${baseUrl}/assets/index.js.map`);
    expect(mapRes.status).toBe(404);
    expect(mapRes.headers.get("cache-control")).toBe("no-store");
  });
});
