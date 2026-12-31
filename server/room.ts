import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { extractClientIp, extractClientIpFromHeaders } from "./clientIp.js";
import { isValidClientMessage, isValidReactionBurstPayload } from "./clientMessage.js";
import {
  type ActiveRelayRequestContext,
  getActiveRelayRequestContext,
  hashRelayIdentifier,
  logRelayDiagnostic,
  logRelayRequest,
  type RelayHandoffOutcome,
  type RelayStoreMode,
  recordRelayCasRetry,
  recordRelayErrorCode,
  resolveRequestId,
  runWithRelayRequestContext,
} from "./relayLogger.js";
import { getRoomEventBus, type RoomBroadcastEvent } from "./roomEventBus.js";

export interface RoomRequestContext {
  ip?: string;
  requestId?: string;
}

export interface RoomApiResult {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown> | null;
}

const KNOWN_RELAY_ACTIONS: ReadonlySet<string> = new Set([
  "host_open",
  "host_poll",
  "host_send",
  "host_broadcast",
  "host_broadcast_reaction",
  "host_transfer",
  "host_leave",
  "host_close",
  "client_send",
  "client_poll",
]);
export const HOST_FAILOVER_GRACE_MS = 15_000; // 15 seconds before automatic failover
const HOST_LAST_SEEN_WRITE_THROTTLE_MS = 3_000; // 3 seconds
const PENDING_PROMOTION_CLAIM_GRACE_MS = 10_000; // 10 seconds before re-electing unclaimed promotion
const MAX_PREVIOUS_HOST_TOKENS = 8;
const ROOM_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const IDLE_ROOM_TTL_MS = 15 * 60 * 1000; // 15 minutes for rooms with zero joined clients
export const CLOSED_ROOM_TOMBSTONE_TTL_MS = 90_000; // 90 seconds for explicit host_close tombstones
const META_TTL_REFRESH_MS = 60_000; // 1 minute
const PRESENCE_WRITE_THROTTLE_MS = 3_000; // 3 seconds
export const MAX_INBOX_SIZE = 200;
export const MAX_INBOX_PER_SENDER = 10;
export const MAX_OUTBOX_PER_SENDER = 50;
export const MAX_OUTBOX_PER_ROOM = 400;
const MAX_REACTIONS_PER_ROOM = 50;
const MAX_STANDARD_REQUEST_BYTES = 16 * 1024; // 16 KB
const MAX_BROADCAST_REQUEST_BYTES = 256 * 1024; // 256 KB
const MAX_CLIENT_PAYLOAD_BYTES = 1024; // 1 KB
const MAX_HOST_SEND_PAYLOAD_BYTES = 16 * 1024; // 16 KB
const MAX_BROADCAST_STATE_BYTES = 256 * 1024; // 256 KB
const BROADCAST_STATE_SERIALIZE_SAFETY_MARGIN_BYTES = 512;
export const CLIENT_SEND_RATE_WINDOW_MS = 10_000; // 10 seconds
export const MAX_CLIENT_SEND_PER_WINDOW = 20;
export const CLIENT_POLL_RATE_WINDOW_MS = 10_000; // 10 seconds
export const MAX_CLIENT_POLL_PER_WINDOW = 30;
export const HOST_SEND_RATE_WINDOW_MS = 10_000; // 10 seconds
export const MAX_HOST_SEND_PER_WINDOW = 120;
export const IP_LOOKUP_FAILURE_RATE_WINDOW_MS = 60_000; // 1 minute
export const MAX_IP_LOOKUP_FAILURES_PER_WINDOW = 30;
export const CLIENT_REGISTER_RATE_WINDOW_MS = 60_000; // 1 minute
export const MAX_CLIENT_REGISTER_PER_ROOM_IP = 12;
export const MAX_CLIENT_REGISTER_PER_IP = 24;
export const STALE_SENDER_IDLE_TTL_MS = 75_000; // 75 seconds
export const UNPOLLED_SENDER_GRACE_MS = 15_000; // 15 seconds
const MAX_RATE_LIMIT_BUCKETS = 1_000;
const RATE_LIMIT_MAP_EVICT_BATCH = Math.max(1, Math.floor(MAX_RATE_LIMIT_BUCKETS * 0.1));
const RATE_LIMIT_SWEEP_MIN_INTERVAL_MS = 1_000;
const MAX_PRESENCE_CACHE_ENTRIES = 2_000;
const MAX_INBOX_COUNT_ENTRIES = 2_000;
const SEND_PRUNE_FALLBACK_INTERVAL = 50;
const MAX_CAS_RETRIES = 5;
const MAX_SENDER_SLOT_CAS_RETRIES = 8;
const SENDER_SLOT_RESERVATION_GRACE_MS = 5_000;
const CAS_RETRY_MIN_JITTER_MS = 5;
const CAS_RETRY_MAX_JITTER_MS = 20;
const HOST_OPEN_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
export const HOST_OPEN_RATE_LIMIT_MAX = 10;
export const DEFAULT_MAX_MEMORY_ROOMS = 250;
const MAX_MEMORY_RATE_LIMIT_KEYS = 2000;
const MEMORY_RATE_LIMIT_EVICT_BATCH = Math.max(1, Math.floor(MAX_MEMORY_RATE_LIMIT_KEYS * 0.1));
const MAX_MEMORY_CLOSED_TOMBSTONES = 1_000;
const MEMORY_CLOSED_TOMBSTONE_EVICT_BATCH = Math.max(
  1,
  Math.floor(MAX_MEMORY_CLOSED_TOMBSTONES * 0.1),
);
const MEMORY_SWEEP_MIN_INTERVAL_MS = 1_000;
export const DIAGNOSTIC_WARN_COOLDOWN_MS = 60_000;
const ROOM_KEY_PREFIX = "room:";
const CLOSED_ROOM_KEY_PREFIX = "closed:";
const RATE_LIMIT_GLOBAL_PREFIX = "ratelimit:";
const RATE_LIMIT_KEY_PREFIX = "ratelimit:host_open:";
const CLIENT_REGISTER_IP_RATE_LIMIT_KEY_PREFIX = "ratelimit:client_register:";
export const MAX_SENDERS_PER_ROOM = 40;
const RECLAIM_BATCH_SIZE = 10;
export const MAX_REQUEST_BODY_BYTES = MAX_BROADCAST_REQUEST_BYTES; // 256 KiB

interface PendingHostPromotion {
  targetSenderId: string;
  targetPlayerId: string;
  hostToken: string;
  hostEpoch: number;
  createdAt: number;
}

interface HostPromotionResponsePayload {
  hostToken: string;
  hostEpoch: number;
  promotedPlayerId: string;
  baseRoom: RoomSnapshotEntry;
  playerSubmissions: Record<string, unknown>;
  senderToPlayer: Record<string, string>;
}

interface RoomMeta {
  hostToken: string;
  createdAt: number;
  updatedAt: number;
  hostEpoch?: number;
  hostLastSeen?: number;
  hostSenderId?: string;
  hostPlayerId?: string;
  hostLeaveRequestedAt?: number;
  pendingPromotion?: PendingHostPromotion;
  previousHostTokens?: string[];
  hasLegacySnapshots?: boolean;
  broadcastVersion?: number;
  reactionSeq?: number;
}

interface ReactionBufferEntry {
  id: string;
  seq: number;
  payload: unknown;
  createdAt: number;
}

interface ReactionBufferState {
  seq: number;
  entries: ReactionBufferEntry[];
}

interface InboxMessage {
  id: string;
  seq: number;
  senderId: string;
  payload: unknown;
  createdAt: number;
}

interface OutboxMessage {
  id: string;
  seq: number;
  payload: unknown;
  createdAt: number;
}

interface RoomSnapshotEntry {
  room: unknown;
  serverNow: number;
}

interface PresenceEntry {
  senderId: string;
  lastSeen: number;
  lastPolledAt?: number;
}

interface BroadcastState {
  baseRoom: RoomSnapshotEntry;
  playerSubmissions: Record<string, unknown>;
  senderToPlayer: Record<string, string>;
  roomVersion?: number;
}

interface ClientTokenEntry {
  token: string;
  createdAt?: number;
  lastPresenceAt?: number;
  lastPolledAt?: number;
  rejectedAt?: number;
}

interface SenderIndexEntry {
  senders: Record<string, number>;
}

interface ClosedRoomTombstone {
  closedAt: number;
}

interface CachedPresenceState {
  lastSeen: number;
  lastPolledAt?: number;
}

export interface BlobGetWithMetadataResult {
  data: string;
  etag?: string;
}

interface BlobGetObjectWithMetadataResult<T = unknown> {
  data: T | null;
  etag?: string;
}

export interface BlobSetOptions {
  onlyIfNew?: boolean;
  onlyIfMatch?: string;
}

export interface BlobWriteResult {
  modified: boolean;
}

export interface BlobListResult {
  blobs: Array<{ key: string }>;
}

export interface BlobStoreLike {
  readonly storeType?: RelayStoreMode;
  get(key: string): Promise<string | null>;
  getWithMetadata(key: string): Promise<BlobGetWithMetadataResult | null>;
  set(key: string, value: string, options?: BlobSetOptions): Promise<BlobWriteResult>;
  getObject?<T = unknown>(key: string): Promise<T | null>;
  getObjectWithMetadata?<T = unknown>(
    key: string,
  ): Promise<BlobGetObjectWithMetadataResult<T> | null>;
  setObject?<T = unknown>(
    key: string,
    value: T,
    options?: BlobSetOptions,
  ): Promise<BlobWriteResult>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string }): Promise<BlobListResult>;
  checkHealth?(): Promise<boolean>;
}

interface MemoryBlobEntry {
  value?: string;
  objectValue?: unknown;
  hasObjectValue: boolean;
  etag: string;
  updatedAt?: number;
  expiresAt?: number;
}

interface RateLimitBucket {
  timestamps: number[];
}

interface RoomInboxQuota {
  total: number;
  bySenderTag: Record<string, number>;
}

const INVALIDATED_INBOX_QUOTA_OBJECT: Readonly<{ invalidated: true }> = Object.freeze({
  invalidated: true,
});
const INVALIDATED_INBOX_QUOTA_PAYLOAD = JSON.stringify(INVALIDATED_INBOX_QUOTA_OBJECT);

class CapacityExceededError extends Error {
  constructor() {
    super("CAPACITY_EXCEEDED");
    this.name = "CapacityExceededError";
  }
}

interface RoomKeyIndex {
  allKeys: Set<string>;
  inboxKeys: Set<string>;
  presenceKeys: Set<string>;
  clientKeys: Set<string>;
  snapshotKeys: Set<string>;
  outboxKeys: Set<string>;
  outboxBySender: Map<string, Set<string>>;
}

// Primary in-memory room store for the single-instance relay server
const memoryStoreMap = new Map<string, MemoryBlobEntry>();
const roomKeyIndexes = new Map<string, RoomKeyIndex>();
const roomMetaCodes = new Set<string>();
const rateLimitKeys = new Set<string>();
const closedRoomKeys = new Set<string>();
let memoryEtagCounter = 0;
let maxMemoryRooms = DEFAULT_MAX_MEMORY_ROOMS;
let memoryStoreSetCount = 0;
let lastRoomMetaSweepAt = -Infinity;
let lastRateLimitKeySweepAt = -Infinity;
let lastClosedTombstoneSweepAt = -Infinity;
let storeOverrideForTests: BlobStoreLike | null = null;

let sortableCounter = 0;
let lastGeneratedSeq = 0;

const clientPollRateBuckets = new Map<string, number[]>();
const hostSendRateBuckets = new Map<string, number[]>();
const ipLookupFailureRateBuckets = new Map<string, number[]>();
const rateLimitMapLastSweepAt = new Map<Map<string, number[]>, number>();
const senderPresenceCache = new Map<string, CachedPresenceState>();
const roomInboxPendingCounts = new Map<string, number>();
const senderInboxPendingCounts = new Map<string, number>();
const roomSenderInboxCountKeys = new Map<string, Set<string>>();
const roomOutboxPendingCounts = new Map<string, number>();
const senderOutboxPendingCounts = new Map<string, number>();
const inProcessRoomLocks = new Map<string, Promise<void>>();
const inProcessIpRateLimitLocks = new Map<string, Promise<void>>();
const inProcessRoomQuotaEpoch = new Map<string, number>();
const inProcessSenderRateEpoch = new Map<string, number>();
const inProcessSenderIndexEpoch = new Map<string, number>();
let inProcessEpochSeq = 0;
let clientSendPruneCounter = 0;

function nextMemoryEtag(): string {
  memoryEtagCounter += 1;
  return `"mem-${memoryEtagCounter}"`;
}

const ROOM_META_SUFFIX = ":meta";
const ROOM_INBOX_SEGMENT = "inbox:";
const ROOM_PRESENCE_SEGMENT = "presence:";
const ROOM_CLIENT_SEGMENT = "client:";
const ROOM_SNAPSHOT_SEGMENT = "snapshot:";
const ROOM_OUTBOX_SEGMENT = "outbox:";

function createRoomKeyIndex(): RoomKeyIndex {
  return {
    allKeys: new Set<string>(),
    inboxKeys: new Set<string>(),
    presenceKeys: new Set<string>(),
    clientKeys: new Set<string>(),
    snapshotKeys: new Set<string>(),
    outboxKeys: new Set<string>(),
    outboxBySender: new Map<string, Set<string>>(),
  };
}

function indexMemoryKey(key: string): void {
  if (key.startsWith(RATE_LIMIT_GLOBAL_PREFIX)) {
    rateLimitKeys.add(key);
    return;
  }
  if (key.startsWith(CLOSED_ROOM_KEY_PREFIX)) {
    closedRoomKeys.add(key);
    return;
  }
  if (!key.startsWith(ROOM_KEY_PREFIX)) {
    return;
  }
  const codeEnd = key.indexOf(":", ROOM_KEY_PREFIX.length);
  if (codeEnd <= ROOM_KEY_PREFIX.length) {
    return;
  }
  const code = key.slice(ROOM_KEY_PREFIX.length, codeEnd);
  const rest = key.slice(codeEnd + 1);
  let roomIndex = roomKeyIndexes.get(code);
  if (!roomIndex) {
    roomIndex = createRoomKeyIndex();
    roomKeyIndexes.set(code, roomIndex);
  }
  roomIndex.allKeys.add(key);
  if (rest === "meta") {
    roomMetaCodes.add(code);
  } else if (rest.startsWith(ROOM_INBOX_SEGMENT)) {
    roomIndex.inboxKeys.add(key);
  } else if (rest.startsWith(ROOM_PRESENCE_SEGMENT)) {
    roomIndex.presenceKeys.add(key);
  } else if (rest.startsWith(ROOM_CLIENT_SEGMENT)) {
    roomIndex.clientKeys.add(key);
  } else if (rest.startsWith(ROOM_SNAPSHOT_SEGMENT)) {
    roomIndex.snapshotKeys.add(key);
  } else if (rest.startsWith(ROOM_OUTBOX_SEGMENT)) {
    const senderEnd = rest.indexOf(":", ROOM_OUTBOX_SEGMENT.length);
    const bucketKey =
      senderEnd > ROOM_OUTBOX_SEGMENT.length
        ? rest.slice(ROOM_OUTBOX_SEGMENT.length, senderEnd)
        : "";
    roomIndex.outboxKeys.add(key);
    let senderKeys = roomIndex.outboxBySender.get(bucketKey);
    if (!senderKeys) {
      senderKeys = new Set<string>();
      roomIndex.outboxBySender.set(bucketKey, senderKeys);
    }
    senderKeys.add(key);
  }
}

function unindexMemoryKey(key: string): void {
  if (key.startsWith(RATE_LIMIT_GLOBAL_PREFIX)) {
    rateLimitKeys.delete(key);
    return;
  }
  if (key.startsWith(CLOSED_ROOM_KEY_PREFIX)) {
    closedRoomKeys.delete(key);
    return;
  }
  if (!key.startsWith(ROOM_KEY_PREFIX)) {
    return;
  }
  const codeEnd = key.indexOf(":", ROOM_KEY_PREFIX.length);
  if (codeEnd <= ROOM_KEY_PREFIX.length) {
    return;
  }
  const code = key.slice(ROOM_KEY_PREFIX.length, codeEnd);
  const rest = key.slice(codeEnd + 1);
  const roomIndex = roomKeyIndexes.get(code);
  if (!roomIndex) {
    if (rest === "meta") {
      roomMetaCodes.delete(code);
    }
    return;
  }
  roomIndex.allKeys.delete(key);
  if (rest === "meta") {
    roomMetaCodes.delete(code);
  } else if (rest.startsWith(ROOM_INBOX_SEGMENT)) {
    roomIndex.inboxKeys.delete(key);
  } else if (rest.startsWith(ROOM_PRESENCE_SEGMENT)) {
    roomIndex.presenceKeys.delete(key);
  } else if (rest.startsWith(ROOM_CLIENT_SEGMENT)) {
    roomIndex.clientKeys.delete(key);
  } else if (rest.startsWith(ROOM_SNAPSHOT_SEGMENT)) {
    roomIndex.snapshotKeys.delete(key);
  } else if (rest.startsWith(ROOM_OUTBOX_SEGMENT)) {
    roomIndex.outboxKeys.delete(key);
    const senderEnd = rest.indexOf(":", ROOM_OUTBOX_SEGMENT.length);
    const bucketKey =
      senderEnd > ROOM_OUTBOX_SEGMENT.length
        ? rest.slice(ROOM_OUTBOX_SEGMENT.length, senderEnd)
        : "";
    const senderKeys = roomIndex.outboxBySender.get(bucketKey);
    if (senderKeys) {
      senderKeys.delete(key);
      if (senderKeys.size === 0) {
        roomIndex.outboxBySender.delete(bucketKey);
      }
    }
  }
  if (roomIndex.allKeys.size === 0) {
    roomKeyIndexes.delete(code);
  }
}

