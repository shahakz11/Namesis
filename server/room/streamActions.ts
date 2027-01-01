import type { ActiveRelayRequestContext } from "../relayLogger.js";
import { getRoomEventBus, type RoomBroadcastEvent } from "../roomEventBus.js";
import {
  buildHostPromotionPayload,
  buildTouchedHostMeta,
  claimPendingHostPromotionWrite,
  isPendingPromotionActive,
  loadAuthorizedHostRoom,
  shouldTouchHostLastSeen,
} from "./hostFailover.js";
import {
  buildMissingRoomResponse,
  checkIpLookupFailureRateLimit,
  isMemoryStore,
  recordIpLookupFailure,
  resolveStore,
} from "./memoryStore.js";
import {
  buildPresenceWriteOps,
  loadRoomMetaWithEtag,
  pollMessageQueue,
  retryCasOperation,
} from "./runtimeState.js";
import {
  clientStreamOpenRateLimitKey,
  consumeStreamOpenRateLimit,
  hostStreamOpenRateLimitKey,
} from "./streamRateLimit.js";
import {
  type BroadcastState,
  broadcastKey,
  type ClientTokenEntry,
  clientTokenKey,
  extractRoomVersion,
  getOwn,
  type HostPromotionResponsePayload,
  type InboxMessage,
  inboxPrefix,
  isNonEmptyString,
  isPlainObject,
  isSafeIdentifier,
  isSecretBroadcastPhase,
  isUnsafeKey,
  jsonResponse,
  MAX_INBOX_SIZE,
  MAX_OUTBOX_PER_SENDER,
  META_TTL_REFRESH_MS,
  metaKey,
  normalizeCode,
  type OutboxMessage,
  outboxPrefix,
  type PendingHostPromotion,
  PRESENCE_WRITE_THROTTLE_MS,
  parsePresenceKey,
  presencePrefix,
  projectRoomForPlayer,
  type ReactionBufferState,
  type RoomApiResult,
  type RoomMeta,
  type RoomSnapshotEntry,
  reactionsKey,
  snapshotKey,
  storeGetObject,
  storeSetObject,
  tokensMatch,
} from "./types.js";

export interface AuthenticatedHostStreamSession {
  readonly role: "host";
  readonly code: string;
  readonly afterSeq: number;
}

export interface AuthenticatedClientStreamSession {
  readonly role: "client";
  readonly code: string;
  readonly senderId: string;
  readonly afterSeq: number;
  readonly sinceVersion: number | null;
  readonly afterReactionSeq: number;
  readonly senderCreatedAt: number;
  readonly rejectedAt?: number;
}

type AuthenticatedStreamSession = AuthenticatedHostStreamSession | AuthenticatedClientStreamSession;

export type RoomStreamAuthResult =
  | { readonly ok: true; readonly session: AuthenticatedStreamSession }
  | { readonly ok: false; readonly response: RoomApiResult };

interface HostStreamCatchUp {
  readonly messages: Array<{ id: string; seq: number; senderId: string; payload: unknown }>;
  readonly presence: Record<string, number>;
}

interface ClientStreamCatchUp {
  readonly messages: Array<{ id: string; seq: number; payload: unknown }>;
  readonly roomSync: RoomSnapshotEntry | null;
  readonly roomVersion: number | null;
  readonly reactions: Array<{ id: string; seq: number; payload: unknown }>;
  readonly reactionSeq: number;
  readonly hostPromotion: HostPromotionResponsePayload | null;
  readonly hostMigrating: boolean;
}

