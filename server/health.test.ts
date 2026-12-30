// @vitest-environment node
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import handleHealthRequest, {
  type HealthLogRecord,
  type HealthResponseBody,
  setHealthLogLevelForTests,
  setHealthLogSinkForTests,
} from "./health.js";
import { createAppServer, setServerLogLevelForTests, setServerLogSinkForTests } from "./index.js";
import handleRoomRequest, { resetMemoryStoreForTests } from "./room.js";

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

describe("server/health readiness handler", () => {
  beforeEach(() => {
    resetMemoryStoreForTests();
    setHealthLogSinkForTests(null);
    setHealthLogLevelForTests(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setHealthLogSinkForTests(null);
    setHealthLogLevelForTests(null);
    resetMemoryStoreForTests();
  });

  it("returns 200 JSON with readiness status, timestamp, uptime, runtime, and in-memory store metadata", async () => {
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
        maxRooms: 250,
      },
    });
  });

  it("reflects active in-memory rooms without leaking room codes, tokens, or PII", async () => {
    const openRes = await handleRoomRequest(
      new Request("http://localhost:8080/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "host_open",
          code: "SECRET9",
          hostToken: "super-secret-host-token-value",
        }),
      }),
    );
    expect(openRes.status).toBe(200);

    const res = handleHealthRequest(
      new Request("http://localhost:8080/api/health", { method: "GET" }),
    );
    expect(res.status).toBe(200);
    const rawText = await res.text();
    const body = JSON.parse(rawText) as HealthResponseBody;

    expect(body.store.type).toBe("memory");
    expect(body.store.activeRooms).toBe(1);
    expect(rawText).not.toContain("SECRET9");
    expect(rawText).not.toContain("super-secret-host-token-value");
    expect(rawText.toLowerCase()).not.toContain("netlify");
    expect(rawText.toLowerCase()).not.toContain("blobs");
  });

  it("supports HEAD requests with matching headers and an empty body", async () => {
    const req = new Request("http://localhost:8080/api/health", { method: "HEAD" });
    const res = handleHealthRequest(req);

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.text()).toBe("");
  });

  it("rejects unsupported HTTP methods with 405 Method Not Allowed", async () => {
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const res = handleHealthRequest(new Request("http://localhost:8080/api/health", { method }));
      expect(res.status).toBe(405);
      expect(res.headers.get("Allow")).toBe("GET, HEAD");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
      const body = (await res.json()) as { ok: boolean; error: string };
      expect(body).toEqual({ ok: false, error: "METHOD_NOT_ALLOWED" });
    }
  });

  it("returns 503 degraded when store reports not ready", async () => {
    const res = handleHealthRequest(
      new Request("http://localhost:8080/api/health", { method: "GET" }),
      {
        getStoreMetadata: () => ({
          type: "memory",
          ready: false,
          activeRooms: 0,
          maxRooms: 250,
        }),
      },
    );

    expect(res.status).toBe(503);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = (await res.json()) as HealthResponseBody;
    expect(body.ok).toBe(false);
    expect(body.status).toBe("degraded");
    expect(body.store.ready).toBe(false);
  });

  it("sets X-Request-Id and emits structured JSON logs to stdout for 200 (INFO), 405 (WARNING), and 503 (ERROR) without console.warn/console.error", () => {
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

    const degradedRes = handleHealthRequest(
      new Request("http://localhost:8080/api/health", {
        method: "GET",
        headers: { "x-request-id": "req-health-503" },
      }),
      {
        getStoreMetadata: () => ({
          type: "memory",
          ready: false,
          activeRooms: 0,
          maxRooms: 250,
        }),
      },
    );
    expect(degradedRes.status).toBe(503);
    expect(degradedRes.headers.get("X-Request-Id")).toBe("req-health-503");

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
      event: "health.check",
      level: "error",
      severity: "ERROR",
      status: 503,
      ok: false,
      errorCode: "SERVICE_UNAVAILABLE",
      requestId: "req-health-503",
    });
    expect(errorLog.message).toBe("health.check GET 503 degraded");
  });
});

describe("server/index HTTP routing for /api/health and unknown /api/* routes", () => {
  let server: Server | null = null;
  let baseUrl = "";

  beforeEach(async () => {
    resetMemoryStoreForTests();
    setHealthLogSinkForTests(null);
    setHealthLogLevelForTests(null);
    setServerLogSinkForTests(null);
    setServerLogLevelForTests(null);
    const started = await startTestServer();
    server = started.server;
    baseUrl = started.baseUrl;
  });

  afterEach(async () => {
    setHealthLogSinkForTests(null);
    setHealthLogLevelForTests(null);
    setServerLogSinkForTests(null);
    setServerLogLevelForTests(null);
    await stopTestServer(server);
    server = null;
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
    expect(healthLogs[0]?.requestId).toBe(getRes.headers.get("x-request-id"));
    expect(healthLogs[0]?.severity).toBe("INFO");
    expect(healthLogs[1]?.requestId).toBe(headRes.headers.get("x-request-id"));
  });

  it("returns 405 JSON for POST /api/health", async () => {
    const res = await fetch(`${baseUrl}/api/health`, { method: "POST" });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, HEAD");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ ok: false, error: "METHOD_NOT_ALLOWED" });
  });

  it("returns clean JSON 404 for unknown /api/* routes instead of SPA HTML fallback", async () => {
    for (const path of ["/api/unknown", "/api/health/extra", "/api"]) {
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
});
