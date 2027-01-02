import { randomBytes } from "node:crypto";
import { isValidClientMessage } from "../clientMessage.js";
import { recordRelayCasRetry } from "../relayLogger.js";
import { getRoomEventBus } from "../roomEventBus.js";
import { isMemoryStore, memoryStoreIncrBySync } from "./memoryStore.js";
import {
  buildPresenceWriteOps,
  hasAtomicInboxQuota,
  loadRoomMeta,
  pruneExcessKeys,
  sleepCasJitter,
} from "./roomQueueOps.js";
import {
  buildMissingRoomResponse,
  readSharedIpLookupFailureRateLimit,
  recordIpLookupFailure,
} from "./roomTombstones.js";
import {
  bumpInProcessRoomQuotaEpoch,
  bumpInProcessSenderRateEpoch,
  decrementPendingCount,
  decrementSenderInboxPendingCount,
  setBoundedMapEntry,
  setSenderInboxPendingCount,
  withIpContentionLock,
  withRoomContentionLock,
} from "./runtimeLocks.js";
import {
  checkLocalIpLookupFailureRateLimit,
  consumeSharedRateLimit,
  createSortableMessageMeta,
  extractActiveRateLimitTimestamps,
  formatSortableMessageMeta,
  type RateLimitReservation,
  reserveRateLimitSlots,
} from "./runtimeRateLimits.js";
import {
  incrementClientSendPruneCounter,
  inProcessIpRateLimitLocks,
  inProcessRoomQuotaEpoch,
  inProcessSenderIndexEpoch,
  inProcessSenderRateEpoch,
  roomInboxPendingCounts,
  senderInboxPendingCounts,
} from "./runtimeState.js";
import { removeSenderSlot, reserveSenderSlot } from "./senderSlots.js";
import {
  type BlobGetObjectWithMetadataResult,
  type BlobStoreLike,
  type BlobWriteResult,
  buildCasWriteOptions,
  buildInboxQuotaFromKeys,
  CLIENT_REGISTER_RATE_WINDOW_MS,
  CLIENT_SEND_RATE_WINDOW_MS,
  type ClientTokenEntry,
  clientRegisterIpRateLimitKey,
  clientRegisterRoomIpRateLimitKey,
  clientSendRateLimitKey,
  clientTokenKey,
  clientTokenPrefix,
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
  MAX_CLIENT_REGISTER_PER_IP,
  MAX_CLIENT_REGISTER_PER_ROOM_IP,
  MAX_CLIENT_SEND_PER_WINDOW,
  MAX_INBOX_COUNT_ENTRIES,
  MAX_INBOX_PER_SENDER,
  MAX_INBOX_SIZE,
  parseInboxQuotaObject,
  type RateLimitBucket,
  type RoomActionContext,
  type RoomApiResult,
  type RoomInboxQuota,
  roomSeqKey,
  SEND_PRUNE_FALLBACK_INTERVAL,
  type SenderIndexEntry,
  senderInboxTag,
  senderIndexKey,
  serializedByteLength,
  storeGetObject,
  storeGetObjectWithMetadata,
  storeSetObject,
  tokensMatch,
} from "./types.js";

type ValidatedClientSendInput =
  | {
      ok: true;
      senderId: string;
      clientToken: unknown;
      payload: { type: string; [key: string]: unknown };
    }
  | { ok: false; response: RoomApiResult };

function validateClientSendPayload(body: Record<string, unknown>): ValidatedClientSendInput {
  const senderId = body["senderId"];
  const clientToken = body["clientToken"];
  const payload = body["payload"];

  if (!isSafeIdentifier(senderId)) {
    return { ok: false, response: jsonResponse({ ok: false, error: "INVALID_PAYLOAD" }, 400) };
  }

  const serializedPayload = JSON.stringify(payload);
  if (
    typeof serializedPayload === "string" &&
    serializedByteLength(serializedPayload) > MAX_CLIENT_PAYLOAD_BYTES
  ) {
    return { ok: false, response: jsonResponse({ ok: false, error: "PAYLOAD_TOO_LARGE" }, 413) };
  }

  if (!isValidClientMessage(payload)) {
    return { ok: false, response: jsonResponse({ ok: false, error: "INVALID_PAYLOAD" }, 400) };
  }

  return { ok: true, senderId, clientToken, payload };
}

