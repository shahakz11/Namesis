// @vitest-environment node
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import handleHealthRequest, {
  type HealthResponseBody,
  handleReadyRequest,
  type ReadyResponseBody,
} from "./health.js";
import {
  checkRoomStoreHealthMetadata,
  getRoomStoreHealthMetadata,
  resetMemoryStoreForTests,
  setStoreForTests,
} from "./room/memoryStore.js";
import { writeClosedRoomTombstone } from "./room/roomTombstones.js";
import { CLOSED_ROOM_TOMBSTONE_TTL_MS } from "./room/types.js";
import {
  createRedisRelayStore,
  type RedisClientLike,
  type RedisPipelineLike,
  type RelayStoreAdapter,
} from "./store.js";
import {
  buildDefaultRedisClientOptions,
  createDefaultRedisClient,
  DEFAULT_CLOSED_ROOM_TOMBSTONE_TTL_MS,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_KEEP_ALIVE_MS,
  isNoScriptError,
  resolveKeyTtlMs,
  type TtlConfig,
} from "./storeRedisHelpers.js";

/**
 * In-memory Redis emulator supporting EVALSHA + NOSCRIPT caching, TTLs,
 * and PRUNE_ACTIVE_ROOMS_SCRIPT for testing resilience features.
 */
class EvalshaFakeRedis implements RedisClientLike {
  status: string = "ready";
  readonly hashes = new Map<string, Map<string, string>>();
  readonly sets = new Map<string, Set<string>>();
  readonly expiresAt = new Map<string, number>();
  readonly loadedScripts = new Map<string, string>();
  private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  pingCount = 0;
  evalCount = 0;
  evalshaCount = 0;
  noscriptCount = 0;
  keysCommandCalled = false;
  injectEvalshaError: Error | null = null;
  pingResponse: string | Error = "PONG";

  on(event: string, listener: (...args: unknown[]) => void): this {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    for (const fn of this.listeners.get(event) ?? []) {
      fn(...args);
    }
  }

  flushScripts(): void {
    this.loadedScripts.clear();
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
    return this.hashes.get(key)?.get(field) ?? null;
  }

  async hmget(key: string, ...fields: string[]): Promise<Array<string | null>> {
    if (this.purgeIfExpired(key)) return fields.map(() => null);
    const hash = this.hashes.get(key);
    return fields.map((f) => hash?.get(f) ?? null);
  }

  private runScript(script: string, numkeys: number, ...args: Array<string | number>): unknown {
    if (script.includes("'KEYS'") || script.includes('"KEYS"')) {
      this.keysCommandCalled = true;
    }
    const keys = args.slice(0, numkeys).map(String);
    const argv = args.slice(numkeys);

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
      if (mode === "onlyIfNew" && currentEtag !== null) return 0;
      if (mode === "onlyIfMatch" && (currentEtag === null || currentEtag !== expectedEtag)) {
        return 0;
      }

      let effectiveTtlMs = ttlMs;
      let indexStart = 1;
      if (auxMode === "meta") {
        indexStart = 2;
        const clientSetKey = keys[1] ?? "";
        this.purgeIfExpired(clientSetKey);
        if (idleTtlMs > 0 && (this.sets.get(clientSetKey)?.size ?? 0) === 0) {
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
      if (effectiveTtlMs > 0) this.pexpire(blobKey, effectiveTtlMs);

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

    if (script.includes("redis.call('HINCRBY', blobKey, 'v', delta)")) {
      const blobKey = keys[0] ?? "";
      const delta = Math.trunc(Number(argv[0] ?? 0));
      const newEtag = String(argv[1] ?? "");
      const ttlMs = Number(argv[2] ?? 0);
      const logicalKey = String(argv[3] ?? "");
      const indexTtlMs = Number(argv[4] ?? 0);

      this.purgeIfExpired(blobKey);
      let hash = this.hashes.get(blobKey);
      if (!hash) {
        hash = new Map<string, string>();
        this.hashes.set(blobKey, hash);
      }
      const nextVal = Number.parseInt(hash.get("v") ?? "0", 10) + delta;
      hash.set("v", String(nextVal));
      hash.set("e", newEtag);
      if (ttlMs > 0 && this.pttl(blobKey) < 0) this.pexpire(blobKey, ttlMs);
      for (let i = 1; i < keys.length; i += 1) {
        const setKey = keys[i] ?? "";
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
      return nextVal;
    }

    if (script.includes("redis.call('DEL', KEYS[1])")) {
      const blobKey = keys[0] ?? "";
      const logicalKey = String(argv[0] ?? "");
      this.hashes.delete(blobKey);
      this.sets.delete(blobKey);
      this.expiresAt.delete(blobKey);
      for (let i = 1; i < keys.length; i += 1) {
        this.sets.get(keys[i] ?? "")?.delete(logicalKey);
      }
      return 1;
    }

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
          if (this.exists(`${blobPrefix}${member}`)) result.push(member);
          else set.delete(member);
        }
      }
      return result;
    }

    if (script.includes("redis.call('SSCAN', setKey")) {
      const setKey = keys[0] ?? "";
      const keyPrefix = String(argv[0] ?? "");
      const maxScan = Number(argv[1] ?? 512);
      this.purgeIfExpired(setKey);
      const set = this.sets.get(setKey);
      if (!set) return 0;
      let checked = 0;
      for (const member of Array.from(set)) {
        if (checked >= maxScan) break;
        checked += 1;
        const match = /^room:([^:]+):meta$/.exec(member);
        if (!match) {
          set.delete(member);
        } else if (!this.exists(`${keyPrefix}{room:${match[1]}}:blob:${member}`)) {
          set.delete(member);
        }
      }
      return set.size;
    }

    throw new Error("Unsupported Lua script");
  }

