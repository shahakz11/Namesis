import { createHash } from "node:crypto";
import { Redis, type RedisOptions } from "ioredis";

export const ROOM_KEY_PREFIX = "room:";
export const ROOM_CLIENT_SEGMENT = "client:";
export const ROOM_INBOX_SEGMENT = "inbox:";
const ROOM_PRESENCE_SEGMENT = "presence:";
const ROOM_SNAPSHOT_SEGMENT = "snapshot:";
const ROOM_OUTBOX_SEGMENT = "outbox:";
const CLOSED_ROOM_KEY_PREFIX = "closed:";
const HOST_OPEN_RATE_LIMIT_PREFIX = "ratelimit:host_open:";
const CLIENT_REGISTER_RATE_LIMIT_PREFIX = "ratelimit:client_register:";
const ROOM_REG_IP_RATE_LIMIT_SEGMENT = "ratelimit:reg_ip:";
const ROOM_SEND_RATE_LIMIT_SEGMENT = "ratelimit:send:";

export const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
export const DEFAULT_KEEP_ALIVE_MS = 15_000;
export const DEFAULT_COMMAND_TIMEOUT_MS = 5_000;
export const DEFAULT_CLOSED_ROOM_TOMBSTONE_TTL_MS = 90_000;

interface CompiledLuaScript {
  readonly source: string;
  readonly sha1: string;
}

function compileLuaScript(source: string): CompiledLuaScript {
  return {
    source,
    sha1: createHash("sha1").update(source).digest("hex"),
  };
}

/**
 * Atomic compare-and-set write with native TTL and per-room Set indexing.
 *
 * KEYS[1]: blob hash key ({v, e})
 * KEYS[2]: optional auxiliary key (idx:client when auxMode=="meta", or meta blob key when auxMode=="client")
 * KEYS[indexStart..#KEYS]: index Set keys to SADD logicalKey into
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
export const CAS_SET_SCRIPT = compileLuaScript(`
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
`);

/**
 * Atomic delete removing both the blob key and its entries from index Sets.
 */
export const DELETE_SCRIPT = compileLuaScript(`
redis.call('DEL', KEYS[1])
local logicalKey = ARGV[1]
for i = 2, #KEYS do
  redis.call('SREM', KEYS[i], logicalKey)
end
return 1
`);

/**
 * Atomic integer increment on hash field `v` with fresh ETag `e`, fixed-window
 * non-sliding TTL (applied only when PTTL < 0), and per-room Set indexing.
 */
export const INCR_BY_SCRIPT = compileLuaScript(`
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
`);

/**
 * Atomic inbox quota reservation on a room-scoped Redis Hash (`room:<code>:inbox_quota_counts`).
 * If the quota hash is missing or expired, reconciles counts from `{room:<code>}:idx:inbox`
 * before enforcing `maxTotal` and `maxPerSender` in a single round-trip.
 *
 * KEYS[1]: quota hash key (`{room:<code>}:blob:room:<code>:inbox_quota_counts`)
 * KEYS[2]: room all-keys index Set (`{room:<code>}:idx:all`)
 * KEYS[3]: room inbox index Set (`{room:<code>}:idx:inbox`)
 *
 * ARGV[1]: senderTag (16 lowercase hex chars)
 * ARGV[2]: maxTotal (integer)
 * ARGV[3]: maxPerSender (integer)
 * ARGV[4]: ttlMs (integer > 0)
 * ARGV[5]: logicalKey (`room:<code>:inbox_quota_counts`)
 * ARGV[6]: indexTtlMs (integer > 0)
 * ARGV[7]: blobPrefix (`<keyPrefix>{room:<code>}:blob:`)
 * ARGV[8]: inboxPrefix (`room:<code>:inbox:`)
 */
