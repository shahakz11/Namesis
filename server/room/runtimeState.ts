import { logRelayDiagnostic, recordRelayCasRetry } from "../relayLogger.js";
import { isRelayStoreAdapter } from "../store.js";
import {
  type BlobGetObjectWithMetadataResult,
  type BlobListResult,
  type BlobStoreLike,
  buildCasWriteOptions,
  CAS_RETRY_MAX_JITTER_MS,
  CAS_RETRY_MIN_JITTER_MS,
  type CachedPresenceState,
  type ClientTokenEntry,
  clientTokenKey,
  clientTokenPrefix,
  DIAGNOSTIC_WARN_COOLDOWN_MS,
  HOST_OPEN_RATE_LIMIT_MAX,
  HOST_OPEN_RATE_LIMIT_WINDOW_MS,
  IDLE_ROOM_TTL_MS,
  IP_LOOKUP_FAILURE_RATE_WINDOW_MS,
  isPlainObject,
  jsonResponse,
  type LoadedRoomMeta,
  MAX_CAS_RETRIES,
  MAX_INBOX_COUNT_ENTRIES,
  MAX_IP_LOOKUP_FAILURES_PER_WINDOW,
  MAX_PRESENCE_CACHE_ENTRIES,
  MAX_RATE_LIMIT_BUCKETS,
  MAX_SENDER_SLOT_CAS_RETRIES,
  metaKey,
  type PresenceEntry,
  presenceKey,
  RATE_LIMIT_MAP_EVICT_BATCH,
  RATE_LIMIT_SWEEP_MIN_INTERVAL_MS,
  type RateLimitBucket,
  ROOM_TTL_MS,
  type RoomApiResult,
  type RoomMeta,
  rateLimitKey,
  roomOutboxPrefix,
  roomPrefix,
  roomSeqKey,
  type SharedCounterEntry,
  storeGetObject,
  storeGetObjectWithMetadata,
  storeMdel,
  storeMgetObjects,
  storeSetObject,
} from "./types.js";

export const clientPollRateBuckets = new Map<string, number[]>();
export const hostSendRateBuckets = new Map<string, number[]>();
const ipLookupFailureRateBuckets = new Map<string, number[]>();
const rateLimitMapLastSweepAt = new Map<Map<string, number[]>, number>();
const senderPresenceCache = new Map<string, CachedPresenceState>();
const roomSenderPresenceCacheKeys = new Map<string, Set<string>>();
export const roomInboxPendingCounts = new Map<string, number>();
export const senderInboxPendingCounts = new Map<string, number>();
const roomSenderInboxCountKeys = new Map<string, Set<string>>();
export const inProcessRoomLocks = new Map<string, Promise<void>>();
export const inProcessIpRateLimitLocks = new Map<string, Promise<void>>();
export const inProcessRoomQuotaEpoch = new Map<string, number>();
export const inProcessSenderRateEpoch = new Map<string, number>();
const roomSenderRateEpochKeys = new Map<string, Set<string>>();
export const inProcessSenderIndexEpoch = new Map<string, number>();
let inProcessEpochSeq = 0;
let clientSendPruneCounter = 0;

let rateLimitBucketEvictionCount = 0;
const subsystemWarnLastAt = new Map<string, number>();

export function getRateLimitBucketEvictionCount(): number {
  return rateLimitBucketEvictionCount;
}

export function incrementClientSendPruneCounter(): number {
  clientSendPruneCounter += 1;
  return clientSendPruneCounter;
}

export function shouldEmitThrottledWarning(subsystem: string, now: number): boolean {
  const lastAt = subsystemWarnLastAt.get(subsystem);
  if (lastAt !== undefined && now >= lastAt && now - lastAt < DIAGNOSTIC_WARN_COOLDOWN_MS) {
    return false;
  }
  subsystemWarnLastAt.set(subsystem, now);
  return true;
}

