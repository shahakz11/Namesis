import { randomBytes } from "node:crypto";
import { isReservedLocalPlayerId } from "../../shared/clientPrimitives.js";
import { loadRoomMetaWithEtag, runWithCasRetry } from "./roomQueueOps.js";
import { buildMissingRoomResponse, recordIpLookupFailure } from "./roomTombstones.js";
import {
  type BlobStoreLike,
  type BroadcastState,
  type ClientTokenEntry,
  clientTokenKey,
  extractAckIds,
  getOwn,
  HOST_LAST_SEEN_WRITE_THROTTLE_MS,
  type HostPromotionResponsePayload,
  inboxItemKey,
  inboxPrefix,
  isNonEmptyString,
  isPlainObject,
  isSafeIdentifier,
  jsonResponse,
  MAX_INBOX_SIZE,
  MAX_PREVIOUS_HOST_TOKENS,
  META_TTL_REFRESH_MS,
  metaKey,
  PENDING_PROMOTION_CLAIM_GRACE_MS,
  type PendingHostPromotion,
  type RoomApiResult,
  type RoomMeta,
  STALE_SENDER_IDLE_TTL_MS,
  storeMdel,
  storeMgetObjects,
  storeSetObject,
  tokensMatch,
} from "./types.js";

export function isSupersededHostToken(hostToken: unknown, meta: RoomMeta): boolean {
  if (!isNonEmptyString(hostToken) || !Array.isArray(meta.previousHostTokens)) {
    return false;
  }
  for (const prev of meta.previousHostTokens) {
    if (tokensMatch(hostToken, prev)) {
      return true;
    }
  }
  return false;
}

export function buildSupersededHostResponse(meta: RoomMeta): RoomApiResult {
  return jsonResponse(
    {
      ok: false,
      error: "HOST_SUPERSEDED",
      hostEpoch:
        typeof meta.hostEpoch === "number" && Number.isFinite(meta.hostEpoch) ? meta.hostEpoch : 1,
    },
    403,
  );
}

function appendPreviousHostToken(
  previousTokens: readonly string[] | undefined,
  oldToken: string,
): string[] {
  const next = Array.isArray(previousTokens)
    ? previousTokens.filter((tok) => isNonEmptyString(tok) && tok !== oldToken)
    : [];
  next.push(oldToken);
  if (next.length > MAX_PREVIOUS_HOST_TOKENS) {
    return next.slice(next.length - MAX_PREVIOUS_HOST_TOKENS);
  }
  return next;
}

function generateRotatedHostToken(): string {
  return randomBytes(32).toString("hex");
}

function generateDemotedReconnectToken(): string {
  return randomBytes(32).toString("hex");
}

function resolveDemotedPlayerId(
  currentMeta: RoomMeta,
  broadcastState: BroadcastState | null | undefined,
  targetPlayerId: string,
): string {
  const roomObj = isPlainObject(broadcastState?.baseRoom?.room)
    ? broadcastState.baseRoom.room
    : null;
  const playersMap = roomObj && isPlainObject(roomObj["players"]) ? roomObj["players"] : null;
  const spectatorsMap =
    roomObj && isPlainObject(roomObj["spectators"]) ? roomObj["spectators"] : null;

  let candidate = isSafeIdentifier(currentMeta.hostPlayerId) ? currentMeta.hostPlayerId : undefined;
  if (!candidate && playersMap) {
    for (const [pid, rawPlayer] of Object.entries(playersMap)) {
      if (isSafeIdentifier(pid) && isPlainObject(rawPlayer) && rawPlayer["isHost"] === true) {
        candidate = pid;
        break;
      }
    }
  }

  if (candidate && !isReservedLocalPlayerId(candidate) && candidate !== targetPlayerId) {
    return candidate;
  }

  const occupiedIds = new Set<string>([targetPlayerId]);
  if (playersMap) {
    for (const pid of Object.keys(playersMap)) occupiedIds.add(pid);
  }
  if (spectatorsMap) {
    for (const sid of Object.keys(spectatorsMap)) occupiedIds.add(sid);
  }
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const generated = `p_${randomBytes(6).toString("hex")}`;
    if (!occupiedIds.has(generated)) {
      return generated;
    }
  }
  return `p_${randomBytes(12).toString("hex")}`;
}

export function extractDemotionCredential(
  promotion: PendingHostPromotion,
): { demotedPlayerId: string; demotedReconnectToken: string } | Record<string, never> {
  if (
    isNonEmptyString(promotion.demotedPlayerId) &&
    isNonEmptyString(promotion.demotedReconnectToken)
  ) {
    return {
      demotedPlayerId: promotion.demotedPlayerId,
      demotedReconnectToken: promotion.demotedReconnectToken,
    };
  }
  return {};
}