export const INBOX_QUOTA_RESERVE_SCRIPT = compileLuaScript(`
local quotaKey = KEYS[1]
local idxAllKey = KEYS[2]
local idxInboxKey = KEYS[3]
local senderTag = ARGV[1]
local maxTotal = tonumber(ARGV[2]) or 0
local maxPerSender = tonumber(ARGV[3]) or 0
local ttlMs = tonumber(ARGV[4])
local logicalKey = ARGV[5]
local indexTtlMs = tonumber(ARGV[6])
local blobPrefix = ARGV[7]
local inboxPrefix = ARGV[8]

local rebuilt = false
if redis.call('EXISTS', quotaKey) == 0 then
  rebuilt = true
  local members = redis.call('SMEMBERS', idxInboxKey)
  local total = 0
  local bySender = {}
  local prefixLen = #inboxPrefix
  for i = 1, #members do
    local member = members[i]
    if string.sub(member, 1, prefixLen) == inboxPrefix then
      if redis.call('EXISTS', blobPrefix .. member) == 1 then
        total = total + 1
        local id = string.sub(member, prefixLen + 1)
        local tag = string.match(id, '^[^_]+_[^_]+_([^_]+)_')
        if tag and #tag == 16 and string.match(tag, '^[0-9a-f]+$') then
          bySender[tag] = (bySender[tag] or 0) + 1
        end
      else
        redis.call('SREM', idxInboxKey, member)
      end
    end
  end
  redis.call('HSET', quotaKey, 'total', total)
  for tag, count in pairs(bySender) do
    redis.call('HSET', quotaKey, 's:' .. tag, count)
  end
end

local curTotal = tonumber(redis.call('HGET', quotaKey, 'total')) or 0
local senderField = 's:' .. senderTag
local curSender = tonumber(redis.call('HGET', quotaKey, senderField)) or 0

local function touchMeta()
  if ttlMs and ttlMs > 0 then
    redis.call('PEXPIRE', quotaKey, ttlMs)
  end
  redis.call('SADD', idxAllKey, logicalKey)
  if indexTtlMs and indexTtlMs > 0 then
    local curSetTtl = redis.call('PTTL', idxAllKey)
    if curSetTtl < indexTtlMs then
      redis.call('PEXPIRE', idxAllKey, indexTtlMs)
    end
  end
end

if curTotal >= maxTotal then
  if rebuilt then
    touchMeta()
  end
  return {'inbox_full', curTotal, curSender}
end

if curSender >= maxPerSender then
  if rebuilt then
    touchMeta()
  end
  return {'sender_quota_exceeded', curTotal, curSender}
end

local nextTotal = redis.call('HINCRBY', quotaKey, 'total', 1)
local nextSender = redis.call('HINCRBY', quotaKey, senderField, 1)
touchMeta()
return {'reserved', nextTotal, nextSender}
`);

/**
 * Atomic inbox quota decrement on the room-scoped Redis Hash, flooring room total
 * and per-sender counters at 0 without requiring a per-room lock.
 *
 * KEYS[1]: quota hash key
 * KEYS[2]: room all-keys index Set
 *
 * ARGV[1]: totalDelta (integer >= 0)
 * ARGV[2]: ttlMs (integer > 0)
 * ARGV[3]: logicalKey
 * ARGV[4]: indexTtlMs (integer > 0)
 * ARGV[5..#ARGV]: alternating senderTag, delta pairs
 */
export const INBOX_QUOTA_DECREMENT_SCRIPT = compileLuaScript(`
local quotaKey = KEYS[1]
local idxAllKey = KEYS[2]
local totalDelta = tonumber(ARGV[1]) or 0
local ttlMs = tonumber(ARGV[2])
local logicalKey = ARGV[3]
local indexTtlMs = tonumber(ARGV[4])

if redis.call('EXISTS', quotaKey) == 0 then
  return 0
end

local curTotal = tonumber(redis.call('HGET', quotaKey, 'total')) or 0
local nextTotal = curTotal - totalDelta
if nextTotal < 0 then
  nextTotal = 0
end
redis.call('HSET', quotaKey, 'total', nextTotal)

for i = 5, #ARGV, 2 do
  local tag = ARGV[i]
  local delta = tonumber(ARGV[i + 1]) or 0
  if tag and delta > 0 then
    local field = 's:' .. tag
    local curSender = tonumber(redis.call('HGET', quotaKey, field)) or 0
    local nextSender = curSender - delta
    if nextSender <= 0 then
      redis.call('HDEL', quotaKey, field)
    else
      redis.call('HSET', quotaKey, field, nextSender)
    end
  end
end

if ttlMs and ttlMs > 0 then
  redis.call('PEXPIRE', quotaKey, ttlMs)
end
redis.call('SADD', idxAllKey, logicalKey)
if indexTtlMs and indexTtlMs > 0 then
  local curSetTtl = redis.call('PTTL', idxAllKey)
  if curSetTtl < indexTtlMs then
    redis.call('PEXPIRE', idxAllKey, indexTtlMs)
  end
end

return nextTotal
`);

