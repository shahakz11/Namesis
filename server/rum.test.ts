// @vitest-environment node
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAppServer } from "./index.js";
import { hashRelayIdentifier } from "./relayLogger.js";
import handleRumRequest, {
  MAX_RUM_BODY_BYTES,
  MAX_RUM_EVENTS_PER_BATCH,
  RUM_RATE_LIMIT_MAX_REQUESTS,
  RUM_RATE_LIMIT_WINDOW_MS,
  type RumEventLogRecord,
  type RumIngestLogRecord,
  type RumLogRecord,
  resetRumRateLimitForTests,
  setRumLogLevelForTests,
  setRumLogSinkForTests,
  validateRumPayload,
} from "./rum.js";

function makeValidPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    sessionId: "sess_abc1234567",
    deviceClass: "mobile",
    connectionType: "4g",
    events: [
      {
        kind: "vital",
        name: "LCP",
        value: 1850.25,
        rating: "good",
        delta: 1850.25,
        navigationType: "navigate",
        phase: "home",
        ts: 1900,
      },
      {
        kind: "chunk",
        chunk: "results",
        durationMs: 74.5,
        outcome: "ok",
        phase: "room:results",
        ts: 4200,
      },
      {
        kind: "shard",
        country: "IL",
        durationMs: 31.2,
        outcome: "ok",
        httpStatus: 200,
        phase: "room:results",
        ts: 4250,
      },
    ],
    ...overrides,
  };
}

