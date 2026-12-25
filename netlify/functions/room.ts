import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Config, Context } from "@netlify/functions";
import { getStore } from "@netlify/blobs";

export const config: Config = {
  path: "/api/room",
};

const STORE_NAME = "namesis-rooms";
const ROOM_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const MAX_INBOX_SIZE = 200;
const MAX_OUTBOX_PER_SENDER = 50;
const MAX_CAS_RETRIES = 5;
const CAS_RETRY_MIN_JITTER_MS = 5;
const CAS_RETRY_MAX_JITTER_MS = 20;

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

export interface BlobGetWithMetadataResult {
  data: string;
  etag?: string;
}

export interface BlobSetOptions {
  onlyIfNew?: boolean;
  onlyIfMatch?: string;
}

export interface BlobStoreLike {
  get(key: string): Promise<string | null>;
  getWithMetadata(key: string): Promise<BlobGetWithMetadataResult | null>;
  set(key: string, value: string, options?: BlobSetOptions): Promise<boolean>;
  delete(key: string): Promise<void>;
}

interface MemoryBlobEntry {
  value: string;
  etag: string;
}

// Safe in-memory fallback for local unit tests when Netlify Blobs env is absent
const memoryStoreMap = new Map<string, MemoryBlobEntry>();
let memoryEtagCounter = 0;
let storeOverrideForTests: BlobStoreLike | null = null;

function nextMemoryEtag(): string {
  memoryEtagCounter += 1;
  return `"mem-${memoryEtagCounter}"`;
}

const memoryStore: BlobStoreLike = {
  async get(key: string): Promise<string | null> {
    return memoryStoreMap.get(key)?.value ?? null;
  },
  async getWithMetadata(key: string): Promise<BlobGetWithMetadataResult | null> {
    const entry = memoryStoreMap.get(key);
    if (!entry) return null;
    return { data: entry.value, etag: entry.etag };
  },
  async set(key: string, value: string, options?: BlobSetOptions): Promise<boolean> {
    const existing = memoryStoreMap.get(key);
    if (options?.onlyIfNew && existing !== undefined) {
      return false;
    }
    if (options?.onlyIfMatch !== undefined) {
      if (!existing || existing.etag !== options.onlyIfMatch) {
        return false;
      }
    }
    memoryStoreMap.set(key, { value, etag: nextMemoryEtag() });
    return true;
  },
  async delete(key: string): Promise<void> {
    memoryStoreMap.delete(key);
  },
};

export function resetMemoryStoreForTests(): void {
  memoryStoreMap.clear();
  memoryEtagCounter = 0;
  storeOverrideForTests = null;
}

export function setStoreForTests(store: BlobStoreLike | null): void {
  storeOverrideForTests = store;
}