/**
 * Atomic inbox quota reconciliation rebuilding the room-scoped quota hash
 * from live members in `{room:<code>}:idx:inbox`.
 *
 * KEYS[1]: quota hash key
 * KEYS[2]: room all-keys index Set
 * KEYS[3]: room inbox index Set
 *
 * ARGV[1]: ttlMs (integer > 0)
 * ARGV[2]: logicalKey
 * ARGV[3]: indexTtlMs (integer > 0)
 * ARGV[4]: blobPrefix
 * ARGV[5]: inboxPrefix
 */
export const INBOX_QUOTA_RECONCILE_SCRIPT = compileLuaScript(`
local quotaKey = KEYS[1]
local idxAllKey = KEYS[2]
local idxInboxKey = KEYS[3]
local ttlMs = tonumber(ARGV[1])
local logicalKey = ARGV[2]
local indexTtlMs = tonumber(ARGV[3])
local blobPrefix = ARGV[4]
local inboxPrefix = ARGV[5]

redis.call('DEL', quotaKey)
local members = redis.call('SMEMBERS', idxInboxKey)
local total = 0
local bySender = {}
local prefixLen = #inboxPrefix
for i = 1, #members do
  local member = members[i]
  if string.sub(member, 1, prefixLen) == inboxPrefix then
    if redis.call('EXISTS', blobPrefix .. member) == 1 then
      total = total + 1
      local id = string.sub(member, prefixLen + 1)
      local tag = string.match(id, '^[^_]+_[^_]+_([^_]+)_')
      if tag and #tag == 16 and string.match(tag, '^[0-9a-f]+$') then
        bySender[tag] = (bySender[tag] or 0) + 1
      end
    else
      redis.call('SREM', idxInboxKey, member)
    end
  end
end

redis.call('HSET', quotaKey, 'total', total)
for tag, count in pairs(bySender) do
  redis.call('HSET', quotaKey, 's:' .. tag, count)
end

if ttlMs and ttlMs > 0 then
  redis.call('PEXPIRE', quotaKey, ttlMs)
end
redis.call('SADD', idxAllKey, logicalKey)
if indexTtlMs and indexTtlMs > 0 then
  local curSetTtl = redis.call('PTTL', idxAllKey)
  if curSetTtl < indexTtlMs then
    redis.call('PEXPIRE', idxAllKey, indexTtlMs)
  end
end

return total
`);

/**
 * Bounded per-room Set listing without calling KEYS.
 * Verifies each member still exists and lazily prunes expired members.
 */
export const LIST_SET_SCRIPT = compileLuaScript(`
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
`);

/**
 * Bounded active-room index pruning without calling KEYS.
 * Scans up to ARGV[2] entries via SSCAN, removes expired/malformed meta keys,
 * and returns the remaining SCARD(KEYS[1]).
 */
export const PRUNE_ACTIVE_ROOMS_SCRIPT = compileLuaScript(`
local setKey = KEYS[1]
local keyPrefix = ARGV[1]
local maxScan = tonumber(ARGV[2]) or 512
local cursor = '0'
local checked = 0
repeat
  local res = redis.call('SSCAN', setKey, cursor, 'COUNT', 100)
  cursor = res[1]
  local members = res[2]
  for i = 1, #members do
    if checked >= maxScan then
      return redis.call('SCARD', setKey)
    end
    checked = checked + 1
    local member = members[i]
    local code = string.match(member, '^room:([^:]+):meta$')
    if not code then
      redis.call('SREM', setKey, member)
    else
      local blobKey = keyPrefix .. '{room:' .. code .. '}:blob:' .. member
      if redis.call('EXISTS', blobKey) == 0 then
        redis.call('SREM', setKey, member)
      end
    end
  end
until cursor == '0'
return redis.call('SCARD', setKey)
`);

