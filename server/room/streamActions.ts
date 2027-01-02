import type { ActiveRelayRequestContext } from "../relayLogger.js";
import { getRoomEventBus, type RoomBroadcastEvent } from "../roomEventBus.js";
import {
  buildHostPromotionPayload,
  buildSupersededHostResponse,
  buildTouchedHostMeta,
  claimPendingHostPromotionWrite,
  isPendingPromotionActive,
  isSupersededHostToken,
  shouldTouchHostLastSeen,
} from "./hostFailover.js";
import { isMemoryStore, resolveStore } from "./memoryStore.js";
import {
  buildPresenceWriteOps,
  loadRoomMetaWithEtag,
  pollMessageQueue,
  retryCasOperation,
} from "./roomQueueOps.js";
import {
  buildMissingRoomResponse,
  readSharedIpLookupFailureRateLimit,
  recordIpLookupFailure,
} from "./roomTombstones.js";
import { checkLocalIpLookupFailureRateLimit } from "./runtimeRateLimits.js";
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
  readonly authMeta: RoomMeta;
  readonly authMetaEtag?: string;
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
  readonly authMeta: RoomMeta;
  readonly authMetaEtag?: string;
  readonly clientTokenEntry: ClientTokenEntry;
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

  const authNow = Date.now();
  const localIpLimit = checkLocalIpLookupFailureRateLimit(clientIp, authNow);
  if (localIpLimit) {
    return { ok: false, response: localIpLimit };
  }

  const afterSeq =
    typeof body["afterSeq"] === "number" && Number.isFinite(body["afterSeq"])
      ? body["afterSeq"]
      : 0;

  if (role === "host") {
    const hostToken = body["hostToken"];
    const [loadedMeta, sharedIpLimit] = await Promise.all([
      loadRoomMetaWithEtag(store, code),
      readSharedIpLookupFailureRateLimit(store, clientIp, authNow),
    ]);
    if (sharedIpLimit) {
      return { ok: false, response: sharedIpLimit };
    }
    if (!loadedMeta) {
      return {
        ok: false,
        response: await buildMissingRoomResponse(store, code, clientIp),
      };
    }
    if (!tokensMatch(hostToken, loadedMeta.meta.hostToken)) {
      if (isSupersededHostToken(hostToken, loadedMeta.meta)) {
        return { ok: false, response: buildSupersededHostResponse(loadedMeta.meta) };
      }
      await recordIpLookupFailure(store, clientIp, Date.now());
      return { ok: false, response: jsonResponse({ ok: false, error: "FORBIDDEN" }, 403) };
    }

    return {
      ok: true,
      session: {
        role: "host",
        code,
        afterSeq,
        authMeta: loadedMeta.meta,
        ...(loadedMeta.etag !== undefined ? { authMetaEtag: loadedMeta.etag } : {}),
      },
    };
  }

  const senderId = body["senderId"];
  const clientToken = body["clientToken"];
  if (!isSafeIdentifier(senderId)) {
    return { ok: false, response: jsonResponse({ ok: false, error: "INVALID_SENDER" }, 400) };
  }

  const [loadedMeta, expectedTokenEntry, sharedIpLimit] = await Promise.all([
    loadRoomMetaWithEtag(store, code),
    storeGetObject<ClientTokenEntry>(store, clientTokenKey(code, senderId)),
    readSharedIpLookupFailureRateLimit(store, clientIp, authNow),
  ]);
  if (sharedIpLimit) {
    return { ok: false, response: sharedIpLimit };
  }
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
      authMeta: meta,
      ...(loadedMeta?.etag !== undefined ? { authMetaEtag: loadedMeta.etag } : {}),
      clientTokenEntry: expectedTokenEntry,
    },
  };
}

export async function consumeRoomStreamOpenRateLimit(
  session: AuthenticatedStreamSession,
  clientIp: string,
): Promise<RoomApiResult | null> {
  const { store } = resolveStore();
  const sessionKey =
    session.role === "host"
      ? hostStreamOpenRateLimitKey(session.code)
      : clientStreamOpenRateLimitKey(session.code, session.senderId);
  return consumeStreamOpenRateLimit(store, isMemoryStore(store), sessionKey, clientIp, Date.now());
}

