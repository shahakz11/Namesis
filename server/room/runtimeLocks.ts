import {
  hostSendRateBuckets,
  inProcessIpRateLimitLocks,
  inProcessRoomLocks,
  inProcessRoomQuotaEpoch,
  inProcessSenderIndexEpoch,
  inProcessSenderRateEpoch,
  inProcessSenderSlotLocks,
  nextInProcessEpoch,
  roomInboxPendingCounts,
  roomSenderInboxCountKeys,
  roomSenderPresenceCacheKeys,
  roomSenderRateEpochKeys,
  senderInboxPendingCounts,
  senderPresenceCache,
  subsystemWarnLastAt,
} from "./runtimeState.js";
import {
  type BlobStoreLike,
  type CachedPresenceState,
  DIAGNOSTIC_WARN_COOLDOWN_MS,
  MAX_INBOX_COUNT_ENTRIES,
  MAX_PRESENCE_CACHE_ENTRIES,
} from "./types.js";

export function shouldEmitThrottledWarning(subsystem: string, now: number): boolean {
  const lastAt = subsystemWarnLastAt.get(subsystem);
  if (lastAt !== undefined && now >= lastAt && now - lastAt < DIAGNOSTIC_WARN_COOLDOWN_MS) {
    return false;
  }
  subsystemWarnLastAt.set(subsystem, now);
  return true;
}

export function bumpInProcessRoomQuotaEpoch(code: string): void {
  setBoundedMapEntry(inProcessRoomQuotaEpoch, code, nextInProcessEpoch(), MAX_INBOX_COUNT_ENTRIES);
}

export function bumpInProcessSenderRateEpoch(senderCountKey: string): void {
  setRoomIndexedBoundedEntry(
    inProcessSenderRateEpoch,
    roomSenderRateEpochKeys,
    senderCountKey,
    nextInProcessEpoch(),
    MAX_INBOX_COUNT_ENTRIES,
  );
}

export function bumpInProcessSenderIndexEpoch(code: string): void {
  setBoundedMapEntry(
    inProcessSenderIndexEpoch,
    code,
    nextInProcessEpoch(),
    MAX_INBOX_COUNT_ENTRIES,
  );
}

export function decrementPendingCount(map: Map<string, number>, key: string): void {
  const current = map.get(key);
  if (current === undefined) return;
  if (current <= 1) {
    map.delete(key);
  } else {
    map.set(key, current - 1);
  }
}

function withInProcessKeyedLock<T>(
  locks: Map<string, Promise<void>>,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = locks.get(key);
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev ? prev.then(() => current) : current;
  locks.set(key, tail);

  const cleanup = (): void => {
    release();
    if (locks.get(key) === tail) {
      locks.delete(key);
    }
  };

  const run = (): Promise<T> => {
    try {
      const result = fn();
      result.then(cleanup, cleanup);
      return result;
    } catch (err) {
      cleanup();
      return Promise.reject(err);
    }
  };

  return prev ? prev.then(run) : run();
}

export function withRoomContentionLock<T>(
  _store: BlobStoreLike,
  code: string,
  fn: () => Promise<T>,
): Promise<T> {
  return withInProcessKeyedLock(inProcessRoomLocks, code, fn);
}

export function withSenderSlotContentionLock<T>(
  _store: BlobStoreLike,
  code: string,
  fn: () => Promise<T>,
): Promise<T> {
  return withInProcessKeyedLock(inProcessSenderSlotLocks, code, fn);
}

export function withIpContentionLock<T>(
  _store: BlobStoreLike,
  clientIp: string,
  fn: () => Promise<T>,
): Promise<T> {
  return withInProcessKeyedLock(inProcessIpRateLimitLocks, clientIp, fn);
}

