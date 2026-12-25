import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Config, Context } from "@netlify/functions";
import { getStore } from "@netlify/blobs";

export const config: Config = {
  path: "/api/room",
};

const STORE_NAME = "namesis-rooms";
const ROOM_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const IDLE_ROOM_TTL_MS = 15 * 60 * 1000; // 15 minutes for rooms with zero joined clients
const MAX_INBOX_SIZE = 200;
const MAX_OUTBOX_PER_SENDER = 50;
const HOST_OPEN_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const HOST_OPEN_RATE_LIMIT_MAX = 10;
const DEFAULT_MAX_MEMORY_ROOMS = 250;
const MAX_MEMORY_RATE_LIMIT_KEYS = 2000;
const ROOM_KEY_PREFIX = "room:";
const RATE_LIMIT_KEY_PREFIX = "ratelimit:host_open:";

interface InboxMessage {
  seq: number;
  senderId: string;
  payload: unknown;
}

interface OutboxMessage {
  seq: number;
  payload: unknown;
}

interface RoomSnapshotEntry {
  room: unknown;
  serverNow: number;
}

interface StoredRoomState {
  hostToken: string;
  updatedAt: number;
  nextInboxSeq: number;
  nextOutboxSeq: number;
  inbox: InboxMessage[];
  outboxByPlayer: Record<string, OutboxMessage[]>;
  latestBaseRoom?: RoomSnapshotEntry;
  latestPlayerSubmissions?: Record<string, unknown>;
  latestSenderToPlayer?: Record<string, string>;
  latestRoomVersion?: number;
  latestRoomBySender: Record<string, RoomSnapshotEntry>;
  clientTokensBySender: Record<string, string>;
}

interface BlobStoreLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options?: { onlyIfNew?: boolean }): Promise<boolean>;
  delete(key: string): Promise<void>;
}

interface RateLimitBucket {
  timestamps: number[];
}

class CapacityExceededError extends Error {
  constructor() {
    super("CAPACITY_EXCEEDED");
    this.name = "CapacityExceededError";
  }
}

// Safe in-memory fallback for local unit tests when Netlify Blobs env is absent
const memoryStoreMap = new Map<string, string>();
let maxMemoryRooms = DEFAULT_MAX_MEMORY_ROOMS;

function getRoomTtlMs(room: Pick<StoredRoomState, "clientTokensBySender">): number {
  const hasJoinedClients =
    Boolean(room.clientTokensBySender) &&
    typeof room.clientTokensBySender === "object" &&
    Object.keys(room.clientTokensBySender).length > 0;
  return hasJoinedClients ? ROOM_TTL_MS : IDLE_ROOM_TTL_MS;
}

function isStoredRoomExpired(raw: string, now: number): boolean {
  try {
    const parsed = JSON.parse(raw) as Partial<StoredRoomState>;
    if (!parsed || typeof parsed.hostToken !== "string" || typeof parsed.updatedAt !== "number") {
      return true;
    }
    const ttlMs = getRoomTtlMs({
      clientTokensBySender:
        parsed.clientTokensBySender && typeof parsed.clientTokensBySender === "object"
          ? parsed.clientTokensBySender
          : {},
    });
    return now - parsed.updatedAt > ttlMs;
  } catch {
    return true;
  }
}

function isRateLimitBucketExpired(raw: string, now: number): boolean {
  try {
    const parsed = JSON.parse(raw) as Partial<RateLimitBucket>;
    if (!parsed || !Array.isArray(parsed.timestamps)) {
      return true;
    }
    return !parsed.timestamps.some(
      (ts) =>
        typeof ts === "number" && Number.isFinite(ts) && now - ts < HOST_OPEN_RATE_LIMIT_WINDOW_MS,
    );
  } catch {
    return true;
  }
}

function countMemoryKeysWithPrefix(prefix: string): number {
  let count = 0;
  for (const key of memoryStoreMap.keys()) {
    if (key.startsWith(prefix)) {
      count += 1;
    }
  }
  return count;
}