  async eval(script: string, numkeys: number, ...args: Array<string | number>): Promise<unknown> {
    this.evalCount += 1;
    const sha1 = createHash("sha1").update(script).digest("hex");
    this.loadedScripts.set(sha1, script);
    return this.runScript(script, numkeys, ...args);
  }

  async evalsha(sha1: string, numkeys: number, ...args: Array<string | number>): Promise<unknown> {
    this.evalshaCount += 1;
    if (this.injectEvalshaError) {
      throw this.injectEvalshaError;
    }
    const script = this.loadedScripts.get(sha1);
    if (!script) {
      this.noscriptCount += 1;
      throw new Error("NOSCRIPT No matching script. Please use EVAL.");
    }
    return this.runScript(script, numkeys, ...args);
  }

  pipeline(): RedisPipelineLike {
    const server = this;
    const queued: Array<
      | { kind: "hget"; key: string; field: string }
      | { kind: "eval"; script: string; numkeys: number; args: Array<string | number> }
      | { kind: "evalsha"; sha1: string; numkeys: number; args: Array<string | number> }
    > = [];
    return {
      hget(key: string, field: string) {
        queued.push({ kind: "hget", key, field });
        return this;
      },
      eval(script: string, numkeys: number, ...args: Array<string | number>) {
        queued.push({ kind: "eval", script, numkeys, args });
        return this;
      },
      evalsha(sha1: string, numkeys: number, ...args: Array<string | number>) {
        queued.push({ kind: "evalsha", sha1, numkeys, args });
        return this;
      },
      async exec(): Promise<Array<[Error | null, unknown]>> {
        const results: Array<[Error | null, unknown]> = [];
        for (const op of queued) {
          try {
            if (op.kind === "hget") {
              results.push([null, await server.hget(op.key, op.field)]);
            } else if (op.kind === "eval") {
              results.push([null, await server.eval(op.script, op.numkeys, ...op.args)]);
            } else {
              results.push([null, await server.evalsha(op.sha1, op.numkeys, ...op.args)]);
            }
          } catch (err) {
            results.push([err instanceof Error ? err : new Error(String(err)), null]);
          }
        }
        return results;
      },
    };
  }

  async ping(): Promise<string> {
    this.pingCount += 1;
    if (this.pingResponse instanceof Error) throw this.pingResponse;
    return this.pingResponse;
  }

  async quit(): Promise<string> {
    this.status = "end";
    return "OK";
  }

  disconnect(): void {
    this.status = "end";
  }
}