export function resetInProcessRuntimeCaches(): void {
  hostSendRateBuckets.clear();
  senderPresenceCache.clear();
  roomSenderPresenceCacheKeys.clear();
  roomInboxPendingCounts.clear();
  senderInboxPendingCounts.clear();
  roomSenderInboxCountKeys.clear();
  inProcessRoomLocks.clear();
  inProcessIpRateLimitLocks.clear();
  inProcessRoomQuotaEpoch.clear();
  inProcessSenderRateEpoch.clear();
  roomSenderRateEpochKeys.clear();
  inProcessSenderIndexEpoch.clear();
  inProcessEpochSeq = 0;
  clientSendPruneCounter = 0;
}

export function resetRuntimeStateForTests(): void {
  clientPollRateBuckets.clear();
  ipLookupFailureRateBuckets.clear();
  rateLimitMapLastSweepAt.clear();
  rateLimitBucketEvictionCount = 0;
  subsystemWarnLastAt.clear();
  resetInProcessRuntimeCaches();
}

export function clearPresenceCacheForTests(): void {
  senderPresenceCache.clear();
  roomSenderPresenceCacheKeys.clear();
}

export function getRoomCacheIndexSizesForTests(): {
  presenceCacheSize: number;
  presenceRoomIndexSize: number;
  presenceIndexedKeyCount: number;
  senderRateEpochSize: number;
  senderRateRoomIndexSize: number;
  senderRateIndexedKeyCount: number;
} {
  let presenceIndexedKeyCount = 0;
  for (const roomKeys of roomSenderPresenceCacheKeys.values()) {
    presenceIndexedKeyCount += roomKeys.size;
  }
  let senderRateIndexedKeyCount = 0;
  for (const roomKeys of roomSenderRateEpochKeys.values()) {
    senderRateIndexedKeyCount += roomKeys.size;
  }
  return {
    presenceCacheSize: senderPresenceCache.size,
    presenceRoomIndexSize: roomSenderPresenceCacheKeys.size,
    presenceIndexedKeyCount,
    senderRateEpochSize: inProcessSenderRateEpoch.size,
    senderRateRoomIndexSize: roomSenderRateEpochKeys.size,
    senderRateIndexedKeyCount,
  };
}

export type RateLimitReservation =
  | { status: "allowed" }
  | { status: "rate_limited"; retryAfterSeconds: number }
  | { status: "conflict" };

interface RateLimitSlotSpec {
  key: string;
  maxRequests: number;
  windowMs: number;
}

export function extractActiveRateLimitTimestamps(
  parsed: Partial<RateLimitBucket> | null | undefined,
  now: number,
  windowMs: number = HOST_OPEN_RATE_LIMIT_WINDOW_MS,
): number[] {
  if (!parsed || !Array.isArray(parsed.timestamps)) {
    return [];
  }
  return parsed.timestamps
    .filter(
      (ts): ts is number => typeof ts === "number" && Number.isFinite(ts) && now - ts < windowMs,
    )
    .sort((a, b) => a - b);
}

