import { createHash, timingSafeEqual } from "node:crypto";
import {
  type ActiveRelayRequestContext,
  getActiveRelayRequestContext,
  logRelayDiagnostic,
  type RelayHandoffOutcome,
  type RelayStoreMode,
  recordRelayErrorCode,
} from "../relayLogger.js";

export interface RoomRequestContext {
  ip?: string;
  requestId?: string;
}

export interface RoomApiResult {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown> | null;
}

export const KNOWN_RELAY_ACTIONS: ReadonlySet<string> = new Set([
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
export const HOST_LAST_SEEN_WRITE_THROTTLE_MS = 3_000; // 3 seconds
export const PENDING_PROMOTION_CLAIM_GRACE_MS = 10_000; // 10 seconds before re-electing unclaimed promotion
export const MAX_PREVIOUS_HOST_TOKENS = 8;
export const ROOM_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
export const IDLE_ROOM_TTL_MS = 15 * 60 * 1000; // 15 minutes for rooms with zero joined clients
export const CLOSED_ROOM_TOMBSTONE_TTL_MS = 90_000; // 90 seconds for explicit host_close tombstones
export const META_TTL_REFRESH_MS = 60_000; // 1 minute
export const PRESENCE_WRITE_THROTTLE_MS = 3_000; // 3 seconds
export const MAX_INBOX_SIZE = 200;
export const MAX_INBOX_PER_SENDER = 10;
export const MAX_OUTBOX_PER_SENDER = 50;
export const MAX_OUTBOX_PER_ROOM = 400;
export const MAX_REACTIONS_PER_ROOM = 50;
export const MAX_STANDARD_REQUEST_BYTES = 16 * 1024; // 16 KB
export const MAX_BROADCAST_REQUEST_BYTES = 256 * 1024; // 256 KB
export const MAX_CLIENT_PAYLOAD_BYTES = 1024; // 1 KB
export const MAX_HOST_SEND_PAYLOAD_BYTES = 16 * 1024; // 16 KB
export const MAX_BROADCAST_STATE_BYTES = 256 * 1024; // 256 KB
export const BROADCAST_STATE_SERIALIZE_SAFETY_MARGIN_BYTES = 512;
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
export const MAX_RATE_LIMIT_BUCKETS = 1_000;
export const RATE_LIMIT_MAP_EVICT_BATCH = Math.max(1, Math.floor(MAX_RATE_LIMIT_BUCKETS * 0.1));
export const RATE_LIMIT_SWEEP_MIN_INTERVAL_MS = 1_000;
export const MAX_PRESENCE_CACHE_ENTRIES = 2_000;
export const MAX_INBOX_COUNT_ENTRIES = 2_000;
export const SEND_PRUNE_FALLBACK_INTERVAL = 50;
export const MAX_CAS_RETRIES = 5;
export const MAX_SENDER_SLOT_CAS_RETRIES = 8;
export const SENDER_SLOT_RESERVATION_GRACE_MS = 5_000;
export const CAS_RETRY_MIN_JITTER_MS = 5;
export const CAS_RETRY_MAX_JITTER_MS = 20;
export const HOST_OPEN_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
export const HOST_OPEN_RATE_LIMIT_MAX = 10;
export const DEFAULT_MAX_MEMORY_ROOMS = 250;
export const MAX_MEMORY_RATE_LIMIT_KEYS = 2000;
export const MEMORY_RATE_LIMIT_EVICT_BATCH = Math.max(
  1,
  Math.floor(MAX_MEMORY_RATE_LIMIT_KEYS * 0.1),
);
export const MAX_MEMORY_CLOSED_TOMBSTONES = 1_000;
export const MEMORY_CLOSED_TOMBSTONE_EVICT_BATCH = Math.max(
  1,
  Math.floor(MAX_MEMORY_CLOSED_TOMBSTONES * 0.1),
);
export const MEMORY_SWEEP_MIN_INTERVAL_MS = 1_000;
export const DIAGNOSTIC_WARN_COOLDOWN_MS = 60_000;
export const ROOM_KEY_PREFIX = "room:";
export const CLOSED_ROOM_KEY_PREFIX = "closed:";
export const RATE_LIMIT_GLOBAL_PREFIX = "ratelimit:";
const RATE_LIMIT_KEY_PREFIX = "ratelimit:host_open:";
export const CLIENT_REGISTER_IP_RATE_LIMIT_KEY_PREFIX = "ratelimit:client_register:";
export const MAX_SENDERS_PER_ROOM = 40;
export const RECLAIM_BATCH_SIZE = 10;
export const MAX_REQUEST_BODY_BYTES = MAX_BROADCAST_REQUEST_BYTES; // 256 KiB

export interface PendingHostPromotion {
  targetSenderId: string;
  targetPlayerId: string;
  hostToken: string;
  hostEpoch: number;
  createdAt: number;
}

export interface HostPromotionResponsePayload {
  hostToken: string;
  hostEpoch: number;
  promotedPlayerId: string;
  baseRoom: RoomSnapshotEntry;
  playerSubmissions: Record<string, unknown>;
  senderToPlayer: Record<string, string>;
}

export interface RoomMeta {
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

export interface ReactionBufferEntry {
  id: string;
  seq: number;
  payload: unknown;
  createdAt: number;
}

export interface ReactionBufferState {
  seq: number;
  entries: ReactionBufferEntry[];
}

export interface InboxMessage {
  id: string;
  seq: number;
  senderId: string;
  payload: unknown;
  createdAt: number;
}

export interface OutboxMessage {
  id: string;
  seq: number;
  payload: unknown;
  createdAt: number;
}

export interface RoomSnapshotEntry {
  room: unknown;
  serverNow: number;
}

export interface PresenceEntry {
  senderId: string;
  lastSeen: number;
  lastPolledAt?: number;
}

export interface BroadcastState {
  baseRoom: RoomSnapshotEntry;
  playerSubmissions: Record<string, unknown>;
  senderToPlayer: Record<string, string>;
  roomVersion?: number;
}

export interface ClientTokenEntry {
  token: string;
  createdAt?: number;
  lastPresenceAt?: number;
  lastPolledAt?: number;
  rejectedAt?: number;
}

export interface SenderIndexEntry {
  senders: Record<string, number>;
}

export interface ClosedRoomTombstone {
  closedAt: number;
}

export interface CachedPresenceState {
  lastSeen: number;
  lastPolledAt?: number;
}

export interface BlobGetWithMetadataResult {
  data: string;
  etag?: string;
}

export interface BlobGetObjectWithMetadataResult<T = unknown> {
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
  mget?(keys: readonly string[]): Promise<Array<string | null>>;
  mgetObjects?<T = unknown>(keys: readonly string[]): Promise<Array<T | null>>;
  delete(key: string): Promise<void>;
  mdel?(keys: readonly string[]): Promise<void>;
  incrBy?(key: string, delta: number, options?: { ttlMs?: number }): Promise<number>;
  list(options?: { prefix?: string }): Promise<BlobListResult>;
  checkHealth?(): Promise<boolean>;
}

export interface RateLimitBucket {
  timestamps: number[];
}

export interface RoomInboxQuota {
  total: number;
  bySenderTag: Record<string, number>;
}

export interface LoadedRoomMeta {
  meta: RoomMeta;
  etag?: string;
}

export interface RoomActionContext {
  readonly store: BlobStoreLike;
  readonly code: string;
  readonly body: Record<string, unknown>;
  readonly byteLength: number;
  readonly clientIp: string;
  readonly requestContext: ActiveRelayRequestContext;
  readonly setLoggedHostEpoch: (epoch: number) => void;
  readonly setLoggedHandoffOutcome: (outcome: RelayHandoffOutcome) => void;
}

export const INVALIDATED_INBOX_QUOTA_OBJECT: Readonly<{ invalidated: true }> = Object.freeze({
  invalidated: true,
});
export const INVALIDATED_INBOX_QUOTA_PAYLOAD = JSON.stringify(INVALIDATED_INBOX_QUOTA_OBJECT);

export class CapacityExceededError extends Error {
  constructor() {
    super("CAPACITY_EXCEEDED");
    this.name = "CapacityExceededError";
  }
}

export function resolveRoomHostEpoch(meta: RoomMeta): number {
  return typeof meta.hostEpoch === "number" && Number.isFinite(meta.hostEpoch) ? meta.hostEpoch : 1;
}

export function jsonResponse(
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

export function normalizeCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  if (cleaned.length < 4 || cleaned.length > 8) return null;
  return cleaned;
}

export function isNonEmptyString(raw: unknown, maxLen = 128): raw is string {
  return typeof raw === "string" && raw.trim().length > 0 && raw.length <= maxLen;
}

function encodeSegment(raw: string): string {
  return encodeURIComponent(raw);
}

export function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === "object" && !Array.isArray(raw);
}

const RESERVED_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_IDENTIFIER_REGEX = /^[A-Za-z0-9_-]+$/;

export function isUnsafeKey(key: string): boolean {
  return RESERVED_KEYS.has(key) || Object.hasOwn(Object.prototype, key);
}

export function isSafeIdentifier(raw: unknown, maxLen = 128): raw is string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > maxLen) return false;
  if (!SAFE_IDENTIFIER_REGEX.test(raw)) return false;
  return !isUnsafeKey(raw);
}

