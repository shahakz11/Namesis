import { randomUUID } from "node:crypto";
import { logRelayDiagnostic, type RelayStoreMode } from "./relayLogger.js";
import {
  buildActiveRoomsIndexKey,
  buildBlobKey,
  buildRoomBlobPrefix,
  buildRoomIndexKey,
  CAS_SET_SCRIPT,
  createDefaultRedisClient,
  DEFAULT_CLOSED_ROOM_TOMBSTONE_TTL_MS,
  DELETE_SCRIPT,
  evalCachedScript,
  INBOX_QUOTA_DECREMENT_SCRIPT,
  INBOX_QUOTA_RECONCILE_SCRIPT,
  INBOX_QUOTA_RESERVE_SCRIPT,
  INCR_BY_SCRIPT,
  isNoScriptError,
  LIST_SET_SCRIPT,
  PRUNE_ACTIVE_ROOMS_SCRIPT,
  parseRoomKey,
  ROOM_CLIENT_SEGMENT,
  ROOM_INBOX_SEGMENT,
  ROOM_KEY_PREFIX,
  resolveIndexKeysForKey,
  resolveKeyTtlMs,
  resolveListTarget,
  type TtlConfig,
} from "./storeRedisHelpers.js";

export interface BlobGetWithMetadataResult {
  data: string;
  etag?: string;
}

export interface BlobGetObjectWithMetadataResult<T = unknown> {
  data: T | null;
  etag?: string;
}

export interface BlobSetOptions {
  onlyIfNew?: boolean;
  onlyIfMatch?: string;
}

export interface BlobWriteResult {
  modified: boolean;
}

export interface BlobListResult {
  blobs: Array<{ key: string }>;
}

type InboxQuotaReserveResult =
  | { status: "reserved"; total: number; senderCount: number }
  | { status: "inbox_full" }
  | { status: "sender_quota_exceeded" };

export interface BlobStoreLike {
  readonly storeType?: RelayStoreMode;
  get(key: string): Promise<string | null>;
  getWithMetadata(key: string): Promise<BlobGetWithMetadataResult | null>;
  set(key: string, value: string, options?: BlobSetOptions): Promise<BlobWriteResult>;
  getObject?<T = unknown>(key: string): Promise<T | null>;
  getObjectWithMetadata?<T = unknown>(
    key: string,
  ): Promise<BlobGetObjectWithMetadataResult<T> | null>;
  setObject?<T = unknown>(
    key: string,
    value: T,
    options?: BlobSetOptions,
  ): Promise<BlobWriteResult>;
  mget?(keys: readonly string[]): Promise<Array<string | null>>;
  mgetObjects?<T = unknown>(keys: readonly string[]): Promise<Array<T | null>>;
  delete(key: string): Promise<void>;
  mdel?(keys: readonly string[]): Promise<void>;
  incrBy?(key: string, delta: number, options?: { ttlMs?: number }): Promise<number>;
  reserveInboxQuota?(
    code: string,
    senderTag: string,
    maxTotal: number,
    maxPerSender: number,
  ): Promise<InboxQuotaReserveResult>;
  decrementInboxQuota?(
    code: string,
    totalDelta: number,
    senderTagDeltas: Readonly<Record<string, number>>,
  ): Promise<void>;
  reconcileInboxQuota?(code: string): Promise<void>;
  list(options?: { prefix?: string }): Promise<BlobListResult>;
  checkHealth?(): Promise<boolean>;
}

export interface RelayStoreReadiness {
  readonly ready: boolean;
  readonly activeRooms?: number;
  readonly maxRooms?: number;
  readonly atCapacity?: boolean;
  readonly utilizationPercent?: number;
}

export interface RelayStoreAdapter extends BlobStoreLike {
  readonly mode: RelayStoreMode;
  readonly isExternal: boolean;
  checkReadiness(): Promise<RelayStoreReadiness>;
  getLastKnownReady?(): boolean;
  getLastKnownReadiness?(): RelayStoreReadiness;
  close(): Promise<void>;
}

