import type { RelayStoreMode } from "../relayLogger.js";
import {
  createRelayStore,
  isExternalRelayStoreRequired,
  isRelayStoreAdapter,
  type RelayStoreAdapter,
  type RelayStoreReadiness,
  resolveConfiguredRelayStoreUrl,
} from "../store.js";
import {
  countMemoryRooms,
  getMaxMemoryRooms,
  getMemoryEvictionCounters,
  pruneExpiredMemoryRooms,
  resetMemoryEvictionState,
  serializeMemoryEntryValue,
  setMaxMemoryRooms,
  writeMemoryBlobEntry,
} from "./memoryStoreEviction.js";
import {
  deleteMemoryEntry,
  getMemoryStoreSetCount,
  incrementMemoryStoreSetCount,
  indexMemoryKey,
  listMemoryKeys,
  type MemoryBlobEntry,
  memoryStoreMap,
  nextMemoryEtag,
  resetMemoryStoreIndexState,
} from "./memoryStoreIndex.js";
import {
  getRateLimitBucketEvictionCount,
  resetInProcessRuntimeCaches,
  resetRuntimeStateForTests,
} from "./runtimeState.js";
import {
  buildExternalStoreHealthMetadata,
  probeStoreHealthWithTimeout,
  type StoreHealthProbeOutcome,
} from "./storeHealthProbe.js";
import { resetStreamOpenRateBuckets } from "./streamRateLimit.js";
import {
  type BlobGetObjectWithMetadataResult,
  type BlobGetWithMetadataResult,
  type BlobListResult,
  type BlobSetOptions,
  type BlobStoreLike,
  type BlobWriteResult,
  CLIENT_REGISTER_RATE_WINDOW_MS,
  CLIENT_SEND_RATE_WINDOW_MS,
  CLOSED_ROOM_TOMBSTONE_TTL_MS,
  DEFAULT_MAX_MEMORY_ROOMS,
  HOST_OPEN_RATE_LIMIT_WINDOW_MS,
  IDLE_ROOM_TTL_MS,
  parseJson,
  ROOM_TTL_MS,
} from "./types.js";

let storeOverrideForTests: BlobStoreLike | null = null;
let activeRelayStore: RelayStoreAdapter | null = null;
let activeRelayStoreUrl: string | null = null;
let activeRelayStoreRequireExternal = false;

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
  incrementMemoryStoreSetCount();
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
    return countMemoryRooms() < getMaxMemoryRooms();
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

export function resetMemoryStoreForTests(): void {
  resetMemoryStoreIndexState();
  resetMemoryEvictionState();
  storeOverrideForTests = null;
  if (activeRelayStore && activeRelayStore !== memoryStore) void activeRelayStore.close();
  activeRelayStore = null;
  activeRelayStoreUrl = null;
  activeRelayStoreRequireExternal = false;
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
  const evictionCounters = getMemoryEvictionCounters();
  return {
    outboxSenderDrops: evictionCounters.outboxSenderDrops,
    outboxRoomDrops: evictionCounters.outboxRoomDrops,
    memoryRateLimitKeyEvictions: evictionCounters.memoryRateLimitKeyEvictions,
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
  setMaxMemoryRooms(limit);
}

export function listMemoryStoreKeysForTests(prefix = ""): string[] {
  return listMemoryKeys(prefix);
}

export function getMemoryStoreSetCountForTests(): number {
  return getMemoryStoreSetCount();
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

interface CachedStoreHealthProbe extends StoreHealthProbeOutcome {
  readonly store: BlobStoreLike;
  readonly checkedAt: number;
}

let cachedStoreHealthProbe: CachedStoreHealthProbe | null = null;
let inFlightStoreHealthProbe: {
  readonly store: BlobStoreLike;
  readonly promise: Promise<StoreHealthProbeOutcome>;
} | null = null;

function buildStoreHealthMetadata(
  storeMode: RelayStoreMode,
  now: number,
  externalHealthy: boolean,
): RoomStoreHealthMetadata {
  pruneExpiredMemoryRooms(now, false);
  const activeRooms = countMemoryRooms();
  const maxRooms = getMaxMemoryRooms();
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
    closedRoomTombstoneTtlMs: CLOSED_ROOM_TOMBSTONE_TTL_MS,
    maxRooms: DEFAULT_MAX_MEMORY_ROOMS,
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
  cachedStoreHealthProbe = null;
  inFlightStoreHealthProbe = null;
  for (const store of storesToClose) await store.close();
}

export function getRoomStoreHealthMetadata(now: number = Date.now()): RoomStoreHealthMetadata {
  const requireExternal = isExternalRelayStoreRequired();
  if (!storeOverrideForTests && requireExternal && resolveConfiguredRelayStoreUrl() === null) {
    return buildStoreHealthMetadata("memory", now, false);
  }
  const { store, storeMode } = resolveStore();
  const modeAllowed = !requireExternal || storeMode === "redis";
  const cached = cachedStoreHealthProbe?.store === store ? cachedStoreHealthProbe : null;
  if (isRelayStoreAdapter(store) && store.isExternal) {
    const lastKnownReady = store.getLastKnownReady ? store.getLastKnownReady() : true;
    const readiness = cached?.readiness ?? store.getLastKnownReadiness?.();
    const ready = modeAllowed && lastKnownReady && (cached ? cached.healthy : true);
    return buildExternalStoreHealthMetadata(storeMode, ready, readiness);
  }
  return buildStoreHealthMetadata(storeMode, now, modeAllowed && (cached ? cached.healthy : true));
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
  const isExternalAdapter = isRelayStoreAdapter(store) && store.isExternal;
  const formatResult = (healthy: boolean, readiness?: RelayStoreReadiness) =>
    isExternalAdapter
      ? buildExternalStoreHealthMetadata(storeMode, modeAllowed && healthy, readiness)
      : buildStoreHealthMetadata(storeMode, now, modeAllowed && healthy);
  if (!modeAllowed) {
    const cached = cachedStoreHealthProbe?.store === store ? cachedStoreHealthProbe : null;
    return formatResult(false, cached?.readiness);
  }
  if (!isExternalAdapter && typeof store.checkHealth !== "function") {
    return buildStoreHealthMetadata(storeMode, now, true);
  }
  if (
    cachedStoreHealthProbe !== null &&
    cachedStoreHealthProbe.store === store &&
    now >= cachedStoreHealthProbe.checkedAt &&
    now - cachedStoreHealthProbe.checkedAt < STORE_HEALTH_CACHE_TTL_MS
  ) {
    return formatResult(cachedStoreHealthProbe.healthy, cachedStoreHealthProbe.readiness);
  }
  let probePromise: Promise<StoreHealthProbeOutcome>;
  if (inFlightStoreHealthProbe !== null && inFlightStoreHealthProbe.store === store) {
    probePromise = inFlightStoreHealthProbe.promise;
  } else {
    probePromise = probeStoreHealthWithTimeout(store, STORE_HEALTH_PROBE_TIMEOUT_MS);
    inFlightStoreHealthProbe = { store, promise: probePromise };
  }
  let outcome: StoreHealthProbeOutcome;
  try {
    outcome = await probePromise;
  } finally {
    if (inFlightStoreHealthProbe?.promise === probePromise) inFlightStoreHealthProbe = null;
  }
  if (resolveStore().store === store) {
    cachedStoreHealthProbe = {
      store,
      healthy: outcome.healthy,
      ...(outcome.readiness ? { readiness: outcome.readiness } : {}),
      checkedAt: now,
    };
  }
  return formatResult(outcome.healthy, outcome.readiness);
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
