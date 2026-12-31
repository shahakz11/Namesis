import { randomBytes } from "node:crypto";
import { isValidClientMessage } from "../clientMessage.js";
import { hashRelayIdentifier, logRelayDiagnostic, recordRelayCasRetry } from "../relayLogger.js";
import { getRoomEventBus } from "../roomEventBus.js";
import {
  buildHostPromotionPayload,
  claimPendingHostPromotionWrite,
  findEligibleHumanGuests,
  isPendingPromotionActive,
  rotateRoomHostMeta,
} from "./hostFailover.js";
import {
  buildMissingRoomResponse,
  isMemoryStore,
  memoryStoreIncrBySync,
  readSharedIpLookupFailureRateLimit,
  recordIpLookupFailure,
} from "./memoryStore.js";
import {
  buildPresenceWriteOps,
  bumpInProcessRoomQuotaEpoch,
  bumpInProcessSenderRateEpoch,
  checkLocalIpLookupFailureRateLimit,
  clientPollRateBuckets,
  consumeRateLimit,
  consumeSharedRateLimit,
  createSortableMessageMeta,
  decrementPendingCount,
  decrementSenderInboxPendingCount,
  decrementSharedCounter,
  extractActiveRateLimitTimestamps,
  formatSortableMessageMeta,
  incrementClientSendPruneCounter,
  inProcessIpRateLimitLocks,
  inProcessRoomQuotaEpoch,
  inProcessSenderIndexEpoch,
  inProcessSenderRateEpoch,
  loadRoomMeta,
  loadRoomMetaWithEtag,
  pollMessageQueue,
  pruneExcessKeys,
  type RateLimitReservation,
  reserveRateLimitSlots,
  retryCasOperation,
  roomInboxPendingCounts,
  senderInboxPendingCounts,
  setBoundedMapEntry,
  setSenderInboxPendingCount,
  sleepCasJitter,
  withIpContentionLock,
  withRoomContentionLock,
} from "./runtimeState.js";
import { removeSenderSlot, reserveSenderSlot } from "./senderSlots.js";
import {
  type BlobGetObjectWithMetadataResult,
  type BlobWriteResult,
  type BroadcastState,
  broadcastKey,
  buildCasWriteOptions,
  buildInboxQuotaFromKeys,
  CLIENT_POLL_RATE_WINDOW_MS,
  CLIENT_REGISTER_RATE_WINDOW_MS,
  CLIENT_SEND_RATE_WINDOW_MS,
  type ClientTokenEntry,
  clientPollRateLimitKey,
  clientRegisterIpRateLimitKey,
  clientRegisterRoomIpRateLimitKey,
  clientSendRateLimitKey,
  clientTokenKey,
  clientTokenPrefix,
  extractAckIds,
  extractRoomVersion,
  getOwn,
  HOST_FAILOVER_GRACE_MS,
  type HostPromotionResponsePayload,
  hasAcceptedJoinAck,
  hasKickedMessage,
  hasUnauthorizedWithoutJoinAck,
  INVALIDATED_INBOX_QUOTA_OBJECT,
  INVALIDATED_INBOX_QUOTA_PAYLOAD,
  type InboxMessage,
  inboxItemKey,
  inboxPrefix,
  inboxQuotaKey,
  incrementInboxQuota,
  isNonEmptyString,
  isSafeIdentifier,
  jsonResponse,
  MAX_CAS_RETRIES,
  MAX_CLIENT_PAYLOAD_BYTES,
  MAX_CLIENT_POLL_PER_WINDOW,
  MAX_CLIENT_REGISTER_PER_IP,
  MAX_CLIENT_REGISTER_PER_ROOM_IP,
  MAX_CLIENT_SEND_PER_WINDOW,
  MAX_INBOX_COUNT_ENTRIES,
  MAX_INBOX_PER_SENDER,
  MAX_INBOX_SIZE,
  MAX_OUTBOX_PER_SENDER,
  type OutboxMessage,
  outboxItemKey,
  outboxPrefix,
  type PendingHostPromotion,
  PRESENCE_WRITE_THROTTLE_MS,
  parseInboxQuotaObject,
  projectRoomForPlayer,
  type RateLimitBucket,
  type ReactionBufferState,
  type RoomActionContext,
  type RoomApiResult,
  type RoomInboxQuota,
  type RoomSnapshotEntry,
  reactionsKey,
  roomOutboxCountKey,
  roomSeqKey,
  SEND_PRUNE_FALLBACK_INTERVAL,
  type SenderIndexEntry,
  senderInboxTag,
  senderIndexKey,
  senderOutboxCountKey,
  serializedByteLength,
  snapshotKey,
  storeGetObject,
  storeGetObjectWithMetadata,
  storeMdel,
  storeSetObject,
  tokensMatch,
} from "./types.js";