function pruneExpiredMemoryEntries(now: number): void {
  for (const [key, raw] of memoryStoreMap.entries()) {
    if (key.startsWith(ROOM_KEY_PREFIX)) {
      if (isStoredRoomExpired(raw, now)) {
        memoryStoreMap.delete(key);
      }
    } else if (key.startsWith(RATE_LIMIT_KEY_PREFIX)) {
      if (isRateLimitBucketExpired(raw, now)) {
        memoryStoreMap.delete(key);
      }
    }
  }
}

const memoryStore: BlobStoreLike = {
  async get(key: string): Promise<string | null> {
    return memoryStoreMap.get(key) ?? null;
  },
  async set(key: string, value: string, options?: { onlyIfNew?: boolean }): Promise<boolean> {
    const now = Date.now();
    if (key.startsWith(ROOM_KEY_PREFIX)) {
      const existingRaw = memoryStoreMap.get(key);
      if (existingRaw !== undefined) {
        if (isStoredRoomExpired(existingRaw, now)) {
          memoryStoreMap.delete(key);
        } else if (options?.onlyIfNew) {
          return false;
        } else {
          memoryStoreMap.set(key, value);
          return true;
        }
      }
      if (countMemoryKeysWithPrefix(ROOM_KEY_PREFIX) >= maxMemoryRooms) {
        pruneExpiredMemoryEntries(now);
        if (countMemoryKeysWithPrefix(ROOM_KEY_PREFIX) >= maxMemoryRooms) {
          throw new CapacityExceededError();
        }
      }
      memoryStoreMap.set(key, value);
      return true;
    }

    if (options?.onlyIfNew && memoryStoreMap.has(key)) {
      return false;
    }

    if (
      key.startsWith(RATE_LIMIT_KEY_PREFIX) &&
      !memoryStoreMap.has(key) &&
      countMemoryKeysWithPrefix(RATE_LIMIT_KEY_PREFIX) >= MAX_MEMORY_RATE_LIMIT_KEYS
    ) {
      pruneExpiredMemoryEntries(now);
      if (countMemoryKeysWithPrefix(RATE_LIMIT_KEY_PREFIX) >= MAX_MEMORY_RATE_LIMIT_KEYS) {
        for (const existingKey of memoryStoreMap.keys()) {
          if (existingKey.startsWith(RATE_LIMIT_KEY_PREFIX)) {
            memoryStoreMap.delete(existingKey);
            break;
          }
        }
      }
    }

    memoryStoreMap.set(key, value);
    return true;
  },
  async delete(key: string): Promise<void> {
    memoryStoreMap.delete(key);
  },
};

export function resetMemoryStoreForTests(): void {
  memoryStoreMap.clear();
  maxMemoryRooms = DEFAULT_MAX_MEMORY_ROOMS;
}

export function setMaxMemoryRoomsForTests(limit: number): void {
  maxMemoryRooms = Math.max(1, Math.floor(limit));
}

function resolveStore(): BlobStoreLike {
  try {
    const store = getStore(STORE_NAME);
    return {
      async get(key: string): Promise<string | null> {
        const val = await store.get(key, { type: "text" });
        return typeof val === "string" ? val : null;
      },
      async set(key: string, value: string, options?: { onlyIfNew?: boolean }): Promise<boolean> {
        const result = options?.onlyIfNew
          ? await store.set(key, value, { onlyIfNew: true })
          : await store.set(key, value);
        return result.modified;
      },
      async delete(key: string): Promise<void> {
        await store.delete(key);
      },
    };
  } catch {
    return memoryStore;
  }
}

function jsonResponse(
  body: Record<string, unknown>,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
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

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === "object" && !Array.isArray(raw);
}

function isUnsafeKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

function getOwn<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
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
    const ownSub = playerSubmissions ? getOwn(playerSubmissions, playerId) : undefined;
    const filteredRoundSubs: Record<string, unknown> =
      ownSub !== undefined ? { [playerId]: ownSub } : {};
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