export function setBoundedMapEntry<T>(
  map: Map<string, T>,
  key: string,
  value: T,
  maxSize: number,
): void {
  map.set(key, value);
  while (map.size > maxSize) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function extractRoomCodeFromSenderCountKey(key: string): string | null {
  const sep = key.indexOf(":");
  return sep > 0 ? key.slice(0, sep) : null;
}

function deleteSenderInboxPendingCountKey(senderCountKey: string, knownCode?: string): void {
  if (!senderInboxPendingCounts.delete(senderCountKey)) {
    return;
  }
  const code = knownCode ?? extractRoomCodeFromSenderCountKey(senderCountKey);
  if (!code) return;
  const roomKeys = roomSenderInboxCountKeys.get(code);
  if (!roomKeys) return;
  roomKeys.delete(senderCountKey);
  if (roomKeys.size === 0) {
    roomSenderInboxCountKeys.delete(code);
  }
}

export function setSenderInboxPendingCount(
  code: string,
  senderCountKey: string,
  count: number,
): void {
  const isNew = !senderInboxPendingCounts.has(senderCountKey);
  senderInboxPendingCounts.set(senderCountKey, count);
  if (isNew) {
    let roomKeys = roomSenderInboxCountKeys.get(code);
    if (!roomKeys) {
      roomKeys = new Set<string>();
      roomSenderInboxCountKeys.set(code, roomKeys);
    }
    roomKeys.add(senderCountKey);
  }
  while (senderInboxPendingCounts.size > MAX_INBOX_COUNT_ENTRIES) {
    const oldestKey = senderInboxPendingCounts.keys().next().value;
    if (oldestKey === undefined) break;
    deleteSenderInboxPendingCountKey(oldestKey);
  }
}

export function decrementSenderInboxPendingCount(code: string, senderCountKey: string): void {
  const current = senderInboxPendingCounts.get(senderCountKey);
  if (current === undefined) return;
  if (current <= 1) {
    deleteSenderInboxPendingCountKey(senderCountKey, code);
  } else {
    senderInboxPendingCounts.set(senderCountKey, current - 1);
  }
}

export function clearRoomSenderInboxPendingCounts(code: string): void {
  const roomKeys = roomSenderInboxCountKeys.get(code);
  if (!roomKeys) return;
  for (const key of roomKeys) {
    senderInboxPendingCounts.delete(key);
  }
  roomSenderInboxCountKeys.delete(code);
}

function deleteRoomIndexedEntry<T>(
  map: Map<string, T>,
  roomKeyIndex: Map<string, Set<string>>,
  key: string,
  knownCode?: string,
): void {
  if (!map.delete(key)) {
    return;
  }
  const code = knownCode ?? extractRoomCodeFromSenderCountKey(key);
  if (!code) return;
  const roomKeys = roomKeyIndex.get(code);
  if (!roomKeys) return;
  roomKeys.delete(key);
  if (roomKeys.size === 0) {
    roomKeyIndex.delete(code);
  }
}

function setRoomIndexedBoundedEntry<T>(
  map: Map<string, T>,
  roomKeyIndex: Map<string, Set<string>>,
  key: string,
  value: T,
  maxSize: number,
  knownCode?: string,
): void {
  const isNew = !map.has(key);
  map.set(key, value);
  if (isNew) {
    const code = knownCode ?? extractRoomCodeFromSenderCountKey(key);
    if (code) {
      let roomKeys = roomKeyIndex.get(code);
      if (!roomKeys) {
        roomKeys = new Set<string>();
        roomKeyIndex.set(code, roomKeys);
      }
      roomKeys.add(key);
    }
  }
  while (map.size > maxSize) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    deleteRoomIndexedEntry(map, roomKeyIndex, oldestKey);
  }
}

function clearRoomIndexedEntries<T>(
  map: Map<string, T>,
  roomKeyIndex: Map<string, Set<string>>,
  code: string,
): void {
  const roomKeys = roomKeyIndex.get(code);
  if (!roomKeys) return;
  for (const key of roomKeys) {
    map.delete(key);
  }
  roomKeyIndex.delete(code);
}

export function setSenderPresenceCacheEntry(
  code: string,
  cacheKey: string,
  state: CachedPresenceState,
): void {
  setRoomIndexedBoundedEntry(
    senderPresenceCache,
    roomSenderPresenceCacheKeys,
    cacheKey,
    state,
    MAX_PRESENCE_CACHE_ENTRIES,
    code,
  );
}

export function deleteSenderPresenceCacheEntry(code: string, cacheKey: string): void {
  deleteRoomIndexedEntry(senderPresenceCache, roomSenderPresenceCacheKeys, cacheKey, code);
}

export function clearRoomCaches(code: string): void {
  roomInboxPendingCounts.delete(code);
  hostSendRateBuckets.delete(code);
  inProcessRoomQuotaEpoch.delete(code);
  inProcessSenderIndexEpoch.delete(code);
  clearRoomIndexedEntries(senderPresenceCache, roomSenderPresenceCacheKeys, code);
  clearRoomIndexedEntries(inProcessSenderRateEpoch, roomSenderRateEpochKeys, code);
  clearRoomSenderInboxPendingCounts(code);
}
