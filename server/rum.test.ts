// @vitest-environment node
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAppServer } from "./index.js";
import handleRumRequest, {
  MAX_RUM_BODY_BYTES,
  MAX_RUM_EVENTS_PER_BATCH,
  RUM_RATE_LIMIT_MAX_REQUESTS,
  RUM_RATE_LIMIT_WINDOW_MS,
  type RumIngestLogRecord,
  resetRumRateLimitForTests,
  setRumLogLevelForTests,
  setRumLogSinkForTests,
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
  beforeEach(() => {
    resetRumRateLimitForTests();
    setRumLogSinkForTests(null);
    setRumLogLevelForTests(null);
  });

  afterEach(() => {
    resetRumRateLimitForTests();
    setRumLogSinkForTests(null);
    setRumLogLevelForTests(null);
  });

  it("accepts valid RUM batches with 202 and emits structured JSON logs with hashed IP only", async () => {
    const logs: Array<{ line: string; record: RumIngestLogRecord }> = [];
    setRumLogSinkForTests((line, record) => {
      logs.push({ line, record });
    });

    const req = makeRumRequest(makeValidPayload(), {
      "x-forwarded-for": "203.0.113.42, 10.0.0.1",
      "x-request-id": "req-rum-001",
    });
    const res = await handleRumRequest(req);

    expect(res.status).toBe(202);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(res.headers.get("X-Request-Id")).toBe("req-rum-001");
    expect(await res.json()).toEqual({ ok: true, accepted: 3 });

    expect(logs).toHaveLength(1);
    const entry = logs[0]!;
    expect(entry.record.event).toBe("rum.ingest");
    expect(entry.record.level).toBe("info");
    expect(entry.record.status).toBe(202);
    expect(entry.record.ok).toBe(true);
    expect(entry.record.acceptedCount).toBe(3);
    expect(entry.record.sessionId).toBe("sess_abc1234567");
    expect(entry.record.deviceClass).toBe("mobile");
    expect(entry.record.connectionType).toBe("4g");
    expect(entry.record.ipHash).toMatch(/^[a-f0-9]{12}$/);
    expect(entry.line).not.toContain("203.0.113.42");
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
        { now },
      );
      expect(res.status).toBe(202);
    }

    const limitedRes = await handleRumRequest(
      makeRumRequest(makeValidPayload(), {
        "x-forwarded-for": "192.0.2.250, 203.0.113.77",
      }),
      { now },
    );
    expect(limitedRes.status).toBe(429);
    expect(await limitedRes.json()).toEqual({ ok: false, error: "RATE_LIMITED" });
    currentTime += 1;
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
