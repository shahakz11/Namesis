import { hashRelayIdentifier, logRelayDiagnostic, type RelayStoreMode } from "../relayLogger.js";
import {
  createRelayStore,
  isExternalRelayStoreRequired,
  isRelayStoreAdapter,
  type RelayStoreAdapter,
  resolveConfiguredRelayStoreUrl,
} from "../store.js";
import {
  checkLocalIpLookupFailureRateLimit,
  extractActiveRateLimitTimestamps,
  fixedWindowRateLimitKey,
  fixedWindowRetryAfterSeconds,
  getRateLimitBucketEvictionCount,
  recordLocalIpLookupFailure,
  reserveRateLimitSlots,
  resetInProcessRuntimeCaches,
  resetRuntimeStateForTests,
  shouldEmitThrottledWarning,
} from "./runtimeState.js";
import { resetStreamOpenRateBuckets, resolveRateLimitWindowMs } from "./streamRateLimit.js";
import {
  type BlobGetObjectWithMetadataResult,
  type BlobGetWithMetadataResult,
  type BlobListResult,
  type BlobSetOptions,
  type BlobStoreLike,
  type BlobWriteResult,
  CapacityExceededError,
  CLIENT_REGISTER_RATE_WINDOW_MS,
  CLIENT_SEND_RATE_WINDOW_MS,
  CLOSED_ROOM_KEY_PREFIX,
  CLOSED_ROOM_TOMBSTONE_TTL_MS,
  type ClosedRoomTombstone,
  closedRoomKey,
  DEFAULT_MAX_MEMORY_ROOMS,
  HOST_OPEN_RATE_LIMIT_WINDOW_MS,
  IDLE_ROOM_TTL_MS,
  IP_LOOKUP_FAILURE_RATE_WINDOW_MS,
  ipLookupFailureRateLimitKey,
  isPlainObject,
  jsonResponse,
  MAX_IP_LOOKUP_FAILURES_PER_WINDOW,
  MAX_MEMORY_CLOSED_TOMBSTONES,
  MAX_MEMORY_RATE_LIMIT_KEYS,
  MAX_OUTBOX_PER_ROOM,
  MAX_OUTBOX_PER_SENDER,
  MEMORY_CLOSED_TOMBSTONE_EVICT_BATCH,
  MEMORY_RATE_LIMIT_EVICT_BATCH,
  MEMORY_SWEEP_MIN_INTERVAL_MS,
  metaKey,
  parseJson,
  RATE_LIMIT_GLOBAL_PREFIX,
  type RateLimitBucket,
  ROOM_KEY_PREFIX,
  ROOM_TTL_MS,
  type RoomApiResult,
  type RoomMeta,
  type SharedCounterEntry,
  storeGetObject,
  storeSetObject,
} from "./types.js";

interface MemoryBlobEntry {
  value?: string;
  objectValue?: unknown;
  hasObjectValue: boolean;
  etag: string;
  updatedAt?: number;
  expiresAt?: number;
}

interface RoomKeyIndex {
  allKeys: Set<string>;
  inboxKeys: Set<string>;
  presenceKeys: Set<string>;
  clientKeys: Set<string>;
  snapshotKeys: Set<string>;
  outboxKeys: Set<string>;
  outboxBySender: Map<string, Set<string>>;
}

// Primary in-memory room store for the single-instance relay server
const memoryStoreMap = new Map<string, MemoryBlobEntry>();
const roomKeyIndexes = new Map<string, RoomKeyIndex>();
const roomMetaCodes = new Set<string>();
const rateLimitKeys = new Set<string>();
const closedRoomKeys = new Set<string>();
let memoryEtagCounter = 0;
let maxMemoryRooms = DEFAULT_MAX_MEMORY_ROOMS;
let memoryStoreSetCount = 0;
let lastRoomMetaSweepAt = -Infinity;
let lastRateLimitKeySweepAt = -Infinity;
let lastClosedTombstoneSweepAt = -Infinity;
let storeOverrideForTests: BlobStoreLike | null = null;
let activeRelayStore: RelayStoreAdapter | null = null;
let activeRelayStoreUrl: string | null = null;
let activeRelayStoreRequireExternal = false;

let outboxSenderDropCount = 0;
let outboxRoomDropCount = 0;
let memoryRateLimitKeyEvictionCount = 0;

function nextMemoryEtag(): string {
  memoryEtagCounter += 1;
  return `"mem-${memoryEtagCounter}"`;
}

const ROOM_META_SUFFIX = ":meta";
const ROOM_INBOX_SEGMENT = "inbox:";
const ROOM_PRESENCE_SEGMENT = "presence:";
const ROOM_CLIENT_SEGMENT = "client:";
const ROOM_SNAPSHOT_SEGMENT = "snapshot:";
const ROOM_OUTBOX_SEGMENT = "outbox:";

function createRoomKeyIndex(): RoomKeyIndex {
  return {
    allKeys: new Set<string>(),
    inboxKeys: new Set<string>(),
    presenceKeys: new Set<string>(),
    clientKeys: new Set<string>(),
    snapshotKeys: new Set<string>(),
    outboxKeys: new Set<string>(),
    outboxBySender: new Map<string, Set<string>>(),
  };
}

