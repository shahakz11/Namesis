import { logRelayDiagnostic, recordRelayCasRetry } from "../relayLogger.js";
import { retryCasOperation, sleepCasJitter } from "./roomQueueOps.js";
import { shouldEmitThrottledWarning, withRoomContentionLock } from "./runtimeLocks.js";
import {
  incrementRateLimitBucketEvictionCount,
  ipLookupFailureRateBuckets,
  rateLimitMapLastSweepAt,
} from "./runtimeState.js";
import {
  type BlobGetObjectWithMetadataResult,
  type BlobStoreLike,
  buildCasWriteOptions,
  HOST_OPEN_RATE_LIMIT_MAX,
  HOST_OPEN_RATE_LIMIT_WINDOW_MS,
  IP_LOOKUP_FAILURE_RATE_WINDOW_MS,
  isPlainObject,
  jsonResponse,
  MAX_IP_LOOKUP_FAILURES_PER_WINDOW,
  MAX_RATE_LIMIT_BUCKETS,
  MAX_SENDER_SLOT_CAS_RETRIES,
  RATE_LIMIT_MAP_EVICT_BATCH,
  RATE_LIMIT_SWEEP_MIN_INTERVAL_MS,
  type RateLimitBucket,
  type RoomApiResult,
  rateLimitKey,
  roomSeqKey,
  type SharedCounterEntry,
  storeGetObjectWithMetadata,
  storeSetObject,
} from "./types.js";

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
      const totalCount = incrementRateLimitBucketEvictionCount(evicted);
      if (shouldEmitThrottledWarning(subsystem, now)) {
        logRelayDiagnostic(
          "server.room.rate_limit_eviction",
          "Evicted oldest in-memory rate-limit buckets at capacity",
          {
            level: "warn",
            subsystem,
            evictedCount: evicted,
            totalCount,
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