export function shouldTouchHostLastSeen(meta: RoomMeta, now: number): boolean {
  const lastSeen =
    typeof meta.hostLastSeen === "number" && Number.isFinite(meta.hostLastSeen)
      ? meta.hostLastSeen
      : meta.updatedAt;
  return now - lastSeen >= HOST_LAST_SEEN_WRITE_THROTTLE_MS;
}

export function buildTouchedHostMeta(meta: RoomMeta, now: number): RoomMeta {
  const nextUpdatedAt = now - meta.updatedAt > META_TTL_REFRESH_MS ? now : meta.updatedAt;
  return {
    ...meta,
    updatedAt: nextUpdatedAt,
    hostLastSeen: now,
  };
}

interface EligibleHostCandidate {
  senderId: string;
  playerId: string;
  priority: 0 | 1; // 0 = connected human player, 1 = connected human spectator
  createdAt: number;
}

export async function findEligibleHumanGuests(
  store: BlobStoreLike,
  code: string,
  broadcastState: BroadcastState | null,
  meta: RoomMeta,
  now: number,
  options?: { pollingSenderId?: string; requirePolled?: boolean },
): Promise<EligibleHostCandidate[]> {
  if (
    !broadcastState?.baseRoom ||
    !isPlainObject(broadcastState.baseRoom.room) ||
    !isPlainObject(broadcastState.senderToPlayer)
  ) {
    return [];
  }

  const roomObj = broadcastState.baseRoom.room;
  const playersMap = isPlainObject(roomObj["players"]) ? roomObj["players"] : null;
  const spectatorsMap = isPlainObject(roomObj["spectators"]) ? roomObj["spectators"] : null;

  const boundEntries: Array<{ senderId: string; playerId: string }> = [];
  for (const [senderId, playerId] of Object.entries(broadcastState.senderToPlayer)) {
    if (!isSafeIdentifier(senderId) || !isSafeIdentifier(playerId)) continue;
    if (meta.hostSenderId && senderId === meta.hostSenderId) continue;
    if (meta.hostPlayerId && playerId === meta.hostPlayerId) continue;
    boundEntries.push({ senderId, playerId });
  }
  if (boundEntries.length === 0) {
    return [];
  }

  const tokenEntries = await storeMgetObjects<ClientTokenEntry>(
    store,
    boundEntries.map(({ senderId }) => clientTokenKey(code, senderId)),
  );

  const candidates: EligibleHostCandidate[] = [];
  for (let i = 0; i < boundEntries.length; i += 1) {
    const entry = boundEntries[i];
    const tokenEntry = tokenEntries[i];
    if (!entry || !tokenEntry || !isNonEmptyString(tokenEntry.token)) continue;
    if (tokenEntry.rejectedAt !== undefined) continue;

    const isCurrentPoller = options?.pollingSenderId === entry.senderId;
    if (!isCurrentPoller) {
      if (options?.requirePolled) {
        if (
          typeof tokenEntry.lastPolledAt !== "number" ||
          !Number.isFinite(tokenEntry.lastPolledAt) ||
          now - tokenEntry.lastPolledAt > STALE_SENDER_IDLE_TTL_MS
        ) {
          continue;
        }
      } else {
        const lastActivity = Math.max(
          typeof tokenEntry.lastPolledAt === "number" && Number.isFinite(tokenEntry.lastPolledAt)
            ? tokenEntry.lastPolledAt
            : 0,
          typeof tokenEntry.lastPresenceAt === "number" &&
            Number.isFinite(tokenEntry.lastPresenceAt)
            ? tokenEntry.lastPresenceAt
            : 0,
          typeof tokenEntry.createdAt === "number" && Number.isFinite(tokenEntry.createdAt)
            ? tokenEntry.createdAt
            : 0,
        );
        if (lastActivity === 0 || now - lastActivity > STALE_SENDER_IDLE_TTL_MS) {
          continue;
        }
      }
    }

    const playerRaw = playersMap ? getOwn(playersMap, entry.playerId) : undefined;
    if (isPlainObject(playerRaw)) {
      if (playerRaw["isBot"] === true || playerRaw["isHost"] === true) continue;
      if (playerRaw["connected"] === false) continue;
      candidates.push({
        senderId: entry.senderId,
        playerId: entry.playerId,
        priority: 0,
        createdAt:
          typeof tokenEntry.createdAt === "number" && Number.isFinite(tokenEntry.createdAt)
            ? tokenEntry.createdAt
            : now,
      });
      continue;
    }

    const spectatorRaw = spectatorsMap ? getOwn(spectatorsMap, entry.playerId) : undefined;
    if (isPlainObject(spectatorRaw)) {
      if (spectatorRaw["connected"] === false) continue;
      candidates.push({
        senderId: entry.senderId,
        playerId: entry.playerId,
        priority: 1,
        createdAt:
          typeof tokenEntry.createdAt === "number" && Number.isFinite(tokenEntry.createdAt)
            ? tokenEntry.createdAt
            : now,
      });
    }
  }

  candidates.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    return a.senderId.localeCompare(b.senderId);
  });

  return candidates;
}

