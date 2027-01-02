import { isMemoryStore } from "./memoryStore.js";
import { memoryStoreMap } from "./memoryStoreIndex.js";
import {
  checkLocalIpLookupFailureRateLimit,
  extractActiveRateLimitTimestamps,
  fixedWindowRateLimitKey,
  fixedWindowRetryAfterSeconds,
  recordLocalIpLookupFailure,
  reserveRateLimitSlots,
} from "./runtimeRateLimits.js";
import {
  type BlobStoreLike,
  CLOSED_ROOM_TOMBSTONE_TTL_MS,
  type ClosedRoomTombstone,
  closedRoomKey,
  IP_LOOKUP_FAILURE_RATE_WINDOW_MS,
  ipLookupFailureRateLimitKey,
  isPlainObject,
  jsonResponse,
  MAX_IP_LOOKUP_FAILURES_PER_WINDOW,
  type RateLimitBucket,
  type RoomApiResult,
  type SharedCounterEntry,
  storeGetObject,
  storeSetObject,
} from "./types.js";

export async function readSharedIpLookupFailureRateLimit(
  store: BlobStoreLike,
  clientIp: string,
  now: number,
): Promise<RoomApiResult | null> {
  if (isMemoryStore(store)) return null;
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
  if (!isMemoryStore(store)) {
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
  if (isMemoryStore(store)) {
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
