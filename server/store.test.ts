// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type RelayLogRecord,
  setRelayLogLevelForTests,
  setRelayLogSinkForTests,
} from "./relayLogger.js";
import {
  type CreateRedisRelayStoreOptions,
  type CreateRelayStoreOptions,
  createRedisRelayStore,
  createRelayStore,
  isRelayStoreAdapter,
  type RedisClientLike,
  type RelayStoreAdapter,
  resolveConfiguredRelayStoreUrl,
} from "./store.js";

/**
 * In-memory Redis protocol & Lua script emulator for deterministic unit and
 * multi-instance integration testing without requiring a live redis-server.
 */
class FakeRedisServer implements RedisClientLike {
  status: string = "ready";
  readonly hashes = new Map<string, Map<string, string>>();
  readonly sets = new Map<string, Set<string>>();
  readonly expiresAt = new Map<string, number>();
  private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  pingResponse: string | Error | "hang" = "PONG";
  quitError: Error | null = null;
  quitCount = 0;
  disconnectCount = 0;
  evalCount = 0;
  keysCommandCalled = false;

  on(event: string, listener: (...args: unknown[]) => void): this {
    const existing = this.listeners.get(event) ?? [];
    existing.push(listener);
    this.listeners.set(event, existing);
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    const list = this.listeners.get(event);
    if (!list) return;
    for (const fn of list) {
      fn(...args);
    }
  }

  private purgeIfExpired(key: string): boolean {
    const exp = this.expiresAt.get(key);
    if (exp !== undefined && Date.now() >= exp) {
      this.hashes.delete(key);
      this.sets.delete(key);
      this.expiresAt.delete(key);
      return true;
    }
    return false;
  }

  private exists(key: string): boolean {
    if (this.purgeIfExpired(key)) return false;
    return this.hashes.has(key) || this.sets.has(key);
  }

  private pttl(key: string): number {
    if (!this.exists(key)) return -2;
    const exp = this.expiresAt.get(key);
    if (exp === undefined) return -1;
    return Math.max(0, exp - Date.now());
  }

  private pexpire(key: string, ttlMs: number): void {
    if (this.exists(key) && ttlMs > 0) {
      this.expiresAt.set(key, Date.now() + ttlMs);
    }
  }

  async hget(key: string, field: string): Promise<string | null> {
    if (this.purgeIfExpired(key)) return null;
    const hash = this.hashes.get(key);
    return hash?.get(field) ?? null;
  }

  async hmget(key: string, ...fields: string[]): Promise<Array<string | null>> {
    if (this.purgeIfExpired(key)) {
      return fields.map(() => null);
    }
    const hash = this.hashes.get(key);
    return fields.map((f) => hash?.get(f) ?? null);
  }