export async function reserveRateLimitSlots(
  store: BlobStoreLike,
  specs: RateLimitSlotSpec[],
  now: number,
  prefetchedEntries?: Array<BlobGetObjectWithMetadataResult<RateLimitBucket> | null>,
): Promise<RateLimitReservation> {
  const committed = specs.map(() => false);
  let attempt = 0;
  return retryCasOperation<RateLimitReservation>(
    async () => {
      const currentAttempt = attempt;
      attempt += 1;
      const pending: Array<{ idx: number; spec: RateLimitSlotSpec }> = [];
      for (let i = 0; i < specs.length; i += 1) {
        const spec = specs[i];
        if (spec && !committed[i]) {
          pending.push({ idx: i, spec });
        }
      }
      if (pending.length === 0) {
        return { done: true, value: { status: "allowed" } };
      }

      const entries =
        currentAttempt === 0 && prefetchedEntries && prefetchedEntries.length === specs.length
          ? pending.map(({ idx }) => prefetchedEntries[idx] ?? null)
          : await Promise.all(
              pending.map(({ spec }) =>
                storeGetObjectWithMetadata<RateLimitBucket>(store, spec.key),
              ),
            );

      const activeLists: number[][] = [];
      for (let j = 0; j < pending.length; j += 1) {
        const item = pending[j];
        if (!item) continue;
        const existing = entries[j] ?? null;
        const active = existing
          ? extractActiveRateLimitTimestamps(existing.data, now, item.spec.windowMs)
          : [];
        if (active.length >= item.spec.maxRequests) {
          const oldest = active[0] ?? now;
          const retryAfterSeconds = Math.max(
            1,
            Math.ceil((oldest + item.spec.windowMs - now) / 1000),
          );
          return { done: true, value: { status: "rate_limited", retryAfterSeconds } };
        }
        activeLists.push(active);
      }

      const writeResults = await Promise.all(
        pending.map(({ spec }, j) => {
          const existing = entries[j] ?? null;
          const active = activeLists[j] ?? [];
          const bucket: RateLimitBucket = { timestamps: [...active, now] };
          return storeSetObject(store, spec.key, bucket, buildCasWriteOptions(existing));
        }),
      );

      let allCommitted = true;
      for (let j = 0; j < pending.length; j += 1) {
        const item = pending[j];
        if (item && writeResults[j]?.modified) {
          committed[item.idx] = true;
        } else {
          allCommitted = false;
        }
      }
      if (allCommitted) {
        return { done: true, value: { status: "allowed" } };
      }

      return { done: false };
    },
    () => ({ status: "conflict" }),
  );
}

export async function reserveHostOpenRateLimitSlot(
  store: BlobStoreLike,
  clientIp: string,
  now: number,
): Promise<RateLimitReservation> {
  return reserveRateLimitSlots(
    store,
    [
      {
        key: rateLimitKey(clientIp),
        maxRequests: HOST_OPEN_RATE_LIMIT_MAX,
        windowMs: HOST_OPEN_RATE_LIMIT_WINDOW_MS,
      },
    ],
    now,
  );
}

export function fixedWindowRateLimitKey(baseKey: string, now: number, windowMs: number): string {
  const windowIdx = Math.floor(now / windowMs);
  return `${baseKey}:${windowIdx}`;
}

export function fixedWindowRetryAfterSeconds(now: number, windowMs: number): number {
  const windowEnd = (Math.floor(now / windowMs) + 1) * windowMs;
  return Math.max(1, Math.ceil((windowEnd - now) / 1000));
}

export async function consumeSharedRateLimit(
  store: BlobStoreLike,
  baseKey: string,
  maxRequests: number,
  windowMs: number,
  now: number,
): Promise<RateLimitReservation> {
  if (typeof store.incrBy === "function") {
    const windowKey = fixedWindowRateLimitKey(baseKey, now, windowMs);
    const count = await store.incrBy(windowKey, 1, { ttlMs: windowMs });
    if (count > maxRequests) {
      return {
        status: "rate_limited",
        retryAfterSeconds: fixedWindowRetryAfterSeconds(now, windowMs),
      };
    }
    return { status: "allowed" };
  }
  return reserveRateLimitSlots(store, [{ key: baseKey, maxRequests, windowMs }], now);
}

