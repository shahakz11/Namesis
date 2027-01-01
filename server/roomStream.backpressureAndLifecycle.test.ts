// @vitest-environment node
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applySecurityHeaders, handleSseStreamRoute, SseStreamRegistry } from "./apiAdapters.js";
import { setRelayLogLevelForTests, setRelayLogSinkForTests } from "./relayLogger.js";
import {
  type BlobStoreLike,
  clearPresenceCacheForTests,
  handleRoomBufferRequest,
  resetMemoryStoreForTests,
  setStoreForTests,
} from "./room.js";
import { createInProcessRoomEventBus, setRoomEventBusForTests } from "./roomEventBus.js";
import { RoomStreamManager } from "./roomStream.js";
import { DEFAULT_SSE_MAX_BUFFERED_BYTES } from "./roomStreamHelpers.js";
import { setServerLogLevelForTests, setServerLogSinkForTests } from "./serverLogger.js";

interface MockSocket {
  remoteAddress: string;
  setTimeout: ReturnType<typeof vi.fn>;
  setNoDelay: ReturnType<typeof vi.fn>;
}

interface MockReq extends EventEmitter {
  method: string;
  headers: Record<string, string>;
  socket: MockSocket;
  setTimeout: ReturnType<typeof vi.fn>;
  pause: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  destroyed: boolean;
}

interface MockRes extends EventEmitter {
  statusCode: number;
  headersSent: boolean;
  writableEnded: boolean;
  destroyed: boolean;
  writableLength: number;
  headers: Map<string, string>;
  chunks: string[];
  endedPayload: string | undefined;
  setTimeout: ReturnType<typeof vi.fn>;
  setHeader: ReturnType<typeof vi.fn>;
  hasHeader: ReturnType<typeof vi.fn>;
  removeHeader: ReturnType<typeof vi.fn>;
  flushHeaders: ReturnType<typeof vi.fn>;
  write: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
}

function createMockReq(options?: { method?: string; ip?: string }): MockReq {
  const req = new EventEmitter() as MockReq;
  req.method = options?.method ?? "POST";
  req.headers = { "content-type": "application/json" };
  req.socket = {
    remoteAddress: options?.ip ?? "198.51.100.10",
    setTimeout: vi.fn(),
    setNoDelay: vi.fn(),
  };
  req.setTimeout = vi.fn();
  req.pause = vi.fn();
  req.destroyed = false;
  req.destroy = vi.fn(() => {
    req.destroyed = true;
    return req;
  });
  return req;
}

function createMockRes(options?: {
  writeImpl?: (chunk: string, res: MockRes) => boolean;
}): MockRes {
  const res = new EventEmitter() as MockRes;
  res.statusCode = 200;
  res.headersSent = false;
  res.writableEnded = false;
  res.destroyed = false;
  res.writableLength = 0;
  res.headers = new Map<string, string>();
  res.chunks = [];
  res.endedPayload = undefined;
  res.setTimeout = vi.fn();
  res.setHeader = vi.fn((key: string, value: string | number | readonly string[]) => {
    res.headers.set(key.toLowerCase(), Array.isArray(value) ? value.join(", ") : String(value));
    return res;
  });
  res.hasHeader = vi.fn((key: string) => res.headers.has(key.toLowerCase()));
  res.removeHeader = vi.fn((key: string) => {
    res.headers.delete(key.toLowerCase());
  });
  res.flushHeaders = vi.fn(() => {
    res.headersSent = true;
  });
  res.write = vi.fn((chunk: string | Uint8Array) => {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    res.headersSent = true;
    res.chunks.push(text);
    if (options?.writeImpl) {
      return options.writeImpl(text, res);
    }
    return true;
  });
  res.end = vi.fn((chunk?: string | Uint8Array) => {
    res.headersSent = true;
    if (chunk !== undefined) {
      const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      res.endedPayload = text;
      res.chunks.push(text);
    }
    res.writableEnded = true;
    return res;
  });
  res.destroy = vi.fn(() => {
    res.destroyed = true;
    return res;
  });
  return res;
}

function createRoomBodyBuffer(payload: Record<string, unknown>): Buffer {
  return Buffer.from(JSON.stringify(payload), "utf8");
}

