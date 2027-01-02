import { logRelayDiagnostic, recordRelayCasRetry } from "../relayLogger.js";
import { isExternalRelayStore, isMemoryStore } from "./memoryStore.js";
import { retryCasOperation, sleepCasJitter } from "./roomQueueOps.js";
import {
  bumpInProcessSenderIndexEpoch,
  deleteSenderPresenceCacheEntry,
  withSenderSlotContentionLock,
} from "./runtimeLocks.js";
import { decrementSharedCounter } from "./runtimeRateLimits.js";
import { inProcessSenderIndexEpoch } from "./runtimeState.js";
import {
  type BlobGetObjectWithMetadataResult,
  type BlobListResult,
  type BlobSetOptions,
  type BlobStoreLike,
  type BroadcastState,
  broadcastKey,
  type ClientTokenEntry,
  clientTokenKey,
  clientTokenPrefix,
  extractSenderIdFromClientTokenKey,
  getOwn,
  hasKickedMessage,
  hasUnauthorizedWithoutJoinAck,
  isNonEmptyString,
  isPlainObject,
  isSafeIdentifier,
  MAX_SENDER_SLOT_CAS_RETRIES,
  MAX_SENDERS_PER_ROOM,
  type OutboxMessage,
  outboxPrefix,
  type PresenceEntry,
  parsePresenceKey,
  presencePrefix,
  presenceSenderPrefix,
  RECLAIM_BATCH_SIZE,
  roomOutboxCountKey,
  roomOutboxPrefix,
  SENDER_SLOT_RESERVATION_GRACE_MS,
  type SenderIndexEntry,
  STALE_SENDER_IDLE_TTL_MS,
  senderIndexKey,
  senderOutboxCountKey,
  snapshotKey,
  storeGetObject,
  storeGetObjectWithMetadata,
  storeMdel,
  storeMgetObjects,
  storeSetObject,
  UNPOLLED_SENDER_GRACE_MS,
} from "./types.js";

interface PrelistedSenderKeys {
  presenceKeys: string[];
  outboxKeys: string[];
}

function extractSenderIdFromRoomScopedKey(prefix: string, key: string): string | null {
  if (!key.startsWith(prefix)) return null;
  const rest = key.slice(prefix.length);
  const nextColon = rest.indexOf(":");
  if (nextColon <= 0) return null;
  try {
    return decodeURIComponent(rest.slice(0, nextColon));
  } catch (err) {
    logRelayDiagnostic("server.room.decode_key", err, {
      level: "debug",
      failureStage: "decode_sender_key",
      errorKind: "uri",
    });
    return null;
  }
}

function groupKeysBySender(prefix: string, blobs: Array<{ key: string }>): Map<string, string[]> {
  const grouped = new Map<string, string[]>();
  for (const blob of blobs) {
    const senderId = extractSenderIdFromRoomScopedKey(prefix, blob.key);
    if (!senderId) continue;
    const existing = grouped.get(senderId);
    if (existing) {
      existing.push(blob.key);
    } else {
      grouped.set(senderId, [blob.key]);
    }
  }
  return grouped;
}

export async function markSenderRejected(
  store: BlobStoreLike,
  code: string,
  senderId: string,
  now: number,
): Promise<void> {
  const key = clientTokenKey(code, senderId);
  return retryCasOperation<void>(
    async () => {
      const existing = await storeGetObjectWithMetadata<ClientTokenEntry>(store, key);
      if (!existing) return { done: true, value: undefined };
      const parsed = existing.data;
      if (!parsed || !isNonEmptyString(parsed.token) || parsed.rejectedAt !== undefined) {
        return { done: true, value: undefined };
      }
      const updated: ClientTokenEntry = { ...parsed, rejectedAt: now };
      const writeResult = await storeSetObject(
        store,
        key,
        updated,
        existing.etag !== undefined ? { onlyIfMatch: existing.etag } : undefined,
      );
      return writeResult.modified ? { done: true, value: undefined } : { done: false };
    },
    () => undefined,
  );
}

