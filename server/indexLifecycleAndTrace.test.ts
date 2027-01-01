// @vitest-environment node
import { EventEmitter } from "node:events";
import { rmSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import type { Server } from "node:http";
import { join } from "node:path";
import { brotliCompressSync, gzipSync, constants as zlibConstants } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFixtureDist,
  requestRaw,
  startTestServer,
  stopTestServer,
} from "../tests/helpers/serverIndexTestHelpers.js";
import {
  type HealthLogRecord,
  setHealthLogLevelForTests,
  setHealthLogSinkForTests,
} from "./health.js";
import {
  BROTLI_QUALITY,
  compressBuffer,
  DYNAMIC_BROTLI_QUALITY,
  DYNAMIC_GZIP_LEVEL,
  GZIP_LEVEL,
  logServerStartup,
  registerServerLifecycle,
  type ServerLogRecord,
  StaticAssetCache,
  setServerLogLevelForTests,
  setServerLogSinkForTests,
} from "./index.js";
import {
  type RelayLogRecord,
  setRelayLogLevelForTests,
  setRelayLogSinkForTests,
} from "./relayLogger.js";
import { resetMemoryStoreForTests, setStoreForTests } from "./room.js";
import { createRedisRelayStore, type RedisClientLike } from "./store.js";

describe("Cloud Trace correlation, graceful shutdown, readiness, and static error logging", () => {
  const savedProject = process.env["GOOGLE_CLOUD_PROJECT"];
  let activeServer: Server | null = null;
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    if (savedProject === undefined) {
      delete process.env["GOOGLE_CLOUD_PROJECT"];
    } else {
      process.env["GOOGLE_CLOUD_PROJECT"] = savedProject;
    }
    setServerLogSinkForTests(null);
    setServerLogLevelForTests(null);
    setHealthLogSinkForTests(null);
    setHealthLogLevelForTests(null);
    setRelayLogSinkForTests(null);
    setRelayLogLevelForTests(null);
    resetMemoryStoreForTests();
    if (activeServer?.listening) {
      await stopTestServer(activeServer);
    }
    activeServer = null;
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("propagates X-Cloud-Trace-Context from HTTP request entry into downstream structured logs", async () => {
    process.env["GOOGLE_CLOUD_PROJECT"] = "famous-continuum-5c43l";
    const distDir = createFixtureDist();
    tempDirs.push(distDir);

    const healthRecords: HealthLogRecord[] = [];
    const serverRecords: ServerLogRecord[] = [];
    const relayRecords: RelayLogRecord[] = [];
    setHealthLogSinkForTests((_line, rec) => healthRecords.push(rec));
    setServerLogSinkForTests((_line, rec) => serverRecords.push(rec));
    setRelayLogSinkForTests((_line, rec) => relayRecords.push(rec));

    const started = await startTestServer({ distDir });
    activeServer = started.server;

    const traceHeader = "105445aa7843bc8bf206b12000100000/123456789;o=1";
    const expectedTraceFields = {
      "logging.googleapis.com/trace":
        "projects/famous-continuum-5c43l/traces/105445aa7843bc8bf206b12000100000",
      "logging.googleapis.com/spanId": "123456789",
      "logging.googleapis.com/trace_sampled": true,
    };

    const healthRes = await fetch(`${started.baseUrl}/api/health`, {
      headers: { "X-Cloud-Trace-Context": traceHeader },
    });
    expect(healthRes.status).toBe(200);
    expect(healthRecords[0]).toMatchObject({
      event: "health.check",
      ...expectedTraceFields,
    });

    const notFoundRes = await fetch(`${started.baseUrl}/api/does-not-exist`, {
      headers: { "X-Cloud-Trace-Context": traceHeader },
    });
    expect(notFoundRes.status).toBe(404);
    expect(serverRecords[0]).toMatchObject({
      event: "server.request",
      ...expectedTraceFields,
    });

    const roomRes = await fetch(`${started.baseUrl}/api/room`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Cloud-Trace-Context": traceHeader,
      },
      body: JSON.stringify({ action: "host_open", code: "TRAC1", hostToken: "tok-trace-1" }),
    });
    expect(roomRes.status).toBe(200);
    expect(relayRecords[0]).toMatchObject({
      event: "relay.request",
      ...expectedTraceFields,
    });

    // Malformed header does not emit trace fields and never fails the request
    const malformedRes = await fetch(`${started.baseUrl}/api/health`, {
      headers: { "X-Cloud-Trace-Context": "bad-trace/invalid;o=9" },
    });
    expect(malformedRes.status).toBe(200);
    expect(
      (healthRecords[1] as unknown as Record<string, unknown>)["logging.googleapis.com/trace"],
    ).toBeUndefined();
  });

  it("emits a structured startup log record via serverLogger", () => {
    const serverRecords: ServerLogRecord[] = [];
    setServerLogSinkForTests((_line, rec) => serverRecords.push(rec));

    logServerStartup(8080, "0.0.0.0");

    expect(serverRecords).toHaveLength(1);
    expect(serverRecords[0]).toMatchObject({
      event: "server.startup",
      level: "info",
      severity: "INFO",
      ok: true,
      host: "0.0.0.0",
      port: 8080,
      message: "server.startup listening on http://0.0.0.0:8080",
    });
  });

  it("emits a structured startup warning in in-memory mode, an error when external store is required, and no warning when Redis is configured", () => {
    const savedRequireExternal = process.env["RELAY_REQUIRE_EXTERNAL_STORE"];
    const savedStoreUrl = process.env["RELAY_STORE_URL"];
    const savedRedisUrl = process.env["REDIS_URL"];
    delete process.env["RELAY_REQUIRE_EXTERNAL_STORE"];
    delete process.env["RELAY_STORE_URL"];
    delete process.env["REDIS_URL"];

    try {
      const relayRecords: RelayLogRecord[] = [];
      setRelayLogSinkForTests((_line, rec) => relayRecords.push(rec));
      setServerLogSinkForTests(() => {});

      logServerStartup(8080, "127.0.0.1");
      const warnRecord = relayRecords.find(
        (rec) => rec.event === "relay.diagnostic" && rec.scope === "server.startup.store",
      );
      expect(warnRecord).toMatchObject({
        event: "relay.diagnostic",
        scope: "server.startup.store",
        level: "warn",
        severity: "WARNING",
        metadata: {
          subsystem: "relay_store",
          reason: "in_memory_store_active",
        },
      });

      relayRecords.length = 0;
      process.env["RELAY_REQUIRE_EXTERNAL_STORE"] = "1";
      logServerStartup(8080, "127.0.0.1");
      const errRecord = relayRecords.find(
        (rec) => rec.event === "relay.diagnostic" && rec.scope === "server.startup.store",
      );
      expect(errRecord).toMatchObject({
        event: "relay.diagnostic",
        scope: "server.startup.store",
        level: "error",
        severity: "ERROR",
        metadata: {
          subsystem: "relay_store",
          reason: "external_store_required_missing",
        },
      });

      relayRecords.length = 0;
      process.env["RELAY_STORE_URL"] = "redis://127.0.0.1:6379";
      logServerStartup(8080, "127.0.0.1");
      const redisRecord = relayRecords.find(
        (rec) => rec.event === "relay.diagnostic" && rec.scope === "server.startup.store",
      );
      expect(redisRecord).toBeUndefined();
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

  it("handles SIGTERM and SIGINT by flipping draining state, returning 503 on /api/ready, emitting structured shutdown logs, and closing cleanly", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);

    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      const serverRecords: ServerLogRecord[] = [];
      setServerLogSinkForTests((_line, rec) => serverRecords.push(rec));

      let draining = false;
      const started = await startTestServer({
        distDir,
        isDraining: () => draining,
      });
      activeServer = started.server;

      const fakeProcess = new EventEmitter();
      const exitSpy = vi.fn();
      const lifecycle = registerServerLifecycle(started.server, {
        processTarget: fakeProcess,
        shutdownTimeoutMs: 2000,
        exit: exitSpy,
        onDrainingChange: (next) => {
          draining = next;
        },
      });

      try {
        expect(lifecycle.isDraining()).toBe(false);
        const beforeReady = await fetch(`${started.baseUrl}/api/ready`);
        expect(beforeReady.status).toBe(200);

        // Emit signal -> immediately marks draining and begins clean shutdown
        fakeProcess.emit(signal);
        expect(lifecycle.isDraining()).toBe(true);
        expect(draining).toBe(true);

        await vi.waitFor(() => {
          expect(exitSpy).toHaveBeenCalledWith(0);
        });
        expect(started.server.listening).toBe(false);
        expect(
          serverRecords.some(
            (r) =>
              r.event === "server.shutdown" &&
              r.level === "info" &&
              "signal" in r &&
              r.signal === signal &&
              r.draining === true,
          ),
        ).toBe(true);
      } finally {
        lifecycle.dispose();
        if (started.server.listening) {
          await stopTestServer(started.server);
        }
        activeServer = null;
      }
    }
  });

  it("closes the Redis relay store cleanly during SIGTERM and SIGINT shutdown", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);

    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      const quitSpy = vi.fn(async () => "OK");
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
          return "PONG";
        },
        quit: quitSpy,
        disconnect() {},
      };
      const redisStore = createRedisRelayStore("redis://127.0.0.1:6379", {
        client: mockRedisClient,
      });
      setStoreForTests(redisStore);

      const started = await startTestServer({ distDir });
      activeServer = started.server;

      const fakeProcess = new EventEmitter();
      const exitSpy = vi.fn();
      const lifecycle = registerServerLifecycle(started.server, {
        processTarget: fakeProcess,
        shutdownTimeoutMs: 2000,
        exit: exitSpy,
      });

      try {
        fakeProcess.emit(signal);
        await vi.waitFor(() => {
          expect(exitSpy).toHaveBeenCalledWith(0);
        });
        expect(quitSpy).toHaveBeenCalledTimes(1);
      } finally {
        lifecycle.dispose();
        if (started.server.listening) {
          await stopTestServer(started.server);
        }
        activeServer = null;
        resetMemoryStoreForTests();
      }
    }
  });

  it("returns 503 on /api/ready when draining or when dist/index.html is unreadable while keeping /api/health at 200", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);

    let draining = false;
    let indexReadable = true;
    const started = await startTestServer({
      distDir,
      isDraining: () => draining,
      checkIndexHtmlReadable: async () => indexReadable,
    });
    activeServer = started.server;

    expect((await fetch(`${started.baseUrl}/api/ready`)).status).toBe(200);
    expect((await fetch(`${started.baseUrl}/api/health`)).status).toBe(200);

    draining = true;
    expect((await fetch(`${started.baseUrl}/api/ready`)).status).toBe(503);
    expect((await fetch(`${started.baseUrl}/api/health`)).status).toBe(200);

    draining = false;
    indexReadable = false;
    expect((await fetch(`${started.baseUrl}/api/ready`)).status).toBe(503);
    expect((await fetch(`${started.baseUrl}/api/health`)).status).toBe(200);

    indexReadable = true;
    expect((await fetch(`${started.baseUrl}/api/ready`)).status).toBe(200);
  });

  it("emits structured error logs on server.on('error'), uncaughtException, and unhandledRejection", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);

    const cases = [
      {
        trigger: (srv: Server, _proc: EventEmitter) =>
          srv.emit("error", new Error("listen EADDRINUSE: address already in use")),
        expectedEvent: "server.error",
      },
      {
        trigger: (_srv: Server, proc: EventEmitter) =>
          proc.emit("uncaughtException", new Error("boom uncaught")),
        expectedEvent: "server.uncaught_exception",
      },
      {
        trigger: (_srv: Server, proc: EventEmitter) =>
          proc.emit("unhandledRejection", new Error("boom rejection")),
        expectedEvent: "server.unhandled_rejection",
      },
    ] as const;

    for (const testCase of cases) {
      const serverRecords: ServerLogRecord[] = [];
      setServerLogSinkForTests((_line, rec) => serverRecords.push(rec));

      const started = await startTestServer({ distDir });
      activeServer = started.server;
      const fakeProcess = new EventEmitter();
      const exitSpy = vi.fn();
      const lifecycle = registerServerLifecycle(started.server, {
        processTarget: fakeProcess,
        shutdownTimeoutMs: 2000,
        exit: exitSpy,
      });

      try {
        testCase.trigger(started.server, fakeProcess);
        expect(lifecycle.isDraining()).toBe(true);
        await vi.waitFor(() => {
          expect(exitSpy).toHaveBeenCalledWith(1);
        });
        expect(
          serverRecords.some(
            (r) =>
              r.event === testCase.expectedEvent && r.level === "error" && r.severity === "ERROR",
          ),
        ).toBe(true);
      } finally {
        lifecycle.dispose();
        if (started.server.listening) {
          await stopTestServer(started.server);
        }
        activeServer = null;
      }
    }
  });

  it("forces exit after bounded shutdown timeout if server.close does not finish in time", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);
    const serverRecords: ServerLogRecord[] = [];
    setServerLogSinkForTests((_line, rec) => serverRecords.push(rec));

    const started = await startTestServer({ distDir });
    activeServer = started.server;
    const realClose = started.server.close.bind(started.server);
    vi.spyOn(started.server, "close").mockImplementation(() => started.server);
    const closeAllSpy = vi.fn();
    started.server.closeAllConnections = closeAllSpy;

    const fakeProcess = new EventEmitter();
    const exitSpy = vi.fn();
    const lifecycle = registerServerLifecycle(started.server, {
      processTarget: fakeProcess,
      shutdownTimeoutMs: 25,
      exit: exitSpy,
    });

    try {
      fakeProcess.emit("SIGTERM");
      await vi.waitFor(() => {
        expect(exitSpy).toHaveBeenCalledWith(1);
      });
      expect(closeAllSpy).toHaveBeenCalledTimes(1);
      expect(
        serverRecords.some(
          (r) =>
            r.event === "server.shutdown" &&
            r.level === "warn" &&
            "timedOut" in r &&
            r.timedOut === true,
        ),
      ).toBe(true);
    } finally {
      lifecycle.dispose();
      await new Promise<void>((resolveClose) => realClose(() => resolveClose()));
      activeServer = null;
    }
  });

  it("falls through on statFn ENOENT to SPA fallback or 404, while readFile and compression failures in serveFile emit server.error and return HTTP 500", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);
    const serverRecords: ServerLogRecord[] = [];
    setServerLogSinkForTests((_line, rec) => serverRecords.push(rec));

    const staticCache = new StaticAssetCache(1024 * 1024);
    const assetPath = join(distDir, "assets", "app-abc123.js");
    let failReadFile = false;

    const started = await startTestServer({
      distDir,
      staticCache,
      fsOps: {
        stat,
        readFile: async (filePath) => {
          if (failReadFile && filePath === assetPath) {
            const err = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
            throw err;
          }
          return readFile(filePath);
        },
      },
    });
    activeServer = started.server;

    // 1. statFn ENOENT on SPA route falls through to index.html without server.error
    const spaRes = await fetch(`${started.baseUrl}/room/PLAY1`);
    expect(spaRes.status).toBe(200);
    expect(await spaRes.text()).toContain("Namesis SPA");

    // 2. statFn ENOENT on non-SPA asset path returns 404 without server.error
    const missingAssetRes = await fetch(`${started.baseUrl}/assets/missing-chunk.js`);
    expect(missingAssetRes.status).toBe(404);
    expect(serverRecords).toHaveLength(0);

    // 3. readFile failure inside serveFile emits server.error and returns HTTP 500
    failReadFile = true;
    const readErrRes = await fetch(`${started.baseUrl}/assets/app-abc123.js`, {
      headers: { "Accept-Encoding": "identity" },
    });
    expect(readErrRes.status).toBe(500);
    expect(readErrRes.headers.get("etag")).toBeNull();
    expect(readErrRes.headers.get("last-modified")).toBeNull();
    expect(await readErrRes.json()).toEqual({ ok: false, error: "INTERNAL_SERVER_ERROR" });
    expect(serverRecords).toHaveLength(1);
    expect(serverRecords[0]).toMatchObject({
      event: "server.error",
      level: "error",
      severity: "ERROR",
      status: 500,
      path: "/assets/app-abc123.js",
      errorCode: "INTERNAL_SERVER_ERROR",
    });

    // 4. Compression failure inside serveFile emits server.error and returns HTTP 500
    failReadFile = false;
    const compressSpy = vi
      .spyOn(staticCache, "getCompressedVariant")
      .mockRejectedValueOnce(new Error("brotli compression fault"));
    const compressErrRes = await fetch(`${started.baseUrl}/assets/app-abc123.js`, {
      headers: { "Accept-Encoding": "br, gzip" },
    });
    expect(compressSpy).toHaveBeenCalledTimes(1);
    expect(compressErrRes.status).toBe(500);
    expect(compressErrRes.headers.get("content-encoding")).toBeNull();
    expect(await compressErrRes.json()).toEqual({ ok: false, error: "INTERNAL_SERVER_ERROR" });
    expect(serverRecords).toHaveLength(2);
    expect(serverRecords[1]).toMatchObject({
      event: "server.error",
      level: "error",
      severity: "ERROR",
      status: 500,
      path: "/assets/app-abc123.js",
      errorMessage: "brotli compression fault",
    });
  });

  it("handles /api/room directly via Buffer without allocating Web Request, Headers, or Response objects", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);
    const started = await startTestServer({ distDir });
    activeServer = started.server;

    const requestCtorSpy = vi.spyOn(globalThis, "Request");
    const headersCtorSpy = vi.spyOn(globalThis, "Headers");
    const responseCtorSpy = vi.spyOn(globalThis, "Response");

    const openRes = await requestRaw(started.port, "/api/room", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Request-Id": "req-direct-1",
      },
      body: JSON.stringify({
        action: "host_open",
        code: "DIR01",
        hostToken: "host-token-direct",
      }),
    });
    expect(openRes.status).toBe(200);
    expect(openRes.headers["x-request-id"]).toBe("req-direct-1");
    expect(openRes.headers["cache-control"]).toBe("no-store");
    expect(openRes.headers["vary"]).toBe("Accept-Encoding");
    expect(openRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(JSON.parse(openRes.body.toString("utf8"))).toEqual({ ok: true });

    const joinRes = await requestRaw(started.port, "/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "client_send",
        code: "DIR01",
        senderId: "sender-direct",
        payload: { type: "JOIN", playerId: "player-direct", nickname: "Direct" },
      }),
    });
    expect(joinRes.status).toBe(200);
    const { clientToken } = JSON.parse(joinRes.body.toString("utf8")) as { clientToken: string };

    const pollRes = await requestRaw(started.port, "/api/room", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept-Encoding": "br, gzip",
      },
      body: JSON.stringify({
        action: "client_poll",
        code: "DIR01",
        senderId: "sender-direct",
        clientToken,
      }),
    });
    expect(pollRes.status).toBe(200);
    expect(JSON.parse(pollRes.body.toString("utf8"))).toMatchObject({ ok: true });

    expect(requestCtorSpy).not.toHaveBeenCalled();
    expect(headersCtorSpy).not.toHaveBeenCalled();
    expect(responseCtorSpy).not.toHaveBeenCalled();
  });

  it("uses fast dynamic compression (br q=2, gzip l=1) for /api/room while keeping static compression (br q=6, gzip l=6) for StaticAssetCache", async () => {
    expect(BROTLI_QUALITY).toBe(6);
    expect(GZIP_LEVEL).toBe(6);
    expect(DYNAMIC_BROTLI_QUALITY).toBe(2);
    expect(DYNAMIC_GZIP_LEVEL).toBe(1);

    const samplePayload = Buffer.from(
      JSON.stringify({
        ok: true,
        players: Array.from({ length: 16 }, (_, i) => ({
          id: `player-${i}`,
          nickname: `Player_${i}`,
          score: i * 100,
          history: Array.from({ length: 6 }, (__, r) => ({
            round: r + 1,
            name: `Name_${i}_${r}`,
            points: 100 + r,
          })),
        })),
      }),
      "utf8",
    );

    const expectedStaticBr = brotliCompressSync(samplePayload, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: samplePayload.byteLength,
      },
    });
    const expectedDynamicBr = brotliCompressSync(samplePayload, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: DYNAMIC_BROTLI_QUALITY,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: samplePayload.byteLength,
      },
    });
    const expectedStaticGzip = gzipSync(samplePayload, { level: GZIP_LEVEL });
    const expectedDynamicGzip = gzipSync(samplePayload, { level: DYNAMIC_GZIP_LEVEL });

    expect((await compressBuffer(samplePayload, "br", "static")).equals(expectedStaticBr)).toBe(
      true,
    );
    expect((await compressBuffer(samplePayload, "br", "dynamic")).equals(expectedDynamicBr)).toBe(
      true,
    );
    expect((await compressBuffer(samplePayload, "gzip", "static")).equals(expectedStaticGzip)).toBe(
      true,
    );
    expect(
      (await compressBuffer(samplePayload, "gzip", "dynamic")).equals(expectedDynamicGzip),
    ).toBe(true);

    // Verify StaticAssetCache uses static quality (q=6 / l=6)
    const cache = new StaticAssetCache(1024 * 1024);
    const entry = cache.set("/static/test.json", samplePayload, true);
    const cachedBr = await cache.getCompressedVariant("/static/test.json", entry, "br");
    const cachedGzip = await cache.getCompressedVariant("/static/test.json", entry, "gzip");
    expect(cachedBr?.equals(expectedStaticBr)).toBe(true);
    expect(cachedGzip?.equals(expectedStaticGzip)).toBe(true);

    // Verify /api/room HTTP responses use dynamic quality (q=2 / l=1)
    const distDir = createFixtureDist();
    tempDirs.push(distDir);
    const started = await startTestServer({ distDir });
    activeServer = started.server;

    await requestRaw(started.port, "/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "host_open", code: "DYN01", hostToken: "host-dyn" }),
    });
    const joinRes = await requestRaw(started.port, "/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "client_send",
        code: "DYN01",
        senderId: "sender-dyn",
        payload: { type: "JOIN", playerId: "player-dyn", nickname: "Dyn" },
      }),
    });
    const { clientToken } = JSON.parse(joinRes.body.toString("utf8")) as { clientToken: string };

    const players = Array.from({ length: 12 }, (_, idx) => ({
      id: `player-${idx + 1}`,
      nickname: `Player ${idx + 1}`,
      score: idx * 100,
      history: Array.from({ length: 6 }, (__, r) => ({
        round: r + 1,
        name: `RareName_${idx}_${r}`,
        points: 120 + r,
      })),
    }));
    await requestRaw(started.port, "/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "host_broadcast",
        code: "DYN01",
        hostToken: "host-dyn",
        serverNow: 5000,
        baseRoom: { code: "DYN01", version: 1, phase: "results", round: 6, players },
        playerCurrentSubmissions: {},
        senderToPlayerId: { "sender-dyn": "player-1" },
      }),
    });

    const pollBody = JSON.stringify({
      action: "client_poll",
      code: "DYN01",
      senderId: "sender-dyn",
      clientToken,
    });

    const rawPoll = await requestRaw(started.port, "/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: pollBody,
    });
    const brPoll = await requestRaw(started.port, "/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept-Encoding": "br" },
      body: pollBody,
    });
    const gzPoll = await requestRaw(started.port, "/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept-Encoding": "gzip" },
      body: pollBody,
    });

    const expectedPollBr = brotliCompressSync(rawPoll.body, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: DYNAMIC_BROTLI_QUALITY,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: rawPoll.body.byteLength,
      },
    });
    const expectedPollGz = gzipSync(rawPoll.body, { level: DYNAMIC_GZIP_LEVEL });

    expect(brPoll.headers["content-encoding"]).toBe("br");
    expect(brPoll.body.equals(expectedPollBr)).toBe(true);
    expect(gzPoll.headers["content-encoding"]).toBe("gzip");
    expect(gzPoll.body.equals(expectedPollGz)).toBe(true);
  });
});
