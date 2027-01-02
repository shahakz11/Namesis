// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import handleHealthRequest, {
  type HealthLogRecord,
  type HealthResponseBody,
  handleReadyRequest,
  type ReadyResponseBody,
  setHealthLogLevelForTests,
  setHealthLogSinkForTests,
} from "./health.js";
import {
  type AppServerOptions,
  createAppServer,
  setServerLogLevelForTests,
  setServerLogSinkForTests,
} from "./index.js";
import { resolveStore } from "./room/memoryStore.js";
import { buildPresenceWriteOps, deleteRoomKeys } from "./room/roomQueueOps.js";
import {
  bumpInProcessSenderRateEpoch,
  deleteSenderPresenceCacheEntry,
} from "./room/runtimeLocks.js";
import {
  clearPresenceCacheForTests,
  getRoomCacheIndexSizesForTests,
  inProcessSenderRateEpoch,
  resetInProcessRuntimeCaches,
} from "./room/runtimeState.js";
import {
  MAX_INBOX_COUNT_ENTRIES,
  MAX_PRESENCE_CACHE_ENTRIES,
  MEMORY_SWEEP_MIN_INTERVAL_MS,
} from "./room/types.js";
import handleRoomRequest, {
  type BlobStoreLike,
  checkRoomStoreHealthMetadata,
  DEFAULT_MAX_MEMORY_ROOMS,
  getRoomStoreHealthMetadata,
  resetMemoryStoreForTests,
  setMaxMemoryRoomsForTests,
  setStoreForTests,
} from "./room.js";
import { createRedisRelayStore, type RedisClientLike } from "./store.js";

function createHealthyDistFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "namesis-health-test-"));
  writeFileSync(join(dir, "index.html"), "<!DOCTYPE html><html><body>Namesis</body></html>");
  return dir;
}

