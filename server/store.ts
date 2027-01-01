import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { logRelayDiagnostic, type RelayStoreMode } from "./relayLogger.js";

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
  list(options?: { prefix?: string }): Promise<BlobListResult>;
  checkHealth?(): Promise<boolean>;
}

interface RelayStoreReadiness {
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
  close(): Promise<void>;
}

export interface RedisPipelineLike {
  hget(key: string, field: string): this;
  eval(script: string, numkeys: number, ...args: Array<string | number>): this;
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

const ROOM_KEY_PREFIX = "room:";
const ROOM_INBOX_SEGMENT = "inbox:";
const ROOM_PRESENCE_SEGMENT = "presence:";
const ROOM_CLIENT_SEGMENT = "client:";
const ROOM_SNAPSHOT_SEGMENT = "snapshot:";
const ROOM_OUTBOX_SEGMENT = "outbox:";
const HOST_OPEN_RATE_LIMIT_PREFIX = "ratelimit:host_open:";
const CLIENT_REGISTER_RATE_LIMIT_PREFIX = "ratelimit:client_register:";
const ROOM_REG_IP_RATE_LIMIT_SEGMENT = "ratelimit:reg_ip:";
const ROOM_SEND_RATE_LIMIT_SEGMENT = "ratelimit:send:";

const DEFAULT_KEY_PREFIX = "namesis:";
const DEFAULT_ROOM_TTL_MS = 2 * 60 * 60 * 1000;
const DEFAULT_IDLE_ROOM_TTL_MS = 15 * 60 * 1000;
const DEFAULT_HOST_OPEN_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_CLIENT_REGISTER_RATE_WINDOW_MS = 60 * 1000;
const DEFAULT_CLIENT_SEND_RATE_WINDOW_MS = 10 * 1000;
const DEFAULT_PING_TIMEOUT_MS = 2_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 5_000;

/**
 * Atomic compare-and-set write with native TTL and per-room Set indexing.
 *
 * KEYS[1]: blob hash key ({v, e})
 * KEYS[2]: optional auxiliary key (idx:client when auxMode=="meta", or meta blob key when auxMode=="client")
 * KEYS[indexStart..#KEYS]: per-room index Set keys to SADD logicalKey into
 *
 * ARGV[1]: string value
 * ARGV[2]: new ETag string
 * ARGV[3]: "always" | "onlyIfNew" | "onlyIfMatch"
 * ARGV[4]: expected ETag (for onlyIfMatch)
 * ARGV[5]: ttlMs (integer > 0)
 * ARGV[6]: logical key stored in index Sets
 * ARGV[7]: indexTtlMs (integer > 0)
 * ARGV[8]: auxMode ("none" | "meta" | "client")
 * ARGV[9]: idleTtlMs (integer > 0, used when auxMode=="meta" and SCARD(idx:client)==0)
 */
const CAS_SET_LUA = `
local blobKey = KEYS[1]
local value = ARGV[1]
local newEtag = ARGV[2]
local mode = ARGV[3]
local expectedEtag = ARGV[4]
local ttlMs = tonumber(ARGV[5])
local logicalKey = ARGV[6]
local indexTtlMs = tonumber(ARGV[7])
local auxMode = ARGV[8]
local idleTtlMs = tonumber(ARGV[9])

local currentEtag = redis.call('HGET', blobKey, 'e')
if mode == 'onlyIfNew' then
  if currentEtag ~= false then
    return 0
  end
elseif mode == 'onlyIfMatch' then
  if currentEtag == false or currentEtag ~= expectedEtag then
    return 0
  end
end

local effectiveTtlMs = ttlMs
local indexStart = 2
if auxMode == 'meta' then
  indexStart = 3
  if idleTtlMs and idleTtlMs > 0 and redis.call('SCARD', KEYS[2]) == 0 then
    effectiveTtlMs = idleTtlMs
  end
elseif auxMode == 'client' then
  indexStart = 3
  if ttlMs and ttlMs > 0 and redis.call('EXISTS', KEYS[2]) == 1 then
    redis.call('PEXPIRE', KEYS[2], ttlMs)
  end
end

redis.call('HSET', blobKey, 'v', value, 'e', newEtag)
if effectiveTtlMs and effectiveTtlMs > 0 then
  redis.call('PEXPIRE', blobKey, effectiveTtlMs)
end

for i = indexStart, #KEYS do
  redis.call('SADD', KEYS[i], logicalKey)
  if indexTtlMs and indexTtlMs > 0 then
    local curTtl = redis.call('PTTL', KEYS[i])
    if curTtl < indexTtlMs then
      redis.call('PEXPIRE', KEYS[i], indexTtlMs)
    end
  end
end

return 1
`;

/**
 * Atomic delete removing both the blob key and its entries from per-room index Sets.
 */
const DELETE_LUA = `
redis.call('DEL', KEYS[1])
local logicalKey = ARGV[1]
for i = 2, #KEYS do
  redis.call('SREM', KEYS[i], logicalKey)
end
return 1
`;

/**
 * Atomic integer increment on hash field `v` with fresh ETag `e`, fixed-window
 * non-sliding TTL (applied only when PTTL < 0), and per-room Set indexing.
 *
 * KEYS[1]: blob hash key ({v, e})
 * KEYS[2..#KEYS]: per-room index Set keys to SADD logicalKey into
 *
 * ARGV[1]: integer delta
 * ARGV[2]: new ETag string
 * ARGV[3]: ttlMs (integer > 0, applied only when key has no active TTL)
 * ARGV[4]: logical key stored in index Sets
 * ARGV[5]: indexTtlMs (integer > 0)
 */
const INCR_BY_LUA = `
local blobKey = KEYS[1]
local delta = tonumber(ARGV[1])
local newEtag = ARGV[2]
local ttlMs = tonumber(ARGV[3])
local logicalKey = ARGV[4]
local indexTtlMs = tonumber(ARGV[5])

local nextVal = redis.call('HINCRBY', blobKey, 'v', delta)
redis.call('HSET', blobKey, 'e', newEtag)

if ttlMs and ttlMs > 0 then
  local curTtl = redis.call('PTTL', blobKey)
  if curTtl < 0 then
    redis.call('PEXPIRE', blobKey, ttlMs)
  end
end

for i = 2, #KEYS do
  redis.call('SADD', KEYS[i], logicalKey)
  if indexTtlMs and indexTtlMs > 0 then
    local curSetTtl = redis.call('PTTL', KEYS[i])
    if curSetTtl < indexTtlMs then
      redis.call('PEXPIRE', KEYS[i], indexTtlMs)
    end
  end
end

return nextVal
`;

/**
 * Bounded per-room Set listing without calling KEYS.
 * Verifies each member still exists and lazily prunes expired members.
 */
const LIST_SET_LUA = `
local setKey = KEYS[1]
local blobPrefix = ARGV[1]
local matchPrefix = ARGV[2]
local members = redis.call('SMEMBERS', setKey)
local result = {}
local matchLen = #matchPrefix
for i = 1, #members do
  local member = members[i]
  if matchLen == 0 or string.sub(member, 1, matchLen) == matchPrefix then
    if redis.call('EXISTS', blobPrefix .. member) == 1 then
      result[#result + 1] = member
    else
      redis.call('SREM', setKey, member)
    end
  end
end
return result
`;

interface ParsedRoomKey {
  readonly code: string;
  readonly rest: string;
}

function parseRoomKey(key: string): ParsedRoomKey | null {
  if (!key.startsWith(ROOM_KEY_PREFIX)) {
    return null;
  }
  const codeEnd = key.indexOf(":", ROOM_KEY_PREFIX.length);
  if (codeEnd <= ROOM_KEY_PREFIX.length) {
    return null;
  }
  const code = key.slice(ROOM_KEY_PREFIX.length, codeEnd);
  const rest = key.slice(codeEnd + 1);
  return { code, rest };
}

function roomHashTag(code: string): string {
  return `{room:${code}}`;
}

function buildBlobKey(keyPrefix: string, key: string): string {
  const parsed = parseRoomKey(key);
  if (parsed) {
    return `${keyPrefix}${roomHashTag(parsed.code)}:blob:${key}`;
  }
  return `${keyPrefix}blob:${key}`;
}

function buildRoomBlobPrefix(keyPrefix: string, code: string): string {
  return `${keyPrefix}${roomHashTag(code)}:blob:`;
}

function buildRoomIndexKey(keyPrefix: string, code: string, suffix: string): string {
  return `${keyPrefix}${roomHashTag(code)}:idx:${suffix}`;
}

function resolveIndexKeysForKey(keyPrefix: string, key: string): string[] {
  const parsed = parseRoomKey(key);
  if (!parsed) {
    return [];
  }
  const { code, rest } = parsed;
  const keys = [buildRoomIndexKey(keyPrefix, code, "all")];
  if (rest.startsWith(ROOM_INBOX_SEGMENT)) {
    keys.push(buildRoomIndexKey(keyPrefix, code, "inbox"));
  } else if (rest.startsWith(ROOM_PRESENCE_SEGMENT)) {
    keys.push(buildRoomIndexKey(keyPrefix, code, "presence"));
  } else if (rest.startsWith(ROOM_CLIENT_SEGMENT)) {
    keys.push(buildRoomIndexKey(keyPrefix, code, "client"));
  } else if (rest.startsWith(ROOM_SNAPSHOT_SEGMENT)) {
    keys.push(buildRoomIndexKey(keyPrefix, code, "snapshot"));
  } else if (rest.startsWith(ROOM_OUTBOX_SEGMENT)) {
    keys.push(buildRoomIndexKey(keyPrefix, code, "outbox"));
    const senderEnd = rest.indexOf(":", ROOM_OUTBOX_SEGMENT.length);
    if (senderEnd > ROOM_OUTBOX_SEGMENT.length) {
      const encodedSender = rest.slice(ROOM_OUTBOX_SEGMENT.length, senderEnd);
      keys.push(buildRoomIndexKey(keyPrefix, code, `outbox:${encodedSender}`));
    }
  }
  return keys;
}

function resolveListTarget(
  keyPrefix: string,
  prefix: string,
): { setKey: string; blobPrefix: string; matchPrefix: string } | null {
  const parsed = parseRoomKey(prefix);
  if (!parsed) {
    return null;
  }
  const { code, rest } = parsed;
  const blobPrefix = buildRoomBlobPrefix(keyPrefix, code);
  if (rest.length === 0) {
    return { setKey: buildRoomIndexKey(keyPrefix, code, "all"), blobPrefix, matchPrefix: "" };
  }
  if (rest.startsWith(ROOM_INBOX_SEGMENT)) {
    return {
      setKey: buildRoomIndexKey(keyPrefix, code, "inbox"),
      blobPrefix,
      matchPrefix: rest.length === ROOM_INBOX_SEGMENT.length ? "" : prefix,
    };
  }
  if (rest.startsWith(ROOM_PRESENCE_SEGMENT)) {
    return {
      setKey: buildRoomIndexKey(keyPrefix, code, "presence"),
      blobPrefix,
      matchPrefix: rest.length === ROOM_PRESENCE_SEGMENT.length ? "" : prefix,
    };
  }
  if (rest.startsWith(ROOM_CLIENT_SEGMENT)) {
    return {
      setKey: buildRoomIndexKey(keyPrefix, code, "client"),
      blobPrefix,
      matchPrefix: rest.length === ROOM_CLIENT_SEGMENT.length ? "" : prefix,
    };
  }
  if (rest.startsWith(ROOM_SNAPSHOT_SEGMENT)) {
    return {
      setKey: buildRoomIndexKey(keyPrefix, code, "snapshot"),
      blobPrefix,
      matchPrefix: rest.length === ROOM_SNAPSHOT_SEGMENT.length ? "" : prefix,
    };
  }
  if (rest.startsWith(ROOM_OUTBOX_SEGMENT)) {
    if (rest.length === ROOM_OUTBOX_SEGMENT.length) {
      return {
        setKey: buildRoomIndexKey(keyPrefix, code, "outbox"),
        blobPrefix,
        matchPrefix: "",
      };
    }
    const senderEnd = rest.indexOf(":", ROOM_OUTBOX_SEGMENT.length);
    if (senderEnd > ROOM_OUTBOX_SEGMENT.length) {
      const encodedSender = rest.slice(ROOM_OUTBOX_SEGMENT.length, senderEnd);
      return {
        setKey: buildRoomIndexKey(keyPrefix, code, `outbox:${encodedSender}`),
        blobPrefix,
        matchPrefix: senderEnd === rest.length - 1 ? "" : prefix,
      };
    }
    return {
      setKey: buildRoomIndexKey(keyPrefix, code, "outbox"),
      blobPrefix,
      matchPrefix: prefix,
    };
  }
  return {
    setKey: buildRoomIndexKey(keyPrefix, code, "all"),
    blobPrefix,
    matchPrefix: prefix,
  };
}

interface TtlConfig {
  readonly roomTtlMs: number;
  readonly idleRoomTtlMs: number;
  readonly hostOpenRateLimitWindowMs: number;
  readonly clientRegisterRateWindowMs: number;
  readonly clientSendRateWindowMs: number;
}

function resolveKeyTtlMs(key: string, config: TtlConfig): number {
  if (key.startsWith(HOST_OPEN_RATE_LIMIT_PREFIX)) {
    return config.hostOpenRateLimitWindowMs;
  }
  if (key.startsWith(CLIENT_REGISTER_RATE_LIMIT_PREFIX)) {
    return config.clientRegisterRateWindowMs;
  }
  const parsed = parseRoomKey(key);
  if (parsed) {
    if (parsed.rest.startsWith(ROOM_REG_IP_RATE_LIMIT_SEGMENT)) {
      return config.clientRegisterRateWindowMs;
    }
    if (parsed.rest.startsWith(ROOM_SEND_RATE_LIMIT_SEGMENT)) {
      return config.clientSendRateWindowMs;
    }
    return config.roomTtlMs;
  }
  return config.roomTtlMs;
}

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

function createDefaultRedisClient(url: string): RedisClientLike {
  const isTls = url.trim().toLowerCase().startsWith("rediss://");
  const client = new Redis(url, {
    maxRetriesPerRequest: 2,
    enableReadyCheck: true,
    commandTimeout: DEFAULT_COMMAND_TIMEOUT_MS,
    ...(isTls ? { tls: {} } : {}),
  });
  return client as unknown as RedisClientLike;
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
  const ttlConfig: TtlConfig = {
    roomTtlMs: Math.max(1, options?.roomTtlMs ?? DEFAULT_ROOM_TTL_MS),
    idleRoomTtlMs: Math.max(1, options?.idleRoomTtlMs ?? DEFAULT_IDLE_ROOM_TTL_MS),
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

  const client: RedisClientLike = options?.client ?? createDefaultRedisClient(url);
  let closed = false;
  let lastKnownReady = client.status === undefined || client.status === "ready";

  if (typeof client.on === "function") {
    client.on("ready", () => {
      if (!closed) {
        lastKnownReady = true;
      }
    });
    client.on("end", () => {
      lastKnownReady = false;
    });
    client.on("close", () => {
      lastKnownReady = false;
    });
    client.on("error", (err: unknown) => {
      lastKnownReady = false;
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
    await client.eval(DELETE_LUA, keys.length, ...keys, key);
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

      const result = await client.eval(
        CAS_SET_LUA,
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
        const pipeline = client.pipeline();
        for (const key of keys) {
          const blobKey = buildBlobKey(keyPrefix, key);
          const indexKeys = resolveIndexKeysForKey(keyPrefix, key);
          const evalKeys = [blobKey, ...indexKeys];
          pipeline.eval(DELETE_LUA, evalKeys.length, ...evalKeys, key);
        }
        assertPipelineResults(await pipeline.exec());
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

      const result = await client.eval(
        INCR_BY_LUA,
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

    async list(listOptions?: { prefix?: string }): Promise<BlobListResult> {
      const prefix = listOptions?.prefix ?? "";
      const target = resolveListTarget(keyPrefix, prefix);
      if (!target) {
        return { blobs: [] };
      }
      const rawMembers = await client.eval(
        LIST_SET_LUA,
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
      const readinessResult = (ready: boolean): RelayStoreReadiness => ({
        ready,
        activeRooms: 0,
        maxRooms: 0,
        atCapacity: false,
        utilizationPercent: 0,
      });
      if (closed) {
        lastKnownReady = false;
        return readinessResult(false);
      }
      if (
        client.status === "end" ||
        client.status === "close" ||
        client.status === "reconnecting"
      ) {
        lastKnownReady = false;
        return readinessResult(false);
      }
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        const pong = await Promise.race([
          client.ping(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(new Error("Redis PING timed out"));
            }, pingTimeoutMs);
            timer.unref?.();
          }),
        ]);
        const ready = typeof pong === "string" && pong.toUpperCase() === "PONG";
        lastKnownReady = ready;
        return readinessResult(ready);
      } catch (err) {
        lastKnownReady = false;
        logRelayDiagnostic("server.store.redis_ping", err, {
          level: "warn",
          subsystem: "redis_store",
          failureStage: "readiness_ping",
        });
        return readinessResult(false);
      } finally {
        if (timer !== null) {
          clearTimeout(timer);
        }
      }
    },

    getLastKnownReady(): boolean {
      return !closed && lastKnownReady;
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      lastKnownReady = false;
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
