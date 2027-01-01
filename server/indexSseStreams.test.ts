// @vitest-environment node
import { EventEmitter } from "node:events";
import { rmSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFixtureDist,
  EXPECTED_PERMISSIONS_POLICY,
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
  createAppServer,
  isCompressibleContentType,
  registerServerLifecycle,
  type ServerLogRecord,
  type SseRouteHandler,
  type SseStreamContext,
  SseStreamRegistry,
  setServerLogLevelForTests,
  setServerLogSinkForTests,
} from "./index.js";
import { setRelayLogLevelForTests, setRelayLogSinkForTests } from "./relayLogger.js";
import { resetMemoryStoreForTests } from "./room.js";

describe("SSE streaming, keepalives, stream caps, and graceful shutdown", () => {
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

  it("excludes text/event-stream from isCompressibleContentType while preserving other compressible types", () => {
    expect(isCompressibleContentType("text/event-stream")).toBe(false);
    expect(isCompressibleContentType("text/event-stream; charset=utf-8")).toBe(false);
    expect(isCompressibleContentType("TEXT/EVENT-STREAM; charset=UTF-8")).toBe(false);
    expect(isCompressibleContentType(null)).toBe(false);
    expect(isCompressibleContentType("application/json")).toBe(true);
    expect(isCompressibleContentType("application/json; charset=utf-8")).toBe(true);
    expect(isCompressibleContentType("text/html; charset=utf-8")).toBe(true);
    expect(isCompressibleContentType("text/plain")).toBe(true);
    expect(isCompressibleContentType("image/png")).toBe(false);
  });

  it("streams two sequential SSE writes incrementally before res.end() with no Content-Encoding or Content-Length", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);

    let activeStream: SseStreamContext | null = null;
    let firstChunkSent = false;
    let resolveStreamReady!: () => void;
    const streamReady = new Promise<void>((r) => {
      resolveStreamReady = r;
    });

    const sseHandler: SseRouteHandler = (stream) => {
      activeStream = stream;
      expect(stream.req.socket.timeout).toBe(0);
      stream.sendEvent("room_update", { version: 1, step: "first" }, { id: "1" });
      firstChunkSent = true;
      resolveStreamReady();
    };

    const registry = new SseStreamRegistry({ keepaliveIntervalMs: 0 });
    const started = await startTestServer({
      distDir,
      sseStreamRegistry: registry,
      sseRoutes: {
        "/api/room/events": sseHandler,
      },
    });
    activeServer = started.server;

    await new Promise<void>((resolveTest, rejectTest) => {
      const req = httpRequest(
        {
          hostname: "127.0.0.1",
          port: started.port,
          path: "/api/room/events?code=ABC12&token=secret-token-123",
          method: "GET",
          headers: {
            "Accept-Encoding": "br, gzip",
            "X-Request-Id": "sse-req-1",
          },
        },
        (res) => {
          try {
            expect(res.statusCode).toBe(200);
            expect(res.headers["content-type"]).toBe("text/event-stream");
            expect(res.headers["cache-control"]).toBe("no-cache, no-transform");
            expect(res.headers["connection"]).toBe("keep-alive");
            expect(res.headers["x-accel-buffering"]).toBe("no");
            expect(res.headers["x-request-id"]).toBe("sse-req-1");
            expect(res.headers["x-content-type-options"]).toBe("nosniff");
            expect(res.headers["x-frame-options"]).toBe("DENY");
            expect(res.headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
            expect(res.headers["permissions-policy"]).toBe(EXPECTED_PERMISSIONS_POLICY);
            expect(res.headers["content-encoding"]).toBeUndefined();
            expect(res.headers["content-length"]).toBeUndefined();
          } catch (err) {
            req.destroy();
            rejectTest(err);
            return;
          }

          let received = "";
          let sawFirstBeforeEnd = false;
          let sawSecondBeforeEnd = false;
          let ended = false;

          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            received += chunk;
            if (!sawFirstBeforeEnd && received.includes('"step":"first"')) {
              sawFirstBeforeEnd = true;
              expect(ended).toBe(false);
              expect(firstChunkSent).toBe(true);
              expect(activeStream?.isClosed()).toBe(false);
              expect(registry.activeCount).toBe(1);
              // Write second event while stream is still open (before res.end)
              activeStream?.sendEvent("room_update", { version: 2, step: "second" }, { id: "2" });
            } else if (
              sawFirstBeforeEnd &&
              !sawSecondBeforeEnd &&
              received.includes('"step":"second"')
            ) {
              sawSecondBeforeEnd = true;
              expect(ended).toBe(false);
              activeStream?.close();
            }
          });

          res.on("end", () => {
            ended = true;
            try {
              expect(sawFirstBeforeEnd).toBe(true);
              expect(sawSecondBeforeEnd).toBe(true);
              expect(received).toContain("event: room_update\nid: 1\ndata: ");
              expect(received).toContain("event: room_update\nid: 2\ndata: ");
              resolveTest();
            } catch (err) {
              rejectTest(err);
            }
          });

          res.on("error", rejectTest);
        },
      );

      req.on("error", rejectTest);
      req.end();
    });

    await streamReady;
    await vi.waitFor(() => {
      expect(registry.activeCount).toBe(0);
    });
  });

  it("sends keepalive comments, enforces per-IP and global stream caps, rejects when draining, and scrubs SSE logs", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);
    const serverRecords: ServerLogRecord[] = [];
    setServerLogSinkForTests((_line, rec) => serverRecords.push(rec));

    let draining = false;
    const registry = new SseStreamRegistry({
      maxGlobalStreams: 2,
      maxPerIpStreams: 1,
      keepaliveIntervalMs: 30,
    });

    const started = await startTestServer({
      distDir,
      isDraining: () => draining,
      sseStreamRegistry: registry,
      sseRoutes: {
        "/api/stream": (stream) => {
          stream.sendEvent("connected", { ok: true });
        },
      },
    });
    activeServer = started.server;

    const openSseClient = (
      forwardedFor: string,
      path = "/api/stream?roomCode=SECRET1&hostToken=topsecret",
    ) =>
      new Promise<{
        req: ReturnType<typeof httpRequest>;
        status: number;
        headers: IncomingHttpHeaders;
        chunks: string[];
        waitForChunk: (predicate: (joined: string) => boolean) => Promise<string>;
      }>((resolveClient, rejectClient) => {
        const chunks: string[] = [];
        const waiters: Array<{
          predicate: (joined: string) => boolean;
          resolve: (joined: string) => void;
        }> = [];
        const req = httpRequest(
          {
            hostname: "127.0.0.1",
            port: started.port,
            path,
            method: "GET",
            headers: {
              "X-Forwarded-For": forwardedFor,
            },
          },
          (res) => {
            res.setEncoding("utf8");
            res.on("data", (chunk: string) => {
              chunks.push(chunk);
              const joined = chunks.join("");
              for (let i = waiters.length - 1; i >= 0; i -= 1) {
                const waiter = waiters[i];
                if (waiter?.predicate(joined)) {
                  waiters.splice(i, 1);
                  waiter.resolve(joined);
                }
              }
            });
            resolveClient({
              req,
              status: res.statusCode ?? 0,
              headers: res.headers,
              chunks,
              waitForChunk: (predicate) => {
                const existing = chunks.join("");
                if (predicate(existing)) {
                  return Promise.resolve(existing);
                }
                return new Promise<string>((resolveWait) => {
                  waiters.push({ predicate, resolve: resolveWait });
                });
              },
            });
          },
        );
        req.on("error", (err) => {
          // Ignore expected ECONNRESET after client.req.destroy()
          if (!req.destroyed) {
            rejectClient(err);
          }
        });
        req.end();
      });

    // 1. Non-GET method rejected with 405
    const postReject = await requestRaw(started.port, "/api/stream", { method: "POST" });
    expect(postReject.status).toBe(405);
    expect(postReject.headers["allow"]).toBe("GET");

    // 2. Open first stream from IP A and verify keepalive comment arrives
    const clientA1 = await openSseClient("203.0.113.10");
    expect(clientA1.status).toBe(200);
    const keepalivePayload = await clientA1.waitForChunk((text) =>
      text.includes(": keepalive\n\n"),
    );
    expect(keepalivePayload).toContain(": keepalive\n\n");
    expect(registry.activeCount).toBe(1);
    expect(registry.getIpStreamCount("203.0.113.10")).toBe(1);

    // 3. Second stream from same IP A exceeds per-IP cap (1) -> HTTP 429
    const perIpReject = await requestRaw(started.port, "/api/stream", {
      headers: { "X-Forwarded-For": "203.0.113.10" },
    });
    expect(perIpReject.status).toBe(429);
    expect(perIpReject.headers["retry-after"]).toBe("5");
    expect(JSON.parse(perIpReject.body.toString("utf8"))).toEqual({
      ok: false,
      error: "SSE_TOO_MANY_STREAMS",
    });

    // 4. Open second stream from IP B -> fills global cap (2)
    const clientB1 = await openSseClient("203.0.113.20");
    expect(clientB1.status).toBe(200);
    await clientB1.waitForChunk((text) => text.includes("event: connected"));
    expect(registry.activeCount).toBe(2);

    // 5. Third stream from IP C exceeds global cap (2) -> HTTP 503
    const globalReject = await requestRaw(started.port, "/api/stream", {
      headers: { "X-Forwarded-For": "203.0.113.30" },
    });
    expect(globalReject.status).toBe(503);
    expect(globalReject.headers["retry-after"]).toBe("5");
    expect(JSON.parse(globalReject.body.toString("utf8"))).toEqual({
      ok: false,
      error: "SSE_CAPACITY_EXCEEDED",
    });

    // 6. Disconnect client A1 and verify slot is cleaned up automatically
    clientA1.req.destroy();
    await vi.waitFor(() => {
      expect(registry.activeCount).toBe(1);
      expect(registry.getIpStreamCount("203.0.113.10")).toBe(0);
    });

    // 7. When draining is true, new stream is rejected with HTTP 503
    draining = true;
    const drainingReject = await requestRaw(started.port, "/api/stream", {
      headers: { "X-Forwarded-For": "203.0.113.10" },
    });
    expect(drainingReject.status).toBe(503);
    expect(drainingReject.headers["retry-after"]).toBe("2");
    expect(JSON.parse(drainingReject.body.toString("utf8"))).toEqual({
      ok: false,
      error: "SERVER_DRAINING",
    });

    // Cleanup remaining open stream
    clientB1.req.destroy();
    await vi.waitFor(() => {
      expect(registry.activeCount).toBe(0);
    });

    // 8. Verify structured SSE logs scrubbed query params, room codes, tokens, and raw IPs
    const sseLogs = serverRecords.filter((rec) => rec.event === "server.sse");
    expect(sseLogs.length).toBeGreaterThanOrEqual(2);
    const serializedLogs = JSON.stringify(sseLogs);
    expect(serializedLogs).not.toContain("SECRET1");
    expect(serializedLogs).not.toContain("topsecret");
    expect(serializedLogs).not.toContain("203.0.113.10");
    expect(serializedLogs).not.toContain("203.0.113.20");
    expect(sseLogs.every((rec) => rec.path === "/api/stream")).toBe(true);
  });

  it("broadcasts SSE reconnect event, closes all active streams, and exits with code 0 on SIGTERM before shutdown timeout", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);
    const serverRecords: ServerLogRecord[] = [];
    setServerLogSinkForTests((_line, rec) => serverRecords.push(rec));

    let draining = false;
    const registry = new SseStreamRegistry({
      keepaliveIntervalMs: 60_000,
      reconnectRetryMs: 1_200,
    });

    const started = await startTestServer({
      distDir,
      isDraining: () => draining,
      sseStreamRegistry: registry,
      sseRoutes: {
        "/api/room/stream": (stream) => {
          stream.sendEvent("ready", { status: "open" });
        },
      },
    });
    activeServer = started.server;

    const fakeProcess = new EventEmitter();
    const exitSpy = vi.fn();
    const lifecycle = registerServerLifecycle(started.server, {
      processTarget: fakeProcess,
      shutdownTimeoutMs: 5_000,
      exit: exitSpy,
      onDrainingChange: (next) => {
        draining = next;
      },
    });

    const connectClient = () =>
      new Promise<{
        received: () => string;
        closed: Promise<string>;
      }>((resolveClient, rejectClient) => {
        let buffer = "";
        let resolveClosed!: (all: string) => void;
        const closed = new Promise<string>((r) => {
          resolveClosed = r;
        });

        const req = httpRequest(
          {
            hostname: "127.0.0.1",
            port: started.port,
            path: "/api/room/stream",
            method: "GET",
          },
          (res) => {
            res.setEncoding("utf8");
            res.on("data", (chunk: string) => {
              buffer += chunk;
              if (buffer.includes("event: ready")) {
                resolveClient({
                  received: () => buffer,
                  closed,
                });
              }
            });
            res.on("end", () => {
              resolveClosed(buffer);
            });
          },
        );
        req.on("error", rejectClient);
        req.end();
      });

    try {
      const [client1, client2] = await Promise.all([connectClient(), connectClient()]);
      expect(registry.activeCount).toBe(2);

      const startedAt = Date.now();
      fakeProcess.emit("SIGTERM");

      const [body1, body2] = await Promise.all([client1.closed, client2.closed]);
      await vi.waitFor(() => {
        expect(exitSpy).toHaveBeenCalledWith(0);
      });
      const elapsedMs = Date.now() - startedAt;

      expect(elapsedMs).toBeLessThan(2_000);
      expect(draining).toBe(true);
      expect(lifecycle.isDraining()).toBe(true);
      expect(registry.activeCount).toBe(0);

      for (const body of [body1, body2]) {
        expect(body).toContain("event: reconnect\n");
        const retryMatch = body.match(/retry: (\d+)\n/);
        expect(retryMatch).not.toBeNull();
        const retryMs = Number(retryMatch?.[1]);
        expect(retryMs).toBeGreaterThanOrEqual(1_200);
        expect(retryMs).toBeLessThanOrEqual(4_200);
        expect(body).toContain('data: {"reason":"server_shutdown"}\n\n');
      }

      expect(
        serverRecords.some(
          (r) =>
            r.event === "server.shutdown" &&
            "timedOut" in r &&
            r.timedOut === false &&
            r.exitCode === 0 &&
            r.closedStreams === 2,
        ),
      ).toBe(true);

      const shutdownCloseLogs = serverRecords.filter(
        (r) => r.event === "server.sse" && r.action === "shutdown_close",
      );
      expect(shutdownCloseLogs).toHaveLength(2);
      for (const log of shutdownCloseLogs) {
        expect(log.event === "server.sse" ? log.durationMs : undefined).toBeGreaterThanOrEqual(0);
      }
    } finally {
      lifecycle.dispose();
      activeServer = null;
    }
  });

  it("cleans up dead sockets detected during keepalive ticks idempotently with listener teardown, onClose once, metrics, and durationMs", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);
    const serverRecords: ServerLogRecord[] = [];
    setServerLogSinkForTests((_line, rec) => serverRecords.push(rec));

    let activeStream: SseStreamContext | null = null;
    const onCloseSpy = vi.fn();
    let resolveOpened!: () => void;
    const streamOpened = new Promise<void>((r) => {
      resolveOpened = r;
    });

    const registry = new SseStreamRegistry({
      maxGlobalStreams: 10,
      maxPerIpStreams: 4,
      keepaliveIntervalMs: 25,
    });

    const started = await startTestServer({
      distDir,
      sseStreamRegistry: registry,
      sseRoutes: {
        "/api/stream": (stream) => {
          activeStream = stream;
          stream.onClose(onCloseSpy);
          stream.sendEvent("connected", { ok: true });
          resolveOpened();
        },
      },
    });
    activeServer = started.server;

    let clientReq: ReturnType<typeof httpRequest> | null = null;
    try {
      clientReq = await new Promise<ReturnType<typeof httpRequest>>(
        (resolveConnected, rejectConnected) => {
          const req = httpRequest(
            {
              hostname: "127.0.0.1",
              port: started.port,
              path: "/api/stream",
              method: "GET",
              headers: { "X-Forwarded-For": "198.51.100.55" },
            },
            (res) => {
              res.setEncoding("utf8");
              res.once("data", () => {
                resolveConnected(req);
              });
            },
          );
          req.on("error", (err) => {
            if (!req.destroyed) {
              rejectConnected(err);
            }
          });
          req.end();
        },
      );

      await streamOpened;
      expect(activeStream).not.toBeNull();
      const stream = activeStream as unknown as SseStreamContext;
      expect(registry.activeCount).toBe(1);
      expect(stream.res.listenerCount("close")).toBeGreaterThanOrEqual(1);
      expect(stream.req.listenerCount("error")).toBeGreaterThanOrEqual(1);
      expect(stream.res.listenerCount("error")).toBeGreaterThanOrEqual(1);

      // Simulate a dead socket where res.destroyed becomes true without firing res.on("close")
      Object.defineProperty(stream.res, "destroyed", {
        value: true,
        configurable: true,
      });

      await vi.waitFor(() => {
        expect(registry.activeCount).toBe(0);
      });

      expect(registry.getIpStreamCount("198.51.100.55")).toBe(0);
      expect(onCloseSpy).toHaveBeenCalledTimes(1);
      expect(stream.isClosed()).toBe(true);
      expect(stream.res.listenerCount("close")).toBe(0);
      expect(stream.req.listenerCount("error")).toBe(0);
      expect(stream.res.listenerCount("error")).toBe(0);

      // Racing write, close event, handler close, and shutdown must remain strictly idempotent
      expect(stream.write("data: after-dead\n\n")).toBe(false);
      stream.res.emit("close");
      stream.close();
      expect(registry.closeAllForShutdown("SIGTERM")).toBe(0);
      expect(onCloseSpy).toHaveBeenCalledTimes(1);

      const snapshot = registry.getMetricsSnapshot();
      expect(snapshot).toEqual({
        activeStreams: 0,
        maxGlobalStreams: 10,
        maxPerIpStreams: 4,
        utilizationPercent: 0,
        openedStreams: 1,
        globalRejections: 0,
        perIpRejections: 0,
        drainingRejections: 0,
        deadSocketCleanups: 1,
      });

      const closeLogs = serverRecords.filter(
        (rec) => rec.event === "server.sse" && rec.action === "close",
      );
      expect(closeLogs).toHaveLength(1);
      expect(closeLogs[0]).toMatchObject({
        event: "server.sse",
        action: "close",
        reason: "keepalive_dead_socket",
        activeStreams: 0,
      });
      const closeLog = closeLogs[0];
      expect(
        closeLog?.event === "server.sse" ? closeLog.durationMs : undefined,
      ).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(closeLogs)).not.toContain("198.51.100.55");
    } finally {
      clientReq?.destroy();
    }
  });

  it("cleans up dead sockets detected during writeChunk when res.writableEnded is true before closed is set", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);
    const serverRecords: ServerLogRecord[] = [];
    setServerLogSinkForTests((_line, rec) => serverRecords.push(rec));

    let activeStream: SseStreamContext | null = null;
    const onCloseSpy = vi.fn();
    let resolveOpened!: () => void;
    const streamOpened = new Promise<void>((r) => {
      resolveOpened = r;
    });

    const registry = new SseStreamRegistry({
      maxGlobalStreams: 10,
      maxPerIpStreams: 4,
      keepaliveIntervalMs: 0,
    });

    const started = await startTestServer({
      distDir,
      sseStreamRegistry: registry,
      sseRoutes: {
        "/api/stream": (stream) => {
          activeStream = stream;
          stream.onClose(onCloseSpy);
          stream.sendEvent("connected", { ok: true });
          resolveOpened();
        },
      },
    });
    activeServer = started.server;

    let clientReq: ReturnType<typeof httpRequest> | null = null;
    try {
      clientReq = await new Promise<ReturnType<typeof httpRequest>>(
        (resolveConnected, rejectConnected) => {
          const req = httpRequest(
            {
              hostname: "127.0.0.1",
              port: started.port,
              path: "/api/stream",
              method: "GET",
              headers: { "X-Forwarded-For": "198.51.100.66" },
            },
            (res) => {
              res.setEncoding("utf8");
              res.once("data", () => {
                resolveConnected(req);
              });
            },
          );
          req.on("error", (err) => {
            if (!req.destroyed) {
              rejectConnected(err);
            }
          });
          req.end();
        },
      );

      await streamOpened;
      const stream = activeStream as unknown as SseStreamContext;
      expect(registry.activeCount).toBe(1);

      // Simulate ended response before closed flag is set
      Object.defineProperty(stream.res, "writableEnded", {
        value: true,
        configurable: true,
      });

      expect(stream.write("data: ping\n\n")).toBe(false);
      // Repeated write must be a no-op
      expect(stream.write("data: ping-2\n\n")).toBe(false);

      expect(registry.activeCount).toBe(0);
      expect(registry.getIpStreamCount("198.51.100.66")).toBe(0);
      expect(onCloseSpy).toHaveBeenCalledTimes(1);
      expect(stream.res.listenerCount("close")).toBe(0);
      expect(stream.req.listenerCount("error")).toBe(0);
      expect(stream.res.listenerCount("error")).toBe(0);
      expect(registry.getMetricsSnapshot().deadSocketCleanups).toBe(1);

      const closeLogs = serverRecords.filter(
        (rec) => rec.event === "server.sse" && rec.action === "close",
      );
      expect(closeLogs).toHaveLength(1);
      expect(closeLogs[0]).toMatchObject({
        event: "server.sse",
        action: "close",
        reason: "write_closed_socket",
        activeStreams: 0,
      });
      const closeLog = closeLogs[0];
      expect(
        closeLog?.event === "server.sse" ? closeLog.durationMs : undefined,
      ).toBeGreaterThanOrEqual(0);
    } finally {
      clientReq?.destroy();
    }
  });

  it("wires sseStreamRegistry telemetry into /api/health and /api/ready logs including rejection counters without exposing raw IPs", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);
    const healthLogs: HealthLogRecord[] = [];
    setHealthLogSinkForTests((_line, rec) => healthLogs.push(rec));

    let draining = false;
    const registry = new SseStreamRegistry({
      maxGlobalStreams: 2,
      maxPerIpStreams: 1,
      keepaliveIntervalMs: 0,
    });

    const started = await startTestServer({
      distDir,
      isDraining: () => draining,
      sseStreamRegistry: registry,
      sseRoutes: {
        "/api/stream": (stream) => {
          stream.sendEvent("connected", { ok: true });
        },
      },
    });
    activeServer = started.server;

    const openClient = (ip: string) =>
      new Promise<ReturnType<typeof httpRequest>>((resolveClient, rejectClient) => {
        const req = httpRequest(
          {
            hostname: "127.0.0.1",
            port: started.port,
            path: "/api/stream",
            method: "GET",
            headers: { "X-Forwarded-For": ip },
          },
          (res) => {
            res.setEncoding("utf8");
            res.once("data", () => resolveClient(req));
          },
        );
        req.on("error", (err) => {
          if (!req.destroyed) rejectClient(err);
        });
        req.end();
      });

    const client1 = await openClient("203.0.113.101");
    const client2 = await openClient("203.0.113.102");
    try {
      // Trigger global rejection (503) since global cap = 2 is full
      const globalReject = await requestRaw(started.port, "/api/stream", {
        headers: { "X-Forwarded-For": "203.0.113.103" },
      });
      expect(globalReject.status).toBe(503);

      // Free 1 slot, then trigger per-IP rejection (429) for IP 1
      client2.destroy();
      await vi.waitFor(() => {
        expect(registry.activeCount).toBe(1);
      });
      const perIpReject = await requestRaw(started.port, "/api/stream", {
        headers: { "X-Forwarded-For": "203.0.113.101" },
      });
      expect(perIpReject.status).toBe(429);

      // Probe /api/health and /api/ready while healthy
      const healthRes = await fetch(`${started.baseUrl}/api/health`);
      expect(healthRes.status).toBe(200);
      const readyRes = await fetch(`${started.baseUrl}/api/ready`);
      expect(readyRes.status).toBe(200);

      // Trigger draining rejection (503), then probe /api/health (200) and /api/ready (503)
      draining = true;
      const drainingReject = await requestRaw(started.port, "/api/stream", {
        headers: { "X-Forwarded-For": "203.0.113.104" },
      });
      expect(drainingReject.status).toBe(503);

      const healthDrainingRes = await fetch(`${started.baseUrl}/api/health`);
      expect(healthDrainingRes.status).toBe(200);
      const readyDrainingRes = await fetch(`${started.baseUrl}/api/ready`);
      expect(readyDrainingRes.status).toBe(503);

      expect(healthLogs).toHaveLength(4);
      expect(healthLogs[0]).toMatchObject({
        event: "health.check",
        status: 200,
        activeStreams: 1,
        maxGlobalStreams: 2,
        maxPerIpStreams: 1,
        streamUtilizationPercent: 50,
        sseOpenedStreams: 2,
        sseGlobalRejections: 1,
        ssePerIpRejections: 1,
        sseDrainingRejections: 0,
        sseDeadSocketCleanups: 0,
      });
      expect(healthLogs[1]).toMatchObject({
        event: "ready.check",
        status: 200,
        activeStreams: 1,
        maxGlobalStreams: 2,
        maxPerIpStreams: 1,
        streamUtilizationPercent: 50,
        sseOpenedStreams: 2,
        sseGlobalRejections: 1,
        ssePerIpRejections: 1,
        sseDrainingRejections: 0,
        sseDeadSocketCleanups: 0,
      });
      expect(healthLogs[2]).toMatchObject({
        event: "health.check",
        status: 200,
        sseDrainingRejections: 1,
      });
      expect(healthLogs[3]).toMatchObject({
        event: "ready.check",
        status: 503,
        draining: true,
        sseDrainingRejections: 1,
      });

      const serializedHealthLogs = JSON.stringify(healthLogs);
      expect(serializedHealthLogs).not.toContain("203.0.113.101");
      expect(serializedHealthLogs).not.toContain("203.0.113.102");
      expect(serializedHealthLogs).not.toContain("203.0.113.103");
      expect(serializedHealthLogs).not.toContain("203.0.113.104");
    } finally {
      client1.destroy();
      client2.destroy();
      await vi.waitFor(() => {
        expect(registry.activeCount).toBe(0);
      });
    }
  });

  it("reports exact closedStreams in server.shutdown logs for both non-listening and timed-out shutdown paths", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);
    const serverRecords: ServerLogRecord[] = [];
    setServerLogSinkForTests((_line, rec) => serverRecords.push(rec));

    // 1. Non-listening server path
    const nonListeningRegistry = new SseStreamRegistry({ keepaliveIntervalMs: 0 });
    const nonListeningServer = createAppServer({
      distDir,
      sseStreamRegistry: nonListeningRegistry,
    });
    const fakeProcess1 = new EventEmitter();
    const exitSpy1 = vi.fn();
    const lifecycle1 = registerServerLifecycle(nonListeningServer, {
      processTarget: fakeProcess1,
      exit: exitSpy1,
      sseStreamRegistry: nonListeningRegistry,
    });
    try {
      await lifecycle1.shutdown("SIGTERM", 0);
      expect(exitSpy1).toHaveBeenCalledWith(0);
      expect(
        serverRecords.some(
          (r) =>
            r.event === "server.shutdown" &&
            "timedOut" in r &&
            r.timedOut === false &&
            r.closedStreams === 0,
        ),
      ).toBe(true);
    } finally {
      lifecycle1.dispose();
    }

    // 2. Listening server timeout path with an active SSE stream
    serverRecords.length = 0;
    const timeoutRegistry = new SseStreamRegistry({ keepaliveIntervalMs: 0 });
    const started = await startTestServer({
      distDir,
      sseStreamRegistry: timeoutRegistry,
      sseRoutes: {
        "/api/stream": (stream) => {
          stream.sendEvent("ready", { ok: true });
        },
      },
    });
    activeServer = started.server;

    // Override server.close so it never invokes its callback, forcing the shutdown timeout branch
    const originalClose = started.server.close.bind(started.server);
    vi.spyOn(started.server, "close").mockImplementation(() => started.server);

    const fakeProcess2 = new EventEmitter();
    const exitSpy2 = vi.fn();
    const lifecycle2 = registerServerLifecycle(started.server, {
      processTarget: fakeProcess2,
      shutdownTimeoutMs: 40,
      exit: exitSpy2,
      sseStreamRegistry: timeoutRegistry,
    });

    let clientReq: ReturnType<typeof httpRequest> | null = null;
    try {
      clientReq = await new Promise<ReturnType<typeof httpRequest>>(
        (resolveConnected, rejectConnected) => {
          const req = httpRequest(
            {
              hostname: "127.0.0.1",
              port: started.port,
              path: "/api/stream",
              method: "GET",
            },
            (res) => {
              res.setEncoding("utf8");
              res.once("data", () => resolveConnected(req));
            },
          );
          req.on("error", (err) => {
            if (!req.destroyed) rejectConnected(err);
          });
          req.end();
        },
      );

      expect(timeoutRegistry.activeCount).toBe(1);
      await lifecycle2.shutdown("SIGTERM", 0);
      expect(exitSpy2).toHaveBeenCalledWith(1);
      expect(timeoutRegistry.activeCount).toBe(0);
      expect(
        serverRecords.some(
          (r) =>
            r.event === "server.shutdown" &&
            "timedOut" in r &&
            r.timedOut === true &&
            r.closedStreams === 1,
        ),
      ).toBe(true);
    } finally {
      clientReq?.destroy();
      lifecycle2.dispose();
      vi.restoreAllMocks();
      await new Promise<void>((resolveClose) => {
        originalClose(() => resolveClose());
      });
      activeServer = null;
    }
  });

  it("shares SseStreamRegistry caps across POST /api/room/stream and sseRoutes and reports metrics on /api/health and /api/ready", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);
    const healthRecords: HealthLogRecord[] = [];
    setHealthLogLevelForTests("info");
    setHealthLogSinkForTests((_line, rec) => healthRecords.push(rec));

    const registry = new SseStreamRegistry({
      maxGlobalStreams: 2,
      maxPerIpStreams: 1,
      keepaliveIntervalMs: 0,
    });
    const started = await startTestServer({
      distDir,
      sseStreamRegistry: registry,
      sseRoutes: {
        "/api/stream": (stream) => {
          stream.sendEvent("connected", { ok: true });
        },
      },
    });
    activeServer = started.server;

    const hostToken = "host_shared_reg_tok";
    const openRoomRes = await fetch(`${started.baseUrl}/api/room`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "host_open", code: "SHR01", hostToken }),
    });
    expect(openRoomRes.status).toBe(200);

    const joinRes = await fetch(`${started.baseUrl}/api/room`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "client_send",
        code: "SHR01",
        senderId: "s_shr1",
        payload: { type: "JOIN", playerId: "p_shr1", nickname: "Shr1" },
      }),
    });
    expect(joinRes.status).toBe(200);
    const joinData = (await joinRes.json()) as { clientToken: string };

    const hostController = new AbortController();
    let genericReq: ReturnType<typeof httpRequest> | null = null;
    try {
      // 1. Open host room stream from IP A (uses IP A's 1 slot)
      const hostRes = await fetch(`${started.baseUrl}/api/room/stream`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          "X-Forwarded-For": "203.0.113.10",
        },
        body: JSON.stringify({ role: "host", code: "SHR01", hostToken }),
        signal: hostController.signal,
      });
      expect(hostRes.status).toBe(200);
      expect(registry.activeCount).toBe(1);

      // 2. Second stream on /api/room/stream from same IP A is rejected with 429
      const perIpReject = await fetch(`${started.baseUrl}/api/room/stream`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": "203.0.113.10",
        },
        body: JSON.stringify({
          role: "client",
          code: "SHR01",
          senderId: "s_shr1",
          clientToken: joinData.clientToken,
        }),
      });
      expect(perIpReject.status).toBe(429);
      expect(perIpReject.headers.get("retry-after")).toBe("5");
      expect(await perIpReject.json()).toEqual({ ok: false, error: "SSE_TOO_MANY_STREAMS" });

      // 3. Open a generic SSE route stream from IP B -> fills global cap (2)
      genericReq = await new Promise<ReturnType<typeof httpRequest>>(
        (resolveConnected, rejectConnected) => {
          const req = httpRequest(
            {
              hostname: "127.0.0.1",
              port: started.port,
              path: "/api/stream",
              method: "GET",
              headers: { "X-Forwarded-For": "203.0.113.20" },
            },
            (res) => {
              res.setEncoding("utf8");
              res.once("data", () => resolveConnected(req));
            },
          );
          req.on("error", (err) => {
            if (!req.destroyed) rejectConnected(err);
          });
          req.end();
        },
      );
      expect(registry.activeCount).toBe(2);

      // 4. Room stream from IP C hits shared global cap -> 503 SSE_CAPACITY_EXCEEDED
      const globalReject = await fetch(`${started.baseUrl}/api/room/stream`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": "203.0.113.30",
        },
        body: JSON.stringify({
          role: "client",
          code: "SHR01",
          senderId: "s_shr1",
          clientToken: joinData.clientToken,
        }),
      });
      expect(globalReject.status).toBe(503);
      expect(globalReject.headers.get("retry-after")).toBe("5");
      expect(await globalReject.json()).toEqual({ ok: false, error: "SSE_CAPACITY_EXCEEDED" });

      // 5. Verify /api/health and /api/ready reflect combined SSE telemetry
      expect((await fetch(`${started.baseUrl}/api/health`)).status).toBe(200);
      expect((await fetch(`${started.baseUrl}/api/ready`)).status).toBe(200);
      const healthLog = healthRecords.find((r) => r.event === "health.check");
      const readyLog = healthRecords.find((r) => r.event === "ready.check");
      for (const rec of [healthLog, readyLog]) {
        expect(rec?.activeStreams).toBe(2);
        expect(rec?.sseOpenedStreams).toBe(2);
        expect(rec?.ssePerIpRejections).toBe(1);
        expect(rec?.sseGlobalRejections).toBe(1);
      }
    } finally {
      hostController.abort();
      genericReq?.destroy();
      setHealthLogSinkForTests(null);
      setHealthLogLevelForTests(null);
      await vi.waitFor(() => {
        expect(registry.activeCount).toBe(0);
      });
    }
  });

  it("emits varying per-stream jittered retry values in SseStreamRegistry.closeAllForShutdown clamped to 30s", () => {
    const randomValues = [0.0, 0.25, 0.5, 0.75, 0.99];
    let randomIdx = 0;
    vi.spyOn(Math, "random").mockImplementation(() => {
      const value = randomValues[randomIdx % randomValues.length] ?? 0.5;
      randomIdx += 1;
      return value;
    });

    const registry = new SseStreamRegistry({
      keepaliveIntervalMs: 0,
      reconnectRetryMs: 1_500,
      reconnectRetryJitterMs: 3_000,
    });
    const frames: string[] = [];

    for (let i = 0; i < 5; i += 1) {
      const stream = {
        requestId: `req-jitter-${i}`,
        ipKey: `198.51.100.${i + 1}`,
        ipHash: `hash-${i}`,
        path: "/api/room/stream",
        res: { writableEnded: false, destroyed: false, writableLength: 0 } as never,
        write: () => true,
        closeDeadSocket: () => {},
        closeForShutdown: (reconnectFrame: string) => {
          frames.push(reconnectFrame);
          registry.unregister(stream);
        },
      };
      registry.register(stream);
    }

    const closedCount = registry.closeAllForShutdown("SIGTERM");
    expect(closedCount).toBe(5);
    expect(registry.activeCount).toBe(0);

    const parsedRetries = frames.map((frame) => {
      expect(frame).toContain("event: reconnect\n");
      expect(frame).toContain('data: {"reason":"server_shutdown"}\n\n');
      const match = frame.match(/retry: (\d+)\n/);
      expect(match).not.toBeNull();
      return Number(match?.[1]);
    });

    for (const retryMs of parsedRetries) {
      expect(retryMs).toBeGreaterThanOrEqual(1_500);
      expect(retryMs).toBeLessThanOrEqual(4_500);
    }
    expect(new Set(parsedRetries).size).toBe(5);

    // High base + jitter stays clamped to 30_000ms
    const clampedRegistry = new SseStreamRegistry({
      keepaliveIntervalMs: 0,
      reconnectRetryMs: 29_000,
      reconnectRetryJitterMs: 10_000,
    });
    let clampedFrame = "";
    const clampedStream = {
      requestId: "req-clamped",
      ipKey: "198.51.100.99",
      ipHash: "hash-clamped",
      path: "/api/room/stream",
      res: { writableEnded: false, destroyed: false, writableLength: 0 } as never,
      write: () => true,
      closeDeadSocket: () => {},
      closeForShutdown: (reconnectFrame: string) => {
        clampedFrame = reconnectFrame;
        clampedRegistry.unregister(clampedStream);
      },
    };
    clampedRegistry.register(clampedStream);
    clampedRegistry.closeAllForShutdown("SIGTERM");
    const clampedRetry = Number(clampedFrame.match(/retry: (\d+)\n/)?.[1]);
    expect(clampedRetry).toBeLessThanOrEqual(30_000);
  });

  it("drains active host and client room streams on SIGTERM with event: reconnect + jittered retry frames before EOF and exact closedStreams count", async () => {
    const distDir = createFixtureDist();
    tempDirs.push(distDir);
    const serverRecords: ServerLogRecord[] = [];
    setServerLogSinkForTests((_line, rec) => serverRecords.push(rec));

    let randomCalls = 0;
    vi.spyOn(Math, "random").mockImplementation(() => {
      randomCalls += 1;
      return randomCalls === 1 ? 0.1 : 0.85;
    });

    let draining = false;
    const registry = new SseStreamRegistry({
      keepaliveIntervalMs: 60_000,
      reconnectRetryMs: 1_500,
      reconnectRetryJitterMs: 3_000,
    });

    const started = await startTestServer({
      distDir,
      isDraining: () => draining,
      sseStreamRegistry: registry,
    });
    activeServer = started.server;

    const fakeProcess = new EventEmitter();
    const exitSpy = vi.fn();
    const lifecycle = registerServerLifecycle(started.server, {
      processTarget: fakeProcess,
      shutdownTimeoutMs: 5_000,
      exit: exitSpy,
      onDrainingChange: (next) => {
        draining = next;
      },
    });

    try {
      const hostToken = "host_shutdown_tok";
      const openRes = await fetch(`${started.baseUrl}/api/room`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "host_open", code: "SHT01", hostToken }),
      });
      expect(openRes.status).toBe(200);

      const joinRes = await fetch(`${started.baseUrl}/api/room`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "client_send",
          code: "SHT01",
          senderId: "s_sht1",
          payload: { type: "JOIN", playerId: "p_sht1", nickname: "Alice" },
        }),
      });
      expect(joinRes.status).toBe(200);
      const joinData = (await joinRes.json()) as { clientToken: string };

      const openRoomStream = (payload: Record<string, unknown>, forwardedFor: string) =>
        new Promise<{ closed: Promise<string> }>((resolveStream, rejectStream) => {
          let buffer = "";
          let resolved = false;
          let resolveClosed!: (text: string) => void;
          const closed = new Promise<string>((r) => {
            resolveClosed = r;
          });
          const body = JSON.stringify(payload);
          const req = httpRequest(
            {
              hostname: "127.0.0.1",
              port: started.port,
              path: "/api/room/stream",
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Content-Length": String(Buffer.byteLength(body)),
                "X-Forwarded-For": forwardedFor,
              },
            },
            (res) => {
              res.setEncoding("utf8");
              res.on("data", (chunk: string) => {
                buffer += chunk;
                if (!resolved && buffer.includes("event: connected")) {
                  resolved = true;
                  resolveStream({ closed });
                }
              });
              res.on("end", () => resolveClosed(buffer));
            },
          );
          req.on("error", rejectStream);
          req.end(body);
        });

      const [hostStream, clientStream] = await Promise.all([
        openRoomStream({ role: "host", code: "SHT01", hostToken }, "203.0.113.41"),
        openRoomStream(
          { role: "client", code: "SHT01", senderId: "s_sht1", clientToken: joinData.clientToken },
          "203.0.113.42",
        ),
      ]);
      expect(registry.activeCount).toBe(2);

      fakeProcess.emit("SIGTERM");

      const [hostBody, clientBody] = await Promise.all([hostStream.closed, clientStream.closed]);
      await vi.waitFor(() => {
        expect(exitSpy).toHaveBeenCalledWith(0);
      });

      expect(registry.activeCount).toBe(0);
      const retries: number[] = [];
      for (const body of [hostBody, clientBody]) {
        expect(body).toContain("event: reconnect\n");
        expect(body).toContain('data: {"reason":"server_shutdown"}\n\n');
        const match = body.match(/retry: (\d+)\n/);
        expect(match).not.toBeNull();
        const retryMs = Number(match?.[1]);
        expect(retryMs).toBeGreaterThanOrEqual(1_500);
        expect(retryMs).toBeLessThanOrEqual(4_500);
        retries.push(retryMs);
      }
      expect(retries[0]).not.toBe(retries[1]);

      expect(
        serverRecords.some(
          (r) =>
            r.event === "server.shutdown" &&
            "timedOut" in r &&
            r.timedOut === false &&
            r.exitCode === 0 &&
            r.closedStreams === 2,
        ),
      ).toBe(true);
    } finally {
      lifecycle.dispose();
      activeServer = null;
    }
  });
});
