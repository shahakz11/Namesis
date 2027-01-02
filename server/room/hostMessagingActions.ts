import { isValidReactionBurstPayload } from "../clientMessage.js";
import { recordRelayCasRetry } from "../relayLogger.js";
import { getRoomEventBus } from "../roomEventBus.js";
import {
  commitLegacyPerSenderBroadcast,
  commitReactionBurst,
  commitStructuredHostBroadcast,
} from "./hostBroadcastHelpers.js";
import {
  buildSupersededHostResponse,
  buildTouchedHostMeta,
  isSupersededHostToken,
  loadAuthorizedHostRoom,
  shouldTouchHostLastSeen,
} from "./hostFailover.js";
import { isMemoryStore, memoryStoreIncrBySync } from "./memoryStore.js";
import {
  countInboxSenderTags,
  hasAtomicInboxQuota,
  loadRoomMetaWithEtag,
  pollMessageQueue,
  pruneExcessKeys,
  pruneExcessRoomOutboxKeys,
  retryCasOperation,
} from "./roomQueueOps.js";
import {
  buildMissingRoomResponse,
  checkIpLookupFailureRateLimit,
  readSharedIpLookupFailureRateLimit,
  recordIpLookupFailure,
} from "./roomTombstones.js";
import {
  bumpInProcessRoomQuotaEpoch,
  clearRoomSenderInboxPendingCounts,
  setBoundedMapEntry,
  setSenderInboxPendingCount,
  withRoomContentionLock,
} from "./runtimeLocks.js";
import {
  checkLocalIpLookupFailureRateLimit,
  consumeRateLimit,
  consumeSharedRateLimit,
  createSortableMessageMeta,
  decrementSharedCounter,
  formatSortableMessageMeta,
  storeIncrBy,
} from "./runtimeRateLimits.js";
import {
  hostSendRateBuckets,
  inProcessRoomLocks,
  inProcessRoomQuotaEpoch,
  roomInboxPendingCounts,
} from "./runtimeState.js";
import { markSenderRejected } from "./senderSlots.js";
import {
  buildCasWriteOptions,
  type ClientTokenEntry,
  clientTokenKey,
  decrementInboxQuota,
  extractAckIds,
  HOST_SEND_RATE_WINDOW_MS,
  hostSendRateLimitKey,
  INVALIDATED_INBOX_QUOTA_OBJECT,
  INVALIDATED_INBOX_QUOTA_PAYLOAD,
  type InboxMessage,
  inboxItemKey,
  inboxPrefix,
  inboxQuotaKey,
  isNonEmptyString,
  isPlainObject,
  isRejectedJoinAckPayload,
  isSafeIdentifier,
  jsonResponse,
  MAX_HOST_SEND_PAYLOAD_BYTES,
  MAX_HOST_SEND_PER_WINDOW,
  MAX_INBOX_COUNT_ENTRIES,
  MAX_INBOX_SIZE,
  MAX_OUTBOX_PER_ROOM,
  MAX_OUTBOX_PER_SENDER,
  MAX_REACTIONS_PER_ROOM,
  META_TTL_REFRESH_MS,
  metaKey,
  type OutboxMessage,
  outboxItemKey,
  outboxPrefix,
  parseInboxQuotaObject,
  parsePresenceKey,
  presencePrefix,
  type ReactionBufferState,
  type RoomActionContext,
  type RoomApiResult,
  type RoomMeta,
  reactionsKey,
  roomOutboxCountKey,
  roomSeqKey,
  senderOutboxCountKey,
  serializedByteLength,
  storeGetObject,
  storeGetObjectWithMetadata,
  storeMdel,
  storeSetObject,
  tokensMatch,
} from "./types.js";