function computeMemoryRoomUpdatedAt(entry: MemoryBlobEntry): number | undefined {
  const parsed = entry.hasObjectValue
    ? isPlainObject(entry.objectValue)
      ? (entry.objectValue as Partial<RoomMeta>)
      : null
    : parseJson<Partial<RoomMeta>>(entry.value ?? null);
  if (
    !parsed ||
    typeof parsed.hostToken !== "string" ||
    typeof parsed.updatedAt !== "number" ||
    !Number.isFinite(parsed.updatedAt)
  ) {
    return undefined;
  }
  return parsed.updatedAt;
}

function computeRateLimitBucketExpiresAt(key: string, entry: MemoryBlobEntry): number | undefined {
  const windowMs = key.startsWith(CLIENT_REGISTER_IP_RATE_LIMIT_KEY_PREFIX)
    ? CLIENT_REGISTER_RATE_WINDOW_MS
    : HOST_OPEN_RATE_LIMIT_WINDOW_MS;
  let parsed: Partial<RateLimitBucket> | null;
  if (entry.hasObjectValue) {
    parsed = isPlainObject(entry.objectValue)
      ? (entry.objectValue as Partial<RateLimitBucket>)
      : null;
  } else {
    try {
      parsed = JSON.parse(entry.value ?? "") as Partial<RateLimitBucket>;
    } catch (err) {
      logRelayDiagnostic("server.room.rate_limit_parse", err, {
        level: "warn",
        failureStage: "rate_limit_expired_check",
        errorKind: "syntax",
      });
      return undefined;
    }
  }
  if (!parsed || !Array.isArray(parsed.timestamps)) {
    return undefined;
  }
  let maxTs = -Infinity;
  for (const ts of parsed.timestamps) {
    if (typeof ts === "number" && Number.isFinite(ts) && ts > maxTs) {
      maxTs = ts;
    }
  }
  return maxTs === -Infinity ? undefined : maxTs + windowMs;
}

function computeClosedRoomTombstoneExpiresAt(entry: MemoryBlobEntry): number | undefined {
  const parsed = entry.hasObjectValue
    ? isPlainObject(entry.objectValue)
      ? (entry.objectValue as Partial<ClosedRoomTombstone>)
      : null
    : parseJson<Partial<ClosedRoomTombstone>>(entry.value ?? null);
  if (!parsed || typeof parsed.closedAt !== "number" || !Number.isFinite(parsed.closedAt)) {
    return undefined;
  }
  return parsed.closedAt + CLOSED_ROOM_TOMBSTONE_TTL_MS;
}

function setMemoryEntry(key: string, entry: MemoryBlobEntry): void {
  if (extractRoomCodeFromMetaKey(key) !== null) {
    entry.updatedAt = computeMemoryRoomUpdatedAt(entry);
  } else if (key.startsWith(RATE_LIMIT_GLOBAL_PREFIX)) {
    entry.expiresAt = computeRateLimitBucketExpiresAt(key, entry);
  } else if (key.startsWith(CLOSED_ROOM_KEY_PREFIX)) {
    entry.expiresAt = computeClosedRoomTombstoneExpiresAt(entry);
  }
  const isNew = !memoryStoreMap.has(key);
  memoryStoreMap.set(key, entry);
  if (isNew) {
    indexMemoryKey(key);
  }
}

function deleteMemoryEntry(key: string): boolean {
  if (!memoryStoreMap.delete(key)) {
    return false;
  }
  unindexMemoryKey(key);
  return true;
}

function filterSetByPrefix(keys: Iterable<string>, prefix: string): string[] {
  const matched: string[] = [];
  for (const key of keys) {
    if (key.startsWith(prefix)) {
      matched.push(key);
    }
  }
  matched.sort();
  return matched;
}

function listMemoryKeys(prefix: string): string[] {
  if (!prefix) {
    return Array.from(memoryStoreMap.keys()).sort();
  }
  if (prefix.startsWith(RATE_LIMIT_GLOBAL_PREFIX)) {
    if (prefix === RATE_LIMIT_GLOBAL_PREFIX) {
      return Array.from(rateLimitKeys).sort();
    }
    return filterSetByPrefix(rateLimitKeys, prefix);
  }
  if (prefix.startsWith(CLOSED_ROOM_KEY_PREFIX)) {
    if (prefix === CLOSED_ROOM_KEY_PREFIX) {
      return Array.from(closedRoomKeys).sort();
    }
    return filterSetByPrefix(closedRoomKeys, prefix);
  }
  if (prefix.startsWith(ROOM_KEY_PREFIX)) {
    const codeEnd = prefix.indexOf(":", ROOM_KEY_PREFIX.length);
    if (codeEnd > ROOM_KEY_PREFIX.length) {
      const code = prefix.slice(ROOM_KEY_PREFIX.length, codeEnd);
      const roomIndex = roomKeyIndexes.get(code);
      if (!roomIndex) {
        return [];
      }
      const rest = prefix.slice(codeEnd + 1);
      if (rest.length === 0) {
        return Array.from(roomIndex.allKeys).sort();
      }
      if (rest.startsWith(ROOM_INBOX_SEGMENT)) {
        return rest.length === ROOM_INBOX_SEGMENT.length
          ? Array.from(roomIndex.inboxKeys).sort()
          : filterSetByPrefix(roomIndex.inboxKeys, prefix);
      }
      if (rest.startsWith(ROOM_PRESENCE_SEGMENT)) {
        return rest.length === ROOM_PRESENCE_SEGMENT.length
          ? Array.from(roomIndex.presenceKeys).sort()
          : filterSetByPrefix(roomIndex.presenceKeys, prefix);
      }
      if (rest.startsWith(ROOM_CLIENT_SEGMENT)) {
        return rest.length === ROOM_CLIENT_SEGMENT.length
          ? Array.from(roomIndex.clientKeys).sort()
          : filterSetByPrefix(roomIndex.clientKeys, prefix);
      }
      if (rest.startsWith(ROOM_SNAPSHOT_SEGMENT)) {
        return rest.length === ROOM_SNAPSHOT_SEGMENT.length
          ? Array.from(roomIndex.snapshotKeys).sort()
          : filterSetByPrefix(roomIndex.snapshotKeys, prefix);
      }
      if (rest.startsWith(ROOM_OUTBOX_SEGMENT)) {
        if (rest.length === ROOM_OUTBOX_SEGMENT.length) {
          return Array.from(roomIndex.outboxKeys).sort();
        }
        const senderEnd = rest.indexOf(":", ROOM_OUTBOX_SEGMENT.length);
        if (senderEnd > ROOM_OUTBOX_SEGMENT.length) {
          const encodedSender = rest.slice(ROOM_OUTBOX_SEGMENT.length, senderEnd);
          const senderKeys = roomIndex.outboxBySender.get(encodedSender);
          if (!senderKeys) {
            return [];
          }
          return senderEnd === rest.length - 1
            ? Array.from(senderKeys).sort()
            : filterSetByPrefix(senderKeys, prefix);
        }
        return filterSetByPrefix(roomIndex.allKeys, prefix);
      }
      return filterSetByPrefix(roomIndex.allKeys, prefix);
    }
  }
  return filterSetByPrefix(memoryStoreMap.keys(), prefix);
}

function extractRoomCodeFromMetaKey(key: string): string | null {
  if (!key.startsWith(ROOM_KEY_PREFIX) || !key.endsWith(ROOM_META_SUFFIX)) {
    return null;
  }
  const code = key.slice(ROOM_KEY_PREFIX.length, -ROOM_META_SUFFIX.length);
  return code.length > 0 && !code.includes(":") ? code : null;
}

function extractRoomOutboxKeyInfo(key: string): { code: string; bucketKey: string } | null {
  if (!key.startsWith(ROOM_KEY_PREFIX)) {
    return null;
  }
  const codeEnd = key.indexOf(":", ROOM_KEY_PREFIX.length);
  if (codeEnd <= ROOM_KEY_PREFIX.length) {
    return null;
  }
  const rest = key.slice(codeEnd + 1);
  if (!rest.startsWith(ROOM_OUTBOX_SEGMENT)) {
    return null;
  }
  const senderEnd = rest.indexOf(":", ROOM_OUTBOX_SEGMENT.length);
  const bucketKey =
    senderEnd > ROOM_OUTBOX_SEGMENT.length ? rest.slice(ROOM_OUTBOX_SEGMENT.length, senderEnd) : "";
  return {
    code: key.slice(ROOM_KEY_PREFIX.length, codeEnd),
    bucketKey,
  };
}

let outboxSenderDropCount = 0;
let outboxRoomDropCount = 0;
let memoryRateLimitKeyEvictionCount = 0;
let rateLimitBucketEvictionCount = 0;
const subsystemWarnLastAt = new Map<string, number>();

function shouldEmitThrottledWarning(subsystem: string, now: number): boolean {
  const lastAt = subsystemWarnLastAt.get(subsystem);
  if (lastAt !== undefined && now >= lastAt && now - lastAt < DIAGNOSTIC_WARN_COOLDOWN_MS) {
    return false;
  }
  subsystemWarnLastAt.set(subsystem, now);
  return true;
}

function resolveRoomHostEpoch(meta: RoomMeta): number {
  return typeof meta.hostEpoch === "number" && Number.isFinite(meta.hostEpoch) ? meta.hostEpoch : 1;
}

function enforceMemoryRoomOutboxLimits(code: string, bucketKey: string, now: number): void {
  const roomIndex = roomKeyIndexes.get(code);
  if (!roomIndex) return;
  const senderKeys = roomIndex.outboxBySender.get(bucketKey);
  let droppedPerSender = 0;
  if (senderKeys && senderKeys.size > MAX_OUTBOX_PER_SENDER) {
    while (senderKeys.size > MAX_OUTBOX_PER_SENDER) {
      const oldestKey = senderKeys.values().next().value;
      if (oldestKey === undefined) break;
      deleteMemoryEntry(oldestKey);
      droppedPerSender += 1;
    }
  }
  if (droppedPerSender > 0) {
    outboxSenderDropCount += droppedPerSender;
    if (shouldEmitThrottledWarning("outbox_per_sender", now)) {
      logRelayDiagnostic(
        "server.room.outbox_drop",
        "Dropped oldest queued outbox messages due to per-sender limit",
        {
          level: "warn",
          subsystem: "outbox_per_sender",
          roomHash: hashRelayIdentifier("room", code),
          droppedCount: droppedPerSender,
          totalCount: outboxSenderDropCount,
          limit: MAX_OUTBOX_PER_SENDER,
        },
      );
    }
  }
  let droppedPerRoom = 0;
  if (roomIndex.outboxKeys.size > MAX_OUTBOX_PER_ROOM) {
    while (roomIndex.outboxKeys.size > MAX_OUTBOX_PER_ROOM) {
      const oldestKey = roomIndex.outboxKeys.values().next().value;
      if (oldestKey === undefined) break;
      deleteMemoryEntry(oldestKey);
      droppedPerRoom += 1;
    }
  }
  if (droppedPerRoom > 0) {
    outboxRoomDropCount += droppedPerRoom;
    if (shouldEmitThrottledWarning("outbox_per_room", now)) {
      logRelayDiagnostic(
        "server.room.outbox_drop",
        "Dropped oldest queued outbox messages due to per-room limit",
        {
          level: "warn",
          subsystem: "outbox_per_room",
          roomHash: hashRelayIdentifier("room", code),
          droppedCount: droppedPerRoom,
          totalCount: outboxRoomDropCount,
          limit: MAX_OUTBOX_PER_ROOM,
        },
      );
    }
  }
}

function memoryRoomHasJoinedClients(code: string): boolean {
  const roomIndex = roomKeyIndexes.get(code);
  return roomIndex !== undefined && roomIndex.clientKeys.size > 0;
}

function isMemoryRoomMetaExpired(code: string, entry: MemoryBlobEntry, now: number): boolean {
  if (entry.updatedAt === undefined) {
    return true;
  }
  const ttlMs = memoryRoomHasJoinedClients(code) ? ROOM_TTL_MS : IDLE_ROOM_TTL_MS;
  return now - entry.updatedAt > ttlMs;
}

function deleteMemoryRoomKeys(code: string): void {
  const roomIndex = roomKeyIndexes.get(code);
  if (!roomIndex) {
    roomMetaCodes.delete(code);
    return;
  }
  for (const key of roomIndex.allKeys) {
    memoryStoreMap.delete(key);
  }
  roomMetaCodes.delete(code);
  roomKeyIndexes.delete(code);
}

function isRateLimitBucketExpired(entry: MemoryBlobEntry, now: number): boolean {
  return entry.expiresAt === undefined || now >= entry.expiresAt;
}

function countMemoryRooms(): number {
  return roomMetaCodes.size;
}

function pruneExpiredMemoryRooms(now: number, force = false): void {
  if (
    !force &&
    now >= lastRoomMetaSweepAt &&
    now - lastRoomMetaSweepAt < MEMORY_SWEEP_MIN_INTERVAL_MS
  ) {
    return;
  }
  lastRoomMetaSweepAt = now;
  const expiredRoomCodes: string[] = [];
  for (const code of roomMetaCodes) {
    const entry = memoryStoreMap.get(metaKey(code));
    if (!entry || isMemoryRoomMetaExpired(code, entry, now)) {
      expiredRoomCodes.push(code);
    }
  }
  for (const code of expiredRoomCodes) {
    deleteMemoryRoomKeys(code);
  }
}

function pruneExpiredMemoryRateLimitKeys(now: number): void {
  if (
    now >= lastRateLimitKeySweepAt &&
    now - lastRateLimitKeySweepAt < MEMORY_SWEEP_MIN_INTERVAL_MS
  ) {
    return;
  }
  lastRateLimitKeySweepAt = now;
  const expiredRateLimitKeys: string[] = [];
  for (const key of rateLimitKeys) {
    const entry = memoryStoreMap.get(key);
    if (!entry || isRateLimitBucketExpired(entry, now)) {
      expiredRateLimitKeys.push(key);
    }
  }
  for (const key of expiredRateLimitKeys) {
    deleteMemoryEntry(key);
  }
}

function pruneExpiredMemoryClosedTombstones(now: number): void {
  if (
    now >= lastClosedTombstoneSweepAt &&
    now - lastClosedTombstoneSweepAt < MEMORY_SWEEP_MIN_INTERVAL_MS
  ) {
    return;
  }
  lastClosedTombstoneSweepAt = now;
  const expiredClosedKeys: string[] = [];
  for (const key of closedRoomKeys) {
    const entry = memoryStoreMap.get(key);
    if (!entry || entry.expiresAt === undefined || now >= entry.expiresAt) {
      expiredClosedKeys.push(key);
    }
  }
  for (const key of expiredClosedKeys) {
    deleteMemoryEntry(key);
  }
}

function serializeMemoryEntryValue(entry: MemoryBlobEntry): string {
  if (entry.value !== undefined) {
    return entry.value;
  }
  const serialized = JSON.stringify(entry.objectValue) ?? "null";
  entry.value = serialized;
  return serialized;
}