function makeRumRequest(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("http://localhost:8080/api/rum", {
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

describe("server/rum ingestion handler", () => {
  const originalKService = process.env["K_SERVICE"];
  const originalTrustedProxyHops = process.env["TRUSTED_PROXY_HOPS"];

  const restoreProxyEnv = () => {
    if (originalKService === undefined) {
      delete process.env["K_SERVICE"];
    } else {
      process.env["K_SERVICE"] = originalKService;
    }
    if (originalTrustedProxyHops === undefined) {
      delete process.env["TRUSTED_PROXY_HOPS"];
    } else {
      process.env["TRUSTED_PROXY_HOPS"] = originalTrustedProxyHops;
    }
  };

  beforeEach(() => {
    resetRumRateLimitForTests();
    setRumLogSinkForTests(null);
    setRumLogLevelForTests(null);
    delete process.env["K_SERVICE"];
    delete process.env["TRUSTED_PROXY_HOPS"];
  });

  afterEach(() => {
    resetRumRateLimitForTests();
    setRumLogSinkForTests(null);
    setRumLogLevelForTests(null);
    restoreProxyEnv();
  });

  it("accepts valid RUM batches with 202 and emits structured JSON logs with hashed rightmost trusted-proxy IP only", async () => {
    process.env["K_SERVICE"] = "namesis";
    const logs: Array<{ line: string; record: RumLogRecord }> = [];
    setRumLogSinkForTests((line, record) => {
      logs.push({ line, record });
    });

    const req = makeRumRequest(makeValidPayload(), {
      "x-forwarded-for": "198.51.100.1, 203.0.113.42",
      "x-request-id": "req-rum-001",
    });
    const res = await handleRumRequest(req, { ip: "10.0.0.1" });

    expect(res.status).toBe(202);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(res.headers.get("X-Request-Id")).toBe("req-rum-001");
    expect(await res.json()).toEqual({ ok: true, accepted: 3 });

    // 1 lightweight rum.ingest summary + 3 flat rum.event records
    expect(logs).toHaveLength(4);
    const entry = logs[0]!;
    expect(entry.record.event).toBe("rum.ingest");
    const ingestRecord = entry.record as RumIngestLogRecord;
    expect(ingestRecord.level).toBe("info");
    expect(ingestRecord.severity).toBe("INFO");
    expect(ingestRecord.message).toBe("rum.ingest 202 accepted=3");
    expect(ingestRecord.status).toBe(202);
    expect(ingestRecord.ok).toBe(true);
    expect(ingestRecord.acceptedCount).toBe(3);
    expect(ingestRecord.sessionId).toBe("sess_abc1234567");
    expect(ingestRecord.release).toBeNull();
    expect(ingestRecord.deviceClass).toBe("mobile");
    expect(ingestRecord.connectionType).toBe("4g");
    expect("events" in ingestRecord).toBe(false);
    expect(ingestRecord.ipHash).toMatch(/^[a-f0-9]{12}$/);
    expect(ingestRecord.ipHash).toBe(hashRelayIdentifier("ip", "203.0.113.42"));
    expect(ingestRecord.ipHash).not.toBe(hashRelayIdentifier("ip", "198.51.100.1"));
    for (const log of logs) {
      expect(log.line).not.toContain("203.0.113.42");
      expect(log.line).not.toContain("198.51.100.1");
    }
  });

  it("blocks X-Forwarded-For prefix spoofing by rate-limiting on the rightmost trusted-proxy IP", async () => {
    process.env["K_SERVICE"] = "namesis";
    const fixedTime = Date.UTC(2026, 6, 1, 10, 0, 0);
    const now = () => fixedTime;

    for (let i = 1; i <= RUM_RATE_LIMIT_MAX_REQUESTS; i += 1) {
      const req = makeRumRequest(makeValidPayload(), {
        "x-forwarded-for": `198.51.100.${i}, 203.0.113.50`,
      });
      const res = await handleRumRequest(req, { ip: "10.0.0.1", now });
      expect(res.status).toBe(202);
    }

    const blockedReq = makeRumRequest(makeValidPayload(), {
      "x-forwarded-for": `198.51.100.${RUM_RATE_LIMIT_MAX_REQUESTS + 1}, 203.0.113.50`,
    });
    const blockedRes = await handleRumRequest(blockedReq, { ip: "10.0.0.1", now });
    expect(blockedRes.status).toBe(429);
    expect(blockedRes.headers.get("Cache-Control")).toBe("no-store");
    expect(Number(blockedRes.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    expect(await blockedRes.json()).toEqual({ ok: false, error: "RATE_LIMITED" });

    // A different rightmost client IP is still allowed
    const otherClientReq = makeRumRequest(makeValidPayload(), {
      "x-forwarded-for": "198.51.100.99, 203.0.113.51",
    });
    const otherClientRes = await handleRumRequest(otherClientReq, { ip: "10.0.0.1", now });
    expect(otherClientRes.status).toBe(202);
  });

  it("ignores X-Forwarded-For when no trusted proxy is configured and uses context.ip", async () => {
    const logs: Array<{ line: string; record: RumLogRecord }> = [];
    setRumLogSinkForTests((line, record) => {
      logs.push({ line, record });
    });

    const req = makeRumRequest(makeValidPayload(), {
      "x-forwarded-for": "198.51.100.1, 203.0.113.50",
    });
    const res = await handleRumRequest(req, { ip: "127.0.0.1" });

    expect(res.status).toBe(202);
    const ingestLogs = logs.filter((entry) => entry.record.event === "rum.ingest");
    expect(ingestLogs).toHaveLength(1);
    expect(ingestLogs[0]!.record.ipHash).toBe(hashRelayIdentifier("ip", "127.0.0.1"));
    expect(ingestLogs[0]!.record.ipHash).not.toBe(hashRelayIdentifier("ip", "203.0.113.50"));
  });

  it("handles TRUSTED_PROXY_HOPS, whitespace/empty X-Forwarded-For segments, and context.ip/unknown fallbacks", async () => {
    const ingestLogs: Array<{ line: string; record: RumIngestLogRecord }> = [];
    setRumLogSinkForTests((line, record) => {
      if (record.event === "rum.ingest") {
        ingestLogs.push({ line, record });
      }
    });

    // Empty segments and trailing comma with 1 trusted proxy hop
    process.env["TRUSTED_PROXY_HOPS"] = "1";
    const messyRes = await handleRumRequest(
      makeRumRequest(makeValidPayload(), {
        "x-forwarded-for": " 198.51.100.1 , , 203.0.113.50 , ",
      }),
      { ip: "10.0.0.2" },
    );
    expect(messyRes.status).toBe(202);
    expect(ingestLogs[0]!.record.ipHash).toBe(hashRelayIdentifier("ip", "203.0.113.50"));

    // Multi-hop trusted proxy selects the entry counting from the right
    process.env["TRUSTED_PROXY_HOPS"] = "2";
    const multiHopRes = await handleRumRequest(
      makeRumRequest(makeValidPayload(), {
        "x-forwarded-for": "198.51.100.1, 203.0.113.60, 10.0.0.5",
      }),
      { ip: "10.0.0.2" },
    );
    expect(multiHopRes.status).toBe(202);
    expect(ingestLogs[1]!.record.ipHash).toBe(hashRelayIdentifier("ip", "203.0.113.60"));

    // Empty/invalid X-Forwarded-For falls back to context.ip
    const fallbackToContextRes = await handleRumRequest(
      makeRumRequest(makeValidPayload(), {
        "x-forwarded-for": " , , ",
      }),
      { ip: "10.0.0.2" },
    );
    expect(fallbackToContextRes.status).toBe(202);
    expect(ingestLogs[2]!.record.ipHash).toBe(hashRelayIdentifier("ip", "10.0.0.2"));

    // Explicit TRUSTED_PROXY_HOPS=0 overrides K_SERVICE
    process.env["K_SERVICE"] = "namesis";
    process.env["TRUSTED_PROXY_HOPS"] = "0";
    const disabledOverrideRes = await handleRumRequest(
      makeRumRequest(makeValidPayload(), {
        "x-forwarded-for": "198.51.100.1, 203.0.113.70",
      }),
      { ip: "10.0.0.3" },
    );
    expect(disabledOverrideRes.status).toBe(202);
    expect(ingestLogs[3]!.record.ipHash).toBe(hashRelayIdentifier("ip", "10.0.0.3"));

    // Both X-Forwarded-For and context.ip absent falls back to "unknown" (ipHash: null)
    const unknownRes = await handleRumRequest(makeRumRequest(makeValidPayload()));
    expect(unknownRes.status).toBe(202);
    expect(ingestLogs[4]!.record.ipHash).toBeNull();
  });

  it("rejects non-POST methods with 405 Method Not Allowed", async () => {
    for (const method of ["GET", "HEAD", "PUT", "DELETE", "PATCH"]) {
      const res = await handleRumRequest(new Request("http://localhost:8080/api/rum", { method }));
      expect(res.status).toBe(405);
      expect(res.headers.get("Allow")).toBe("POST");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(await res.json()).toEqual({ ok: false, error: "METHOD_NOT_ALLOWED" });
    }
  });

  it("rejects unknown and PII fields at top level and inside events with 400 UNKNOWN_FIELD", async () => {
    const topLevelPii = [
      { nickname: "Dana" },
      { roomCode: "ABC12" },
      { url: "https://namesis.app/?room=ABC12" },
      { userAgent: "Mozilla/5.0" },
    ];
    for (const extra of topLevelPii) {
      const res = await handleRumRequest(makeRumRequest(makeValidPayload(extra)));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: "UNKNOWN_FIELD" });
    }

    const eventWithPii = makeValidPayload({
      events: [
        {
          kind: "shard",
          country: "IL",
          durationMs: 25,
          outcome: "ok",
          phase: "room:results",
          rawName: "דוד",
        },
      ],
    });
    const eventRes = await handleRumRequest(makeRumRequest(eventWithPii));
    expect(eventRes.status).toBe(400);
    expect(await eventRes.json()).toEqual({ ok: false, error: "UNKNOWN_FIELD" });
  });

  it("rejects invalid JSON, empty bodies, unsupported versions, and oversized batches", async () => {
    const emptyRes = await handleRumRequest(makeRumRequest(""));
    expect(emptyRes.status).toBe(400);
    expect(await emptyRes.json()).toEqual({ ok: false, error: "EMPTY_BODY" });

    const invalidJsonRes = await handleRumRequest(makeRumRequest("{not-json"));
    expect(invalidJsonRes.status).toBe(400);
    expect(await invalidJsonRes.json()).toEqual({ ok: false, error: "INVALID_JSON" });

    const badVersionRes = await handleRumRequest(makeRumRequest(makeValidPayload({ v: 2 })));
    expect(badVersionRes.status).toBe(400);
    expect(await badVersionRes.json()).toEqual({ ok: false, error: "UNSUPPORTED_VERSION" });

    const tooManyEvents = Array.from({ length: MAX_RUM_EVENTS_PER_BATCH + 1 }, () => ({
      kind: "chunk",
      chunk: "lobby",
      durationMs: 10,
      outcome: "ok",
      phase: "home",
    }));
    const tooManyRes = await handleRumRequest(
      makeRumRequest(makeValidPayload({ events: tooManyEvents })),
    );
    expect(tooManyRes.status).toBe(400);
    expect(await tooManyRes.json()).toEqual({ ok: false, error: "TOO_MANY_EVENTS" });
  });

  it("enforces strict payload size limits with 413 PAYLOAD_TOO_LARGE", async () => {
    const oversizedBody = "x".repeat(MAX_RUM_BODY_BYTES + 1);
    const res = await handleRumRequest(makeRumRequest(oversizedBody));
    expect(res.status).toBe(413);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({ ok: false, error: "PAYLOAD_TOO_LARGE" });
  });

  it("enforces per-IP sliding-window rate limits with 429 and Retry-After", async () => {
    let currentTime = Date.UTC(2026, 6, 1, 10, 0, 0);
    const now = () => currentTime;

    for (let i = 0; i < RUM_RATE_LIMIT_MAX_REQUESTS; i += 1) {
      const res = await handleRumRequest(makeRumRequest(makeValidPayload()), {
        ip: "198.51.100.10",
        now,
      });
      expect(res.status).toBe(202);
    }

    const limitedRes = await handleRumRequest(makeRumRequest(makeValidPayload()), {
      ip: "198.51.100.10",
      now,
    });
    expect(limitedRes.status).toBe(429);
    expect(limitedRes.headers.get("Cache-Control")).toBe("no-store");
    expect(Number(limitedRes.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    expect(await limitedRes.json()).toEqual({ ok: false, error: "RATE_LIMITED" });

    // A different IP is still allowed
    const otherIpRes = await handleRumRequest(makeRumRequest(makeValidPayload()), {
      ip: "198.51.100.11",
      now,
    });
    expect(otherIpRes.status).toBe(202);

    // After the window elapses, the original IP is allowed again
    currentTime += RUM_RATE_LIMIT_WINDOW_MS + 1;
    const recoveredRes = await handleRumRequest(makeRumRequest(makeValidPayload()), {
      ip: "198.51.100.10",
      now,
    });
    expect(recoveredRes.status).toBe(202);
  });

  it("uses the right-most proxy-appended X-Forwarded-For IP rather than spoofed left-most entries", async () => {
    let currentTime = Date.UTC(2026, 6, 1, 11, 0, 0);
    const now = () => currentTime;

    for (let i = 0; i < RUM_RATE_LIMIT_MAX_REQUESTS; i += 1) {
      const res = await handleRumRequest(
        makeRumRequest(makeValidPayload(), {
          "x-forwarded-for": `192.0.2.${i + 1}, 203.0.113.77`,
        }),
        { ip: "10.0.0.9", trustedProxyHops: 1, now },
      );
      expect(res.status).toBe(202);
    }

    const limitedRes = await handleRumRequest(
      makeRumRequest(makeValidPayload(), {
        "x-forwarded-for": "192.0.2.250, 203.0.113.77",
      }),
      { ip: "10.0.0.9", trustedProxyHops: 1, now },
    );
    expect(limitedRes.status).toBe(429);
    expect(await limitedRes.json()).toEqual({ ok: false, error: "RATE_LIMITED" });
    currentTime += 1;
  });

  it("emits severity and message to stdout (console.log) for info and warn RUM records without calling console.warn or console.error", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      setRumLogLevelForTests("info");

      const okRes = await handleRumRequest(makeRumRequest(makeValidPayload()), {
        requestId: "req-rum-stdout-ok",
      });
      expect(okRes.status).toBe(202);

      const oversizedRes = await handleRumRequest(
        makeRumRequest("x".repeat(MAX_RUM_BODY_BYTES + 1)),
        { requestId: "req-rum-stdout-413" },
      );
      expect(oversizedRes.status).toBe(413);

      // 1 rum.ingest + 3 rum.event for okRes, plus 1 rum.ingest for oversizedRes
      expect(logSpy).toHaveBeenCalledTimes(5);
      expect(warnSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();

      const okRecord = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as RumIngestLogRecord;
      expect(okRecord.event).toBe("rum.ingest");
      expect(okRecord.level).toBe("info");
      expect(okRecord.severity).toBe("INFO");
      expect(okRecord.message).toBe("rum.ingest 202 accepted=3");
      expect(okRecord.requestId).toBe("req-rum-stdout-ok");

      const firstEventRecord = JSON.parse(String(logSpy.mock.calls[1]?.[0])) as RumEventLogRecord;
      expect(firstEventRecord.event).toBe("rum.event");
      expect(firstEventRecord.level).toBe("info");
      expect(firstEventRecord.severity).toBe("INFO");
      expect(firstEventRecord.requestId).toBe("req-rum-stdout-ok");

      const warnRecord = JSON.parse(String(logSpy.mock.calls[4]?.[0])) as RumIngestLogRecord;
      expect(warnRecord.event).toBe("rum.ingest");
      expect(warnRecord.level).toBe("warn");
      expect(warnRecord.severity).toBe("WARNING");
      expect(warnRecord.message).toBe("rum.ingest 413 PAYLOAD_TOO_LARGE");
      expect(warnRecord.requestId).toBe("req-rum-stdout-413");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("evicts a 10% batch of oldest IP buckets at saturation while preserving 429 Retry-After on recent IPs", async () => {
    let currentTime = Date.UTC(2026, 6, 1, 12, 0, 0);
    const now = () => currentTime;

    // Exhaust the oldest IP up to RUM_RATE_LIMIT_MAX_REQUESTS
    for (let i = 0; i < RUM_RATE_LIMIT_MAX_REQUESTS; i += 1) {
      const res = await handleRumRequest(makeRumRequest(makeValidPayload()), {
        ip: "10.50.0.0",
        now,
      });
      expect(res.status).toBe(202);
    }
    const oldestLimited = await handleRumRequest(makeRumRequest(makeValidPayload()), {
      ip: "10.50.0.0",
      now,
    });
    expect(oldestLimited.status).toBe(429);
    expect(Number(oldestLimited.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);

    // Fill the remaining 1,999 buckets (reaching MAX_RUM_RATE_LIMIT_BUCKETS = 2,000)
    for (let i = 1; i < 2000; i += 1) {
      const ip = `10.50.${Math.floor(i / 256)}.${i % 256}`;
      const res = await handleRumRequest(makeRumRequest(makeValidPayload()), { ip, now });
      expect(res.status).toBe(202);
    }

    // Exhaust a recent IP (index 1999) so we can verify it stays rate-limited after batch eviction
    const recentIp = `10.50.${Math.floor(1999 / 256)}.${1999 % 256}`;
    for (let i = 1; i < RUM_RATE_LIMIT_MAX_REQUESTS; i += 1) {
      const res = await handleRumRequest(makeRumRequest(makeValidPayload()), {
        ip: recentIp,
        now,
      });
      expect(res.status).toBe(202);
    }
    expect(
      (await handleRumRequest(makeRumRequest(makeValidPayload()), { ip: recentIp, now })).status,
    ).toBe(429);

    // 2,001st unique IP triggers a 10% batch eviction (200 oldest IPs, including 10.50.0.0)
    currentTime += 50;
    const overflowRes = await handleRumRequest(makeRumRequest(makeValidPayload()), {
      ip: "10.60.0.1",
      now,
    });
    expect(overflowRes.status).toBe(202);

    // Evicted oldest IP is allowed again, while recentIp remains 429 with Retry-After
    const oldestAfterEvict = await handleRumRequest(makeRumRequest(makeValidPayload()), {
      ip: "10.50.0.0",
      now,
    });
    expect(oldestAfterEvict.status).toBe(202);

    const recentStillLimited = await handleRumRequest(makeRumRequest(makeValidPayload()), {
      ip: recentIp,
      now,
    });
    expect(recentStillLimited.status).toBe(429);
    expect(Number(recentStillLimited.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);

    // After the window elapses, expired buckets are swept and recentIp recovers
    currentTime += RUM_RATE_LIMIT_WINDOW_MS + 1;
    const recentRecovered = await handleRumRequest(makeRumRequest(makeValidPayload()), {
      ip: recentIp,
      now,
    });
    expect(recentRecovered.status).toBe(202);
  });

  it("accepts valid transport_rtt summary events and rejects malformed or extra fields", () => {
    const valid = validateRumPayload({
      v: 1,
      sessionId: "sess_transport_rtt_1",
      deviceClass: "desktop",
      connectionType: "4g",
      events: [
        {
          kind: "transport_rtt",
          role: "host",
          mode: "relay",
          metric: "relay",
          count: 10,
          minMs: 20,
          maxMs: 120,
          avgMs: 55.5,
          p95Ms: 110,
          phase: "room:input",
          ts: 5000,
        },
      ],
    });
    expect(valid.ok).toBe(true);

    const extraField = validateRumPayload({
      v: 1,
      sessionId: "sess_transport_rtt_1",
      deviceClass: "desktop",
      connectionType: "4g",
      events: [
        {
          kind: "transport_rtt",
          role: "host",
          mode: "relay",
          metric: "relay",
          count: 10,
          minMs: 20,
          maxMs: 120,
          avgMs: 55.5,
          p95Ms: 110,
          phase: "room:input",
          roomCode: "ABCDE",
        },
      ],
    });
    expect(extraField).toEqual({ ok: false, error: "UNKNOWN_FIELD" });

    const invalidBounds = validateRumPayload({
      v: 1,
      sessionId: "sess_transport_rtt_1",
      deviceClass: "desktop",
      connectionType: "4g",
      events: [
        {
          kind: "transport_rtt",
          role: "host",
          mode: "relay",
          metric: "relay",
          count: 2,
          minMs: 100,
          maxMs: 50,
          avgMs: 75,
          p95Ms: 100,
          phase: "room:input",
        },
      ],
    });
    expect(invalidBounds).toEqual({ ok: false, error: "INVALID_DURATION" });
  });

  it("validates optional release strings and accepts legacy payloads without release", () => {
    const withValidRelease = validateRumPayload(makeValidPayload({ release: "v1.4.2-abc123" }));
    expect(withValidRelease.ok).toBe(true);
    if (withValidRelease.ok) {
      expect(withValidRelease.payload.release).toBe("v1.4.2-abc123");
    }

    const legacyWithoutRelease = validateRumPayload(makeValidPayload());
    expect(legacyWithoutRelease.ok).toBe(true);
    if (legacyWithoutRelease.ok) {
      expect(legacyWithoutRelease.payload.release).toBeUndefined();
    }

    for (const badRelease of [
      "",
      "   ",
      "bad/release",
      "a".repeat(65),
      "__proto__",
      "constructor",
      123,
    ]) {
      const invalid = validateRumPayload(makeValidPayload({ release: badRelease }));
      expect(invalid).toEqual({ ok: false, error: "INVALID_RELEASE" });
    }
  });

  it("clamps event timestamps exceeding 24 hours to 86_400_000 and returns HTTP 202 instead of INVALID_TIMESTAMP", async () => {
    const logs: Array<{ line: string; record: RumLogRecord }> = [];
    setRumLogSinkForTests((line, record) => {
      logs.push({ line, record });
    });

    const longLivedPayload = makeValidPayload({
      release: "rel-2026-longtab",
      events: [
        {
          kind: "vital",
          name: "INP",
          value: 140,
          rating: "good",
          phase: "room:input",
          ts: 86_400_000 * 4 + 1234,
        },
      ],
    });

    const res = await handleRumRequest(makeRumRequest(longLivedPayload), {
      requestId: "req-long-tab",
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, accepted: 1 });

    const eventLogs = logs.filter(
      (entry): entry is { line: string; record: RumEventLogRecord } =>
        entry.record.event === "rum.event",
    );
    expect(eventLogs).toHaveLength(1);
    expect(eventLogs[0]!.record.ts).toBe(86_400_000);

    // Negative timestamps are still rejected with 400 INVALID_TIMESTAMP
    const negativeTsRes = await handleRumRequest(
      makeRumRequest(
        makeValidPayload({
          events: [
            {
              kind: "chunk",
              chunk: "lobby",
              durationMs: 15,
              outcome: "ok",
              phase: "home",
              ts: -5,
            },
          ],
        }),
      ),
    );
    expect(negativeTsRes.status).toBe(400);
    expect(await negativeTsRes.json()).toEqual({ ok: false, error: "INVALID_TIMESTAMP" });
  });

  it("skips invalid events in mixed RUM batches while accepting valid siblings, and returns 400 with first error when all events are invalid", async () => {
    const logs: Array<{ line: string; record: RumLogRecord }> = [];
    setRumLogSinkForTests((line, record) => {
      logs.push({ line, record });
    });

    const mixedPayload = makeValidPayload({
      events: [
        {
          kind: "vital",
          name: "LCP",
          value: 900_000, // exceeds MAX_RUM_VITAL_MS (600_000)
          rating: "poor",
          phase: "home",
          ts: 1000,
        },
        {
          kind: "chunk",
          chunk: "results",
          durationMs: 65,
          outcome: "ok",
          phase: "room:results",
          ts: 2000,
        },
        {
          kind: "chunk",
          chunk: "__proto__", // reserved key
          durationMs: 10,
          outcome: "ok",
          phase: "home",
          ts: 2100,
        },
        {
          kind: "shard",
          country: "US",
          durationMs: 42,
          outcome: "ok",
          httpStatus: 200,
          phase: "room:results",
          ts: 2200,
        },
      ],
    });

    const mixedRes = await handleRumRequest(makeRumRequest(mixedPayload), {
      requestId: "req-mixed-batch",
    });
    expect(mixedRes.status).toBe(202);
    expect(await mixedRes.json()).toEqual({ ok: true, accepted: 2 });

    const eventLogs = logs.filter(
      (entry): entry is { line: string; record: RumEventLogRecord } =>
        entry.record.event === "rum.event",
    );
    expect(eventLogs).toHaveLength(2);
    expect(eventLogs[0]!.record).toMatchObject({ kind: "chunk", chunk: "results" });
    expect(eventLogs[1]!.record).toMatchObject({ kind: "shard", country: "US" });

    // When zero valid events remain, return 400 with the first event's error code
    const allInvalidPayload = makeValidPayload({
      events: [
        {
          kind: "chunk",
          chunk: "__proto__",
          durationMs: 10,
          outcome: "ok",
          phase: "home",
        },
        {
          kind: "vital",
          name: "LCP",
          value: 900_000,
          rating: "poor",
          phase: "home",
        },
      ],
    });
    const allInvalidRes = await handleRumRequest(makeRumRequest(allInvalidPayload));
    expect(allInvalidRes.status).toBe(400);
    expect(await allInvalidRes.json()).toEqual({ ok: false, error: "INVALID_CHUNK_NAME" });
  });

  it("emits one flat rum.event log record per accepted event alongside a lightweight rum.ingest summary", async () => {
    const logs: Array<{ line: string; record: RumLogRecord }> = [];
    setRumLogSinkForTests((line, record) => {
      logs.push({ line, record });
    });

    const payload = makeValidPayload({
      release: "rel-2026.12.30",
      events: [
        {
          kind: "vital",
          name: "LCP",
          value: 1850.25,
          rating: "good",
          delta: 420.5,
          navigationType: "navigate",
          phase: "home",
          ts: 1900,
        },
        {
          kind: "chunk",
          chunk: "results",
          durationMs: 74.5,
          outcome: "ok",
          phase: "room:results",
          ts: 4200,
        },
        {
          kind: "shard",
          country: "IL",
          durationMs: 31.2,
          outcome: "ok",
          httpStatus: 200,
          phase: "room:results",
          ts: 4250,
        },
        {
          kind: "transport_rtt",
          role: "host",
          mode: "relay",
          metric: "relay",
          count: 10,
          minMs: 20,
          maxMs: 120,
          avgMs: 55.5,
          p95Ms: 110,
          phase: "room:input",
          ts: 5000,
        },
      ],
    });

    const res = await handleRumRequest(makeRumRequest(payload), {
      requestId: "req-flat-events",
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, accepted: 4 });

    expect(logs).toHaveLength(5);

    const summary = logs[0]!.record as RumIngestLogRecord;
    expect(summary).toMatchObject({
      event: "rum.ingest",
      requestId: "req-flat-events",
      sessionId: "sess_abc1234567",
      release: "rel-2026.12.30",
      deviceClass: "mobile",
      connectionType: "4g",
      acceptedCount: 4,
      status: 202,
      ok: true,
    });
    expect("events" in summary).toBe(false);

    const eventRecords = logs.slice(1).map((entry) => entry.record as RumEventLogRecord);
    expect(eventRecords[0]).toMatchObject({
      event: "rum.event",
      requestId: "req-flat-events",
      sessionId: "sess_abc1234567",
      release: "rel-2026.12.30",
      deviceClass: "mobile",
      connectionType: "4g",
      phase: "home",
      kind: "vital",
      name: "LCP",
      value: 1850.25,
      delta: 420.5,
      rating: "good",
      navigationType: "navigate",
      ts: 1900,
    });
    expect(eventRecords[1]).toMatchObject({
      event: "rum.event",
      requestId: "req-flat-events",
      sessionId: "sess_abc1234567",
      release: "rel-2026.12.30",
      deviceClass: "mobile",
      connectionType: "4g",
      phase: "room:results",
      kind: "chunk",
      chunk: "results",
      durationMs: 74.5,
      outcome: "ok",
      ts: 4200,
    });
    expect(eventRecords[2]).toMatchObject({
      event: "rum.event",
      requestId: "req-flat-events",
      sessionId: "sess_abc1234567",
      release: "rel-2026.12.30",
      deviceClass: "mobile",
      connectionType: "4g",
      phase: "room:results",
      kind: "shard",
      country: "IL",
      durationMs: 31.2,
      outcome: "ok",
      httpStatus: 200,
      ts: 4250,
    });
    expect(eventRecords[3]).toMatchObject({
      event: "rum.event",
      requestId: "req-flat-events",
      sessionId: "sess_abc1234567",
      release: "rel-2026.12.30",
      deviceClass: "mobile",
      connectionType: "4g",
      phase: "room:input",
      kind: "transport_rtt",
      role: "host",
      mode: "relay",
      metric: "relay",
      count: 10,
      minMs: 20,
      maxMs: 120,
      avgMs: 55.5,
      p95Ms: 110,
      ts: 5000,
    });
  });

  it("validates relay_poll, relay_write, relay_error, and legacy relay transport_rtt metrics and rejects unknown metrics", () => {
    const valid = validateRumPayload({
      v: 1,
      sessionId: "sess_rtt_srv_123",
      deviceClass: "desktop",
      connectionType: "4g",
      events: [
        {
          kind: "transport_rtt",
          role: "client",
          mode: "relay",
          metric: "relay_poll",
          count: 10,
          minMs: 15,
          maxMs: 60,
          avgMs: 32,
          p95Ms: 55,
          phase: "room:input",
          ts: 1000,
        },
        {
          kind: "transport_rtt",
          role: "host",
          mode: "relay",
          metric: "relay_write",
          count: 4,
          minMs: 40,
          maxMs: 150,
          avgMs: 85,
          p95Ms: 150,
          phase: "room:input",
          ts: 1100,
        },
        {
          kind: "transport_rtt",
          role: "client",
          mode: "relay",
          metric: "relay_error",
          count: 2,
          minMs: 5,
          maxMs: 20,
          avgMs: 12.5,
          p95Ms: 20,
          phase: "room:input",
          ts: 1200,
        },
        {
          kind: "transport_rtt",
          role: "host",
          mode: "relay",
          metric: "relay",
          count: 1,
          minMs: 25,
          maxMs: 25,
          avgMs: 25,
          p95Ms: 25,
          phase: "room:input",
          ts: 1300,
        },
      ],
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.payload.events.map((e) => (e.kind === "transport_rtt" ? e.metric : ""))).toEqual(
        ["relay_poll", "relay_write", "relay_error", "relay"],
      );
    }

    const invalid = validateRumPayload({
      v: 1,
      sessionId: "sess_rtt_srv_123",
      deviceClass: "desktop",
      connectionType: "4g",
      events: [
        {
          kind: "transport_rtt",
          role: "client",
          mode: "relay",
          metric: "relay_unknown",
          count: 1,
          minMs: 10,
          maxMs: 10,
          avgMs: 10,
          p95Ms: 10,
          phase: "room:input",
          ts: 1400,
        },
      ],
    });
    expect(invalid).toEqual({ ok: false, error: "INVALID_TRANSPORT_METRIC" });
  });
});

describe("server/index HTTP routing for /api/rum", () => {
  let server: Server | null = null;
  let baseUrl = "";

  beforeEach(async () => {
    resetRumRateLimitForTests();
    const started = await startTestServer();
    server = started.server;
    baseUrl = started.baseUrl;
  });

  afterEach(async () => {
    await stopTestServer(server);
    server = null;
    resetRumRateLimitForTests();
  });

  it("routes POST /api/rum with security headers, Cache-Control: no-store, and 413 streaming cap", async () => {
    const okRes = await fetch(`${baseUrl}/api/rum`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(makeValidPayload()),
    });
    expect(okRes.status).toBe(202);
    expect(okRes.headers.get("cache-control")).toBe("no-store");
    expect(okRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(okRes.headers.get("x-frame-options")).toBe("DENY");
    expect(await okRes.json()).toEqual({ ok: true, accepted: 3 });

    const oversizedRes = await fetch(`${baseUrl}/api/rum`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "a".repeat(MAX_RUM_BODY_BYTES + 256),
    });
    expect(oversizedRes.status).toBe(413);
    expect(oversizedRes.headers.get("cache-control")).toBe("no-store");
    expect(await oversizedRes.json()).toEqual({ ok: false, error: "PAYLOAD_TOO_LARGE" });
  });
});
