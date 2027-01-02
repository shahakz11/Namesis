import { recordRelayCasRetry } from "../relayLogger.js";
import { isRelayStoreAdapter } from "../store.js";
import { clearRoomCaches, setSenderPresenceCacheEntry } from "./runtimeLocks.js";
import { senderPresenceCache } from "./runtimeState.js";
import {
  type BlobListResult,
  type BlobStoreLike,
  CAS_RETRY_MAX_JITTER_MS,
  CAS_RETRY_MIN_JITTER_MS,
  type ClientTokenEntry,
  clientTokenKey,
  clientTokenPrefix,
  extractSenderTagFromInboxKey,
  IDLE_ROOM_TTL_MS,
  inboxPrefix,
  jsonResponse,
  type LoadedRoomMeta,
  MAX_CAS_RETRIES,
  metaKey,
  type PresenceEntry,
  presenceKey,
  ROOM_TTL_MS,
  type RoomApiResult,
  type RoomMeta,
  roomOutboxPrefix,
  roomPrefix,
  storeGetObject,
  storeGetObjectWithMetadata,
  storeMdel,
  storeMgetObjects,
  storeSetObject,
} from "./types.js";

type AtomicInboxQuotaStore = BlobStoreLike & {
  reserveInboxQuota: NonNullable<BlobStoreLike["reserveInboxQuota"]>;
  decrementInboxQuota: NonNullable<BlobStoreLike["decrementInboxQuota"]>;
  reconcileInboxQuota: NonNullable<BlobStoreLike["reconcileInboxQuota"]>;
};

export function hasAtomicInboxQuota(store: BlobStoreLike): store is AtomicInboxQuotaStore {
  return (
    typeof store.reserveInboxQuota === "function" &&
    typeof store.decrementInboxQuota === "function" &&
    typeof store.reconcileInboxQuota === "function"
  );
}

export function countInboxSenderTags(
  code: string,
  keys: readonly string[],
): Record<string, number> {
  const prefix = inboxPrefix(code);
  const bySenderTag: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const key of keys) {
    const tag = extractSenderTagFromInboxKey(prefix, key);
    if (tag) {
      bySenderTag[tag] = (bySenderTag[tag] ?? 0) + 1;
    }
  }
  return bySenderTag;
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