function writeMemoryBlobEntry(
  key: string,
  entryData: Omit<MemoryBlobEntry, "etag">,
  options?: BlobSetOptions,
): BlobWriteResult {
  const now = Date.now();
  const existing = memoryStoreMap.get(key);
  const roomCode = extractRoomCodeFromMetaKey(key);
  if (roomCode !== null) {
    if (existing !== undefined) {
      if (isMemoryRoomMetaExpired(roomCode, existing, now)) {
        deleteMemoryRoomKeys(roomCode);
        if (options?.onlyIfMatch !== undefined) {
          return { modified: false };
        }
      } else if (options?.onlyIfNew) {
        return { modified: false };
      } else if (options?.onlyIfMatch !== undefined && existing.etag !== options.onlyIfMatch) {
        return { modified: false };
      } else {
        memoryStoreSetCount += 1;
        setMemoryEntry(key, { ...entryData, etag: nextMemoryEtag() });
        return { modified: true };
      }
    } else if (options?.onlyIfMatch !== undefined) {
      return { modified: false };
    }
    if (countMemoryRooms() >= maxMemoryRooms) {
      pruneExpiredMemoryRooms(now);
      if (countMemoryRooms() >= maxMemoryRooms) {
        throw new CapacityExceededError();
      }
    }
    memoryStoreSetCount += 1;
    setMemoryEntry(key, { ...entryData, etag: nextMemoryEtag() });
    return { modified: true };
  }

  if (options?.onlyIfNew && existing !== undefined) {
    return { modified: false };
  }
  if (options?.onlyIfMatch !== undefined) {
    if (!existing || existing.etag !== options.onlyIfMatch) {
      return { modified: false };
    }
  }

  if (
    key.startsWith(RATE_LIMIT_GLOBAL_PREFIX) &&
    !memoryStoreMap.has(key) &&
    rateLimitKeys.size >= MAX_MEMORY_RATE_LIMIT_KEYS
  ) {
    pruneExpiredMemoryRateLimitKeys(now);
    if (rateLimitKeys.size >= MAX_MEMORY_RATE_LIMIT_KEYS) {
      const evictCount = Math.max(
        MEMORY_RATE_LIMIT_EVICT_BATCH,
        rateLimitKeys.size - MAX_MEMORY_RATE_LIMIT_KEYS + 1,
      );
      let evicted = 0;
      for (const oldestKey of rateLimitKeys) {
        deleteMemoryEntry(oldestKey);
        evicted += 1;
        if (evicted >= evictCount) {
          break;
        }
      }
      if (evicted > 0) {
        memoryRateLimitKeyEvictionCount += evicted;
        if (shouldEmitThrottledWarning("room_memory_rate_limit", now)) {
          logRelayDiagnostic(
            "server.room.rate_limit_eviction",
            "Evicted oldest memory rate-limit keys at capacity",
            {
              level: "warn",
              subsystem: "room_memory_rate_limit",
              evictedCount: evicted,
              totalCount: memoryRateLimitKeyEvictionCount,
              limit: MAX_MEMORY_RATE_LIMIT_KEYS,
            },
          );
        }
      }
    }
  }
  if (
    key.startsWith(CLOSED_ROOM_KEY_PREFIX) &&
    !memoryStoreMap.has(key) &&
    closedRoomKeys.size >= MAX_MEMORY_CLOSED_TOMBSTONES
  ) {
    pruneExpiredMemoryClosedTombstones(now);
    if (closedRoomKeys.size >= MAX_MEMORY_CLOSED_TOMBSTONES) {
      const evictCount = Math.max(
        MEMORY_CLOSED_TOMBSTONE_EVICT_BATCH,
        closedRoomKeys.size - MAX_MEMORY_CLOSED_TOMBSTONES + 1,
      );
      let evicted = 0;
      for (const oldestKey of closedRoomKeys) {
        deleteMemoryEntry(oldestKey);
        evicted += 1;
        if (evicted >= evictCount) {
          break;
        }
      }
    }
  }
  memoryStoreSetCount += 1;
  setMemoryEntry(key, { ...entryData, etag: nextMemoryEtag() });
  const outboxInfo = extractRoomOutboxKeyInfo(key);
  if (outboxInfo) {
    enforceMemoryRoomOutboxLimits(outboxInfo.code, outboxInfo.bucketKey, now);
  }
  return { modified: true };
}

const memoryStore: BlobStoreLike = {
  async get(key: string): Promise<string | null> {
    const entry = memoryStoreMap.get(key);
    if (!entry) return null;
    return serializeMemoryEntryValue(entry);
  },
  async getWithMetadata(key: string): Promise<BlobGetWithMetadataResult | null> {
    const entry = memoryStoreMap.get(key);
    if (!entry) return null;
    return { data: serializeMemoryEntryValue(entry), etag: entry.etag };
  },
  async set(key: string, value: string, options?: BlobSetOptions): Promise<BlobWriteResult> {
    return writeMemoryBlobEntry(key, { value, hasObjectValue: false }, options);
  },
  async getObject<T = unknown>(key: string): Promise<T | null> {
    const entry = memoryStoreMap.get(key);
    if (!entry) return null;
    if (entry.hasObjectValue) {
      return entry.objectValue as T;
    }
    return parseJson<T>(entry.value ?? null);
  },
  async getObjectWithMetadata<T = unknown>(
    key: string,
  ): Promise<BlobGetObjectWithMetadataResult<T> | null> {
    const entry = memoryStoreMap.get(key);
    if (!entry) return null;
    if (entry.hasObjectValue) {
      return { data: entry.objectValue as T, etag: entry.etag };
    }
    return { data: parseJson<T>(entry.value ?? null), etag: entry.etag };
  },
  async setObject<T = unknown>(
    key: string,
    value: T,
    options?: BlobSetOptions,
  ): Promise<BlobWriteResult> {
    return writeMemoryBlobEntry(key, { objectValue: value, hasObjectValue: true }, options);
  },
  async delete(key: string): Promise<void> {
    deleteMemoryEntry(key);
  },
  async list(options?: { prefix?: string }): Promise<BlobListResult> {
    const keys = listMemoryKeys(options?.prefix ?? "");
    return { blobs: keys.map((key) => ({ key })) };
  },
};

function storeGetObject<T>(store: BlobStoreLike, key: string): Promise<T | null> {
  if (typeof store.getObject === "function") {
    return store.getObject<T>(key);
  }
  return store.get(key).then((raw) => parseJson<T>(raw));
}

function storeGetObjectWithMetadata<T>(
  store: BlobStoreLike,
  key: string,
): Promise<BlobGetObjectWithMetadataResult<T> | null> {
  if (typeof store.getObjectWithMetadata === "function") {
    return store.getObjectWithMetadata<T>(key);
  }
  return store
    .getWithMetadata(key)
    .then((entry) => (entry ? { data: parseJson<T>(entry.data), etag: entry.etag } : null));
}

function storeSetObject<T>(
  store: BlobStoreLike,
  key: string,
  value: T,
  options?: BlobSetOptions,
  preSerialized?: string,
): Promise<BlobWriteResult> {
  if (typeof store.setObject === "function") {
    return store.setObject(key, value, options);
  }
  return store.set(key, preSerialized ?? JSON.stringify(value), options);
}

function resetInProcessRuntimeCaches(): void {
  hostSendRateBuckets.clear();
  senderPresenceCache.clear();
  roomInboxPendingCounts.clear();
  senderInboxPendingCounts.clear();
  roomSenderInboxCountKeys.clear();
  roomOutboxPendingCounts.clear();
  senderOutboxPendingCounts.clear();
  inProcessRoomLocks.clear();
  inProcessIpRateLimitLocks.clear();
  inProcessRoomQuotaEpoch.clear();
  inProcessSenderRateEpoch.clear();
  inProcessSenderIndexEpoch.clear();
  inProcessEpochSeq = 0;
  clientSendPruneCounter = 0;
  cachedStoreHealthProbe = null;
  inFlightStoreHealthProbe = null;
}

export function resetMemoryStoreForTests(): void {
  memoryStoreMap.clear();
  roomKeyIndexes.clear();
  roomMetaCodes.clear();
  rateLimitKeys.clear();
  closedRoomKeys.clear();
  memoryEtagCounter = 0;
  maxMemoryRooms = DEFAULT_MAX_MEMORY_ROOMS;
  memoryStoreSetCount = 0;
  lastRoomMetaSweepAt = -Infinity;
  lastRateLimitKeySweepAt = -Infinity;
  lastClosedTombstoneSweepAt = -Infinity;
  storeOverrideForTests = null;
  sortableCounter = 0;
  lastGeneratedSeq = 0;
  clientPollRateBuckets.clear();
  ipLookupFailureRateBuckets.clear();
  rateLimitMapLastSweepAt.clear();
  outboxSenderDropCount = 0;
  outboxRoomDropCount = 0;
  memoryRateLimitKeyEvictionCount = 0;
  rateLimitBucketEvictionCount = 0;
  subsystemWarnLastAt.clear();
  resetInProcessRuntimeCaches();
}

export interface RelayOperationalCounters {
  readonly outboxSenderDrops: number;
  readonly outboxRoomDrops: number;
  readonly memoryRateLimitKeyEvictions: number;
  readonly rateLimitBucketEvictions: number;
}

export function getRelayOperationalCounters(): RelayOperationalCounters {
  return {
    outboxSenderDrops: outboxSenderDropCount,
    outboxRoomDrops: outboxRoomDropCount,
    memoryRateLimitKeyEvictions: memoryRateLimitKeyEvictionCount,
    rateLimitBucketEvictions: rateLimitBucketEvictionCount,
  };
}

export function setStoreForTests(store: BlobStoreLike | null): void {
  storeOverrideForTests = store;
  resetInProcessRuntimeCaches();
}

export function setMaxMemoryRoomsForTests(limit: number): void {
  maxMemoryRooms = Math.max(1, Math.floor(limit));
}

export function listMemoryStoreKeysForTests(prefix = ""): string[] {
  return listMemoryKeys(prefix);
}

export function getMemoryStoreSetCountForTests(): number {
  return memoryStoreSetCount;
}

export function clearPresenceCacheForTests(): void {
  senderPresenceCache.clear();
}

export interface RoomStoreHealthMetadata {
  type: RelayStoreMode;
  ready: boolean;
  activeRooms: number;
  maxRooms: number;
  atCapacity: boolean;
  utilizationPercent: number;
}

const STORE_HEALTH_PROBE_TIMEOUT_MS = 1500;
const STORE_HEALTH_CACHE_TTL_MS = 3000;

interface CachedStoreHealthProbe {
  readonly store: BlobStoreLike;
  readonly healthy: boolean;
  readonly checkedAt: number;
}

let cachedStoreHealthProbe: CachedStoreHealthProbe | null = null;
let inFlightStoreHealthProbe: {
  readonly store: BlobStoreLike;
  readonly promise: Promise<boolean>;
} | null = null;

function buildStoreHealthMetadata(
  storeMode: RelayStoreMode,
  now: number,
  externalHealthy: boolean,
): RoomStoreHealthMetadata {
  pruneExpiredMemoryRooms(now, true);
  const activeRooms = countMemoryRooms();
  const maxRooms = maxMemoryRooms;
  const atCapacity = activeRooms >= maxRooms;
  const ready = !atCapacity && externalHealthy;
  const utilizationPercent =
    maxRooms > 0
      ? Math.min(100, Math.max(0, Math.round((activeRooms / maxRooms) * 10000) / 100))
      : 100;
  return {
    type: storeMode,
    ready,
    activeRooms,
    maxRooms,
    atCapacity,
    utilizationPercent,
  };
}

function probeStoreHealthWithTimeout(store: BlobStoreLike, timeoutMs: number): Promise<boolean> {
  const checkHealth = store.checkHealth;
  if (typeof checkHealth !== "function") {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (healthy: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(healthy);
    };

    const timer = setTimeout(() => {
      logRelayDiagnostic("room.store.health_probe", new Error("STORE_HEALTH_PROBE_TIMEOUT"), {
        reason: "store_health_probe_timeout",
      });
      finish(false);
    }, timeoutMs);
    timer.unref?.();

    Promise.resolve()
      .then(() => checkHealth.call(store))
      .then(
        (result) => {
          finish(result === true);
        },
        (err: unknown) => {
          logRelayDiagnostic("room.store.health_probe", err, {
            reason: "store_health_probe_failed",
          });
          finish(false);
        },
      );
  });
}

export function getRoomStoreHealthMetadata(now: number = Date.now()): RoomStoreHealthMetadata {
  const { store, storeMode } = resolveStore();
  const externalHealthy =
    cachedStoreHealthProbe !== null && cachedStoreHealthProbe.store === store
      ? cachedStoreHealthProbe.healthy
      : true;
  return buildStoreHealthMetadata(storeMode, now, externalHealthy);
}

export async function checkRoomStoreHealthMetadata(
  now: number = Date.now(),
): Promise<RoomStoreHealthMetadata> {
  const { store, storeMode } = resolveStore();
  if (typeof store.checkHealth !== "function") {
    return buildStoreHealthMetadata(storeMode, now, true);
  }

  if (
    cachedStoreHealthProbe !== null &&
    cachedStoreHealthProbe.store === store &&
    now >= cachedStoreHealthProbe.checkedAt &&
    now - cachedStoreHealthProbe.checkedAt < STORE_HEALTH_CACHE_TTL_MS
  ) {
    return buildStoreHealthMetadata(storeMode, now, cachedStoreHealthProbe.healthy);
  }

  let probePromise: Promise<boolean>;
  if (inFlightStoreHealthProbe !== null && inFlightStoreHealthProbe.store === store) {
    probePromise = inFlightStoreHealthProbe.promise;
  } else {
    probePromise = probeStoreHealthWithTimeout(store, STORE_HEALTH_PROBE_TIMEOUT_MS);
    inFlightStoreHealthProbe = { store, promise: probePromise };
  }

  let healthy: boolean;
  try {
    healthy = await probePromise;
  } finally {
    if (inFlightStoreHealthProbe?.promise === probePromise) {
      inFlightStoreHealthProbe = null;
    }
  }

  if (resolveStore().store === store) {
    cachedStoreHealthProbe = { store, healthy, checkedAt: now };
  }

  return buildStoreHealthMetadata(storeMode, now, healthy);
}

function resolveStore(): { store: BlobStoreLike; storeMode: RelayStoreMode } {
  if (storeOverrideForTests) {
    return {
      store: storeOverrideForTests,
      storeMode: storeOverrideForTests.storeType ?? "test_override",
    };
  }
  return { store: memoryStore, storeMode: "memory" };
}

function jsonResponse(
  body: Record<string, unknown>,
  status = 200,
  extraHeaders?: Record<string, string>,
): RoomApiResult {
  const errorCode =
    body["ok"] === false && typeof body["error"] === "string" ? body["error"] : null;
  recordRelayErrorCode(errorCode);
  const requestId = getActiveRelayRequestContext()?.requestId;
  return {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...(requestId ? { "X-Request-Id": requestId } : {}),
      ...extraHeaders,
    },
    body,
  };
}

function toWebResponse(result: RoomApiResult): Response {
  return new Response(result.body === null ? null : JSON.stringify(result.body), {
    status: result.status,
    headers: result.headers,
  });
}

function normalizeCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  if (cleaned.length < 4 || cleaned.length > 8) return null;
  return cleaned;
}

function isNonEmptyString(raw: unknown, maxLen = 128): raw is string {
  return typeof raw === "string" && raw.trim().length > 0 && raw.length <= maxLen;
}

function encodeSegment(raw: string): string {
  return encodeURIComponent(raw);
}

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === "object" && !Array.isArray(raw);
}

const RESERVED_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_IDENTIFIER_REGEX = /^[A-Za-z0-9_-]+$/;

function isUnsafeKey(key: string): boolean {
  return RESERVED_KEYS.has(key) || Object.hasOwn(Object.prototype, key);
}

function isSafeIdentifier(raw: unknown, maxLen = 128): raw is string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > maxLen) return false;
  if (!SAFE_IDENTIFIER_REGEX.test(raw)) return false;
  return !isUnsafeKey(raw);
}

function getOwn<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function hasKickedMessage(messages: Array<{ payload: unknown }> | undefined): boolean {
  if (!messages || messages.length === 0) return false;
  return messages.some(
    (entry) => isPlainObject(entry.payload) && entry.payload["type"] === "KICKED",
  );
}

function isRejectedJoinAckPayload(payload: unknown): boolean {
  return isPlainObject(payload) && payload["type"] === "JOIN_ACK" && payload["accepted"] === false;
}

function hasAcceptedJoinAck(messages: Array<{ payload: unknown }> | undefined): boolean {
  if (!messages || messages.length === 0) return false;
  return messages.some(
    (entry) =>
      isPlainObject(entry.payload) &&
      entry.payload["type"] === "JOIN_ACK" &&
      entry.payload["accepted"] !== false,
  );
}

function hasUnauthorizedWithoutJoinAck(messages: Array<{ payload: unknown }> | undefined): boolean {
  if (!messages || messages.length === 0) return false;
  let sawRejectedOrUnauthorized = false;
  let sawAcceptedJoinAck = false;
  for (const entry of messages) {
    if (!isPlainObject(entry.payload)) continue;
    if (
      (entry.payload["type"] === "ERROR" && entry.payload["code"] === "UNAUTHORIZED") ||
      isRejectedJoinAckPayload(entry.payload)
    ) {
      sawRejectedOrUnauthorized = true;
    } else if (entry.payload["type"] === "JOIN_ACK" && entry.payload["accepted"] !== false) {
      sawAcceptedJoinAck = true;
    }
  }
  return sawRejectedOrUnauthorized && !sawAcceptedJoinAck;
}

