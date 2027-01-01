import { randomBytes } from "node:crypto";
import { isValidReactionBurstPayload } from "../clientMessage.js";
import { recordRelayCasRetry } from "../relayLogger.js";
import { getRoomEventBus } from "../roomEventBus.js";
import {
  buildSupersededHostResponse,
  buildTouchedHostMeta,
  extractDemotionCredential,
  findEligibleHumanGuests,
  isSupersededHostToken,
  loadAuthorizedHostRoom,
  rotateRoomHostMeta,
  runAuthorizedHostMetaCas,
  shouldTouchHostLastSeen,
} from "./hostFailover.js";
import {
  buildMissingRoomResponse,
  checkIpLookupFailureRateLimit,
  clearClosedRoomTombstone,
  isMemoryStore,
  memoryStoreIncrBySync,
  readSharedIpLookupFailureRateLimit,
  recordIpLookupFailure,
  writeClosedRoomTombstone,
} from "./memoryStore.js";
import {
  bumpInProcessRoomQuotaEpoch,
  checkLocalIpLookupFailureRateLimit,
  clearRoomSenderInboxPendingCounts,
  consumeRateLimit,
  consumeSharedRateLimit,
  createSortableMessageMeta,
  decrementSharedCounter,
  deleteRoomKeys,
  formatSortableMessageMeta,
  hostSendRateBuckets,
  inProcessRoomLocks,
  inProcessRoomQuotaEpoch,
  loadRoomMetaWithEtag,
  pollMessageQueue,
  pruneExcessKeys,
  pruneExcessRoomOutboxKeys,
  reserveHostOpenRateLimitSlot,
  retryCasOperation,
  roomInboxPendingCounts,
  runWithCasRetry,
  setBoundedMapEntry,
  setSenderInboxPendingCount,
  storeIncrBy,
  withRoomContentionLock,
} from "./runtimeState.js";
import { markSenderRejected } from "./senderSlots.js";
import {
  type BlobGetObjectWithMetadataResult,
  type BlobWriteResult,
  BROADCAST_STATE_SERIALIZE_SAFETY_MARGIN_BYTES,
  type BroadcastState,
  broadcastKey,
  buildCasWriteOptions,
  CapacityExceededError,
  type ClientTokenEntry,
  clientTokenKey,
  decrementInboxQuota,
  extractAckIds,
  extractRoomVersion,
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
  isUnsafeKey,
  jsonResponse,
  MAX_BROADCAST_STATE_BYTES,
  MAX_HOST_SEND_PAYLOAD_BYTES,
  MAX_HOST_SEND_PER_WINDOW,
  MAX_INBOX_COUNT_ENTRIES,
  MAX_INBOX_SIZE,
  MAX_OUTBOX_PER_ROOM,
  MAX_OUTBOX_PER_SENDER,
  MAX_REACTIONS_PER_ROOM,
  MAX_SENDERS_PER_ROOM,
  META_TTL_REFRESH_MS,
  metaKey,
  type OutboxMessage,
  outboxItemKey,
  outboxPrefix,
  parseInboxQuotaObject,
  parsePresenceKey,
  presencePrefix,
  type ReactionBufferEntry,
  type ReactionBufferState,
  type RoomActionContext,
  type RoomApiResult,
  type RoomMeta,
  type RoomSnapshotEntry,
  reactionsKey,
  resolveRoomHostEpoch,
  roomOutboxCountKey,
  roomSeqKey,
  senderOutboxCountKey,
  serializedByteLength,
  snapshotKey,
  snapshotPrefix,
  storeGetObject,
  storeGetObjectWithMetadata,
  storeMdel,
  storeSetObject,
  tokensMatch,
} from "./types.js";