export async function storeIncrBy(
  store: BlobStoreLike,
  key: string,
  delta: number,
  options?: { ttlMs?: number },
): Promise<number> {
  if (typeof store.incrBy === "function") {
    return store.incrBy(key, delta, options);
  }
  let fallbackNext = delta;
  for (let attempt = 0; attempt < MAX_SENDER_SLOT_CAS_RETRIES; attempt += 1) {
    const existing = await storeGetObjectWithMetadata<SharedCounterEntry | number>(store, key);
    const now = Date.now();
    let current = 0;
    let expiresAt: number | undefined;
    if (existing !== null) {
      if (typeof existing.data === "number" && Number.isFinite(existing.data)) {
        current = existing.data;
      } else if (
        isPlainObject(existing.data) &&
        typeof existing.data["value"] === "number" &&
        Number.isFinite(existing.data["value"])
      ) {
        const rawExpiresAt = existing.data["expiresAt"];
        const validExpiresAt =
          typeof rawExpiresAt === "number" && Number.isFinite(rawExpiresAt)
            ? rawExpiresAt
            : undefined;
        if (validExpiresAt === undefined || now < validExpiresAt) {
          current = existing.data["value"];
          expiresAt = validExpiresAt;
        }
      }
    }
    if (expiresAt === undefined && options?.ttlMs !== undefined && options.ttlMs > 0) {
      expiresAt = now + options.ttlMs;
    }
    const next = current + delta;
    fallbackNext = next;
    const payload: SharedCounterEntry =
      expiresAt !== undefined ? { value: next, expiresAt } : { value: next };
    const writeResult = await storeSetObject(store, key, payload, buildCasWriteOptions(existing));
    if (writeResult.modified) {
      return next;
    }
    if (attempt < MAX_SENDER_SLOT_CAS_RETRIES - 1) {
      recordRelayCasRetry();
      await sleepCasJitter();
    }
  }
  return fallbackNext;
}

export async function decrementSharedCounter(
  store: BlobStoreLike,
  key: string,
  amount: number,
): Promise<number> {
  if (amount <= 0) return 0;
  const next = await storeIncrBy(store, key, -amount);
  if (next < 0) {
    await storeIncrBy(store, key, -next);
    return 0;
  }
  return next;
}