function tokensMatch(provided: unknown, expected: string): boolean {
  if (!isNonEmptyString(provided)) return false;
  const providedBuf = Buffer.from(provided, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (providedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(providedBuf, expectedBuf);
}

function extractRoomVersion(raw: unknown): number | undefined {
  if (!isPlainObject(raw)) return undefined;
  const version = raw["version"];
  return typeof version === "number" && Number.isFinite(version) ? version : undefined;
}

function projectRoomForPlayer(
  baseRoomRaw: unknown,
  playerSubmissions: Record<string, unknown> | undefined,
  playerId: string,
): Record<string, unknown> | null {
  if (!isPlainObject(baseRoomRaw)) return null;
  const phase = baseRoomRaw["phase"];
  const round = baseRoomRaw["round"];
  const isSecretPhase = phase === "countdown" || phase === "input" || phase === "finalizing";

  if (isSecretPhase && typeof round === "number") {
    const ownSub =
      playerSubmissions && !isUnsafeKey(playerId) ? getOwn(playerSubmissions, playerId) : undefined;
    const filteredRoundSubs: Record<string, unknown> = Object.create(null) as Record<
      string,
      unknown
    >;
    if (ownSub !== undefined && !isUnsafeKey(playerId)) {
      filteredRoundSubs[playerId] = ownSub;
    }
    return {
      ...baseRoomRaw,
      submissions: {
        [round]: filteredRoundSubs,
      },
      sanitizedForPlayerId: playerId,
    };
  }

  return {
    ...baseRoomRaw,
    sanitizedForPlayerId: playerId,
  };
}

function rateLimitKey(clientIp: string): string {
  return `${RATE_LIMIT_KEY_PREFIX}${clientIp}`;
}

function clientRegisterIpRateLimitKey(clientIp: string): string {
  return `${CLIENT_REGISTER_IP_RATE_LIMIT_KEY_PREFIX}${clientIp}`;
}

function clientRegisterRoomIpRateLimitKey(code: string, clientIp: string): string {
  return `room:${code}:ratelimit:reg_ip:${clientIp}`;
}

function clientSendRateLimitKey(code: string, senderId: string): string {
  return `room:${code}:ratelimit:send:${encodeSegment(senderId)}`;
}

function inboxQuotaKey(code: string): string {
  return `room:${code}:inbox_quota`;
}

type RateLimitReservation =
  | { status: "allowed" }
  | { status: "rate_limited"; retryAfterSeconds: number }
  | { status: "conflict" };

interface RateLimitSlotSpec {
  key: string;
  maxRequests: number;
  windowMs: number;
}

function extractActiveRateLimitTimestamps(
  parsed: Partial<RateLimitBucket> | null | undefined,
  now: number,
  windowMs: number = HOST_OPEN_RATE_LIMIT_WINDOW_MS,
): number[] {
  if (!parsed || !Array.isArray(parsed.timestamps)) {
    return [];
  }
  return parsed.timestamps
    .filter(
      (ts): ts is number => typeof ts === "number" && Number.isFinite(ts) && now - ts < windowMs,
    )
    .sort((a, b) => a - b);
}

function buildCasWriteOptions(existing: { etag?: string } | null): BlobSetOptions | undefined {
  if (existing === null) {
    return { onlyIfNew: true };
  }
  return existing.etag !== undefined ? { onlyIfMatch: existing.etag } : undefined;
}

async function reserveRateLimitSlots(
  store: BlobStoreLike,
  specs: RateLimitSlotSpec[],
  now: number,
  prefetchedEntries?: Array<BlobGetObjectWithMetadataResult<RateLimitBucket> | null>,
): Promise<RateLimitReservation> {
  const committed = specs.map(() => false);
  let attempt = 0;
  return retryCasOperation<RateLimitReservation>(
    async () => {
      const currentAttempt = attempt;
      attempt += 1;
      const pending: Array<{ idx: number; spec: RateLimitSlotSpec }> = [];
      for (let i = 0; i < specs.length; i += 1) {
        const spec = specs[i];
        if (spec && !committed[i]) {
          pending.push({ idx: i, spec });
        }
      }
      if (pending.length === 0) {
        return { done: true, value: { status: "allowed" } };
      }

      const entries =
        currentAttempt === 0 && prefetchedEntries && prefetchedEntries.length === specs.length
          ? pending.map(({ idx }) => prefetchedEntries[idx] ?? null)
          : await Promise.all(
              pending.map(({ spec }) =>
                storeGetObjectWithMetadata<RateLimitBucket>(store, spec.key),
              ),
            );

      const activeLists: number[][] = [];
      for (let j = 0; j < pending.length; j += 1) {
        const item = pending[j];
        if (!item) continue;
        const existing = entries[j] ?? null;
        const active = existing
          ? extractActiveRateLimitTimestamps(existing.data, now, item.spec.windowMs)
          : [];
        if (active.length >= item.spec.maxRequests) {
          const oldest = active[0] ?? now;
          const retryAfterSeconds = Math.max(
            1,
            Math.ceil((oldest + item.spec.windowMs - now) / 1000),
          );
          return { done: true, value: { status: "rate_limited", retryAfterSeconds } };
        }
        activeLists.push(active);
      }

      const writeResults = await Promise.all(
        pending.map(({ spec }, j) => {
          const existing = entries[j] ?? null;
          const active = activeLists[j] ?? [];
          const bucket: RateLimitBucket = { timestamps: [...active, now] };
          return storeSetObject(store, spec.key, bucket, buildCasWriteOptions(existing));
        }),
      );

      let allCommitted = true;
      for (let j = 0; j < pending.length; j += 1) {
        const item = pending[j];
        if (item && writeResults[j]?.modified) {
          committed[item.idx] = true;
        } else {
          allCommitted = false;
        }
      }
      if (allCommitted) {
        return { done: true, value: { status: "allowed" } };
      }

      return { done: false };
    },
    () => ({ status: "conflict" }),
  );
}

async function reserveHostOpenRateLimitSlot(
  store: BlobStoreLike,
  clientIp: string,
  now: number,
): Promise<RateLimitReservation> {
  return reserveRateLimitSlots(
    store,
    [
      {
        key: rateLimitKey(clientIp),
        maxRequests: HOST_OPEN_RATE_LIMIT_MAX,
        windowMs: HOST_OPEN_RATE_LIMIT_WINDOW_MS,
      },
    ],
    now,
  );
}

const SENDER_TAG_REGEX = /^[0-9a-f]{16}$/;

function extractSenderTagFromInboxKey(prefix: string, key: string): string | null {
  if (!key.startsWith(prefix)) return null;
  const id = key.slice(prefix.length);
  const parts = id.split("_");
  if (parts.length < 4) return null;
  const candidate = parts[2];
  return candidate && SENDER_TAG_REGEX.test(candidate) ? candidate : null;
}

function buildInboxQuotaFromKeys(code: string, blobs: Array<{ key: string }>): RoomInboxQuota {
  const prefix = inboxPrefix(code);
  const bySenderTag: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const blob of blobs) {
    const tag = extractSenderTagFromInboxKey(prefix, blob.key);
    if (tag) {
      bySenderTag[tag] = (bySenderTag[tag] ?? 0) + 1;
    }
  }
  return { total: blobs.length, bySenderTag };
}

function parseInboxQuotaObject(raw: unknown): RoomInboxQuota | null {
  if (!isPlainObject(raw) || raw["invalidated"] === true) return null;
  const total = raw["total"];
  const rawBySender = raw["bySenderTag"];
  if (
    typeof total !== "number" ||
    !Number.isInteger(total) ||
    total < 0 ||
    !isPlainObject(rawBySender)
  ) {
    return null;
  }
  const bySenderTag: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const [tag, count] of Object.entries(rawBySender)) {
    if (!SENDER_TAG_REGEX.test(tag)) continue;
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0) {
      return null;
    }
    if (count > 0) {
      bySenderTag[tag] = count;
    }
  }
  return { total, bySenderTag };
}

function incrementInboxQuota(quota: RoomInboxQuota, senderTag: string): RoomInboxQuota {
  const nextBySender: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const [tag, count] of Object.entries(quota.bySenderTag)) {
    if (count > 0) {
      nextBySender[tag] = count;
    }
  }
  nextBySender[senderTag] = (nextBySender[senderTag] ?? 0) + 1;
  return {
    total: quota.total + 1,
    bySenderTag: nextBySender,
  };
}

function decrementInboxQuota(
  quota: RoomInboxQuota,
  code: string,
  deletedInboxKeys: string[],
): RoomInboxQuota | null {
  if (deletedInboxKeys.length === 0) return quota;
  if (quota.total < deletedInboxKeys.length) {
    return null;
  }
  const prefix = inboxPrefix(code);
  const nextBySender: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const [tag, count] of Object.entries(quota.bySenderTag)) {
    if (count > 0) {
      nextBySender[tag] = count;
    }
  }
  for (const key of deletedInboxKeys) {
    const tag = extractSenderTagFromInboxKey(prefix, key);
    if (!tag) {
      return null;
    }
    const current = nextBySender[tag] ?? 0;
    if (current <= 0) {
      return null;
    }
    if (current === 1) {
      delete nextBySender[tag];
    } else {
      nextBySender[tag] = current - 1;
    }
  }
  return {
    total: quota.total - deletedInboxKeys.length,
    bySenderTag: nextBySender,
  };
}

function nextInProcessEpoch(): number {
  inProcessEpochSeq += 1;
  return inProcessEpochSeq;
}

function bumpInProcessRoomQuotaEpoch(code: string): void {
  setBoundedMapEntry(inProcessRoomQuotaEpoch, code, nextInProcessEpoch(), MAX_INBOX_COUNT_ENTRIES);
}

function bumpInProcessSenderRateEpoch(senderCountKey: string): void {
  setBoundedMapEntry(
    inProcessSenderRateEpoch,
    senderCountKey,
    nextInProcessEpoch(),
    MAX_INBOX_COUNT_ENTRIES,
  );
}

function bumpInProcessSenderIndexEpoch(code: string): void {
  setBoundedMapEntry(
    inProcessSenderIndexEpoch,
    code,
    nextInProcessEpoch(),
    MAX_INBOX_COUNT_ENTRIES,
  );
}

function decrementPendingCount(map: Map<string, number>, key: string): void {
  const current = map.get(key);
  if (current === undefined) return;
  if (current <= 1) {
    map.delete(key);
  } else {
    map.set(key, current - 1);
  }
}

function withInProcessKeyedLock<T>(
  locks: Map<string, Promise<void>>,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = locks.get(key);
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev ? prev.then(() => current) : current;
  locks.set(key, tail);

  const cleanup = (): void => {
    release();
    if (locks.get(key) === tail) {
      locks.delete(key);
    }
  };

  const run = (): Promise<T> => {
    try {
      const result = fn();
      result.then(cleanup, cleanup);
      return result;
    } catch (err) {
      cleanup();
      return Promise.reject(err);
    }
  };

  return prev ? prev.then(run) : run();
}

function withInProcessRoomLock<T>(code: string, fn: () => Promise<T>): Promise<T> {
  return withInProcessKeyedLock(inProcessRoomLocks, code, fn);
}

function withInProcessIpRateLimitLock<T>(clientIp: string, fn: () => Promise<T>): Promise<T> {
  return withInProcessKeyedLock(inProcessIpRateLimitLocks, clientIp, fn);
}

function roomPrefix(code: string): string {
  return `${ROOM_KEY_PREFIX}${code}:`;
}

function closedRoomKey(code: string): string {
  return `${CLOSED_ROOM_KEY_PREFIX}${code}`;
}

function broadcastKey(code: string): string {
  return `room:${code}:broadcast`;
}

function reactionsKey(code: string): string {
  return `room:${code}:reactions`;
}

function metaKey(code: string): string {
  return `room:${code}:meta`;
}

function inboxPrefix(code: string): string {
  return `room:${code}:inbox:`;
}

function inboxItemKey(code: string, id: string): string {
  return `room:${code}:inbox:${id}`;
}

function roomOutboxPrefix(code: string): string {
  return `room:${code}:outbox:`;
}

function outboxPrefix(code: string, senderId: string): string {
  return `room:${code}:outbox:${encodeSegment(senderId)}:`;
}

function outboxItemKey(code: string, senderId: string, id: string): string {
  return `room:${code}:outbox:${encodeSegment(senderId)}:${id}`;
}

function snapshotPrefix(code: string): string {
  return `room:${code}:snapshot:`;
}

function snapshotKey(code: string, senderId: string): string {
  return `room:${code}:snapshot:${encodeSegment(senderId)}`;
}

function clientTokenPrefix(code: string): string {
  return `room:${code}:client:`;
}

function clientTokenKey(code: string, senderId: string): string {
  return `room:${code}:client:${encodeSegment(senderId)}`;
}

function senderIndexKey(code: string): string {
  return `room:${code}:senders`;
}

function extractSenderIdFromClientTokenKey(code: string, key: string): string | null {
  const prefix = clientTokenPrefix(code);
  if (!key.startsWith(prefix)) return null;
  try {
    return decodeURIComponent(key.slice(prefix.length));
  } catch (err) {
    logRelayDiagnostic("server.room.decode_key", err, {
      level: "debug",
      failureStage: "decode_key",
      errorKind: "uri",
    });
    return null;
  }
}

