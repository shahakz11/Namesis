import {
  type ActiveRelayRequestContext,
  hashRelayIdentifier,
  logRelayDiagnostic,
} from "../relayLogger.js";
import { getRoomEventBus } from "../roomEventBus.js";
import {
  buildHostPromotionPayload,
  claimPendingHostPromotionWrite,
  findEligibleHumanGuests,
  isPendingPromotionActive,
  rotateRoomHostMeta,
} from "./hostFailover.js";
import { isMemoryStore } from "./memoryStore.js";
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
import {
  checkLocalIpLookupFailureRateLimit,
  consumeRateLimit,
  consumeSharedRateLimit,
  decrementSharedCounter,
  extractActiveRateLimitTimestamps,
  type RateLimitReservation,
  reserveRateLimitSlots,
} from "./runtimeRateLimits.js";
import { clientPollRateBuckets } from "./runtimeState.js";
import { removeSenderSlot } from "./senderSlots.js";
import {
  type BlobGetObjectWithMetadataResult,
  type BlobStoreLike,
  type BroadcastState,
  broadcastKey,
  CLIENT_POLL_RATE_WINDOW_MS,
  type ClientTokenEntry,
  clientPollRateLimitKey,
  clientTokenKey,
  extractAckIds,
  extractRoomVersion,
  getOwn,
  HOST_FAILOVER_GRACE_MS,
  type HostPromotionResponsePayload,
  hasAcceptedJoinAck,
  hasKickedMessage,
  hasUnauthorizedWithoutJoinAck,
  isNonEmptyString,
  isSafeIdentifier,
  jsonResponse,
  MAX_CLIENT_POLL_PER_WINDOW,
  MAX_OUTBOX_PER_SENDER,
  type OutboxMessage,
  outboxItemKey,
  outboxPrefix,
  type PendingHostPromotion,
  PRESENCE_WRITE_THROTTLE_MS,
  projectRoomForPlayer,
  type RateLimitBucket,
  type ReactionBufferState,
  type RoomActionContext,
  type RoomApiResult,
  type RoomMeta,
  type RoomSnapshotEntry,
  reactionsKey,
  roomOutboxCountKey,
  senderOutboxCountKey,
  snapshotKey,
  storeGetObject,
  storeGetObjectWithMetadata,
  storeMdel,
  tokensMatch,
} from "./types.js";

function prepareClientPollRateLimit(params: {
  store: BlobStoreLike;
  code: string;
  senderId: string;
  pollRateBaseKey: string;
  shouldPrefetchPollRate: boolean;
  prefetchedPollRateEntry: BlobGetObjectWithMetadataResult<RateLimitBucket> | null;
  now: number;
}): {
  earlyResponse: RoomApiResult | null;
  sharedPollRatePromise: Promise<RateLimitReservation> | null;
} {
  const {
    store,
    code,
    senderId,
    pollRateBaseKey,
    shouldPrefetchPollRate,
    prefetchedPollRateEntry,
    now,
  } = params;

  if (isMemoryStore(store)) {
    const pollRateKey = `${code}:${senderId}`;
    if (
      !consumeRateLimit(
        clientPollRateBuckets,
        pollRateKey,
        MAX_CLIENT_POLL_PER_WINDOW,
        CLIENT_POLL_RATE_WINDOW_MS,
        now,
        "client_poll_rate_limit",
      )
    ) {
      const oldest = clientPollRateBuckets.get(pollRateKey)?.[0] ?? now;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((oldest + CLIENT_POLL_RATE_WINDOW_MS - now) / 1000),
      );
      return {
        earlyResponse: jsonResponse({ ok: false, error: "RATE_LIMITED" }, 429, {
          "Retry-After": String(retryAfterSeconds),
        }),
        sharedPollRatePromise: null,
      };
    }
    return { earlyResponse: null, sharedPollRatePromise: null };
  }

  if (shouldPrefetchPollRate) {
    const activePollTimestamps = prefetchedPollRateEntry
      ? extractActiveRateLimitTimestamps(
          prefetchedPollRateEntry.data,
          now,
          CLIENT_POLL_RATE_WINDOW_MS,
        )
      : [];
    if (activePollTimestamps.length >= MAX_CLIENT_POLL_PER_WINDOW) {
      const oldest = activePollTimestamps[0] ?? now;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((oldest + CLIENT_POLL_RATE_WINDOW_MS - now) / 1000),
      );
      return {
        earlyResponse: jsonResponse({ ok: false, error: "RATE_LIMITED" }, 429, {
          "Retry-After": String(retryAfterSeconds),
        }),
        sharedPollRatePromise: null,
      };
    }
    return {
      earlyResponse: null,
      sharedPollRatePromise: reserveRateLimitSlots(
        store,
        [
          {
            key: pollRateBaseKey,
            maxRequests: MAX_CLIENT_POLL_PER_WINDOW,
            windowMs: CLIENT_POLL_RATE_WINDOW_MS,
          },
        ],
        now,
        [prefetchedPollRateEntry],
      ),
    };
  }

  return {
    earlyResponse: null,
    sharedPollRatePromise: consumeSharedRateLimit(
      store,
      pollRateBaseKey,
      MAX_CLIENT_POLL_PER_WINDOW,
      CLIENT_POLL_RATE_WINDOW_MS,
      now,
    ),
  };
}