export async function handleHostPoll(ctx: RoomActionContext): Promise<RoomApiResult> {
  const { store, isExternal, code, body, clientIp } = ctx;
  const hostToken = body["hostToken"];
  const afterSeq =
    typeof body["afterSeq"] === "number" && Number.isFinite(body["afterSeq"])
      ? body["afterSeq"]
      : 0;
  const ackIds = extractAckIds(body["ackIds"], MAX_INBOX_SIZE);

  const localIpLimit = checkLocalIpLookupFailureRateLimit(clientIp, Date.now());
  if (localIpLimit) return localIpLimit;

  const [loadedMeta, sharedIpLimit] = await Promise.all([
    loadRoomMetaWithEtag(store, code),
    readSharedIpLookupFailureRateLimit(store, clientIp, Date.now()),
  ]);
  if (sharedIpLimit) return sharedIpLimit;
  if (!loadedMeta) {
    return buildMissingRoomResponse(store, code, clientIp, true);
  }
  if (!tokensMatch(hostToken, loadedMeta.meta.hostToken)) {
    if (isSupersededHostToken(hostToken, loadedMeta.meta)) {
      return buildSupersededHostResponse(loadedMeta.meta);
    }
    await recordIpLookupFailure(store, clientIp, Date.now());
    return jsonResponse({ ok: false, error: "FORBIDDEN" }, 403);
  }
  const { meta, etag: metaEtag } = loadedMeta;

  const ackKeySet = new Set(ackIds.map((id) => inboxItemKey(code, id)));
  const now = Date.now();
  const shouldRefreshMeta =
    now - meta.updatedAt > META_TTL_REFRESH_MS || shouldTouchHostLastSeen(meta, now);
  const quotaKey = inboxQuotaKey(code);
  const useAtomicQuota = hasAtomicInboxQuota(store);
  const quotaEpochBeforePoll =
    !useAtomicQuota && ackIds.length > 0 ? (inProcessRoomQuotaEpoch.get(code) ?? 0) : 0;

  const [inboxList, presenceList, prefetchedQuotaEntry] = await Promise.all([
    store.list({ prefix: inboxPrefix(code) }),
    store.list({ prefix: presencePrefix(code) }),
    !useAtomicQuota && ackIds.length > 0
      ? storeGetObjectWithMetadata<unknown>(store, quotaKey)
      : Promise.resolve(null),
    ...(shouldRefreshMeta
      ? [
          storeSetObject<RoomMeta>(
            store,
            metaKey(code),
            buildTouchedHostMeta(meta, now),
            metaEtag !== undefined ? { onlyIfMatch: metaEtag } : undefined,
          ),
        ]
      : []),
  ]);

  const { messages, keysToDelete } = await pollMessageQueue<
    InboxMessage,
    { id: string; seq: number; senderId: string; payload: unknown }
  >({
    store,
    blobs: inboxList.blobs,
    ackKeySet,
    maxQueueSize: MAX_INBOX_SIZE,
    ackCount: ackIds.length,
    afterSeq,
    parseAndProject: (parsed) =>
      typeof parsed.senderId === "string"
        ? {
            id: parsed.id,
            seq: parsed.seq,
            senderId: parsed.senderId,
            payload: parsed.payload,
          }
        : null,
  });
  const deletedInboxKeys = [...keysToDelete];
  const deletedInboxKeysInWave3 = deletedInboxKeys.length > 0;

  // Sync in-memory pending inbox counters with the post-poll inbox state
  if (!isExternal) {
    if (messages.length === 0) {
      roomInboxPendingCounts.delete(code);
      clearRoomSenderInboxPendingCounts(code);
    } else {
      setBoundedMapEntry(roomInboxPendingCounts, code, messages.length, MAX_INBOX_COUNT_ENTRIES);
      const senderCounts = new Map<string, number>();
      for (const msg of messages) {
        senderCounts.set(msg.senderId, (senderCounts.get(msg.senderId) ?? 0) + 1);
      }
      clearRoomSenderInboxPendingCounts(code);
      for (const [sid, count] of senderCounts) {
        setSenderInboxPendingCount(code, `${code}:${sid}`, count);
      }
    }
  }

  const presence: Record<string, number> = Object.create(null) as Record<string, number>;
  const bestPresenceBySender = new Map<string, { lastSeen: number; key: string }>();
  for (const blob of presenceList.blobs) {
    const parsedKey = parsePresenceKey(code, blob.key);
    if (!parsedKey) {
      keysToDelete.push(blob.key);
      continue;
    }
    const existingBest = bestPresenceBySender.get(parsedKey.senderId);
    if (!existingBest) {
      bestPresenceBySender.set(parsedKey.senderId, {
        lastSeen: parsedKey.lastSeen,
        key: blob.key,
      });
    } else if (parsedKey.lastSeen > existingBest.lastSeen) {
      keysToDelete.push(existingBest.key);
      bestPresenceBySender.set(parsedKey.senderId, {
        lastSeen: parsedKey.lastSeen,
        key: blob.key,
      });
    } else {
      keysToDelete.push(blob.key);
    }
  }
  for (const [sid, best] of bestPresenceBySender) {
    presence[sid] = best.lastSeen;
  }

  if (keysToDelete.length > 0) {
    if (!deletedInboxKeysInWave3) {
      await storeMdel(store, keysToDelete);
    } else if (useAtomicQuota) {
      const senderTagDeltas = countInboxSenderTags(code, deletedInboxKeys);
      await Promise.all([
        storeMdel(store, keysToDelete),
        store.decrementInboxQuota(code, deletedInboxKeys.length, senderTagDeltas),
      ]);
    } else {
      const runQuotaDecrementCasRetries = async (): Promise<void> => {
        const updated = await retryCasOperation<boolean>(
          async () =>
            withRoomContentionLock(store, code, async () => {
              const currentQuotaEntry = await storeGetObjectWithMetadata<unknown>(store, quotaKey);
              const parsedQuota = currentQuotaEntry
                ? parseInboxQuotaObject(currentQuotaEntry.data)
                : null;
              const updatedQuota =
                parsedQuota !== null
                  ? decrementInboxQuota(parsedQuota, code, deletedInboxKeys)
                  : null;
              if (updatedQuota === null || currentQuotaEntry === null) {
                return { done: true, value: false };
              }
              const writeResult = await storeSetObject(
                store,
                quotaKey,
                updatedQuota,
                buildCasWriteOptions(currentQuotaEntry),
              );
              if (writeResult.modified) {
                bumpInProcessRoomQuotaEpoch(code);
                return { done: true, value: true };
              }
              return { done: false };
            }),
          () => false,
        );
        if (!updated) {
          await withRoomContentionLock(store, code, async () => {
            await storeSetObject(
              store,
              quotaKey,
              INVALIDATED_INBOX_QUOTA_OBJECT,
              undefined,
              INVALIDATED_INBOX_QUOTA_PAYLOAD,
            );
            bumpInProcessRoomQuotaEpoch(code);
          });
        }
      };

      const prefetchedParsedQuota =
        !inProcessRoomLocks.has(code) &&
        (inProcessRoomQuotaEpoch.get(code) ?? 0) === quotaEpochBeforePoll &&
        prefetchedQuotaEntry !== null
          ? parseInboxQuotaObject(prefetchedQuotaEntry.data)
          : null;
      const fastUpdatedQuota =
        prefetchedParsedQuota !== null
          ? decrementInboxQuota(prefetchedParsedQuota, code, deletedInboxKeys)
          : null;

      if (fastUpdatedQuota !== null && prefetchedQuotaEntry !== null) {
        const writeModified = await withRoomContentionLock(store, code, async () => {
          const [, writeResult] = await Promise.all([
            storeMdel(store, keysToDelete),
            storeSetObject(
              store,
              quotaKey,
              fastUpdatedQuota,
              buildCasWriteOptions(prefetchedQuotaEntry),
            ),
          ]);
          if (writeResult.modified) {
            bumpInProcessRoomQuotaEpoch(code);
            return true;
          }
          return false;
        });
        if (!writeModified) {
          recordRelayCasRetry();
          await runQuotaDecrementCasRetries();
        }
      } else {
        await storeMdel(store, keysToDelete);
        await runQuotaDecrementCasRetries();
      }
    }
  }

  return jsonResponse({ ok: true, messages, presence });
}

