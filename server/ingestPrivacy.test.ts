// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import handleRumRequest, {
  RUM_RATE_LIMIT_MAX_REQUESTS,
  resetRumRateLimitForTests,
  setRumLogSinkForTests,
} from "./rum.js";
import handleTelemetryRequest, {
  resetTelemetryRateLimitForTests,
  setTelemetryLogSinkForTests,
  TELEMETRY_RATE_LIMIT_MAX_REQUESTS,
} from "./telemetry.js";

function makeRumRequest(headers?: Record<string, string>, body?: unknown): Request {
  return new Request("https://namesis.test/api/rum", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
    body: JSON.stringify(
      body ?? {
        v: 1,
        sessionId: "sess-privacy-1",
        release: "abc1234",
        deviceClass: "desktop",
        connectionType: "4g",
        events: [
          {
            kind: "vital",
            name: "LCP",
            value: 1200,
            rating: "good",
            phase: "home",
            ts: 500,
          },
        ],
      },
    ),
  });
}

function makeTelemetryRequest(headers?: Record<string, string>, body?: unknown): Request {
  return new Request("https://namesis.test/api/telemetry", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
    body: JSON.stringify(
      body ?? {
        v: 1,
        kind: "error",
        sessionId: "sess-privacy-1",
        name: "TypeError",
        message: "Sample error",
        phase: "home",
        release: "abc1234",
        path: "/",
        ts: 400,
      },
    ),
  });
}

describe("Server ingest DNT and Sec-GPC privacy short-circuit", () => {
  const emittedRumLogs: string[] = [];
  const emittedTelemetryLogs: string[] = [];

  beforeEach(() => {
    emittedRumLogs.length = 0;
    emittedTelemetryLogs.length = 0;
    resetRumRateLimitForTests();
    resetTelemetryRateLimitForTests();
    setRumLogSinkForTests((record) => {
      emittedRumLogs.push(record);
    });
    setTelemetryLogSinkForTests((record) => {
      emittedTelemetryLogs.push(record);
    });
  });

  afterEach(() => {
    setRumLogSinkForTests(null);
    setTelemetryLogSinkForTests(null);
    resetRumRateLimitForTests();
    resetTelemetryRateLimitForTests();
  });

  it.each([
    { headerName: "DNT", headerValue: "1" },
    { headerName: "Sec-GPC", headerValue: "1" },
  ])(
    "short-circuits /api/rum with 204, no-store, X-Request-Id, and 0 logs when $headerName: $headerValue",
    async ({ headerName, headerValue }) => {
      const req = makeRumRequest({
        [headerName]: headerValue,
        "X-Request-Id": "req-rum-privacy-1",
      });

      const res = await handleRumRequest(req, { ip: "203.0.113.10" });

      expect(res.status).toBe(204);
      expect(await res.text()).toBe("");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("X-Request-Id")).toBe("req-rum-privacy-1");
      expect(emittedRumLogs).toHaveLength(0);
    },
  );

  it.each([
    { headerName: "DNT", headerValue: "1" },
    { headerName: "Sec-GPC", headerValue: "1" },
  ])(
    "short-circuits /api/telemetry with 204, no-store, X-Request-Id, and 0 logs when $headerName: $headerValue",
    async ({ headerName, headerValue }) => {
      const req = makeTelemetryRequest({
        [headerName]: headerValue,
        "X-Request-Id": "req-tel-privacy-1",
      });

      const res = await handleTelemetryRequest(req, { ip: "203.0.113.20" });

      expect(res.status).toBe(204);
      expect(await res.text()).toBe("");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("X-Request-Id")).toBe("req-tel-privacy-1");
      expect(emittedTelemetryLogs).toHaveLength(0);
    },
  );

  it("does not consume rate-limit quota on /api/rum or /api/telemetry for DNT/Sec-GPC requests", async () => {
    const now = () => 1_700_000_000_000;

    // Exceed the RUM rate limit using DNT: 1 requests from the same IP
    for (let i = 0; i < RUM_RATE_LIMIT_MAX_REQUESTS + 5; i += 1) {
      const res = await handleRumRequest(makeRumRequest({ DNT: "1" }), {
        ip: "198.51.100.42",
        now,
      });
      expect(res.status).toBe(204);
    }
    expect(emittedRumLogs).toHaveLength(0);

    // Subsequent normal request from the same IP must still succeed (not 429)
    const normalRumRes = await handleRumRequest(makeRumRequest(), {
      ip: "198.51.100.42",
      now,
    });
    expect(normalRumRes.status).toBe(202);
    expect(emittedRumLogs.length).toBeGreaterThan(0);

    // Exceed the telemetry rate limit using Sec-GPC: 1 requests from the same IP
    for (let i = 0; i < TELEMETRY_RATE_LIMIT_MAX_REQUESTS + 5; i += 1) {
      const res = await handleTelemetryRequest(makeTelemetryRequest({ "Sec-GPC": "1" }), {
        ip: "198.51.100.43",
        now,
      });
      expect(res.status).toBe(204);
    }
    expect(emittedTelemetryLogs).toHaveLength(0);

    // Subsequent normal telemetry request from the same IP must still succeed (not 429)
    const normalTelRes = await handleTelemetryRequest(makeTelemetryRequest(), {
      ip: "198.51.100.43",
      now,
    });
    expect(normalTelRes.status).toBe(204);
    expect(emittedTelemetryLogs).toHaveLength(1);
  });

  it("does not short-circuit when DNT: 0 or Sec-GPC: 0", async () => {
    const rumRes = await handleRumRequest(makeRumRequest({ DNT: "0", "Sec-GPC": "0" }), {
      ip: "198.51.100.55",
    });
    expect(rumRes.status).toBe(202);
    expect(emittedRumLogs.length).toBeGreaterThan(0);

    const telRes = await handleTelemetryRequest(
      makeTelemetryRequest({ DNT: "0", "Sec-GPC": "0" }),
      { ip: "198.51.100.56" },
    );
    expect(telRes.status).toBe(204);
    expect(emittedTelemetryLogs).toHaveLength(1);
  });
});