function resolveStore(): BlobStoreLike {
  if (storeOverrideForTests) {
    return storeOverrideForTests;
  }
  try {
    const store = getStore(STORE_NAME);
    return {
      async get(key: string): Promise<string | null> {
        const val = await store.get(key, { type: "text" });
        return typeof val === "string" ? val : null;
      },
      async getWithMetadata(key: string): Promise<BlobGetWithMetadataResult | null> {
        const res = await store.getWithMetadata(key, { type: "text" });
        if (!res || typeof res.data !== "string") return null;
        return { data: res.data, etag: res.etag };
      },
      async set(key: string, value: string, options?: BlobSetOptions): Promise<boolean> {
        if (options?.onlyIfNew) {
          const result = await store.set(key, value, { onlyIfNew: true });
          return result.modified;
        }
        if (options?.onlyIfMatch !== undefined) {
          const result = await store.set(key, value, { onlyIfMatch: options.onlyIfMatch });
          return result.modified;
        }
        const result = await store.set(key, value);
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

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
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
  return `room:${code}`;
}

interface LoadedRoom {
  room: StoredRoomState;
  etag?: string;
}

async function loadRoomWithEtag(store: BlobStoreLike, code: string): Promise<LoadedRoom | null> {
  const entry = await store.getWithMetadata(roomKey(code));
  if (!entry) return null;
  try {
    const parsed = JSON.parse(entry.data) as StoredRoomState;
    if (!parsed || typeof parsed.hostToken !== "string" || typeof parsed.updatedAt !== "number") {
      await store.delete(roomKey(code));
      return null;
    }
    if (Date.now() - parsed.updatedAt > ROOM_TTL_MS) {
      await store.delete(roomKey(code));
      return null;
    }
    if (!parsed.latestRoomBySender || typeof parsed.latestRoomBySender !== "object") {
      parsed.latestRoomBySender = {};
    }
    if (!parsed.clientTokensBySender || typeof parsed.clientTokensBySender !== "object") {
      parsed.clientTokensBySender = {};
    }
    return { room: parsed, etag: entry.etag };
  } catch {
    await store.delete(roomKey(code));
    return null;
  }
}

async function saveRoomIfMatch(
  store: BlobStoreLike,
  code: string,
  state: StoredRoomState,
  etag: string | undefined,
): Promise<boolean> {
  state.updatedAt = Date.now();
  return store.set(
    roomKey(code),
    JSON.stringify(state),
    etag !== undefined ? { onlyIfMatch: etag } : undefined,
  );
}

async function createRoomIfAbsent(
  store: BlobStoreLike,
  code: string,
  state: StoredRoomState,
): Promise<boolean> {
  state.updatedAt = Date.now();
  return store.set(roomKey(code), JSON.stringify(state), { onlyIfNew: true });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runWithCasRetry(
  operation: () => Promise<{ committed: true; response: Response } | { committed: false }>,
): Promise<Response> {
  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
    const result = await operation();
    if (result.committed) {
      return result.response;
    }
    if (attempt < MAX_CAS_RETRIES - 1) {
      const jitterMs =
        CAS_RETRY_MIN_JITTER_MS +
        Math.floor(Math.random() * (CAS_RETRY_MAX_JITTER_MS - CAS_RETRY_MIN_JITTER_MS + 1));
      await sleep(jitterMs);
    }
  }
  return jsonResponse({ ok: false, error: "WRITE_CONFLICT" }, 409);
}

type HostRoomAuthResult =
  { ok: true; room: StoredRoomState; etag?: string } | { ok: false; response: Response };

async function loadAuthorizedHostRoom(
  store: BlobStoreLike,
  code: string,
  hostToken: unknown,
  missingResponse?: () => Response,
): Promise<HostRoomAuthResult> {
  const loaded = await loadRoomWithEtag(store, code);
  if (!loaded) {
    return {
      ok: false,
      response: missingResponse
        ? missingResponse()
        : jsonResponse({ ok: false, error: "ROOM_NOT_FOUND" }, 404),
    };
  }
  if (!tokensMatch(hostToken, loaded.room.hostToken)) {
    return {
      ok: false,
      response: jsonResponse({ ok: false, error: "FORBIDDEN" }, 403),
    };
  }
  return { ok: true, room: loaded.room, etag: loaded.etag };
}

export default async function handler(req: Request, _context?: Context): Promise<Response> {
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

      return runWithCasRetry(async () => {
        const existing = await loadRoomWithEtag(store, code);
        if (existing) {
          if (!tokensMatch(hostToken, existing.room.hostToken)) {
            return {
              committed: true,
              response: jsonResponse({ ok: false, error: "ROOM_ALREADY_EXISTS" }, 409),
            };
          }
          // Idempotent refresh from the same hostToken without wiping active queues
          const saved = await saveRoomIfMatch(store, code, existing.room, existing.etag);
          if (!saved) return { committed: false };
          return { committed: true, response: jsonResponse({ ok: true }) };
        }

        const fresh: StoredRoomState = {
          hostToken,
          updatedAt: Date.now(),
          nextInboxSeq: 1,
          nextOutboxSeq: 1,
          inbox: [],
          outboxByPlayer: {},
          latestRoomBySender: {},
          clientTokensBySender: {},
        };
        const created = await createRoomIfAbsent(store, code, fresh);
        if (!created) {
          // Another concurrent host_open won the create race; verify ownership
          const raced = await loadRoomWithEtag(store, code);
          if (raced && tokensMatch(hostToken, raced.room.hostToken)) {
            const saved = await saveRoomIfMatch(store, code, raced.room, raced.etag);
            if (!saved) return { committed: false };
            return { committed: true, response: jsonResponse({ ok: true }) };
          }
          return {
            committed: true,
            response: jsonResponse({ ok: false, error: "ROOM_ALREADY_EXISTS" }, 409),
          };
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

      return runWithCasRetry(async () => {
        const auth = await loadAuthorizedHostRoom(store, code, hostToken);
        if (!auth.ok) return { committed: true, response: auth.response };
        const { room, etag } = auth;

        const messages = room.inbox.filter((m) => m.seq > afterSeq);
        if (afterSeq > 0 && room.inbox.some((m) => m.seq <= afterSeq)) {
          room.inbox = room.inbox.filter((m) => m.seq > afterSeq);
          const saved = await saveRoomIfMatch(store, code, room, etag);
          if (!saved) return { committed: false };
        } else if (Date.now() - room.updatedAt > 60_000) {
          // Refresh TTL periodically on poll
          const saved = await saveRoomIfMatch(store, code, room, etag);
          if (!saved) return { committed: false };
        }

        return { committed: true, response: jsonResponse({ ok: true, messages }) };
      });
    }

    case "host_send": {
      const hostToken = body["hostToken"];
      const targetSenderId = body["targetSenderId"];
      const payload = body["payload"];

      if (!isNonEmptyString(targetSenderId) || payload === undefined) {
        return jsonResponse({ ok: false, error: "INVALID_PAYLOAD" }, 400);
      }

      return runWithCasRetry(async () => {
        const auth = await loadAuthorizedHostRoom(store, code, hostToken);
        if (!auth.ok) return { committed: true, response: auth.response };
        const { room, etag } = auth;

        const seq = room.nextOutboxSeq++;
        const queue = getOwn(room.outboxByPlayer, targetSenderId) ?? [];
        queue.push({ seq, payload });
        if (queue.length > MAX_OUTBOX_PER_SENDER) {
          queue.splice(0, queue.length - MAX_OUTBOX_PER_SENDER);
        }
        room.outboxByPlayer[targetSenderId] = queue;
        const saved = await saveRoomIfMatch(store, code, room, etag);
        if (!saved) return { committed: false };

        return { committed: true, response: jsonResponse({ ok: true, seq }) };
      });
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

      return runWithCasRetry(async () => {
        const auth = await loadAuthorizedHostRoom(store, code, hostToken);
        if (!auth.ok) return { committed: true, response: auth.response };
        const { room, etag } = auth;

        if (isPlainObject(baseRoom)) {
          const incomingVersion = extractRoomVersion(baseRoom);
          if (
            room.latestRoomVersion !== undefined &&
            incomingVersion !== undefined &&
            incomingVersion < room.latestRoomVersion
          ) {
            return { committed: true, response: jsonResponse({ ok: true, ignored: true }) };
          }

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
          room.latestRoomVersion = incomingVersion;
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
          if (
            room.latestRoomVersion !== undefined &&
            legacyVersion !== undefined &&
            legacyVersion < room.latestRoomVersion
          ) {
            return { committed: true, response: jsonResponse({ ok: true, ignored: true }) };
          }

          room.latestRoomBySender = nextMap;
          room.latestRoomVersion = legacyVersion;
          room.latestBaseRoom = undefined;
          room.latestPlayerSubmissions = undefined;
          room.latestSenderToPlayer = undefined;
        }
        const saved = await saveRoomIfMatch(store, code, room, etag);
        if (!saved) return { committed: false };
        return { committed: true, response: jsonResponse({ ok: true }) };
      });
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

      return runWithCasRetry(async () => {
        const loaded = await loadRoomWithEtag(store, code);
        if (!loaded) {
          return {
            committed: true,
            response: jsonResponse({ ok: false, error: "ROOM_NOT_FOUND" }, 404),
          };
        }
        const { room, etag } = loaded;

        const existingToken = getOwn(room.clientTokensBySender, senderId);
        let issuedToken: string | undefined;
        if (existingToken === undefined) {
          issuedToken = randomBytes(32).toString("hex");
          room.clientTokensBySender[senderId] = issuedToken;
        } else if (!tokensMatch(clientToken, existingToken)) {
          return {
            committed: true,
            response: jsonResponse({ ok: false, error: "FORBIDDEN" }, 403),
          };
        }

        const seq = room.nextInboxSeq++;
        room.inbox.push({ seq, senderId, payload });
        if (room.inbox.length > MAX_INBOX_SIZE) {
          room.inbox.splice(0, room.inbox.length - MAX_INBOX_SIZE);
        }
        const saved = await saveRoomIfMatch(store, code, room, etag);
        if (!saved) return { committed: false };

        return {
          committed: true,
          response: jsonResponse(
            issuedToken !== undefined
              ? { ok: true, seq, clientToken: issuedToken }
              : { ok: true, seq },
          ),
        };
      });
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

      return runWithCasRetry(async () => {
        const loaded = await loadRoomWithEtag(store, code);
        if (!loaded) {
          return {
            committed: true,
            response: jsonResponse({ ok: false, error: "ROOM_NOT_FOUND" }, 404),
          };
        }
        const { room, etag } = loaded;

        const expectedToken = getOwn(room.clientTokensBySender, senderId);
        if (!expectedToken || !tokensMatch(clientToken, expectedToken)) {
          return {
            committed: true,
            response: jsonResponse({ ok: false, error: "FORBIDDEN" }, 403),
          };
        }

        const outbox = getOwn(room.outboxByPlayer, senderId) ?? [];
        const messages = outbox.filter((m) => m.seq > afterSeq);

        if (afterSeq > 0 && outbox.some((m) => m.seq <= afterSeq)) {
          room.outboxByPlayer[senderId] = outbox.filter((m) => m.seq > afterSeq);
          const saved = await saveRoomIfMatch(store, code, room, etag);
          if (!saved) return { committed: false };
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

        return {
          committed: true,
          response: jsonResponse({
            ok: true,
            messages,
            roomSync,
          }),
        };
      });
    }

    default:
      return jsonResponse({ ok: false, error: "UNKNOWN_ACTION" }, 400);
  }
}