function indexMemoryKey(key: string): void {
  if (key.startsWith(RATE_LIMIT_GLOBAL_PREFIX)) {
    rateLimitKeys.add(key);
    return;
  }
  if (key.startsWith(CLOSED_ROOM_KEY_PREFIX)) {
    closedRoomKeys.add(key);
    return;
  }
  if (!key.startsWith(ROOM_KEY_PREFIX)) {
    return;
  }
  const codeEnd = key.indexOf(":", ROOM_KEY_PREFIX.length);
  if (codeEnd <= ROOM_KEY_PREFIX.length) {
    return;
  }
  const code = key.slice(ROOM_KEY_PREFIX.length, codeEnd);
  const rest = key.slice(codeEnd + 1);
  let roomIndex = roomKeyIndexes.get(code);
  if (!roomIndex) {
    roomIndex = createRoomKeyIndex();
    roomKeyIndexes.set(code, roomIndex);
  }
  roomIndex.allKeys.add(key);
  if (rest === "meta") {
    roomMetaCodes.add(code);
  } else if (rest.startsWith(ROOM_INBOX_SEGMENT)) {
    roomIndex.inboxKeys.add(key);
  } else if (rest.startsWith(ROOM_PRESENCE_SEGMENT)) {
    roomIndex.presenceKeys.add(key);
  } else if (rest.startsWith(ROOM_CLIENT_SEGMENT)) {
    roomIndex.clientKeys.add(key);
  } else if (rest.startsWith(ROOM_SNAPSHOT_SEGMENT)) {
    roomIndex.snapshotKeys.add(key);
  } else if (rest.startsWith(ROOM_OUTBOX_SEGMENT)) {
    const senderEnd = rest.indexOf(":", ROOM_OUTBOX_SEGMENT.length);
    const bucketKey =
      senderEnd > ROOM_OUTBOX_SEGMENT.length
        ? rest.slice(ROOM_OUTBOX_SEGMENT.length, senderEnd)
        : "";
    roomIndex.outboxKeys.add(key);
    let senderKeys = roomIndex.outboxBySender.get(bucketKey);
    if (!senderKeys) {
      senderKeys = new Set<string>();
      roomIndex.outboxBySender.set(bucketKey, senderKeys);
    }
    senderKeys.add(key);
  }
}

function unindexMemoryKey(key: string): void {
  if (key.startsWith(RATE_LIMIT_GLOBAL_PREFIX)) {
    rateLimitKeys.delete(key);
    return;
  }
  if (key.startsWith(CLOSED_ROOM_KEY_PREFIX)) {
    closedRoomKeys.delete(key);
    return;
  }
  if (!key.startsWith(ROOM_KEY_PREFIX)) {
    return;
  }
  const codeEnd = key.indexOf(":", ROOM_KEY_PREFIX.length);
  if (codeEnd <= ROOM_KEY_PREFIX.length) {
    return;
  }
  const code = key.slice(ROOM_KEY_PREFIX.length, codeEnd);
  const rest = key.slice(codeEnd + 1);
  const roomIndex = roomKeyIndexes.get(code);
  if (!roomIndex) {
    if (rest === "meta") {
      roomMetaCodes.delete(code);
    }
    return;
  }
  roomIndex.allKeys.delete(key);
  if (rest === "meta") {
    roomMetaCodes.delete(code);
  } else if (rest.startsWith(ROOM_INBOX_SEGMENT)) {
    roomIndex.inboxKeys.delete(key);
  } else if (rest.startsWith(ROOM_PRESENCE_SEGMENT)) {
    roomIndex.presenceKeys.delete(key);
  } else if (rest.startsWith(ROOM_CLIENT_SEGMENT)) {
    roomIndex.clientKeys.delete(key);
  } else if (rest.startsWith(ROOM_SNAPSHOT_SEGMENT)) {
    roomIndex.snapshotKeys.delete(key);
  } else if (rest.startsWith(ROOM_OUTBOX_SEGMENT)) {
    roomIndex.outboxKeys.delete(key);
    const senderEnd = rest.indexOf(":", ROOM_OUTBOX_SEGMENT.length);
    const bucketKey =
      senderEnd > ROOM_OUTBOX_SEGMENT.length
        ? rest.slice(ROOM_OUTBOX_SEGMENT.length, senderEnd)
        : "";
    const senderKeys = roomIndex.outboxBySender.get(bucketKey);
    if (senderKeys) {
      senderKeys.delete(key);
      if (senderKeys.size === 0) {
        roomIndex.outboxBySender.delete(bucketKey);
      }
    }
  }
  if (roomIndex.allKeys.size === 0) {
    roomKeyIndexes.delete(code);
  }
}

function computeMemoryRoomUpdatedAt(entry: MemoryBlobEntry): number | undefined {
  const parsed = entry.hasObjectValue
    ? isPlainObject(entry.objectValue)
      ? (entry.objectValue as Partial<RoomMeta>)
      : null
    : parseJson<Partial<RoomMeta>>(entry.value ?? null);
  if (
    !parsed ||
    typeof parsed.hostToken !== "string" ||
    typeof parsed.updatedAt !== "number" ||
    !Number.isFinite(parsed.updatedAt)
  ) {
    return undefined;
  }
  return parsed.updatedAt;
}

function computeRateLimitBucketExpiresAt(key: string, entry: MemoryBlobEntry): number | undefined {
  const windowMs = resolveRateLimitWindowMs(key);
  let parsed: Partial<RateLimitBucket> | null;
  if (entry.hasObjectValue) {
    parsed = isPlainObject(entry.objectValue)
      ? (entry.objectValue as Partial<RateLimitBucket>)
      : null;
  } else {
    try {
      parsed = JSON.parse(entry.value ?? "") as Partial<RateLimitBucket>;
    } catch (err) {
      logRelayDiagnostic("server.room.rate_limit_parse", err, {
        level: "warn",
        failureStage: "rate_limit_expired_check",
        errorKind: "syntax",
      });
      return undefined;
    }
  }
  if (!parsed || !Array.isArray(parsed.timestamps)) {
    return undefined;
  }
  let maxTs = -Infinity;
  for (const ts of parsed.timestamps) {
    if (typeof ts === "number" && Number.isFinite(ts) && ts > maxTs) {
      maxTs = ts;
    }
  }
  return maxTs === -Infinity ? undefined : maxTs + windowMs;
}

function computeClosedRoomTombstoneExpiresAt(entry: MemoryBlobEntry): number | undefined {
  const parsed = entry.hasObjectValue
    ? isPlainObject(entry.objectValue)
      ? (entry.objectValue as Partial<ClosedRoomTombstone>)
      : null
    : parseJson<Partial<ClosedRoomTombstone>>(entry.value ?? null);
  if (!parsed || typeof parsed.closedAt !== "number" || !Number.isFinite(parsed.closedAt)) {
    return undefined;
  }
  return parsed.closedAt + CLOSED_ROOM_TOMBSTONE_TTL_MS;
}