function setBoundedMapEntry<T>(map: Map<string, T>, key: string, value: T, maxSize: number): void {
  map.set(key, value);
  while (map.size > maxSize) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function extractRoomCodeFromSenderCountKey(key: string): string | null {
  const sep = key.indexOf(":");
  return sep > 0 ? key.slice(0, sep) : null;
}

function deleteSenderInboxPendingCountKey(senderCountKey: string, knownCode?: string): void {
  if (!senderInboxPendingCounts.delete(senderCountKey)) {
    return;
  }
  const code = knownCode ?? extractRoomCodeFromSenderCountKey(senderCountKey);
  if (!code) return;
  const roomKeys = roomSenderInboxCountKeys.get(code);
  if (!roomKeys) return;
  roomKeys.delete(senderCountKey);
  if (roomKeys.size === 0) {
    roomSenderInboxCountKeys.delete(code);
  }
}

function setSenderInboxPendingCount(code: string, senderCountKey: string, count: number): void {
  const isNew = !senderInboxPendingCounts.has(senderCountKey);
  senderInboxPendingCounts.set(senderCountKey, count);
  if (isNew) {
    let roomKeys = roomSenderInboxCountKeys.get(code);
    if (!roomKeys) {
      roomKeys = new Set<string>();
      roomSenderInboxCountKeys.set(code, roomKeys);
    }
    roomKeys.add(senderCountKey);
  }
  while (senderInboxPendingCounts.size > MAX_INBOX_COUNT_ENTRIES) {
    const oldestKey = senderInboxPendingCounts.keys().next().value;
    if (oldestKey === undefined) break;
    deleteSenderInboxPendingCountKey(oldestKey);
  }
}

function decrementSenderInboxPendingCount(code: string, senderCountKey: string): void {
  const current = senderInboxPendingCounts.get(senderCountKey);
  if (current === undefined) return;
  if (current <= 1) {
    deleteSenderInboxPendingCountKey(senderCountKey, code);
  } else {
    senderInboxPendingCounts.set(senderCountKey, current - 1);
  }
}

function clearRoomSenderInboxPendingCounts(code: string): void {
  const roomKeys = roomSenderInboxCountKeys.get(code);
  if (!roomKeys) return;
  for (const key of roomKeys) {
    senderInboxPendingCounts.delete(key);
  }
  roomSenderInboxCountKeys.delete(code);
}

function clearRoomCaches(code: string): void {
  const roomKeyPrefix = `${code}:`;
  roomInboxPendingCounts.delete(code);
  roomOutboxPendingCounts.delete(code);
  hostSendRateBuckets.delete(code);
  inProcessRoomQuotaEpoch.delete(code);
  inProcessSenderIndexEpoch.delete(code);
  for (const key of senderPresenceCache.keys()) {
    if (key.startsWith(roomKeyPrefix)) {
      senderPresenceCache.delete(key);
    }
  }
  for (const key of senderOutboxPendingCounts.keys()) {
    if (key.startsWith(roomKeyPrefix)) {
      senderOutboxPendingCounts.delete(key);
    }
  }
  for (const key of inProcessSenderRateEpoch.keys()) {
    if (key.startsWith(roomKeyPrefix)) {
      inProcessSenderRateEpoch.delete(key);
    }
  }
  clearRoomSenderInboxPendingCounts(code);
}

interface PrelistedSenderKeys {
  presenceKeys: string[];
  outboxKeys: string[];
}

function extractSenderIdFromRoomScopedKey(prefix: string, key: string): string | null {
  if (!key.startsWith(prefix)) return null;
  const rest = key.slice(prefix.length);
  const nextColon = rest.indexOf(":");
  if (nextColon <= 0) return null;
  try {
    return decodeURIComponent(rest.slice(0, nextColon));
  } catch (err) {
    logRelayDiagnostic("server.room.decode_key", err, {
      level: "debug",
      failureStage: "decode_sender_key",
      errorKind: "uri",
    });
    return null;
  }
}

function groupKeysBySender(prefix: string, blobs: Array<{ key: string }>): Map<string, string[]> {
  const grouped = new Map<string, string[]>();
  for (const blob of blobs) {
    const senderId = extractSenderIdFromRoomScopedKey(prefix, blob.key);
    if (!senderId) continue;
    const existing = grouped.get(senderId);
    if (existing) {
      existing.push(blob.key);
    } else {
      grouped.set(senderId, [blob.key]);
    }
  }
  return grouped;
}

async function markSenderRejected(
  store: BlobStoreLike,
  code: string,
  senderId: string,
  now: number,
): Promise<void> {
  const key = clientTokenKey(code, senderId);
  return retryCasOperation<void>(
    async () => {
      const existing = await storeGetObjectWithMetadata<ClientTokenEntry>(store, key);
      if (!existing) return { done: true, value: undefined };
      const parsed = existing.data;
      if (!parsed || !isNonEmptyString(parsed.token) || parsed.rejectedAt !== undefined) {
        return { done: true, value: undefined };
      }
      const updated: ClientTokenEntry = { ...parsed, rejectedAt: now };
      const writeResult = await storeSetObject(
        store,
        key,
        updated,
        existing.etag !== undefined ? { onlyIfMatch: existing.etag } : undefined,
      );
      return writeResult.modified ? { done: true, value: undefined } : { done: false };
    },
    () => undefined,
  );
}

async function removeSenderFromIndex(
  store: BlobStoreLike,
  code: string,
  senderId: string,
): Promise<void> {
  const key = senderIndexKey(code);
  return retryCasOperation<void>(
    async () => {
      const existing = await storeGetObjectWithMetadata<SenderIndexEntry>(store, key);
      if (!existing) return { done: true, value: undefined };
      const parsed = existing.data;
      if (
        !parsed ||
        !isPlainObject(parsed.senders) ||
        getOwn(parsed.senders, senderId) === undefined
      ) {
        return { done: true, value: undefined };
      }
      const nextSenders: Record<string, number> = Object.create(null) as Record<string, number>;
      for (const [id, reservedAt] of Object.entries(parsed.senders)) {
        if (id === senderId) continue;
        if (isSafeIdentifier(id) && typeof reservedAt === "number" && Number.isFinite(reservedAt)) {
          nextSenders[id] = reservedAt;
        }
      }
      const writeResult = await storeSetObject<SenderIndexEntry>(
        store,
        key,
        { senders: nextSenders },
        existing.etag !== undefined ? { onlyIfMatch: existing.etag } : undefined,
      );
      if (writeResult.modified) {
        bumpInProcessSenderIndexEpoch(code);
        return { done: true, value: undefined };
      }
      return { done: false };
    },
    () => undefined,
  );
}

async function removeSenderSlot(
  store: BlobStoreLike,
  code: string,
  senderId: string,
  prelisted?: PrelistedSenderKeys,
  options?: { skipSenderIndexUpdate?: boolean },
): Promise<void> {
  senderPresenceCache.delete(`${code}:${senderId}`);
  if (store !== memoryStore) {
    const senderOutboxKey = `${code}:${senderId}`;
    const prevSenderCount = senderOutboxPendingCounts.get(senderOutboxKey) ?? 0;
    senderOutboxPendingCounts.delete(senderOutboxKey);
    if (prevSenderCount > 0) {
      const prevRoomCount = roomOutboxPendingCounts.get(code) ?? 0;
      const nextRoomCount = Math.max(0, prevRoomCount - prevSenderCount);
      if (nextRoomCount === 0) {
        roomOutboxPendingCounts.delete(code);
      } else {
        roomOutboxPendingCounts.set(code, nextRoomCount);
      }
    }
  }
  let presenceKeys: string[];
  let outboxKeys: string[];
  if (prelisted) {
    presenceKeys = prelisted.presenceKeys;
    outboxKeys = prelisted.outboxKeys;
  } else {
    const [outboxList, presenceList] = await Promise.all([
      store.list({ prefix: outboxPrefix(code, senderId) }),
      store.list({ prefix: presenceSenderPrefix(code, senderId) }),
    ]);
    presenceKeys = presenceList.blobs.map((blob) => blob.key);
    outboxKeys = outboxList.blobs.map((blob) => blob.key);
  }
  await Promise.all([
    store.delete(clientTokenKey(code, senderId)),
    store.delete(snapshotKey(code, senderId)),
    ...presenceKeys.map((key) => store.delete(key)),
    ...outboxKeys.map((key) => store.delete(key)),
    ...(options?.skipSenderIndexUpdate ? [] : [removeSenderFromIndex(store, code, senderId)]),
  ]);
}

async function isSenderSlotReclaimable(
  store: BlobStoreLike,
  code: string,
  senderId: string,
  now: number,
  prelisted: PrelistedSenderKeys,
  boundSenders: Record<string, string> | null,
): Promise<boolean> {
  let latestPresenceKey: string | null = null;
  let latestTimestamp = -1;
  for (const key of prelisted.presenceKeys) {
    const parsedKey = parsePresenceKey(code, key);
    if (parsedKey && parsedKey.lastSeen >= latestTimestamp) {
      latestTimestamp = parsedKey.lastSeen;
      latestPresenceKey = key;
    } else if (latestPresenceKey === null) {
      latestPresenceKey = key;
    }
  }

  const [presence, tokenEntry] = await Promise.all([
    latestPresenceKey
      ? storeGetObject<PresenceEntry>(store, latestPresenceKey)
      : Promise.resolve(null),
    storeGetObject<ClientTokenEntry>(store, clientTokenKey(code, senderId)),
  ]);

  if (tokenEntry?.rejectedAt !== undefined) {
    return true;
  }

  const createdAt = tokenEntry?.createdAt;
  const isPastJoinGrace =
    typeof createdAt !== "number" ||
    !Number.isFinite(createdAt) ||
    now - createdAt >= UNPOLLED_SENDER_GRACE_MS;

  if (!presence || typeof presence.lastSeen !== "number" || !Number.isFinite(presence.lastSeen)) {
    if (isPastJoinGrace) {
      return true;
    }
  } else {
    if (now - presence.lastSeen >= STALE_SENDER_IDLE_TTL_MS) {
      return true;
    }
    if (
      presence.lastPolledAt === undefined &&
      now - presence.lastSeen >= UNPOLLED_SENDER_GRACE_MS
    ) {
      return true;
    }
  }

  if (boundSenders !== null && getOwn(boundSenders, senderId) === undefined && isPastJoinGrace) {
    return true;
  }

  if (prelisted.outboxKeys.length === 0) {
    return false;
  }

  const rawValues = await Promise.all(
    prelisted.outboxKeys.map((key) => storeGetObject<OutboxMessage>(store, key)),
  );
  const parsedEntries = rawValues.filter((entry): entry is OutboxMessage => entry !== null);

  return hasKickedMessage(parsedEntries) || hasUnauthorizedWithoutJoinAck(parsedEntries);
}

async function reclaimSenderSlots(
  store: BlobStoreLike,
  code: string,
  clientKeys: string[],
  now: number,
  totalActiveSlots?: number,
): Promise<{ remaining: number; removedSenderIds: Set<string> }> {
  const roomPresencePrefix = presencePrefix(code);
  const roomOutboxKeyPrefix = roomOutboxPrefix(code);
  const [presenceList, outboxList, broadcastState] = await Promise.all([
    store.list({ prefix: roomPresencePrefix }),
    store.list({ prefix: roomOutboxKeyPrefix }),
    storeGetObject<BroadcastState>(store, broadcastKey(code)),
  ]);

  const boundSenders =
    broadcastState && isPlainObject(broadcastState.senderToPlayer)
      ? broadcastState.senderToPlayer
      : null;

  const presenceKeysBySender = groupKeysBySender(roomPresencePrefix, presenceList.blobs);
  const outboxKeysBySender = groupKeysBySender(roomOutboxKeyPrefix, outboxList.blobs);

  const candidates: Array<{
    senderId: string;
    prelisted: PrelistedSenderKeys;
    latestTimestamp: number;
    priority: number;
  }> = [];

  for (const key of clientKeys) {
    const registeredSenderId = extractSenderIdFromClientTokenKey(code, key);
    if (!registeredSenderId) continue;
    const presenceKeys = presenceKeysBySender.get(registeredSenderId) ?? [];
    const outboxKeys = outboxKeysBySender.get(registeredSenderId) ?? [];
    let latestTimestamp = -1;
    for (const pKey of presenceKeys) {
      const parsed = parsePresenceKey(code, pKey);
      if (parsed && parsed.lastSeen >= latestTimestamp) {
        latestTimestamp = parsed.lastSeen;
      }
    }
    let priority: number;
    if (latestTimestamp < 0) {
      priority = 0;
    } else if (now - latestTimestamp >= STALE_SENDER_IDLE_TTL_MS) {
      priority = 1;
    } else if (outboxKeys.length > 0) {
      priority = 2;
    } else if (boundSenders !== null && getOwn(boundSenders, registeredSenderId) === undefined) {
      priority = 3;
    } else {
      priority = 4;
    }
    candidates.push({
      senderId: registeredSenderId,
      prelisted: { presenceKeys, outboxKeys },
      latestTimestamp,
      priority,
    });
  }

  candidates.sort((a, b) => a.priority - b.priority || a.latestTimestamp - b.latestTimestamp);

  const removedSenderIds = new Set<string>();
  let remaining = totalActiveSlots ?? clientKeys.length;
  for (let i = 0; i < candidates.length; i += RECLAIM_BATCH_SIZE) {
    const batch = candidates.slice(i, i + RECLAIM_BATCH_SIZE);
    const reclaimableFlags = await Promise.all(
      batch.map((candidate) =>
        isSenderSlotReclaimable(
          store,
          code,
          candidate.senderId,
          now,
          candidate.prelisted,
          boundSenders,
        ),
      ),
    );
    const toRemove = batch.filter((_, idx) => reclaimableFlags[idx]);
    if (toRemove.length > 0) {
      await Promise.all(
        toRemove.map((candidate) =>
          removeSenderSlot(store, code, candidate.senderId, candidate.prelisted, {
            skipSenderIndexUpdate: true,
          }),
        ),
      );
      for (const candidate of toRemove) {
        removedSenderIds.add(candidate.senderId);
      }
      remaining -= toRemove.length;
      if (remaining < MAX_SENDERS_PER_ROOM) {
        return { remaining, removedSenderIds };
      }
    }
  }
  return { remaining, removedSenderIds };
}

type SenderSlotReservation =
  { status: "reserved" } | { status: "room_full" } | { status: "conflict" };

async function reserveSenderSlot(
  store: BlobStoreLike,
  code: string,
  senderId: string,
  now: number,
  prefetchedIndex?: BlobGetObjectWithMetadataResult<SenderIndexEntry> | null,
  prefetchedClientList?: BlobListResult | null,
  prefetchedIndexEpoch?: number,
): Promise<SenderSlotReservation> {
  const indexKey = senderIndexKey(code);
  for (let attempt = 0; attempt < MAX_SENDER_SLOT_CAS_RETRIES; attempt += 1) {
    const attemptResult = await withInProcessRoomLock<
      { done: true; value: SenderSlotReservation } | { done: false }
    >(code, async () => {
      const canUsePrefetch =
        attempt === 0 &&
        prefetchedIndex !== undefined &&
        (prefetchedIndexEpoch === undefined ||
          (inProcessSenderIndexEpoch.get(code) ?? 0) === prefetchedIndexEpoch);
      const existingIndex = canUsePrefetch
        ? prefetchedIndex
        : await storeGetObjectWithMetadata<SenderIndexEntry>(store, indexKey);
      const activeMap: Record<string, number> = Object.create(null) as Record<string, number>;

      if (existingIndex !== null) {
        const parsed = existingIndex.data;
        if (parsed && isPlainObject(parsed.senders)) {
          for (const [id, reservedAt] of Object.entries(parsed.senders)) {
            if (
              isSafeIdentifier(id) &&
              typeof reservedAt === "number" &&
              Number.isFinite(reservedAt)
            ) {
              activeMap[id] = reservedAt;
            }
          }
        }
      } else {
        const clientList =
          canUsePrefetch && prefetchedClientList !== undefined && prefetchedClientList !== null
            ? prefetchedClientList
            : await store.list({ prefix: clientTokenPrefix(code) });
        for (const blob of clientList.blobs) {
          const registeredSenderId = extractSenderIdFromClientTokenKey(code, blob.key);
          if (registeredSenderId && isSafeIdentifier(registeredSenderId)) {
            activeMap[registeredSenderId] = 0;
          }
        }
      }

      if (getOwn(activeMap, senderId) !== undefined) {
        return { done: true, value: { status: "reserved" } };
      }

      let activeSenderIds = Object.keys(activeMap);
      if (activeSenderIds.length >= MAX_SENDERS_PER_ROOM) {
        let liveTokenSenders: Set<string> | null = null;
        if (existingIndex !== null) {
          const clientList = await store.list({ prefix: clientTokenPrefix(code) });
          liveTokenSenders = new Set<string>();
          for (const blob of clientList.blobs) {
            const registeredSenderId = extractSenderIdFromClientTokenKey(code, blob.key);
            if (registeredSenderId && isSafeIdentifier(registeredSenderId)) {
              liveTokenSenders.add(registeredSenderId);
            }
          }
          for (const id of activeSenderIds) {
            const reservedAt = activeMap[id] ?? 0;
            if (!liveTokenSenders.has(id) && now - reservedAt >= SENDER_SLOT_RESERVATION_GRACE_MS) {
              delete activeMap[id];
            }
          }
          for (const liveId of liveTokenSenders) {
            if (liveId !== senderId && getOwn(activeMap, liveId) === undefined) {
              activeMap[liveId] = 0;
            }
          }
          activeSenderIds = Object.keys(activeMap);
        }

        if (activeSenderIds.length >= MAX_SENDERS_PER_ROOM) {
          // Do not pass fresh in-flight reservations (within SENDER_SLOT_RESERVATION_GRACE_MS)
          // to reclaimSenderSlots, since their client token blob has not been written yet.
          const reclaimCandidates =
            liveTokenSenders !== null
              ? activeSenderIds.filter((id) => liveTokenSenders.has(id))
              : activeSenderIds;
          const { removedSenderIds } = await reclaimSenderSlots(
            store,
            code,
            reclaimCandidates.map((id) => clientTokenKey(code, id)),
            now,
            activeSenderIds.length,
          );
          for (const removedId of removedSenderIds) {
            delete activeMap[removedId];
          }
          activeSenderIds = Object.keys(activeMap);
        }

        if (activeSenderIds.length >= MAX_SENDERS_PER_ROOM) {
          return { done: true, value: { status: "room_full" } };
        }
      }

      activeMap[senderId] = now;
      const writeOptions: BlobSetOptions | undefined =
        existingIndex === null
          ? { onlyIfNew: true }
          : existingIndex.etag !== undefined
            ? { onlyIfMatch: existingIndex.etag }
            : undefined;

      const writeResult = await storeSetObject<SenderIndexEntry>(
        store,
        indexKey,
        { senders: activeMap },
        writeOptions,
      );
      if (writeResult.modified) {
        bumpInProcessSenderIndexEpoch(code);
        return { done: true, value: { status: "reserved" } };
      }

      return { done: false };
    });

    if (attemptResult.done) {
      return attemptResult.value;
    }

    if (attempt < MAX_SENDER_SLOT_CAS_RETRIES - 1) {
      recordRelayCasRetry();
      if (attempt < 2) {
        await Promise.resolve();
      } else {
        await sleepCasJitter();
      }
    }
  }
  return { status: "conflict" };
}

function presencePrefix(code: string): string {
  return `room:${code}:presence:`;
}

function presenceSenderPrefix(code: string, senderId: string): string {
  return `room:${code}:presence:${encodeSegment(senderId)}:`;
}

function presenceKey(code: string, senderId: string, lastSeen: number): string {
  return `room:${code}:presence:${encodeSegment(senderId)}:${lastSeen}`;
}

function parsePresenceKey(
  code: string,
  key: string,
): { senderId: string; lastSeen: number } | null {
  const prefix = presencePrefix(code);
  if (!key.startsWith(prefix)) return null;
  const rest = key.slice(prefix.length);
  const lastColon = rest.lastIndexOf(":");
  if (lastColon <= 0) return null;
  const encodedSenderId = rest.slice(0, lastColon);
  const tsStr = rest.slice(lastColon + 1);
  if (!/^\d+$/.test(tsStr)) return null;
  const lastSeen = Number(tsStr);
  if (!Number.isSafeInteger(lastSeen)) return null;
  let senderId: string;
  try {
    senderId = decodeURIComponent(encodedSenderId);
  } catch (err) {
    logRelayDiagnostic("server.room.decode_key", err, {
      level: "debug",
      failureStage: "decode_presence_key",
      errorKind: "uri",
    });
    return null;
  }
  if (!isSafeIdentifier(senderId)) return null;
  return { senderId, lastSeen };
}

function createUniqueSuffix(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  }
  return Math.random().toString(36).slice(2, 14).padEnd(12, "0");
}

function senderInboxTag(senderId: string): string {
  return createHash("sha256").update(senderId).digest("hex").slice(0, 16);
}

function createSortableMessageMeta(now: number, senderTag?: string): { id: string; seq: number } {
  sortableCounter = (sortableCounter + 1) % 1_000_000;
  const seqBase = now * 1000;
  lastGeneratedSeq = lastGeneratedSeq >= seqBase ? lastGeneratedSeq + 1 : seqBase;
  const tsPart = String(now).padStart(15, "0");
  const counterPart = String(sortableCounter).padStart(6, "0");
  const id = senderTag
    ? `${tsPart}_${counterPart}_${senderTag}_${createUniqueSuffix()}`
    : `${tsPart}_${counterPart}_${createUniqueSuffix()}`;
  return { id, seq: lastGeneratedSeq };
}

function serializedByteLength(raw: string): number {
  return Buffer.byteLength(raw, "utf8");
}