function nextInProcessEpoch(): number {
  inProcessEpochSeq += 1;
  return inProcessEpochSeq;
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

function setSenderPresenceCacheEntry(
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

function clearRoomCaches(code: string): void {
  roomInboxPendingCounts.delete(code);
  hostSendRateBuckets.delete(code);
  inProcessRoomQuotaEpoch.delete(code);
  inProcessSenderIndexEpoch.delete(code);
  clearRoomIndexedEntries(senderPresenceCache, roomSenderPresenceCacheKeys, code);
  clearRoomIndexedEntries(inProcessSenderRateEpoch, roomSenderRateEpochKeys, code);
  clearRoomSenderInboxPendingCounts(code);
}

function createUniqueSuffix(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  }
  return Math.random().toString(36).slice(2, 14).padEnd(12, "0");
}

export function formatSortableMessageMeta(
  seq: number,
  now: number,
  senderTag?: string,
): { id: string; seq: number } {
  const seqPart = String(seq).padStart(15, "0");
  const tsPart = String(now).padStart(15, "0");
  const id = senderTag
    ? `${seqPart}_${tsPart}_${senderTag}_${createUniqueSuffix()}`
    : `${seqPart}_${tsPart}_${createUniqueSuffix()}`;
  return { id, seq };
}

export async function createSortableMessageMeta(
  store: BlobStoreLike,
  code: string,
  now: number,
  senderTag?: string,
): Promise<{ id: string; seq: number }> {
  const seqKey = roomSeqKey(code);
  const seq =
    typeof store.incrBy === "function"
      ? await store.incrBy(seqKey, 1)
      : await withRoomContentionLock(store, code, () => storeIncrBy(store, seqKey, 1));
  return formatSortableMessageMeta(seq, now, senderTag);
}

function pruneRateLimitMap(
  buckets: Map<string, number[]>,
  cutoff: number,
  now: number,
  subsystem: string,
): void {
  if (buckets.size <= MAX_RATE_LIMIT_BUCKETS) return;
  const lastSweepAt = rateLimitMapLastSweepAt.get(buckets) ?? -Infinity;
  if (now < lastSweepAt || now - lastSweepAt >= RATE_LIMIT_SWEEP_MIN_INTERVAL_MS) {
    rateLimitMapLastSweepAt.set(buckets, now);
    for (const [bucketKey, timestamps] of buckets) {
      const lastTs = timestamps[timestamps.length - 1];
      if (lastTs === undefined || lastTs <= cutoff) {
        buckets.delete(bucketKey);
      }
    }
  }
  if (buckets.size > MAX_RATE_LIMIT_BUCKETS) {
    const evictCount = Math.max(RATE_LIMIT_MAP_EVICT_BATCH, buckets.size - MAX_RATE_LIMIT_BUCKETS);
    let evicted = 0;
    for (const oldestKey of buckets.keys()) {
      buckets.delete(oldestKey);
      evicted += 1;
      if (evicted >= evictCount) {
        break;
      }
    }
    if (evicted > 0) {
      rateLimitBucketEvictionCount += evicted;
      if (shouldEmitThrottledWarning(subsystem, now)) {
        logRelayDiagnostic(
          "server.room.rate_limit_eviction",
          "Evicted oldest in-memory rate-limit buckets at capacity",
          {
            level: "warn",
            subsystem,
            evictedCount: evicted,
            totalCount: rateLimitBucketEvictionCount,
            limit: MAX_RATE_LIMIT_BUCKETS,
          },
        );
      }
    }
  }
}

export function consumeRateLimit(
  buckets: Map<string, number[]>,
  key: string,
  maxRequests: number,
  windowMs: number,
  now: number,
  subsystem: string,
): boolean {
  const cutoff = now - windowMs;
  const existing = buckets.get(key);
  const recent = existing ? existing.filter((ts) => ts > cutoff) : [];

  if (recent.length >= maxRequests) {
    buckets.set(key, recent);
    return false;
  }

  recent.push(now);
  buckets.set(key, recent);
  pruneRateLimitMap(buckets, cutoff, now, subsystem);

  return true;
}

export function checkLocalIpLookupFailureRateLimit(
  clientIp: string,
  now: number,
): RoomApiResult | null {
  const existing = ipLookupFailureRateBuckets.get(clientIp);
  if (!existing) return null;
  const cutoff = now - IP_LOOKUP_FAILURE_RATE_WINDOW_MS;
  const recent = existing.filter((ts) => ts > cutoff);
  if (recent.length === 0) {
    ipLookupFailureRateBuckets.delete(clientIp);
    return null;
  }
  if (recent.length >= MAX_IP_LOOKUP_FAILURES_PER_WINDOW) {
    ipLookupFailureRateBuckets.set(clientIp, recent);
    const oldest = recent[0] ?? now;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((oldest + IP_LOOKUP_FAILURE_RATE_WINDOW_MS - now) / 1000),
    );
    return jsonResponse({ ok: false, error: "RATE_LIMITED" }, 429, {
      "Retry-After": String(retryAfterSeconds),
    });
  }
  if (recent.length !== existing.length) {
    ipLookupFailureRateBuckets.set(clientIp, recent);
  }
  return null;
}

export function recordLocalIpLookupFailure(clientIp: string, now: number): void {
  consumeRateLimit(
    ipLookupFailureRateBuckets,
    clientIp,
    MAX_IP_LOOKUP_FAILURES_PER_WINDOW,
    IP_LOOKUP_FAILURE_RATE_WINDOW_MS,
    now,
    "ip_lookup_failure_rate_limit",
  );
}

export async function deleteRoomKeys(store: BlobStoreLike, code: string): Promise<void> {
  clearRoomCaches(code);
  const { blobs } = await store.list({ prefix: roomPrefix(code) });
  if (blobs.length === 0) return;
  await storeMdel(
    store,
    blobs.map((blob) => blob.key),
  );
}