async function openRoomAndJoinClient(code: string, hostToken: string, senderId: string) {
  const openRes = await handleRoomBufferRequest(
    "POST",
    { "content-type": "application/json" },
    createRoomBodyBuffer({ action: "host_open", code, hostToken }),
  );
  expect(openRes.status).toBe(200);

  const joinRes = await handleRoomBufferRequest(
    "POST",
    { "content-type": "application/json" },
    createRoomBodyBuffer({
      action: "client_send",
      code,
      senderId,
      payload: { type: "JOIN", playerId: `p_${senderId}`, nickname: senderId },
    }),
  );
  expect(joinRes.status).toBe(200);
  const clientToken = String((joinRes.body as Record<string, unknown>)["clientToken"]);
  return { clientToken };
}

function createInMemoryBlobStore(): {
  store: BlobStoreLike;
  map: Map<string, { value: string; etag: string }>;
} {
  const map = new Map<string, { value: string; etag: string }>();
  let version = 1;
  const store: BlobStoreLike = {
    async get(key) {
      return map.get(key)?.value ?? null;
    },
    async getWithMetadata(key) {
      const entry = map.get(key);
      if (!entry) return null;
      return { data: entry.value, etag: entry.etag };
    },
    async set(key, value, options) {
      const existing = map.get(key);
      if (options?.onlyIfNew && existing) {
        return { modified: false };
      }
      if (options?.onlyIfMatch && existing?.etag !== options.onlyIfMatch) {
        return { modified: false };
      }
      version += 1;
      map.set(key, { value, etag: `etag_${version}` });
      return { modified: true };
    },
    async delete(key) {
      map.delete(key);
    },
    async list(options) {
      const prefix = options?.prefix ?? "";
      const blobs = [...map.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key }));
      return { blobs };
    },
  };
  return { store, map };
}