export async function handleClientSend(ctx: RoomActionContext): Promise<RoomApiResult> {
  const { store, isExternal, code, body, clientIp } = ctx;
  const senderId = body["senderId"];
  const clientToken = body["clientToken"];
  const payload = body["payload"];

  if (!isSafeIdentifier(senderId)) {
    return jsonResponse({ ok: false, error: "INVALID_PAYLOAD" }, 400);
  }

  const serializedPayload = JSON.stringify(payload);
  if (
    typeof serializedPayload === "string" &&
    serializedByteLength(serializedPayload) > MAX_CLIENT_PAYLOAD_BYTES
  ) {
    return jsonResponse({ ok: false, error: "PAYLOAD_TOO_LARGE" }, 413);
  }

  if (!isValidClientMessage(payload)) {
    return jsonResponse({ ok: false, error: "INVALID_PAYLOAD" }, 400);
  }

  const localIpLimit = checkLocalIpLookupFailureRateLimit(clientIp, Date.now());
  if (localIpLimit) return localIpLimit;

  const senderCountKey = `${code}:${senderId}`;
  let inboxSlotReserved = false;
  let inboxSlotCommitted = false;

  // Synchronously reserve an in-memory slot before any await to prevent single-instance races
  if (!isExternal) {
    setBoundedMapEntry(
      roomInboxPendingCounts,
      code,
      (roomInboxPendingCounts.get(code) ?? 0) + 1,
      MAX_INBOX_COUNT_ENTRIES,
    );
    setSenderInboxPendingCount(
      code,
      senderCountKey,
      (senderInboxPendingCounts.get(senderCountKey) ?? 0) + 1,
    );
    inboxSlotReserved = true;
  }

  try {
    const tokenKey = clientTokenKey(code, senderId);
    const sendRateKey = clientSendRateLimitKey(code, senderId);
    const quotaKey = inboxQuotaKey(code);
    const likelyNewSender = !isNonEmptyString(clientToken);
    const roomIpRateKey = likelyNewSender ? clientRegisterRoomIpRateLimitKey(code, clientIp) : null;
    const globalIpRateKey = likelyNewSender ? clientRegisterIpRateLimitKey(clientIp) : null;
    const senderIndexBlobKey = likelyNewSender ? senderIndexKey(code) : null;

    const quotaEpochBeforePrefetch = inProcessRoomQuotaEpoch.get(code) ?? 0;
    const sendRateEpochBeforePrefetch = inProcessSenderRateEpoch.get(senderCountKey) ?? 0;
    const senderIndexEpochBeforePrefetch = inProcessSenderIndexEpoch.get(code) ?? 0;

    // Wave 1 (lock-free): Load room meta, client token, durable send rate-limit bucket,
    // and room inbox quota (plus IP registration buckets and sender index when clientToken is absent)
    const [
      meta,
      existingTokenEntry,
      prefetchedSendRateEntry,
      prefetchedQuotaEntry,
      prefetchedRoomIpEntry,
      prefetchedGlobalIpEntry,
      prefetchedSenderIndexEntry,
      sharedIpLimit,
    ] = await Promise.all([
      loadRoomMeta(store, code),
      storeGetObject<ClientTokenEntry>(store, tokenKey),
      storeGetObjectWithMetadata<RateLimitBucket>(store, sendRateKey),
      storeGetObjectWithMetadata<unknown>(store, quotaKey),
      roomIpRateKey !== null
        ? storeGetObjectWithMetadata<RateLimitBucket>(store, roomIpRateKey)
        : Promise.resolve(null),
      globalIpRateKey !== null
        ? storeGetObjectWithMetadata<RateLimitBucket>(store, globalIpRateKey)
        : Promise.resolve(null),
      senderIndexBlobKey !== null
        ? storeGetObjectWithMetadata<SenderIndexEntry>(store, senderIndexBlobKey)
        : Promise.resolve(null),
      readSharedIpLookupFailureRateLimit(store, clientIp, Date.now()),
    ]);
    if (sharedIpLimit) {
      return sharedIpLimit;
    }
    if (!meta) {
      return buildMissingRoomResponse(store, code, clientIp, true);
    }

    const isNewSender = !existingTokenEntry || !isNonEmptyString(existingTokenEntry.token);

    if (isNewSender) {
      if (payload.type !== "JOIN" && payload.type !== "REJOIN") {
        await recordIpLookupFailure(store, clientIp, Date.now());
        return jsonResponse({ ok: false, error: "FORBIDDEN" }, 403);
      }
    } else if (!tokensMatch(clientToken, existingTokenEntry.token)) {
      await recordIpLookupFailure(store, clientIp, Date.now());
      return jsonResponse({ ok: false, error: "FORBIDDEN" }, 403);
    }

    const now = Date.now();
    if (isNewSender) {
      const hadIpLockBeforePrefetch =
        isMemoryStore(store) && inProcessIpRateLimitLocks.has(clientIp);
      const [registerReservation, prefetchedClientList] = await Promise.all([
        withIpContentionLock(store, clientIp, () =>
          reserveRateLimitSlots(
            store,
            [
              {
                key: clientRegisterRoomIpRateLimitKey(code, clientIp),
                maxRequests: MAX_CLIENT_REGISTER_PER_ROOM_IP,
                windowMs: CLIENT_REGISTER_RATE_WINDOW_MS,
              },
              {
                key: clientRegisterIpRateLimitKey(clientIp),
                maxRequests: MAX_CLIENT_REGISTER_PER_IP,
                windowMs: CLIENT_REGISTER_RATE_WINDOW_MS,
              },
            ],
            now,
            likelyNewSender && !hadIpLockBeforePrefetch
              ? [prefetchedRoomIpEntry, prefetchedGlobalIpEntry]
              : undefined,
          ),
        ),
        likelyNewSender && prefetchedSenderIndexEntry === null
          ? store.list({ prefix: clientTokenPrefix(code) })
          : Promise.resolve(null),
      ]);
      if (registerReservation.status === "rate_limited") {
        return jsonResponse({ ok: false, error: "RATE_LIMITED" }, 429, {
          "Retry-After": String(registerReservation.retryAfterSeconds),
        });
      }
      if (registerReservation.status === "conflict") {
        return jsonResponse({ ok: false, error: "WRITE_CONFLICT" }, 409);
      }

      const reservation = await reserveSenderSlot(
        store,
        code,
        senderId,
        now,
        likelyNewSender ? prefetchedSenderIndexEntry : undefined,
        likelyNewSender ? prefetchedClientList : undefined,
        likelyNewSender ? senderIndexEpochBeforePrefetch : undefined,
      );
      if (reservation.status === "room_full") {
        return jsonResponse({ ok: false, error: "ROOM_FULL" }, 429);
      }
      if (reservation.status === "conflict") {
        return jsonResponse({ ok: false, error: "WRITE_CONFLICT" }, 409);
      }
    }

    const senderTag = senderInboxTag(senderId);
    const { id, seq } = isMemoryStore(store)
      ? formatSortableMessageMeta(memoryStoreIncrBySync(roomSeqKey(code), 1), now, senderTag)
      : await createSortableMessageMeta(store, code, now, senderTag);
    const entry: InboxMessage = {
      id,
      seq,
      senderId,
      payload,
      createdAt: now,
    };
    const canSpeculateWrite = payload.type !== "LEAVE";
    const candidateToken = isNewSender ? randomBytes(32).toString("hex") : "";

    let sendRateCommitted = false;
    let quotaCommitted = false;
    let tokenCommitted = !isNewSender;
    let issuedToken: string | undefined;
    let presenceWritten = false;
    let committedQuota: RoomInboxQuota | null = null;
    let currentSendRateEntry: BlobGetObjectWithMetadataResult<RateLimitBucket> | null | undefined =
      prefetchedSendRateEntry;
    let currentQuotaEntry: BlobGetObjectWithMetadataResult<unknown> | null | undefined =
      prefetchedQuotaEntry;

    const recordCommitResults = (
      sendRateResult: BlobWriteResult,
      quotaResult: BlobWriteResult,
      nextQuota: RoomInboxQuota | null,
    ): void => {
      if (!sendRateCommitted && sendRateResult.modified) {
        sendRateCommitted = true;
        bumpInProcessSenderRateEpoch(senderCountKey);
      }
      if (!quotaCommitted && quotaResult.modified) {
        quotaCommitted = true;
        if (nextQuota !== null) {
          committedQuota = nextQuota;
        }
        bumpInProcessRoomQuotaEpoch(code);
      }
    };

    const rollbackCommittedWrites = async (): Promise<void> => {
      const rollbackOps: Promise<unknown>[] = [];
      if (quotaCommitted) {
        rollbackOps.push(
          storeSetObject(
            store,
            quotaKey,
            INVALIDATED_INBOX_QUOTA_OBJECT,
            undefined,
            INVALIDATED_INBOX_QUOTA_PAYLOAD,
          ).then(() => {
            bumpInProcessRoomQuotaEpoch(code);
          }),
        );
      }
      if (issuedToken !== undefined) {
        rollbackOps.push(store.delete(tokenKey));
      }
      if (rollbackOps.length > 0) {
        await Promise.all(rollbackOps);
      }
    };

    let earlyResponse: RoomApiResult | null = null;
    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
      const attemptOutcome = await withRoomContentionLock<
        { done: true; response?: RoomApiResult } | { done: false }
      >(store, code, async () => {
        const needReloadSendRate =
          !sendRateCommitted &&
          (attempt > 0 ||
            (inProcessSenderRateEpoch.get(senderCountKey) ?? 0) !== sendRateEpochBeforePrefetch);
        const needReloadQuota =
          !quotaCommitted &&
          (attempt > 0 || (inProcessRoomQuotaEpoch.get(code) ?? 0) !== quotaEpochBeforePrefetch);

        if (needReloadSendRate || needReloadQuota) {
          const [reloadedSendRate, reloadedQuota] = await Promise.all([
            needReloadSendRate
              ? storeGetObjectWithMetadata<RateLimitBucket>(store, sendRateKey)
              : Promise.resolve(currentSendRateEntry ?? null),
            needReloadQuota
              ? storeGetObjectWithMetadata<unknown>(store, quotaKey)
              : Promise.resolve(currentQuotaEntry ?? null),
          ]);
          if (needReloadSendRate) {
            currentSendRateEntry = reloadedSendRate;
          }
          if (needReloadQuota) {
            currentQuotaEntry = reloadedQuota;
          }
        }

        let activeSendTimestamps: number[] = [];
        if (!sendRateCommitted) {
          activeSendTimestamps = currentSendRateEntry
            ? extractActiveRateLimitTimestamps(
                currentSendRateEntry.data,
                now,
                CLIENT_SEND_RATE_WINDOW_MS,
              )
            : [];
          if (activeSendTimestamps.length >= MAX_CLIENT_SEND_PER_WINDOW) {
            await rollbackCommittedWrites();
            const oldest = activeSendTimestamps[0] ?? now;
            const retryAfterSeconds = Math.max(
              1,
              Math.ceil((oldest + CLIENT_SEND_RATE_WINDOW_MS - now) / 1000),
            );
            return {
              done: true,
              response: jsonResponse({ ok: false, error: "RATE_LIMITED" }, 429, {
                "Retry-After": String(retryAfterSeconds),
              }),
            };
          }
        }

        let nextQuota: RoomInboxQuota | null = null;
        if (!quotaCommitted) {
          let currentQuota: RoomInboxQuota;
          if (currentQuotaEntry === null || currentQuotaEntry === undefined) {
            // Brand-new room with no prior client_send yet; CAS with onlyIfNew will
            // detect any concurrent first write from another instance.
            currentQuota = {
              total: 0,
              bySenderTag: Object.create(null) as Record<string, number>,
            };
          } else {
            const parsedQuota = parseInboxQuotaObject(currentQuotaEntry.data);
            if (parsedQuota !== null) {
              currentQuota = parsedQuota;
            } else {
              const inboxList = await store.list({ prefix: inboxPrefix(code) });
              currentQuota = buildInboxQuotaFromKeys(code, inboxList.blobs);
            }
          }
          if (currentQuota.total >= MAX_INBOX_SIZE) {
            if (issuedToken !== undefined) {
              await store.delete(tokenKey);
            }
            return {
              done: true,
              response: jsonResponse({ ok: false, error: "INBOX_FULL" }, 429),
            };
          }
          if ((currentQuota.bySenderTag[senderTag] ?? 0) >= MAX_INBOX_PER_SENDER) {
            if (issuedToken !== undefined) {
              await store.delete(tokenKey);
            }
            return {
              done: true,
              response: jsonResponse({ ok: false, error: "INBOX_QUOTA_EXCEEDED" }, 429),
            };
          }
          nextQuota = incrementInboxQuota(currentQuota, senderTag);
        }

        const sendRateWritePromise = sendRateCommitted
          ? Promise.resolve<BlobWriteResult>({ modified: true })
          : storeSetObject<RateLimitBucket>(
              store,
              sendRateKey,
              { timestamps: [...activeSendTimestamps, now] },
              buildCasWriteOptions(currentSendRateEntry ?? null),
            );
        const quotaWritePromise =
          quotaCommitted || nextQuota === null
            ? Promise.resolve<BlobWriteResult>({ modified: true })
            : storeSetObject(
                store,
                quotaKey,
                nextQuota,
                buildCasWriteOptions(currentQuotaEntry ?? null),
              );

        if (canSpeculateWrite) {
          const presenceOps = presenceWritten
            ? []
            : buildPresenceWriteOps(
                store,
                code,
                senderId,
                now,
                0,
                isNewSender ? null : existingTokenEntry,
                { preserveLastPolled: !isNewSender },
              );
          presenceWritten = true;

          const tokenWritePromise = tokenCommitted
            ? Promise.resolve<BlobWriteResult>({ modified: true })
            : storeSetObject<ClientTokenEntry>(
                store,
                tokenKey,
                {
                  token: candidateToken,
                  createdAt: now,
                  lastPresenceAt: now,
                },
                { onlyIfNew: true },
              );

          const [sendRateResult, quotaResult, tokenResult] = await Promise.all([
            sendRateWritePromise,
            quotaWritePromise,
            tokenWritePromise,
            storeSetObject(store, inboxItemKey(code, id), entry),
            ...presenceOps,
          ]);

          recordCommitResults(sendRateResult, quotaResult, nextQuota);
          if (!tokenCommitted) {
            if (tokenResult.modified) {
              tokenCommitted = true;
              issuedToken = candidateToken;
            } else {
              const racedEntry = await storeGetObject<ClientTokenEntry>(store, tokenKey);
              if (!racedEntry || !tokensMatch(clientToken, racedEntry.token)) {
                await recordIpLookupFailure(store, clientIp, Date.now());
                await Promise.all([
                  store.delete(inboxItemKey(code, id)),
                  ...(quotaCommitted
                    ? [
                        storeSetObject(
                          store,
                          quotaKey,
                          INVALIDATED_INBOX_QUOTA_OBJECT,
                          undefined,
                          INVALIDATED_INBOX_QUOTA_PAYLOAD,
                        ).then(() => {
                          bumpInProcessRoomQuotaEpoch(code);
                        }),
                      ]
                    : []),
                ]);
                return {
                  done: true,
                  response: jsonResponse({ ok: false, error: "FORBIDDEN" }, 403),
                };
              }
              tokenCommitted = true;
              const racedPresenceOps = buildPresenceWriteOps(
                store,
                code,
                senderId,
                now,
                0,
                racedEntry,
                { preserveLastPolled: true },
              );
              if (racedPresenceOps.length > 0) {
                await Promise.all(racedPresenceOps);
              }
            }
          }

          if (sendRateCommitted && quotaCommitted && tokenCommitted) {
            return { done: true };
          }

          // Roll back speculative inbox item before retrying CAS
          await store.delete(inboxItemKey(code, id));
        } else {
          const [sendRateResult, quotaResult] = await Promise.all([
            sendRateWritePromise,
            quotaWritePromise,
          ]);

          recordCommitResults(sendRateResult, quotaResult, nextQuota);

          if (sendRateCommitted && quotaCommitted) {
            await storeSetObject(store, inboxItemKey(code, id), entry);
            return { done: true };
          }
        }

        if (attempt === MAX_CAS_RETRIES - 1) {
          await rollbackCommittedWrites();
          return {
            done: true,
            response: jsonResponse({ ok: false, error: "WRITE_CONFLICT" }, 409),
          };
        }

        return { done: false };
      });

      if (attemptOutcome.done) {
        earlyResponse = attemptOutcome.response ?? null;
        break;
      }

      recordRelayCasRetry();
      await sleepCasJitter();
    }

    if (earlyResponse !== null) {
      return earlyResponse;
    }

    if (!canSpeculateWrite) {
      await removeSenderSlot(store, code, senderId);
    }

    inboxSlotCommitted = true;
    const finalCommittedQuota = committedQuota as RoomInboxQuota | null;
    if (!isExternal && finalCommittedQuota !== null) {
      setBoundedMapEntry(
        roomInboxPendingCounts,
        code,
        finalCommittedQuota.total,
        MAX_INBOX_COUNT_ENTRIES,
      );
      setSenderInboxPendingCount(
        code,
        senderCountKey,
        finalCommittedQuota.bySenderTag[senderTag] ?? 0,
      );
    }

    if (incrementClientSendPruneCounter() % SEND_PRUNE_FALLBACK_INTERVAL === 0) {
      const { prunedCount } = await pruneExcessKeys(store, inboxPrefix(code), MAX_INBOX_SIZE);
      if (prunedCount > 0) {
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
    }

    getRoomEventBus().publish(code, {
      type: "inbox_message",
      roomCode: code,
      message: { id, seq, senderId, payload },
      presence: { [senderId]: now },
    });

    return jsonResponse(
      issuedToken !== undefined
        ? { ok: true, id, seq, clientToken: issuedToken }
        : { ok: true, id, seq },
    );
  } finally {
    if (inboxSlotReserved && !inboxSlotCommitted) {
      decrementPendingCount(roomInboxPendingCounts, code);
      decrementSenderInboxPendingCount(code, senderCountKey);
    }
  }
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
  let sharedPollRatePromise: Promise<RateLimitReservation> | null = null;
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
      return jsonResponse({ ok: false, error: "RATE_LIMITED" }, 429, {
        "Retry-After": String(retryAfterSeconds),
      });
    }
  } else if (shouldPrefetchPollRate) {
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
      return jsonResponse({ ok: false, error: "RATE_LIMITED" }, 429, {
        "Retry-After": String(retryAfterSeconds),
      });
    }
    sharedPollRatePromise = reserveRateLimitSlots(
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
    );
  } else {
    sharedPollRatePromise = consumeSharedRateLimit(
      store,
      pollRateBaseKey,
      MAX_CLIENT_POLL_PER_WINDOW,
      CLIENT_POLL_RATE_WINDOW_MS,
      now,
    );
  }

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

  let roomSync: RoomSnapshotEntry | null = null;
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
        }
      }
    }
  } else if (senderEntry !== null) {
    const storedVersion = extractRoomVersion(senderEntry.room);
    const isUpToDate =
      sinceVersion !== null && storedVersion !== undefined && sinceVersion >= storedVersion;

    if (!isUpToDate) {
      roomSync = senderEntry;
    }
  }

  const reactions: Array<{ id: string; seq: number; payload: unknown }> = [];
  let reactionSeq = afterReactionSeq;
  if (!shouldRevokeSender && expectedTokenEntry.rejectedAt === undefined) {
    reactionSeq = Math.max(afterReactionSeq, metaReactionSeq);
    if (shouldReadReactions && parsedReactions !== null) {
      if (Array.isArray(parsedReactions.entries)) {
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
    }
  }

  let hostPromotion: HostPromotionResponsePayload | null = null;
  let hostMigrating = pendingForOtherSender;

  if (!shouldRevokeSender && expectedTokenEntry.rejectedAt === undefined) {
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
    } else if (hostGraceExpired && broadcastState?.baseRoom) {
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

        if (electionOutcome.kind === "promoted") {
          hostPromotion = buildHostPromotionPayload(electionOutcome.promotion, broadcastState);
          hostMigrating = false;
          logRelayDiagnostic(
            "server.room.host_failover",
            electionOutcome.reason === "pending_promotion_claimed"
              ? "Pending host promotion claimed"
              : "Automatic host failover rotated room host",
            {
              level: "info",
              action: "client_poll",
              roomHash: hashRelayIdentifier("room", code),
              hostEpoch: electionOutcome.promotion.hostEpoch,
              reason: electionOutcome.reason,
              casRetries: requestContext.casRetries,
            },
          );
        } else if (electionOutcome.kind === "migrating") {
          hostMigrating = true;
          if (electionOutcome.rotatedHostEpoch !== undefined) {
            logRelayDiagnostic(
              "server.room.host_failover",
              "Automatic host failover rotated room host",
              {
                level: "info",
                action: "client_poll",
                roomHash: hashRelayIdentifier("room", code),
                hostEpoch: electionOutcome.rotatedHostEpoch,
                reason: "auto_failover_rotated",
                casRetries: requestContext.casRetries,
              },
            );
          }
        } else if (electionOutcome.kind === "cas_exhausted") {
          logRelayDiagnostic(
            "server.room.host_failover",
            "Automatic host failover exhausted CAS retries",
            {
              level: "warn",
              action: "client_poll",
              roomHash: hashRelayIdentifier("room", code),
              failureStage: "auto_host_failover",
              reason: "cas_exhausted",
              casRetries: requestContext.casRetries,
            },
          );
        }
      }
    }
  }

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
