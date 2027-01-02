import { randomBytes } from "node:crypto";
import { getRoomEventBus } from "../roomEventBus.js";
import {
  buildSupersededHostResponse,
  isSupersededHostToken,
  loadAuthorizedHostRoom,
  runAuthorizedHostMetaCas,
  shouldTouchHostLastSeen,
} from "./hostFailover.js";
import { isMemoryStore } from "./memoryStore.js";
import { loadRoomMetaWithEtag, runWithCasRetry } from "./roomQueueOps.js";
import {
  buildMissingRoomResponse,
  readSharedIpLookupFailureRateLimit,
  recordIpLookupFailure,
} from "./roomTombstones.js";
import {
  type BlobGetObjectWithMetadataResult,
  type BlobStoreLike,
  BROADCAST_STATE_SERIALIZE_SAFETY_MARGIN_BYTES,
  type BroadcastState,
  broadcastKey,
  buildCasWriteOptions,
  extractRoomVersion,
  isNonEmptyString,
  isPlainObject,
  isSafeIdentifier,
  isUnsafeKey,
  jsonResponse,
  MAX_BROADCAST_STATE_BYTES,
  MAX_REACTIONS_PER_ROOM,
  MAX_SENDERS_PER_ROOM,
  META_TTL_REFRESH_MS,
  metaKey,
  type ReactionBufferEntry,
  type ReactionBufferState,
  type RoomActionContext,
  type RoomApiResult,
  type RoomMeta,
  type RoomSnapshotEntry,
  reactionsKey,
  serializedByteLength,
  snapshotKey,
  snapshotPrefix,
  storeGetObject,
  storeGetObjectWithMetadata,
  storeMdel,
  storeSetObject,
  tokensMatch,
} from "./types.js";

export async function commitStructuredHostBroadcast(
  ctx: RoomActionContext,
  hostToken: unknown,
  serverNow: number,
  baseRoom: Record<string, unknown>,
  playerCurrentSubmissions: unknown,
  senderToPlayerId: unknown,
): Promise<RoomApiResult> {
  const { store, code, byteLength, clientIp } = ctx;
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

  let prefetchedBroadcastEntry: BlobGetObjectWithMetadataResult<BroadcastState> | null | undefined =
    initialBroadcastEntry;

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

export async function commitLegacyPerSenderBroadcast(
  ctx: RoomActionContext,
  hostToken: unknown,
  serverNow: number,
  perSenderRooms: unknown,
): Promise<RoomApiResult> {
  const { store, code, clientIp } = ctx;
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

export async function commitReactionBurst(
  store: BlobStoreLike,
  code: string,
  hostToken: unknown,
  clientIp: string,
  auth: { meta: RoomMeta; etag?: string | undefined },
  initialReactionsEntry: BlobGetObjectWithMetadataResult<ReactionBufferState> | null,
  validatedReactions: unknown[],
): Promise<RoomApiResult> {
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