export async function loadHostStreamCatchUp(
  session: AuthenticatedHostStreamSession,
): Promise<HostStreamCatchUp> {
  const { store } = resolveStore();
  const { code, afterSeq, authMeta, authMetaEtag } = session;
  const now = Date.now();
  const shouldRefreshMeta =
    now - authMeta.updatedAt > META_TTL_REFRESH_MS || shouldTouchHostLastSeen(authMeta, now);

  const [inboxList, presenceList] = await Promise.all([
    store.list({ prefix: inboxPrefix(code) }),
    store.list({ prefix: presencePrefix(code) }),
    ...(shouldRefreshMeta
      ? [
          storeSetObject<RoomMeta>(
            store,
            metaKey(code),
            buildTouchedHostMeta(authMeta, now),
            authMetaEtag !== undefined ? { onlyIfMatch: authMetaEtag } : undefined,
          ),
        ]
      : []),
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
): Promise<ClientStreamCatchUp | null> {
  const { store } = resolveStore();
  const {
    code,
    senderId,
    afterSeq,
    sinceVersion,
    afterReactionSeq,
    senderCreatedAt,
    rejectedAt,
    authMeta,
    clientTokenEntry,
  } = session;

  const now = Date.now();
  const authPendingForThisSender =
    rejectedAt === undefined && authMeta.pendingPromotion?.targetSenderId === senderId;
  const authSkipBroadcastRead =
    !authPendingForThisSender &&
    sinceVersion !== null &&
    typeof authMeta.broadcastVersion === "number" &&
    Number.isFinite(authMeta.broadcastVersion) &&
    sinceVersion >= authMeta.broadcastVersion &&
    authMeta.hasLegacySnapshots !== true;
  const authMetaReactionSeq =
    typeof authMeta.reactionSeq === "number" && Number.isFinite(authMeta.reactionSeq)
      ? authMeta.reactionSeq
      : 0;
  const authShouldReadReactions =
    authMetaReactionSeq > afterReactionSeq && rejectedAt === undefined;

  const presenceOps =
    rejectedAt === undefined
      ? buildPresenceWriteOps(
          store,
          code,
          senderId,
          now,
          PRESENCE_WRITE_THROTTLE_MS,
          clientTokenEntry,
          { isPoll: true },
        )
      : [];

  const [loadedMeta, outboxList, initialBroadcastState, initialParsedReactions] = await Promise.all(
    [
      loadRoomMetaWithEtag(store, code),
      store.list({ prefix: outboxPrefix(code, senderId) }),
      authSkipBroadcastRead
        ? Promise.resolve(null)
        : storeGetObject<BroadcastState>(store, broadcastKey(code)),
      authShouldReadReactions
        ? storeGetObject<ReactionBufferState>(store, reactionsKey(code))
        : Promise.resolve(null),
      ...presenceOps,
    ],
  );
  const meta = loadedMeta?.meta ?? null;
  if (!meta) {
    return null;
  }

  if (presenceOps.length > 0) {
    getRoomEventBus().publish(code, {
      type: "presence",
      roomCode: code,
      senderId,
      lastSeen: now,
    });
  }

  const freshNow = Date.now();
  const pendingForThisSender =
    rejectedAt === undefined && meta.pendingPromotion?.targetSenderId === senderId;
  const pendingForOtherSender =
    rejectedAt === undefined &&
    meta.pendingPromotion !== undefined &&
    meta.pendingPromotion.targetSenderId !== senderId &&
    isPendingPromotionActive(meta, freshNow);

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

  const initialBroadcastVersion =
    initialBroadcastState?.baseRoom !== undefined
      ? typeof initialBroadcastState.roomVersion === "number"
        ? initialBroadcastState.roomVersion
        : extractRoomVersion(initialBroadcastState.baseRoom.room)
      : undefined;
  const needsBroadcastFollowUp =
    !skipBroadcastRead &&
    (authSkipBroadcastRead ||
      (typeof meta.broadcastVersion === "number" &&
        Number.isFinite(meta.broadcastVersion) &&
        meta.broadcastVersion !== authMeta.broadcastVersion &&
        (initialBroadcastVersion === undefined ||
          meta.broadcastVersion > initialBroadcastVersion) &&
        meta.hasLegacySnapshots !== true));

  let maxInitialReactionSeq = 0;
  if (initialParsedReactions !== null && Array.isArray(initialParsedReactions.entries)) {
    for (const entry of initialParsedReactions.entries) {
      if (entry && typeof entry.seq === "number" && Number.isFinite(entry.seq)) {
        if (entry.seq > maxInitialReactionSeq) {
          maxInitialReactionSeq = entry.seq;
        }
      }
    }
  }
  const needsReactionsFollowUp =
    shouldReadReactions &&
    (!authShouldReadReactions ||
      (metaReactionSeq > authMetaReactionSeq && maxInitialReactionSeq < metaReactionSeq));

  const needsLegacySnapshot =
    !skipBroadcastRead &&
    !needsBroadcastFollowUp &&
    !initialBroadcastState?.baseRoom &&
    meta.hasLegacySnapshots === true;

  const [queueResult, broadcastState, parsedReactions] = await Promise.all([
    pollMessageQueue<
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
    }),
    needsBroadcastFollowUp
      ? storeGetObject<BroadcastState>(store, broadcastKey(code))
      : Promise.resolve(initialBroadcastState),
    needsReactionsFollowUp
      ? storeGetObject<ReactionBufferState>(store, reactionsKey(code))
      : Promise.resolve(initialParsedReactions),
  ]);

  const { messages } = queueResult;
  let senderEntry = queueResult.extraValue;
  if (
    needsBroadcastFollowUp &&
    !broadcastState?.baseRoom &&
    meta.hasLegacySnapshots === true &&
    senderEntry === null
  ) {
    senderEntry = await storeGetObject<RoomSnapshotEntry>(store, snapshotKey(code, senderId));
  }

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