export async function loadRoomMetaWithEtag(
  store: BlobStoreLike,
  code: string,
): Promise<LoadedRoomMeta | null> {
  const entry = await storeGetObjectWithMetadata<RoomMeta>(store, metaKey(code));
  if (!entry) return null;
  const parsed = entry.data;
  if (!parsed || typeof parsed.hostToken !== "string" || typeof parsed.updatedAt !== "number") {
    await deleteRoomKeys(store, code);
    return null;
  }
  const ageMs = Date.now() - parsed.updatedAt;
  if (ageMs > ROOM_TTL_MS) {
    await deleteRoomKeys(store, code);
    return null;
  }
  if (ageMs > IDLE_ROOM_TTL_MS) {
    const { blobs } = await store.list({ prefix: clientTokenPrefix(code) });
    if (blobs.length === 0) {
      await deleteRoomKeys(store, code);
      return null;
    }
  }
  return { meta: parsed, etag: entry.etag };
}

export async function loadRoomMeta(store: BlobStoreLike, code: string): Promise<RoomMeta | null> {
  const loaded = await loadRoomMetaWithEtag(store, code);
  return loaded?.meta ?? null;
}

export async function pruneExcessKeys(
  store: BlobStoreLike,
  prefix: string,
  maxSize: number,
): Promise<{ prunedCount: number; remainingCount: number }> {
  const { blobs } = await store.list({ prefix });
  if (blobs.length <= maxSize) {
    return { prunedCount: 0, remainingCount: blobs.length };
  }
  const sorted = blobs.map((b) => b.key).sort();
  const excess = sorted.slice(0, sorted.length - maxSize);
  await storeMdel(store, excess);
  return { prunedCount: excess.length, remainingCount: maxSize };
}

function extractOutboxMessageIdFromKey(key: string): string {
  const lastColon = key.lastIndexOf(":");
  return lastColon >= 0 ? key.slice(lastColon + 1) : key;
}

export async function pruneExcessRoomOutboxKeys(
  store: BlobStoreLike,
  code: string,
  maxSize: number,
): Promise<{ prunedCount: number; remainingCount: number }> {
  const { blobs } = await store.list({ prefix: roomOutboxPrefix(code) });
  if (blobs.length <= maxSize) {
    return { prunedCount: 0, remainingCount: blobs.length };
  }
  const sorted = blobs
    .map((b) => b.key)
    .sort((a, b) => {
      const idCmp = extractOutboxMessageIdFromKey(a).localeCompare(
        extractOutboxMessageIdFromKey(b),
      );
      return idCmp !== 0 ? idCmp : a.localeCompare(b);
    });
  const excess = sorted.slice(0, sorted.length - maxSize);
  await storeMdel(store, excess);
  return { prunedCount: excess.length, remainingCount: maxSize };
}

function maxOptionalTimestamp(a: number | undefined, b: number | undefined): number | undefined {
  const validA = typeof a === "number" && Number.isFinite(a) ? a : undefined;
  const validB = typeof b === "number" && Number.isFinite(b) ? b : undefined;
  if (validA === undefined) return validB;
  if (validB === undefined) return validA;
  return Math.max(validA, validB);
}

function buildUpdatedClientTokenEntry(
  tokenEntry: ClientTokenEntry,
  lastPresenceAt: number,
  lastPolledAt: number | undefined,
): ClientTokenEntry {
  return {
    token: tokenEntry.token,
    ...(tokenEntry.createdAt !== undefined ? { createdAt: tokenEntry.createdAt } : {}),
    lastPresenceAt,
    ...(lastPolledAt !== undefined ? { lastPolledAt } : {}),
    ...(tokenEntry.rejectedAt !== undefined ? { rejectedAt: tokenEntry.rejectedAt } : {}),
  };
}

