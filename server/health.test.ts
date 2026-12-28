// @vitest-environment node
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import handleHealthRequest, { type HealthResponseBody } from "./health.js";
import { createAppServer } from "./index.js";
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
  });

  afterEach(() => {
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
});

describe("server/index HTTP routing for /api/health and unknown /api/* routes", () => {
  let server: Server | null = null;
  let baseUrl = "";

  beforeEach(async () => {
    resetMemoryStoreForTests();
    const started = await startTestServer();
    server = started.server;
    baseUrl = started.baseUrl;
  });

  afterEach(async () => {
    await stopTestServer(server);
    server = null;
    resetMemoryStoreForTests();
  });

  it("serves GET and HEAD /api/health with security headers and Cache-Control: no-store", async () => {
    const getRes = await fetch(`${baseUrl}/api/health`);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("cache-control")).toBe("no-store");
    expect(getRes.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(getRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(getRes.headers.get("x-frame-options")).toBe("DENY");

    const body = (await getRes.json()) as HealthResponseBody;
    expect(body.ok).toBe(true);
    expect(body.status).toBe("ok");
    expect(body.store.type).toBe("memory");
    expect(body.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(Number.isNaN(Date.parse(body.timestamp))).toBe(false);

    const headRes = await fetch(`${baseUrl}/api/health`, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("cache-control")).toBe("no-store");
    expect(await headRes.text()).toBe("");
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
