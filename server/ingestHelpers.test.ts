// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  buildIngestHeaders,
  createSlidingWindowRateLimiter,
  hasOnlyAllowedKeys,
  isContentLengthExceeding,
  isPlainObject,
  RESERVED_KEYS,
  readAndParseJsonBody,
} from "./ingestHelpers.js";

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
});
