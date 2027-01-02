import { logRelayDiagnostic } from "../relayLogger.js";
import { resolveRateLimitWindowMs } from "./streamRateLimit.js";
import {
  CLOSED_ROOM_KEY_PREFIX,
  CLOSED_ROOM_TOMBSTONE_TTL_MS,
  type ClosedRoomTombstone,
  isPlainObject,
  parseJson,
  RATE_LIMIT_GLOBAL_PREFIX,
  type RateLimitBucket,
  ROOM_KEY_PREFIX,
  type RoomMeta,
} from "./types.js";

export interface MemoryBlobEntry {
  value?: string;
  objectValue?: unknown;
  hasObjectValue: boolean;
  etag: string;
  updatedAt?: number;
  expiresAt?: number;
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
export const memoryStoreMap = new Map<string, MemoryBlobEntry>();
export const roomKeyIndexes = new Map<string, RoomKeyIndex>();
export const roomMetaCodes = new Set<string>();
export const rateLimitKeys = new Set<string>();
export const closedRoomKeys = new Set<string>();

let memoryEtagCounter = 0;
let memoryStoreSetCount = 0;

export function nextMemoryEtag(): string {
  memoryEtagCounter += 1;
  return `"mem-${memoryEtagCounter}"`;
}

export function incrementMemoryStoreSetCount(): void {
  memoryStoreSetCount += 1;
}

export function getMemoryStoreSetCount(): number {
  return memoryStoreSetCount;
}

export function resetMemoryStoreIndexState(): void {
  memoryStoreMap.clear();
  roomKeyIndexes.clear();
  roomMetaCodes.clear();
  rateLimitKeys.clear();
  closedRoomKeys.clear();
  memoryEtagCounter = 0;
  memoryStoreSetCount = 0;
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

export function indexMemoryKey(key: string): void {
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
  const windowMs = resolveRateLimitWindowMs(key);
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

export function setMemoryEntry(key: string, entry: MemoryBlobEntry): void {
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

export function deleteMemoryEntry(key: string): boolean {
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

export function listMemoryKeys(prefix: string): string[] {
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

export function extractRoomCodeFromMetaKey(key: string): string | null {
  if (!key.startsWith(ROOM_KEY_PREFIX) || !key.endsWith(ROOM_META_SUFFIX)) {
    return null;
  }
  const code = key.slice(ROOM_KEY_PREFIX.length, -ROOM_META_SUFFIX.length);
  return code.length > 0 && !code.includes(":") ? code : null;
}

export function extractRoomOutboxKeyInfo(key: string): { code: string; bucketKey: string } | null {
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
