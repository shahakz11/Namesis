import { hashRelayIdentifier, logRelayDiagnostic } from "../relayLogger.js";
import {
  closedRoomKeys,
  deleteMemoryEntry,
  extractRoomCodeFromMetaKey,
  extractRoomOutboxKeyInfo,
  incrementMemoryStoreSetCount,
  type MemoryBlobEntry,
  memoryStoreMap,
  nextMemoryEtag,
  rateLimitKeys,
  roomKeyIndexes,
  roomMetaCodes,
  setMemoryEntry,
} from "./memoryStoreIndex.js";
import { shouldEmitThrottledWarning } from "./runtimeLocks.js";
import {
  type BlobSetOptions,
  type BlobWriteResult,
  CapacityExceededError,
  CLOSED_ROOM_KEY_PREFIX,
  DEFAULT_MAX_MEMORY_ROOMS,
  IDLE_ROOM_TTL_MS,
  MAX_MEMORY_CLOSED_TOMBSTONES,
  MAX_MEMORY_RATE_LIMIT_KEYS,
  MAX_OUTBOX_PER_ROOM,
  MAX_OUTBOX_PER_SENDER,
  MEMORY_CLOSED_TOMBSTONE_EVICT_BATCH,
  MEMORY_RATE_LIMIT_EVICT_BATCH,
  MEMORY_SWEEP_MIN_INTERVAL_MS,
  metaKey,
  RATE_LIMIT_GLOBAL_PREFIX,
  ROOM_TTL_MS,
} from "./types.js";

let maxMemoryRooms = DEFAULT_MAX_MEMORY_ROOMS;
let lastRoomMetaSweepAt = -Infinity;
let lastRateLimitKeySweepAt = -Infinity;
let lastClosedTombstoneSweepAt = -Infinity;
let outboxSenderDropCount = 0;
let outboxRoomDropCount = 0;
let memoryRateLimitKeyEvictionCount = 0;

export function getMaxMemoryRooms(): number {
  return maxMemoryRooms;
}

export function setMaxMemoryRooms(limit: number): void {
  maxMemoryRooms = Math.max(1, Math.floor(limit));
}

export function getMemoryEvictionCounters(): {
  outboxSenderDrops: number;
  outboxRoomDrops: number;
  memoryRateLimitKeyEvictions: number;
} {
  return {
    outboxSenderDrops: outboxSenderDropCount,
    outboxRoomDrops: outboxRoomDropCount,
    memoryRateLimitKeyEvictions: memoryRateLimitKeyEvictionCount,
  };
}

export function resetMemoryEvictionState(): void {
  maxMemoryRooms = DEFAULT_MAX_MEMORY_ROOMS;
  lastRoomMetaSweepAt = -Infinity;
  lastRateLimitKeySweepAt = -Infinity;
  lastClosedTombstoneSweepAt = -Infinity;
  outboxSenderDropCount = 0;
  outboxRoomDropCount = 0;
  memoryRateLimitKeyEvictionCount = 0;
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

export function countMemoryRooms(): number {
  return roomMetaCodes.size;
}

export function pruneExpiredMemoryRooms(now: number, force = false): void {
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

export function serializeMemoryEntryValue(entry: MemoryBlobEntry): string {
  if (entry.value !== undefined) {
    return entry.value;
  }
  const serialized = JSON.stringify(entry.objectValue) ?? "null";
  entry.value = serialized;
  return serialized;
}

export function writeMemoryBlobEntry(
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
        incrementMemoryStoreSetCount();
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
    incrementMemoryStoreSetCount();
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
  incrementMemoryStoreSetCount();
  setMemoryEntry(key, { ...entryData, etag: nextMemoryEtag() });
  const outboxInfo = extractRoomOutboxKeyInfo(key);
  if (outboxInfo) {
    enforceMemoryRoomOutboxLimits(outboxInfo.code, outboxInfo.bucketKey, now);
  }
  return { modified: true };
}