async function startTestServer(
  options?: AppServerOptions,
): Promise<{ server: Server; baseUrl: string; distDir: string }> {
  const distDir = options?.distDir ?? createHealthyDistFixture();
  const server = createAppServer({ ...options, distDir });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${address.port}`, distDir };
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

async function openRoomForTest(
  code: string,
  hostToken: string,
  ip = "198.51.100.1",
): Promise<Response> {
  return handleRoomRequest(
    new Request("http://localhost:8080/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "host_open",
        code,
        hostToken,
      }),
    }),
    { ip },
  );
}

describe("server/health liveness and readiness handlers", () => {
  beforeEach(() => {
    resetMemoryStoreForTests();
    setHealthLogSinkForTests(null);
    setHealthLogLevelForTests(null);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    setHealthLogSinkForTests(null);
    setHealthLogLevelForTests(null);
    resetMemoryStoreForTests();
  });

  it("returns 200 JSON on /api/health with liveness status, timestamp, uptime, runtime, and in-memory store metadata", async () => {
    const fixedNow = Date.UTC(2026, 5, 15, 12, 30, 0);
    const req = new Request("http://localhost:8080/api/health", { method: "GET" });
    const res = handleHealthRequest(req, {
      now: () => fixedNow,
      uptimeSeconds: () => 123.9,
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe("no-store");

    const body = (await res.json()) as HealthResponseBody;
    expect(body).toEqual({
      ok: true,
      status: "ok",
      service: "namesis",
      timestamp: "2026-06-15T12:30:00.000Z",
      uptimeSeconds: 123,
      runtime: {
        engine: "node",
        platform: "cloud-run",
      },
      store: {
        type: "memory",
        ready: true,
        activeRooms: 0,
        maxRooms: DEFAULT_MAX_MEMORY_ROOMS,
        atCapacity: false,
        utilizationPercent: 0,
      },
    });
  });

  it("returns 200 JSON on /api/ready with capacity metadata and non-sensitive process memory diagnostics", async () => {
    const fixedNow = Date.UTC(2026, 5, 15, 12, 30, 0);
    const req = new Request("http://localhost:8080/api/ready", { method: "GET" });
    const res = await handleReadyRequest(req, {
      now: () => fixedNow,
      uptimeSeconds: () => 45.7,
      getMemoryUsage: () => ({
        rss: 64_000_000,
        heapUsed: 24_000_000,
        heapTotal: 32_000_000,
        external: 1_500_000,
        arrayBuffers: 250_000,
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe("no-store");

    const body = (await res.json()) as ReadyResponseBody;
    expect(body).toEqual({
      ok: true,
      status: "ok",
      service: "namesis",
      timestamp: "2026-06-15T12:30:00.000Z",
      uptimeSeconds: 45,
      runtime: {
        engine: "node",
        platform: "cloud-run",
      },
      store: {
        type: "memory",
        ready: true,
        activeRooms: 0,
        maxRooms: DEFAULT_MAX_MEMORY_ROOMS,
        atCapacity: false,
        utilizationPercent: 0,
      },
      memory: {
        rssBytes: 64_000_000,
        heapUsedBytes: 24_000_000,
        heapTotalBytes: 32_000_000,
        externalBytes: 1_500_000,
      },
    });
  });

  it("reflects active in-memory rooms on both /api/health and /api/ready without leaking room codes, tokens, IPs, or PII", async () => {
    const openRes = await openRoomForTest(
      "SECRET9",
      "super-secret-host-token-value",
      "203.0.113.42",
    );
    expect(openRes.status).toBe(200);

    for (const [path, handler] of [
      ["/api/health", handleHealthRequest],
      ["/api/ready", handleReadyRequest],
    ] as const) {
      const res = await handler(new Request(`http://localhost:8080${path}`, { method: "GET" }));
      expect(res.status).toBe(200);
      const rawText = await res.text();
      const body = JSON.parse(rawText) as HealthResponseBody;

      expect(body.store.type).toBe("memory");
      expect(body.store.activeRooms).toBe(1);
      expect(body.store.ready).toBe(true);
      expect(body.store.atCapacity).toBe(false);
      expect(body.store.utilizationPercent).toBe(0.4);
      expect(rawText).not.toContain("SECRET9");
      expect(rawText).not.toContain("super-secret-host-token-value");
      expect(rawText).not.toContain("203.0.113.42");
      expect(rawText.toLowerCase()).not.toContain("netlify");
      expect(rawText.toLowerCase()).not.toContain("blobs");
    }
  });

  it("supports HEAD requests with matching headers and an empty body on both /api/health and /api/ready", async () => {
    for (const [path, handler] of [
      ["/api/health", handleHealthRequest],
      ["/api/ready", handleReadyRequest],
    ] as const) {
      const req = new Request(`http://localhost:8080${path}`, { method: "HEAD" });
      const res = await handler(req);

      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(await res.text()).toBe("");
    }
  });

  it("rejects unsupported HTTP methods with 405 Method Not Allowed on both /api/health and /api/ready", async () => {
    for (const [path, handler] of [
      ["/api/health", handleHealthRequest],
      ["/api/ready", handleReadyRequest],
    ] as const) {
      for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
        const res = await handler(new Request(`http://localhost:8080${path}`, { method }));
        expect(res.status).toBe(405);
        expect(res.headers.get("Allow")).toBe("GET, HEAD");
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
        const body = (await res.json()) as { ok: boolean; error: string };
        expect(body).toEqual({ ok: false, error: "METHOD_NOT_ALLOWED" });
      }
    }
  });

  it("keeps /api/health at HTTP 200 ok while /api/ready returns HTTP 503 degraded when all 250 rooms are full, then recovers after expiry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"));

    for (let i = 0; i < DEFAULT_MAX_MEMORY_ROOMS; i += 1) {
      const code = `RM${String(i).padStart(4, "0")}`;
      const ip = `198.51.${Math.floor(i / 5)}.${(i % 5) + 1}`;
      const openRes = await openRoomForTest(code, `tok-${i}`, ip);
      expect(openRes.status).toBe(200);
    }

    // Liveness (/api/health) MUST remain 200 ok at full capacity so Cloud Run never restarts active games
    const healthRes = handleHealthRequest(
      new Request("http://localhost:8080/api/health", { method: "GET" }),
    );
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get("Cache-Control")).toBe("no-store");
    const healthBody = (await healthRes.json()) as HealthResponseBody;
    expect(healthBody.ok).toBe(true);
    expect(healthBody.status).toBe("ok");
    expect(healthBody.store).toEqual({
      type: "memory",
      ready: false,
      activeRooms: DEFAULT_MAX_MEMORY_ROOMS,
      maxRooms: DEFAULT_MAX_MEMORY_ROOMS,
      atCapacity: true,
      utilizationPercent: 100,
    });

    // Readiness (/api/ready) MUST return 503 degraded with memory diagnostics at full capacity
    const readyRes = await handleReadyRequest(
      new Request("http://localhost:8080/api/ready", { method: "GET" }),
    );
    expect(readyRes.status).toBe(503);
    expect(readyRes.headers.get("Cache-Control")).toBe("no-store");
    const readyBody = (await readyRes.json()) as ReadyResponseBody;
    expect(readyBody.ok).toBe(false);
    expect(readyBody.status).toBe("degraded");
    expect(readyBody.store).toEqual({
      type: "memory",
      ready: false,
      activeRooms: DEFAULT_MAX_MEMORY_ROOMS,
      maxRooms: DEFAULT_MAX_MEMORY_ROOMS,
      atCapacity: true,
      utilizationPercent: 100,
    });
    expect(readyBody.memory.rssBytes).toBeGreaterThan(0);
    expect(readyBody.memory.heapUsedBytes).toBeGreaterThan(0);
    expect(readyBody.memory.heapTotalBytes).toBeGreaterThan(0);
    expect(readyBody.memory.externalBytes).toBeGreaterThanOrEqual(0);

    // HEAD /api/ready also reflects 503 with an empty body
    const readyHeadRes = await handleReadyRequest(
      new Request("http://localhost:8080/api/ready", { method: "HEAD" }),
    );
    expect(readyHeadRes.status).toBe(503);
    expect(await readyHeadRes.text()).toBe("");

    // Advance past 15-minute idle room TTL: /api/ready prunes expired rooms and recovers to 200 ok
    vi.advanceTimersByTime(15 * 60 * 1000 + 1);
    const recoveredRes = await handleReadyRequest(
      new Request("http://localhost:8080/api/ready", { method: "GET" }),
    );
    expect(recoveredRes.status).toBe(200);
    const recoveredBody = (await recoveredRes.json()) as ReadyResponseBody;
    expect(recoveredBody.ok).toBe(true);
    expect(recoveredBody.status).toBe("ok");
    expect(recoveredBody.store).toEqual({
      type: "memory",
      ready: true,
      activeRooms: 0,
      maxRooms: DEFAULT_MAX_MEMORY_ROOMS,
      atCapacity: false,
      utilizationPercent: 0,
    });
  });

  it("throttles room expiry pruning in getRoomStoreHealthMetadata by MEMORY_SWEEP_MIN_INTERVAL_MS and prunes once the window elapses", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"));
    setMaxMemoryRoomsForTests(2);

    expect((await openRoomForTest("EXP01", "tok-1", "198.51.100.11")).status).toBe(200);
    expect((await openRoomForTest("EXP02", "tok-2", "198.51.100.12")).status).toBe(200);

    // Check just before 15m TTL boundary (triggers a sweep at T = 15m - 100ms)
    vi.advanceTimersByTime(15 * 60 * 1000 - 100);
    expect(getRoomStoreHealthMetadata()).toEqual({
      type: "memory",
      ready: false,
      activeRooms: 2,
      maxRooms: 2,
      atCapacity: true,
      utilizationPercent: 100,
    });

    // Advance 200ms (past expiry, but still within MEMORY_SWEEP_MIN_INTERVAL_MS = 1000ms):
    // health probe must obey the throttle and skip re-scanning roomMetaCodes.
    vi.advanceTimersByTime(200);
    expect(getRoomStoreHealthMetadata()).toEqual({
      type: "memory",
      ready: false,
      activeRooms: 2,
      maxRooms: 2,
      atCapacity: true,
      utilizationPercent: 100,
    });

    // Advance the remaining 800ms so MEMORY_SWEEP_MIN_INTERVAL_MS has elapsed since the prior sweep
    vi.advanceTimersByTime(MEMORY_SWEEP_MIN_INTERVAL_MS - 200);
    expect(getRoomStoreHealthMetadata()).toEqual({
      type: "memory",
      ready: true,
      activeRooms: 0,
      maxRooms: 2,
      atCapacity: false,
      utilizationPercent: 0,
    });
  });

  it("clears only the deleted room from per-room sender cache indexes without leaking entries", async () => {
    const { store } = resolveStore();
    const now = Date.now();

    await Promise.all([
      ...buildPresenceWriteOps(store, "ROOMA", "s1", now, 3_000, null),
      ...buildPresenceWriteOps(store, "ROOMA", "s2", now, 3_000, null),
      ...buildPresenceWriteOps(store, "ROOMB", "s1", now, 3_000, null),
    ]);
    bumpInProcessSenderRateEpoch("ROOMA:s1");
    bumpInProcessSenderRateEpoch("ROOMA:s2");
    bumpInProcessSenderRateEpoch("ROOMB:s1");

    expect(getRoomCacheIndexSizesForTests()).toEqual({
      presenceCacheSize: 3,
      presenceRoomIndexSize: 2,
      presenceIndexedKeyCount: 3,
      senderRateEpochSize: 3,
      senderRateRoomIndexSize: 2,
      senderRateIndexedKeyCount: 3,
    });

    // Deleting a single sender removes only that key and keeps ROOMA's set for s2
    deleteSenderPresenceCacheEntry("ROOMA", "ROOMA:s1");
    expect(getRoomCacheIndexSizesForTests()).toEqual({
      presenceCacheSize: 2,
      presenceRoomIndexSize: 2,
      presenceIndexedKeyCount: 2,
      senderRateEpochSize: 3,
      senderRateRoomIndexSize: 2,
      senderRateIndexedKeyCount: 3,
    });

    // Deleting ROOMA clears remaining ROOMA entries from both maps and secondary indexes
    await deleteRoomKeys(store, "ROOMA");
    expect(inProcessSenderRateEpoch.has("ROOMA:s1")).toBe(false);
    expect(inProcessSenderRateEpoch.has("ROOMA:s2")).toBe(false);
    expect(inProcessSenderRateEpoch.has("ROOMB:s1")).toBe(true);
    expect(getRoomCacheIndexSizesForTests()).toEqual({
      presenceCacheSize: 1,
      presenceRoomIndexSize: 1,
      presenceIndexedKeyCount: 1,
      senderRateEpochSize: 1,
      senderRateRoomIndexSize: 1,
      senderRateIndexedKeyCount: 1,
    });

    // clearPresenceCacheForTests clears presence cache and its index without clearing rate epochs
    clearPresenceCacheForTests();
    expect(getRoomCacheIndexSizesForTests()).toEqual({
      presenceCacheSize: 0,
      presenceRoomIndexSize: 0,
      presenceIndexedKeyCount: 0,
      senderRateEpochSize: 1,
      senderRateRoomIndexSize: 1,
      senderRateIndexedKeyCount: 1,
    });

    // resetInProcessRuntimeCaches clears both caches and both secondary indexes
    resetInProcessRuntimeCaches();
    expect(getRoomCacheIndexSizesForTests()).toEqual({
      presenceCacheSize: 0,
      presenceRoomIndexSize: 0,
      presenceIndexedKeyCount: 0,
      senderRateEpochSize: 0,
      senderRateRoomIndexSize: 0,
      senderRateIndexedKeyCount: 0,
    });
  });

  it("evicts oldest entries from secondary indexes and removes empty per-room sets at FIFO capacity caps", async () => {
    const { store } = resolveStore();
    const now = Date.now();
    const overflowCount = 25;

    for (let i = 0; i < MAX_PRESENCE_CACHE_ENTRIES + overflowCount; i += 1) {
      const code = `P${String(i).padStart(4, "0")}`;
      await Promise.all(buildPresenceWriteOps(store, code, "s1", now, 3_000, null));
    }

    for (let i = 0; i < MAX_INBOX_COUNT_ENTRIES + overflowCount; i += 1) {
      const code = `R${String(i).padStart(4, "0")}`;
      bumpInProcessSenderRateEpoch(`${code}:s1`);
    }

    expect(getRoomCacheIndexSizesForTests()).toEqual({
      presenceCacheSize: MAX_PRESENCE_CACHE_ENTRIES,
      presenceRoomIndexSize: MAX_PRESENCE_CACHE_ENTRIES,
      presenceIndexedKeyCount: MAX_PRESENCE_CACHE_ENTRIES,
      senderRateEpochSize: MAX_INBOX_COUNT_ENTRIES,
      senderRateRoomIndexSize: MAX_INBOX_COUNT_ENTRIES,
      senderRateIndexedKeyCount: MAX_INBOX_COUNT_ENTRIES,
    });
    expect(inProcessSenderRateEpoch.has("R0000:s1")).toBe(false);
    expect(inProcessSenderRateEpoch.has(`R${String(overflowCount).padStart(4, "0")}:s1`)).toBe(
      true,
    );
  });

  it("sets X-Request-Id and emits structured JSON logs to stdout for 200 (INFO), 405 (WARNING), and 503 (ERROR) without console.warn/console.error", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    setHealthLogLevelForTests("debug");

    const okRes = handleHealthRequest(
      new Request("http://localhost:8080/api/health", {
        method: "GET",
        headers: { "x-request-id": "req-health-200" },
      }),
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("X-Request-Id")).toBe("req-health-200");

    const methodRes = handleHealthRequest(
      new Request("http://localhost:8080/api/health", {
        method: "POST",
        headers: { "x-request-id": "req-health-405" },
      }),
    );
    expect(methodRes.status).toBe(405);
    expect(methodRes.headers.get("X-Request-Id")).toBe("req-health-405");

    const degradedRes = await handleReadyRequest(
      new Request("http://localhost:8080/api/ready", {
        method: "GET",
        headers: { "x-request-id": "req-ready-503" },
      }),
      {
        getStoreMetadata: () => ({
          type: "memory",
          ready: false,
          activeRooms: 250,
          maxRooms: 250,
          atCapacity: true,
          utilizationPercent: 100,
        }),
      },
    );
    expect(degradedRes.status).toBe(503);
    expect(degradedRes.headers.get("X-Request-Id")).toBe("req-ready-503");

    expect(logSpy).toHaveBeenCalledTimes(3);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();

    const okLog = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as HealthLogRecord;
    expect(okLog).toMatchObject({
      event: "health.check",
      level: "info",
      severity: "INFO",
      status: 200,
      ok: true,
      errorCode: null,
      requestId: "req-health-200",
    });
    expect(okLog.message).toBe("health.check GET 200 ok");

    const warnLog = JSON.parse(String(logSpy.mock.calls[1]?.[0])) as HealthLogRecord;
    expect(warnLog).toMatchObject({
      event: "health.check",
      level: "warn",
      severity: "WARNING",
      status: 405,
      ok: false,
      errorCode: "METHOD_NOT_ALLOWED",
      requestId: "req-health-405",
    });
    expect(warnLog.message).toBe("health.check POST 405 METHOD_NOT_ALLOWED");

    const errorLog = JSON.parse(String(logSpy.mock.calls[2]?.[0])) as HealthLogRecord;
    expect(errorLog).toMatchObject({
      event: "ready.check",
      level: "error",
      severity: "ERROR",
      status: 503,
      ok: false,
      errorCode: "SERVICE_UNAVAILABLE",
      requestId: "req-ready-503",
    });
    expect(errorLog.message).toBe("ready.check GET 503 degraded");
  });

  it("returns 503 on /api/ready when draining or when dist/index.html is unreadable, while keeping /api/health at 200", async () => {
    const logs: HealthLogRecord[] = [];
    setHealthLogSinkForTests((_line, record) => logs.push(record));

    const drainingRes = await handleReadyRequest(
      new Request("http://localhost:8080/api/ready", { method: "GET" }),
      {
        isDraining: () => true,
        isIndexHtmlReadable: () => true,
      },
    );
    expect(drainingRes.status).toBe(503);
    const drainingBody = (await drainingRes.json()) as ReadyResponseBody;
    expect(drainingBody.ok).toBe(false);
    expect(drainingBody.status).toBe("degraded");
    expect(drainingBody.store.ready).toBe(true);

    const missingAssetsRes = await handleReadyRequest(
      new Request("http://localhost:8080/api/ready", { method: "GET" }),
      {
        isDraining: () => false,
        isIndexHtmlReadable: () => false,
      },
    );
    expect(missingAssetsRes.status).toBe(503);
    const missingAssetsBody = (await missingAssetsRes.json()) as ReadyResponseBody;
    expect(missingAssetsBody.ok).toBe(false);
    expect(missingAssetsBody.status).toBe("degraded");

    const healthyRes = await handleReadyRequest(
      new Request("http://localhost:8080/api/ready", { method: "GET" }),
      {
        isDraining: () => false,
        isIndexHtmlReadable: () => true,
      },
    );
    expect(healthyRes.status).toBe(200);
    const healthyBody = (await healthyRes.json()) as ReadyResponseBody;
    expect(healthyBody.ok).toBe(true);
    expect(healthyBody.status).toBe("ok");

    const livenessRes = handleHealthRequest(
      new Request("http://localhost:8080/api/health", { method: "GET" }),
      {
        isDraining: () => true,
        isIndexHtmlReadable: () => false,
      },
    );
    expect(livenessRes.status).toBe(200);

    expect(logs[0]).toMatchObject({
      event: "ready.check",
      status: 503,
      draining: true,
      indexHtmlReadable: true,
    });
    expect(logs[1]).toMatchObject({
      event: "ready.check",
      status: 503,
      draining: false,
      indexHtmlReadable: false,
    });
    expect(logs[2]).toMatchObject({
      event: "ready.check",
      status: 200,
      draining: false,
      indexHtmlReadable: true,
    });
  });

  it("logs activeRooms, maxRooms, utilizationPercent, and operational counter snapshots on health.check, and also rssBytes and heapUsedBytes on ready.check", async () => {
    const logs: HealthLogRecord[] = [];
    setHealthLogSinkForTests((_line, record) => {
      logs.push(record);
    });

    setMaxMemoryRoomsForTests(10);
    const openRes = await openRoomForTest("PRB01", "tok-probe-1", "198.51.100.71");
    expect(openRes.status).toBe(200);

    const mockCounters = {
      outboxSenderDrops: 3,
      outboxRoomDrops: 1,
      memoryRateLimitKeyEvictions: 200,
      rateLimitBucketEvictions: 100,
      rumRateLimitEvictions: 20,
      telemetryRateLimitEvictions: 10,
    };

    const healthRes = handleHealthRequest(
      new Request("http://localhost:8080/api/health", { method: "GET" }),
      {
        getOperationalCounters: () => mockCounters,
      },
    );
    expect(healthRes.status).toBe(200);
    const healthBody = (await healthRes.json()) as HealthResponseBody;
    expect(healthBody.store.activeRooms).toBe(1);
    expect(healthBody.store.maxRooms).toBe(10);
    expect(healthBody.store.utilizationPercent).toBe(10);
    expect("counters" in healthBody).toBe(false);

    const readyRes = await handleReadyRequest(
      new Request("http://localhost:8080/api/ready", { method: "GET" }),
      {
        getOperationalCounters: () => mockCounters,
        getMemoryUsage: () => ({
          rss: 96_000_000,
          heapUsed: 38_000_000,
          heapTotal: 48_000_000,
          external: 2_000_000,
          arrayBuffers: 500_000,
        }),
      },
    );
    expect(readyRes.status).toBe(200);
    const readyBody = (await readyRes.json()) as ReadyResponseBody;
    expect(readyBody.memory.rssBytes).toBe(96_000_000);
    expect(readyBody.memory.heapUsedBytes).toBe(38_000_000);
    expect("counters" in readyBody).toBe(false);

    expect(logs).toHaveLength(2);
    expect(logs[0]).toMatchObject({
      event: "health.check",
      status: 200,
      storeType: "memory",
      storeReady: true,
      activeRooms: 1,
      maxRooms: 10,
      utilizationPercent: 10,
      counters: mockCounters,
    });
    expect(logs[0]?.rssBytes).toBeUndefined();
    expect(logs[0]?.heapUsedBytes).toBeUndefined();

    expect(logs[1]).toMatchObject({
      event: "ready.check",
      status: 200,
      storeType: "memory",
      storeReady: true,
      activeRooms: 1,
      maxRooms: 10,
      utilizationPercent: 10,
      counters: mockCounters,
      rssBytes: 96_000_000,
      heapUsedBytes: 38_000_000,
    });
  });

  it("emits SSE telemetry fields on health.check and ready.check logs when getSseMetrics is provided and omits them when omitted", async () => {
    const logs: HealthLogRecord[] = [];
    setHealthLogSinkForTests((_line, record) => {
      logs.push(record);
    });

    // Without getSseMetrics: SSE fields are omitted from logs
    const healthWithoutSse = handleHealthRequest(
      new Request("http://localhost:8080/api/health", { method: "GET" }),
    );
    expect(healthWithoutSse.status).toBe(200);
    const readyWithoutSse = await handleReadyRequest(
      new Request("http://localhost:8080/api/ready", { method: "GET" }),
    );
    expect(readyWithoutSse.status).toBe(200);

    expect(logs).toHaveLength(2);
    for (const record of logs) {
      expect("activeStreams" in record).toBe(false);
      expect("maxGlobalStreams" in record).toBe(false);
      expect("maxPerIpStreams" in record).toBe(false);
      expect("streamUtilizationPercent" in record).toBe(false);
      expect("sseOpenedStreams" in record).toBe(false);
      expect("sseGlobalRejections" in record).toBe(false);
      expect("ssePerIpRejections" in record).toBe(false);
      expect("sseDrainingRejections" in record).toBe(false);
      expect("sseDeadSocketCleanups" in record).toBe(false);
    }

    // With getSseMetrics: SSE fields are emitted on logs without altering HTTP status or JSON body
    const sseSnapshot = {
      activeStreams: 12,
      maxGlobalStreams: 200,
      maxPerIpStreams: 8,
      utilizationPercent: 6,
      openedStreams: 40,
      globalRejections: 2,
      perIpRejections: 5,
      drainingRejections: 1,
      deadSocketCleanups: 3,
    };

    const healthWithSse = handleHealthRequest(
      new Request("http://localhost:8080/api/health", { method: "GET" }),
      { getSseMetrics: () => sseSnapshot },
    );
    expect(healthWithSse.status).toBe(200);
    const healthBody = (await healthWithSse.json()) as HealthResponseBody;
    expect(healthBody.ok).toBe(true);
    expect(healthBody.status).toBe("ok");
    expect("activeStreams" in healthBody).toBe(false);

    const readyWithSse = await handleReadyRequest(
      new Request("http://localhost:8080/api/ready", { method: "GET" }),
      { getSseMetrics: () => sseSnapshot },
    );
    expect(readyWithSse.status).toBe(200);
    const readyBody = (await readyWithSse.json()) as ReadyResponseBody;
    expect(readyBody.ok).toBe(true);
    expect(readyBody.status).toBe("ok");
    expect("activeStreams" in readyBody).toBe(false);

    expect(logs).toHaveLength(4);
    const expectedSseFields = {
      activeStreams: 12,
      maxGlobalStreams: 200,
      maxPerIpStreams: 8,
      streamUtilizationPercent: 6,
      sseOpenedStreams: 40,
      sseGlobalRejections: 2,
      ssePerIpRejections: 5,
      sseDrainingRejections: 1,
      sseDeadSocketCleanups: 3,
    };
    expect(logs[2]).toMatchObject({
      event: "health.check",
      status: 200,
      ...expectedSseFields,
    });
    expect(logs[3]).toMatchObject({
      event: "ready.check",
      status: 200,
      ...expectedSseFields,
    });
  });

  function createMockExternalStore(
    overrides: Partial<BlobStoreLike> & { storeType?: BlobStoreLike["storeType"] } = {},
  ): BlobStoreLike {
    return {
      get: async () => null,
      getWithMetadata: async () => null,
      set: async () => ({ modified: true }),
      delete: async () => {},
      list: async () => ({ blobs: [] }),
      ...overrides,
    };
  }

  it("awaits async getStoreMetadata on /api/ready and treats rejected promises as 503 degraded", async () => {
    const okRes = await handleReadyRequest(
      new Request("http://localhost:8080/api/ready", { method: "GET" }),
      {
        getStoreMetadata: async () => ({
          type: "redis",
          ready: true,
          activeRooms: 4,
          maxRooms: 250,
          atCapacity: false,
          utilizationPercent: 1.6,
        }),
      },
    );
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as ReadyResponseBody;
    expect(okBody.ok).toBe(true);
    expect(okBody.status).toBe("ok");
    expect(okBody.store.type).toBe("redis");
    expect(okBody.store.ready).toBe(true);

    const rejectedRes = await handleReadyRequest(
      new Request("http://localhost:8080/api/ready", { method: "GET" }),
      {
        getStoreMetadata: async () => {
          throw new Error("redis connection refused");
        },
      },
    );
    expect(rejectedRes.status).toBe(503);
    const rejectedBody = (await rejectedRes.json()) as ReadyResponseBody;
    expect(rejectedBody.ok).toBe(false);
    expect(rejectedBody.status).toBe("degraded");
    expect(rejectedBody.store.ready).toBe(false);
  });

  it("probes async external store checkHealth on /api/ready for non-memory store types and keeps /api/health synchronous at 200", async () => {
    const checkHealth = vi.fn<() => Promise<boolean>>();
    checkHealth.mockResolvedValueOnce(true);
    setStoreForTests(
      createMockExternalStore({
        storeType: "firestore",
        checkHealth,
      }),
    );

    const readyOkRes = await handleReadyRequest(
      new Request("http://localhost:8080/api/ready", { method: "GET" }),
      { now: () => 10_000 },
    );
    expect(readyOkRes.status).toBe(200);
    const readyOkBody = (await readyOkRes.json()) as ReadyResponseBody;
    expect(readyOkBody.store.type).toBe("firestore");
    expect(readyOkBody.store.ready).toBe(true);
    expect(checkHealth).toHaveBeenCalledTimes(1);

    // After TTL expiry, probe rejects -> /api/ready returns 503 degraded
    checkHealth.mockRejectedValueOnce(new Error("firestore unavailable"));
    const readyErrRes = await handleReadyRequest(
      new Request("http://localhost:8080/api/ready", { method: "GET" }),
      { now: () => 15_000 },
    );
    expect(readyErrRes.status).toBe(503);
    const readyErrBody = (await readyErrRes.json()) as ReadyResponseBody;
    expect(readyErrBody.ok).toBe(false);
    expect(readyErrBody.status).toBe("degraded");
    expect(readyErrBody.store.type).toBe("firestore");
    expect(readyErrBody.store.ready).toBe(false);
    expect(checkHealth).toHaveBeenCalledTimes(2);

    // /api/health stays synchronous HTTP 200 and reads cached status without invoking checkHealth
    const healthRes = handleHealthRequest(
      new Request("http://localhost:8080/api/health", { method: "GET" }),
      { now: () => 15_500 },
    );
    expect(healthRes.status).toBe(200);
    const healthBody = (await healthRes.json()) as HealthResponseBody;
    expect(healthBody.ok).toBe(true);
    expect(healthBody.status).toBe("ok");
    expect(healthBody.store.type).toBe("firestore");
    expect(healthBody.store.ready).toBe(false);
    expect(checkHealth).toHaveBeenCalledTimes(2);
  });

  it("falls back to store.ready = false when checkHealth exceeds the 1500ms probe timeout", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"));

    const checkHealth = vi.fn<() => Promise<boolean>>(
      () =>
        new Promise<boolean>(() => {
          // Intentionally never settles to verify bounded probe timeout
        }),
    );
    setStoreForTests(
      createMockExternalStore({
        storeType: "redis",
        checkHealth,
      }),
    );

    const readyPromise = handleReadyRequest(
      new Request("http://localhost:8080/api/ready", { method: "GET" }),
    );
    await vi.advanceTimersByTimeAsync(1500);

    const readyRes = await readyPromise;
    expect(readyRes.status).toBe(503);
    const readyBody = (await readyRes.json()) as ReadyResponseBody;
    expect(readyBody.ok).toBe(false);
    expect(readyBody.status).toBe("degraded");
    expect(readyBody.store.type).toBe("redis");
    expect(readyBody.store.ready).toBe(false);
    expect(checkHealth).toHaveBeenCalledTimes(1);
  });

  it("reuses cached external store probe results within the TTL window and re-probes after expiry", async () => {
    const checkHealth = vi.fn<() => Promise<boolean>>();
    checkHealth.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    setStoreForTests(
      createMockExternalStore({
        storeType: "redis",
        checkHealth,
      }),
    );

    const first = await checkRoomStoreHealthMetadata(100_000);
    expect(first.type).toBe("redis");
    expect(first.ready).toBe(true);
    expect(checkHealth).toHaveBeenCalledTimes(1);

    // Within 3000ms TTL: reuses cached healthy result without re-probing
    const cached = await checkRoomStoreHealthMetadata(102_500);
    expect(cached.ready).toBe(true);
    expect(checkHealth).toHaveBeenCalledTimes(1);

    // At/after 3000ms TTL: re-probes and observes new unhealthy state
    const refreshed = await checkRoomStoreHealthMetadata(103_000);
    expect(refreshed.ready).toBe(false);
    expect(checkHealth).toHaveBeenCalledTimes(2);
  });
});