function projectClientRoomSync(
  broadcastState: BroadcastState | null,
  senderEntry: RoomSnapshotEntry | null,
  senderId: string,
  sinceVersion: number | null,
): RoomSnapshotEntry | null {
  if (broadcastState?.baseRoom) {
    const boundPlayerId = broadcastState.senderToPlayer
      ? getOwn(broadcastState.senderToPlayer, senderId)
      : undefined;
    if (!boundPlayerId) return null;

    const storedVersion =
      typeof broadcastState.roomVersion === "number"
        ? broadcastState.roomVersion
        : extractRoomVersion(broadcastState.baseRoom.room);

    const isUpToDate =
      sinceVersion !== null && storedVersion !== undefined && sinceVersion >= storedVersion;
    if (isUpToDate) return null;

    const projected = projectRoomForPlayer(
      broadcastState.baseRoom.room,
      broadcastState.playerSubmissions,
      boundPlayerId,
    );
    if (!projected) return null;
    return {
      room: projected,
      serverNow: broadcastState.baseRoom.serverNow,
    };
  }

  if (senderEntry !== null) {
    const storedVersion = extractRoomVersion(senderEntry.room);
    const isUpToDate =
      sinceVersion !== null && storedVersion !== undefined && sinceVersion >= storedVersion;
    if (!isUpToDate) {
      return senderEntry;
    }
  }
  return null;
}