function pruneRateLimitMap(
  buckets: Map<string, number[]>,
  cutoff: number,
  now: number,
  subsystem: string,
): void {
  if (buckets.size <= MAX_RATE_LIMIT_BUCKETS) return;
  const lastSweepAt = rateLimitMapLastSweepAt.get(buckets) ?? -Infinity;
  if (now < lastSweepAt || now - lastSweepAt >= RATE_LIMIT_SWEEP_MIN_INTERVAL_MS) {
    rateLimitMapLastSweepAt.set(buckets, now);
    for (const [bucketKey, timestamps] of buckets) {
      const lastTs = timestamps[timestamps.length - 1];
      if (lastTs === undefined || lastTs <= cutoff) {
        buckets.delete(bucketKey);
      }
    }
  }
  if (buckets.size > MAX_RATE_LIMIT_BUCKETS) {
    const evictCount = Math.max(RATE_LIMIT_MAP_EVICT_BATCH, buckets.size - MAX_RATE_LIMIT_BUCKETS);
    let evicted = 0;
    for (const oldestKey of buckets.keys()) {
      buckets.delete(oldestKey);
      evicted += 1;
      if (evicted >= evictCount) {
        break;
      }
    }
    if (evicted > 0) {
      rateLimitBucketEvictionCount += evicted;
      if (shouldEmitThrottledWarning(subsystem, now)) {
        logRelayDiagnostic(
          "server.room.rate_limit_eviction",
          "Evicted oldest in-memory rate-limit buckets at capacity",
          {
            level: "warn",
            subsystem,
            evictedCount: evicted,
            totalCount: rateLimitBucketEvictionCount,
            limit: MAX_RATE_LIMIT_BUCKETS,
          },
        );
      }
    }
  }
}

function consumeRateLimit(
  buckets: Map<string, number[]>,
  key: string,
  maxRequests: number,
  windowMs: number,
  now: number,
  subsystem: string,
): boolean {
  const cutoff = now - windowMs;
  const existing = buckets.get(key);
  const recent = existing ? existing.filter((ts) => ts > cutoff) : [];

  if (recent.length >= maxRequests) {
    buckets.set(key, recent);
    return false;
  }

  recent.push(now);
  buckets.set(key, recent);
  pruneRateLimitMap(buckets, cutoff, now, subsystem);

  return true;
}

function checkIpLookupFailureRateLimit(clientIp: string, now: number): RoomApiResult | null {
  const existing = ipLookupFailureRateBuckets.get(clientIp);
  if (!existing) return null;
  const cutoff = now - IP_LOOKUP_FAILURE_RATE_WINDOW_MS;
  const recent = existing.filter((ts) => ts > cutoff);
  if (recent.length === 0) {
    ipLookupFailureRateBuckets.delete(clientIp);
    return null;
  }
  if (recent.length >= MAX_IP_LOOKUP_FAILURES_PER_WINDOW) {
    ipLookupFailureRateBuckets.set(clientIp, recent);
    const oldest = recent[0] ?? now;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((oldest + IP_LOOKUP_FAILURE_RATE_WINDOW_MS - now) / 1000),
    );
    return jsonResponse({ ok: false, error: "RATE_LIMITED" }, 429, {
      "Retry-After": String(retryAfterSeconds),
    });
  }
  if (recent.length !== existing.length) {
    ipLookupFailureRateBuckets.set(clientIp, recent);
  }
  return null;
}

function recordIpLookupFailure(clientIp: string, now: number): void {
  consumeRateLimit(
    ipLookupFailureRateBuckets,
    clientIp,
    MAX_IP_LOOKUP_FAILURES_PER_WINDOW,
    IP_LOOKUP_FAILURE_RATE_WINDOW_MS,
    now,
    "ip_lookup_failure_rate_limit",
  );
}
type BoundedBodyResult =
  | { ok: true; body: Record<string, unknown>; byteLength: number; declaredLength: number | null }
  | { ok: false; response: RoomApiResult };

function parseDeclaredContentLength(header: string | string[] | null | undefined): number | null {
  if (header === null || header === undefined) return null;
  const values = Array.isArray(header) ? header : [header];
  let maxDeclared: number | null = null;
  for (const raw of values) {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsedLength = Number(trimmed);
      if (Number.isFinite(parsedLength)) {
        maxDeclared = maxDeclared === null ? parsedLength : Math.max(maxDeclared, parsedLength);
      }
    }
  }
  return maxDeclared;
}

function getIncomingHeaderValue(headers: IncomingHttpHeaders, name: string): string | null {
  const raw = headers[name];
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    const first = raw.find((value) => typeof value === "string");
    return first ?? null;
  }
  return null;
}

function parseBoundedJsonText(
  rawText: string,
  byteLength: number,
  declaredLength: number | null,
): BoundedBodyResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    logRelayDiagnostic("server.room.parse_json", err, {
      level: "debug",
      failureStage: "parse_json",
      errorKind: "syntax",
      errorCode: "INVALID_JSON",
    });
    return {
      ok: false,
      response: jsonResponse({ ok: false, error: "INVALID_JSON" }, 400),
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      response: jsonResponse({ ok: false, error: "INVALID_JSON" }, 400),
    };
  }

  return {
    ok: true,
    body: parsed as Record<string, unknown>,
    byteLength,
    declaredLength,
  };
}

function readBoundedJsonBuffer(
  headers: IncomingHttpHeaders,
  bodyBuffer: Buffer | undefined,
  maxBytes: number,
): BoundedBodyResult {
  const declaredLength = parseDeclaredContentLength(headers["content-length"]);
  if (declaredLength !== null && declaredLength > maxBytes) {
    return {
      ok: false,
      response: jsonResponse({ ok: false, error: "PAYLOAD_TOO_LARGE" }, 413),
    };
  }

  const byteLength = bodyBuffer ? bodyBuffer.byteLength : 0;
  if (byteLength > maxBytes) {
    return {
      ok: false,
      response: jsonResponse({ ok: false, error: "PAYLOAD_TOO_LARGE" }, 413),
    };
  }

  const rawText = bodyBuffer && byteLength > 0 ? bodyBuffer.toString("utf8") : "";
  return parseBoundedJsonText(rawText, byteLength, declaredLength);
}

async function readBoundedJsonBody(req: Request, maxBytes: number): Promise<BoundedBodyResult> {
  const declaredLength = parseDeclaredContentLength(req.headers.get("content-length"));
  if (declaredLength !== null && declaredLength > maxBytes) {
    return {
      ok: false,
      response: jsonResponse({ ok: false, error: "PAYLOAD_TOO_LARGE" }, 413),
    };
  }

  let rawText: string;
  let byteLength: number;

  try {
    if (req.body && typeof req.body.getReader === "function") {
      const reader = req.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {
              // benign-catch: ignore stream cancel errors after rejecting oversized payload
            });
            return {
              ok: false,
              response: jsonResponse({ ok: false, error: "PAYLOAD_TOO_LARGE" }, 413),
            };
          }
          chunks.push(value);
        }
      }
      byteLength = total;
      rawText = Buffer.concat(chunks).toString("utf8");
    } else {
      rawText = await req.text();
      byteLength = serializedByteLength(rawText);
      if (byteLength > maxBytes) {
        return {
          ok: false,
          response: jsonResponse({ ok: false, error: "PAYLOAD_TOO_LARGE" }, 413),
        };
      }
    }
  } catch (err) {
    logRelayDiagnostic("server.room.read_body", err, {
      level: "debug",
      failureStage: "read_body",
      errorCode: "INVALID_JSON",
    });
    return {
      ok: false,
      response: jsonResponse({ ok: false, error: "INVALID_JSON" }, 400),
    };
  }

  return parseBoundedJsonText(rawText, byteLength, declaredLength);
}

function isValidMessageId(raw: unknown): raw is string {
  return (
    typeof raw === "string" &&
    raw.length > 0 &&
    raw.length <= 128 &&
    !raw.includes(":") &&
    !raw.includes("/")
  );
}

function extractAckIds(raw: unknown, maxCount: number): string[] {
  if (!Array.isArray(raw) || maxCount <= 0) return [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (isValidMessageId(entry)) {
      seen.add(entry);
      if (seen.size >= maxCount) {
        break;
      }
    }
  }
  return [...seen];
}

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    logRelayDiagnostic("server.room.read_blob", err, {
      level: "warn",
      failureStage: "read_blob_json",
      errorKind: "syntax",
    });
    return null;
  }
}

async function deleteRoomKeys(store: BlobStoreLike, code: string): Promise<void> {
  clearRoomCaches(code);
  const { blobs } = await store.list({ prefix: roomPrefix(code) });
  if (blobs.length === 0) return;
  await Promise.all(blobs.map((blob) => store.delete(blob.key)));
}

async function writeClosedRoomTombstone(
  store: BlobStoreLike,
  code: string,
  now = Date.now(),
): Promise<void> {
  await storeSetObject<ClosedRoomTombstone>(store, closedRoomKey(code), { closedAt: now });
}

function clearClosedRoomTombstone(store: BlobStoreLike, code: string): Promise<void> | undefined {
  const key = closedRoomKey(code);
  if (store === memoryStore) {
    if (!memoryStoreMap.has(key)) {
      return undefined;
    }
    return store.delete(key);
  }
  return storeGetObject<ClosedRoomTombstone>(store, key).then((existing) =>
    existing ? store.delete(key) : undefined,
  );
}

async function isRoomClosedTombstoneActive(
  store: BlobStoreLike,
  code: string,
  now = Date.now(),
): Promise<boolean> {
  const key = closedRoomKey(code);
  const tombstone = await storeGetObject<ClosedRoomTombstone>(store, key);
  if (
    !tombstone ||
    typeof tombstone.closedAt !== "number" ||
    !Number.isFinite(tombstone.closedAt)
  ) {
    return false;
  }
  if (now - tombstone.closedAt >= CLOSED_ROOM_TOMBSTONE_TTL_MS) {
    await store.delete(key);
    return false;
  }
  return true;
}

async function buildMissingRoomResponse(
  store: BlobStoreLike,
  code: string,
  clientIp: string,
  recordFailure = true,
): Promise<RoomApiResult> {
  const now = Date.now();
  if (await isRoomClosedTombstoneActive(store, code, now)) {
    return jsonResponse({ ok: false, error: "ROOM_CLOSED" }, 410);
  }
  if (recordFailure) {
    recordIpLookupFailure(clientIp, now);
  }
  return jsonResponse({ ok: false, error: "ROOM_NOT_FOUND" }, 404);
}

interface LoadedRoomMeta {
  meta: RoomMeta;
  etag?: string;
}

async function loadRoomMetaWithEtag(
  store: BlobStoreLike,
  code: string,
): Promise<LoadedRoomMeta | null> {
  const entry = await storeGetObjectWithMetadata<RoomMeta>(store, metaKey(code));
  if (!entry) return null;
  const parsed = entry.data;
  if (!parsed || typeof parsed.hostToken !== "string" || typeof parsed.updatedAt !== "number") {
    await deleteRoomKeys(store, code);
    return null;
  }
  const ageMs = Date.now() - parsed.updatedAt;
  if (ageMs > ROOM_TTL_MS) {
    await deleteRoomKeys(store, code);
    return null;
  }
  if (ageMs > IDLE_ROOM_TTL_MS) {
    const { blobs } = await store.list({ prefix: clientTokenPrefix(code) });
    if (blobs.length === 0) {
      await deleteRoomKeys(store, code);
      return null;
    }
  }
  return { meta: parsed, etag: entry.etag };
}

async function loadRoomMeta(store: BlobStoreLike, code: string): Promise<RoomMeta | null> {
  const loaded = await loadRoomMetaWithEtag(store, code);
  return loaded?.meta ?? null;
}

async function pruneExcessKeys(
  store: BlobStoreLike,
  prefix: string,
  maxSize: number,
): Promise<boolean> {
  const { blobs } = await store.list({ prefix });
  if (blobs.length <= maxSize) return false;
  const sorted = blobs.map((b) => b.key).sort();
  const excess = sorted.slice(0, sorted.length - maxSize);
  await Promise.all(excess.map((key) => store.delete(key)));
  return true;
}

function extractOutboxMessageIdFromKey(key: string): string {
  const lastColon = key.lastIndexOf(":");
  return lastColon >= 0 ? key.slice(lastColon + 1) : key;
}

async function pruneExcessRoomOutboxKeys(
  store: BlobStoreLike,
  code: string,
  maxSize: number,
): Promise<number> {
  const { blobs } = await store.list({ prefix: roomOutboxPrefix(code) });
  if (blobs.length <= maxSize) return 0;
  const sorted = blobs
    .map((b) => b.key)
    .sort((a, b) => {
      const idCmp = extractOutboxMessageIdFromKey(a).localeCompare(
        extractOutboxMessageIdFromKey(b),
      );
      return idCmp !== 0 ? idCmp : a.localeCompare(b);
    });
  const excess = sorted.slice(0, sorted.length - maxSize);
  await Promise.all(excess.map((key) => store.delete(key)));
  return excess.length;
}

function maxOptionalTimestamp(a: number | undefined, b: number | undefined): number | undefined {
  const validA = typeof a === "number" && Number.isFinite(a) ? a : undefined;
  const validB = typeof b === "number" && Number.isFinite(b) ? b : undefined;
  if (validA === undefined) return validB;
  if (validB === undefined) return validA;
  return Math.max(validA, validB);
}

function buildUpdatedClientTokenEntry(
  tokenEntry: ClientTokenEntry,
  lastPresenceAt: number,
  lastPolledAt: number | undefined,
): ClientTokenEntry {
  return {
    token: tokenEntry.token,
    ...(tokenEntry.createdAt !== undefined ? { createdAt: tokenEntry.createdAt } : {}),
    lastPresenceAt,
    ...(lastPolledAt !== undefined ? { lastPolledAt } : {}),
    ...(tokenEntry.rejectedAt !== undefined ? { rejectedAt: tokenEntry.rejectedAt } : {}),
  };
}

function buildPresenceWriteOps(
  store: BlobStoreLike,
  code: string,
  senderId: string,
  now: number,
  throttleMs: number,
  tokenEntry: ClientTokenEntry | null,
  options?: { isPoll?: boolean; preserveLastPolled?: boolean },
): Array<Promise<unknown>> {
  const isPoll = options?.isPoll === true;
  const preserveLastPolled = options?.preserveLastPolled === true;
  const cacheKey = `${code}:${senderId}`;
  const cached = senderPresenceCache.get(cacheKey);
  const prevLastSeen = maxOptionalTimestamp(cached?.lastSeen, tokenEntry?.lastPresenceAt);
  const prevLastPolledAt = maxOptionalTimestamp(cached?.lastPolledAt, tokenEntry?.lastPolledAt);

  if (
    throttleMs > 0 &&
    prevLastSeen !== undefined &&
    now - prevLastSeen < throttleMs &&
    (!isPoll || prevLastPolledAt !== undefined)
  ) {
    if (!cached || cached.lastSeen < prevLastSeen || cached.lastPolledAt !== prevLastPolledAt) {
      setBoundedMapEntry(
        senderPresenceCache,
        cacheKey,
        { lastSeen: prevLastSeen, lastPolledAt: prevLastPolledAt },
        MAX_PRESENCE_CACHE_ENTRIES,
      );
    }
    return [];
  }

  // If this is the first poll within the throttle window, update lastPolledAt in place
  // on the existing timestamped key so no duplicate presence key or extra delete is created.
  if (
    isPoll &&
    throttleMs > 0 &&
    prevLastSeen !== undefined &&
    now - prevLastSeen < throttleMs &&
    prevLastPolledAt === undefined
  ) {
    const entry: PresenceEntry = {
      senderId,
      lastSeen: prevLastSeen,
      lastPolledAt: now,
    };
    setBoundedMapEntry(
      senderPresenceCache,
      cacheKey,
      { lastSeen: prevLastSeen, lastPolledAt: now },
      MAX_PRESENCE_CACHE_ENTRIES,
    );
    const ops: Array<Promise<unknown>> = [
      storeSetObject(store, presenceKey(code, senderId, prevLastSeen), entry),
    ];
    if (tokenEntry) {
      ops.push(
        storeSetObject(
          store,
          clientTokenKey(code, senderId),
          buildUpdatedClientTokenEntry(tokenEntry, prevLastSeen, now),
        ),
      );
    }
    return ops;
  }

  const nextLastPolledAt = isPoll
    ? now
    : preserveLastPolled && prevLastPolledAt !== undefined
      ? prevLastPolledAt
      : undefined;

  const entry: PresenceEntry = {
    senderId,
    lastSeen: now,
    ...(nextLastPolledAt !== undefined ? { lastPolledAt: nextLastPolledAt } : {}),
  };

  setBoundedMapEntry(
    senderPresenceCache,
    cacheKey,
    { lastSeen: now, lastPolledAt: nextLastPolledAt },
    MAX_PRESENCE_CACHE_ENTRIES,
  );

  const ops: Array<Promise<unknown>> = [
    storeSetObject(store, presenceKey(code, senderId, now), entry),
  ];
  if (tokenEntry) {
    ops.push(
      storeSetObject(
        store,
        clientTokenKey(code, senderId),
        buildUpdatedClientTokenEntry(tokenEntry, now, nextLastPolledAt),
      ),
    );
  }
  if (prevLastSeen !== undefined && prevLastSeen !== now) {
    ops.push(store.delete(presenceKey(code, senderId, prevLastSeen)));
  }
  return ops;
}