describe("server/index HTTP routing for /api/health, /api/ready, and unknown /api/* routes", () => {
  let server: Server | null = null;
  let baseUrl = "";
  let distDir = "";

  beforeEach(async () => {
    resetMemoryStoreForTests();
    setHealthLogSinkForTests(null);
    setHealthLogLevelForTests(null);
    setServerLogSinkForTests(null);
    setServerLogLevelForTests(null);
    const started = await startTestServer();
    server = started.server;
    baseUrl = started.baseUrl;
    distDir = started.distDir;
  });

  afterEach(async () => {
    setHealthLogSinkForTests(null);
    setHealthLogLevelForTests(null);
    setServerLogSinkForTests(null);
    setServerLogLevelForTests(null);
    await stopTestServer(server);
    server = null;
    if (distDir) {
      rmSync(distDir, { recursive: true, force: true });
      distDir = "";
    }
    resetMemoryStoreForTests();
  });

  it("serves GET and HEAD /api/health with security headers, X-Request-Id, and Cache-Control: no-store", async () => {
    const healthLogs: HealthLogRecord[] = [];
    setHealthLogSinkForTests((_line, record) => {
      healthLogs.push(record);
    });

    const getRes = await fetch(`${baseUrl}/api/health`);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("cache-control")).toBe("no-store");
    expect(getRes.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(getRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(getRes.headers.get("x-frame-options")).toBe("DENY");
    expect(getRes.headers.get("x-request-id")).toBeTruthy();

    const body = (await getRes.json()) as HealthResponseBody;
    expect(body.ok).toBe(true);
    expect(body.status).toBe("ok");
    expect(body.store.type).toBe("memory");
    expect(body.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(Number.isNaN(Date.parse(body.timestamp))).toBe(false);

    const headRes = await fetch(`${baseUrl}/api/health`, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("cache-control")).toBe("no-store");
    expect(headRes.headers.get("x-request-id")).toBeTruthy();
    expect(await headRes.text()).toBe("");

    expect(healthLogs).toHaveLength(2);
    expect(healthLogs[0]?.event).toBe("health.check");
    expect(healthLogs[0]?.requestId).toBe(getRes.headers.get("x-request-id"));
    expect(healthLogs[0]?.severity).toBe("INFO");
    expect(healthLogs[1]?.requestId).toBe(headRes.headers.get("x-request-id"));
  });

  it("serves GET and HEAD /api/ready with security headers, returns 503 when saturated while /api/health stays 200", async () => {
    const getRes = await fetch(`${baseUrl}/api/ready`);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("cache-control")).toBe("no-store");
    expect(getRes.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(getRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(getRes.headers.get("x-frame-options")).toBe("DENY");
    expect(getRes.headers.get("x-request-id")).toBeTruthy();

    const readyBody = (await getRes.json()) as ReadyResponseBody;
    expect(readyBody.ok).toBe(true);
    expect(readyBody.status).toBe("ok");
    expect(readyBody.store.ready).toBe(true);
    expect(readyBody.store.atCapacity).toBe(false);
    expect(readyBody.memory.rssBytes).toBeGreaterThan(0);

    const headRes = await fetch(`${baseUrl}/api/ready`, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("cache-control")).toBe("no-store");
    expect(headRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(headRes.headers.get("x-frame-options")).toBe("DENY");
    expect(await headRes.text()).toBe("");

    // Saturate the room store via HTTP
    setMaxMemoryRoomsForTests(1);
    const openRes = await openRoomForTest("SAT01", "tok-sat-1", "198.51.100.50");
    expect(openRes.status).toBe(200);

    const saturatedReadyRes = await fetch(`${baseUrl}/api/ready`);
    expect(saturatedReadyRes.status).toBe(503);
    expect(saturatedReadyRes.headers.get("cache-control")).toBe("no-store");
    expect(saturatedReadyRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(saturatedReadyRes.headers.get("x-frame-options")).toBe("DENY");
    const saturatedReadyBody = (await saturatedReadyRes.json()) as ReadyResponseBody;
    expect(saturatedReadyBody.ok).toBe(false);
    expect(saturatedReadyBody.status).toBe("degraded");
    expect(saturatedReadyBody.store.ready).toBe(false);
    expect(saturatedReadyBody.store.atCapacity).toBe(true);
    expect(saturatedReadyBody.store.utilizationPercent).toBe(100);
    expect(saturatedReadyBody.memory.heapUsedBytes).toBeGreaterThan(0);

    const saturatedReadyHeadRes = await fetch(`${baseUrl}/api/ready`, { method: "HEAD" });
    expect(saturatedReadyHeadRes.status).toBe(503);
    expect(await saturatedReadyHeadRes.text()).toBe("");

    // Liveness /api/health still returns 200 ok
    const saturatedHealthRes = await fetch(`${baseUrl}/api/health`);
    expect(saturatedHealthRes.status).toBe(200);
    const saturatedHealthBody = (await saturatedHealthRes.json()) as HealthResponseBody;
    expect(saturatedHealthBody.ok).toBe(true);
    expect(saturatedHealthBody.status).toBe("ok");
  });

  it("returns 405 JSON for POST /api/health and POST /api/ready", async () => {
    for (const path of ["/api/health", "/api/ready"]) {
      const res = await fetch(`${baseUrl}${path}`, { method: "POST" });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, HEAD");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(await res.json()).toEqual({ ok: false, error: "METHOD_NOT_ALLOWED" });
    }
  });

  it("returns clean JSON 404 for unknown /api/* routes instead of SPA HTML fallback", async () => {
    for (const path of ["/api/unknown", "/api/health/extra", "/api/ready/extra", "/api"]) {
      const getRes = await fetch(`${baseUrl}${path}`);
      expect(getRes.status).toBe(404);
      expect(getRes.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(getRes.headers.get("cache-control")).toBe("no-store");
      expect(getRes.headers.get("x-content-type-options")).toBe("nosniff");
      const text = await getRes.text();
      expect(text).not.toContain("<!DOCTYPE");
      expect(JSON.parse(text)).toEqual({ ok: false, error: "NOT_FOUND" });
    }

    const postRes = await fetch(`${baseUrl}/api/does-not-exist`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(postRes.status).toBe(404);
    expect(postRes.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(postRes.headers.get("cache-control")).toBe("no-store");
    expect(await postRes.json()).toEqual({ ok: false, error: "NOT_FOUND" });

    const headRes = await fetch(`${baseUrl}/api/does-not-exist`, { method: "HEAD" });
    expect(headRes.status).toBe(404);
    expect(headRes.headers.get("cache-control")).toBe("no-store");
    expect(await headRes.text()).toBe("");
  });

  it("returns 503 on /api/ready when dist/index.html is missing while keeping /api/health at 200", async () => {
    rmSync(join(distDir, "index.html"), { force: true });

    const readyRes = await fetch(`${baseUrl}/api/ready`);
    expect(readyRes.status).toBe(503);
    const readyBody = (await readyRes.json()) as ReadyResponseBody;
    expect(readyBody.ok).toBe(false);
    expect(readyBody.status).toBe("degraded");

    const healthRes = await fetch(`${baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    const healthBody = (await healthRes.json()) as HealthResponseBody;
    expect(healthBody.ok).toBe(true);
  });

  it("returns 200 on /api/ready when Redis responds to PING and 503 when Redis is unreachable while /api/health stays 200", async () => {
    let pingHealthy = true;
    const mockRedisClient: RedisClientLike = {
      status: "ready",
      async hget() {
        return null;
      },
      async hmget(_key, ...fields) {
        return fields.map(() => null);
      },
      async eval() {
        return 1;
      },
      async ping() {
        if (!pingHealthy) {
          throw new Error("ECONNREFUSED redis://127.0.0.1:6379");
        }
        return "PONG";
      },
      async quit() {
        return "OK";
      },
      disconnect() {},
    };
    const redisStore = createRedisRelayStore("redis://127.0.0.1:6379", {
      client: mockRedisClient,
    });
    setStoreForTests(redisStore);

    // Direct async handler check
    const directOk = await handleReadyRequest(
      new Request("http://localhost:8080/api/ready", { method: "GET" }),
    );
    expect(directOk.status).toBe(200);
    const directOkBody = (await directOk.json()) as ReadyResponseBody;
    expect(directOkBody.ok).toBe(true);
    expect(directOkBody.store.type).toBe("redis");
    expect(directOkBody.store.ready).toBe(true);

    // HTTP route check when healthy
    const httpOk = await fetch(`${baseUrl}/api/ready`);
    expect(httpOk.status).toBe(200);
    const httpOkBody = (await httpOk.json()) as ReadyResponseBody;
    expect(httpOkBody.ok).toBe(true);
    expect(httpOkBody.status).toBe("ok");
    expect(httpOkBody.store.type).toBe("redis");
    expect(httpOkBody.store.ready).toBe(true);

    // Simulate Redis disconnect / unreachable PING after the 3s readiness cache TTL elapses
    pingHealthy = false;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_001);
    const httpDown = await fetch(`${baseUrl}/api/ready`);
    nowSpy.mockRestore();
    expect(httpDown.status).toBe(503);
    const httpDownBody = (await httpDown.json()) as ReadyResponseBody;
    expect(httpDownBody.ok).toBe(false);
    expect(httpDownBody.status).toBe("degraded");
    expect(httpDownBody.store.type).toBe("redis");
    expect(httpDownBody.store.ready).toBe(false);

    // Liveness (/api/health) stays 200
    const healthRes = await fetch(`${baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    const healthBody = (await healthRes.json()) as HealthResponseBody;
    expect(healthBody.ok).toBe(true);
    expect(healthBody.store.type).toBe("redis");
    expect(healthBody.store.ready).toBe(false);

    await redisStore.close();
  });

  it("returns HTTP 503 with ok: false and store.ready: false on /api/ready when RELAY_REQUIRE_EXTERNAL_STORE=1 and store is not redis", async () => {
    const savedRequireExternal = process.env["RELAY_REQUIRE_EXTERNAL_STORE"];
    const savedStoreUrl = process.env["RELAY_STORE_URL"];
    const savedRedisUrl = process.env["REDIS_URL"];
    delete process.env["RELAY_STORE_URL"];
    delete process.env["REDIS_URL"];
    process.env["RELAY_REQUIRE_EXTERNAL_STORE"] = "1";

    try {
      // Default in-memory fallback must fail closed on /api/ready without crashing
      const readyRes = await handleReadyRequest(
        new Request("http://localhost:8080/api/ready", { method: "GET" }),
      );
      expect(readyRes.status).toBe(503);
      const readyBody = (await readyRes.json()) as ReadyResponseBody;
      expect(readyBody.ok).toBe(false);
      expect(readyBody.status).toBe("degraded");
      expect(readyBody.store.type).toBe("memory");
      expect(readyBody.store.ready).toBe(false);

      // Liveness (/api/health) stays HTTP 200 while reporting store.ready: false
      const healthRes = handleHealthRequest(
        new Request("http://localhost:8080/api/health", { method: "GET" }),
      );
      expect(healthRes.status).toBe(200);
      const healthBody = (await healthRes.json()) as HealthResponseBody;
      expect(healthBody.ok).toBe(true);
      expect(healthBody.store.type).toBe("memory");
      expect(healthBody.store.ready).toBe(false);

      // Direct metadata check also reports ready: false
      expect((await checkRoomStoreHealthMetadata()).ready).toBe(false);
      expect(getRoomStoreHealthMetadata().ready).toBe(false);

      // Even if getStoreMetadata reports memory ready: true, handleReadyRequest enforces 503
      const overrideRes = await handleReadyRequest(
        new Request("http://localhost:8080/api/ready", { method: "GET" }),
        {
          getStoreMetadata: () => ({
            type: "memory",
            ready: true,
            activeRooms: 0,
            maxRooms: DEFAULT_MAX_MEMORY_ROOMS,
            atCapacity: false,
            utilizationPercent: 0,
          }),
        },
      );
      expect(overrideRes.status).toBe(503);
      const overrideBody = (await overrideRes.json()) as ReadyResponseBody;
      expect(overrideBody.ok).toBe(false);
      expect(overrideBody.store.ready).toBe(false);

      // When store.type is "redis" and healthy, /api/ready returns 200 unless draining or index.html is unreadable
      const redisReadyMeta = {
        type: "redis" as const,
        ready: true,
        activeRooms: 0,
        maxRooms: 0,
        atCapacity: false,
        utilizationPercent: 0,
      };
      const redisOkRes = await handleReadyRequest(
        new Request("http://localhost:8080/api/ready", { method: "GET" }),
        { getStoreMetadata: () => redisReadyMeta },
      );
      expect(redisOkRes.status).toBe(200);

      const drainingRes = await handleReadyRequest(
        new Request("http://localhost:8080/api/ready", { method: "GET" }),
        { getStoreMetadata: () => redisReadyMeta, isDraining: () => true },
      );
      expect(drainingRes.status).toBe(503);

      const unreadableRes = await handleReadyRequest(
        new Request("http://localhost:8080/api/ready", { method: "GET" }),
        { getStoreMetadata: () => redisReadyMeta, isIndexHtmlReadable: () => false },
      );
      expect(unreadableRes.status).toBe(503);
    } finally {
      if (savedRequireExternal === undefined) {
        delete process.env["RELAY_REQUIRE_EXTERNAL_STORE"];
      } else {
        process.env["RELAY_REQUIRE_EXTERNAL_STORE"] = savedRequireExternal;
      }
      if (savedStoreUrl === undefined) {
        delete process.env["RELAY_STORE_URL"];
      } else {
        process.env["RELAY_STORE_URL"] = savedStoreUrl;
      }
      if (savedRedisUrl === undefined) {
        delete process.env["REDIS_URL"];
      } else {
        process.env["REDIS_URL"] = savedRedisUrl;
      }
    }
  });
});