export function isPendingPromotionActive(meta: RoomMeta, now: number): boolean {
  const pending = meta.pendingPromotion;
  if (!pending) return false;
  return now - pending.createdAt < PENDING_PROMOTION_CLAIM_GRACE_MS;
}

export function buildHostPromotionPayload(
  promotion: PendingHostPromotion,
  broadcastState: BroadcastState,
): HostPromotionResponsePayload {
  return {
    hostToken: promotion.hostToken,
    hostEpoch: promotion.hostEpoch,
    promotedPlayerId: promotion.targetPlayerId,
    baseRoom: broadcastState.baseRoom,
    playerSubmissions: broadcastState.playerSubmissions ?? {},
    senderToPlayer: broadcastState.senderToPlayer ?? {},
    ...extractDemotionCredential(promotion),
  };
}

type HostRoomAuthResult =
  { ok: true; meta: RoomMeta; etag?: string } | { ok: false; response: RoomApiResult };

export async function loadAuthorizedHostRoom(
  store: BlobStoreLike,
  code: string,
  hostToken: unknown,
  clientIp: string,
  missingResponse?: () => RoomApiResult,
): Promise<HostRoomAuthResult> {
  const loaded = await loadRoomMetaWithEtag(store, code);
  if (!loaded) {
    if (missingResponse) {
      return {
        ok: false,
        response: missingResponse(),
      };
    }
    return {
      ok: false,
      response: await buildMissingRoomResponse(store, code, clientIp, true),
    };
  }
  if (!tokensMatch(hostToken, loaded.meta.hostToken)) {
    if (isSupersededHostToken(hostToken, loaded.meta)) {
      return {
        ok: false,
        response: buildSupersededHostResponse(loaded.meta),
      };
    }
    await recordIpLookupFailure(store, clientIp, Date.now());
    return {
      ok: false,
      response: jsonResponse({ ok: false, error: "FORBIDDEN" }, 403),
    };
  }
  return { ok: true, meta: loaded.meta, etag: loaded.etag };
}

interface AuthorizedHostRoomMetaCasOptions {
  store: BlobStoreLike;
  code: string;
  hostToken: unknown;
  clientIp: string;
  prefetched?: { meta: RoomMeta; etag?: string };
  checkSuperseded: boolean;
  recordFailureOnReload: boolean;
  onMissingMeta?: () => RoomApiResult;
}

export function runAuthorizedHostMetaCas(
  options: AuthorizedHostRoomMetaCasOptions,
  operation: (
    currentMeta: RoomMeta,
    currentEtag: string | undefined,
  ) => Promise<{ committed: true; response: RoomApiResult } | { committed: false }>,
): Promise<RoomApiResult> {
  const {
    store,
    code,
    hostToken,
    clientIp,
    checkSuperseded,
    recordFailureOnReload,
    onMissingMeta,
  } = options;
  let prefetchedMeta = options.prefetched;

  return runWithCasRetry(async () => {
    let currentMeta: RoomMeta;
    let currentEtag: string | undefined;
    if (prefetchedMeta !== undefined) {
      currentMeta = prefetchedMeta.meta;
      currentEtag = prefetchedMeta.etag;
      prefetchedMeta = undefined;
    } else {
      const reloaded = await loadRoomMetaWithEtag(store, code);
      if (!reloaded) {
        if (onMissingMeta) {
          return {
            committed: true,
            response: onMissingMeta(),
          };
        }
        return {
          committed: true,
          response: await buildMissingRoomResponse(store, code, clientIp, recordFailureOnReload),
        };
      }
      if (!tokensMatch(hostToken, reloaded.meta.hostToken)) {
        if (checkSuperseded && isSupersededHostToken(hostToken, reloaded.meta)) {
          return {
            committed: true,
            response: buildSupersededHostResponse(reloaded.meta),
          };
        }
        if (recordFailureOnReload) {
          await recordIpLookupFailure(store, clientIp, Date.now());
        }
        return {
          committed: true,
          response: jsonResponse({ ok: false, error: "FORBIDDEN" }, 403),
        };
      }
      currentMeta = reloaded.meta;
      currentEtag = reloaded.etag;
    }

    return operation(currentMeta, currentEtag);
  });
}