const nativeSetTimeout = globalThis.setTimeout;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    nativeSetTimeout(resolve, ms);
  });
}

function sleepCasJitter(): Promise<void> {
  const jitterMs =
    CAS_RETRY_MIN_JITTER_MS +
    Math.floor(Math.random() * (CAS_RETRY_MAX_JITTER_MS - CAS_RETRY_MIN_JITTER_MS + 1));
  return sleep(jitterMs);
}

type CasAttemptResult<T> = { done: true; value: T } | { done: false };

async function retryCasOperation<T>(
  operation: () => Promise<CasAttemptResult<T>>,
  onConflict: () => T,
): Promise<T> {
  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
    const result = await operation();
    if (result.done) {
      return result.value;
    }
    if (attempt < MAX_CAS_RETRIES - 1) {
      recordRelayCasRetry();
      await sleepCasJitter();
    }
  }
  return onConflict();
}

async function runWithCasRetry(
  operation: () => Promise<{ committed: true; response: RoomApiResult } | { committed: false }>,
): Promise<RoomApiResult> {
  return retryCasOperation<RoomApiResult>(
    async () => {
      const result = await operation();
      return result.committed ? { done: true, value: result.response } : { done: false };
    },
    () => jsonResponse({ ok: false, error: "WRITE_CONFLICT" }, 409),
  );
}

interface PollQueueOptions<TRaw extends { seq: number }, TProjected> {
  store: BlobStoreLike;
  blobs: BlobListResult["blobs"];
  ackKeySet: ReadonlySet<string>;
  maxQueueSize: number;
  ackCount: number;
  afterSeq: number;
  parseAndProject: (parsed: TRaw) => TProjected | null;
  extraFetchKey?: string;
}

interface PollQueueResult<TProjected, TExtra = unknown> {
  messages: TProjected[];
  keysToDelete: string[];
  extraValue: TExtra | null;
}

async function pollMessageQueue<TRaw extends { seq: number }, TProjected, TExtra = unknown>({
  store,
  blobs,
  ackKeySet,
  maxQueueSize,
  ackCount,
  afterSeq,
  parseAndProject,
  extraFetchKey,
}: PollQueueOptions<TRaw, TProjected>): Promise<PollQueueResult<TProjected, TExtra>> {
  const keysToDelete: string[] = [];
  const remainingKeys: string[] = [];
  for (const blob of blobs) {
    if (ackKeySet.has(blob.key)) {
      keysToDelete.push(blob.key);
    } else {
      remainingKeys.push(blob.key);
    }
  }
  remainingKeys.sort();

  let keysToFetch = remainingKeys;
  if (remainingKeys.length > maxQueueSize) {
    const excessCount = remainingKeys.length - maxQueueSize;
    keysToDelete.push(...remainingKeys.slice(0, excessCount));
    keysToFetch = remainingKeys.slice(excessCount);
  }

  let fetchedValues: Array<TRaw | null> = [];
  let extraValue: TExtra | null = null;
  if (keysToFetch.length > 0 && extraFetchKey !== undefined) {
    const [values, fetchedExtra] = await Promise.all([
      Promise.all(keysToFetch.map((key) => storeGetObject<TRaw>(store, key))),
      storeGetObject<TExtra>(store, extraFetchKey),
    ]);
    fetchedValues = values;
    extraValue = fetchedExtra;
  } else if (keysToFetch.length > 0) {
    fetchedValues = await Promise.all(keysToFetch.map((key) => storeGetObject<TRaw>(store, key)));
  } else if (extraFetchKey !== undefined) {
    extraValue = await storeGetObject<TExtra>(store, extraFetchKey);
  }

  const messages: TProjected[] = [];
  for (let i = 0; i < keysToFetch.length; i += 1) {
    const key = keysToFetch[i];
    if (key === undefined) continue;
    const parsed = fetchedValues[i] ?? null;
    if (!parsed || typeof parsed.seq !== "number") {
      keysToDelete.push(key);
      continue;
    }
    const projected = parseAndProject(parsed);
    if (projected === null) {
      keysToDelete.push(key);
      continue;
    }
    if (ackCount === 0 && afterSeq > 0 && parsed.seq <= afterSeq) {
      keysToDelete.push(key);
      continue;
    }
    messages.push(projected);
  }

  return { messages, keysToDelete, extraValue };
}