function setMemoryEntry(key: string, entry: MemoryBlobEntry): void {
  if (extractRoomCodeFromMetaKey(key) !== null) {
    entry.updatedAt = computeMemoryRoomUpdatedAt(entry);
  } else if (key.startsWith(RATE_LIMIT_GLOBAL_PREFIX)) {
    entry.expiresAt = computeRateLimitBucketExpiresAt(key, entry);
  } else if (key.startsWith(CLOSED_ROOM_KEY_PREFIX)) {
    entry.expiresAt = computeClosedRoomTombstoneExpiresAt(entry);
  }
  const isNew = !memoryStoreMap.has(key);
  memoryStoreMap.set(key, entry);
  if (isNew) {
    indexMemoryKey(key);
  }
}

function deleteMemoryEntry(key: string): boolean {
  if (!memoryStoreMap.delete(key)) {
    return false;
  }
  unindexMemoryKey(key);
  return true;
}

function filterSetByPrefix(keys: Iterable<string>, prefix: string): string[] {
  const matched: string[] = [];
  for (const key of keys) {
    if (key.startsWith(prefix)) {
      matched.push(key);
    }
  }
  matched.sort();
  return matched;
}

function listMemoryKeys(prefix: string): string[] {
  if (!prefix) {
    return Array.from(memoryStoreMap.keys()).sort();
  }
  if (prefix.startsWith(RATE_LIMIT_GLOBAL_PREFIX)) {
    if (prefix === RATE_LIMIT_GLOBAL_PREFIX) {
      return Array.from(rateLimitKeys).sort();
    }
    return filterSetByPrefix(rateLimitKeys, prefix);
  }
  if (prefix.startsWith(CLOSED_ROOM_KEY_PREFIX)) {
    if (prefix === CLOSED_ROOM_KEY_PREFIX) {
      return Array.from(closedRoomKeys).sort();
    }
    return filterSetByPrefix(closedRoomKeys, prefix);
  }
  if (prefix.startsWith(ROOM_KEY_PREFIX)) {
    const codeEnd = prefix.indexOf(":", ROOM_KEY_PREFIX.length);
    if (codeEnd > ROOM_KEY_PREFIX.length) {
      const code = prefix.slice(ROOM_KEY_PREFIX.length, codeEnd);
      const roomIndex = roomKeyIndexes.get(code);
      if (!roomIndex) {
        return [];
      }
      const rest = prefix.slice(codeEnd + 1);
      if (rest.length === 0) {
        return Array.from(roomIndex.allKeys).sort();
      }
      if (rest.startsWith(ROOM_INBOX_SEGMENT)) {
        return rest.length === ROOM_INBOX_SEGMENT.length
          ? Array.from(roomIndex.inboxKeys).sort()
          : filterSetByPrefix(roomIndex.inboxKeys, prefix);
      }
      if (rest.startsWith(ROOM_PRESENCE_SEGMENT)) {
        return rest.length === ROOM_PRESENCE_SEGMENT.length
          ? Array.from(roomIndex.presenceKeys).sort()
          : filterSetByPrefix(roomIndex.presenceKeys, prefix);
      }
      if (rest.startsWith(ROOM_CLIENT_SEGMENT)) {
        return rest.length === ROOM_CLIENT_SEGMENT.length
          ? Array.from(roomIndex.clientKeys).sort()
          : filterSetByPrefix(roomIndex.clientKeys, prefix);
      }
      if (rest.startsWith(ROOM_SNAPSHOT_SEGMENT)) {
        return rest.length === ROOM_SNAPSHOT_SEGMENT.length
          ? Array.from(roomIndex.snapshotKeys).sort()
          : filterSetByPrefix(roomIndex.snapshotKeys, prefix);
      }
      if (rest.startsWith(ROOM_OUTBOX_SEGMENT)) {
        if (rest.length === ROOM_OUTBOX_SEGMENT.length) {
          return Array.from(roomIndex.outboxKeys).sort();
        }
        const senderEnd = rest.indexOf(":", ROOM_OUTBOX_SEGMENT.length);
        if (senderEnd > ROOM_OUTBOX_SEGMENT.length) {
          const encodedSender = rest.slice(ROOM_OUTBOX_SEGMENT.length, senderEnd);
          const senderKeys = roomIndex.outboxBySender.get(encodedSender);
          if (!senderKeys) {
            return [];
          }
          return senderEnd === rest.length - 1
            ? Array.from(senderKeys).sort()
            : filterSetByPrefix(senderKeys, prefix);
        }
        return filterSetByPrefix(roomIndex.allKeys, prefix);
      }
      return filterSetByPrefix(roomIndex.allKeys, prefix);
    }
  }
  return filterSetByPrefix(memoryStoreMap.keys(), prefix);
}

function extractRoomCodeFromMetaKey(key: string): string | null {
  if (!key.startsWith(ROOM_KEY_PREFIX) || !key.endsWith(ROOM_META_SUFFIX)) {
    return null;
  }
  const code = key.slice(ROOM_KEY_PREFIX.length, -ROOM_META_SUFFIX.length);
  return code.length > 0 && !code.includes(":") ? code : null;
}

function extractRoomOutboxKeyInfo(key: string): { code: string; bucketKey: string } | null {
  if (!key.startsWith(ROOM_KEY_PREFIX)) {
    return null;
  }
  const codeEnd = key.indexOf(":", ROOM_KEY_PREFIX.length);
  if (codeEnd <= ROOM_KEY_PREFIX.length) {
    return null;
  }
  const rest = key.slice(codeEnd + 1);
  if (!rest.startsWith(ROOM_OUTBOX_SEGMENT)) {
    return null;
  }
  const senderEnd = rest.indexOf(":", ROOM_OUTBOX_SEGMENT.length);
  const bucketKey =
    senderEnd > ROOM_OUTBOX_SEGMENT.length ? rest.slice(ROOM_OUTBOX_SEGMENT.length, senderEnd) : "";
  return {
    code: key.slice(ROOM_KEY_PREFIX.length, codeEnd),
    bucketKey,
  };
}