function buildClientRegisterRateSpecs(code: string, clientIp: string) {
  return [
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
  ];
}

function mapRegisterReservationError(reservation: RateLimitReservation): RoomApiResult | null {
  if (reservation.status === "rate_limited") {
    return jsonResponse({ ok: false, error: "RATE_LIMITED" }, 429, {
      "Retry-After": String(reservation.retryAfterSeconds),
    });
  }
  if (reservation.status === "conflict") {
    return jsonResponse({ ok: false, error: "WRITE_CONFLICT" }, 409);
  }
  return null;
}

function mapSenderSlotReservationError(
  status: "reserved" | "room_full" | "conflict",
): RoomApiResult | null {
  if (status === "room_full") {
    return jsonResponse({ ok: false, error: "ROOM_FULL" }, 429);
  }
  if (status === "conflict") {
    return jsonResponse({ ok: false, error: "WRITE_CONFLICT" }, 409);
  }
  return null;
}

function buildRateLimitedSendResponse(activeSendTimestamps: number[], now: number): RoomApiResult {
  const oldest = activeSendTimestamps[0] ?? now;
  const retryAfterSeconds = Math.max(
    1,
    Math.ceil((oldest + CLIENT_SEND_RATE_WINDOW_MS - now) / 1000),
  );
  return jsonResponse({ ok: false, error: "RATE_LIMITED" }, 429, {
    "Retry-After": String(retryAfterSeconds),
  });
}