  async eval(script: string, numkeys: number, ...args: Array<string | number>): Promise<unknown> {
    this.evalCount += 1;
    if (script.includes("'KEYS'") || script.includes('"KEYS"')) {
      this.keysCommandCalled = true;
    }

    const keys = args.slice(0, numkeys).map(String);
    const argv = args.slice(numkeys);

    // CAS_SET_LUA
    if (script.includes("local currentEtag = redis.call('HGET', blobKey, 'e')")) {
      const blobKey = keys[0] ?? "";
      const value = String(argv[0] ?? "");
      const newEtag = String(argv[1] ?? "");
      const mode = String(argv[2] ?? "always");
      const expectedEtag = String(argv[3] ?? "");
      const ttlMs = Number(argv[4] ?? 0);
      const logicalKey = String(argv[5] ?? "");
      const indexTtlMs = Number(argv[6] ?? 0);
      const auxMode = String(argv[7] ?? "none");
      const idleTtlMs = Number(argv[8] ?? 0);

      this.purgeIfExpired(blobKey);
      const currentEtag = this.hashes.get(blobKey)?.get("e") ?? null;

      if (mode === "onlyIfNew" && currentEtag !== null) {
        return 0;
      }
      if (mode === "onlyIfMatch" && (currentEtag === null || currentEtag !== expectedEtag)) {
        return 0;
      }

      let effectiveTtlMs = ttlMs;
      let indexStart = 1;
      if (auxMode === "meta") {
        indexStart = 2;
        const clientSetKey = keys[1] ?? "";
        this.purgeIfExpired(clientSetKey);
        const clientCount = this.sets.get(clientSetKey)?.size ?? 0;
        if (idleTtlMs > 0 && clientCount === 0) {
          effectiveTtlMs = idleTtlMs;
        }
      } else if (auxMode === "client") {
        indexStart = 2;
        const metaBlobKey = keys[1] ?? "";
        if (ttlMs > 0 && this.exists(metaBlobKey)) {
          this.pexpire(metaBlobKey, ttlMs);
        }
      }

      let hash = this.hashes.get(blobKey);
      if (!hash) {
        hash = new Map<string, string>();
        this.hashes.set(blobKey, hash);
      }
      hash.set("v", value);
      hash.set("e", newEtag);
      if (effectiveTtlMs > 0) {
        this.pexpire(blobKey, effectiveTtlMs);
      }

      for (let i = indexStart; i < keys.length; i += 1) {
        const setKey = keys[i] ?? "";
        this.purgeIfExpired(setKey);
        let set = this.sets.get(setKey);
        if (!set) {
          set = new Set<string>();
          this.sets.set(setKey, set);
        }
        set.add(logicalKey);
        if (indexTtlMs > 0 && this.pttl(setKey) < indexTtlMs) {
          this.pexpire(setKey, indexTtlMs);
        }
      }

      return 1;
    }

    // DELETE_LUA
    if (script.includes("redis.call('DEL', KEYS[1])")) {
      const blobKey = keys[0] ?? "";
      const logicalKey = String(argv[0] ?? "");
      this.hashes.delete(blobKey);
      this.sets.delete(blobKey);
      this.expiresAt.delete(blobKey);
      for (let i = 1; i < keys.length; i += 1) {
        const setKey = keys[i] ?? "";
        this.sets.get(setKey)?.delete(logicalKey);
      }
      return 1;
    }

    // LIST_SET_LUA
    if (script.includes("local members = redis.call('SMEMBERS', setKey)")) {
      const setKey = keys[0] ?? "";
      const blobPrefix = String(argv[0] ?? "");
      const matchPrefix = String(argv[1] ?? "");
      this.purgeIfExpired(setKey);
      const set = this.sets.get(setKey);
      if (!set) return [];
      const result: string[] = [];
      for (const member of Array.from(set)) {
        if (matchPrefix.length === 0 || member.startsWith(matchPrefix)) {
          if (this.exists(`${blobPrefix}${member}`)) {
            result.push(member);
          } else {
            set.delete(member);
          }
        }
      }
      return result;
    }

    throw new Error("Unsupported Lua script in FakeRedisServer");
  }

  async ping(): Promise<string> {
    if (this.pingResponse === "hang") {
      return new Promise<string>(() => {
        // Intentionally never resolves to test readiness timeout
      });
    }
    if (this.pingResponse instanceof Error) {
      throw this.pingResponse;
    }
    return this.pingResponse;
  }

  async quit(): Promise<string> {
    this.quitCount += 1;
    if (this.quitError) {
      throw this.quitError;
    }
    this.status = "end";
    return "OK";
  }

  disconnect(): void {
    this.disconnectCount += 1;
    this.status = "end";
  }
}

function createMemoryFallbackStub(): RelayStoreAdapter {
  return {
    mode: "memory",
    isExternal: false,
    async get() {
      return null;
    },
    async getWithMetadata() {
      return null;
    },
    async set() {
      return { modified: true };
    },
    async delete() {},
    async list() {
      return { blobs: [] };
    },
    async checkReadiness() {
      return {
        ready: true,
        activeRooms: 0,
        maxRooms: 250,
        atCapacity: false,
        utilizationPercent: 0,
      };
    },
    async close() {},
  };
}

async function postToHandler(
  handlerFn: (req: Request, ctx?: { ip?: string; requestId?: string }) => Promise<Response>,
  body: Record<string, unknown>,
  clientIp = "198.51.100.10",
): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await handlerFn(
    new Request("http://localhost:8080/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    { ip: clientIp },
  );
  const data = (await res.json()) as Record<string, unknown>;
  return { status: res.status, data };
}

