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
export const MAX_SENDERS_PER_ROOM = 40;
export const MAX_REQUEST_BODY_BYTES = 512 * 1024; // 512 KiB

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

// Safe in-memory fallback for local unit tests when Netlify Blobs env is absent
const memoryStoreMap = new Map<string, string>();

const memoryStore: BlobStoreLike = {
  async get(key: string): Promise<string | null> {
    return memoryStoreMap.get(key) ?? null;
  },
  async set(key: string, value: string, options?: { onlyIfNew?: boolean }): Promise<boolean> {
    if (options?.onlyIfNew && memoryStoreMap.has(key)) {
      return false;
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

function removeSenderSlot(room: StoredRoomState, senderId: string): void {
  delete room.clientTokensBySender[senderId];
  delete room.outboxByPlayer[senderId];
  delete room.latestRoomBySender[senderId];
  if (room.latestSenderToPlayer) {
    delete room.latestSenderToPlayer[senderId];
  }
}

function hasKickedMessage(messages: OutboxMessage[] | undefined): boolean {
  if (!messages || messages.length === 0) return false;
  return messages.some(
    (entry) => isPlainObject(entry.payload) && entry.payload["type"] === "KICKED",
  );
}

function reclaimKickedSenderSlots(room: StoredRoomState): void {
  for (const registeredSenderId of Object.keys(room.clientTokensBySender)) {
    if (hasKickedMessage(getOwn(room.outboxByPlayer, registeredSenderId))) {
      removeSenderSlot(room, registeredSenderId);
    }
  }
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

async function loadRoom(store: BlobStoreLike, code: string): Promise<StoredRoomState | null> {
  const raw = await store.get(roomKey(code));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as StoredRoomState;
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
    const rawText = await req.text();
    if (Buffer.byteLength(rawText, "utf8") > MAX_REQUEST_BODY_BYTES) {
      return jsonResponse({ ok: false, error: "PAYLOAD_TOO_LARGE" }, 413);
    }
    const parsed: unknown = JSON.parse(rawText);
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
        const raced = await loadRoom(store, code);
        if (raced && tokensMatch(hostToken, raced.hostToken)) {
          await saveRoom(store, code, raced);
          return jsonResponse({ ok: true });
        }
        return jsonResponse({ ok: false, error: "ROOM_ALREADY_EXISTS" }, 409);
      }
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
          let subCount = 0;
          for (const [playerId, sub] of Object.entries(playerCurrentSubmissions)) {
            if (isUnsafeKey(playerId)) continue;
            if (subCount >= MAX_SENDERS_PER_ROOM) break;
            cleanSubs[playerId] = sub;
            subCount += 1;
          }
        }
        room.latestPlayerSubmissions = cleanSubs;

        const cleanSenderMap: Record<string, string> = {};
        if (isPlainObject(senderToPlayerId)) {
          let senderCount = 0;
          for (const [senderId, playerId] of Object.entries(senderToPlayerId)) {
            if (isUnsafeKey(senderId) || typeof playerId !== "string" || !playerId) {
              continue;
            }
            if (senderCount >= MAX_SENDERS_PER_ROOM) break;
            cleanSenderMap[senderId] = playerId;
            senderCount += 1;
          }
        }
        room.latestSenderToPlayer = cleanSenderMap;
        room.latestRoomVersion = extractRoomVersion(baseRoom);
        room.latestRoomBySender = {};
      } else if (isPlainObject(perSenderRooms)) {
        let legacyVersion: number | undefined;
        const nextMap: Record<string, RoomSnapshotEntry> = {};
        let senderCount = 0;
        for (const [senderId, sanitized] of Object.entries(perSenderRooms)) {
          if (isUnsafeKey(senderId)) continue;
          if (senderCount >= MAX_SENDERS_PER_ROOM) break;
          nextMap[senderId] = { room: sanitized, serverNow };
          senderCount += 1;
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

      if (!isNonEmptyString(senderId) || isUnsafeKey(senderId) || payload === undefined) {
        return jsonResponse({ ok: false, error: "INVALID_PAYLOAD" }, 400);
      }

      const room = await loadRoom(store, code);
      if (!room) {
        return jsonResponse({ ok: false, error: "ROOM_NOT_FOUND" }, 404);
      }

      const existingToken = getOwn(room.clientTokensBySender, senderId);
      let issuedToken: string | undefined;
      if (existingToken === undefined) {
        if (Object.keys(room.clientTokensBySender).length >= MAX_SENDERS_PER_ROOM) {
          reclaimKickedSenderSlots(room);
        }
        if (Object.keys(room.clientTokensBySender).length >= MAX_SENDERS_PER_ROOM) {
          return jsonResponse({ ok: false, error: "ROOM_FULL" }, 429);
        }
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
      if (isPlainObject(payload) && payload["type"] === "LEAVE") {
        removeSenderSlot(room, senderId);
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
      const deliveredKick = hasKickedMessage(messages);

      if (deliveredKick) {
        removeSenderSlot(room, senderId);
        await saveRoom(store, code, room);
      } else if (afterSeq > 0 && outbox.some((m) => m.seq <= afterSeq)) {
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
