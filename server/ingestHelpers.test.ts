// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  buildIngestHeaders,
  createSlidingWindowRateLimiter,
  hasOnlyAllowedKeys,
  INGEST_RATE_LIMIT_EVICT_WARN_COOLDOWN_MS,
  isContentLengthExceeding,
  isPlainObject,
  RESERVED_KEYS,
  readAndParseJsonBody,
  runJsonIngestPipeline,
} from "./ingestHelpers.js";
import { type BaseStructuredLogRecord, createStructuredLogger } from "./logger.js";
import {
  hashRelayIdentifier,
  type RelayLogRecord,
  setRelayLogLevelForTests,
  setRelayLogSinkForTests,
} from "./relayLogger.js";

describe("server/ingestHelpers", () => {
  describe("object and header helpers", () => {
    it("identifies plain objects and rejects null, primitives, and arrays", () => {
      expect(isPlainObject({})).toBe(true);
      expect(isPlainObject({ a: 1 })).toBe(true);
      expect(isPlainObject(null)).toBe(false);
      expect(isPlainObject(undefined)).toBe(false);
      expect(isPlainObject([])).toBe(false);
      expect(isPlainObject("str")).toBe(false);
      expect(isPlainObject(42)).toBe(false);
    });

    it("enforces allowed keys and rejects reserved prototype-pollution keys", () => {
      const allowed = new Set(["a", "b", "constructor"]);
      expect(hasOnlyAllowedKeys({ a: 1, b: 2 }, allowed)).toEqual({ ok: true });
      expect(hasOnlyAllowedKeys({ a: 1, c: 3 }, allowed)).toEqual({ ok: false, unknownKey: "c" });

      const withReserved = JSON.parse('{"a":1,"__proto__":{}}') as Record<string, unknown>;
      expect(hasOnlyAllowedKeys(withReserved, allowed)).toEqual({
        ok: false,
        unknownKey: "__proto__",
      });
      expect(hasOnlyAllowedKeys({ constructor: "x" }, allowed)).toEqual({
        ok: false,
        unknownKey: "constructor",
      });
      expect(RESERVED_KEYS.has("prototype")).toBe(true);
    });

    it("builds ingest headers with optional JSON Content-Type and extra headers", () => {
      expect(buildIngestHeaders("req-1", true)).toEqual({
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Request-Id": "req-1",
      });
      expect(buildIngestHeaders("req-2", false, { Allow: "POST" })).toEqual({
        "Cache-Control": "no-store",
        "X-Request-Id": "req-2",
        Allow: "POST",
      });
    });

    it("checks declared Content-Length against maxBytes", () => {
      const small = new Request("http://localhost/test", {
        method: "POST",
        headers: { "content-length": "64" },
      });
      const large = new Request("http://localhost/test", {
        method: "POST",
        headers: { "content-length": "1025" },
      });
      const invalid = new Request("http://localhost/test", {
        method: "POST",
        headers: { "content-length": "not-a-number" },
      });
      const missing = new Request("http://localhost/test", { method: "POST" });

      expect(isContentLengthExceeding(small, 1024)).toBe(false);
      expect(isContentLengthExceeding(large, 1024)).toBe(true);
      expect(isContentLengthExceeding(invalid, 1024)).toBe(false);
      expect(isContentLengthExceeding(missing, 1024)).toBe(false);
    });
  });

  describe("createSlidingWindowRateLimiter", () => {
    it("enforces maxRequests within windowMs, returns retryAfterSeconds, and recovers after window slides", () => {
      const limiter = createSlidingWindowRateLimiter({
        windowMs: 10_000,
        maxRequests: 2,
        maxBuckets: 10,
      });

      expect(limiter.check("198.51.100.1", 1_000)).toEqual({ allowed: true });
      expect(limiter.check("198.51.100.1", 4_000)).toEqual({ allowed: true });
      expect(limiter.check("198.51.100.1", 5_500)).toEqual({
        allowed: false,
        retryAfterSeconds: 6,
      });

      // Once oldest timestamp (1_000) falls outside window (cutoff = 11_000 - 10_000 = 1_000), request succeeds
      expect(limiter.check("198.51.100.1", 11_000)).toEqual({ allowed: true });
    });

    it("evicts expired buckets first and falls back to evicting oldest active bucket when maxBuckets is reached", () => {
      const limiter = createSlidingWindowRateLimiter({
        windowMs: 1_000,
        maxRequests: 1,
        maxBuckets: 2,
      });

      // Fill both buckets with active entries at t=100
      expect(limiter.check("ip-1", 100)).toEqual({ allowed: true });
      expect(limiter.check("ip-2", 200)).toEqual({ allowed: true });

      // Adding ip-3 while both are active evicts oldest key ("ip-1")
      expect(limiter.check("ip-3", 300)).toEqual({ allowed: true });
      // ip-2 is still rate-limited, while evicted ip-1 is allowed again
      expect(limiter.check("ip-2", 350)).toEqual({ allowed: false, retryAfterSeconds: 1 });
      expect(limiter.check("ip-1", 350)).toEqual({ allowed: true });

      // After window expires, expired buckets are cleaned up before inserting new IP
      expect(limiter.check("ip-4", 5_000)).toEqual({ allowed: true });
    });

    it("isolates buckets across instances and clears state on reset", () => {
      const limiterA = createSlidingWindowRateLimiter({
        windowMs: 60_000,
        maxRequests: 1,
        maxBuckets: 10,
      });
      const limiterB = createSlidingWindowRateLimiter({
        windowMs: 60_000,
        maxRequests: 1,
        maxBuckets: 10,
      });

      expect(limiterA.check("198.51.100.7", 1_000)).toEqual({ allowed: true });
      expect(limiterA.check("198.51.100.7", 1_001)).toEqual({
        allowed: false,
        retryAfterSeconds: 60,
      });
      expect(limiterB.check("198.51.100.7", 1_001)).toEqual({ allowed: true });

      limiterA.reset();
      expect(limiterA.check("198.51.100.7", 1_002)).toEqual({ allowed: true });
    });

    it("evicts a 10% batch of oldest keys on saturation and throttles full sweeps to 1,000 ms (bypassing on backward clock)", () => {
      const limiter = createSlidingWindowRateLimiter({
        windowMs: 60_000,
        maxRequests: 1,
        maxBuckets: 20,
      });

      // Fill all 20 buckets at t = 10_000
      for (let i = 0; i < 20; i += 1) {
        expect(limiter.check(`ip-${i}`, 10_000)).toEqual({ allowed: true });
      }

      // 21st unique IP triggers a sweep (none expired) + 10% batch eviction (2 oldest keys: ip-0, ip-1)
      expect(limiter.check("ip-20", 10_100)).toEqual({ allowed: true });

      // ip-0 and ip-1 were evicted so they are allowed again; ip-2..ip-19 remain rate-limited
      expect(limiter.check("ip-2", 10_150)).toEqual({ allowed: false, retryAfterSeconds: 60 });
      expect(limiter.check("ip-0", 10_150)).toEqual({ allowed: true });
      // After re-inserting ip-0, map is back to size 20 (still within 1000ms of lastSweepAt=10_100)
      expect(limiter.check("ip-1", 10_200)).toEqual({ allowed: true });

      // After window elapses (> 1000ms since lastSweepAt), sweep cleans expired entries without batch-evicting fresh ones
      expect(limiter.check("ip-fresh", 75_000)).toEqual({ allowed: true });
      expect(limiter.check("ip-fresh", 75_010)).toEqual({
        allowed: false,
        retryAfterSeconds: 60,
      });

      // Backward clock jump bypasses sweep throttle without throwing
      expect(limiter.check("ip-back", 5_000)).toEqual({ allowed: true });
    });

    it("increments eviction counter, emits throttled warn diagnostics without raw IPs, and resets counter and cooldown on reset()", () => {
      const capturedLines: string[] = [];
      const capturedRecords: RelayLogRecord[] = [];
      setRelayLogLevelForTests("warn");
      setRelayLogSinkForTests((line, record) => {
        capturedLines.push(line);
        capturedRecords.push(record);
      });

      try {
        const limiter = createSlidingWindowRateLimiter({
          windowMs: 600_000,
          maxRequests: 1,
          maxBuckets: 20,
          subsystem: "rum_rate_limit",
        });

        expect(limiter.getEvictionCount()).toBe(0);

        for (let i = 0; i < 20; i += 1) {
          expect(limiter.check(`198.51.100.${i}`, 10_000)).toEqual({ allowed: true });
        }
        expect(limiter.getEvictionCount()).toBe(0);
        expect(capturedRecords).toHaveLength(0);

        // First 10% batch eviction (2 keys) emits warn diagnostic
        expect(limiter.check("198.51.100.20", 10_100)).toEqual({ allowed: true });
        expect(limiter.getEvictionCount()).toBe(2);
        expect(capturedRecords).toHaveLength(1);
        expect(capturedRecords[0]).toMatchObject({
          event: "relay.diagnostic",
          level: "warn",
          severity: "WARNING",
          scope: "server.ingest.rate_limit_eviction",
          metadata: {
            subsystem: "rum_rate_limit",
            evictedCount: 2,
            totalCount: 2,
            limit: 20,
          },
        });
        expect(capturedLines[0]).not.toContain("198.51.100.");

        // Second eviction within cooldown increments counter but suppresses duplicate warning
        expect(limiter.check("198.51.100.21", 10_200)).toEqual({ allowed: true });
        expect(limiter.check("198.51.100.22", 10_300)).toEqual({ allowed: true });
        expect(limiter.getEvictionCount()).toBe(4);
        expect(capturedRecords).toHaveLength(1);

        // After cooldown elapses, next eviction emits another warning with cumulative totalCount
        const afterCooldown = 10_100 + INGEST_RATE_LIMIT_EVICT_WARN_COOLDOWN_MS + 100;
        expect(limiter.check("198.51.100.23", afterCooldown)).toEqual({ allowed: true });
        expect(limiter.check("198.51.100.24", afterCooldown + 10)).toEqual({ allowed: true });
        expect(limiter.getEvictionCount()).toBe(6);
        expect(capturedRecords).toHaveLength(2);
        expect(capturedRecords[1]).toMatchObject({
          event: "relay.diagnostic",
          level: "warn",
          scope: "server.ingest.rate_limit_eviction",
          metadata: {
            subsystem: "rum_rate_limit",
            evictedCount: 2,
            totalCount: 6,
            limit: 20,
          },
        });

        // reset() clears counter and warning cooldown timestamp
        limiter.reset();
        expect(limiter.getEvictionCount()).toBe(0);
        for (let i = 0; i < 20; i += 1) {
          expect(limiter.check(`203.0.113.${i}`, afterCooldown + 20)).toEqual({ allowed: true });
        }
        expect(limiter.check("203.0.113.20", afterCooldown + 30)).toEqual({ allowed: true });
        expect(limiter.getEvictionCount()).toBe(2);
        expect(capturedRecords).toHaveLength(3);
        expect(capturedRecords[2]).toMatchObject({
          event: "relay.diagnostic",
          level: "warn",
          scope: "server.ingest.rate_limit_eviction",
          metadata: {
            subsystem: "rum_rate_limit",
            evictedCount: 2,
            totalCount: 2,
            limit: 20,
          },
        });
      } finally {
        setRelayLogSinkForTests(null);
        setRelayLogLevelForTests(null);
      }
    });
  });

  describe("readAndParseJsonBody", () => {
    it("parses valid UTF-8 JSON bodies within maxBytes", async () => {
      const req = new Request("http://localhost/test", {
        method: "POST",
        body: JSON.stringify({ ok: true, count: 3 }),
      });

      await expect(readAndParseJsonBody(req, 1024)).resolves.toEqual({
        ok: true,
        data: { ok: true, count: 3 },
      });
    });

    it("returns INVALID_BODY (400) when req.arrayBuffer rejects", async () => {
      const brokenReq = {
        arrayBuffer: () => Promise.reject(new Error("stream aborted")),
      } as unknown as Request;

      await expect(readAndParseJsonBody(brokenReq, 1024)).resolves.toEqual({
        ok: false,
        status: 400,
        error: "INVALID_BODY",
      });
    });

    it("returns EMPTY_BODY (400) for zero-length bodies", async () => {
      const req = new Request("http://localhost/test", {
        method: "POST",
        body: "",
      });

      await expect(readAndParseJsonBody(req, 1024)).resolves.toEqual({
        ok: false,
        status: 400,
        error: "EMPTY_BODY",
      });
    });

    it("returns PAYLOAD_TOO_LARGE (413) when decoded byte length exceeds maxBytes", async () => {
      const req = new Request("http://localhost/test", {
        method: "POST",
        body: JSON.stringify({ text: "שלום עולם" }),
      });

      await expect(readAndParseJsonBody(req, 10)).resolves.toEqual({
        ok: false,
        status: 413,
        error: "PAYLOAD_TOO_LARGE",
      });
    });

    it("returns INVALID_JSON (400) for invalid UTF-8 sequences and malformed JSON", async () => {
      const invalidUtf8 = new Request("http://localhost/test", {
        method: "POST",
        body: new Uint8Array([0xff, 0xfe, 0xfd]),
      });
      await expect(readAndParseJsonBody(invalidUtf8, 1024)).resolves.toEqual({
        ok: false,
        status: 400,
        error: "INVALID_JSON",
      });

      const malformedJson = new Request("http://localhost/test", {
        method: "POST",
        body: '{"unterminated": true',
      });
      await expect(readAndParseJsonBody(malformedJson, 1024)).resolves.toEqual({
        ok: false,
        status: 400,
        error: "INVALID_JSON",
      });
    });
  });

  describe("runJsonIngestPipeline", () => {
    interface TestPayload {
      readonly count: number;
    }

    interface TestLogRecord extends BaseStructuredLogRecord {
      readonly timestamp: string;
      readonly event: "test.ingest";
      readonly requestId: string;
      readonly ipHash: string | null;
      readonly status: number;
      readonly ok: boolean;
      readonly errorCode: string | null;
      readonly count: number | null;
    }

    function createPipelineHarness(overrides?: {
      maxBodyBytes?: number;
      maxRequests?: number;
      trustedProxyHops?: number;
      isAcceptableContentType?: (contentType: string | null) => boolean;
      successStatus?: 202 | 204;
    }) {
      const rateLimiter = createSlidingWindowRateLimiter({
        windowMs: 60_000,
        maxRequests: overrides?.maxRequests ?? 10,
        maxBuckets: 100,
      });
      const logger = createStructuredLogger<TestLogRecord>([]);
      const logs: TestLogRecord[] = [];
      logger.setSinkForTests((_line, record) => {
        logs.push(record);
      });

      const validatePayload = vi.fn((raw: unknown) => {
        if (isPlainObject(raw) && typeof raw["count"] === "number" && raw["count"] > 0) {
          return { ok: true as const, payload: { count: raw["count"] } };
        }
        return { ok: false as const, error: "INVALID_COUNT" };
      });

      const run = (
        req: Request,
        context?: { ip?: string; requestId?: string; now?: () => number },
      ) =>
        runJsonIngestPipeline<TestPayload, TestLogRecord>(req, context, {
          maxBodyBytes: overrides?.maxBodyBytes ?? 256,
          rateLimiter,
          logger,
          ...(overrides?.trustedProxyHops !== undefined
            ? { extractClientIpOptions: { trustedProxyHops: overrides.trustedProxyHops } }
            : {}),
          ...(overrides?.isAcceptableContentType
            ? { isAcceptableContentType: overrides.isAcceptableContentType }
            : {}),
          validatePayload,
          buildSuccessResponse: (payload) =>
            overrides?.successStatus === 204
              ? { status: 204 }
              : { status: 202, body: { ok: true, accepted: payload.count } },
          buildLogRecord: ({ timestamp, requestId, ipHash, status, ok, errorCode, payload }) => ({
            timestamp,
            level: status >= 400 ? "warn" : "info",
            event: "test.ingest",
            message: `test.ingest ${status}`,
            requestId,
            ipHash,
            status,
            ok,
            errorCode,
            count: payload?.count ?? null,
          }),
        });

      return { run, logs, rateLimiter, validatePayload };
    }

    it("enforces gate order: 405 -> content-type -> content-length -> rate-limit -> body parse -> validation", async () => {
      const checkSpy = vi.fn((ct: string | null) => ct === "application/json");
      const harness = createPipelineHarness({
        maxBodyBytes: 32,
        maxRequests: 1,
        isAcceptableContentType: checkSpy,
      });
      const rateSpy = vi.spyOn(harness.rateLimiter, "check");

      // 1. Method check (405) runs before content-type, content-length, and rate-limit
      const badMethodRes = await harness.run(
        new Request("http://localhost/test", {
          method: "GET",
          headers: {
            "content-type": "text/xml",
            "content-length": "9999",
          },
        }),
        { ip: "198.51.100.1", requestId: "req-order-1" },
      );
      expect(badMethodRes.status).toBe(405);
      expect(badMethodRes.headers.get("Allow")).toBe("POST");
      expect(await badMethodRes.json()).toEqual({ ok: false, error: "METHOD_NOT_ALLOWED" });
      expect(checkSpy).not.toHaveBeenCalled();
      expect(rateSpy).not.toHaveBeenCalled();

      // 2. Content-Type check (400) runs before content-length and rate-limit
      const badCtRes = await harness.run(
        new Request("http://localhost/test", {
          method: "POST",
          headers: {
            "content-type": "text/xml",
            "content-length": "9999",
          },
          body: '{"count":1}',
        }),
        { ip: "198.51.100.1", requestId: "req-order-2" },
      );
      expect(badCtRes.status).toBe(400);
      expect(await badCtRes.json()).toEqual({ ok: false, error: "UNSUPPORTED_CONTENT_TYPE" });
      expect(checkSpy).toHaveBeenCalledTimes(1);
      expect(rateSpy).not.toHaveBeenCalled();

      // 3. Declared Content-Length check (413) runs before rate-limit
      const tooLargeHeaderRes = await harness.run(
        new Request("http://localhost/test", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": "9999",
          },
          body: '{"count":1}',
        }),
        { ip: "198.51.100.1", requestId: "req-order-3" },
      );
      expect(tooLargeHeaderRes.status).toBe(413);
      expect(await tooLargeHeaderRes.json()).toEqual({ ok: false, error: "PAYLOAD_TOO_LARGE" });
      expect(rateSpy).not.toHaveBeenCalled();

      // 4. Consume the 1 allowed request, then verify 429 runs before body parsing / validation
      const firstRes = await harness.run(
        new Request("http://localhost/test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ count: 2 }),
        }),
        { ip: "198.51.100.1", requestId: "req-order-4", now: () => 10_000 },
      );
      expect(firstRes.status).toBe(202);
      expect(harness.validatePayload).toHaveBeenCalledTimes(1);

      const limitedRes = await harness.run(
        new Request("http://localhost/test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{not-json",
        }),
        { ip: "198.51.100.1", requestId: "req-order-5", now: () => 10_500 },
      );
      expect(limitedRes.status).toBe(429);
      expect(limitedRes.headers.get("Retry-After")).toBe("60");
      expect(await limitedRes.json()).toEqual({ ok: false, error: "RATE_LIMITED" });
      expect(harness.validatePayload).toHaveBeenCalledTimes(1);

      // 5. Body parse error (400 INVALID_JSON) runs before payload validation (different IP)
      const invalidJsonRes = await harness.run(
        new Request("http://localhost/test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{not-json",
        }),
        { ip: "198.51.100.2", requestId: "req-order-6", now: () => 10_500 },
      );
      expect(invalidJsonRes.status).toBe(400);
      expect(await invalidJsonRes.json()).toEqual({ ok: false, error: "INVALID_JSON" });
      expect(harness.validatePayload).toHaveBeenCalledTimes(1);

      // 6. Validation failure returns 400 with validator's error code
      const invalidPayloadRes = await harness.run(
        new Request("http://localhost/test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ count: 0 }),
        }),
        { ip: "198.51.100.3", requestId: "req-order-7", now: () => 10_500 },
      );
      expect(invalidPayloadRes.status).toBe(400);
      expect(await invalidPayloadRes.json()).toEqual({ ok: false, error: "INVALID_COUNT" });
      expect(harness.validatePayload).toHaveBeenCalledTimes(2);
      expect(harness.logs).toHaveLength(7);
    });

    it("supports both JSON (202) and empty (204) responses with proper headers and log records", async () => {
      const jsonHarness = createPipelineHarness({ successStatus: 202 });
      const jsonRes = await jsonHarness.run(
        new Request("http://localhost/test", {
          method: "POST",
          headers: { "x-request-id": "req-json-1" },
          body: JSON.stringify({ count: 5 }),
        }),
        { now: () => Date.UTC(2026, 6, 1, 12, 0, 0) },
      );
      expect(jsonRes.status).toBe(202);
      expect(jsonRes.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
      expect(jsonRes.headers.get("Cache-Control")).toBe("no-store");
      expect(jsonRes.headers.get("X-Request-Id")).toBe("req-json-1");
      expect(await jsonRes.json()).toEqual({ ok: true, accepted: 5 });
      expect(jsonHarness.logs[0]).toMatchObject({
        timestamp: "2026-07-01T12:00:00.000Z",
        requestId: "req-json-1",
        ipHash: null,
        status: 202,
        ok: true,
        errorCode: null,
        count: 5,
      });

      const emptyHarness = createPipelineHarness({ successStatus: 204 });
      const emptyRes = await emptyHarness.run(
        new Request("http://localhost/test", {
          method: "POST",
          headers: { "x-request-id": "req-empty-1" },
          body: JSON.stringify({ count: 3 }),
        }),
        { ip: "198.51.100.77", now: () => Date.UTC(2026, 6, 1, 12, 0, 0) },
      );
      expect(emptyRes.status).toBe(204);
      expect(emptyRes.headers.get("Content-Type")).toBeNull();
      expect(emptyRes.headers.get("Cache-Control")).toBe("no-store");
      expect(emptyRes.headers.get("X-Request-Id")).toBe("req-empty-1");
      expect(await emptyRes.text()).toBe("");
      expect(emptyHarness.logs[0]).toMatchObject({
        requestId: "req-empty-1",
        ipHash: hashRelayIdentifier("ip", "198.51.100.77"),
        status: 204,
        ok: true,
        errorCode: null,
        count: 3,
      });
    });

    it("forwards extractClientIpOptions.trustedProxyHops when extracting client IP", async () => {
      const harness = createPipelineHarness({ trustedProxyHops: 2 });
      const res = await harness.run(
        new Request("http://localhost/test", {
          method: "POST",
          headers: { "x-forwarded-for": "198.51.100.1, 203.0.113.42, 10.0.0.5" },
          body: JSON.stringify({ count: 1 }),
        }),
        { ip: "127.0.0.1", requestId: "req-hops-1" },
      );
      expect(res.status).toBe(202);
      expect(harness.logs[0]?.ipHash).toBe(hashRelayIdentifier("ip", "203.0.113.42"));
    });
  });
});