function roomKey(code: string): string {
  return `${ROOM_KEY_PREFIX}${code}`;
}

function rateLimitKey(clientIp: string): string {
  return `${RATE_LIMIT_KEY_PREFIX}${clientIp}`;
}

function normalizeClientIp(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  const sanitized = trimmed.replace(/[^a-z0-9.:_-]/g, "").slice(0, 64);
  return sanitized.length > 0 ? sanitized : null;
}

function extractClientIp(req: Request, context?: Context): string {
  return (
    normalizeClientIp(context?.ip) ??
    normalizeClientIp(req.headers.get("x-nf-client-connection-ip")) ??
    "unknown"
  );
}

async function loadActiveRateLimitTimestamps(
  store: BlobStoreLike,
  clientIp: string,
  now: number,
): Promise<number[]> {
  const key = rateLimitKey(clientIp);
  const raw = await store.get(key);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as Partial<RateLimitBucket>;
    if (!parsed || !Array.isArray(parsed.timestamps)) {
      await store.delete(key);
      return [];
    }
    const active = parsed.timestamps
      .filter(
        (ts): ts is number =>
          typeof ts === "number" &&
          Number.isFinite(ts) &&
          now - ts < HOST_OPEN_RATE_LIMIT_WINDOW_MS,
      )
      .sort((a, b) => a - b);
    if (active.length === 0) {
      await store.delete(key);
    }
    return active;
  } catch {
    await store.delete(key);
    return [];
  }
}

async function checkHostOpenRateLimit(
  store: BlobStoreLike,
  clientIp: string,
  now: number,
): Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }> {
  const active = await loadActiveRateLimitTimestamps(store, clientIp, now);
  if (active.length >= HOST_OPEN_RATE_LIMIT_MAX) {
    const oldest = active[0] ?? now;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((oldest + HOST_OPEN_RATE_LIMIT_WINDOW_MS - now) / 1000),
    );
    return { allowed: false, retryAfterSeconds };
  }
  return { allowed: true };
}

async function recordHostOpenCreation(
  store: BlobStoreLike,
  clientIp: string,
  now: number,
): Promise<void> {
  const active = await loadActiveRateLimitTimestamps(store, clientIp, now);
  active.push(now);
  const bounded =
    active.length > HOST_OPEN_RATE_LIMIT_MAX
      ? active.slice(active.length - HOST_OPEN_RATE_LIMIT_MAX)
      : active;
  await store.set(rateLimitKey(clientIp), JSON.stringify({ timestamps: bounded }));
}

async function loadRoom(store: BlobStoreLike, code: string): Promise<StoredRoomState | null> {
  const raw = await store.get(roomKey(code));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as StoredRoomState;
    if (!parsed || typeof parsed.hostToken !== "string" || typeof parsed.updatedAt !== "number") {
      await store.delete(roomKey(code));
      return null;
    }
    if (!parsed.latestRoomBySender || typeof parsed.latestRoomBySender !== "object") {
      parsed.latestRoomBySender = {};
    }
    if (!parsed.clientTokensBySender || typeof parsed.clientTokensBySender !== "object") {
      parsed.clientTokensBySender = {};
    }
    if (Date.now() - parsed.updatedAt > getRoomTtlMs(parsed)) {
      await store.delete(roomKey(code));
      return null;
    }
    return parsed;
  } catch {
    await store.delete(roomKey(code));
    return null;
  }
}

async function saveRoom(store: BlobStoreLike, code: string, state: StoredRoomState): Promise<void> {
  state.updatedAt = Date.now();
  await store.set(roomKey(code), JSON.stringify(state));
}

async function createRoomIfAbsent(
  store: BlobStoreLike,
  code: string,
  state: StoredRoomState,
): Promise<boolean> {
  state.updatedAt = Date.now();
  return store.set(roomKey(code), JSON.stringify(state), { onlyIfNew: true });
}