interface RotateRoomHostMetaOptions {
  store: BlobStoreLike;
  code: string;
  currentMeta: RoomMeta;
  currentEtag: string | undefined;
  target: { senderId: string; playerId: string };
  now: number;
  setHostLeaveRequestedAt?: boolean;
  omitPendingPromotion?: boolean;
  rawAckIds?: unknown;
  issueDemotionCredential?: boolean;
  broadcastState?: BroadcastState | null;
}

async function deleteAckedInboxKeys(
  store: BlobStoreLike,
  code: string,
  rawAckIds: unknown,
): Promise<void> {
  const ackIds = extractAckIds(rawAckIds, MAX_INBOX_SIZE);
  if (ackIds.length === 0) return;
  const ackKeySet = new Set(ackIds.map((id) => inboxItemKey(code, id)));
  const inboxList = await store.list({ prefix: inboxPrefix(code) });
  const keysToDelete = inboxList.blobs.map((blob) => blob.key).filter((key) => ackKeySet.has(key));
  if (keysToDelete.length > 0) {
    await storeMdel(store, keysToDelete);
  }
}

interface RotateRoomHostMetaResult {
  modified: boolean;
  nextEpoch: number;
  promotion: PendingHostPromotion;
}

export async function rotateRoomHostMeta(
  options: RotateRoomHostMetaOptions,
): Promise<RotateRoomHostMetaResult> {
  const {
    store,
    code,
    currentMeta,
    currentEtag,
    target,
    now,
    setHostLeaveRequestedAt = false,
    omitPendingPromotion = false,
    rawAckIds,
    issueDemotionCredential = false,
    broadcastState = null,
  } = options;
  const newHostToken = generateRotatedHostToken();
  const nextEpoch =
    (typeof currentMeta.hostEpoch === "number" && Number.isFinite(currentMeta.hostEpoch)
      ? currentMeta.hostEpoch
      : 1) + 1;
  const demotionCredential = issueDemotionCredential
    ? {
        demotedPlayerId: resolveDemotedPlayerId(currentMeta, broadcastState, target.playerId),
        demotedReconnectToken: generateDemotedReconnectToken(),
      }
    : {};
  const promotion: PendingHostPromotion = {
    targetSenderId: target.senderId,
    targetPlayerId: target.playerId,
    hostToken: newHostToken,
    hostEpoch: nextEpoch,
    createdAt: now,
    ...demotionCredential,
  };
  const nextMeta: RoomMeta = {
    ...currentMeta,
    hostToken: newHostToken,
    hostEpoch: nextEpoch,
    hostLastSeen: now,
    updatedAt: now,
    hostSenderId: target.senderId,
    hostPlayerId: target.playerId,
    previousHostTokens: appendPreviousHostToken(
      currentMeta.previousHostTokens,
      currentMeta.hostToken,
    ),
    ...(setHostLeaveRequestedAt ? { hostLeaveRequestedAt: now } : {}),
    ...(omitPendingPromotion ? {} : { pendingPromotion: promotion }),
  };
  if (!setHostLeaveRequestedAt) {
    delete nextMeta.hostLeaveRequestedAt;
  }
  if (omitPendingPromotion) {
    delete nextMeta.pendingPromotion;
  }

  const writeResult = await storeSetObject(
    store,
    metaKey(code),
    nextMeta,
    currentEtag !== undefined ? { onlyIfMatch: currentEtag } : undefined,
  );
  if (writeResult.modified && rawAckIds !== undefined) {
    await deleteAckedInboxKeys(store, code, rawAckIds);
  }
  return {
    modified: writeResult.modified,
    nextEpoch,
    promotion,
  };
}

export async function claimPendingHostPromotionWrite(
  store: BlobStoreLike,
  code: string,
  currentMeta: RoomMeta,
  currentEtag: string | undefined,
  now: number,
): Promise<boolean> {
  const nextMeta: RoomMeta = {
    ...currentMeta,
    hostLastSeen: now,
    updatedAt: now,
  };
  delete nextMeta.pendingPromotion;
  delete nextMeta.hostLeaveRequestedAt;
  const writeResult = await storeSetObject(
    store,
    metaKey(code),
    nextMeta,
    currentEtag !== undefined ? { onlyIfMatch: currentEtag } : undefined,
  );
  return writeResult.modified;
}