async function removeSenderFromIndex(
  store: BlobStoreLike,
  code: string,
  senderId: string,
): Promise<void> {
  const key = senderIndexKey(code);
  return retryCasOperation<void>(
    async () => {
      const existing = await storeGetObjectWithMetadata<SenderIndexEntry>(store, key);
      if (!existing) return { done: true, value: undefined };
      const parsed = existing.data;
      if (
        !parsed ||
        !isPlainObject(parsed.senders) ||
        getOwn(parsed.senders, senderId) === undefined
      ) {
        return { done: true, value: undefined };
      }
      const nextSenders: Record<string, number> = Object.create(null) as Record<string, number>;
      for (const [id, reservedAt] of Object.entries(parsed.senders)) {
        if (id === senderId) continue;
        if (isSafeIdentifier(id) && typeof reservedAt === "number" && Number.isFinite(reservedAt)) {
          nextSenders[id] = reservedAt;
        }
      }
      const writeResult = await storeSetObject<SenderIndexEntry>(
        store,
        key,
        { senders: nextSenders },
        existing.etag !== undefined ? { onlyIfMatch: existing.etag } : undefined,
      );
      if (writeResult.modified) {
        bumpInProcessSenderIndexEpoch(code);
        return { done: true, value: undefined };
      }
      return { done: false };
    },
    () => undefined,
  );
}

export async function removeSenderSlot(
  store: BlobStoreLike,
  code: string,
  senderId: string,
  prelisted?: PrelistedSenderKeys,
  options?: { skipSenderIndexUpdate?: boolean },
): Promise<void> {
  const isExternal = isExternalRelayStore(store);
  if (!isExternal) {
    deleteSenderPresenceCacheEntry(code, `${code}:${senderId}`);
  }
  let presenceKeys: string[];
  let outboxKeys: string[];
  if (prelisted) {
    presenceKeys = prelisted.presenceKeys;
    outboxKeys = prelisted.outboxKeys;
  } else {
    const [outboxList, presenceList] = await Promise.all([
      store.list({ prefix: outboxPrefix(code, senderId) }),
      store.list({ prefix: presenceSenderPrefix(code, senderId) }),
    ]);
    presenceKeys = presenceList.blobs.map((blob) => blob.key);
    outboxKeys = outboxList.blobs.map((blob) => blob.key);
  }
  const keysToDelete = [
    clientTokenKey(code, senderId),
    snapshotKey(code, senderId),
    ...presenceKeys,
    ...outboxKeys,
    ...(!isMemoryStore(store) ? [senderOutboxCountKey(code, senderId)] : []),
  ];
  await Promise.all([
    storeMdel(store, keysToDelete),
    ...(!isMemoryStore(store) && outboxKeys.length > 0
      ? [decrementSharedCounter(store, roomOutboxCountKey(code), outboxKeys.length)]
      : []),
    ...(options?.skipSenderIndexUpdate ? [] : [removeSenderFromIndex(store, code, senderId)]),
  ]);
}

interface ReclaimCandidate {
  senderId: string;
  prelisted: PrelistedSenderKeys;
  latestPresenceKey: string | null;
  latestTimestamp: number;
  priority: number;
}

function isReclaimableFromStage1(
  senderId: string,
  now: number,
  presence: PresenceEntry | null,
  tokenEntry: ClientTokenEntry | null,
  boundSenders: Record<string, string> | null,
): boolean {
  if (tokenEntry?.rejectedAt !== undefined) {
    return true;
  }

  const createdAt = tokenEntry?.createdAt;
  const isPastJoinGrace =
    typeof createdAt !== "number" ||
    !Number.isFinite(createdAt) ||
    now - createdAt >= UNPOLLED_SENDER_GRACE_MS;

  if (!presence || typeof presence.lastSeen !== "number" || !Number.isFinite(presence.lastSeen)) {
    if (isPastJoinGrace) {
      return true;
    }
  } else {
    if (now - presence.lastSeen >= STALE_SENDER_IDLE_TTL_MS) {
      return true;
    }
    if (
      presence.lastPolledAt === undefined &&
      now - presence.lastSeen >= UNPOLLED_SENDER_GRACE_MS
    ) {
      return true;
    }
  }

  if (boundSenders !== null && getOwn(boundSenders, senderId) === undefined && isPastJoinGrace) {
    return true;
  }

  return false;
}