interface RedisEvalClientLike {
  eval(script: string, numkeys: number, ...args: Array<string | number>): Promise<unknown>;
  evalsha?(sha1: string, numkeys: number, ...args: Array<string | number>): Promise<unknown>;
}

export function isNoScriptError(err: unknown): boolean {
  const message =
    err instanceof Error ? err.message : typeof err === "string" ? err : String(err ?? "");
  return message.includes("NOSCRIPT");
}

export async function evalCachedScript(
  client: RedisEvalClientLike,
  script: CompiledLuaScript,
  numkeys: number,
  ...args: Array<string | number>
): Promise<unknown> {
  if (typeof client.evalsha === "function") {
    try {
      return await client.evalsha(script.sha1, numkeys, ...args);
    } catch (err) {
      if (!isNoScriptError(err)) {
        throw err;
      }
      return client.eval(script.source, numkeys, ...args);
    }
  }
  return client.eval(script.source, numkeys, ...args);
}

interface ParsedRoomKey {
  readonly code: string;
  readonly rest: string;
}

export function parseRoomKey(key: string): ParsedRoomKey | null {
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

export function buildBlobKey(keyPrefix: string, key: string): string {
  const parsed = parseRoomKey(key);
  if (parsed) {
    return `${keyPrefix}${roomHashTag(parsed.code)}:blob:${key}`;
  }
  return `${keyPrefix}blob:${key}`;
}

export function buildRoomBlobPrefix(keyPrefix: string, code: string): string {
  return `${keyPrefix}${roomHashTag(code)}:blob:`;
}

export function buildRoomIndexKey(keyPrefix: string, code: string, suffix: string): string {
  return `${keyPrefix}${roomHashTag(code)}:idx:${suffix}`;
}

export function buildActiveRoomsIndexKey(keyPrefix: string): string {
  return `${keyPrefix}idx:active_rooms`;
}

export function resolveIndexKeysForKey(keyPrefix: string, key: string): string[] {
  const parsed = parseRoomKey(key);
  if (!parsed) {
    return [];
  }
  const { code, rest } = parsed;
  const keys = [buildRoomIndexKey(keyPrefix, code, "all")];
  if (rest === "meta") {
    keys.push(buildActiveRoomsIndexKey(keyPrefix));
  } else if (rest.startsWith(ROOM_INBOX_SEGMENT)) {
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

export function resolveListTarget(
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

export interface TtlConfig {
  readonly roomTtlMs: number;
  readonly idleRoomTtlMs: number;
  readonly closedRoomTombstoneTtlMs: number;
  readonly hostOpenRateLimitWindowMs: number;
  readonly clientRegisterRateWindowMs: number;
  readonly clientSendRateWindowMs: number;
}

export function resolveKeyTtlMs(key: string, config: TtlConfig): number {
  if (key.startsWith(CLOSED_ROOM_KEY_PREFIX)) {
    return config.closedRoomTombstoneTtlMs;
  }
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

export function buildDefaultRedisClientOptions(url: string): RedisOptions {
  const isTls = url.trim().toLowerCase().startsWith("rediss://");
  return {
    maxRetriesPerRequest: 2,
    enableReadyCheck: true,
    connectTimeout: DEFAULT_CONNECT_TIMEOUT_MS,
    keepAlive: DEFAULT_KEEP_ALIVE_MS,
    commandTimeout: DEFAULT_COMMAND_TIMEOUT_MS,
    reconnectOnError(err: Error): boolean {
      return typeof err?.message === "string" && err.message.includes("READONLY");
    },
    ...(isTls ? { tls: {} } : {}),
  };
}

export function createDefaultRedisClient(url: string): Redis {
  return new Redis(url, buildDefaultRedisClientOptions(url));
}