export async function authenticateRoomStreamBody(
  body: Record<string, unknown>,
  clientIp: string,
  requestContext: ActiveRelayRequestContext,
): Promise<RoomStreamAuthResult> {
  const role = body["role"];
  if (role !== "host" && role !== "client") {
    return { ok: false, response: jsonResponse({ ok: false, error: "INVALID_ROLE" }, 400) };
  }

  const code = normalizeCode(body["code"]);
  if (!code) {
    return { ok: false, response: jsonResponse({ ok: false, error: "INVALID_ROOM_CODE" }, 400) };
  }

  const { store, storeMode } = resolveStore();
  requestContext.storeMode = storeMode;

  const ipLimitResponse = await checkIpLookupFailureRateLimit(store, clientIp, Date.now());
  if (ipLimitResponse) {
    return { ok: false, response: ipLimitResponse };
  }

  const afterSeq =
    typeof body["afterSeq"] === "number" && Number.isFinite(body["afterSeq"])
      ? body["afterSeq"]
      : 0;

  if (role === "host") {
    const hostToken = body["hostToken"];
    const auth = await loadAuthorizedHostRoom(store, code, hostToken, clientIp);
    if (!auth.ok) {
      return { ok: false, response: auth.response };
    }

    const now = Date.now();
    const streamRateLimitResponse = await consumeStreamOpenRateLimit(
      store,
      isMemoryStore(store),
      hostStreamOpenRateLimitKey(code),
      clientIp,
      now,
    );
    if (streamRateLimitResponse) {
      return { ok: false, response: streamRateLimitResponse };
    }

    if (
      now - auth.meta.updatedAt > META_TTL_REFRESH_MS ||
      shouldTouchHostLastSeen(auth.meta, now)
    ) {
      await storeSetObject<RoomMeta>(
        store,
        metaKey(code),
        buildTouchedHostMeta(auth.meta, now),
        auth.etag !== undefined ? { onlyIfMatch: auth.etag } : undefined,
      );
    }

    return {
      ok: true,
      session: {
        role: "host",
        code,
        afterSeq,
      },
    };
  }

  const senderId = body["senderId"];
  const clientToken = body["clientToken"];
  if (!isSafeIdentifier(senderId)) {
    return { ok: false, response: jsonResponse({ ok: false, error: "INVALID_SENDER" }, 400) };
  }

  const [loadedMeta, expectedTokenEntry] = await Promise.all([
    loadRoomMetaWithEtag(store, code),
    storeGetObject<ClientTokenEntry>(store, clientTokenKey(code, senderId)),
  ]);
  const meta = loadedMeta?.meta ?? null;
  if (!meta) {
    return {
      ok: false,
      response: await buildMissingRoomResponse(store, code, clientIp),
    };
  }

  if (
    !expectedTokenEntry ||
    !isNonEmptyString(expectedTokenEntry.token) ||
    !tokensMatch(clientToken, expectedTokenEntry.token)
  ) {
    await recordIpLookupFailure(store, clientIp, Date.now());
    return { ok: false, response: jsonResponse({ ok: false, error: "FORBIDDEN" }, 403) };
  }

  const now = Date.now();
  const streamRateLimitResponse = await consumeStreamOpenRateLimit(
    store,
    isMemoryStore(store),
    clientStreamOpenRateLimitKey(code, senderId),
    clientIp,
    now,
  );
  if (streamRateLimitResponse) {
    return { ok: false, response: streamRateLimitResponse };
  }

  const sinceVersion =
    typeof body["sinceVersion"] === "number" && Number.isFinite(body["sinceVersion"])
      ? body["sinceVersion"]
      : null;
  const afterReactionSeq =
    typeof body["afterReactionSeq"] === "number" &&
    Number.isFinite(body["afterReactionSeq"]) &&
    body["afterReactionSeq"] >= 0
      ? body["afterReactionSeq"]
      : 0;
  const senderCreatedAt =
    typeof expectedTokenEntry.createdAt === "number" &&
    Number.isFinite(expectedTokenEntry.createdAt)
      ? expectedTokenEntry.createdAt
      : 0;

  if (expectedTokenEntry.rejectedAt === undefined) {
    const presenceOps = buildPresenceWriteOps(
      store,
      code,
      senderId,
      now,
      PRESENCE_WRITE_THROTTLE_MS,
      expectedTokenEntry,
      { isPoll: true },
    );
    if (presenceOps.length > 0) {
      await Promise.all(presenceOps);
      getRoomEventBus().publish(code, {
        type: "presence",
        roomCode: code,
        senderId,
        lastSeen: now,
      });
    }
  }

  return {
    ok: true,
    session: {
      role: "client",
      code,
      senderId,
      afterSeq,
      sinceVersion,
      afterReactionSeq,
      senderCreatedAt,
      ...(expectedTokenEntry.rejectedAt !== undefined
        ? { rejectedAt: expectedTokenEntry.rejectedAt }
        : {}),
    },
  };
}