async function removeSenderSlotsBatch(
  store: BlobStoreLike,
  code: string,
  candidates: ReadonlyArray<{ senderId: string; prelisted: PrelistedSenderKeys }>,
): Promise<void> {
  if (candidates.length === 0) return;
  const isExternal = isExternalRelayStore(store);
  const memoryStore = isMemoryStore(store);
  const keysToDelete: string[] = [];
  let totalOutboxKeys = 0;

  for (const { senderId, prelisted } of candidates) {
    if (!isExternal) {
      deleteSenderPresenceCacheEntry(code, `${code}:${senderId}`);
    }
    keysToDelete.push(
      clientTokenKey(code, senderId),
      snapshotKey(code, senderId),
      ...prelisted.presenceKeys,
      ...prelisted.outboxKeys,
    );
    if (!memoryStore) {
      keysToDelete.push(senderOutboxCountKey(code, senderId));
    }
    totalOutboxKeys += prelisted.outboxKeys.length;
  }

  await Promise.all([
    storeMdel(store, keysToDelete),
    ...(!memoryStore && totalOutboxKeys > 0
      ? [decrementSharedCounter(store, roomOutboxCountKey(code), totalOutboxKeys)]
      : []),
  ]);
}

async function reclaimSenderSlots(
  store: BlobStoreLike,
  code: string,
  clientKeys: string[],
  now: number,
  totalActiveSlots?: number,
): Promise<{ remaining: number; removedSenderIds: Set<string> }> {
  const roomPresencePrefix = presencePrefix(code);
  const roomOutboxKeyPrefix = roomOutboxPrefix(code);
  const [presenceList, outboxList, broadcastState] = await Promise.all([
    store.list({ prefix: roomPresencePrefix }),
    store.list({ prefix: roomOutboxKeyPrefix }),
    storeGetObject<BroadcastState>(store, broadcastKey(code)),
  ]);

  const boundSenders =
    broadcastState && isPlainObject(broadcastState.senderToPlayer)
      ? broadcastState.senderToPlayer
      : null;

  const presenceKeysBySender = groupKeysBySender(roomPresencePrefix, presenceList.blobs);
  const outboxKeysBySender = groupKeysBySender(roomOutboxKeyPrefix, outboxList.blobs);

  const candidates: ReclaimCandidate[] = [];

  for (const key of clientKeys) {
    const registeredSenderId = extractSenderIdFromClientTokenKey(code, key);
    if (!registeredSenderId) continue;
    const presenceKeys = presenceKeysBySender.get(registeredSenderId) ?? [];
    const outboxKeys = outboxKeysBySender.get(registeredSenderId) ?? [];
    let latestPresenceKey: string | null = null;
    let latestTimestamp = -1;
    for (const pKey of presenceKeys) {
      const parsed = parsePresenceKey(code, pKey);
      if (parsed && parsed.lastSeen >= latestTimestamp) {
        latestTimestamp = parsed.lastSeen;
        latestPresenceKey = pKey;
      } else if (latestPresenceKey === null) {
        latestPresenceKey = pKey;
      }
    }
    let priority: number;
    if (latestTimestamp < 0) {
      priority = 0;
    } else if (now - latestTimestamp >= STALE_SENDER_IDLE_TTL_MS) {
      priority = 1;
    } else if (outboxKeys.length > 0) {
      priority = 2;
    } else if (boundSenders !== null && getOwn(boundSenders, registeredSenderId) === undefined) {
      priority = 3;
    } else {
      priority = 4;
    }
    candidates.push({
      senderId: registeredSenderId,
      prelisted: { presenceKeys, outboxKeys },
      latestPresenceKey,
      latestTimestamp,
      priority,
    });
  }

  candidates.sort((a, b) => a.priority - b.priority || a.latestTimestamp - b.latestTimestamp);

  const removedSenderIds = new Set<string>();
  let remaining = totalActiveSlots ?? clientKeys.length;
  for (let i = 0; i < candidates.length; i += RECLAIM_BATCH_SIZE) {
    const batch = candidates.slice(i, i + RECLAIM_BATCH_SIZE);
    const stage1Keys: string[] = [];
    const stage1IndexByCandidate: Array<{ presenceIndex: number; tokenIndex: number }> = [];
    for (const candidate of batch) {
      let presenceIndex = -1;
      if (candidate.latestPresenceKey !== null) {
        presenceIndex = stage1Keys.length;
        stage1Keys.push(candidate.latestPresenceKey);
      }
      const tokenIndex = stage1Keys.length;
      stage1Keys.push(clientTokenKey(code, candidate.senderId));
      stage1IndexByCandidate.push({ presenceIndex, tokenIndex });
    }

    const stage1Values = await storeMgetObjects<PresenceEntry | ClientTokenEntry>(
      store,
      stage1Keys,
    );

    const toRemove: ReclaimCandidate[] = [];
    const undecidedWithOutbox: Array<{
      candidate: ReclaimCandidate;
      startIndex: number;
      count: number;
    }> = [];
    const stage2OutboxKeys: string[] = [];

    for (let idx = 0; idx < batch.length; idx += 1) {
      const candidate = batch[idx];
      const indices = stage1IndexByCandidate[idx];
      if (!candidate || !indices) continue;
      const presence =
        indices.presenceIndex >= 0
          ? ((stage1Values[indices.presenceIndex] as PresenceEntry | null | undefined) ?? null)
          : null;
      const tokenEntry =
        (stage1Values[indices.tokenIndex] as ClientTokenEntry | null | undefined) ?? null;

      if (isReclaimableFromStage1(candidate.senderId, now, presence, tokenEntry, boundSenders)) {
        toRemove.push(candidate);
      } else if (candidate.prelisted.outboxKeys.length > 0) {
        undecidedWithOutbox.push({
          candidate,
          startIndex: stage2OutboxKeys.length,
          count: candidate.prelisted.outboxKeys.length,
        });
        stage2OutboxKeys.push(...candidate.prelisted.outboxKeys);
      }
    }

    if (stage2OutboxKeys.length > 0) {
      const stage2Values = await storeMgetObjects<OutboxMessage>(store, stage2OutboxKeys);
      for (const { candidate, startIndex, count } of undecidedWithOutbox) {
        const parsedEntries = stage2Values
          .slice(startIndex, startIndex + count)
          .filter((entry): entry is OutboxMessage => entry !== null);
        if (hasKickedMessage(parsedEntries) || hasUnauthorizedWithoutJoinAck(parsedEntries)) {
          toRemove.push(candidate);
        }
      }
    }

    if (toRemove.length > 0) {
      await removeSenderSlotsBatch(store, code, toRemove);
      for (const candidate of toRemove) {
        removedSenderIds.add(candidate.senderId);
      }
      remaining -= toRemove.length;
      if (remaining < MAX_SENDERS_PER_ROOM) {
        return { remaining, removedSenderIds };
      }
    }
  }
  return { remaining, removedSenderIds };
}