function enforceMemoryRoomOutboxLimits(code: string, bucketKey: string, now: number): void {
  const roomIndex = roomKeyIndexes.get(code);
  if (!roomIndex) return;
  const senderKeys = roomIndex.outboxBySender.get(bucketKey);
  let droppedPerSender = 0;
  if (senderKeys && senderKeys.size > MAX_OUTBOX_PER_SENDER) {
    while (senderKeys.size > MAX_OUTBOX_PER_SENDER) {
      const oldestKey = senderKeys.values().next().value;
      if (oldestKey === undefined) break;
      deleteMemoryEntry(oldestKey);
      droppedPerSender += 1;
    }
  }
  if (droppedPerSender > 0) {
    outboxSenderDropCount += droppedPerSender;
    if (shouldEmitThrottledWarning("outbox_per_sender", now)) {
      logRelayDiagnostic(
        "server.room.outbox_drop",
        "Dropped oldest queued outbox messages due to per-sender limit",
        {
          level: "warn",
          subsystem: "outbox_per_sender",
          roomHash: hashRelayIdentifier("room", code),
          droppedCount: droppedPerSender,
          totalCount: outboxSenderDropCount,
          limit: MAX_OUTBOX_PER_SENDER,
        },
      );
    }
  }
  let droppedPerRoom = 0;
  if (roomIndex.outboxKeys.size > MAX_OUTBOX_PER_ROOM) {
    while (roomIndex.outboxKeys.size > MAX_OUTBOX_PER_ROOM) {
      const oldestKey = roomIndex.outboxKeys.values().next().value;
      if (oldestKey === undefined) break;
      deleteMemoryEntry(oldestKey);
      droppedPerRoom += 1;
    }
  }
  if (droppedPerRoom > 0) {
    outboxRoomDropCount += droppedPerRoom;
    if (shouldEmitThrottledWarning("outbox_per_room", now)) {
      logRelayDiagnostic(
        "server.room.outbox_drop",
        "Dropped oldest queued outbox messages due to per-room limit",
        {
          level: "warn",
          subsystem: "outbox_per_room",
          roomHash: hashRelayIdentifier("room", code),
          droppedCount: droppedPerRoom,
          totalCount: outboxRoomDropCount,
          limit: MAX_OUTBOX_PER_ROOM,
        },
      );
    }
  }
}

function memoryRoomHasJoinedClients(code: string): boolean {
  const roomIndex = roomKeyIndexes.get(code);
  return roomIndex !== undefined && roomIndex.clientKeys.size > 0;
}

function isMemoryRoomMetaExpired(code: string, entry: MemoryBlobEntry, now: number): boolean {
  if (entry.updatedAt === undefined) {
    return true;
  }
  const ttlMs = memoryRoomHasJoinedClients(code) ? ROOM_TTL_MS : IDLE_ROOM_TTL_MS;
  return now - entry.updatedAt > ttlMs;
}

function deleteMemoryRoomKeys(code: string): void {
  const roomIndex = roomKeyIndexes.get(code);
  if (!roomIndex) {
    roomMetaCodes.delete(code);
    return;
  }
  for (const key of roomIndex.allKeys) {
    memoryStoreMap.delete(key);
  }
  roomMetaCodes.delete(code);
  roomKeyIndexes.delete(code);
}

function isRateLimitBucketExpired(entry: MemoryBlobEntry, now: number): boolean {
  return entry.expiresAt === undefined || now >= entry.expiresAt;
}

function countMemoryRooms(): number {
  return roomMetaCodes.size;
}

function pruneExpiredMemoryRooms(now: number, force = false): void {
  if (
    !force &&
    now >= lastRoomMetaSweepAt &&
    now - lastRoomMetaSweepAt < MEMORY_SWEEP_MIN_INTERVAL_MS
  ) {
    return;
  }
  lastRoomMetaSweepAt = now;
  const expiredRoomCodes: string[] = [];
  for (const code of roomMetaCodes) {
    const entry = memoryStoreMap.get(metaKey(code));
    if (!entry || isMemoryRoomMetaExpired(code, entry, now)) {
      expiredRoomCodes.push(code);
    }
  }
  for (const code of expiredRoomCodes) {
    deleteMemoryRoomKeys(code);
  }
}

function pruneExpiredMemoryRateLimitKeys(now: number): void {
  if (
    now >= lastRateLimitKeySweepAt &&
    now - lastRateLimitKeySweepAt < MEMORY_SWEEP_MIN_INTERVAL_MS
  ) {
    return;
  }
  lastRateLimitKeySweepAt = now;
  const expiredRateLimitKeys: string[] = [];
  for (const key of rateLimitKeys) {
    const entry = memoryStoreMap.get(key);
    if (!entry || isRateLimitBucketExpired(entry, now)) {
      expiredRateLimitKeys.push(key);
    }
  }
  for (const key of expiredRateLimitKeys) {
    deleteMemoryEntry(key);
  }
}

function pruneExpiredMemoryClosedTombstones(now: number): void {
  if (
    now >= lastClosedTombstoneSweepAt &&
    now - lastClosedTombstoneSweepAt < MEMORY_SWEEP_MIN_INTERVAL_MS
  ) {
    return;
  }
  lastClosedTombstoneSweepAt = now;
  const expiredClosedKeys: string[] = [];
  for (const key of closedRoomKeys) {
    const entry = memoryStoreMap.get(key);
    if (!entry || entry.expiresAt === undefined || now >= entry.expiresAt) {
      expiredClosedKeys.push(key);
    }
  }
  for (const key of expiredClosedKeys) {
    deleteMemoryEntry(key);
  }
}

function serializeMemoryEntryValue(entry: MemoryBlobEntry): string {
  if (entry.value !== undefined) {
    return entry.value;
  }
  const serialized = JSON.stringify(entry.objectValue) ?? "null";
  entry.value = serialized;
  return serialized;
}