export async function handleHostSend(ctx: RoomActionContext): Promise<RoomApiResult> {
  const { store, code, body, clientIp } = ctx;
  const hostToken = body["hostToken"];
  const targetSenderId = body["targetSenderId"];
  const payload = body["payload"];

  if (!isSafeIdentifier(targetSenderId) || payload === undefined) {
    return jsonResponse({ ok: false, error: "INVALID_PAYLOAD" }, 400);
  }

  const localIpLimit = checkLocalIpLookupFailureRateLimit(clientIp, Date.now());
  if (localIpLimit) return localIpLimit;

  const [loadedMeta, targetTokenEntry, sharedIpLimit] = await Promise.all([
    loadRoomMetaWithEtag(store, code),
    storeGetObject<ClientTokenEntry>(store, clientTokenKey(code, targetSenderId)),
    readSharedIpLookupFailureRateLimit(store, clientIp, Date.now()),
  ]);
  if (sharedIpLimit) return sharedIpLimit;
  if (!loadedMeta) {
    return buildMissingRoomResponse(store, code, clientIp, true);
  }
  if (!tokensMatch(hostToken, loadedMeta.meta.hostToken)) {
    if (isSupersededHostToken(hostToken, loadedMeta.meta)) {
      return buildSupersededHostResponse(loadedMeta.meta);
    }
    await recordIpLookupFailure(store, clientIp, Date.now());
    return jsonResponse({ ok: false, error: "FORBIDDEN" }, 403);
  }

  const now = Date.now();
  if (isMemoryStore(store)) {
    if (
      !consumeRateLimit(
        hostSendRateBuckets,
        code,
        MAX_HOST_SEND_PER_WINDOW,
        HOST_SEND_RATE_WINDOW_MS,
        now,
        "host_send_rate_limit",
      )
    ) {
      const oldest = hostSendRateBuckets.get(code)?.[0] ?? now;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((oldest + HOST_SEND_RATE_WINDOW_MS - now) / 1000),
      );
      return jsonResponse({ ok: false, error: "RATE_LIMITED" }, 429, {
        "Retry-After": String(retryAfterSeconds),
      });
    }
  } else {
    const hostSendRateResult = await consumeSharedRateLimit(
      store,
      hostSendRateLimitKey(code),
      MAX_HOST_SEND_PER_WINDOW,
      HOST_SEND_RATE_WINDOW_MS,
      now,
    );
    if (hostSendRateResult.status === "rate_limited") {
      return jsonResponse({ ok: false, error: "RATE_LIMITED" }, 429, {
        "Retry-After": String(hostSendRateResult.retryAfterSeconds),
      });
    }
    if (hostSendRateResult.status === "conflict") {
      return jsonResponse({ ok: false, error: "WRITE_CONFLICT" }, 409);
    }
  }

  if (!targetTokenEntry || !isNonEmptyString(targetTokenEntry.token)) {
    return jsonResponse({ ok: false, error: "UNKNOWN_SENDER" }, 404);
  }

  const { id, seq } = isMemoryStore(store)
    ? formatSortableMessageMeta(memoryStoreIncrBySync(roomSeqKey(code), 1), now)
    : await createSortableMessageMeta(store, code, now);
  const entry: OutboxMessage = {
    id,
    seq,
    payload,
    createdAt: now,
  };
  const serializedEntry = JSON.stringify(entry);
  if (serializedByteLength(serializedEntry) > MAX_HOST_SEND_PAYLOAD_BYTES) {
    return jsonResponse({ ok: false, error: "PAYLOAD_TOO_LARGE" }, 413);
  }
  const senderCountKey = senderOutboxCountKey(code, targetSenderId);
  const roomCountKey = roomOutboxCountKey(code);
  const [, nextSenderCount, nextRoomCountInitial] = await Promise.all([
    storeSetObject(
      store,
      outboxItemKey(code, targetSenderId, id),
      entry,
      undefined,
      serializedEntry,
    ),
    !isMemoryStore(store) ? storeIncrBy(store, senderCountKey, 1) : Promise.resolve(0),
    !isMemoryStore(store) ? storeIncrBy(store, roomCountKey, 1) : Promise.resolve(0),
    ...(isRejectedJoinAckPayload(payload)
      ? [markSenderRejected(store, code, targetSenderId, now)]
      : []),
    ...(shouldTouchHostLastSeen(loadedMeta.meta, now)
      ? [
          storeSetObject<RoomMeta>(
            store,
            metaKey(code),
            buildTouchedHostMeta(loadedMeta.meta, now),
            loadedMeta.etag !== undefined ? { onlyIfMatch: loadedMeta.etag } : undefined,
          ),
        ]
      : []),
  ]);
  if (!isMemoryStore(store)) {
    let nextRoomCount = nextRoomCountInitial;
    if (nextSenderCount > MAX_OUTBOX_PER_SENDER) {
      const { prunedCount, remainingCount } = await pruneExcessKeys(
        store,
        outboxPrefix(code, targetSenderId),
        MAX_OUTBOX_PER_SENDER,
      );
      const senderDelta = remainingCount - nextSenderCount;
      await Promise.all([
        senderDelta !== 0 ? storeIncrBy(store, senderCountKey, senderDelta) : Promise.resolve(0),
        prunedCount > 0
          ? decrementSharedCounter(store, roomCountKey, prunedCount)
          : Promise.resolve(0),
      ]);
      if (prunedCount > 0) {
        nextRoomCount = Math.max(0, nextRoomCount - prunedCount);
      }
    }
    if (nextRoomCount > MAX_OUTBOX_PER_ROOM) {
      const { remainingCount } = await pruneExcessRoomOutboxKeys(store, code, MAX_OUTBOX_PER_ROOM);
      const roomDelta = remainingCount - nextRoomCount;
      if (roomDelta !== 0) {
        await storeIncrBy(store, roomCountKey, roomDelta);
      }
    }
  }

  getRoomEventBus().publish(code, {
    type: "outbox_message",
    roomCode: code,
    targetSenderId,
    message: { id, seq, payload },
  });

  return jsonResponse({ ok: true, id, seq });
}

