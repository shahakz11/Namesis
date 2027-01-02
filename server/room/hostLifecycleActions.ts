import { getRoomEventBus } from "../roomEventBus.js";
import {
  buildSupersededHostResponse,
  extractDemotionCredential,
  findEligibleHumanGuests,
  isSupersededHostToken,
  loadAuthorizedHostRoom,
  rotateRoomHostMeta,
  runAuthorizedHostMetaCas,
} from "./hostFailover.js";
import { isMemoryStore } from "./memoryStore.js";
import { deleteRoomKeys, loadRoomMetaWithEtag, runWithCasRetry } from "./roomQueueOps.js";
import {
  checkIpLookupFailureRateLimit,
  clearClosedRoomTombstone,
  recordIpLookupFailure,
  writeClosedRoomTombstone,
} from "./roomTombstones.js";
import {
  checkLocalIpLookupFailureRateLimit,
  reserveHostOpenRateLimitSlot,
} from "./runtimeRateLimits.js";
import {
  type BlobWriteResult,
  type BroadcastState,
  broadcastKey,
  CapacityExceededError,
  isNonEmptyString,
  isSafeIdentifier,
  jsonResponse,
  metaKey,
  type RoomActionContext,
  type RoomApiResult,
  type RoomMeta,
  resolveRoomHostEpoch,
  storeGetObject,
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
        rawAckIds: body["ackIds"],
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
        rawAckIds: body["ackIds"],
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