type SenderSlotReservation =
  { status: "reserved" } | { status: "room_full" } | { status: "conflict" };

export async function reserveSenderSlot(
  store: BlobStoreLike,
  code: string,
  senderId: string,
  now: number,
  prefetchedIndex?: BlobGetObjectWithMetadataResult<SenderIndexEntry> | null,
  prefetchedClientList?: BlobListResult | null,
  prefetchedIndexEpoch?: number,
): Promise<SenderSlotReservation> {
  const indexKey = senderIndexKey(code);
  for (let attempt = 0; attempt < MAX_SENDER_SLOT_CAS_RETRIES; attempt += 1) {
    const attemptResult = await withSenderSlotContentionLock<
      { done: true; value: SenderSlotReservation } | { done: false }
    >(store, code, async () => {
      const canUsePrefetch =
        attempt === 0 &&
        prefetchedIndex !== undefined &&
        (prefetchedIndexEpoch === undefined ||
          (inProcessSenderIndexEpoch.get(code) ?? 0) === prefetchedIndexEpoch);
      const existingIndex = canUsePrefetch
        ? prefetchedIndex
        : await storeGetObjectWithMetadata<SenderIndexEntry>(store, indexKey);
      const activeMap: Record<string, number> = Object.create(null) as Record<string, number>;

      if (existingIndex !== null) {
        const parsed = existingIndex.data;
        if (parsed && isPlainObject(parsed.senders)) {
          for (const [id, reservedAt] of Object.entries(parsed.senders)) {
            if (
              isSafeIdentifier(id) &&
              typeof reservedAt === "number" &&
              Number.isFinite(reservedAt)
            ) {
              activeMap[id] = reservedAt;
            }
          }
        }
      } else {
        const clientList =
          canUsePrefetch && prefetchedClientList !== undefined && prefetchedClientList !== null
            ? prefetchedClientList
            : await store.list({ prefix: clientTokenPrefix(code) });
        for (const blob of clientList.blobs) {
          const registeredSenderId = extractSenderIdFromClientTokenKey(code, blob.key);
          if (registeredSenderId && isSafeIdentifier(registeredSenderId)) {
            activeMap[registeredSenderId] = 0;
          }
        }
      }

      if (getOwn(activeMap, senderId) !== undefined) {
        return { done: true, value: { status: "reserved" } };
      }

      let activeSenderIds = Object.keys(activeMap);
      if (activeSenderIds.length >= MAX_SENDERS_PER_ROOM) {
        let liveTokenSenders: Set<string> | null = null;
        if (existingIndex !== null) {
          const clientList = await store.list({ prefix: clientTokenPrefix(code) });
          liveTokenSenders = new Set<string>();
          for (const blob of clientList.blobs) {
            const registeredSenderId = extractSenderIdFromClientTokenKey(code, blob.key);
            if (registeredSenderId && isSafeIdentifier(registeredSenderId)) {
              liveTokenSenders.add(registeredSenderId);
            }
          }
          for (const id of activeSenderIds) {
            const reservedAt = activeMap[id] ?? 0;
            if (!liveTokenSenders.has(id) && now - reservedAt >= SENDER_SLOT_RESERVATION_GRACE_MS) {
              delete activeMap[id];
            }
          }
          for (const liveId of liveTokenSenders) {
            if (liveId !== senderId && getOwn(activeMap, liveId) === undefined) {
              activeMap[liveId] = 0;
            }
          }
          activeSenderIds = Object.keys(activeMap);
        }

        if (activeSenderIds.length >= MAX_SENDERS_PER_ROOM) {
          // Do not pass fresh in-flight reservations (within SENDER_SLOT_RESERVATION_GRACE_MS)
          // to reclaimSenderSlots, since their client token blob has not been written yet.
          const reclaimCandidates =
            liveTokenSenders !== null
              ? activeSenderIds.filter((id) => liveTokenSenders.has(id))
              : activeSenderIds;
          const { removedSenderIds } = await reclaimSenderSlots(
            store,
            code,
            reclaimCandidates.map((id) => clientTokenKey(code, id)),
            now,
            activeSenderIds.length,
          );
          for (const removedId of removedSenderIds) {
            delete activeMap[removedId];
          }
          activeSenderIds = Object.keys(activeMap);
        }

        if (activeSenderIds.length >= MAX_SENDERS_PER_ROOM) {
          return { done: true, value: { status: "room_full" } };
        }
      }

      activeMap[senderId] = now;
      const writeOptions: BlobSetOptions | undefined =
        existingIndex === null
          ? { onlyIfNew: true }
          : existingIndex.etag !== undefined
            ? { onlyIfMatch: existingIndex.etag }
            : undefined;

      const writeResult = await storeSetObject<SenderIndexEntry>(
        store,
        indexKey,
        { senders: activeMap },
        writeOptions,
      );
      if (writeResult.modified) {
        bumpInProcessSenderIndexEpoch(code);
        return { done: true, value: { status: "reserved" } };
      }

      return { done: false };
    });

    if (attemptResult.done) {
      return attemptResult.value;
    }

    if (attempt < MAX_SENDER_SLOT_CAS_RETRIES - 1) {
      recordRelayCasRetry();
      if (attempt < 2) {
        await Promise.resolve();
      } else {
        await sleepCasJitter();
      }
    }
  }
  return { status: "conflict" };
}