describe("server/store RelayStoreAdapter & Redis adapter", () => {
  afterEach(() => {
    vi.useRealTimers();
    setRelayLogSinkForTests(null);
    setRelayLogLevelForTests(null);
  });

  it("selects Redis when RELAY_STORE_URL or REDIS_URL is configured and falls back to memoryStore otherwise", async () => {
    const fallback = createMemoryFallbackStub();
    expect(resolveConfiguredRelayStoreUrl({})).toBeNull();
    expect(resolveConfiguredRelayStoreUrl({ RELAY_STORE_URL: "  " })).toBeNull();
    expect(resolveConfiguredRelayStoreUrl({ REDIS_URL: "redis://localhost:6379" })).toBe(
      "redis://localhost:6379",
    );
    expect(
      resolveConfiguredRelayStoreUrl({
        RELAY_STORE_URL: "rediss://primary.example:6380",
        REDIS_URL: "redis://secondary.example:6379",
      }),
    ).toBe("rediss://primary.example:6380");

    const fallbackOptions: CreateRelayStoreOptions = {
      env: {},
      fallbackStore: fallback,
    };
    const resolvedMemory = createRelayStore(fallbackOptions);
    expect(resolvedMemory).toBe(fallback);
    expect(resolvedMemory.mode).toBe("memory");
    expect(resolvedMemory.isExternal).toBe(false);
    expect(isRelayStoreAdapter(resolvedMemory)).toBe(true);

    const fakeRedis = new FakeRedisServer();
    const resolvedRedis = createRelayStore({
      env: { RELAY_STORE_URL: "rediss://user:secret@redis.example.com:6380" },
      fallbackStore: fallback,
      client: fakeRedis,
    });
    expect(resolvedRedis.mode).toBe("redis");
    expect(resolvedRedis.isExternal).toBe(true);
    await resolvedRedis.close();
  });

  it("executes atomic CAS writes for onlyIfNew, matching onlyIfMatch, and mismatched onlyIfMatch", async () => {
    const fakeRedis = new FakeRedisServer();
    const store = createRedisRelayStore("redis://127.0.0.1:6379", { client: fakeRedis });

    // onlyIfNew succeeds on missing key
    const createRes = await store.set("room:ABCD:meta", JSON.stringify({ v: 1 }), {
      onlyIfNew: true,
    });
    expect(createRes.modified).toBe(true);

    // onlyIfNew rejects on existing key
    const duplicateRes = await store.set("room:ABCD:meta", JSON.stringify({ v: 2 }), {
      onlyIfNew: true,
    });
    expect(duplicateRes.modified).toBe(false);

    const loaded = await store.getWithMetadata("room:ABCD:meta");
    expect(loaded).not.toBeNull();
    expect(loaded?.data).toBe(JSON.stringify({ v: 1 }));
    expect(loaded?.etag).toBeTruthy();

    // onlyIfMatch rejects stale ETag
    const staleRes = await store.set("room:ABCD:meta", JSON.stringify({ v: 3 }), {
      onlyIfMatch: '"stale-etag"',
    });
    expect(staleRes.modified).toBe(false);

    // onlyIfMatch succeeds with current ETag and rotates ETag
    const matchRes = await store.set("room:ABCD:meta", JSON.stringify({ v: 4 }), {
      onlyIfMatch: loaded?.etag,
    });
    expect(matchRes.modified).toBe(true);

    const updated = await store.getWithMetadata("room:ABCD:meta");
    expect(updated?.data).toBe(JSON.stringify({ v: 4 }));
    expect(updated?.etag).not.toBe(loaded?.etag);

    // Reusing previous ETag now fails
    const replayRes = await store.set("room:ABCD:meta", JSON.stringify({ v: 5 }), {
      onlyIfMatch: loaded?.etag,
    });
    expect(replayRes.modified).toBe(false);

    await store.close();
  });

  it("maintains per-room key index Sets for bounded list({ prefix }) without KEYS and prunes deleted/expired entries", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"));

    const fakeRedis = new FakeRedisServer();
    const store = createRedisRelayStore("redis://127.0.0.1:6379", {
      client: fakeRedis,
      roomTtlMs: 2 * 60 * 60 * 1000,
      idleRoomTtlMs: 15 * 60 * 1000,
    });

    await store.set("room:ROOM1:meta", '{"hostToken":"t1"}');
    await store.set("room:ROOM1:inbox:0001_a", '{"id":"1"}');
    await store.set("room:ROOM1:inbox:0002_b", '{"id":"2"}');
    await store.set("room:ROOM1:presence:alice:1000", '{"senderId":"alice"}');
    await store.set("room:ROOM1:presence:bob:1000", '{"senderId":"bob"}');
    await store.set("room:ROOM1:client:alice", '{"token":"c1"}');
    await store.set("room:ROOM1:snapshot:alice", '{"room":{}}');
    await store.set("room:ROOM1:outbox:alice:0001", '{"id":"o1"}');
    await store.set("room:ROOM1:outbox:bob:0001", '{"id":"o2"}');
    await store.set("room:ROOM2:meta", '{"hostToken":"t2"}');

    expect((await store.list({ prefix: "room:ROOM1:inbox:" })).blobs.map((b) => b.key)).toEqual([
      "room:ROOM1:inbox:0001_a",
      "room:ROOM1:inbox:0002_b",
    ]);
    expect(
      (await store.list({ prefix: "room:ROOM1:presence:alice:" })).blobs.map((b) => b.key),
    ).toEqual(["room:ROOM1:presence:alice:1000"]);
    expect((await store.list({ prefix: "room:ROOM1:client:" })).blobs.map((b) => b.key)).toEqual([
      "room:ROOM1:client:alice",
    ]);
    expect((await store.list({ prefix: "room:ROOM1:snapshot:" })).blobs.map((b) => b.key)).toEqual([
      "room:ROOM1:snapshot:alice",
    ]);
    expect((await store.list({ prefix: "room:ROOM1:outbox:" })).blobs.map((b) => b.key)).toEqual([
      "room:ROOM1:outbox:alice:0001",
      "room:ROOM1:outbox:bob:0001",
    ]);
    expect(
      (await store.list({ prefix: "room:ROOM1:outbox:alice:" })).blobs.map((b) => b.key),
    ).toEqual(["room:ROOM1:outbox:alice:0001"]);
    expect((await store.list({ prefix: "room:ROOM1:" })).blobs).toHaveLength(9);
    expect(fakeRedis.keysCommandCalled).toBe(false);

    // Delete removes both blob and index membership
    await store.delete("room:ROOM1:inbox:0001_a");
    expect(await store.get("room:ROOM1:inbox:0001_a")).toBeNull();
    expect((await store.list({ prefix: "room:ROOM1:inbox:" })).blobs.map((b) => b.key)).toEqual([
      "room:ROOM1:inbox:0002_b",
    ]);

    await store.close();
  });

  it("applies native Redis TTLs for idle rooms, active rooms, and rate-limit windows", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"));

    const fakeRedis = new FakeRedisServer();
    const opts: CreateRedisRelayStoreOptions = {
      client: fakeRedis,
      roomTtlMs: 2 * 60 * 60 * 1000,
      idleRoomTtlMs: 15 * 60 * 1000,
      hostOpenRateLimitWindowMs: 10 * 60 * 1000,
      clientRegisterRateWindowMs: 60 * 1000,
      clientSendRateWindowMs: 10 * 1000,
    };
    const store = createRedisRelayStore("redis://127.0.0.1:6379", opts);

    await store.set("room:IDLE1:meta", '{"hostToken":"t1"}');
    await store.set("room:ACTV1:meta", '{"hostToken":"t2"}');
    await store.set("room:ACTV1:client:p1", '{"token":"c1"}');
    await store.set("ratelimit:host_open:1.2.3.4", '{"timestamps":[1]}');
    await store.set("ratelimit:client_register:1.2.3.4", '{"timestamps":[1]}');
    await store.set("room:ACTV1:ratelimit:send:p1", '{"timestamps":[1]}');

    // After 11s: client send rate limit expires, others remain
    vi.advanceTimersByTime(11_000);
    expect(await store.get("room:ACTV1:ratelimit:send:p1")).toBeNull();
    expect(await store.get("ratelimit:client_register:1.2.3.4")).not.toBeNull();

    // After 61s total: client register rate limit expires
    vi.advanceTimersByTime(50_000);
    expect(await store.get("ratelimit:client_register:1.2.3.4")).toBeNull();
    expect(await store.get("ratelimit:host_open:1.2.3.4")).not.toBeNull();

    // After 10m1s total: host_open rate limit expires
    vi.advanceTimersByTime(9 * 60 * 1000);
    expect(await store.get("ratelimit:host_open:1.2.3.4")).toBeNull();

    // After 15m1s total: IDLE1 expires (no joined clients), ACTV1 remains (upgraded to 2h TTL)
    vi.advanceTimersByTime(5 * 60 * 1000);
    expect(await store.get("room:IDLE1:meta")).toBeNull();
    expect(await store.get("room:ACTV1:meta")).not.toBeNull();

    // After 2h1s total: ACTV1 expires
    vi.advanceTimersByTime(2 * 60 * 60 * 1000);
    expect(await store.get("room:ACTV1:meta")).toBeNull();

    await store.close();
  });

  it("reports readiness via PING, fails closed on disconnect/error/timeout, redacts Redis credentials, and closes cleanly", async () => {
    const logs: RelayLogRecord[] = [];
    setRelayLogLevelForTests("debug");
    setRelayLogSinkForTests((_line, rec) => logs.push(rec));

    const fakeRedis = new FakeRedisServer();
    const store = createRedisRelayStore("rediss://default:super-secret-pass@redis.example:6380", {
      client: fakeRedis,
      pingTimeoutMs: 50,
    });

    expect((await store.checkReadiness()).ready).toBe(true);

    // Emit connection error containing embedded credentials
    fakeRedis.emit(
      "error",
      new Error(
        "connect ECONNREFUSED rediss://default:super-secret-pass@redis.example:6380/0?token=xyz",
      ),
    );
    expect(store.getLastKnownReady?.()).toBe(false);
    const diagLog = logs.find((l) => l.event === "relay.diagnostic");
    expect(diagLog).toBeDefined();
    expect(JSON.stringify(diagLog)).not.toContain("super-secret-pass");
    expect(JSON.stringify(diagLog)).not.toContain("token=xyz");
    expect(JSON.stringify(diagLog)).toContain("[redacted]@redis.example:6380");

    // Failing PING fails closed
    fakeRedis.pingResponse = new Error("Connection is closed");
    expect((await store.checkReadiness()).ready).toBe(false);

    // Hanging PING times out and fails closed
    fakeRedis.pingResponse = "hang";
    expect((await store.checkReadiness()).ready).toBe(false);

    // Disconnected status fails closed immediately
    fakeRedis.pingResponse = "PONG";
    fakeRedis.status = "reconnecting";
    expect((await store.checkReadiness()).ready).toBe(false);

    // Recovery
    fakeRedis.status = "ready";
    expect((await store.checkReadiness()).ready).toBe(true);

    // Close falls back to disconnect if quit() throws
    fakeRedis.quitError = new Error("already closing");
    await store.close();
    expect(fakeRedis.quitCount).toBe(1);
    expect(fakeRedis.disconnectCount).toBe(1);
    expect((await store.checkReadiness()).ready).toBe(false);
  });
});