function writeMemoryBlobEntry(
  key: string,
  entryData: Omit<MemoryBlobEntry, "etag">,
  options?: BlobSetOptions,
): BlobWriteResult {
  const now = Date.now();
  const existing = memoryStoreMap.get(key);
  const roomCode = extractRoomCodeFromMetaKey(key);
  if (roomCode !== null) {
    if (existing !== undefined) {
      if (isMemoryRoomMetaExpired(roomCode, existing, now)) {
        deleteMemoryRoomKeys(roomCode);
        if (options?.onlyIfMatch !== undefined) {
          return { modified: false };
        }
      } else if (options?.onlyIfNew) {
        return { modified: false };
      } else if (options?.onlyIfMatch !== undefined && existing.etag !== options.onlyIfMatch) {
        return { modified: false };
      } else {
        memoryStoreSetCount += 1;
        setMemoryEntry(key, { ...entryData, etag: nextMemoryEtag() });
        return { modified: true };
      }
    } else if (options?.onlyIfMatch !== undefined) {
      return { modified: false };
    }
    if (countMemoryRooms() >= maxMemoryRooms) {
      pruneExpiredMemoryRooms(now);
      if (countMemoryRooms() >= maxMemoryRooms) {
        throw new CapacityExceededError();
      }
    }
    memoryStoreSetCount += 1;
    setMemoryEntry(key, { ...entryData, etag: nextMemoryEtag() });
    return { modified: true };
  }

  if (options?.onlyIfNew && existing !== undefined) {
    return { modified: false };
  }
  if (options?.onlyIfMatch !== undefined) {
    if (!existing || existing.etag !== options.onlyIfMatch) {
      return { modified: false };
    }
  }

  if (
    key.startsWith(RATE_LIMIT_GLOBAL_PREFIX) &&
    !memoryStoreMap.has(key) &&
    rateLimitKeys.size >= MAX_MEMORY_RATE_LIMIT_KEYS
  ) {
    pruneExpiredMemoryRateLimitKeys(now);
    if (rateLimitKeys.size >= MAX_MEMORY_RATE_LIMIT_KEYS) {
      const evictCount = Math.max(
        MEMORY_RATE_LIMIT_EVICT_BATCH,
        rateLimitKeys.size - MAX_MEMORY_RATE_LIMIT_KEYS + 1,
      );
      let evicted = 0;
      for (const oldestKey of rateLimitKeys) {
        deleteMemoryEntry(oldestKey);
        evicted += 1;
        if (evicted >= evictCount) {
          break;
        }
      }
      if (evicted > 0) {
        memoryRateLimitKeyEvictionCount += evicted;
        if (shouldEmitThrottledWarning("room_memory_rate_limit", now)) {
          logRelayDiagnostic(
            "server.room.rate_limit_eviction",
            "Evicted oldest memory rate-limit keys at capacity",
            {
              level: "warn",
              subsystem: "room_memory_rate_limit",
              evictedCount: evicted,
              totalCount: memoryRateLimitKeyEvictionCount,
              limit: MAX_MEMORY_RATE_LIMIT_KEYS,
            },
          );
        }
      }
    }
  }
  if (
    key.startsWith(CLOSED_ROOM_KEY_PREFIX) &&
    !memoryStoreMap.has(key) &&
    closedRoomKeys.size >= MAX_MEMORY_CLOSED_TOMBSTONES
  ) {
    pruneExpiredMemoryClosedTombstones(now);
    if (closedRoomKeys.size >= MAX_MEMORY_CLOSED_TOMBSTONES) {
      const evictCount = Math.max(
        MEMORY_CLOSED_TOMBSTONE_EVICT_BATCH,
        closedRoomKeys.size - MAX_MEMORY_CLOSED_TOMBSTONES + 1,
      );
      let evicted = 0;
      for (const oldestKey of closedRoomKeys) {
        deleteMemoryEntry(oldestKey);
        evicted += 1;
        if (evicted >= evictCount) {
          break;
        }
      }
    }
  }
  memoryStoreSetCount += 1;
  setMemoryEntry(key, { ...entryData, etag: nextMemoryEtag() });
  const outboxInfo = extractRoomOutboxKeyInfo(key);
  if (outboxInfo) {
    enforceMemoryRoomOutboxLimits(outboxInfo.code, outboxInfo.bucketKey, now);
  }
  return { modified: true };
}

export function memoryStoreIncrBySync(
  key: string,
  delta: number,
  options?: { ttlMs?: number },
): number {
  const now = Date.now();
  const existing = memoryStoreMap.get(key);
  const expired =
    existing !== undefined && existing.expiresAt !== undefined && now >= existing.expiresAt;
  let current = 0;
  let expiresAt: number | undefined;
  if (existing !== undefined && !expired) {
    if (
      existing.hasObjectValue &&
      typeof existing.objectValue === "number" &&
      Number.isFinite(existing.objectValue)
    ) {
      current = existing.objectValue;
    } else if (existing.value !== undefined) {
      const parsed = Number(existing.value);
      if (Number.isFinite(parsed)) {
        current = parsed;
      }
    }
    expiresAt = existing.expiresAt;
  }
  if (expiresAt === undefined && options?.ttlMs !== undefined && options.ttlMs > 0) {
    expiresAt = now + options.ttlMs;
  }
  const next = current + delta;
  memoryStoreSetCount += 1;
  const entry: MemoryBlobEntry = {
    objectValue: next,
    hasObjectValue: true,
    etag: nextMemoryEtag(),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
  const isNew = !memoryStoreMap.has(key);
  memoryStoreMap.set(key, entry);
  if (isNew) {
    indexMemoryKey(key);
  }
  return next;
}

const memoryStore: RelayStoreAdapter = {
  mode: "memory",
  isExternal: false,
  async get(key: string): Promise<string | null> {
    const entry = memoryStoreMap.get(key);
    if (!entry) return null;
    return serializeMemoryEntryValue(entry);
  },
  async getWithMetadata(key: string): Promise<BlobGetWithMetadataResult | null> {
    const entry = memoryStoreMap.get(key);
    if (!entry) return null;
    return { data: serializeMemoryEntryValue(entry), etag: entry.etag };
  },
  async set(key: string, value: string, options?: BlobSetOptions): Promise<BlobWriteResult> {
    return writeMemoryBlobEntry(key, { value, hasObjectValue: false }, options);
  },
  async getObject<T = unknown>(key: string): Promise<T | null> {
    const entry = memoryStoreMap.get(key);
    if (!entry) return null;
    if (entry.hasObjectValue) {
      return entry.objectValue as T;
    }
    return parseJson<T>(entry.value ?? null);
  },
  async getObjectWithMetadata<T = unknown>(
    key: string,
  ): Promise<BlobGetObjectWithMetadataResult<T> | null> {
    const entry = memoryStoreMap.get(key);
    if (!entry) return null;
    if (entry.hasObjectValue) {
      return { data: entry.objectValue as T, etag: entry.etag };
    }
    return { data: parseJson<T>(entry.value ?? null), etag: entry.etag };
  },
  async setObject<T = unknown>(
    key: string,
    value: T,
    options?: BlobSetOptions,
  ): Promise<BlobWriteResult> {
    return writeMemoryBlobEntry(key, { objectValue: value, hasObjectValue: true }, options);
  },
  async mget(keys: readonly string[]): Promise<Array<string | null>> {
    return keys.map((key) => {
      const entry = memoryStoreMap.get(key);
      return entry ? serializeMemoryEntryValue(entry) : null;
    });
  },
  async mgetObjects<T = unknown>(keys: readonly string[]): Promise<Array<T | null>> {
    return keys.map((key) => {
      const entry = memoryStoreMap.get(key);
      if (!entry) return null;
      if (entry.hasObjectValue) {
        return entry.objectValue as T;
      }
      return parseJson<T>(entry.value ?? null);
    });
  },
  async delete(key: string): Promise<void> {
    deleteMemoryEntry(key);
  },
  async mdel(keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      deleteMemoryEntry(key);
    }
  },
  async incrBy(key: string, delta: number, options?: { ttlMs?: number }): Promise<number> {
    return memoryStoreIncrBySync(key, delta, options);
  },
  async list(options?: { prefix?: string }): Promise<BlobListResult> {
    const keys = listMemoryKeys(options?.prefix ?? "");
    return { blobs: keys.map((key) => ({ key })) };
  },
  async checkReadiness() {
    const meta = buildStoreHealthMetadata("memory", Date.now(), true);
    return {
      ready: meta.ready,
      activeRooms: meta.activeRooms,
      maxRooms: meta.maxRooms,
      atCapacity: meta.atCapacity,
      utilizationPercent: meta.utilizationPercent,
    };
  },
  getLastKnownReady(): boolean {
    return countMemoryRooms() < maxMemoryRooms;
  },
  async close(): Promise<void> {
    // In-process memory store has no external sockets to close.
  },
};