export function getOwn<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

export function hasKickedMessage(messages: Array<{ payload: unknown }> | undefined): boolean {
  if (!messages || messages.length === 0) return false;
  return messages.some(
    (entry) => isPlainObject(entry.payload) && entry.payload["type"] === "KICKED",
  );
}

export function isRejectedJoinAckPayload(payload: unknown): boolean {
  return isPlainObject(payload) && payload["type"] === "JOIN_ACK" && payload["accepted"] === false;
}

export function hasAcceptedJoinAck(messages: Array<{ payload: unknown }> | undefined): boolean {
  if (!messages || messages.length === 0) return false;
  return messages.some(
    (entry) =>
      isPlainObject(entry.payload) &&
      entry.payload["type"] === "JOIN_ACK" &&
      entry.payload["accepted"] !== false,
  );
}

export function hasUnauthorizedWithoutJoinAck(
  messages: Array<{ payload: unknown }> | undefined,
): boolean {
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

export function tokensMatch(provided: unknown, expected: string): boolean {
  if (!isNonEmptyString(provided)) return false;
  const providedBuf = Buffer.from(provided, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (providedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(providedBuf, expectedBuf);
}

export function extractRoomVersion(raw: unknown): number | undefined {
  if (!isPlainObject(raw)) return undefined;
  const version = raw["version"];
  return typeof version === "number" && Number.isFinite(version) ? version : undefined;
}

export function projectRoomForPlayer(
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

export function rateLimitKey(clientIp: string): string {
  return `${RATE_LIMIT_KEY_PREFIX}${clientIp}`;
}

export function clientRegisterIpRateLimitKey(clientIp: string): string {
  return `${CLIENT_REGISTER_IP_RATE_LIMIT_KEY_PREFIX}${clientIp}`;
}

export function clientRegisterRoomIpRateLimitKey(code: string, clientIp: string): string {
  return `room:${code}:ratelimit:reg_ip:${clientIp}`;
}

export function clientSendRateLimitKey(code: string, senderId: string): string {
  return `room:${code}:ratelimit:send:${encodeSegment(senderId)}`;
}

export function clientPollRateLimitKey(code: string, senderId: string): string {
  return `room:${code}:ratelimit:poll:${encodeSegment(senderId)}`;
}

export function hostSendRateLimitKey(code: string): string {
  return `room:${code}:ratelimit:host_send`;
}

export function ipLookupFailureRateLimitKey(clientIp: string): string {
  return `${RATE_LIMIT_GLOBAL_PREFIX}ip_lookup_fail:${clientIp}`;
}

export function inboxQuotaKey(code: string): string {
  return `room:${code}:inbox_quota`;
}

export function roomSeqKey(code: string): string {
  return `room:${code}:seq`;
}

export function roomOutboxCountKey(code: string): string {
  return `room:${code}:outbox_count`;
}

export function senderOutboxCountKey(code: string, senderId: string): string {
  return `room:${code}:outbox_count:${encodeSegment(senderId)}`;
}

export function buildCasWriteOptions(
  existing: { etag?: string } | null,
): BlobSetOptions | undefined {
  if (existing === null) {
    return { onlyIfNew: true };
  }
  return existing.etag !== undefined ? { onlyIfMatch: existing.etag } : undefined;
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

export function buildInboxQuotaFromKeys(
  code: string,
  blobs: Array<{ key: string }>,
): RoomInboxQuota {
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

export function parseInboxQuotaObject(raw: unknown): RoomInboxQuota | null {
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

export function incrementInboxQuota(quota: RoomInboxQuota, senderTag: string): RoomInboxQuota {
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

export function decrementInboxQuota(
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

export function roomPrefix(code: string): string {
  return `${ROOM_KEY_PREFIX}${code}:`;
}

export function closedRoomKey(code: string): string {
  return `${CLOSED_ROOM_KEY_PREFIX}${code}`;
}

export function broadcastKey(code: string): string {
  return `room:${code}:broadcast`;
}

export function reactionsKey(code: string): string {
  return `room:${code}:reactions`;
}

export function metaKey(code: string): string {
  return `room:${code}:meta`;
}

export function inboxPrefix(code: string): string {
  return `room:${code}:inbox:`;
}

export function inboxItemKey(code: string, id: string): string {
  return `room:${code}:inbox:${id}`;
}

export function roomOutboxPrefix(code: string): string {
  return `room:${code}:outbox:`;
}

export function outboxPrefix(code: string, senderId: string): string {
  return `room:${code}:outbox:${encodeSegment(senderId)}:`;
}

export function outboxItemKey(code: string, senderId: string, id: string): string {
  return `room:${code}:outbox:${encodeSegment(senderId)}:${id}`;
}

export function snapshotPrefix(code: string): string {
  return `room:${code}:snapshot:`;
}

export function snapshotKey(code: string, senderId: string): string {
  return `room:${code}:snapshot:${encodeSegment(senderId)}`;
}

export function clientTokenPrefix(code: string): string {
  return `room:${code}:client:`;
}

export function clientTokenKey(code: string, senderId: string): string {
  return `room:${code}:client:${encodeSegment(senderId)}`;
}

export function senderIndexKey(code: string): string {
  return `room:${code}:senders`;
}

export function extractSenderIdFromClientTokenKey(code: string, key: string): string | null {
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

export function presencePrefix(code: string): string {
  return `room:${code}:presence:`;
}

export function presenceSenderPrefix(code: string, senderId: string): string {
  return `room:${code}:presence:${encodeSegment(senderId)}:`;
}

export function presenceKey(code: string, senderId: string, lastSeen: number): string {
  return `room:${code}:presence:${encodeSegment(senderId)}:${lastSeen}`;
}

export function parsePresenceKey(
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

export function senderInboxTag(senderId: string): string {
  return createHash("sha256").update(senderId).digest("hex").slice(0, 16);
}

export function serializedByteLength(raw: string): number {
  return Buffer.byteLength(raw, "utf8");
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

export function extractAckIds(raw: unknown, maxCount: number): string[] {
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

export function parseJson<T>(raw: string | null): T | null {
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

export function storeGetObject<T>(store: BlobStoreLike, key: string): Promise<T | null> {
  if (typeof store.getObject === "function") {
    return store.getObject<T>(key);
  }
  return store.get(key).then((raw) => parseJson<T>(raw));
}

export function storeGetObjectWithMetadata<T>(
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

export interface SharedCounterEntry {
  value: number;
  expiresAt?: number;
}

export function storeSetObject<T>(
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

function storeMget(store: BlobStoreLike, keys: readonly string[]): Promise<Array<string | null>> {
  if (keys.length === 0) {
    return Promise.resolve([]);
  }
  if (typeof store.mget === "function") {
    return store.mget(keys);
  }
  return Promise.all(keys.map((key) => store.get(key)));
}

export function storeMgetObjects<T>(
  store: BlobStoreLike,
  keys: readonly string[],
): Promise<Array<T | null>> {
  if (keys.length === 0) {
    return Promise.resolve([]);
  }
  if (typeof store.mgetObjects === "function") {
    return store.mgetObjects<T>(keys);
  }
  if (typeof store.mget === "function") {
    return storeMget(store, keys).then((values) => values.map((raw) => parseJson<T>(raw)));
  }
  return Promise.all(keys.map((key) => storeGetObject<T>(store, key)));
}

export async function storeMdel(store: BlobStoreLike, keys: readonly string[]): Promise<void> {
  if (keys.length === 0) {
    return;
  }
  if (typeof store.mdel === "function") {
    await store.mdel(keys);
    return;
  }
  await Promise.all(keys.map((key) => store.delete(key)));
}