function isSupersededHostToken(hostToken: unknown, meta: RoomMeta): boolean {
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

function buildSupersededHostResponse(meta: RoomMeta): RoomApiResult {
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

function shouldTouchHostLastSeen(meta: RoomMeta, now: number): boolean {
  const lastSeen =
    typeof meta.hostLastSeen === "number" && Number.isFinite(meta.hostLastSeen)
      ? meta.hostLastSeen
      : meta.updatedAt;
  return now - lastSeen >= HOST_LAST_SEEN_WRITE_THROTTLE_MS;
}

function buildTouchedHostMeta(meta: RoomMeta, now: number): RoomMeta {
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

async function findEligibleHumanGuests(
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

  const tokenEntries = await Promise.all(
    boundEntries.map(({ senderId }) =>
      storeGetObject<ClientTokenEntry>(store, clientTokenKey(code, senderId)),
    ),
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

function isPendingPromotionActive(meta: RoomMeta, now: number): boolean {
  const pending = meta.pendingPromotion;
  if (!pending) return false;
  return now - pending.createdAt < PENDING_PROMOTION_CLAIM_GRACE_MS;
}

function buildHostPromotionPayload(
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
  };
}

type HostRoomAuthResult =
  { ok: true; meta: RoomMeta; etag?: string } | { ok: false; response: RoomApiResult };

async function loadAuthorizedHostRoom(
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
    recordIpLookupFailure(clientIp, Date.now());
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

function runAuthorizedHostMetaCas(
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
          recordIpLookupFailure(clientIp, Date.now());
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
}

interface RotateRoomHostMetaResult {
  modified: boolean;
  nextEpoch: number;
  promotion: PendingHostPromotion;
}

async function rotateRoomHostMeta(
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
  } = options;
  const newHostToken = generateRotatedHostToken();
  const nextEpoch =
    (typeof currentMeta.hostEpoch === "number" && Number.isFinite(currentMeta.hostEpoch)
      ? currentMeta.hostEpoch
      : 1) + 1;
  const promotion: PendingHostPromotion = {
    targetSenderId: target.senderId,
    targetPlayerId: target.playerId,
    hostToken: newHostToken,
    hostEpoch: nextEpoch,
    createdAt: now,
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
  return {
    modified: writeResult.modified,
    nextEpoch,
    promotion,
  };
}

async function claimPendingHostPromotionWrite(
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

function normalizeLoggedAction(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  return KNOWN_RELAY_ACTIONS.has(raw) ? raw : "unknown";
}

interface RoomRequestInput {
  readonly method: string;
  readonly clientIp: string;
  readonly readBody: (maxBytes: number) => BoundedBodyResult | Promise<BoundedBodyResult>;
}

function buildOptionsResult(requestId: string): RoomApiResult {
  return {
    status: 204,
    headers: {
      "Cache-Control": "no-store",
      "X-Request-Id": requestId,
    },
    body: null,
  };
}

export function handleRoomBufferRequest(
  method: string,
  headers: IncomingHttpHeaders,
  bodyBuffer?: Buffer,
  context?: RoomRequestContext,
): Promise<RoomApiResult> {
  const normalizedMethod = method.toUpperCase();
  const requestId = resolveRequestId(
    context?.requestId,
    getIncomingHeaderValue(headers, "x-request-id"),
  );
  const startMs = performance.now();

  if (normalizedMethod === "OPTIONS") {
    return Promise.resolve(buildOptionsResult(requestId));
  }

  const requestContext: ActiveRelayRequestContext = {
    requestId,
    casRetries: 0,
    storeMode: resolveStore().storeMode,
    errorCode: null,
  };

  return runWithRelayRequestContext(requestContext, () =>
    executeRoomRequest(
      {
        method: normalizedMethod,
        clientIp: extractClientIpFromHeaders(headers, context),
        readBody: (maxBytes) => readBoundedJsonBuffer(headers, bodyBuffer, maxBytes),
      },
      requestContext,
      startMs,
      (result) => result,
    ),
  );
}

export default function handler(req: Request, context?: RoomRequestContext): Promise<Response> {
  const requestId = resolveRequestId(context?.requestId, req.headers.get("x-request-id"));
  const startMs = performance.now();

  if (req.method === "OPTIONS") {
    return Promise.resolve(toWebResponse(buildOptionsResult(requestId)));
  }

  const requestContext: ActiveRelayRequestContext = {
    requestId,
    casRetries: 0,
    storeMode: resolveStore().storeMode,
    errorCode: null,
  };

  return runWithRelayRequestContext(requestContext, () =>
    executeRoomRequest(
      {
        method: req.method,
        clientIp: extractClientIp(req, context),
        readBody: (maxBytes) => readBoundedJsonBody(req, maxBytes),
      },
      requestContext,
      startMs,
      toWebResponse,
    ),
  );
}

async function executeRoomRequest<T>(
  input: RoomRequestInput,
  requestContext: ActiveRelayRequestContext,
  startMs: number,
  finalize: (result: RoomApiResult) => T,
): Promise<T> {
  const { method, clientIp } = input;
  let loggedAction: string | null = null;
  let loggedCode: string | null = null;
  let loggedHostEpoch: number | undefined;
  let loggedHandoffOutcome: RelayHandoffOutcome | undefined;

  const logOutcome = (status: number, errorCode: string | null, levelOverride?: "error"): void => {
    if (method === "POST") {
      logRelayRequest({
        requestId: requestContext.requestId,
        action: loggedAction,
        status,
        errorCode,
        startMs,
        casRetries: requestContext.casRetries,
        storeMode: requestContext.storeMode,
        roomCode: loggedCode,
        clientIp,
        ...(loggedHostEpoch !== undefined ? { hostEpoch: loggedHostEpoch } : {}),
        ...(loggedHandoffOutcome !== undefined ? { handoffOutcome: loggedHandoffOutcome } : {}),
        levelOverride,
      });
    }
  };

  try {
    const response = await (async (): Promise<RoomApiResult> => {
      if (method !== "POST") {
        return jsonResponse({ ok: false, error: "METHOD_NOT_ALLOWED" }, 405);
      }

      const bodyResult = await input.readBody(MAX_BROADCAST_REQUEST_BYTES);
      if (!bodyResult.ok) {
        return bodyResult.response;
      }
      const { body, byteLength, declaredLength } = bodyResult;

      const action = body["action"];
      loggedAction = normalizeLoggedAction(action);
      const actionMaxBytes =
        action === "host_broadcast" ? MAX_BROADCAST_REQUEST_BYTES : MAX_STANDARD_REQUEST_BYTES;
      if (
        byteLength > actionMaxBytes ||
        (declaredLength !== null && declaredLength > actionMaxBytes)
      ) {
        return jsonResponse({ ok: false, error: "PAYLOAD_TOO_LARGE" }, 413);
      }

      const code = normalizeCode(body["code"]);
      loggedCode = code;
      if (!code) {
        return jsonResponse({ ok: false, error: "INVALID_ROOM_CODE" }, 400);
      }

      const { store, storeMode } = resolveStore();
      requestContext.storeMode = storeMode;

      switch (action) {
        case "host_open": {
          const hostToken = body["hostToken"];
          const rawHostSenderId = body["hostSenderId"];
          const rawHostPlayerId = body["hostPlayerId"];
          const hostSenderId = isSafeIdentifier(rawHostSenderId) ? rawHostSenderId : undefined;
          const hostPlayerId = isSafeIdentifier(rawHostPlayerId) ? rawHostPlayerId : undefined;
          if (!isNonEmptyString(hostToken)) {
            return jsonResponse({ ok: false, error: "INVALID_HOST_TOKEN" }, 400);
          }

          const ipLimitResponse = checkIpLookupFailureRateLimit(clientIp, Date.now());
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
                recordIpLookupFailure(clientIp, Date.now());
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
              recordIpLookupFailure(clientIp, Date.now());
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

        case "host_poll": {
          const hostToken = body["hostToken"];
          const afterSeq =
            typeof body["afterSeq"] === "number" && Number.isFinite(body["afterSeq"])
              ? body["afterSeq"]
              : 0;
          const ackIds = extractAckIds(body["ackIds"], MAX_INBOX_SIZE);

          const ipLimitResponse = checkIpLookupFailureRateLimit(clientIp, Date.now());
          if (ipLimitResponse) return ipLimitResponse;

          const auth = await loadAuthorizedHostRoom(store, code, hostToken, clientIp);
          if (!auth.ok) return auth.response;
          const { meta, etag: metaEtag } = auth;

          const ackKeySet = new Set(ackIds.map((id) => inboxItemKey(code, id)));
          const now = Date.now();
          const shouldRefreshMeta =
            now - meta.updatedAt > META_TTL_REFRESH_MS || shouldTouchHostLastSeen(meta, now);
          const quotaKey = inboxQuotaKey(code);
          const quotaEpochBeforePoll =
            ackIds.length > 0 ? (inProcessRoomQuotaEpoch.get(code) ?? 0) : 0;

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
          if (messages.length === 0) {
            roomInboxPendingCounts.delete(code);
            clearRoomSenderInboxPendingCounts(code);
          } else {
            setBoundedMapEntry(
              roomInboxPendingCounts,
              code,
              messages.length,
              MAX_INBOX_COUNT_ENTRIES,
            );
            const senderCounts = new Map<string, number>();
            for (const msg of messages) {
              senderCounts.set(msg.senderId, (senderCounts.get(msg.senderId) ?? 0) + 1);
            }
            clearRoomSenderInboxPendingCounts(code);
            for (const [sid, count] of senderCounts) {
              setSenderInboxPendingCount(code, `${code}:${sid}`, count);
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
              await Promise.all(keysToDelete.map((key) => store.delete(key)));
            } else {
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
                await withInProcessRoomLock(code, async () => {
                  const [, writeResult] = await Promise.all([
                    Promise.all(keysToDelete.map((key) => store.delete(key))),
                    storeSetObject(
                      store,
                      quotaKey,
                      fastUpdatedQuota,
                      buildCasWriteOptions(prefetchedQuotaEntry),
                    ),
                  ]);
                  if (writeResult.modified) {
                    bumpInProcessRoomQuotaEpoch(code);
                    return;
                  }
                  await storeSetObject(
                    store,
                    quotaKey,
                    INVALIDATED_INBOX_QUOTA_OBJECT,
                    undefined,
                    INVALIDATED_INBOX_QUOTA_PAYLOAD,
                  );
                  bumpInProcessRoomQuotaEpoch(code);
                });
              } else {
                await Promise.all(keysToDelete.map((key) => store.delete(key)));
                await withInProcessRoomLock(code, async () => {
                  const currentQuotaEntry = await storeGetObjectWithMetadata<unknown>(
                    store,
                    quotaKey,
                  );
                  const parsedQuota = currentQuotaEntry
                    ? parseInboxQuotaObject(currentQuotaEntry.data)
                    : null;
                  const updatedQuota =
                    parsedQuota !== null
                      ? decrementInboxQuota(parsedQuota, code, deletedInboxKeys)
                      : null;

                  if (updatedQuota !== null && currentQuotaEntry !== null) {
                    const writeResult = await storeSetObject(
                      store,
                      quotaKey,
                      updatedQuota,
                      buildCasWriteOptions(currentQuotaEntry),
                    );
                    if (writeResult.modified) {
                      bumpInProcessRoomQuotaEpoch(code);
                      return;
                    }
                  }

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
          }

          return jsonResponse({ ok: true, messages, presence });
        }

        case "host_send": {
          const hostToken = body["hostToken"];
          const targetSenderId = body["targetSenderId"];
          const payload = body["payload"];

          if (!isSafeIdentifier(targetSenderId) || payload === undefined) {
            return jsonResponse({ ok: false, error: "INVALID_PAYLOAD" }, 400);
          }

          const ipLimitResponse = checkIpLookupFailureRateLimit(clientIp, Date.now());
          if (ipLimitResponse) return ipLimitResponse;

          const [auth, targetTokenEntry] = await Promise.all([
            loadAuthorizedHostRoom(store, code, hostToken, clientIp),
            storeGetObject<ClientTokenEntry>(store, clientTokenKey(code, targetSenderId)),
          ]);
          if (!auth.ok) return auth.response;

          const now = Date.now();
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

          if (!targetTokenEntry || !isNonEmptyString(targetTokenEntry.token)) {
            return jsonResponse({ ok: false, error: "UNKNOWN_SENDER" }, 404);
          }

          const { id, seq } = createSortableMessageMeta(now);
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
          await Promise.all([
            storeSetObject(
              store,
              outboxItemKey(code, targetSenderId, id),
              entry,
              undefined,
              serializedEntry,
            ),
            ...(isRejectedJoinAckPayload(payload)
              ? [markSenderRejected(store, code, targetSenderId, now)]
              : []),
            ...(shouldTouchHostLastSeen(auth.meta, now)
              ? [
                  storeSetObject<RoomMeta>(
                    store,
                    metaKey(code),
                    buildTouchedHostMeta(auth.meta, now),
                    auth.etag !== undefined ? { onlyIfMatch: auth.etag } : undefined,
                  ),
                ]
              : []),
          ]);
          if (store !== memoryStore) {
            const senderOutboxKey = `${code}:${targetSenderId}`;
            const nextSenderCount = (senderOutboxPendingCounts.get(senderOutboxKey) ?? 0) + 1;
            let nextRoomCount = (roomOutboxPendingCounts.get(code) ?? 0) + 1;
            setBoundedMapEntry(
              senderOutboxPendingCounts,
              senderOutboxKey,
              nextSenderCount,
              MAX_INBOX_COUNT_ENTRIES,
            );
            setBoundedMapEntry(
              roomOutboxPendingCounts,
              code,
              nextRoomCount,
              MAX_INBOX_COUNT_ENTRIES,
            );
            if (nextSenderCount > MAX_OUTBOX_PER_SENDER) {
              const prunedSender = await pruneExcessKeys(
                store,
                outboxPrefix(code, targetSenderId),
                MAX_OUTBOX_PER_SENDER,
              );
              if (prunedSender) {
                const trimmed = nextSenderCount - MAX_OUTBOX_PER_SENDER;
                senderOutboxPendingCounts.set(senderOutboxKey, MAX_OUTBOX_PER_SENDER);
                nextRoomCount = Math.max(0, nextRoomCount - trimmed);
                roomOutboxPendingCounts.set(code, nextRoomCount);
              }
            }
            if (nextRoomCount > MAX_OUTBOX_PER_ROOM) {
              const prunedRoomCount = await pruneExcessRoomOutboxKeys(
                store,
                code,
                MAX_OUTBOX_PER_ROOM,
              );
              if (prunedRoomCount > 0) {
                roomOutboxPendingCounts.set(code, MAX_OUTBOX_PER_ROOM);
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

        case "host_broadcast": {
          const hostToken = body["hostToken"];
          const serverNow =
            typeof body["serverNow"] === "number" && Number.isFinite(body["serverNow"])
              ? body["serverNow"]
              : Date.now();
          const baseRoom = body["baseRoom"];
          const playerCurrentSubmissions = body["playerCurrentSubmissions"];
          const senderToPlayerId = body["senderToPlayerId"];
          const perSenderRooms = body["perSenderRooms"];

          const ipLimitResponse = checkIpLookupFailureRateLimit(clientIp, Date.now());
          if (ipLimitResponse) return ipLimitResponse;

          if (isPlainObject(baseRoom)) {
            const incomingVersion = extractRoomVersion(baseRoom);
            const cleanSubs: Record<string, unknown> = Object.create(null) as Record<
              string,
              unknown
            >;
            if (isPlainObject(playerCurrentSubmissions)) {
              let subCount = 0;
              for (const [playerId, sub] of Object.entries(playerCurrentSubmissions)) {
                if (!isSafeIdentifier(playerId)) continue;
                if (subCount >= MAX_SENDERS_PER_ROOM) break;
                cleanSubs[playerId] = sub;
                subCount += 1;
              }
            }

            const cleanSenderMap: Record<string, string> = Object.create(null) as Record<
              string,
              string
            >;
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

            const [auth, initialBroadcastEntry] = await Promise.all([
              loadAuthorizedHostRoom(store, code, hostToken, clientIp),
              storeGetObjectWithMetadata<BroadcastState>(store, broadcastKey(code)),
            ]);
            if (!auth.ok) return auth.response;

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
                      now - currentMeta.updatedAt > META_TTL_REFRESH_MS
                        ? now
                        : currentMeta.updatedAt,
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
                      await Promise.all(
                        existingSnapshots.blobs.map((blob) => store.delete(blob.key)),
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
              const existingBroadcast = await storeGetObject<BroadcastState>(
                store,
                broadcastKey(code),
              );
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
              if (
                typeof auth.meta.reactionSeq === "number" &&
                Number.isFinite(auth.meta.reactionSeq)
              ) {
                updatedMeta.reactionSeq = auth.meta.reactionSeq;
              }
              writes.push(storeSetObject(store, metaKey(code), updatedMeta));
            }

            const existingSnapshots = await store.list({ prefix: snapshotPrefix(code) });
            const staleDeletes = existingSnapshots.blobs
              .map((blob) => blob.key)
              .filter((key) => !activeSnapshotKeys.has(key))
              .map((key) => store.delete(key));

            await Promise.all([...writes, ...staleDeletes, store.delete(broadcastKey(code))]);
            if (snapshotEntries.length > 0) {
              const publishedPerSenderRooms: Record<string, unknown> = Object.create(
                null,
              ) as Record<string, unknown>;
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

        case "host_broadcast_reaction": {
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

          const ipLimitResponse = checkIpLookupFailureRateLimit(clientIp, Date.now());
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
            const existingEntries = Array.isArray(existingState?.entries)
              ? existingState.entries
              : [];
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
              if (
                typeof entry?.seq === "number" &&
                Number.isFinite(entry.seq) &&
                entry.seq > nextSeq
              ) {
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

            const writeResult = await storeSetObject(
              store,
              reactionsKey(code),
              nextState,
              writeOptions,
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
                checkSuperseded: false,
                recordFailureOnReload: true,
              },
              async (currentMeta, currentEtag) => {
                const currentReactionSeq =
                  typeof currentMeta.reactionSeq === "number" &&
                  Number.isFinite(currentMeta.reactionSeq)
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

        case "host_transfer": {
          const hostToken = body["hostToken"];
          const targetPlayerId = body["targetPlayerId"];
          if (!isSafeIdentifier(targetPlayerId)) {
            return jsonResponse({ ok: false, error: "INVALID_PAYLOAD" }, 400);
          }

          const ipLimitResponse = checkIpLookupFailureRateLimit(clientIp, Date.now());
          if (ipLimitResponse) return ipLimitResponse;

          const [auth, broadcastState] = await Promise.all([
            loadAuthorizedHostRoom(store, code, hostToken, clientIp),
            storeGetObject<BroadcastState>(store, broadcastKey(code)),
          ]);
          if (!auth.ok) return auth.response;

          const now = Date.now();
          const eligible = await findEligibleHumanGuests(
            store,
            code,
            broadcastState,
            auth.meta,
            now,
          );
          const target = eligible.find((candidate) => candidate.playerId === targetPlayerId);
          if (!target) {
            return jsonResponse({ ok: false, error: "INVALID_TRANSFER_TARGET" }, 409);
          }

          return runAuthorizedHostMetaCas(
            {
              store,
              code,
              hostToken,
              clientIp,
              checkSuperseded: true,
              recordFailureOnReload: false,
            },
            async (currentMeta, currentEtag) => {
              const rotation = await rotateRoomHostMeta({
                store,
                code,
                currentMeta,
                currentEtag,
                target,
                now: Date.now(),
              });
              if (!rotation.modified) {
                return { committed: false };
              }

              loggedHostEpoch = rotation.nextEpoch;
              loggedHandoffOutcome = "handoff";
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
                }),
              };
            },
          );
        }

        case "host_leave":
        case "host_close": {
          const hostToken = body["hostToken"];
          const ipLimitResponse = checkIpLookupFailureRateLimit(clientIp, Date.now());
          if (ipLimitResponse) return ipLimitResponse;

          const auth = await loadAuthorizedHostRoom(store, code, hostToken, clientIp, () => {
            loggedHandoffOutcome = "closed";
            return jsonResponse({ ok: true, closed: true });
          });
          if (!auth.ok) return auth.response;

          const now = Date.now();
          const broadcastState = await storeGetObject<BroadcastState>(store, broadcastKey(code));
          const eligible = await findEligibleHumanGuests(
            store,
            code,
            broadcastState,
            auth.meta,
            now,
            { requirePolled: action === "host_close" },
          );

          if (eligible.length === 0) {
            await deleteRoomKeys(store, code);
            await writeClosedRoomTombstone(store, code, now);
            loggedHostEpoch = resolveRoomHostEpoch(auth.meta);
            loggedHandoffOutcome = "closed";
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
            loggedHostEpoch = resolveRoomHostEpoch(auth.meta);
            loggedHandoffOutcome = "closed";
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
                loggedHostEpoch = resolveRoomHostEpoch(auth.meta);
                loggedHandoffOutcome = "closed";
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

              loggedHostEpoch = rotation.nextEpoch;
              loggedHandoffOutcome = "handoff";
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

        case "client_send": {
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

          const ipLimitResponse = checkIpLookupFailureRateLimit(clientIp, Date.now());
          if (ipLimitResponse) return ipLimitResponse;

          const senderCountKey = `${code}:${senderId}`;
          let inboxSlotReserved = false;
          let inboxSlotCommitted = false;

          // Synchronously reserve an in-memory slot before any await to prevent single-instance races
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

          try {
            const tokenKey = clientTokenKey(code, senderId);
            const sendRateKey = clientSendRateLimitKey(code, senderId);
            const quotaKey = inboxQuotaKey(code);
            const likelyNewSender = !isNonEmptyString(clientToken);
            const roomIpRateKey = likelyNewSender
              ? clientRegisterRoomIpRateLimitKey(code, clientIp)
              : null;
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
            ]);
            if (!meta) {
              return buildMissingRoomResponse(store, code, clientIp, true);
            }

            const isNewSender = !existingTokenEntry || !isNonEmptyString(existingTokenEntry.token);

            if (isNewSender) {
              if (payload.type !== "JOIN" && payload.type !== "REJOIN") {
                recordIpLookupFailure(clientIp, Date.now());
                return jsonResponse({ ok: false, error: "FORBIDDEN" }, 403);
              }
            } else if (!tokensMatch(clientToken, existingTokenEntry.token)) {
              recordIpLookupFailure(clientIp, Date.now());
              return jsonResponse({ ok: false, error: "FORBIDDEN" }, 403);
            }

            const now = Date.now();
            if (isNewSender) {
              const hadIpLockBeforePrefetch = inProcessIpRateLimitLocks.has(clientIp);
              const [registerReservation, prefetchedClientList] = await Promise.all([
                withInProcessIpRateLimitLock(clientIp, () =>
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
            const { id, seq } = createSortableMessageMeta(now, senderTag);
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
              const attemptOutcome = await withInProcessRoomLock<
                { done: true; response?: RoomApiResult } | { done: false }
              >(code, async () => {
                const needReloadSendRate =
                  !sendRateCommitted &&
                  (attempt > 0 ||
                    (inProcessSenderRateEpoch.get(senderCountKey) ?? 0) !==
                      sendRateEpochBeforePrefetch);
                const needReloadQuota =
                  !quotaCommitted &&
                  (attempt > 0 ||
                    (inProcessRoomQuotaEpoch.get(code) ?? 0) !== quotaEpochBeforePrefetch);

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
                        recordIpLookupFailure(clientIp, Date.now());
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
            if (finalCommittedQuota !== null) {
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

            clientSendPruneCounter += 1;
            if (clientSendPruneCounter % SEND_PRUNE_FALLBACK_INTERVAL === 0) {
              const pruned = await pruneExcessKeys(store, inboxPrefix(code), MAX_INBOX_SIZE);
              if (pruned) {
                await withInProcessRoomLock(code, async () => {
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

        case "client_poll": {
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

          const ipLimitResponse = checkIpLookupFailureRateLimit(clientIp, Date.now());
          if (ipLimitResponse) return ipLimitResponse;

          const [loadedMeta, expectedTokenEntry] = await Promise.all([
            loadRoomMetaWithEtag(store, code),
            storeGetObject<ClientTokenEntry>(store, clientTokenKey(code, senderId)),
          ]);
          const meta = loadedMeta?.meta ?? null;
          if (!meta) {
            return buildMissingRoomResponse(store, code, clientIp, true);
          }

          if (
            !expectedTokenEntry ||
            !isNonEmptyString(expectedTokenEntry.token) ||
            !tokensMatch(clientToken, expectedTokenEntry.token)
          ) {
            recordIpLookupFailure(clientIp, Date.now());
            return jsonResponse({ ok: false, error: "FORBIDDEN" }, 403);
          }

          const now = Date.now();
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
            (meta.hostLeaveRequestedAt !== undefined ||
              now - hostLastSeen >= HOST_FAILOVER_GRACE_MS);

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

          const [outboxList, broadcastState, parsedReactions] = await Promise.all([
            store.list({ prefix: outboxPrefix(code, senderId) }),
            skipBroadcastRead
              ? Promise.resolve(null)
              : storeGetObject<BroadcastState>(store, broadcastKey(code)),
            shouldReadReactions
              ? storeGetObject<ReactionBufferState>(store, reactionsKey(code))
              : Promise.resolve(null),
            ...presenceOps,
          ]);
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
            await Promise.all(keysToDelete.map((key) => store.delete(key)));
            if (store !== memoryStore) {
              const senderOutboxKey = `${code}:${senderId}`;
              const prevSenderCount = senderOutboxPendingCounts.get(senderOutboxKey) ?? 0;
              const nextSenderCount = Math.max(0, prevSenderCount - keysToDelete.length);
              if (nextSenderCount === 0) {
                senderOutboxPendingCounts.delete(senderOutboxKey);
              } else {
                senderOutboxPendingCounts.set(senderOutboxKey, nextSenderCount);
              }
              const prevRoomCount = roomOutboxPendingCounts.get(code) ?? 0;
              const nextRoomCount = Math.max(0, prevRoomCount - keysToDelete.length);
              if (nextRoomCount === 0) {
                roomOutboxPendingCounts.delete(code);
              } else {
                roomOutboxPendingCounts.set(code, nextRoomCount);
              }
            }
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
                sinceVersion !== null &&
                storedVersion !== undefined &&
                sinceVersion >= storedVersion;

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
              const eligible = await findEligibleHumanGuests(
                store,
                code,
                broadcastState,
                meta,
                now,
                { pollingSenderId: senderId },
              );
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
                  hostPromotion = buildHostPromotionPayload(
                    electionOutcome.promotion,
                    broadcastState,
                  );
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

        default:
          return jsonResponse({ ok: false, error: "UNKNOWN_ACTION" }, 400);
      }
    })();
    logOutcome(response.status, requestContext.errorCode);
    return finalize(response);
  } catch (err) {
    logRelayDiagnostic("server.room.unhandled", err, {
      level: "error",
      action: loggedAction,
      errorCode: "INTERNAL_ERROR",
      httpStatus: 500,
    });
    logOutcome(500, "INTERNAL_ERROR", "error");
    throw err;
  }
}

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

type RoomStreamAuthResult =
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

export async function authenticateRoomStreamRequest(
  headers: IncomingHttpHeaders,
  bodyBuffer?: Buffer,
  context?: RoomRequestContext,
): Promise<RoomStreamAuthResult> {
  const requestId = resolveRequestId(
    context?.requestId,
    getIncomingHeaderValue(headers, "x-request-id"),
  );
  const clientIp = extractClientIpFromHeaders(headers, context);
  const requestContext: ActiveRelayRequestContext = {
    requestId,
    casRetries: 0,
    storeMode: storeOverrideForTests ? "test_override" : "memory",
    errorCode: null,
  };

  return runWithRelayRequestContext(requestContext, async () => {
    const bodyResult = readBoundedJsonBuffer(headers, bodyBuffer, MAX_STANDARD_REQUEST_BYTES);
    if (!bodyResult.ok) {
      return { ok: false, response: bodyResult.response };
    }
    const { body } = bodyResult;
    const role = body["role"];
    if (role !== "host" && role !== "client") {
      return { ok: false, response: jsonResponse({ ok: false, error: "INVALID_ROLE" }, 400) };
    }

    const code = normalizeCode(body["code"]);
    if (!code) {
      return { ok: false, response: jsonResponse({ ok: false, error: "INVALID_ROOM_CODE" }, 400) };
    }

    const ipLimitResponse = checkIpLookupFailureRateLimit(clientIp, Date.now());
    if (ipLimitResponse) {
      return { ok: false, response: ipLimitResponse };
    }

    const afterSeq =
      typeof body["afterSeq"] === "number" && Number.isFinite(body["afterSeq"])
        ? body["afterSeq"]
        : 0;

    const { store, storeMode } = resolveStore();
    requestContext.storeMode = storeMode;

    if (role === "host") {
      const hostToken = body["hostToken"];
      const auth = await loadAuthorizedHostRoom(store, code, hostToken, clientIp);
      if (!auth.ok) {
        return { ok: false, response: auth.response };
      }

      const now = Date.now();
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
      recordIpLookupFailure(clientIp, Date.now());
      return { ok: false, response: jsonResponse({ ok: false, error: "ROOM_NOT_FOUND" }, 404) };
    }

    if (
      !expectedTokenEntry ||
      !isNonEmptyString(expectedTokenEntry.token) ||
      !tokensMatch(clientToken, expectedTokenEntry.token)
    ) {
      recordIpLookupFailure(clientIp, Date.now());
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

    if (expectedTokenEntry.rejectedAt === undefined) {
      const now = Date.now();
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
  });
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