export function isMemoryStore(store: BlobStoreLike): boolean {
  return store === memoryStore;
}

export function isExternalRelayStore(store: BlobStoreLike): boolean {
  return isRelayStoreAdapter(store) && store.isExternal;
}

export async function readSharedIpLookupFailureRateLimit(
  store: BlobStoreLike,
  clientIp: string,
  now: number,
): Promise<RoomApiResult | null> {
  if (store === memoryStore) return null;
  const baseKey = ipLookupFailureRateLimitKey(clientIp);
  if (typeof store.incrBy === "function") {
    const windowKey = fixedWindowRateLimitKey(baseKey, now, IP_LOOKUP_FAILURE_RATE_WINDOW_MS);
    const raw = await storeGetObject<number | SharedCounterEntry>(store, windowKey);
    const count =
      typeof raw === "number" && Number.isFinite(raw)
        ? raw
        : isPlainObject(raw) && typeof raw["value"] === "number" && Number.isFinite(raw["value"])
          ? raw["value"]
          : 0;
    if (count >= MAX_IP_LOOKUP_FAILURES_PER_WINDOW) {
      const retryAfterSeconds = fixedWindowRetryAfterSeconds(now, IP_LOOKUP_FAILURE_RATE_WINDOW_MS);
      return jsonResponse({ ok: false, error: "RATE_LIMITED" }, 429, {
        "Retry-After": String(retryAfterSeconds),
      });
    }
    return null;
  }
  const bucket = await storeGetObject<RateLimitBucket>(store, baseKey);
  const active = extractActiveRateLimitTimestamps(bucket, now, IP_LOOKUP_FAILURE_RATE_WINDOW_MS);
  if (active.length >= MAX_IP_LOOKUP_FAILURES_PER_WINDOW) {
    const oldest = active[0] ?? now;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((oldest + IP_LOOKUP_FAILURE_RATE_WINDOW_MS - now) / 1000),
    );
    return jsonResponse({ ok: false, error: "RATE_LIMITED" }, 429, {
      "Retry-After": String(retryAfterSeconds),
    });
  }
  return null;
}

export async function checkIpLookupFailureRateLimit(
  store: BlobStoreLike,
  clientIp: string,
  now: number,
): Promise<RoomApiResult | null> {
  const localLimit = checkLocalIpLookupFailureRateLimit(clientIp, now);
  if (localLimit) return localLimit;
  return readSharedIpLookupFailureRateLimit(store, clientIp, now);
}

export async function recordIpLookupFailure(
  store: BlobStoreLike,
  clientIp: string,
  now: number,
): Promise<void> {
  recordLocalIpLookupFailure(clientIp, now);
  if (store !== memoryStore) {
    const baseKey = ipLookupFailureRateLimitKey(clientIp);
    if (typeof store.incrBy === "function") {
      const windowKey = fixedWindowRateLimitKey(baseKey, now, IP_LOOKUP_FAILURE_RATE_WINDOW_MS);
      await store.incrBy(windowKey, 1, { ttlMs: IP_LOOKUP_FAILURE_RATE_WINDOW_MS });
    } else {
      await reserveRateLimitSlots(
        store,
        [
          {
            key: baseKey,
            maxRequests: MAX_IP_LOOKUP_FAILURES_PER_WINDOW,
            windowMs: IP_LOOKUP_FAILURE_RATE_WINDOW_MS,
          },
        ],
        now,
      );
    }
  }
}

export async function writeClosedRoomTombstone(
  store: BlobStoreLike,
  code: string,
  now = Date.now(),
): Promise<void> {
  await storeSetObject<ClosedRoomTombstone>(store, closedRoomKey(code), { closedAt: now });
}

export function clearClosedRoomTombstone(
  store: BlobStoreLike,
  code: string,
): Promise<void> | undefined {
  const key = closedRoomKey(code);
  if (store === memoryStore) {
    if (!memoryStoreMap.has(key)) {
      return undefined;
    }
    return store.delete(key);
  }
  return storeGetObject<ClosedRoomTombstone>(store, key).then((existing) =>
    existing ? store.delete(key) : undefined,
  );
}