export function buildPresenceWriteOps(
  store: BlobStoreLike,
  code: string,
  senderId: string,
  now: number,
  throttleMs: number,
  tokenEntry: ClientTokenEntry | null,
  options?: { isPoll?: boolean; preserveLastPolled?: boolean },
): Array<Promise<unknown>> {
  const isPoll = options?.isPoll === true;
  const preserveLastPolled = options?.preserveLastPolled === true;
  const useLocalPresenceCache = !(isRelayStoreAdapter(store) && store.isExternal);
  const cacheKey = `${code}:${senderId}`;
  const cached = useLocalPresenceCache ? senderPresenceCache.get(cacheKey) : undefined;
  const prevLastSeen = maxOptionalTimestamp(cached?.lastSeen, tokenEntry?.lastPresenceAt);
  const prevLastPolledAt = maxOptionalTimestamp(cached?.lastPolledAt, tokenEntry?.lastPolledAt);

  if (
    throttleMs > 0 &&
    prevLastSeen !== undefined &&
    now - prevLastSeen < throttleMs &&
    (!isPoll || prevLastPolledAt !== undefined)
  ) {
    if (
      useLocalPresenceCache &&
      (!cached || cached.lastSeen < prevLastSeen || cached.lastPolledAt !== prevLastPolledAt)
    ) {
      setSenderPresenceCacheEntry(code, cacheKey, {
        lastSeen: prevLastSeen,
        lastPolledAt: prevLastPolledAt,
      });
    }
    return [];
  }

  // If this is the first poll within the throttle window, update lastPolledAt in place
  // on the existing timestamped key so no duplicate presence key or extra delete is created.
  if (
    isPoll &&
    throttleMs > 0 &&
    prevLastSeen !== undefined &&
    now - prevLastSeen < throttleMs &&
    prevLastPolledAt === undefined
  ) {
    const entry: PresenceEntry = {
      senderId,
      lastSeen: prevLastSeen,
      lastPolledAt: now,
    };
    if (useLocalPresenceCache) {
      setSenderPresenceCacheEntry(code, cacheKey, {
        lastSeen: prevLastSeen,
        lastPolledAt: now,
      });
    }
    const ops: Array<Promise<unknown>> = [
      storeSetObject(store, presenceKey(code, senderId, prevLastSeen), entry),
    ];
    if (tokenEntry) {
      ops.push(
        storeSetObject(
          store,
          clientTokenKey(code, senderId),
          buildUpdatedClientTokenEntry(tokenEntry, prevLastSeen, now),
        ),
      );
    }
    return ops;
  }

  const nextLastPolledAt = isPoll
    ? now
    : preserveLastPolled && prevLastPolledAt !== undefined
      ? prevLastPolledAt
      : undefined;

  const entry: PresenceEntry = {
    senderId,
    lastSeen: now,
    ...(nextLastPolledAt !== undefined ? { lastPolledAt: nextLastPolledAt } : {}),
  };

  if (useLocalPresenceCache) {
    setSenderPresenceCacheEntry(code, cacheKey, {
      lastSeen: now,
      lastPolledAt: nextLastPolledAt,
    });
  }

  const ops: Array<Promise<unknown>> = [
    storeSetObject(store, presenceKey(code, senderId, now), entry),
  ];
  if (tokenEntry) {
    ops.push(
      storeSetObject(
        store,
        clientTokenKey(code, senderId),
        buildUpdatedClientTokenEntry(tokenEntry, now, nextLastPolledAt),
      ),
    );
  }
  if (prevLastSeen !== undefined && prevLastSeen !== now) {
    ops.push(store.delete(presenceKey(code, senderId, prevLastSeen)));
  }
  return ops;
}

const nativeSetTimeout = globalThis.setTimeout;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    nativeSetTimeout(resolve, ms);
  });
}

export function sleepCasJitter(): Promise<void> {
  const jitterMs =
    CAS_RETRY_MIN_JITTER_MS +
    Math.floor(Math.random() * (CAS_RETRY_MAX_JITTER_MS - CAS_RETRY_MIN_JITTER_MS + 1));
  return sleep(jitterMs);
}