function collectClientReactions(params: {
  shouldRevokeSender: boolean;
  expectedTokenEntry: ClientTokenEntry;
  afterReactionSeq: number;
  metaReactionSeq: number;
  shouldReadReactions: boolean;
  parsedReactions: ReactionBufferState | null;
}): {
  reactions: Array<{ id: string; seq: number; payload: unknown }>;
  reactionSeq: number;
} {
  const {
    shouldRevokeSender,
    expectedTokenEntry,
    afterReactionSeq,
    metaReactionSeq,
    shouldReadReactions,
    parsedReactions,
  } = params;
  const reactions: Array<{ id: string; seq: number; payload: unknown }> = [];
  let reactionSeq = afterReactionSeq;

  if (shouldRevokeSender || expectedTokenEntry.rejectedAt !== undefined) {
    return { reactions, reactionSeq };
  }

  reactionSeq = Math.max(afterReactionSeq, metaReactionSeq);
  if (shouldReadReactions && parsedReactions !== null && Array.isArray(parsedReactions.entries)) {
    const senderCreatedAt =
      typeof expectedTokenEntry.createdAt === "number" &&
      Number.isFinite(expectedTokenEntry.createdAt)
        ? expectedTokenEntry.createdAt
        : 0;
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

  return { reactions, reactionSeq };
}

async function coordinateClientHostFailover(params: {
  store: BlobStoreLike;
  code: string;
  senderId: string;
  meta: RoomMeta;
  broadcastState: BroadcastState | null;
  now: number;
  pendingForThisSender: boolean;
  pendingForOtherSender: boolean;
  hostGraceExpired: boolean;
  requestContext: ActiveRelayRequestContext;
}): Promise<{ hostPromotion: HostPromotionResponsePayload | null; hostMigrating: boolean }> {
  const {
    store,
    code,
    senderId,
    meta,
    broadcastState,
    now,
    pendingForThisSender,
    pendingForOtherSender,
    hostGraceExpired,
    requestContext,
  } = params;
  let hostPromotion: HostPromotionResponsePayload | null = null;
  let hostMigrating = pendingForOtherSender;

  if (pendingForThisSender && broadcastState?.baseRoom) {
    let claimCasExhausted = false;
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
      () => {
        claimCasExhausted = true;
        return null;
      },
    );
    if (claimed) {
      hostPromotion = buildHostPromotionPayload(claimed, broadcastState);
      hostMigrating = false;
      logRelayDiagnostic("server.room.host_failover", "Pending host promotion claimed", {
        level: "info",
        action: "client_poll",
        roomHash: hashRelayIdentifier("room", code),
        hostEpoch: claimed.hostEpoch,
        reason: "pending_promotion_claimed",
        casRetries: requestContext.casRetries,
      });
    } else if (claimCasExhausted) {
      logRelayDiagnostic(
        "server.room.host_failover",
        "Pending host promotion claim exhausted CAS retries",
        {
          level: "warn",
          action: "client_poll",
          roomHash: hashRelayIdentifier("room", code),
          failureStage: "pending_promotion_claim",
          reason: "cas_exhausted",
          casRetries: requestContext.casRetries,
        },
      );
    }
    return { hostPromotion, hostMigrating };
  }

  if (hostGraceExpired && broadcastState?.baseRoom) {
    const eligible = await findEligibleHumanGuests(store, code, broadcastState, meta, now, {
      pollingSenderId: senderId,
    });
    const elected = eligible[0];
    if (elected) {
      const electionOutcome = await retryCasOperation<
        | {
            kind: "promoted";
            promotion: PendingHostPromotion;
            reason: "pending_promotion_claimed" | "auto_failover_self_promoted";
          }
        | {
            kind: "migrating";
            rotatedHostEpoch?: number;
          }
        | { kind: "none" }
        | { kind: "cas_exhausted" }
      >(
        async () => {
          const reloaded = await loadRoomMetaWithEtag(store, code);
          if (!reloaded) {
            return { done: true, value: { kind: "none" } };
          }
          const checkNow = Date.now();
          if (reloaded.meta.pendingPromotion?.targetSenderId === senderId) {
            const promotionToClaim = reloaded.meta.pendingPromotion;
            const modified = await claimPendingHostPromotionWrite(
              store,
              code,
              reloaded.meta,
              reloaded.etag,
              checkNow,
            );
            if (!modified) return { done: false };
            return {
              done: true,
              value: {
                kind: "promoted",
                promotion: promotionToClaim,
                reason: "pending_promotion_claimed",
              },
            };
          }
          if (isPendingPromotionActive(reloaded.meta, checkNow)) {
            return { done: true, value: { kind: "migrating" } };
          }
          const latestHostSeen =
            typeof reloaded.meta.hostLastSeen === "number" &&
            Number.isFinite(reloaded.meta.hostLastSeen)
              ? reloaded.meta.hostLastSeen
              : reloaded.meta.updatedAt;
          if (
            reloaded.meta.hostLeaveRequestedAt === undefined &&
            checkNow - latestHostSeen < HOST_FAILOVER_GRACE_MS
          ) {
            return { done: true, value: { kind: "none" } };
          }

          const isSelfElected = elected.senderId === senderId;
          const rotation = await rotateRoomHostMeta({
            store,
            code,
            currentMeta: reloaded.meta,
            currentEtag: reloaded.etag,
            target: elected,
            now: checkNow,
            omitPendingPromotion: isSelfElected,
          });
          if (!rotation.modified) {
            return { done: false };
          }
          getRoomEventBus().publish(code, {
            type: "host_handoff",
            roomCode: code,
            targetSenderId: elected.senderId,
            targetPlayerId: elected.playerId,
            hostEpoch: rotation.nextEpoch,
            reason: "auto_failover",
          });
          return {
            done: true,
            value: isSelfElected
              ? {
                  kind: "promoted",
                  promotion: rotation.promotion,
                  reason: "auto_failover_self_promoted",
                }
              : { kind: "migrating", rotatedHostEpoch: rotation.nextEpoch },
          };
        },
        () => ({ kind: "cas_exhausted" }),
      );

      const rotatedMsg = "Automatic host failover rotated room host";
      const logFailover = (
        msg: string,
        level: "info" | "warn",
        reason: string,
        extra: Record<string, unknown>,
      ): void => {
        logRelayDiagnostic("server.room.host_failover", msg, {
          level,
          action: "client_poll",
          roomHash: hashRelayIdentifier("room", code),
          reason,
          casRetries: requestContext.casRetries,
          ...extra,
        });
      };
      if (electionOutcome.kind === "promoted") {
        hostPromotion = buildHostPromotionPayload(electionOutcome.promotion, broadcastState);
        hostMigrating = false;
        const msg =
          electionOutcome.reason === "pending_promotion_claimed"
            ? "Pending host promotion claimed"
            : rotatedMsg;
        logFailover(msg, "info", electionOutcome.reason, {
          hostEpoch: electionOutcome.promotion.hostEpoch,
        });
      } else if (electionOutcome.kind === "migrating") {
        hostMigrating = true;
        if (electionOutcome.rotatedHostEpoch !== undefined) {
          logFailover(rotatedMsg, "info", "auto_failover_rotated", {
            hostEpoch: electionOutcome.rotatedHostEpoch,
          });
        }
      } else if (electionOutcome.kind === "cas_exhausted") {
        logFailover("Automatic host failover exhausted CAS retries", "warn", "cas_exhausted", {
          failureStage: "auto_host_failover",
        });
      }
    }
  }

  return { hostPromotion, hostMigrating };
}