async function isRoomClosedTombstoneActive(
  store: BlobStoreLike,
  code: string,
  now = Date.now(),
): Promise<boolean> {
  const key = closedRoomKey(code);
  const tombstone = await storeGetObject<ClosedRoomTombstone>(store, key);
  if (
    !tombstone ||
    typeof tombstone.closedAt !== "number" ||
    !Number.isFinite(tombstone.closedAt)
  ) {
    return false;
  }
  if (now - tombstone.closedAt >= CLOSED_ROOM_TOMBSTONE_TTL_MS) {
    await store.delete(key);
    return false;
  }
  return true;
}

export async function buildMissingRoomResponse(
  store: BlobStoreLike,
  code: string,
  clientIp: string,
  recordFailure = true,
): Promise<RoomApiResult> {
  const now = Date.now();
  if (await isRoomClosedTombstoneActive(store, code, now)) {
    return jsonResponse({ ok: false, error: "ROOM_CLOSED" }, 410);
  }
  if (recordFailure) await recordIpLookupFailure(store, clientIp, now);
  return jsonResponse({ ok: false, error: "ROOM_NOT_FOUND" }, 404);
}

export function resetMemoryStoreForTests(): void {
  memoryStoreMap.clear();
  roomKeyIndexes.clear();
  roomMetaCodes.clear();
  rateLimitKeys.clear();
  closedRoomKeys.clear();
  memoryEtagCounter = 0;
  maxMemoryRooms = DEFAULT_MAX_MEMORY_ROOMS;
  memoryStoreSetCount = 0;
  lastRoomMetaSweepAt = -Infinity;
  lastRateLimitKeySweepAt = -Infinity;
  lastClosedTombstoneSweepAt = -Infinity;
  storeOverrideForTests = null;
  if (activeRelayStore && activeRelayStore !== memoryStore) void activeRelayStore.close();
  activeRelayStore = null;
  activeRelayStoreUrl = null;
  activeRelayStoreRequireExternal = false;
  outboxSenderDropCount = 0;
  outboxRoomDropCount = 0;
  memoryRateLimitKeyEvictionCount = 0;
  cachedStoreHealthProbe = null;
  inFlightStoreHealthProbe = null;
  resetStreamOpenRateBuckets();
  resetRuntimeStateForTests();
}

export interface RelayOperationalCounters {
  readonly outboxSenderDrops: number;
  readonly outboxRoomDrops: number;
  readonly memoryRateLimitKeyEvictions: number;
  readonly rateLimitBucketEvictions: number;
}

export function getRelayOperationalCounters(): RelayOperationalCounters {
  return {
    outboxSenderDrops: outboxSenderDropCount,
    outboxRoomDrops: outboxRoomDropCount,
    memoryRateLimitKeyEvictions: memoryRateLimitKeyEvictionCount,
    rateLimitBucketEvictions: getRateLimitBucketEvictionCount(),
  };
}

export function setStoreForTests(store: BlobStoreLike | null): void {
  storeOverrideForTests = store;
  cachedStoreHealthProbe = null;
  inFlightStoreHealthProbe = null;
  resetInProcessRuntimeCaches();
}

export function setMaxMemoryRoomsForTests(limit: number): void {
  maxMemoryRooms = Math.max(1, Math.floor(limit));
}

export function listMemoryStoreKeysForTests(prefix = ""): string[] {
  return listMemoryKeys(prefix);
}

export function getMemoryStoreSetCountForTests(): number {
  return memoryStoreSetCount;
}

export interface RoomStoreHealthMetadata {
  type: RelayStoreMode;
  ready: boolean;
  activeRooms: number;
  maxRooms: number;
  atCapacity: boolean;
  utilizationPercent: number;
}

const STORE_HEALTH_PROBE_TIMEOUT_MS = 1500;
const STORE_HEALTH_CACHE_TTL_MS = 3000;

interface CachedStoreHealthProbe {
  readonly store: BlobStoreLike;
  readonly healthy: boolean;
  readonly checkedAt: number;
}

let cachedStoreHealthProbe: CachedStoreHealthProbe | null = null;
let inFlightStoreHealthProbe: {
  readonly store: BlobStoreLike;
  readonly promise: Promise<boolean>;
} | null = null;

function buildStoreHealthMetadata(
  storeMode: RelayStoreMode,
  now: number,
  externalHealthy: boolean,
): RoomStoreHealthMetadata {
  pruneExpiredMemoryRooms(now, false);
  const activeRooms = countMemoryRooms();
  const maxRooms = maxMemoryRooms;
  const atCapacity = activeRooms >= maxRooms;
  const ready = !atCapacity && externalHealthy;
  const utilizationPercent =
    maxRooms > 0
      ? Math.min(100, Math.max(0, Math.round((activeRooms / maxRooms) * 10000) / 100))
      : 100;
  return {
    type: storeMode,
    ready,
    activeRooms,
    maxRooms,
    atCapacity,
    utilizationPercent,
  };
}

function buildExternalStoreHealthMetadata(
  type: RelayStoreMode,
  ready: boolean,
  readiness?: Partial<RoomStoreHealthMetadata>,
): RoomStoreHealthMetadata {
  return {
    type,
    ready,
    activeRooms: readiness?.activeRooms ?? 0,
    maxRooms: readiness?.maxRooms ?? 0,
    atCapacity: readiness?.atCapacity ?? false,
    utilizationPercent: readiness?.utilizationPercent ?? 0,
  };
}

function probeStoreHealthWithTimeout(store: BlobStoreLike, timeoutMs: number): Promise<boolean> {
  const checkHealth = store.checkHealth;
  if (typeof checkHealth !== "function") return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (healthy: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(healthy);
    };

    const timer = setTimeout(() => {
      logRelayDiagnostic("room.store.health_probe", new Error("STORE_HEALTH_PROBE_TIMEOUT"), {
        reason: "store_health_probe_timeout",
      });
      finish(false);
    }, timeoutMs);
    timer.unref?.();

    Promise.resolve()
      .then(() => checkHealth.call(store))
      .then(
        (result) => finish(result === true),
        (err: unknown) => {
          logRelayDiagnostic("room.store.health_probe", err, {
            reason: "store_health_probe_failed",
          });
          finish(false);
        },
      );
  });
}