export async function handleHostOpen(ctx: RoomActionContext): Promise<RoomApiResult> {
  const { store, code, body, clientIp } = ctx;
  const hostToken = body["hostToken"];
  const rawHostSenderId = body["hostSenderId"];
  const rawHostPlayerId = body["hostPlayerId"];
  const hostSenderId = isSafeIdentifier(rawHostSenderId) ? rawHostSenderId : undefined;
  const hostPlayerId = isSafeIdentifier(rawHostPlayerId) ? rawHostPlayerId : undefined;
  if (!isNonEmptyString(hostToken)) {
    return jsonResponse({ ok: false, error: "INVALID_HOST_TOKEN" }, 400);
  }

  const ipLimitResponse = isMemoryStore(store)
    ? checkLocalIpLookupFailureRateLimit(clientIp, Date.now())
    : await checkIpLookupFailureRateLimit(store, clientIp, Date.now());
  if (ipLimitResponse) return ipLimitResponse;

  let rateLimitSlotReserved = false;

  return runWithCasRetry(async () => {
    const existing = await loadRoomMetaWithEtag(store, code);
    if (existing) {
      if (!tokensMatch(hostToken, existing.meta.hostToken)) {
        if (isSupersededHostToken(hostToken, existing.meta)) {
          return {
            committed: true,
            response: buildSupersededHostResponse(existing.meta),
          };
        }
        await recordIpLookupFailure(store, clientIp, Date.now());
        return {
          committed: true,
          response: jsonResponse({ ok: false, error: "ROOM_ALREADY_EXISTS" }, 409),
        };
      }
      // Idempotent refresh from the same hostToken without wiping active queues
      const now = Date.now();
      const refreshed: RoomMeta = {
        ...existing.meta,
        updatedAt: now,
        hostLastSeen: now,
        ...(hostSenderId !== undefined ? { hostSenderId } : {}),
        ...(hostPlayerId !== undefined ? { hostPlayerId } : {}),
      };
      const writeResult = await storeSetObject(
        store,
        metaKey(code),
        refreshed,
        existing.etag !== undefined ? { onlyIfMatch: existing.etag } : undefined,
      );
      if (!writeResult.modified) return { committed: false };
      return { committed: true, response: jsonResponse({ ok: true }) };
    }

    const now = Date.now();
    if (!rateLimitSlotReserved) {
      const reservation = await reserveHostOpenRateLimitSlot(store, clientIp, now);
      if (reservation.status === "rate_limited") {
        return {
          committed: true,
          response: jsonResponse({ ok: false, error: "RATE_LIMITED" }, 429, {
            "Retry-After": String(reservation.retryAfterSeconds),
          }),
        };
      }
      if (reservation.status === "conflict") {
        return {
          committed: true,
          response: jsonResponse({ ok: false, error: "WRITE_CONFLICT" }, 409),
        };
      }
      rateLimitSlotReserved = true;
    }

    const freshMeta: RoomMeta = {
      hostToken,
      createdAt: now,
      updatedAt: now,
      hostEpoch: 1,
      hostLastSeen: now,
      ...(hostSenderId !== undefined ? { hostSenderId } : {}),
      ...(hostPlayerId !== undefined ? { hostPlayerId } : {}),
    };
    let writeResult: BlobWriteResult;
    try {
      writeResult = await storeSetObject(store, metaKey(code), freshMeta, {
        onlyIfNew: true,
      });
    } catch (err) {
      if (err instanceof CapacityExceededError) {
        return {
          committed: true,
          response: jsonResponse({ ok: false, error: "CAPACITY_EXCEEDED" }, 503),
        };
      }
      throw err;
    }
    if (!writeResult.modified) {
      // Another concurrent host_open won the create race; verify ownership
      const raced = await loadRoomMetaWithEtag(store, code);
      if (raced && tokensMatch(hostToken, raced.meta.hostToken)) {
        const refreshNow = Date.now();
        const refreshed: RoomMeta = {
          ...raced.meta,
          updatedAt: refreshNow,
          hostLastSeen: refreshNow,
        };
        const refreshResult = await storeSetObject(
          store,
          metaKey(code),
          refreshed,
          raced.etag !== undefined ? { onlyIfMatch: raced.etag } : undefined,
        );
        if (!refreshResult.modified) return { committed: false };
        return { committed: true, response: jsonResponse({ ok: true }) };
      }
      await recordIpLookupFailure(store, clientIp, Date.now());
      return {
        committed: true,
        response: jsonResponse({ ok: false, error: "ROOM_ALREADY_EXISTS" }, 409),
      };
    }

    const clearTombstonePromise = clearClosedRoomTombstone(store, code);
    if (clearTombstonePromise) {
      await clearTombstonePromise;
    }
    return { committed: true, response: jsonResponse({ ok: true }) };
  });
}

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
  const quotaEpochBeforePoll = ackIds.length > 0 ? (inProcessRoomQuotaEpoch.get(code) ?? 0) : 0;

  const [inboxList, presenceList, prefetchedQuotaEntry] = await Promise.all([
    store.list({ prefix: inboxPrefix(code) }),
    store.list({ prefix: presencePrefix(code) }),
    ackIds.length > 0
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

export async function handleHostBroadcast(ctx: RoomActionContext): Promise<RoomApiResult> {
  const { store, code, body, byteLength, clientIp } = ctx;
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
  if (localIpLimit) return localIpLimit;

  if (isPlainObject(baseRoom)) {
    const incomingVersion = extractRoomVersion(baseRoom);
    const cleanSubs: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    if (isPlainObject(playerCurrentSubmissions)) {
      let subCount = 0;
      for (const [playerId, sub] of Object.entries(playerCurrentSubmissions)) {
        if (!isSafeIdentifier(playerId)) continue;
        if (subCount >= MAX_SENDERS_PER_ROOM) break;
        cleanSubs[playerId] = sub;
        subCount += 1;
      }
    }

    const cleanSenderMap: Record<string, string> = Object.create(null) as Record<string, string>;
    if (isPlainObject(senderToPlayerId)) {
      let senderCount = 0;
      for (const [senderId, playerId] of Object.entries(senderToPlayerId)) {
        if (!isSafeIdentifier(senderId) || !isSafeIdentifier(playerId)) {
          continue;
        }
        if (senderCount >= MAX_SENDERS_PER_ROOM) break;
        cleanSenderMap[senderId] = playerId;
        senderCount += 1;
      }
    }

    const broadcastState: BroadcastState = {
      baseRoom: { room: baseRoom, serverNow },
      playerSubmissions: cleanSubs,
      senderToPlayer: cleanSenderMap,
      roomVersion: incomingVersion,
    };
    let serializedBroadcast: string | undefined;
    if (
      typeof store.setObject !== "function" ||
      byteLength > MAX_BROADCAST_STATE_BYTES - BROADCAST_STATE_SERIALIZE_SAFETY_MARGIN_BYTES
    ) {
      serializedBroadcast = JSON.stringify(broadcastState);
      if (serializedByteLength(serializedBroadcast) > MAX_BROADCAST_STATE_BYTES) {
        return jsonResponse({ ok: false, error: "PAYLOAD_TOO_LARGE" }, 413);
      }
    }

    const [loadedMeta, initialBroadcastEntry, sharedIpLimit] = await Promise.all([
      loadRoomMetaWithEtag(store, code),
      storeGetObjectWithMetadata<BroadcastState>(store, broadcastKey(code)),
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
    const auth = { ok: true as const, meta: loadedMeta.meta, etag: loadedMeta.etag };

    let prefetchedBroadcastEntry:
      | BlobGetObjectWithMetadataResult<BroadcastState>
      | null
      | undefined = initialBroadcastEntry;

    return runWithCasRetry(async () => {
      const existingEntry =
        prefetchedBroadcastEntry !== undefined
          ? prefetchedBroadcastEntry
          : await storeGetObjectWithMetadata<BroadcastState>(store, broadcastKey(code));
      prefetchedBroadcastEntry = undefined;

      const existingBroadcast = existingEntry?.data ?? null;
      if (
        existingBroadcast?.roomVersion !== undefined &&
        incomingVersion !== undefined &&
        incomingVersion < existingBroadcast.roomVersion
      ) {
        return { committed: true, response: jsonResponse({ ok: true, ignored: true }) };
      }

      const writeOptions = buildCasWriteOptions(existingEntry);

      const writeResult = await storeSetObject(
        store,
        broadcastKey(code),
        broadcastState,
        writeOptions,
        serializedBroadcast,
      );
      if (!writeResult.modified) {
        return { committed: false };
      }

      const metaResponse = await runAuthorizedHostMetaCas(
        {
          store,
          code,
          hostToken,
          clientIp,
          prefetched: { meta: auth.meta, etag: auth.etag },
          checkSuperseded: true,
          recordFailureOnReload: true,
        },
        async (currentMeta, currentEtag) => {
          const now = Date.now();
          const currentVersion =
            typeof currentMeta.broadcastVersion === "number" &&
            Number.isFinite(currentMeta.broadcastVersion)
              ? currentMeta.broadcastVersion
              : undefined;
          const shouldAdvanceVersion =
            typeof incomingVersion === "number" &&
            (currentVersion === undefined || incomingVersion > currentVersion);
          const shouldClearLegacy = currentMeta.hasLegacySnapshots === true;
          const shouldUpdateLastSeen = shouldTouchHostLastSeen(currentMeta, now);

          if (!shouldAdvanceVersion && !shouldClearLegacy && !shouldUpdateLastSeen) {
            return { committed: true, response: jsonResponse({ ok: true }) };
          }

          const nextMeta: RoomMeta = {
            ...currentMeta,
            updatedAt:
              now - currentMeta.updatedAt > META_TTL_REFRESH_MS ? now : currentMeta.updatedAt,
            hostLastSeen: now,
          };
          if (shouldClearLegacy) {
            delete nextMeta.hasLegacySnapshots;
          }
          if (shouldAdvanceVersion) {
            nextMeta.broadcastVersion = incomingVersion;
          } else if (currentVersion !== undefined) {
            nextMeta.broadcastVersion = currentVersion;
          }
          if (
            typeof currentMeta.reactionSeq === "number" &&
            Number.isFinite(currentMeta.reactionSeq)
          ) {
            nextMeta.reactionSeq = currentMeta.reactionSeq;
          }

          const metaWriteResult = await storeSetObject(
            store,
            metaKey(code),
            nextMeta,
            currentEtag !== undefined ? { onlyIfMatch: currentEtag } : undefined,
          );
          if (!metaWriteResult.modified) {
            return { committed: false };
          }

          if (shouldClearLegacy) {
            const existingSnapshots = await store.list({ prefix: snapshotPrefix(code) });
            if (existingSnapshots.blobs.length > 0) {
              await storeMdel(
                store,
                existingSnapshots.blobs.map((blob) => blob.key),
              );
            }
          }

          return { committed: true, response: jsonResponse({ ok: true }) };
        },
      );

      if (metaResponse.status === 200) {
        getRoomEventBus().publish(code, {
          type: "room_broadcast",
          roomCode: code,
          serverNow,
          ...(incomingVersion !== undefined ? { roomVersion: incomingVersion } : {}),
          baseRoom,
          playerSubmissions: cleanSubs,
          senderToPlayer: cleanSenderMap,
        });
      }

      return { committed: true, response: metaResponse };
    });
  }

  if (!isMemoryStore(store)) {
    const sharedIpLimit = await readSharedIpLookupFailureRateLimit(store, clientIp, Date.now());
    if (sharedIpLimit) return sharedIpLimit;
  }
  const auth = await loadAuthorizedHostRoom(store, code, hostToken, clientIp);
  if (!auth.ok) return auth.response;

  if (isPlainObject(perSenderRooms)) {
    let legacyVersion: number | undefined;
    for (const [senderId, sanitized] of Object.entries(perSenderRooms)) {
      if (!isNonEmptyString(senderId) || isUnsafeKey(senderId)) continue;
      const ver = extractRoomVersion(sanitized);
      if (ver !== undefined) {
        legacyVersion = ver;
        break;
      }
    }

    if (legacyVersion !== undefined) {
      const existingBroadcast = await storeGetObject<BroadcastState>(store, broadcastKey(code));
      if (
        existingBroadcast?.roomVersion !== undefined &&
        legacyVersion < existingBroadcast.roomVersion
      ) {
        return jsonResponse({ ok: true, ignored: true });
      }
    }

    const writes: Array<Promise<unknown>> = [];
    const activeSnapshotKeys = new Set<string>();
    const snapshotEntries: Array<{
      key: string;
      entry: RoomSnapshotEntry;
      serialized: string;
    }> = [];
    let totalSnapshotBytes = 0;

    for (const [senderId, sanitized] of Object.entries(perSenderRooms)) {
      if (!isSafeIdentifier(senderId)) {
        continue;
      }
      if (snapshotEntries.length >= MAX_SENDERS_PER_ROOM) break;
      const key = snapshotKey(code, senderId);
      activeSnapshotKeys.add(key);
      const entry: RoomSnapshotEntry = { room: sanitized, serverNow };
      const serialized = JSON.stringify(entry);
      totalSnapshotBytes += serializedByteLength(serialized);
      if (totalSnapshotBytes > MAX_BROADCAST_STATE_BYTES) {
        return jsonResponse({ ok: false, error: "PAYLOAD_TOO_LARGE" }, 413);
      }
      snapshotEntries.push({ key, entry, serialized });
    }

    for (const { key, entry, serialized } of snapshotEntries) {
      writes.push(storeSetObject(store, key, entry, undefined, serialized));
    }

    if (!auth.meta.hasLegacySnapshots || auth.meta.broadcastVersion !== undefined) {
      const updatedMeta: RoomMeta = {
        hostToken: auth.meta.hostToken,
        createdAt: auth.meta.createdAt,
        updatedAt: auth.meta.updatedAt,
        hasLegacySnapshots: true,
      };
      if (typeof auth.meta.reactionSeq === "number" && Number.isFinite(auth.meta.reactionSeq)) {
        updatedMeta.reactionSeq = auth.meta.reactionSeq;
      }
      writes.push(storeSetObject(store, metaKey(code), updatedMeta));
    }

    const existingSnapshots = await store.list({ prefix: snapshotPrefix(code) });
    const keysToDelete = [
      ...existingSnapshots.blobs
        .map((blob) => blob.key)
        .filter((key) => !activeSnapshotKeys.has(key)),
      broadcastKey(code),
    ];

    await Promise.all([...writes, storeMdel(store, keysToDelete)]);
    if (snapshotEntries.length > 0) {
      const publishedPerSenderRooms: Record<string, unknown> = Object.create(null) as Record<
        string,
        unknown
      >;
      for (const [senderId, sanitized] of Object.entries(perSenderRooms)) {
        if (!isSafeIdentifier(senderId)) continue;
        publishedPerSenderRooms[senderId] = sanitized;
      }
      getRoomEventBus().publish(code, {
        type: "room_broadcast",
        roomCode: code,
        serverNow,
        ...(legacyVersion !== undefined ? { roomVersion: legacyVersion } : {}),
        perSenderRooms: publishedPerSenderRooms,
      });
    }
  }
  return jsonResponse({ ok: true });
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

  let prefetchedReactionsEntry:
    | BlobGetObjectWithMetadataResult<ReactionBufferState>
    | null
    | undefined = initialReactionsEntry;

  return runWithCasRetry(async () => {
    const existingEntry =
      prefetchedReactionsEntry !== undefined
        ? prefetchedReactionsEntry
        : await storeGetObjectWithMetadata<ReactionBufferState>(store, reactionsKey(code));
    prefetchedReactionsEntry = undefined;

    const existingState = existingEntry?.data ?? null;
    const existingEntries = Array.isArray(existingState?.entries) ? existingState.entries : [];
    let nextSeq =
      typeof existingState?.seq === "number" && Number.isFinite(existingState.seq)
        ? existingState.seq
        : 0;
    if (
      typeof auth.meta.reactionSeq === "number" &&
      Number.isFinite(auth.meta.reactionSeq) &&
      auth.meta.reactionSeq > nextSeq
    ) {
      nextSeq = auth.meta.reactionSeq;
    }
    for (const entry of existingEntries) {
      if (typeof entry?.seq === "number" && Number.isFinite(entry.seq) && entry.seq > nextSeq) {
        nextSeq = entry.seq;
      }
    }

    const now = Date.now();
    const appended: ReactionBufferEntry[] = [];
    for (const payload of validatedReactions) {
      nextSeq += 1;
      appended.push({
        id: `r_${nextSeq}_${randomBytes(4).toString("hex")}`,
        seq: nextSeq,
        payload,
        createdAt: now,
      });
    }

    const combined = [...existingEntries, ...appended];
    const boundedEntries =
      combined.length > MAX_REACTIONS_PER_ROOM
        ? combined.slice(combined.length - MAX_REACTIONS_PER_ROOM)
        : combined;
    const nextState: ReactionBufferState = {
      seq: nextSeq,
      entries: boundedEntries,
    };

    const writeOptions = buildCasWriteOptions(existingEntry);

    const writeResult = await storeSetObject(store, reactionsKey(code), nextState, writeOptions);
    if (!writeResult.modified) {
      return { committed: false };
    }

    const metaResponse = await runAuthorizedHostMetaCas(
      {
        store,
        code,
        hostToken,
        clientIp,
        prefetched: { meta: auth.meta, etag: auth.etag },
        checkSuperseded: false,
        recordFailureOnReload: true,
      },
      async (currentMeta, currentEtag) => {
        const currentReactionSeq =
          typeof currentMeta.reactionSeq === "number" && Number.isFinite(currentMeta.reactionSeq)
            ? currentMeta.reactionSeq
            : 0;
        if (nextSeq <= currentReactionSeq) {
          return {
            committed: true,
            response: jsonResponse({ ok: true, reactionSeq: currentReactionSeq }),
          };
        }

        const nextMeta: RoomMeta = {
          ...currentMeta,
          reactionSeq: nextSeq,
        };
        const metaWriteResult = await storeSetObject(
          store,
          metaKey(code),
          nextMeta,
          currentEtag !== undefined ? { onlyIfMatch: currentEtag } : undefined,
        );
        if (!metaWriteResult.modified) {
          return { committed: false };
        }

        return {
          committed: true,
          response: jsonResponse({ ok: true, reactionSeq: nextSeq }),
        };
      },
    );

    if (metaResponse.status === 200) {
      getRoomEventBus().publish(code, {
        type: "reaction_burst",
        roomCode: code,
        reactions: appended.map((item) => ({
          id: item.id,
          seq: item.seq,
          payload: item.payload,
        })),
        reactionSeq: nextSeq,
      });
    }

    return { committed: true, response: metaResponse };
  });
}

export async function handleHostTransfer(ctx: RoomActionContext): Promise<RoomApiResult> {
  const { store, code, body, clientIp, setLoggedHostEpoch, setLoggedHandoffOutcome } = ctx;
  const hostToken = body["hostToken"];
  const targetPlayerId = body["targetPlayerId"];
  if (!isSafeIdentifier(targetPlayerId)) {
    return jsonResponse({ ok: false, error: "INVALID_PAYLOAD" }, 400);
  }

  const ipLimitResponse = isMemoryStore(store)
    ? checkLocalIpLookupFailureRateLimit(clientIp, Date.now())
    : await checkIpLookupFailureRateLimit(store, clientIp, Date.now());
  if (ipLimitResponse) return ipLimitResponse;

  const [auth, broadcastState] = await Promise.all([
    loadAuthorizedHostRoom(store, code, hostToken, clientIp),
    storeGetObject<BroadcastState>(store, broadcastKey(code)),
  ]);
  if (!auth.ok) return auth.response;

  const now = Date.now();
  const eligible = await findEligibleHumanGuests(store, code, broadcastState, auth.meta, now);
  const target = eligible.find((candidate) => candidate.playerId === targetPlayerId);
  if (!target) {
    return jsonResponse({ ok: false, error: "INVALID_TRANSFER_TARGET" }, 409);
  }

  return runAuthorizedHostMetaCas(
    { store, code, hostToken, clientIp, checkSuperseded: true, recordFailureOnReload: false },
    async (currentMeta, currentEtag) => {
      const rotation = await rotateRoomHostMeta({
        store,
        code,
        currentMeta,
        currentEtag,
        target,
        now: Date.now(),
        issueDemotionCredential: true,
        broadcastState,
      });
      if (!rotation.modified) return { committed: false };
      setLoggedHostEpoch(rotation.nextEpoch);
      setLoggedHandoffOutcome("handoff");
      getRoomEventBus().publish(code, {
        type: "host_handoff",
        roomCode: code,
        targetSenderId: target.senderId,
        targetPlayerId: target.playerId,
        hostEpoch: rotation.nextEpoch,
        reason: "host_transfer",
      });
      return {
        committed: true,
        response: jsonResponse({
          ok: true,
          hostEpoch: rotation.nextEpoch,
          targetPlayerId: target.playerId,
          targetSenderId: target.senderId,
          ...extractDemotionCredential(rotation.promotion),
        }),
      };
    },
  );
}

export async function handleHostLeaveOrClose(
  ctx: RoomActionContext,
  action: "host_leave" | "host_close",
): Promise<RoomApiResult> {
  const { store, code, body, clientIp, setLoggedHostEpoch, setLoggedHandoffOutcome } = ctx;
  const hostToken = body["hostToken"];
  const ipLimitResponse = isMemoryStore(store)
    ? checkLocalIpLookupFailureRateLimit(clientIp, Date.now())
    : await checkIpLookupFailureRateLimit(store, clientIp, Date.now());
  if (ipLimitResponse) return ipLimitResponse;

  const auth = await loadAuthorizedHostRoom(store, code, hostToken, clientIp, () => {
    setLoggedHandoffOutcome("closed");
    return jsonResponse({ ok: true, closed: true });
  });
  if (!auth.ok) return auth.response;

  const now = Date.now();
  const broadcastState = await storeGetObject<BroadcastState>(store, broadcastKey(code));
  const eligible = await findEligibleHumanGuests(store, code, broadcastState, auth.meta, now, {
    requirePolled: action === "host_close",
  });

  if (eligible.length === 0) {
    await deleteRoomKeys(store, code);
    await writeClosedRoomTombstone(store, code, now);
    setLoggedHostEpoch(resolveRoomHostEpoch(auth.meta));
    setLoggedHandoffOutcome("closed");
    getRoomEventBus().publish(code, {
      type: "room_closed",
      roomCode: code,
      reason: action,
    });
    return jsonResponse({ ok: true, closed: true });
  }

  const elected = eligible[0];
  if (!elected) {
    await deleteRoomKeys(store, code);
    await writeClosedRoomTombstone(store, code, now);
    setLoggedHostEpoch(resolveRoomHostEpoch(auth.meta));
    setLoggedHandoffOutcome("closed");
    getRoomEventBus().publish(code, {
      type: "room_closed",
      roomCode: code,
      reason: action,
    });
    return jsonResponse({ ok: true, closed: true });
  }

  return runAuthorizedHostMetaCas(
    {
      store,
      code,
      hostToken,
      clientIp,
      checkSuperseded: true,
      recordFailureOnReload: false,
      onMissingMeta: () => {
        setLoggedHostEpoch(resolveRoomHostEpoch(auth.meta));
        setLoggedHandoffOutcome("closed");
        return jsonResponse({ ok: true, closed: true });
      },
    },
    async (currentMeta, currentEtag) => {
      const rotation = await rotateRoomHostMeta({
        store,
        code,
        currentMeta,
        currentEtag,
        target: elected,
        now: Date.now(),
        setHostLeaveRequestedAt: true,
      });
      if (!rotation.modified) {
        return { committed: false };
      }

      setLoggedHostEpoch(rotation.nextEpoch);
      setLoggedHandoffOutcome("handoff");
      getRoomEventBus().publish(code, {
        type: "host_handoff",
        roomCode: code,
        targetSenderId: elected.senderId,
        targetPlayerId: elected.playerId,
        hostEpoch: rotation.nextEpoch,
        reason: action,
      });
      return {
        committed: true,
        response: jsonResponse({
          ok: true,
          closed: false,
          hostEpoch: rotation.nextEpoch,
          targetPlayerId: elected.playerId,
          targetSenderId: elected.senderId,
        }),
      };
    },
  );
}