describe("multi-instance relay integration against shared Redis store", () => {
  beforeEach(() => {
    setRelayLogSinkForTests(null);
    setRelayLogLevelForTests(null);
  });

  afterEach(() => {
    setRelayLogSinkForTests(null);
    setRelayLogLevelForTests(null);
    vi.resetModules();
  });

  it("shares room state across two isolated relay instances, handles concurrent CAS races, and survives simulated container restart", async () => {
    const sharedRedis = new FakeRedisServer();
    const adapterA = createRedisRelayStore("redis://shared-redis:6379", { client: sharedRedis });
    const adapterB = createRedisRelayStore("redis://shared-redis:6379", { client: sharedRedis });

    vi.resetModules();
    const instanceA = await import("./room.js");
    vi.resetModules();
    const instanceB = await import("./room.js");

    instanceA.resetMemoryStoreForTests();
    instanceB.resetMemoryStoreForTests();
    instanceA.setStoreForTests(adapterA);
    instanceB.setStoreForTests(adapterB);

    const requestLogs: RelayLogRecord[] = [];
    const loggerA = await import("./relayLogger.js");
    loggerA.setRelayLogLevelForTests("debug");
    loggerA.setRelayLogSinkForTests((_line, rec) => requestLogs.push(rec));

    // 1. Instance A opens room
    const openA = await postToHandler(instanceA.default, {
      action: "host_open",
      code: "SYNC1",
      hostToken: "host-tok-1",
    });
    expect(openA.status).toBe(200);
    expect(openA.data["ok"]).toBe(true);

    // 2. Concurrent host_open race on a new room across Instance A and Instance B
    const [raceA, raceB] = await Promise.all([
      postToHandler(
        instanceA.default,
        { action: "host_open", code: "RACE1", hostToken: "host-a" },
        "198.51.100.21",
      ),
      postToHandler(
        instanceB.default,
        { action: "host_open", code: "RACE1", hostToken: "host-b" },
        "198.51.100.22",
      ),
    ]);
    const raceStatuses = [raceA.status, raceB.status].sort((a, b) => a - b);
    expect(raceStatuses).toEqual([200, 409]);

    // 3. Player joins via Instance B (client_send)
    const joinB = await postToHandler(
      instanceB.default,
      {
        action: "client_send",
        code: "SYNC1",
        senderId: "player-1",
        payload: { type: "JOIN", playerId: "p1", nickname: "Noa" },
      },
      "198.51.100.31",
    );
    expect(joinB.status).toBe(200);
    const clientToken1 = String(joinB.data["clientToken"]);
    expect(clientToken1.length).toBeGreaterThan(0);

    // 4. Concurrent client_send CAS contention across Instance A and Instance B
    const [sendA, sendB] = await Promise.all([
      postToHandler(
        instanceA.default,
        {
          action: "client_send",
          code: "SYNC1",
          senderId: "player-1",
          clientToken: clientToken1,
          payload: { type: "JOIN", playerId: "p1", nickname: "Noa" },
        },
        "198.51.100.31",
      ),
      postToHandler(
        instanceB.default,
        {
          action: "client_send",
          code: "SYNC1",
          senderId: "player-2",
          payload: { type: "JOIN", playerId: "p2", nickname: "Omer" },
        },
        "198.51.100.32",
      ),
    ]);
    expect(sendA.status).toBe(200);
    expect(sendB.status).toBe(200);
    const clientToken2 = String(sendB.data["clientToken"]);

    // 5. Instance A polls inbox and receives messages written by both Instance A and Instance B
    const pollA = await postToHandler(instanceA.default, {
      action: "host_poll",
      code: "SYNC1",
      hostToken: "host-tok-1",
    });
    expect(pollA.status).toBe(200);
    const inboxMessages = pollA.data["messages"] as Array<{ senderId: string; id: string }>;
    expect(inboxMessages).toHaveLength(3);
    expect(inboxMessages.map((m) => m.senderId).sort()).toEqual([
      "player-1",
      "player-1",
      "player-2",
    ]);

    // 6. Instance B broadcasts game state; Instance A polls as player-1 and receives sanitized snapshot
    const broadcastB = await postToHandler(instanceB.default, {
      action: "host_broadcast",
      code: "SYNC1",
      hostToken: "host-tok-1",
      serverNow: Date.now(),
      baseRoom: { code: "SYNC1", version: 1, phase: "input", round: 1, players: [] },
      playerCurrentSubmissions: { p1: { name: "Maya" }, p2: { name: "Omer" } },
      senderToPlayerId: { "player-1": "p1", "player-2": "p2" },
    });
    expect(broadcastB.status).toBe(200);

    // Instance A sends targeted host_send to player-2
    const hostSendA = await postToHandler(instanceA.default, {
      action: "host_send",
      code: "SYNC1",
      hostToken: "host-tok-1",
      targetSenderId: "player-2",
      payload: { type: "JOIN_ACK", ok: true },
    });
    expect(hostSendA.status).toBe(200);

    // 7. Simulated container restart: fresh Instance C with empty in-process memory maps
    vi.resetModules();
    const instanceC = await import("./room.js");
    const adapterC = createRedisRelayStore("redis://shared-redis:6379", { client: sharedRedis });
    instanceC.resetMemoryStoreForTests();
    instanceC.setStoreForTests(adapterC);

    const clientPollC1 = await postToHandler(instanceC.default, {
      action: "client_poll",
      code: "SYNC1",
      senderId: "player-1",
      clientToken: clientToken1,
    });
    expect(clientPollC1.status).toBe(200);
    expect(clientPollC1.data["roomSync"]).toMatchObject({
      room: { code: "SYNC1", phase: "input", round: 1 },
    });

    const clientPollC2 = await postToHandler(instanceC.default, {
      action: "client_poll",
      code: "SYNC1",
      senderId: "player-2",
      clientToken: clientToken2,
    });
    expect(clientPollC2.status).toBe(200);
    const outboxC2 = clientPollC2.data["messages"] as Array<{ payload: { type: string } }>;
    expect(outboxC2).toHaveLength(1);
    expect(outboxC2[0]?.payload.type).toBe("JOIN_ACK");

    // Verify structured logs emitted storeMode: "redis"
    const redisRequestLogs = requestLogs.filter(
      (r) => r.event === "relay.request" && r.storeMode === "redis",
    );
    expect(redisRequestLogs.length).toBeGreaterThan(0);

    await adapterA.close();
    await adapterB.close();
    await adapterC.close();
  });
});