function maybeRunClientSendFallbackPrune(
  store: BlobStoreLike,
  code: string,
  quotaKey: string,
): Promise<void> | undefined {
  if (incrementClientSendPruneCounter() % SEND_PRUNE_FALLBACK_INTERVAL !== 0) {
    return undefined;
  }
  return pruneExcessKeys(store, inboxPrefix(code), MAX_INBOX_SIZE).then(({ prunedCount }) => {
    if (prunedCount > 0) {
      if (hasAtomicInboxQuota(store)) {
        return store.reconcileInboxQuota(code);
      }
      return withRoomContentionLock(store, code, async () => {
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
    return undefined;
  });
}

export async function handleClientSend(ctx: RoomActionContext): Promise<RoomApiResult> {
  const { store, isExternal, code, body, clientIp } = ctx;
  const validated = validateClientSendPayload(body);
  if (!validated.ok) return validated.response;
  const { senderId, clientToken, payload } = validated;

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
    const useAtomicQuota = hasAtomicInboxQuota(store);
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
      !useAtomicQuota
        ? storeGetObjectWithMetadata<RateLimitBucket>(store, sendRateKey)
        : Promise.resolve(null),
      !useAtomicQuota
        ? storeGetObjectWithMetadata<unknown>(store, quotaKey)
        : Promise.resolve(null),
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
            buildClientRegisterRateSpecs(code, clientIp),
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
      const registerError = mapRegisterReservationError(registerReservation);
      if (registerError) return registerError;

      const reservation = await reserveSenderSlot(
        store,
        code,
        senderId,
        now,
        likelyNewSender ? prefetchedSenderIndexEntry : undefined,
        likelyNewSender ? prefetchedClientList : undefined,
        likelyNewSender ? senderIndexEpochBeforePrefetch : undefined,
      );
      const slotError = mapSenderSlotReservationError(reservation.status);
      if (slotError) return slotError;
    }

    const senderTag = senderInboxTag(senderId);
    const canSpeculateWrite = payload.type !== "LEAVE";

    let id: string;
    let seq: number;
    let issuedToken: string | undefined;
    let committedQuota: RoomInboxQuota | null = null;

    if (useAtomicQuota) {
      const [sortableMeta, sendRateResult, quotaResult] = await Promise.all([
        createSortableMessageMeta(store, code, now, senderTag),
        consumeSharedRateLimit(
          store,
          sendRateKey,
          MAX_CLIENT_SEND_PER_WINDOW,
          CLIENT_SEND_RATE_WINDOW_MS,
          now,
        ),
        store.reserveInboxQuota(code, senderTag, MAX_INBOX_SIZE, MAX_INBOX_PER_SENDER),
      ]);
      id = sortableMeta.id;
      seq = sortableMeta.seq;

      if (sendRateResult.status !== "allowed") {
        if (quotaResult.status === "reserved") {
          await store.decrementInboxQuota(code, 1, { [senderTag]: 1 });
        }
        return sendRateResult.status === "rate_limited"
          ? jsonResponse({ ok: false, error: "RATE_LIMITED" }, 429, {
              "Retry-After": String(sendRateResult.retryAfterSeconds),
            })
          : jsonResponse({ ok: false, error: "WRITE_CONFLICT" }, 409);
      }

      if (quotaResult.status === "inbox_full") {
        return jsonResponse({ ok: false, error: "INBOX_FULL" }, 429);
      }
      if (quotaResult.status === "sender_quota_exceeded") {
        return jsonResponse({ ok: false, error: "INBOX_QUOTA_EXCEEDED" }, 429);
      }

      const entry: InboxMessage = { id, seq, senderId, payload, createdAt: now };
      const candidateToken = isNewSender ? randomBytes(32).toString("hex") : "";

      try {
        if (canSpeculateWrite) {
          const presenceOps = buildPresenceWriteOps(
            store,
            code,
            senderId,
            now,
            0,
            isNewSender ? null : existingTokenEntry,
            { preserveLastPolled: !isNewSender },
          );
          const tokenWritePromise = !isNewSender
            ? Promise.resolve<BlobWriteResult>({ modified: true })
            : storeSetObject<ClientTokenEntry>(
                store,
                tokenKey,
                { token: candidateToken, createdAt: now, lastPresenceAt: now },
                { onlyIfNew: true },
              );

          const [tokenResult] = await Promise.all([
            tokenWritePromise,
            storeSetObject(store, inboxItemKey(code, id), entry),
            ...presenceOps,
          ]);

          if (isNewSender) {
            if (tokenResult.modified) {
              issuedToken = candidateToken;
            } else {
              const racedEntry = await storeGetObject<ClientTokenEntry>(store, tokenKey);
              if (!racedEntry || !tokensMatch(clientToken, racedEntry.token)) {
                await recordIpLookupFailure(store, clientIp, Date.now());
                await Promise.all([
                  store.delete(inboxItemKey(code, id)),
                  store.decrementInboxQuota(code, 1, { [senderTag]: 1 }),
                ]);
                return jsonResponse({ ok: false, error: "FORBIDDEN" }, 403);
              }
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
        } else {
          await storeSetObject(store, inboxItemKey(code, id), entry);
        }
      } catch (err) {
        await store.decrementInboxQuota(code, 1, { [senderTag]: 1 }).catch(() => {
          // benign-catch: best-effort atomic quota rollback when write wave fails
        });
        throw err;
      }
    } else {
      const sortableMeta = isMemoryStore(store)
        ? formatSortableMessageMeta(memoryStoreIncrBySync(roomSeqKey(code), 1), now, senderTag)
        : await createSortableMessageMeta(store, code, now, senderTag);
      id = sortableMeta.id;
      seq = sortableMeta.seq;
      const entry: InboxMessage = {
        id,
        seq,
        senderId,
        payload,
        createdAt: now,
      };
      const candidateToken = isNewSender ? randomBytes(32).toString("hex") : "";

      let sendRateCommitted = false;
      let quotaCommitted = false;
      let tokenCommitted = !isNewSender;
      let presenceWritten = false;
      let currentSendRateEntry:
        | BlobGetObjectWithMetadataResult<RateLimitBucket>
        | null
        | undefined = prefetchedSendRateEntry;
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
              return {
                done: true,
                response: buildRateLimitedSendResponse(activeSendTimestamps, now),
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

    const prunePromise = maybeRunClientSendFallbackPrune(store, code, quotaKey);
    if (prunePromise) {
      await prunePromise;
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