describe("SSE backpressure eviction, socket guards, pre-header errors, and presence ordering", () => {
  beforeEach(() => {
    resetMemoryStoreForTests();
    clearPresenceCacheForTests();
    setRoomEventBusForTests(null);
    setRelayLogSinkForTests(() => {});
    setRelayLogLevelForTests("error");
    setServerLogSinkForTests(() => {});
    setServerLogLevelForTests("error");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    setStoreForTests(null);
    resetMemoryStoreForTests();
    clearPresenceCacheForTests();
    setRoomEventBusForTests(null);
    setRelayLogSinkForTests(null);
    setRelayLogLevelForTests(null);
    setServerLogSinkForTests(null);
    setServerLogLevelForTests(null);
  });

  it("evicts a RoomStreamManager stream when res.write() returns false and res.writableLength exceeds the configured threshold, staying idempotent on concurrent close/error", async () => {
    expect(DEFAULT_SSE_MAX_BUFFERED_BYTES).toBe(64 * 1024);
    const registry = new SseStreamRegistry({ keepaliveIntervalMs: 0 });
    const eventBus = createInProcessRoomEventBus();
    const manager = new RoomStreamManager({
      keepaliveIntervalMs: 60_000,
      maxBufferedBytes: 128,
      eventBus,
      sseStreamRegistry: registry,
    });

    const hostToken = "host_bp_tok_1";
    await openRoomAndJoinClient("BP001", hostToken, "sender_bp");

    let simulateBackpressure = false;
    const req = createMockReq({ ip: "198.51.100.11" });
    const res = createMockRes({
      writeImpl: (_chunk, target) => {
        if (simulateBackpressure) {
          target.writableLength = 256;
          return false;
        }
        return true;
      },
    });
    res.destroy.mockImplementation(() => {
      res.destroyed = true;
      res.emit("close");
      return res;
    });

    await manager.handleStreamRequest({
      req: req as unknown as IncomingMessage,
      res: res as unknown as ServerResponse,
      bodyBuffer: createRoomBodyBuffer({ role: "host", code: "BP001", hostToken }),
      requestId: "req-bp-room-1",
      isDraining: () => false,
      applySecurityHeaders,
    });

    expect(manager.getActiveStreamCount()).toBe(1);
    expect(registry.activeCount).toBe(1);

    // Trigger backpressure overflow on next live event
    simulateBackpressure = true;
    eventBus.publish("BP001", {
      type: "presence",
      roomCode: "BP001",
      senderId: "sender_bp",
      lastSeen: Date.now() + 10_000,
    });

    expect(manager.getActiveStreamCount()).toBe(0);
    expect(registry.activeCount).toBe(0);
    expect(res.destroy).toHaveBeenCalledTimes(1);
    expect(registry.getMetricsSnapshot().deadSocketCleanups).toBe(1);
    expect(req.listenerCount("error")).toBe(0);
    expect(res.listenerCount("error")).toBe(0);
    expect(res.listenerCount("close")).toBe(0);
    expect(res.listenerCount("drain")).toBe(0);

    // Repeated close events and closeAll remain strictly idempotent
    res.emit("close");
    manager.closeAll();
    expect(manager.getActiveStreamCount()).toBe(0);
    expect(registry.activeCount).toBe(0);
    expect(registry.getMetricsSnapshot().deadSocketCleanups).toBe(1);
  });

  it("evicts a handleSseStreamRoute stream when res.write() returns false and res.writableLength exceeds the configured threshold", async () => {
    const registry = new SseStreamRegistry({ keepaliveIntervalMs: 0 });
    const req = createMockReq({ method: "GET", ip: "198.51.100.12" });
    let stall = false;
    const res = createMockRes({
      writeImpl: (_chunk, target) => {
        if (stall) {
          target.writableLength = 512;
          return false;
        }
        return true;
      },
    });

    let writeFn!: (chunk: string) => boolean;
    const onClose = vi.fn();
    await handleSseStreamRoute(
      req as unknown as IncomingMessage,
      res as unknown as ServerResponse,
      "/api/stream",
      new URLSearchParams(),
      "req-bp-generic-1",
      (stream) => {
        writeFn = stream.write;
        stream.onClose(onClose);
        expect(stream.sendEvent("connected", { ok: true })).toBe(true);
      },
      {
        isDraining: () => false,
        streamRegistry: registry,
        maxBufferedBytes: 256,
      },
    );

    expect(registry.activeCount).toBe(1);
    stall = true;
    expect(writeFn("data: overflow\n\n")).toBe(false);

    expect(registry.activeCount).toBe(0);
    expect(registry.getIpStreamCount("198.51.100.12")).toBe(0);
    expect(registry.getMetricsSnapshot().deadSocketCleanups).toBe(1);
    expect(res.destroy).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(req.listenerCount("error")).toBe(0);
    expect(res.listenerCount("error")).toBe(0);
    expect(res.listenerCount("close")).toBe(0);
    expect(res.listenerCount("drain")).toBe(0);

    // Concurrent teardown remains idempotent
    res.emit("close");
    expect(writeFn("data: after-evict\n\n")).toBe(false);
    expect(registry.getMetricsSnapshot().deadSocketCleanups).toBe(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("evicts both stalled room streams and generic SSE streams during SseStreamRegistry.ensureKeepaliveTimer sweeps", async () => {
    vi.useFakeTimers();
    const registry = new SseStreamRegistry({
      keepaliveIntervalMs: 50,
      maxBufferedBytes: 128,
    });
    const eventBus = createInProcessRoomEventBus();
    const manager = new RoomStreamManager({
      keepaliveIntervalMs: 60_000,
      maxBufferedBytes: 128,
      eventBus,
      sseStreamRegistry: registry,
    });

    const hostToken = "host_ka_tok";
    await openRoomAndJoinClient("KA001", hostToken, "sender_ka");

    // 1. Room stream whose res.write returns false (below byte cap) and never drains
    let roomStall = false;
    const roomReq = createMockReq({ ip: "198.51.100.21" });
    const roomRes = createMockRes({
      writeImpl: (_chunk, target) => {
        if (roomStall) {
          target.writableLength = 64;
          return false;
        }
        return true;
      },
    });
    await manager.handleStreamRequest({
      req: roomReq as unknown as IncomingMessage,
      res: roomRes as unknown as ServerResponse,
      bodyBuffer: createRoomBodyBuffer({ role: "host", code: "KA001", hostToken }),
      requestId: "req-ka-room",
      isDraining: () => false,
      applySecurityHeaders,
    });

    // 2. Generic SSE stream whose writableLength exceeds the buffer limit before keepalive sweep
    const genericReq = createMockReq({ method: "GET", ip: "198.51.100.22" });
    const genericRes = createMockRes();
    await handleSseStreamRoute(
      genericReq as unknown as IncomingMessage,
      genericRes as unknown as ServerResponse,
      "/api/stream",
      new URLSearchParams(),
      "req-ka-generic",
      (stream) => {
        stream.sendEvent("connected", { ok: true });
      },
      {
        isDraining: () => false,
        streamRegistry: registry,
      },
    );

    expect(registry.activeCount).toBe(2);
    expect(manager.getActiveStreamCount()).toBe(1);

    // Mark room stream backpressured (below byte cap) and generic stream over buffer limit
    roomStall = true;
    eventBus.publish("KA001", {
      type: "presence",
      roomCode: "KA001",
      senderId: "sender_ka",
      lastSeen: Date.now() + 10_000,
    });
    expect(manager.getActiveStreamCount()).toBe(1);
    genericRes.writableLength = 256;

    // Advance one keepalive interval -> registry sweep evicts both stalled streams
    vi.advanceTimersByTime(55);

    expect(registry.activeCount).toBe(0);
    expect(manager.getActiveStreamCount()).toBe(0);
    expect(registry.getMetricsSnapshot().deadSocketCleanups).toBe(2);
    expect(roomRes.destroy).toHaveBeenCalledTimes(1);
    expect(genericRes.destroy).toHaveBeenCalledTimes(1);
  });

  it("clears backpressure state when drain fires before the next keepalive tick", async () => {
    vi.useFakeTimers();
    const registry = new SseStreamRegistry({
      keepaliveIntervalMs: 50,
      maxBufferedBytes: 128,
    });
    const eventBus = createInProcessRoomEventBus();
    const manager = new RoomStreamManager({
      keepaliveIntervalMs: 60_000,
      maxBufferedBytes: 128,
      eventBus,
      sseStreamRegistry: registry,
    });

    const hostToken = "host_drain_tok";
    await openRoomAndJoinClient("DRN01", hostToken, "sender_drn");

    let returnFalseOnce = false;
    const req = createMockReq({ ip: "198.51.100.25" });
    const res = createMockRes({
      writeImpl: (_chunk, target) => {
        if (returnFalseOnce) {
          returnFalseOnce = false;
          target.writableLength = 64;
          return false;
        }
        target.writableLength = 0;
        return true;
      },
    });

    await manager.handleStreamRequest({
      req: req as unknown as IncomingMessage,
      res: res as unknown as ServerResponse,
      bodyBuffer: createRoomBodyBuffer({ role: "host", code: "DRN01", hostToken }),
      requestId: "req-drain-1",
      isDraining: () => false,
      applySecurityHeaders,
    });

    returnFalseOnce = true;
    eventBus.publish("DRN01", {
      type: "presence",
      roomCode: "DRN01",
      senderId: "sender_drn",
      lastSeen: Date.now() + 10_000,
    });
    res.writableLength = 0;
    res.emit("drain");

    vi.advanceTimersByTime(55);
    expect(registry.activeCount).toBe(1);
    expect(manager.getActiveStreamCount()).toBe(1);
    expect(registry.getMetricsSnapshot().deadSocketCleanups).toBe(0);

    manager.closeAll();
  });

  it("configures socket timeouts, setNoDelay(true), and req error cleanup in RoomStreamManager", async () => {
    const registry = new SseStreamRegistry({ keepaliveIntervalMs: 0 });
    const manager = new RoomStreamManager({
      keepaliveIntervalMs: 60_000,
      sseStreamRegistry: registry,
    });

    const hostToken = "host_sock_tok";
    await openRoomAndJoinClient("SCK01", hostToken, "sender_sck");

    const req = createMockReq({ ip: "198.51.100.30" });
    const res = createMockRes();

    await manager.handleStreamRequest({
      req: req as unknown as IncomingMessage,
      res: res as unknown as ServerResponse,
      bodyBuffer: createRoomBodyBuffer({ role: "host", code: "SCK01", hostToken }),
      requestId: "req-sock-1",
      isDraining: () => false,
      applySecurityHeaders,
    });

    expect(req.setTimeout).toHaveBeenCalledWith(0);
    expect(res.setTimeout).toHaveBeenCalledWith(0);
    expect(req.socket.setTimeout).toHaveBeenCalledWith(0);
    expect(req.socket.setNoDelay).toHaveBeenCalledWith(true);
    expect(req.listenerCount("error")).toBe(1);
    expect(res.listenerCount("drain")).toBe(1);
    expect(manager.getActiveStreamCount()).toBe(1);
    expect(registry.activeCount).toBe(1);

    // Emitting req error tears down stream and detaches all listeners
    req.emit("error", new Error("ECONNRESET"));

    expect(manager.getActiveStreamCount()).toBe(0);
    expect(registry.activeCount).toBe(0);
    expect(req.listenerCount("error")).toBe(0);
    expect(res.listenerCount("close")).toBe(0);
    expect(res.listenerCount("error")).toBe(0);
    expect(res.listenerCount("drain")).toBe(0);
  });

  it("returns HTTP 503 STREAM_UNAVAILABLE JSON instead of empty HTTP 200 when host or client catch-up throws", async () => {
    const { store } = createInMemoryBlobStore();
    setStoreForTests(store);

    const hostToken = "host_err_tok";
    const { clientToken } = await openRoomAndJoinClient("ERR01", hostToken, "sender_err");

    const registry = new SseStreamRegistry({ keepaliveIntervalMs: 0 });
    const manager = new RoomStreamManager({ sseStreamRegistry: registry });

    // Host catch-up throws during store.list
    const hostReq = createMockReq({ ip: "198.51.100.40" });
    const hostRes = createMockRes();
    let hostListThrows = false;
    setStoreForTests({
      ...store,
      async list(options) {
        if (hostListThrows) throw new Error("host catch-up store failure");
        return store.list(options);
      },
    });
    hostListThrows = true;

    await manager.handleStreamRequest({
      req: hostReq as unknown as IncomingMessage,
      res: hostRes as unknown as ServerResponse,
      bodyBuffer: createRoomBodyBuffer({ role: "host", code: "ERR01", hostToken }),
      requestId: "req-host-err",
      isDraining: () => false,
      applySecurityHeaders,
    });

    expect(hostRes.statusCode).toBe(503);
    expect(hostRes.headers.get("retry-after")).toBe("2");
    expect(hostRes.headers.get("content-type")).toContain("application/json");
    expect(JSON.parse(hostRes.endedPayload ?? "{}")).toEqual({
      ok: false,
      error: "STREAM_UNAVAILABLE",
    });
    expect(manager.getActiveStreamCount()).toBe(0);
    expect(registry.activeCount).toBe(0);

    // Client catch-up throws on second meta read (first meta read is auth, second is loadClientStreamCatchUp)
    let metaReads = 0;
    setStoreForTests({
      ...store,
      async getWithMetadata(key) {
        if (key.includes(":meta")) {
          metaReads += 1;
          if (metaReads >= 2) {
            throw new Error("client catch-up store failure");
          }
        }
        return store.getWithMetadata(key);
      },
    });

    const clientReq = createMockReq({ ip: "198.51.100.41" });
    const clientRes = createMockRes();
    await manager.handleStreamRequest({
      req: clientReq as unknown as IncomingMessage,
      res: clientRes as unknown as ServerResponse,
      bodyBuffer: createRoomBodyBuffer({
        role: "client",
        code: "ERR01",
        senderId: "sender_err",
        clientToken,
      }),
      requestId: "req-client-err",
      isDraining: () => false,
      applySecurityHeaders,
    });

    expect(clientRes.statusCode).toBe(503);
    expect(clientRes.headers.get("retry-after")).toBe("2");
    expect(clientRes.headers.get("content-type")).toContain("application/json");
    expect(JSON.parse(clientRes.endedPayload ?? "{}")).toEqual({
      ok: false,
      error: "STREAM_UNAVAILABLE",
    });
    expect(manager.getActiveStreamCount()).toBe(0);
    expect(registry.activeCount).toBe(0);
  });

  it("returns HTTP 503 SERVER_DRAINING JSON instead of empty HTTP 200 when closeAllForShutdown runs before SSE headers flush", async () => {
    const { store } = createInMemoryBlobStore();
    setStoreForTests(store);

    const hostToken = "host_sd_tok";
    const { clientToken } = await openRoomAndJoinClient("SHD01", hostToken, "sender_sd");

    let releaseCatchUp!: () => void;
    const catchUpGate = new Promise<void>((resolve) => {
      releaseCatchUp = resolve;
    });
    let holdList = true;
    setStoreForTests({
      ...store,
      async list(options) {
        if (holdList) {
          await catchUpGate;
        }
        return store.list(options);
      },
    });

    const registry = new SseStreamRegistry({ keepaliveIntervalMs: 0 });
    const manager = new RoomStreamManager({ sseStreamRegistry: registry });

    const hostReq = createMockReq({ ip: "198.51.100.50" });
    const hostRes = createMockRes();
    const hostPending = manager.handleStreamRequest({
      req: hostReq as unknown as IncomingMessage,
      res: hostRes as unknown as ServerResponse,
      bodyBuffer: createRoomBodyBuffer({ role: "host", code: "SHD01", hostToken }),
      requestId: "req-host-shutdown",
      isDraining: () => false,
      applySecurityHeaders,
    });

    const clientReq = createMockReq({ ip: "198.51.100.51" });
    const clientRes = createMockRes();
    const clientPending = manager.handleStreamRequest({
      req: clientReq as unknown as IncomingMessage,
      res: clientRes as unknown as ServerResponse,
      bodyBuffer: createRoomBodyBuffer({
        role: "client",
        code: "SHD01",
        senderId: "sender_sd",
        clientToken,
      }),
      requestId: "req-client-shutdown",
      isDraining: () => false,
      applySecurityHeaders,
    });

    await vi.waitFor(() => {
      expect(registry.activeCount).toBe(2);
    });
    expect(hostRes.headersSent).toBe(false);
    expect(clientRes.headersSent).toBe(false);

    // Shutdown fires while catch-up is still in flight (before openSseResponse)
    expect(registry.closeAllForShutdown("SIGTERM")).toBe(2);
    holdList = false;
    releaseCatchUp();
    await Promise.all([hostPending, clientPending]);

    for (const res of [hostRes, clientRes]) {
      expect(res.statusCode).toBe(503);
      expect(res.headers.get("retry-after")).toBe("2");
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(JSON.parse(res.endedPayload ?? "{}")).toEqual({
        ok: false,
        error: "SERVER_DRAINING",
      });
      expect(res.chunks.join("")).not.toContain("event: connected");
    }
    expect(manager.getActiveStreamCount()).toBe(0);
    expect(registry.activeCount).toBe(0);
  });

  it("returns HTTP 404 ROOM_NOT_FOUND without emitting event: connected when room metadata disappears before client catch-up", async () => {
    const { store, map } = createInMemoryBlobStore();
    setStoreForTests(store);

    const hostToken = "host_del_tok";
    const { clientToken } = await openRoomAndJoinClient("DEL01", hostToken, "sender_del");

    // Delete room metadata after auth reads it (1st getWithMetadata for meta), before loadClientStreamCatchUp reads it (2nd)
    let metaReads = 0;
    setStoreForTests({
      ...store,
      async getWithMetadata(key) {
        if (key.includes(":meta")) {
          metaReads += 1;
          if (metaReads === 2) {
            map.delete(key);
            return null;
          }
        }
        return store.getWithMetadata(key);
      },
    });

    const registry = new SseStreamRegistry({ keepaliveIntervalMs: 0 });
    const manager = new RoomStreamManager({ sseStreamRegistry: registry });

    const req = createMockReq({ ip: "198.51.100.60" });
    const res = createMockRes();
    await manager.handleStreamRequest({
      req: req as unknown as IncomingMessage,
      res: res as unknown as ServerResponse,
      bodyBuffer: createRoomBodyBuffer({
        role: "client",
        code: "DEL01",
        senderId: "sender_del",
        clientToken,
      }),
      requestId: "req-del-client",
      isDraining: () => false,
      applySecurityHeaders,
    });

    expect(res.statusCode).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(JSON.parse(res.endedPayload ?? "{}")).toEqual({
      ok: false,
      error: "ROOM_NOT_FOUND",
    });
    expect(res.chunks.join("")).not.toContain("event: connected");
    expect(manager.getActiveStreamCount()).toBe(0);
    expect(registry.activeCount).toBe(0);
  });

  it("drops buffered and live presence events with lastSeen <= catch-up presence in openHostStream", async () => {
    const { store } = createInMemoryBlobStore();
    setStoreForTests(store);

    const hostToken = "host_pres_tok";
    await openRoomAndJoinClient("PRS01", hostToken, "sender_a");

    // Seed catch-up presence timestamp for sender_a well above Date.now() so it is the catch-up high-water mark
    const catchUpTs = Date.now() + 100_000;
    await store.set(`room:PRS01:presence:sender_a:${catchUpTs}`, "1");

    const eventBus = createInProcessRoomEventBus();
    let releaseCatchUp!: () => void;
    const catchUpGate = new Promise<void>((resolve) => {
      releaseCatchUp = resolve;
    });
    let gated = true;
    setStoreForTests({
      ...store,
      async list(options) {
        if (gated && options?.prefix?.includes(":presence:")) {
          gated = false;
          await catchUpGate;
        }
        return store.list(options);
      },
    });

    const manager = new RoomStreamManager({
      keepaliveIntervalMs: 60_000,
      eventBus,
    });

    const req = createMockReq({ ip: "198.51.100.70" });
    const res = createMockRes();
    const openPromise = manager.handleStreamRequest({
      req: req as unknown as IncomingMessage,
      res: res as unknown as ServerResponse,
      bodyBuffer: createRoomBodyBuffer({ role: "host", code: "PRS01", hostToken, afterSeq: 999 }),
      requestId: "req-pres-host",
      isDraining: () => false,
      applySecurityHeaders,
    });

    // Wait until stream is active and buffering during catch-up
    await vi.waitFor(() => {
      expect(manager.getActiveStreamCount()).toBe(1);
    });

    // Publish buffered presence events: older, equal, strictly newer, then stale regression
    eventBus.publish("PRS01", {
      type: "presence",
      roomCode: "PRS01",
      senderId: "sender_a",
      lastSeen: catchUpTs - 1_000,
    });
    eventBus.publish("PRS01", {
      type: "presence",
      roomCode: "PRS01",
      senderId: "sender_a",
      lastSeen: catchUpTs,
    });
    eventBus.publish("PRS01", {
      type: "presence",
      roomCode: "PRS01",
      senderId: "sender_a",
      lastSeen: catchUpTs + 1_000,
    });
    eventBus.publish("PRS01", {
      type: "presence",
      roomCode: "PRS01",
      senderId: "sender_a",
      lastSeen: catchUpTs + 500,
    });

    releaseCatchUp();
    await openPromise;

    // Also test live duplicate/older vs strictly newer
    eventBus.publish("PRS01", {
      type: "presence",
      roomCode: "PRS01",
      senderId: "sender_a",
      lastSeen: catchUpTs + 1_000,
    });
    eventBus.publish("PRS01", {
      type: "presence",
      roomCode: "PRS01",
      senderId: "sender_a",
      lastSeen: catchUpTs + 999,
    });
    eventBus.publish("PRS01", {
      type: "presence",
      roomCode: "PRS01",
      senderId: "sender_a",
      lastSeen: catchUpTs + 2_000,
    });

    const presenceEvents = res.chunks
      .filter((c) => c.startsWith("event: presence\n"))
      .map((c) => {
        const dataLine = c.split("\n").find((l) => l.startsWith("data: "));
        return JSON.parse((dataLine ?? "data: {}").slice(6)) as {
          presence: Record<string, number>;
        };
      });

    // Catch-up presence (catchUpTs), then strictly increasing catchUpTs + 1000 and catchUpTs + 2000 only
    const senderATimestamps = presenceEvents
      .map((e) => e.presence["sender_a"])
      .filter((v): v is number => typeof v === "number");
    expect(senderATimestamps).toEqual([catchUpTs, catchUpTs + 1_000, catchUpTs + 2_000]);

    manager.closeAll();
  });
});