export async function handleClientPoll(ctx: RoomActionContext): Promise<RoomApiResult> {
  const { store, code, body, clientIp, requestContext } = ctx;
  const senderId = body["senderId"];
  const clientToken = body["clientToken"];
  const afterSeq =
    typeof body["afterSeq"] === "number" && Number.isFinite(body["afterSeq"])
      ? body["afterSeq"]
      : 0;
  const afterReactionSeq =
    typeof body["afterReactionSeq"] === "number" &&
    Number.isFinite(body["afterReactionSeq"]) &&
    body["afterReactionSeq"] >= 0
      ? body["afterReactionSeq"]
      : 0;
  const ackIds = extractAckIds(body["ackIds"], MAX_OUTBOX_PER_SENDER);
  const sinceVersion =
    typeof body["sinceVersion"] === "number" && Number.isFinite(body["sinceVersion"])
      ? body["sinceVersion"]
      : null;

  if (!isSafeIdentifier(senderId)) {
    return jsonResponse({ ok: false, error: "INVALID_SENDER" }, 400);
  }

  const localIpLimit = checkLocalIpLookupFailureRateLimit(clientIp, Date.now());
  if (localIpLimit) return localIpLimit;

  const pollRateBaseKey = clientPollRateLimitKey(code, senderId);
  const shouldPrefetchPollRate = !isMemoryStore(store) && typeof store.incrBy !== "function";
  const [loadedMeta, expectedTokenEntry, sharedIpLimit, prefetchedPollRateEntry] =
    await Promise.all([
      loadRoomMetaWithEtag(store, code),
      storeGetObject<ClientTokenEntry>(store, clientTokenKey(code, senderId)),
      readSharedIpLookupFailureRateLimit(store, clientIp, Date.now()),
      shouldPrefetchPollRate
        ? storeGetObjectWithMetadata<RateLimitBucket>(store, pollRateBaseKey)
        : Promise.resolve(null),
    ]);
  if (sharedIpLimit) return sharedIpLimit;
  const meta = loadedMeta?.meta ?? null;
  if (!meta) {
    return buildMissingRoomResponse(store, code, clientIp, true);
  }

  if (
    !expectedTokenEntry ||
    !isNonEmptyString(expectedTokenEntry.token) ||
    !tokensMatch(clientToken, expectedTokenEntry.token)
  ) {
    await recordIpLookupFailure(store, clientIp, Date.now());
    return jsonResponse({ ok: false, error: "FORBIDDEN" }, 403);
  }

  const now = Date.now();
  const { earlyResponse, sharedPollRatePromise } = prepareClientPollRateLimit({
    store,
    code,
    senderId,
    pollRateBaseKey,
    shouldPrefetchPollRate,
    prefetchedPollRateEntry,
    now,
  });
  if (earlyResponse) return earlyResponse;

  const ackKeySet = new Set(ackIds.map((id) => outboxItemKey(code, senderId, id)));
  const presenceOps =
    expectedTokenEntry.rejectedAt !== undefined
      ? []
      : buildPresenceWriteOps(
          store,
          code,
          senderId,
          now,
          PRESENCE_WRITE_THROTTLE_MS,
          expectedTokenEntry,
          { isPoll: true },
        );

  const hostLastSeen =
    typeof meta.hostLastSeen === "number" && Number.isFinite(meta.hostLastSeen)
      ? meta.hostLastSeen
      : meta.updatedAt;
  const pendingForThisSender =
    expectedTokenEntry.rejectedAt === undefined &&
    meta.pendingPromotion?.targetSenderId === senderId;
  const pendingForOtherSender =
    expectedTokenEntry.rejectedAt === undefined &&
    meta.pendingPromotion !== undefined &&
    meta.pendingPromotion.targetSenderId !== senderId &&
    isPendingPromotionActive(meta, now);
  const hostGraceExpired =
    expectedTokenEntry.rejectedAt === undefined &&
    !pendingForOtherSender &&
    !pendingForThisSender &&
    (meta.hostLeaveRequestedAt !== undefined || now - hostLastSeen >= HOST_FAILOVER_GRACE_MS);

  const skipBroadcastRead =
    !pendingForThisSender &&
    !hostGraceExpired &&
    sinceVersion !== null &&
    typeof meta.broadcastVersion === "number" &&
    Number.isFinite(meta.broadcastVersion) &&
    sinceVersion >= meta.broadcastVersion &&
    meta.hasLegacySnapshots !== true;

  const metaReactionSeq =
    typeof meta.reactionSeq === "number" && Number.isFinite(meta.reactionSeq)
      ? meta.reactionSeq
      : 0;
  const shouldReadReactions =
    metaReactionSeq > afterReactionSeq && expectedTokenEntry.rejectedAt === undefined;

  const [outboxList, broadcastState, parsedReactions, pollRateResult] = await Promise.all([
    store.list({ prefix: outboxPrefix(code, senderId) }),
    skipBroadcastRead
      ? Promise.resolve(null)
      : storeGetObject<BroadcastState>(store, broadcastKey(code)),
    shouldReadReactions
      ? storeGetObject<ReactionBufferState>(store, reactionsKey(code))
      : Promise.resolve(null),
    sharedPollRatePromise ?? Promise.resolve<RateLimitReservation>({ status: "allowed" }),
    ...presenceOps,
  ]);
  if (pollRateResult.status === "rate_limited") {
    return jsonResponse({ ok: false, error: "RATE_LIMITED" }, 429, {
      "Retry-After": String(pollRateResult.retryAfterSeconds),
    });
  }
  if (pollRateResult.status === "conflict") {
    return jsonResponse({ ok: false, error: "WRITE_CONFLICT" }, 409);
  }
  if (presenceOps.length > 0) {
    getRoomEventBus().publish(code, {
      type: "presence",
      roomCode: code,
      senderId,
      lastSeen: now,
    });
  }

  const needsLegacySnapshot =
    !skipBroadcastRead && !broadcastState?.baseRoom && meta.hasLegacySnapshots === true;

  const {
    messages,
    keysToDelete,
    extraValue: senderEntry,
  } = await pollMessageQueue<
    OutboxMessage,
    { id: string; seq: number; payload: unknown },
    RoomSnapshotEntry
  >({
    store,
    blobs: outboxList.blobs,
    ackKeySet,
    maxQueueSize: MAX_OUTBOX_PER_SENDER,
    ackCount: ackIds.length,
    afterSeq,
    extraFetchKey: needsLegacySnapshot ? snapshotKey(code, senderId) : undefined,
    parseAndProject: (parsed) => ({
      id: parsed.id,
      seq: parsed.seq,
      payload: parsed.payload,
    }),
  });

  const shouldRevokeSender =
    hasKickedMessage(messages) ||
    hasUnauthorizedWithoutJoinAck(messages) ||
    (expectedTokenEntry.rejectedAt !== undefined && !hasAcceptedJoinAck(messages));

  if (shouldRevokeSender) {
    await removeSenderSlot(store, code, senderId);
  } else if (keysToDelete.length > 0) {
    await Promise.all([
      storeMdel(store, keysToDelete),
      ...(!isMemoryStore(store)
        ? [
            decrementSharedCounter(
              store,
              senderOutboxCountKey(code, senderId),
              keysToDelete.length,
            ),
            decrementSharedCounter(store, roomOutboxCountKey(code), keysToDelete.length),
          ]
        : []),
    ]);
  }

  const roomSync = projectClientRoomSync(broadcastState, senderEntry, senderId, sinceVersion);
  const { reactions, reactionSeq } = collectClientReactions({
    shouldRevokeSender,
    expectedTokenEntry,
    afterReactionSeq,
    metaReactionSeq,
    shouldReadReactions,
    parsedReactions,
  });

  const { hostPromotion, hostMigrating } =
    !shouldRevokeSender && expectedTokenEntry.rejectedAt === undefined
      ? await coordinateClientHostFailover({
          store,
          code,
          senderId,
          meta,
          broadcastState,
          now,
          pendingForThisSender,
          pendingForOtherSender,
          hostGraceExpired,
          requestContext,
        })
      : { hostPromotion: null, hostMigrating: pendingForOtherSender };

  return jsonResponse({
    ok: true,
    messages,
    roomSync,
    reactions,
    reactionSeq,
    ...(hostPromotion ? { hostPromotion } : {}),
    ...(hostMigrating ? { hostMigrating: true } : {}),
  });
}