export async function loadHostStreamCatchUp(
  code: string,
  afterSeq: number,
): Promise<HostStreamCatchUp> {
  const { store } = resolveStore();
  const [inboxList, presenceList] = await Promise.all([
    store.list({ prefix: inboxPrefix(code) }),
    store.list({ prefix: presencePrefix(code) }),
  ]);

  const { messages } = await pollMessageQueue<
    InboxMessage,
    { id: string; seq: number; senderId: string; payload: unknown }
  >({
    store,
    blobs: inboxList.blobs,
    ackKeySet: new Set<string>(),
    maxQueueSize: MAX_INBOX_SIZE,
    ackCount: 0,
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

  const presence: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const blob of presenceList.blobs) {
    const parsedKey = parsePresenceKey(code, blob.key);
    if (!parsedKey) continue;
    const existing = presence[parsedKey.senderId];
    if (existing === undefined || parsedKey.lastSeen > existing) {
      presence[parsedKey.senderId] = parsedKey.lastSeen;
    }
  }

  return { messages, presence };
}

export async function claimHostPromotionForStream(
  code: string,
  senderId: string,
): Promise<HostPromotionResponsePayload | null> {
  const { store } = resolveStore();
  const broadcastState = await storeGetObject<BroadcastState>(store, broadcastKey(code));
  if (!broadcastState?.baseRoom) {
    return null;
  }

  const claimed = await retryCasOperation<PendingHostPromotion | null>(
    async () => {
      const reloaded = await loadRoomMetaWithEtag(store, code);
      if (!reloaded || reloaded.meta.pendingPromotion?.targetSenderId !== senderId) {
        return { done: true, value: null };
      }
      const promotionToClaim = reloaded.meta.pendingPromotion;
      const modified = await claimPendingHostPromotionWrite(
        store,
        code,
        reloaded.meta,
        reloaded.etag,
        Date.now(),
      );
      if (!modified) {
        return { done: false };
      }
      return { done: true, value: promotionToClaim };
    },
    () => null,
  );

  return claimed ? buildHostPromotionPayload(claimed, broadcastState) : null;
}

export async function loadClientStreamCatchUp(
  session: AuthenticatedClientStreamSession,
): Promise<ClientStreamCatchUp> {
  const { store } = resolveStore();
  const { code, senderId, afterSeq, sinceVersion, afterReactionSeq, senderCreatedAt, rejectedAt } =
    session;

  const loadedMeta = await loadRoomMetaWithEtag(store, code);
  const meta = loadedMeta?.meta ?? null;
  if (!meta) {
    return {
      messages: [],
      roomSync: null,
      roomVersion: null,
      reactions: [],
      reactionSeq: afterReactionSeq,
      hostPromotion: null,
      hostMigrating: false,
    };
  }

  const now = Date.now();
  const pendingForThisSender =
    rejectedAt === undefined && meta.pendingPromotion?.targetSenderId === senderId;
  const pendingForOtherSender =
    rejectedAt === undefined &&
    meta.pendingPromotion !== undefined &&
    meta.pendingPromotion.targetSenderId !== senderId &&
    isPendingPromotionActive(meta, now);

  const skipBroadcastRead =
    !pendingForThisSender &&
    sinceVersion !== null &&
    typeof meta.broadcastVersion === "number" &&
    Number.isFinite(meta.broadcastVersion) &&
    sinceVersion >= meta.broadcastVersion &&
    meta.hasLegacySnapshots !== true;

  const metaReactionSeq =
    typeof meta.reactionSeq === "number" && Number.isFinite(meta.reactionSeq)
      ? meta.reactionSeq
      : 0;
  const shouldReadReactions = metaReactionSeq > afterReactionSeq && rejectedAt === undefined;

  const [outboxList, broadcastState, parsedReactions] = await Promise.all([
    store.list({ prefix: outboxPrefix(code, senderId) }),
    skipBroadcastRead
      ? Promise.resolve(null)
      : storeGetObject<BroadcastState>(store, broadcastKey(code)),
    shouldReadReactions
      ? storeGetObject<ReactionBufferState>(store, reactionsKey(code))
      : Promise.resolve(null),
  ]);

  const needsLegacySnapshot =
    !skipBroadcastRead && !broadcastState?.baseRoom && meta.hasLegacySnapshots === true;

  const { messages, extraValue: senderEntry } = await pollMessageQueue<
    OutboxMessage,
    { id: string; seq: number; payload: unknown },
    RoomSnapshotEntry
  >({
    store,
    blobs: outboxList.blobs,
    ackKeySet: new Set<string>(),
    maxQueueSize: MAX_OUTBOX_PER_SENDER,
    ackCount: 0,
    afterSeq,
    extraFetchKey: needsLegacySnapshot ? snapshotKey(code, senderId) : undefined,
    parseAndProject: (parsed) => ({
      id: parsed.id,
      seq: parsed.seq,
      payload: parsed.payload,
    }),
  });

  let roomSync: RoomSnapshotEntry | null = null;
  let roomVersion: number | null = null;

  if (broadcastState?.baseRoom) {
    const boundPlayerId = broadcastState.senderToPlayer
      ? getOwn(broadcastState.senderToPlayer, senderId)
      : undefined;
    if (boundPlayerId) {
      const storedVersion =
        typeof broadcastState.roomVersion === "number"
          ? broadcastState.roomVersion
          : extractRoomVersion(broadcastState.baseRoom.room);
      const isUpToDate =
        sinceVersion !== null && storedVersion !== undefined && sinceVersion >= storedVersion;
      if (!isUpToDate) {
        const projected = projectRoomForPlayer(
          broadcastState.baseRoom.room,
          broadcastState.playerSubmissions,
          boundPlayerId,
        );
        if (projected) {
          roomSync = {
            room: projected,
            serverNow: broadcastState.baseRoom.serverNow,
          };
          roomVersion = storedVersion ?? null;
        }
      }
    }
  } else if (senderEntry !== null) {
    const storedVersion = extractRoomVersion(senderEntry.room);
    const isUpToDate =
      sinceVersion !== null && storedVersion !== undefined && sinceVersion >= storedVersion;
    if (!isUpToDate) {
      roomSync = senderEntry;
      roomVersion = storedVersion ?? null;
    }
  }

  const reactions: Array<{ id: string; seq: number; payload: unknown }> = [];
  let reactionSeq = afterReactionSeq;
  if (rejectedAt === undefined) {
    reactionSeq = Math.max(afterReactionSeq, metaReactionSeq);
    if (shouldReadReactions && parsedReactions !== null && Array.isArray(parsedReactions.entries)) {
      for (const entry of parsedReactions.entries) {
        if (
          !entry ||
          typeof entry.id !== "string" ||
          typeof entry.seq !== "number" ||
          !Number.isFinite(entry.seq)
        ) {
          continue;
        }
        if (entry.seq > reactionSeq) {
          reactionSeq = entry.seq;
        }
        if (entry.seq <= afterReactionSeq) {
          continue;
        }
        if (
          afterReactionSeq === 0 &&
          typeof entry.createdAt === "number" &&
          Number.isFinite(entry.createdAt) &&
          entry.createdAt < senderCreatedAt
        ) {
          continue;
        }
        reactions.push({
          id: entry.id,
          seq: entry.seq,
          payload: entry.payload,
        });
      }
    }
  }

  let hostPromotion: HostPromotionResponsePayload | null = null;
  let hostMigrating = pendingForOtherSender;

  if (pendingForThisSender && broadcastState?.baseRoom) {
    hostPromotion = await claimHostPromotionForStream(code, senderId);
    if (hostPromotion) {
      hostMigrating = false;
    }
  }

  return {
    messages,
    roomSync,
    roomVersion,
    reactions,
    reactionSeq,
    hostPromotion,
    hostMigrating,
  };
}

export interface BroadcastProjectionTarget {
  readonly bucketKey: string;
  readonly projectionPlayerId: string | null;
  readonly roomVersion: number | null;
}

export function resolveBroadcastProjectionTarget(
  event: RoomBroadcastEvent,
  senderId: string,
  lastSentVersion: number | null,
): BroadcastProjectionTarget | null {
  if (!event.baseRoom || !isPlainObject(event.baseRoom)) {
    return null;
  }
  const boundPlayerId = event.senderToPlayer ? getOwn(event.senderToPlayer, senderId) : undefined;
  if (!boundPlayerId) {
    return null;
  }
  const storedVersion =
    event.roomVersion !== undefined ? event.roomVersion : extractRoomVersion(event.baseRoom);
  if (lastSentVersion !== null && storedVersion !== undefined && storedVersion <= lastSentVersion) {
    return null;
  }

  const phase = event.baseRoom["phase"];
  const round = event.baseRoom["round"];
  const isSecretPhase = isSecretBroadcastPhase(phase) && typeof round === "number";
  const hasOwnSubmission =
    isSecretPhase &&
    event.playerSubmissions !== undefined &&
    !isUnsafeKey(boundPlayerId) &&
    getOwn(event.playerSubmissions, boundPlayerId) !== undefined;

  return {
    bucketKey: hasOwnSubmission ? `player:${boundPlayerId}` : "shared",
    projectionPlayerId: hasOwnSubmission ? boundPlayerId : null,
    roomVersion: storedVersion ?? null,
  };
}

export function buildBroadcastRoomSyncSnapshot(
  event: RoomBroadcastEvent,
  projectionPlayerId: string | null,
): RoomSnapshotEntry | null {
  if (!event.baseRoom) {
    return null;
  }
  const projected = projectRoomForPlayer(
    event.baseRoom,
    projectionPlayerId !== null ? event.playerSubmissions : undefined,
    projectionPlayerId,
  );
  if (!projected) {
    return null;
  }
  return {
    room: projected,
    serverNow: event.serverNow,
  };
}

export function projectBroadcastEventForClient(
  event: RoomBroadcastEvent,
  senderId: string,
  lastSentVersion: number | null,
): { readonly roomSync: RoomSnapshotEntry; readonly roomVersion: number | null } | null {
  if (event.baseRoom) {
    const boundPlayerId = event.senderToPlayer ? getOwn(event.senderToPlayer, senderId) : undefined;
    if (!boundPlayerId) {
      return null;
    }
    const storedVersion =
      event.roomVersion !== undefined ? event.roomVersion : extractRoomVersion(event.baseRoom);
    if (
      lastSentVersion !== null &&
      storedVersion !== undefined &&
      storedVersion <= lastSentVersion
    ) {
      return null;
    }
    const projected = projectRoomForPlayer(event.baseRoom, event.playerSubmissions, boundPlayerId);
    if (!projected) {
      return null;
    }
    return {
      roomSync: {
        room: projected,
        serverNow: event.serverNow,
      },
      roomVersion: storedVersion ?? null,
    };
  }

  if (event.perSenderRooms) {
    const sanitized = getOwn(event.perSenderRooms, senderId);
    if (sanitized === undefined) {
      return null;
    }
    const storedVersion = extractRoomVersion(sanitized);
    if (
      lastSentVersion !== null &&
      storedVersion !== undefined &&
      storedVersion <= lastSentVersion
    ) {
      return null;
    }
    return {
      roomSync: {
        room: sanitized,
        serverNow: event.serverNow,
      },
      roomVersion: storedVersion ?? null,
    };
  }

  return null;
}