describe("Redis store resilience, readiness caching, TTLs, and active-room utilization", () => {
  beforeEach(() => {
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetMemoryStoreForTests();
  });

  it("caches external Redis readiness probes for 3s and deduplicates concurrent /api/ready calls", async () => {
    let resolveProbe: (() => void) | null = null;
    const checkReadiness = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        resolveProbe = resolve;
      });
      return {
        ready: true,
        activeRooms: 12,
        maxRooms: 250,
        atCapacity: false,
        utilizationPercent: 4.8,
      };
    });
    const externalAdapter: RelayStoreAdapter = {
      mode: "redis",
      isExternal: true,
      get: async () => null,
      getWithMetadata: async () => null,
      set: async () => ({ modified: true }),
      delete: async () => {},
      list: async () => ({ blobs: [] }),
      checkReadiness,
      getLastKnownReady: () => true,
      close: async () => {},
    };
    setStoreForTests(externalAdapter);

    // Launch 5 concurrent readiness checks -> must deduplicate into 1 checkReadiness() call
    const concurrentPromises = Array.from({ length: 5 }, () =>
      checkRoomStoreHealthMetadata(100_000),
    );
    await Promise.resolve();
    expect(checkReadiness).toHaveBeenCalledTimes(1);
    (resolveProbe as (() => void) | null)?.();
    const concurrentResults = await Promise.all(concurrentPromises);
    for (const result of concurrentResults) {
      expect(result).toEqual({
        type: "redis",
        ready: true,
        activeRooms: 12,
        maxRooms: 250,
        atCapacity: false,
        utilizationPercent: 4.8,
      });
    }

    // Sequential call within 3000ms cache TTL reuses cached snapshot without calling checkReadiness()
    const cachedResult = await checkRoomStoreHealthMetadata(102_999);
    expect(cachedResult).toEqual(concurrentResults[0]);
    expect(checkReadiness).toHaveBeenCalledTimes(1);

    // Synchronous getRoomStoreHealthMetadata & /api/health return cached capacity without probing
    const syncMeta = getRoomStoreHealthMetadata(102_999);
    expect(syncMeta).toEqual({
      type: "redis",
      ready: true,
      activeRooms: 12,
      maxRooms: 250,
      atCapacity: false,
      utilizationPercent: 4.8,
    });
    const healthRes = handleHealthRequest(
      new Request("http://localhost:8080/api/health", { method: "GET" }),
      { now: () => 102_999 },
    );
    expect(healthRes.status).toBe(200);
    const healthBody = (await healthRes.json()) as HealthResponseBody;
    expect(healthBody.store).toEqual(syncMeta);
    expect(checkReadiness).toHaveBeenCalledTimes(1);

    // After 3000ms TTL expires, next check re-probes Redis
    checkReadiness.mockResolvedValueOnce({
      ready: true,
      activeRooms: 20,
      maxRooms: 250,
      atCapacity: false,
      utilizationPercent: 8,
    });
    const refreshed = await checkRoomStoreHealthMetadata(103_000);
    expect(checkReadiness).toHaveBeenCalledTimes(2);
    expect(refreshed.activeRooms).toBe(20);
    expect(refreshed.utilizationPercent).toBe(8);
  });

  it("configures default Redis client options with connectTimeout, keepAlive, TLS, and READONLY reconnectOnError", () => {
    const plainOpts = buildDefaultRedisClientOptions("redis://127.0.0.1:6379");
    expect(plainOpts.connectTimeout).toBe(DEFAULT_CONNECT_TIMEOUT_MS);
    expect(plainOpts.keepAlive).toBe(DEFAULT_KEEP_ALIVE_MS);
    expect(plainOpts.commandTimeout).toBe(DEFAULT_COMMAND_TIMEOUT_MS);
    expect(plainOpts.maxRetriesPerRequest).toBe(2);
    expect(plainOpts.enableReadyCheck).toBe(true);
    expect(plainOpts.tls).toBeUndefined();
    expect(typeof plainOpts.reconnectOnError).toBe("function");

    const reconnect = plainOpts.reconnectOnError as (err: Error) => boolean;
    expect(reconnect(new Error("READONLY You can't write against a read only replica."))).toBe(
      true,
    );
    expect(
      reconnect(new Error("WRONGTYPE Operation against a key holding the wrong kind of value")),
    ).toBe(false);

    const tlsOpts = buildDefaultRedisClientOptions("rediss://user:pass@redis.example.com:6380");
    expect(tlsOpts.tls).toEqual({});
    expect(tlsOpts.connectTimeout).toBe(DEFAULT_CONNECT_TIMEOUT_MS);
    expect(tlsOpts.keepAlive).toBe(DEFAULT_KEEP_ALIVE_MS);

    // Verify createDefaultRedisClient applies those options to an ioredis instance
    const client = createDefaultRedisClient("redis://127.0.0.1:6379");
    try {
      expect(client.options.connectTimeout).toBe(DEFAULT_CONNECT_TIMEOUT_MS);
      expect(client.options.keepAlive).toBe(DEFAULT_KEEP_ALIVE_MS);
      expect(typeof client.options.reconnectOnError).toBe("function");
      expect(
        client.options.reconnectOnError?.(new Error("READONLY replica cannot accept writes")),
      ).toBe(true);
    } finally {
      client.disconnect(false);
    }
  });

  it("uses EVALSHA for repeated Lua operations and reloads automatically on NOSCRIPT (single and pipelined)", async () => {
    const redis = new EvalshaFakeRedis();
    const store = createRedisRelayStore("redis://127.0.0.1:6379", { client: redis });

    expect(isNoScriptError(new Error("NOSCRIPT No matching script. Please use EVAL."))).toBe(true);
    expect(isNoScriptError(new Error("WRONGTYPE bad type"))).toBe(false);

    // First set() hits NOSCRIPT once and reloads via eval()
    await store.set("room:SHA1:meta", '{"hostToken":"t1"}');
    expect(redis.evalshaCount).toBe(1);
    expect(redis.noscriptCount).toBe(1);
    expect(redis.evalCount).toBe(1);

    // Repeated set() uses EVALSHA directly without sending Lua source again
    await store.set("room:SHA2:meta", '{"hostToken":"t2"}');
    await store.set("room:SHA3:meta", '{"hostToken":"t3"}');
    expect(redis.evalshaCount).toBe(3);
    expect(redis.evalCount).toBe(1);

    // incrBy, list, delete, checkReadiness all reload once then hit EVALSHA
    await store.incrBy?.("room:SHA1:seq", 1);
    await store.incrBy?.("room:SHA1:seq", 1);
    await store.list({ prefix: "room:SHA1:" });
    await store.list({ prefix: "room:SHA1:" });
    await store.checkReadiness();
    await store.checkReadiness();
    await store.delete("room:SHA3:meta");
    await store.delete("room:SHA2:meta");

    const evalCountAfterWarmup = redis.evalCount;
    expect(evalCountAfterWarmup).toBe(5); // 1 per distinct Lua script (CAS, INCR, LIST, PRUNE, DEL)

    // Pipelined mdel uses EVALSHA with zero extra eval() when script is cached
    await store.set("room:SHA1:inbox:1", '{"id":"1"}');
    await store.set("room:SHA1:inbox:2", '{"id":"2"}');
    await store.mdel?.(["room:SHA1:inbox:1", "room:SHA1:inbox:2"]);
    expect(redis.evalCount).toBe(evalCountAfterWarmup);

    // After SCRIPT FLUSH, pipelined mdel hits NOSCRIPT and automatically reloads via pipeline.eval
    redis.flushScripts();
    await store.set("room:SHA1:inbox:3", '{"id":"3"}');
    const evalsBeforeFlushMdel = redis.evalCount;
    await store.mdel?.(["room:SHA1:inbox:3"]);
    expect(redis.evalCount).toBe(evalsBeforeFlushMdel + 1);
    expect(await store.get("room:SHA1:inbox:3")).toBeNull();

    // Non-NOSCRIPT errors from evalsha propagate without falling back to eval
    redis.injectEvalshaError = new Error("READONLY You can't write against a read only replica.");
    const evalsBeforeError = redis.evalCount;
    await expect(store.set("room:SHA1:inbox:4", '{"id":"4"}')).rejects.toThrow(/READONLY/);
    expect(redis.evalCount).toBe(evalsBeforeError);

    redis.injectEvalshaError = null;
    await store.close();
  });

  it("assigns 90,000ms TTL to closed:<code> tombstones while preserving room and rate-limit TTLs", async () => {
    const config: TtlConfig = {
      roomTtlMs: 2 * 60 * 60 * 1000,
      idleRoomTtlMs: 15 * 60 * 1000,
      closedRoomTombstoneTtlMs: CLOSED_ROOM_TOMBSTONE_TTL_MS,
      hostOpenRateLimitWindowMs: 10 * 60 * 1000,
      clientRegisterRateWindowMs: 60 * 1000,
      clientSendRateWindowMs: 10 * 1000,
    };

    expect(DEFAULT_CLOSED_ROOM_TOMBSTONE_TTL_MS).toBe(90_000);
    expect(resolveKeyTtlMs("closed:ABCD", config)).toBe(90_000);
    expect(resolveKeyTtlMs("room:ABCD:meta", config)).toBe(2 * 60 * 60 * 1000);
    expect(resolveKeyTtlMs("ratelimit:host_open:1.2.3.4", config)).toBe(10 * 60 * 1000);
    expect(resolveKeyTtlMs("ratelimit:client_register:1.2.3.4", config)).toBe(60 * 1000);
    expect(resolveKeyTtlMs("room:ABCD:ratelimit:reg_ip:1.2.3.4", config)).toBe(60 * 1000);
    expect(resolveKeyTtlMs("room:ABCD:ratelimit:send:p1", config)).toBe(10 * 1000);

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"));
    const redis = new EvalshaFakeRedis();
    const store = createRedisRelayStore("redis://127.0.0.1:6379", {
      client: redis,
      closedRoomTombstoneTtlMs: CLOSED_ROOM_TOMBSTONE_TTL_MS,
    });

    await writeClosedRoomTombstone(store, "GONE1", Date.now());
    vi.advanceTimersByTime(89_000);
    expect(await store.get("closed:GONE1")).not.toBeNull();

    vi.advanceTimersByTime(1_001);
    expect(await store.get("closed:GONE1")).toBeNull();

    await store.close();
  });

  it("tracks active rooms in Redis without KEYS, prunes expired rooms, and reports utilization on /api/ready and /api/health", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"));

    const redis = new EvalshaFakeRedis();
    const store = createRedisRelayStore("redis://127.0.0.1:6379", {
      client: redis,
      maxRooms: 4,
      roomTtlMs: 2 * 60 * 60 * 1000,
      idleRoomTtlMs: 15 * 60 * 1000,
    });
    setStoreForTests(store);

    // Create 3 rooms (2 idle, 1 with a joined client -> 75% utilization)
    await store.set("room:RM01:meta", '{"hostToken":"t1"}');
    await store.set("room:RM02:meta", '{"hostToken":"t2"}');
    await store.set("room:RM03:meta", '{"hostToken":"t3"}');
    await store.set("room:RM03:client:p1", '{"token":"c1"}');

    const ready75 = await handleReadyRequest(
      new Request("http://localhost:8080/api/ready", { method: "GET" }),
    );
    expect(ready75.status).toBe(200);
    const ready75Body = (await ready75.json()) as ReadyResponseBody;
    expect(ready75Body.store).toEqual({
      type: "redis",
      ready: true,
      activeRooms: 3,
      maxRooms: 4,
      atCapacity: false,
      utilizationPercent: 75,
    });

    // Synchronous /api/health reports the exact cached utilization without extra PING
    const pingsBeforeHealth = redis.pingCount;
    const health75 = handleHealthRequest(
      new Request("http://localhost:8080/api/health", { method: "GET" }),
    );
    expect(health75.status).toBe(200);
    expect(((await health75.json()) as HealthResponseBody).store).toEqual(ready75Body.store);
    expect(redis.pingCount).toBe(pingsBeforeHealth);

    // Creating 4th room reaches 100% capacity -> /api/ready returns 503 after 3s cache expires
    await store.set("room:RM04:meta", '{"hostToken":"t4"}');
    vi.advanceTimersByTime(3_001);
    const readyFull = await handleReadyRequest(
      new Request("http://localhost:8080/api/ready", { method: "GET" }),
    );
    expect(readyFull.status).toBe(503);
    const readyFullBody = (await readyFull.json()) as ReadyResponseBody;
    expect(readyFullBody.store).toEqual({
      type: "redis",
      ready: false,
      activeRooms: 4,
      maxRooms: 4,
      atCapacity: true,
      utilizationPercent: 100,
    });

    // Deleting RM04 drops utilization back to 75% and restores readiness
    await store.delete("room:RM04:meta");
    vi.advanceTimersByTime(3_001);
    const afterDelete = await checkRoomStoreHealthMetadata();
    expect(afterDelete).toEqual({
      type: "redis",
      ready: true,
      activeRooms: 3,
      maxRooms: 4,
      atCapacity: false,
      utilizationPercent: 75,
    });

    // Advancing past 15m idle TTL expires RM01 and RM02; RM03 (has client) stays active -> 25%
    vi.advanceTimersByTime(15 * 60 * 1000);
    const afterIdleExpiry = await checkRoomStoreHealthMetadata();
    expect(afterIdleExpiry).toEqual({
      type: "redis",
      ready: true,
      activeRooms: 1,
      maxRooms: 4,
      atCapacity: false,
      utilizationPercent: 25,
    });
    expect(getRoomStoreHealthMetadata()).toEqual(afterIdleExpiry);

    // Emitting a Redis error immediately flips synchronous health ready -> false while keeping count
    redis.emit("error", new Error("ECONNRESET"));
    expect(getRoomStoreHealthMetadata()).toEqual({
      type: "redis",
      ready: false,
      activeRooms: 1,
      maxRooms: 4,
      atCapacity: false,
      utilizationPercent: 25,
    });

    expect(redis.keysCommandCalled).toBe(false);
    await store.close();
  });
});