type HostRoomAuthResult = { ok: true; room: StoredRoomState } | { ok: false; response: Response };

async function loadAuthorizedHostRoom(
  store: BlobStoreLike,
  code: string,
  hostToken: unknown,
  missingResponse?: () => Response,
): Promise<HostRoomAuthResult> {
  const room = await loadRoom(store, code);
  if (!room) {
    return {
      ok: false,
      response: missingResponse
        ? missingResponse()
        : jsonResponse({ ok: false, error: "ROOM_NOT_FOUND" }, 404),
    };
  }
  if (!tokensMatch(hostToken, room.hostToken)) {
    return {
      ok: false,
      response: jsonResponse({ ok: false, error: "FORBIDDEN" }, 403),
    };
  }
  return { ok: true, room };
}

export default async function handler(req: Request, context?: Context): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Cache-Control": "no-store",
      },
    });
  }

  if (req.method !== "POST") {
    return jsonResponse({ ok: false, error: "METHOD_NOT_ALLOWED" }, 405);
  }

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonResponse({ ok: false, error: "INVALID_JSON" }, 400);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return jsonResponse({ ok: false, error: "INVALID_JSON" }, 400);
  }

  const action = body["action"];
  const code = normalizeCode(body["code"]);
  if (!code) {
    return jsonResponse({ ok: false, error: "INVALID_ROOM_CODE" }, 400);
  }

  const store = resolveStore();

  switch (action) {
    case "host_open": {
      const hostToken = body["hostToken"];
      if (!isNonEmptyString(hostToken)) {
        return jsonResponse({ ok: false, error: "INVALID_HOST_TOKEN" }, 400);
      }

      const existing = await loadRoom(store, code);
      if (existing) {
        if (!tokensMatch(hostToken, existing.hostToken)) {
          return jsonResponse({ ok: false, error: "ROOM_ALREADY_EXISTS" }, 409);
        }
        // Idempotent refresh from the same hostToken without wiping active queues
        await saveRoom(store, code, existing);
        return jsonResponse({ ok: true });
      }

      const now = Date.now();
      const clientIp = extractClientIp(req, context);
      const rateLimit = await checkHostOpenRateLimit(store, clientIp, now);
      if (!rateLimit.allowed) {
        return jsonResponse({ ok: false, error: "RATE_LIMITED" }, 429, {
          "Retry-After": String(rateLimit.retryAfterSeconds),
        });
      }

      const fresh: StoredRoomState = {
        hostToken,
        updatedAt: now,
        nextInboxSeq: 1,
        nextOutboxSeq: 1,
        inbox: [],
        outboxByPlayer: {},
        latestRoomBySender: {},
        clientTokensBySender: {},
      };
      let created: boolean;
      try {
        created = await createRoomIfAbsent(store, code, fresh);
      } catch (err) {
        if (err instanceof CapacityExceededError) {
          return jsonResponse({ ok: false, error: "CAPACITY_EXCEEDED" }, 503);
        }
        throw err;
      }
      if (!created) {
        // Another concurrent host_open won the create race; verify ownership
        const raced = await loadRoom(store, code);
        if (raced && tokensMatch(hostToken, raced.hostToken)) {
          await saveRoom(store, code, raced);
          return jsonResponse({ ok: true });
        }
        return jsonResponse({ ok: false, error: "ROOM_ALREADY_EXISTS" }, 409);
      }
      await recordHostOpenCreation(store, clientIp, now);
      return jsonResponse({ ok: true });
    }

    case "host_poll": {
      const hostToken = body["hostToken"];
      const afterSeq =
        typeof body["afterSeq"] === "number" && Number.isFinite(body["afterSeq"])
          ? body["afterSeq"]
          : 0;

      const auth = await loadAuthorizedHostRoom(store, code, hostToken);
      if (!auth.ok) return auth.response;
      const { room } = auth;

      const messages = room.inbox.filter((m) => m.seq > afterSeq);
      if (afterSeq > 0 && room.inbox.some((m) => m.seq <= afterSeq)) {
        room.inbox = room.inbox.filter((m) => m.seq > afterSeq);
        await saveRoom(store, code, room);
      } else {
        // Refresh TTL periodically on poll
        if (Date.now() - room.updatedAt > 60_000) {
          await saveRoom(store, code, room);
        }
      }

      return jsonResponse({ ok: true, messages });
    }

    case "host_send": {
      const hostToken = body["hostToken"];
      const targetSenderId = body["targetSenderId"];
      const payload = body["payload"];

      if (!isNonEmptyString(targetSenderId) || payload === undefined) {
        return jsonResponse({ ok: false, error: "INVALID_PAYLOAD" }, 400);
      }

      const auth = await loadAuthorizedHostRoom(store, code, hostToken);
      if (!auth.ok) return auth.response;
      const { room } = auth;

      const seq = room.nextOutboxSeq++;
      const queue = getOwn(room.outboxByPlayer, targetSenderId) ?? [];
      queue.push({ seq, payload });
      if (queue.length > MAX_OUTBOX_PER_SENDER) {
        queue.splice(0, queue.length - MAX_OUTBOX_PER_SENDER);
      }
      room.outboxByPlayer[targetSenderId] = queue;
      await saveRoom(store, code, room);

      return jsonResponse({ ok: true, seq });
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

      const auth = await loadAuthorizedHostRoom(store, code, hostToken);
      if (!auth.ok) return auth.response;
      const { room } = auth;

      if (isPlainObject(baseRoom)) {
        room.latestBaseRoom = { room: baseRoom, serverNow };
        const cleanSubs: Record<string, unknown> = {};
        if (isPlainObject(playerCurrentSubmissions)) {
          for (const [playerId, sub] of Object.entries(playerCurrentSubmissions)) {
            if (isUnsafeKey(playerId)) continue;
            cleanSubs[playerId] = sub;
          }
        }
        room.latestPlayerSubmissions = cleanSubs;

        const cleanSenderMap: Record<string, string> = {};
        if (isPlainObject(senderToPlayerId)) {
          for (const [senderId, playerId] of Object.entries(senderToPlayerId)) {
            if (isUnsafeKey(senderId) || typeof playerId !== "string" || !playerId) {
              continue;
            }
            cleanSenderMap[senderId] = playerId;
          }
        }
        room.latestSenderToPlayer = cleanSenderMap;
        room.latestRoomVersion = extractRoomVersion(baseRoom);
        room.latestRoomBySender = {};
      } else if (isPlainObject(perSenderRooms)) {
        let legacyVersion: number | undefined;
        const nextMap: Record<string, RoomSnapshotEntry> = {};
        for (const [senderId, sanitized] of Object.entries(perSenderRooms)) {
          if (isUnsafeKey(senderId)) continue;
          nextMap[senderId] = { room: sanitized, serverNow };
          if (legacyVersion === undefined) {
            legacyVersion = extractRoomVersion(sanitized);
          }
        }
        room.latestRoomBySender = nextMap;
        room.latestRoomVersion = legacyVersion;
        room.latestBaseRoom = undefined;
        room.latestPlayerSubmissions = undefined;
        room.latestSenderToPlayer = undefined;
      }
      await saveRoom(store, code, room);
      return jsonResponse({ ok: true });
    }

    case "host_close": {
      const hostToken = body["hostToken"];
      const auth = await loadAuthorizedHostRoom(store, code, hostToken, () =>
        jsonResponse({ ok: true }),
      );
      if (!auth.ok) return auth.response;
      await store.delete(roomKey(code));
      return jsonResponse({ ok: true });
    }

    case "client_send": {
      const senderId = body["senderId"];
      const clientToken = body["clientToken"];
      const payload = body["payload"];

      if (!isNonEmptyString(senderId) || payload === undefined) {
        return jsonResponse({ ok: false, error: "INVALID_PAYLOAD" }, 400);
      }

      const room = await loadRoom(store, code);
      if (!room) {
        return jsonResponse({ ok: false, error: "ROOM_NOT_FOUND" }, 404);
      }

      const existingToken = getOwn(room.clientTokensBySender, senderId);
      let issuedToken: string | undefined;
      if (existingToken === undefined) {
        issuedToken = randomBytes(32).toString("hex");
        room.clientTokensBySender[senderId] = issuedToken;
      } else if (!tokensMatch(clientToken, existingToken)) {
        return jsonResponse({ ok: false, error: "FORBIDDEN" }, 403);
      }

      const seq = room.nextInboxSeq++;
      room.inbox.push({ seq, senderId, payload });
      if (room.inbox.length > MAX_INBOX_SIZE) {
        room.inbox.splice(0, room.inbox.length - MAX_INBOX_SIZE);
      }
      await saveRoom(store, code, room);

      return jsonResponse(
        issuedToken !== undefined ? { ok: true, seq, clientToken: issuedToken } : { ok: true, seq },
      );
    }

    case "client_poll": {
      const senderId = body["senderId"];
      const clientToken = body["clientToken"];
      const afterSeq =
        typeof body["afterSeq"] === "number" && Number.isFinite(body["afterSeq"])
          ? body["afterSeq"]
          : 0;
      const sinceVersion =
        typeof body["sinceVersion"] === "number" && Number.isFinite(body["sinceVersion"])
          ? body["sinceVersion"]
          : null;

      if (!isNonEmptyString(senderId)) {
        return jsonResponse({ ok: false, error: "INVALID_SENDER" }, 400);
      }

      const room = await loadRoom(store, code);
      if (!room) {
        return jsonResponse({ ok: false, error: "ROOM_NOT_FOUND" }, 404);
      }

      const expectedToken = getOwn(room.clientTokensBySender, senderId);
      if (!expectedToken || !tokensMatch(clientToken, expectedToken)) {
        return jsonResponse({ ok: false, error: "FORBIDDEN" }, 403);
      }

      const outbox = getOwn(room.outboxByPlayer, senderId) ?? [];
      const messages = outbox.filter((m) => m.seq > afterSeq);

      if (afterSeq > 0 && outbox.some((m) => m.seq <= afterSeq)) {
        room.outboxByPlayer[senderId] = outbox.filter((m) => m.seq > afterSeq);
        await saveRoom(store, code, room);
      }

      let roomSync: RoomSnapshotEntry | null = null;
      if (room.latestBaseRoom) {
        const boundPlayerId = room.latestSenderToPlayer
          ? getOwn(room.latestSenderToPlayer, senderId)
          : undefined;
        if (boundPlayerId) {
          const storedVersion =
            typeof room.latestRoomVersion === "number"
              ? room.latestRoomVersion
              : extractRoomVersion(room.latestBaseRoom.room);

          const isUpToDate =
            sinceVersion !== null && storedVersion !== undefined && sinceVersion >= storedVersion;

          if (!isUpToDate) {
            const projected = projectRoomForPlayer(
              room.latestBaseRoom.room,
              room.latestPlayerSubmissions,
              boundPlayerId,
            );
            if (projected) {
              roomSync = {
                room: projected,
                serverNow: room.latestBaseRoom.serverNow,
              };
            }
          }
        }
      } else {
        const senderEntry = getOwn(room.latestRoomBySender, senderId) ?? null;
        if (senderEntry) {
          const storedVersion =
            typeof room.latestRoomVersion === "number"
              ? room.latestRoomVersion
              : extractRoomVersion(senderEntry.room);

          const isUpToDate =
            sinceVersion !== null && storedVersion !== undefined && sinceVersion >= storedVersion;

          if (!isUpToDate) {
            roomSync = senderEntry;
          }
        }
      }

      return jsonResponse({
        ok: true,
        messages,
        roomSync,
      });
    }

    default:
      return jsonResponse({ ok: false, error: "UNKNOWN_ACTION" }, 400);
  }
}