function getOrCreateConfiguredRelayStore(): RelayStoreAdapter {
  const configuredUrl = resolveConfiguredRelayStoreUrl();
  const requireExternal = isExternalRelayStoreRequired();
  if (
    activeRelayStore !== null &&
    activeRelayStoreUrl === configuredUrl &&
    activeRelayStoreRequireExternal === requireExternal
  ) {
    return activeRelayStore;
  }
  if (activeRelayStore !== null && activeRelayStore !== memoryStore) void activeRelayStore.close();
  activeRelayStore = null;
  activeRelayStoreUrl = null;
  activeRelayStoreRequireExternal = requireExternal;
  const created = createRelayStore({
    ...(configuredUrl !== null ? { url: configuredUrl } : {}),
    requireExternalStore: requireExternal,
    fallbackStore: memoryStore,
    roomTtlMs: ROOM_TTL_MS,
    idleRoomTtlMs: IDLE_ROOM_TTL_MS,
    hostOpenRateLimitWindowMs: HOST_OPEN_RATE_LIMIT_WINDOW_MS,
    clientRegisterRateWindowMs: CLIENT_REGISTER_RATE_WINDOW_MS,
    clientSendRateWindowMs: CLIENT_SEND_RATE_WINDOW_MS,
  });
  activeRelayStoreUrl = configuredUrl;
  activeRelayStore = created;
  return created;
}

export function getActiveStoreModeForContext(): RelayStoreMode {
  if (storeOverrideForTests) {
    if (isRelayStoreAdapter(storeOverrideForTests)) return storeOverrideForTests.mode;
    return storeOverrideForTests.storeType ?? "test_override";
  }
  return resolveConfiguredRelayStoreUrl() !== null ? "redis" : "memory";
}

export async function closeRelayStore(): Promise<void> {
  const storesToClose: RelayStoreAdapter[] = [];
  if (activeRelayStore !== null) {
    storesToClose.push(activeRelayStore);
    activeRelayStore = null;
    activeRelayStoreUrl = null;
    activeRelayStoreRequireExternal = false;
  }
  if (storeOverrideForTests && isRelayStoreAdapter(storeOverrideForTests)) {
    storesToClose.push(storeOverrideForTests);
  }
  for (const store of storesToClose) await store.close();
}

export function getRoomStoreHealthMetadata(now: number = Date.now()): RoomStoreHealthMetadata {
  const requireExternal = isExternalRelayStoreRequired();
  if (!storeOverrideForTests && requireExternal && resolveConfiguredRelayStoreUrl() === null) {
    return buildStoreHealthMetadata("memory", now, false);
  }
  const { store, storeMode } = resolveStore();
  const modeAllowed = !requireExternal || storeMode === "redis";
  if (isRelayStoreAdapter(store) && store.isExternal) {
    const ready = modeAllowed && (store.getLastKnownReady ? store.getLastKnownReady() : true);
    return buildExternalStoreHealthMetadata(storeMode, ready);
  }
  const cachedHealthy =
    cachedStoreHealthProbe !== null && cachedStoreHealthProbe.store === store
      ? cachedStoreHealthProbe.healthy
      : true;
  return buildStoreHealthMetadata(storeMode, now, modeAllowed && cachedHealthy);
}

export async function checkRoomStoreHealthMetadata(
  now: number = Date.now(),
): Promise<RoomStoreHealthMetadata> {
  const requireExternal = isExternalRelayStoreRequired();
  if (!storeOverrideForTests && requireExternal && resolveConfiguredRelayStoreUrl() === null) {
    return buildStoreHealthMetadata("memory", now, false);
  }
  const { store, storeMode } = resolveStore();
  const modeAllowed = !requireExternal || storeMode === "redis";
  if (isRelayStoreAdapter(store) && store.isExternal) {
    const readiness = await store.checkReadiness();
    return buildExternalStoreHealthMetadata(storeMode, modeAllowed && readiness.ready, readiness);
  }
  if (!modeAllowed) return buildStoreHealthMetadata(storeMode, now, false);
  if (typeof store.checkHealth !== "function")
    return buildStoreHealthMetadata(storeMode, now, true);
  if (
    cachedStoreHealthProbe !== null &&
    cachedStoreHealthProbe.store === store &&
    now >= cachedStoreHealthProbe.checkedAt &&
    now - cachedStoreHealthProbe.checkedAt < STORE_HEALTH_CACHE_TTL_MS
  ) {
    return buildStoreHealthMetadata(storeMode, now, cachedStoreHealthProbe.healthy);
  }
  let probePromise: Promise<boolean>;
  if (inFlightStoreHealthProbe !== null && inFlightStoreHealthProbe.store === store) {
    probePromise = inFlightStoreHealthProbe.promise;
  } else {
    probePromise = probeStoreHealthWithTimeout(store, STORE_HEALTH_PROBE_TIMEOUT_MS);
    inFlightStoreHealthProbe = { store, promise: probePromise };
  }
  let healthy: boolean;
  try {
    healthy = await probePromise;
  } finally {
    if (inFlightStoreHealthProbe?.promise === probePromise) inFlightStoreHealthProbe = null;
  }
  if (resolveStore().store === store) cachedStoreHealthProbe = { store, healthy, checkedAt: now };
  return buildStoreHealthMetadata(storeMode, now, healthy);
}

export function resolveStore(): {
  store: BlobStoreLike;
  storeMode: RelayStoreMode;
  isExternal: boolean;
} {
  if (storeOverrideForTests) {
    if (isRelayStoreAdapter(storeOverrideForTests)) {
      const { mode: storeMode, isExternal } = storeOverrideForTests;
      return { store: storeOverrideForTests, storeMode, isExternal };
    }
    return {
      store: storeOverrideForTests,
      storeMode: storeOverrideForTests.storeType ?? "test_override",
      isExternal: false,
    };
  }
  const adapter = getOrCreateConfiguredRelayStore();
  return { store: adapter, storeMode: adapter.mode, isExternal: adapter.isExternal };
}