export interface RedisPipelineLike {
  hget(key: string, field: string): this;
  eval(script: string, numkeys: number, ...args: Array<string | number>): this;
  evalsha?(sha1: string, numkeys: number, ...args: Array<string | number>): this;
  exec(): Promise<Array<[Error | null, unknown]> | null>;
}

export interface RedisPubSubClientLike {
  readonly status?: string;
  publish(channel: string, message: string): Promise<number>;
  subscribe(...channels: string[]): Promise<unknown>;
  unsubscribe(...channels: string[]): Promise<unknown>;
  duplicate?(options?: Record<string, unknown>): RedisPubSubClientLike;
  quit(): Promise<string>;
  disconnect(reconnect?: boolean): void;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface RedisClientLike {
  readonly status?: string;
  hget(key: string, field: string): Promise<string | null>;
  hmget(key: string, ...fields: string[]): Promise<Array<string | null>>;
  eval(script: string, numkeys: number, ...args: Array<string | number>): Promise<unknown>;
  evalsha?(sha1: string, numkeys: number, ...args: Array<string | number>): Promise<unknown>;
  pipeline?(): RedisPipelineLike;
  publish?(channel: string, message: string): Promise<number>;
  subscribe?(...channels: string[]): Promise<unknown>;
  unsubscribe?(...channels: string[]): Promise<unknown>;
  duplicate?(options?: Record<string, unknown>): RedisPubSubClientLike;
  ping(): Promise<string>;
  quit(): Promise<string>;
  disconnect(reconnect?: boolean): void;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface CreateRedisRelayStoreOptions {
  readonly client?: RedisClientLike;
  readonly keyPrefix?: string;
  readonly roomTtlMs?: number;
  readonly idleRoomTtlMs?: number;
  readonly closedRoomTombstoneTtlMs?: number;
  readonly maxRooms?: number;
  readonly activeRoomPruneMaxScan?: number;
  readonly hostOpenRateLimitWindowMs?: number;
  readonly clientRegisterRateWindowMs?: number;
  readonly clientSendRateWindowMs?: number;
  readonly pingTimeoutMs?: number;
}

export interface CreateRelayStoreOptions extends CreateRedisRelayStoreOptions {
  readonly url?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly requireExternalStore?: boolean;
  readonly fallbackStore: RelayStoreAdapter;
}

const DEFAULT_KEY_PREFIX = "namesis:";
const DEFAULT_ROOM_TTL_MS = 2 * 60 * 60 * 1000;
const DEFAULT_IDLE_ROOM_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MAX_ROOMS = 250;
const DEFAULT_ACTIVE_ROOM_PRUNE_MAX_SCAN = 512;
const DEFAULT_HOST_OPEN_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_CLIENT_REGISTER_RATE_WINDOW_MS = 60 * 1000;
const DEFAULT_CLIENT_SEND_RATE_WINDOW_MS = 10 * 1000;
const DEFAULT_PING_TIMEOUT_MS = 2_000;

function createRedisEtag(): string {
  return `"redis-${randomUUID()}"`;
}

function assertPipelineResults(
  results: Array<[Error | null, unknown]> | null,
): Array<[Error | null, unknown]> {
  if (!results) {
    throw new Error("Redis pipeline execution returned null");
  }
  for (const [err] of results) {
    if (err !== null && err !== undefined) {
      throw err;
    }
  }
  return results;
}

function parseJsonSafe<T>(raw: string | null): T | null {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    // benign-catch: invalid JSON blob returns null to match storeMgetObjects semantics
    return null;
  }
}

function buildReadinessSnapshot(
  healthyConnection: boolean,
  activeRooms: number,
  maxRooms: number,
): RelayStoreReadiness {
  const safeActive = Math.max(0, Math.trunc(activeRooms));
  const atCapacity = safeActive >= maxRooms;
  const utilizationPercent =
    maxRooms > 0
      ? Math.min(100, Math.max(0, Math.round((safeActive / maxRooms) * 10000) / 100))
      : 100;
  return {
    ready: healthyConnection && !atCapacity,
    activeRooms: safeActive,
    maxRooms,
    atCapacity,
    utilizationPercent,
  };
}

async function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => {
            reject(new Error(timeoutMessage));
          },
          Math.max(1, timeoutMs),
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

export function resolveConfiguredRelayStoreUrl(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const primary = env["RELAY_STORE_URL"]?.trim();
  if (primary) return primary;
  const fallback = env["REDIS_URL"]?.trim();
  return fallback || null;
}

export function isExternalRelayStoreRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env["RELAY_REQUIRE_EXTERNAL_STORE"]?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

export function isRelayStoreAdapter(store: BlobStoreLike): store is RelayStoreAdapter {
  const candidate = store as Partial<RelayStoreAdapter>;
  return (
    typeof candidate.mode === "string" &&
    typeof candidate.isExternal === "boolean" &&
    typeof candidate.checkReadiness === "function" &&
    typeof candidate.close === "function"
  );
}

export function createRedisRelayStore(
  url: string,
  options?: CreateRedisRelayStoreOptions,
): RelayStoreAdapter {
  const keyPrefix = options?.keyPrefix ?? DEFAULT_KEY_PREFIX;
  const maxRooms = Math.max(1, Math.floor(options?.maxRooms ?? DEFAULT_MAX_ROOMS));
  const activeRoomPruneMaxScan = Math.max(
    1,
    Math.floor(options?.activeRoomPruneMaxScan ?? DEFAULT_ACTIVE_ROOM_PRUNE_MAX_SCAN),
  );
  const ttlConfig: TtlConfig = {
    roomTtlMs: Math.max(1, options?.roomTtlMs ?? DEFAULT_ROOM_TTL_MS),
    idleRoomTtlMs: Math.max(1, options?.idleRoomTtlMs ?? DEFAULT_IDLE_ROOM_TTL_MS),
    closedRoomTombstoneTtlMs: Math.max(
      1,
      options?.closedRoomTombstoneTtlMs ?? DEFAULT_CLOSED_ROOM_TOMBSTONE_TTL_MS,
    ),
    hostOpenRateLimitWindowMs: Math.max(
      1,
      options?.hostOpenRateLimitWindowMs ?? DEFAULT_HOST_OPEN_RATE_LIMIT_WINDOW_MS,
    ),
    clientRegisterRateWindowMs: Math.max(
      1,
      options?.clientRegisterRateWindowMs ?? DEFAULT_CLIENT_REGISTER_RATE_WINDOW_MS,
    ),
    clientSendRateWindowMs: Math.max(
      1,
      options?.clientSendRateWindowMs ?? DEFAULT_CLIENT_SEND_RATE_WINDOW_MS,
    ),
  };
  const pingTimeoutMs = Math.max(50, options?.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS);

  const client: RedisClientLike =
    options?.client ?? (createDefaultRedisClient(url) as unknown as RedisClientLike);
  let closed = false;
  let lastKnownReady = client.status === undefined || client.status === "ready";
  let lastKnownReadiness = buildReadinessSnapshot(lastKnownReady, 0, maxRooms);

  if (typeof client.on === "function") {
    client.on("ready", () => {
      if (!closed) {
        lastKnownReady = true;
        lastKnownReadiness = buildReadinessSnapshot(
          true,
          lastKnownReadiness.activeRooms ?? 0,
          maxRooms,
        );
      }
    });
    client.on("end", () => {
      lastKnownReady = false;
      lastKnownReadiness = buildReadinessSnapshot(
        false,
        lastKnownReadiness.activeRooms ?? 0,
        maxRooms,
      );
    });
    client.on("close", () => {
      lastKnownReady = false;
      lastKnownReadiness = buildReadinessSnapshot(
        false,
        lastKnownReadiness.activeRooms ?? 0,
        maxRooms,
      );
    });
    client.on("error", (err: unknown) => {
      lastKnownReady = false;
      lastKnownReadiness = buildReadinessSnapshot(
        false,
        lastKnownReadiness.activeRooms ?? 0,
        maxRooms,
      );
      logRelayDiagnostic("server.store.redis_error", err, {
        level: "warn",
        subsystem: "redis_store",
        failureStage: "connection",
      });
    });
  }

  const getSingle = async (key: string): Promise<string | null> => {
    const blobKey = buildBlobKey(keyPrefix, key);
    const value = await client.hget(blobKey, "v");
    return typeof value === "string" ? value : null;
  };

  const deleteSingle = async (key: string): Promise<void> => {
    const blobKey = buildBlobKey(keyPrefix, key);
    const indexKeys = resolveIndexKeysForKey(keyPrefix, key);
    const keys = [blobKey, ...indexKeys];
    await evalCachedScript(client, DELETE_SCRIPT, keys.length, ...keys, key);
  };

  const mgetKeys = async (keys: readonly string[]): Promise<Array<string | null>> => {
    if (keys.length === 0) return [];
    if (typeof client.pipeline === "function") {
      const pipeline = client.pipeline();
      for (const key of keys) {
        pipeline.hget(buildBlobKey(keyPrefix, key), "v");
      }
      const results = assertPipelineResults(await pipeline.exec());
      return results.map(([, value]) => (typeof value === "string" ? value : null));
    }
    return Promise.all(keys.map((key) => getSingle(key)));
  };

  const countActiveRooms = async (remainingTimeoutMs: number): Promise<number> => {
    if (remainingTimeoutMs <= 0) {
      return lastKnownReadiness.activeRooms ?? 0;
    }
    try {
      const rawCount = await raceWithTimeout(
        evalCachedScript(
          client,
          PRUNE_ACTIVE_ROOMS_SCRIPT,
          1,
          buildActiveRoomsIndexKey(keyPrefix),
          keyPrefix,
          activeRoomPruneMaxScan,
        ),
        remainingTimeoutMs,
        "Redis active-room prune timed out",
      );
      const parsedCount = Number(rawCount);
      if (Number.isFinite(parsedCount) && parsedCount >= 0) {
        return Math.trunc(parsedCount);
      }
      return lastKnownReadiness.activeRooms ?? 0;
    } catch (err) {
      logRelayDiagnostic("server.store.redis_active_rooms", err, {
        level: "warn",
        subsystem: "redis_store",
        failureStage: "readiness_active_rooms",
      });
      return lastKnownReadiness.activeRooms ?? 0;
    }
  };

  return {
    mode: "redis",
    isExternal: true,

    get: getSingle,

    async getWithMetadata(key: string): Promise<BlobGetWithMetadataResult | null> {
      const blobKey = buildBlobKey(keyPrefix, key);
      const [value, etag] = await client.hmget(blobKey, "v", "e");
      if (typeof value !== "string") {
        return null;
      }
      return {
        data: value,
        ...(typeof etag === "string" ? { etag } : {}),
      };
    },

    async set(key: string, value: string, setOptions?: BlobSetOptions): Promise<BlobWriteResult> {
      const blobKey = buildBlobKey(keyPrefix, key);
      const indexKeys = resolveIndexKeysForKey(keyPrefix, key);
      const ttlMs = resolveKeyTtlMs(key, ttlConfig);
      const newEtag = createRedisEtag();
      const mode = setOptions?.onlyIfNew
        ? "onlyIfNew"
        : setOptions?.onlyIfMatch !== undefined
          ? "onlyIfMatch"
          : "always";
      const expectedEtag = setOptions?.onlyIfMatch ?? "";

      const parsed = parseRoomKey(key);
      let auxMode: "none" | "meta" | "client" = "none";
      const keys: string[] = [blobKey];
      if (parsed && parsed.rest === "meta") {
        auxMode = "meta";
        keys.push(buildRoomIndexKey(keyPrefix, parsed.code, "client"));
      } else if (parsed?.rest.startsWith(ROOM_CLIENT_SEGMENT)) {
        auxMode = "client";
        keys.push(buildBlobKey(keyPrefix, `${ROOM_KEY_PREFIX}${parsed.code}:meta`));
      }
      keys.push(...indexKeys);

      const result = await evalCachedScript(
        client,
        CAS_SET_SCRIPT,
        keys.length,
        ...keys,
        value,
        newEtag,
        mode,
        expectedEtag,
        ttlMs,
        key,
        ttlConfig.roomTtlMs,
        auxMode,
        ttlConfig.idleRoomTtlMs,
      );

      return { modified: result === 1 || result === "1" };
    },

    mget: mgetKeys,

    async mgetObjects<T = unknown>(keys: readonly string[]): Promise<Array<T | null>> {
      const rawValues = await mgetKeys(keys);
      return rawValues.map((raw) => parseJsonSafe<T>(raw));
    },

    delete: deleteSingle,

    async mdel(keys: readonly string[]): Promise<void> {
      if (keys.length === 0) return;
      if (typeof client.pipeline === "function") {
        const keyEntries = keys.map((key) => {
          const blobKey = buildBlobKey(keyPrefix, key);
          const indexKeys = resolveIndexKeysForKey(keyPrefix, key);
          return { key, evalKeys: [blobKey, ...indexKeys] };
        });
        const pipeline = client.pipeline();
        const useEvalsha = typeof pipeline.evalsha === "function";
        for (const entry of keyEntries) {
          if (useEvalsha && pipeline.evalsha) {
            pipeline.evalsha(
              DELETE_SCRIPT.sha1,
              entry.evalKeys.length,
              ...entry.evalKeys,
              entry.key,
            );
          } else {
            pipeline.eval(
              DELETE_SCRIPT.source,
              entry.evalKeys.length,
              ...entry.evalKeys,
              entry.key,
            );
          }
        }
        const results = await pipeline.exec();
        if (useEvalsha && results) {
          const retryEntries: typeof keyEntries = [];
          for (let i = 0; i < results.length; i += 1) {
            const err = results[i]?.[0];
            if (err !== null && err !== undefined) {
              if (isNoScriptError(err)) {
                const entry = keyEntries[i];
                if (entry) retryEntries.push(entry);
              } else {
                throw err;
              }
            }
          }
          if (retryEntries.length > 0) {
            const retryPipeline = client.pipeline();
            for (const entry of retryEntries) {
              retryPipeline.eval(
                DELETE_SCRIPT.source,
                entry.evalKeys.length,
                ...entry.evalKeys,
                entry.key,
              );
            }
            assertPipelineResults(await retryPipeline.exec());
          }
          return;
        }
        assertPipelineResults(results);
        return;
      }
      await Promise.all(keys.map((key) => deleteSingle(key)));
    },

    async incrBy(key: string, delta: number, incrOptions?: { ttlMs?: number }): Promise<number> {
      const blobKey = buildBlobKey(keyPrefix, key);
      const indexKeys = resolveIndexKeysForKey(keyPrefix, key);
      const keys = [blobKey, ...indexKeys];
      const intDelta = Number.isFinite(delta) ? Math.trunc(delta) : 0;
      const newEtag = createRedisEtag();
      const ttlMs =
        typeof incrOptions?.ttlMs === "number" &&
        Number.isFinite(incrOptions.ttlMs) &&
        incrOptions.ttlMs > 0
          ? Math.max(1, Math.ceil(incrOptions.ttlMs))
          : resolveKeyTtlMs(key, ttlConfig);

      const result = await evalCachedScript(
        client,
        INCR_BY_SCRIPT,
        keys.length,
        ...keys,
        intDelta,
        newEtag,
        ttlMs,
        key,
        ttlConfig.roomTtlMs,
      );
      return Number(result);
    },

    async reserveInboxQuota(
      code: string,
      senderTag: string,
      maxTotal: number,
      maxPerSender: number,
    ): Promise<InboxQuotaReserveResult> {
      const logicalKey = `${ROOM_KEY_PREFIX}${code}:inbox_quota_counts`;
      const quotaKey = buildBlobKey(keyPrefix, logicalKey);
      const idxAllKey = buildRoomIndexKey(keyPrefix, code, "all");
      const idxInboxKey = buildRoomIndexKey(keyPrefix, code, "inbox");
      const blobPrefix = buildRoomBlobPrefix(keyPrefix, code);
      const inboxPrefix = `${ROOM_KEY_PREFIX}${code}:${ROOM_INBOX_SEGMENT}`;
      const raw = await evalCachedScript(
        client,
        INBOX_QUOTA_RESERVE_SCRIPT,
        3,
        quotaKey,
        idxAllKey,
        idxInboxKey,
        senderTag,
        Math.max(0, Math.trunc(maxTotal)),
        Math.max(0, Math.trunc(maxPerSender)),
        ttlConfig.roomTtlMs,
        logicalKey,
        ttlConfig.roomTtlMs,
        blobPrefix,
        inboxPrefix,
      );
      if (Array.isArray(raw)) {
        const status = raw[0];
        if (status === "inbox_full") {
          return { status: "inbox_full" };
        }
        if (status === "sender_quota_exceeded") {
          return { status: "sender_quota_exceeded" };
        }
        return {
          status: "reserved",
          total: Number(raw[1] ?? 0),
          senderCount: Number(raw[2] ?? 0),
        };
      }
      return { status: "reserved", total: 0, senderCount: 0 };
    },

    async decrementInboxQuota(
      code: string,
      totalDelta: number,
      senderTagDeltas: Readonly<Record<string, number>>,
    ): Promise<void> {
      const safeTotalDelta = Math.max(0, Math.trunc(totalDelta));
      const senderArgs: Array<string | number> = [];
      for (const [tag, count] of Object.entries(senderTagDeltas)) {
        const safeCount = Math.max(0, Math.trunc(count));
        if (safeCount > 0) {
          senderArgs.push(tag, safeCount);
        }
      }
      if (safeTotalDelta === 0 && senderArgs.length === 0) {
        return;
      }
      const logicalKey = `${ROOM_KEY_PREFIX}${code}:inbox_quota_counts`;
      const quotaKey = buildBlobKey(keyPrefix, logicalKey);
      const idxAllKey = buildRoomIndexKey(keyPrefix, code, "all");
      await evalCachedScript(
        client,
        INBOX_QUOTA_DECREMENT_SCRIPT,
        2,
        quotaKey,
        idxAllKey,
        safeTotalDelta,
        ttlConfig.roomTtlMs,
        logicalKey,
        ttlConfig.roomTtlMs,
        ...senderArgs,
      );
    },

    async reconcileInboxQuota(code: string): Promise<void> {
      const logicalKey = `${ROOM_KEY_PREFIX}${code}:inbox_quota_counts`;
      const quotaKey = buildBlobKey(keyPrefix, logicalKey);
      const idxAllKey = buildRoomIndexKey(keyPrefix, code, "all");
      const idxInboxKey = buildRoomIndexKey(keyPrefix, code, "inbox");
      const blobPrefix = buildRoomBlobPrefix(keyPrefix, code);
      const inboxPrefix = `${ROOM_KEY_PREFIX}${code}:${ROOM_INBOX_SEGMENT}`;
      await evalCachedScript(
        client,
        INBOX_QUOTA_RECONCILE_SCRIPT,
        3,
        quotaKey,
        idxAllKey,
        idxInboxKey,
        ttlConfig.roomTtlMs,
        logicalKey,
        ttlConfig.roomTtlMs,
        blobPrefix,
        inboxPrefix,
      );
    },

    async list(listOptions?: { prefix?: string }): Promise<BlobListResult> {
      const prefix = listOptions?.prefix ?? "";
      const target = resolveListTarget(keyPrefix, prefix);
      if (!target) {
        return { blobs: [] };
      }
      const rawMembers = await evalCachedScript(
        client,
        LIST_SET_SCRIPT,
        1,
        target.setKey,
        target.blobPrefix,
        target.matchPrefix,
      );
      if (!Array.isArray(rawMembers)) {
        return { blobs: [] };
      }
      const keys = rawMembers.filter((item): item is string => typeof item === "string").sort();
      return { blobs: keys.map((k) => ({ key: k })) };
    },

    async checkReadiness(): Promise<RelayStoreReadiness> {
      if (closed) {
        lastKnownReady = false;
        lastKnownReadiness = buildReadinessSnapshot(
          false,
          lastKnownReadiness.activeRooms ?? 0,
          maxRooms,
        );
        return lastKnownReadiness;
      }
      if (
        client.status === "end" ||
        client.status === "close" ||
        client.status === "reconnecting"
      ) {
        lastKnownReady = false;
        lastKnownReadiness = buildReadinessSnapshot(
          false,
          lastKnownReadiness.activeRooms ?? 0,
          maxRooms,
        );
        return lastKnownReadiness;
      }
      const deadline = Date.now() + pingTimeoutMs;
      try {
        const pong = await raceWithTimeout(client.ping(), pingTimeoutMs, "Redis PING timed out");
        const pingOk = typeof pong === "string" && pong.toUpperCase() === "PONG";
        if (!pingOk) {
          lastKnownReady = false;
          lastKnownReadiness = buildReadinessSnapshot(
            false,
            lastKnownReadiness.activeRooms ?? 0,
            maxRooms,
          );
          return lastKnownReadiness;
        }
        const activeRooms = await countActiveRooms(deadline - Date.now());
        lastKnownReadiness = buildReadinessSnapshot(true, activeRooms, maxRooms);
        lastKnownReady = lastKnownReadiness.ready;
        return lastKnownReadiness;
      } catch (err) {
        lastKnownReady = false;
        lastKnownReadiness = buildReadinessSnapshot(
          false,
          lastKnownReadiness.activeRooms ?? 0,
          maxRooms,
        );
        logRelayDiagnostic("server.store.redis_ping", err, {
          level: "warn",
          subsystem: "redis_store",
          failureStage: "readiness_ping",
        });
        return lastKnownReadiness;
      }
    },

    getLastKnownReady(): boolean {
      return !closed && lastKnownReady;
    },

    getLastKnownReadiness(): RelayStoreReadiness {
      return buildReadinessSnapshot(
        !closed && lastKnownReady,
        lastKnownReadiness.activeRooms ?? 0,
        maxRooms,
      );
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      lastKnownReady = false;
      lastKnownReadiness = buildReadinessSnapshot(
        false,
        lastKnownReadiness.activeRooms ?? 0,
        maxRooms,
      );
      try {
        await client.quit();
      } catch (err) {
        logRelayDiagnostic("server.store.redis_close", err, {
          level: "warn",
          subsystem: "redis_store",
          failureStage: "close",
        });
        try {
          client.disconnect(false);
        } catch {
          // benign-catch: disconnect fallback during shutdown may fail if socket is already closed
        }
      }
    },
  };
}

export function createRelayStore(options: CreateRelayStoreOptions): RelayStoreAdapter {
  const configuredUrl = options.url?.trim() || resolveConfiguredRelayStoreUrl(options.env);
  if (configuredUrl) {
    return createRedisRelayStore(configuredUrl, options);
  }
  if (options.requireExternalStore ?? isExternalRelayStoreRequired(options.env)) {
    throw new Error(
      "RELAY_REQUIRE_EXTERNAL_STORE is enabled, but neither RELAY_STORE_URL nor REDIS_URL is configured",
    );
  }
  return options.fallbackStore;
}