type CasAttemptResult<T> = { done: true; value: T } | { done: false };

export async function retryCasOperation<T>(
  operation: () => Promise<CasAttemptResult<T>>,
  onConflict: () => T,
): Promise<T> {
  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
    const result = await operation();
    if (result.done) {
      return result.value;
    }
    if (attempt < MAX_CAS_RETRIES - 1) {
      recordRelayCasRetry();
      await sleepCasJitter();
    }
  }
  return onConflict();
}

export async function runWithCasRetry(
  operation: () => Promise<{ committed: true; response: RoomApiResult } | { committed: false }>,
): Promise<RoomApiResult> {
  return retryCasOperation<RoomApiResult>(
    async () => {
      const result = await operation();
      return result.committed ? { done: true, value: result.response } : { done: false };
    },
    () => jsonResponse({ ok: false, error: "WRITE_CONFLICT" }, 409),
  );
}

interface PollQueueOptions<TRaw extends { seq: number }, TProjected> {
  store: BlobStoreLike;
  blobs: BlobListResult["blobs"];
  ackKeySet: ReadonlySet<string>;
  maxQueueSize: number;
  ackCount: number;
  afterSeq: number;
  parseAndProject: (parsed: TRaw) => TProjected | null;
  extraFetchKey?: string;
}

interface PollQueueResult<TProjected, TExtra = unknown> {
  messages: TProjected[];
  keysToDelete: string[];
  extraValue: TExtra | null;
}

export async function pollMessageQueue<TRaw extends { seq: number }, TProjected, TExtra = unknown>({
  store,
  blobs,
  ackKeySet,
  maxQueueSize,
  ackCount,
  afterSeq,
  parseAndProject,
  extraFetchKey,
}: PollQueueOptions<TRaw, TProjected>): Promise<PollQueueResult<TProjected, TExtra>> {
  const keysToDelete: string[] = [];
  const remainingKeys: string[] = [];
  for (const blob of blobs) {
    if (ackKeySet.has(blob.key)) {
      keysToDelete.push(blob.key);
    } else {
      remainingKeys.push(blob.key);
    }
  }
  remainingKeys.sort();

  let keysToFetch = remainingKeys;
  if (remainingKeys.length > maxQueueSize) {
    const excessCount = remainingKeys.length - maxQueueSize;
    keysToDelete.push(...remainingKeys.slice(0, excessCount));
    keysToFetch = remainingKeys.slice(excessCount);
  }

  let fetchedValues: Array<TRaw | null> = [];
  let extraValue: TExtra | null = null;
  if (keysToFetch.length > 0 && extraFetchKey !== undefined) {
    const batch = await storeMgetObjects<unknown>(store, [...keysToFetch, extraFetchKey]);
    fetchedValues = batch.slice(0, keysToFetch.length) as Array<TRaw | null>;
    extraValue = (batch[keysToFetch.length] ?? null) as TExtra | null;
  } else if (keysToFetch.length > 0) {
    fetchedValues = await storeMgetObjects<TRaw>(store, keysToFetch);
  } else if (extraFetchKey !== undefined) {
    extraValue = await storeGetObject<TExtra>(store, extraFetchKey);
  }

  const messages: TProjected[] = [];
  for (let i = 0; i < keysToFetch.length; i += 1) {
    const key = keysToFetch[i];
    if (key === undefined) continue;
    const parsed = fetchedValues[i] ?? null;
    if (!parsed || typeof parsed.seq !== "number") {
      keysToDelete.push(key);
      continue;
    }
    const projected = parseAndProject(parsed);
    if (projected === null) {
      keysToDelete.push(key);
      continue;
    }
    if (ackCount === 0 && afterSeq > 0 && parsed.seq <= afterSeq) {
      keysToDelete.push(key);
      continue;
    }
    messages.push(projected);
  }

  return { messages, keysToDelete, extraValue };
}