export function handleHostBroadcast(ctx: RoomActionContext): Promise<RoomApiResult> {
  const { body, clientIp } = ctx;
  const hostToken = body["hostToken"];
  const serverNow =
    typeof body["serverNow"] === "number" && Number.isFinite(body["serverNow"])
      ? body["serverNow"]
      : Date.now();
  const baseRoom = body["baseRoom"];
  const playerCurrentSubmissions = body["playerCurrentSubmissions"];
  const senderToPlayerId = body["senderToPlayerId"];
  const perSenderRooms = body["perSenderRooms"];

  const localIpLimit = checkLocalIpLookupFailureRateLimit(clientIp, Date.now());
  if (localIpLimit) return Promise.resolve(localIpLimit);

  if (isPlainObject(baseRoom)) {
    return commitStructuredHostBroadcast(
      ctx,
      hostToken,
      serverNow,
      baseRoom,
      playerCurrentSubmissions,
      senderToPlayerId,
    );
  }

  return commitLegacyPerSenderBroadcast(ctx, hostToken, serverNow, perSenderRooms);
}

export async function handleHostBroadcastReaction(ctx: RoomActionContext): Promise<RoomApiResult> {
  const { store, code, body, clientIp } = ctx;
  const hostToken = body["hostToken"];
  const rawReactions = body["reactions"];

  if (
    !Array.isArray(rawReactions) ||
    rawReactions.length === 0 ||
    rawReactions.length > MAX_REACTIONS_PER_ROOM
  ) {
    return jsonResponse({ ok: false, error: "INVALID_PAYLOAD" }, 400);
  }

  const validatedReactions: unknown[] = [];
  for (const item of rawReactions) {
    if (!isValidReactionBurstPayload(item)) {
      return jsonResponse({ ok: false, error: "INVALID_PAYLOAD" }, 400);
    }
    validatedReactions.push(item);
  }

  const ipLimitResponse = isMemoryStore(store)
    ? checkLocalIpLookupFailureRateLimit(clientIp, Date.now())
    : await checkIpLookupFailureRateLimit(store, clientIp, Date.now());
  if (ipLimitResponse) return ipLimitResponse;

  const [auth, initialReactionsEntry] = await Promise.all([
    loadAuthorizedHostRoom(store, code, hostToken, clientIp),
    storeGetObjectWithMetadata<ReactionBufferState>(store, reactionsKey(code)),
  ]);
  if (!auth.ok) return auth.response;

  return commitReactionBurst(
    store,
    code,
    hostToken,
    clientIp,
    auth,
    initialReactionsEntry,
    validatedReactions,
  );
}
