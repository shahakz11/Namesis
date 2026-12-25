import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Config, Context } from "@netlify/functions";
import { getStore } from "@netlify/blobs";
import { isValidClientMessage } from "../../src/types";

export const config: Config = {
  path: "/api/room",
};

const STORE_NAME = "namesis-rooms";
const ROOM_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const META_TTL_REFRESH_MS = 60_000; // 1 minute
const PRESENCE_WRITE_THROTTLE_MS = 3_000; // 3 seconds
const MAX_INBOX_SIZE = 200;
const MAX_INBOX_PER_SENDER = 10;
const MAX_OUTBOX_PER_SENDER = 50;
const MAX_CLIENTS_PER_ROOM = 64;
const MAX_STANDARD_REQUEST_BYTES = 16 * 1024; // 16 KB
const MAX_BROADCAST_REQUEST_BYTES = 256 * 1024; // 256 KB
const MAX_CLIENT_PAYLOAD_BYTES = 1024; // 1 KB
const MAX_HOST_SEND_PAYLOAD_BYTES = 16 * 1024; // 16 KB
const MAX_BROADCAST_STATE_BYTES = 256 * 1024; // 256 KB
const CLIENT_SEND_RATE_WINDOW_MS = 10_000; // 10 seconds
const MAX_CLIENT_SEND_PER_WINDOW = 20;
const HOST_OPEN_RATE_WINDOW_MS = 60_000; // 1 minute
const MAX_HOST_OPEN_PER_WINDOW = 10;
const MAX_RATE_LIMIT_BUCKETS = 1_000;

interface RoomMeta {
  hostToken: string;
  createdAt: number;
  updatedAt: number;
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
}

interface BroadcastState {
  baseRoom: RoomSnapshotEntry;
  playerSubmissions: Record<string, unknown>;
  senderToPlayer: Record<string, string>;
  roomVersion?: number;
}

interface ClientTokenEntry {
  token: string;
}

export interface BlobSetOptions {
  onlyIfNew?: boolean;
}

export interface BlobWriteResult {
  modified: boolean;
}

export interface BlobListResult {
  blobs: Array<{ key: string }>;
}

export interface BlobStoreLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options?: BlobSetOptions): Promise<BlobWriteResult>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string }): Promise<BlobListResult>;
}

// Safe in-memory fallback for local unit tests when Netlify Blobs env is absent
const memoryStoreMap = new Map<string, string>();
let memoryStoreSetCount = 0;

let sortableCounter = 0;
let lastGeneratedSeq = 0;

const hostOpenRateBuckets = new Map<string, number[]>();
const clientSendRateBuckets = new Map<string, number[]>();

const memoryStore: BlobStoreLike = {
  async get(key: string): Promise<string | null> {
    return memoryStoreMap.get(key) ?? null;
  },
  async set(key: string, value: string, options?: BlobSetOptions): Promise<BlobWriteResult> {
    if (options?.onlyIfNew && memoryStoreMap.has(key)) {
      return { modified: false };
    }
    memoryStoreSetCount += 1;
    memoryStoreMap.set(key, value);
    return { modified: true };
  },
  async delete(key: string): Promise<void> {
    memoryStoreMap.delete(key);
  },
  async list(options?: { prefix?: string }): Promise<BlobListResult> {
    const prefix = options?.prefix ?? "";
    const keys: string[] = [];
    for (const key of memoryStoreMap.keys()) {
      if (!prefix || key.startsWith(prefix)) {
        keys.push(key);
      }
    }
    keys.sort();
    return { blobs: keys.map((key) => ({ key })) };
  },
};

export function resetMemoryStoreForTests(): void {
  memoryStoreMap.clear();
  memoryStoreSetCount = 0;
  sortableCounter = 0;
  lastGeneratedSeq = 0;
  hostOpenRateBuckets.clear();
  clientSendRateBuckets.clear();
}

export function listMemoryStoreKeysForTests(prefix = ""): string[] {
  const keys: string[] = [];
  for (const key of memoryStoreMap.keys()) {
    if (!prefix || key.startsWith(prefix)) {
      keys.push(key);
    }
  }
  keys.sort();
  return keys;
}

export function getMemoryStoreSetCountForTests(): number {
  return memoryStoreSetCount;
}

function resolveStore(): BlobStoreLike {
  try {
    const store = getStore(STORE_NAME, { consistency: "strong" });
    return {
      async get(key: string): Promise<string | null> {
        const val = await store.get(key, { type: "text" });
        return typeof val === "string" ? val : null;
      },
      async set(key: string, value: string, options?: BlobSetOptions): Promise<BlobWriteResult> {
        const result = options?.onlyIfNew
          ? await store.set(key, value, { onlyIfNew: true })
          : await store.set(key, value);
        return { modified: result?.modified ?? true };
      },
      async delete(key: string): Promise<void> {
        await store.delete(key);
      },
      async list(options?: { prefix?: string }): Promise<BlobListResult> {
        const result = await store.list({ prefix: options?.prefix });
        return { blobs: result.blobs.map((b) => ({ key: b.key })) };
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

function encodeSegment(raw: string): string {
  return encodeURIComponent(raw);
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

function roomPrefix(code: string): string {
  return `room:${code}:`;
}

function broadcastKey(code: string): string {
  return `room:${code}:broadcast`;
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

function presencePrefix(code: string): string {
  return `room:${code}:presence:`;
}

function presenceKey(code: string, senderId: string): string {
  return `room:${code}:presence:${encodeSegment(senderId)}`;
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

function extractClientIp(req: Request, context?: Context): string {
  const contextIp = context?.ip;
  if (typeof contextIp === "string" && contextIp.trim().length > 0) {
    return contextIp.trim();
  }
  const nfIp = req.headers.get("x-nf-client-connection-ip");
  if (nfIp && nfIp.trim().length > 0) {
    return nfIp.trim();
  }
  const forwardedFor = req.headers.get("x-forwarded-for");
  if (forwardedFor) {
    const first = forwardedFor.split(",")[0]?.trim();
    if (first) return first;
  }
  return "unknown";
}

function consumeRateLimit(
  buckets: Map<string, number[]>,
  key: string,
  maxRequests: number,
  windowMs: number,
  now: number,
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

  if (buckets.size > MAX_RATE_LIMIT_BUCKETS) {
    for (const [bucketKey, timestamps] of buckets) {
      const active = timestamps.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        buckets.delete(bucketKey);
      } else {
        buckets.set(bucketKey, active);
      }
      if (buckets.size <= MAX_RATE_LIMIT_BUCKETS) {
        break;
      }
    }
    while (buckets.size > MAX_RATE_LIMIT_BUCKETS) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey === undefined) break;
      buckets.delete(oldestKey);
    }
  }

  return true;
}

type BoundedBodyResult =
  | { ok: true; body: Record<string, unknown>; byteLength: number; declaredLength: number | null }
  | { ok: false; response: Response };

async function readBoundedJsonBody(req: Request, maxBytes: number): Promise<BoundedBodyResult> {
  const contentLengthHeader = req.headers.get("content-length");
  let declaredLength: number | null = null;
  if (contentLengthHeader !== null) {
    const trimmed = contentLengthHeader.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsedLength = Number(trimmed);
      if (Number.isFinite(parsedLength)) {
        declaredLength = parsedLength;
        if (parsedLength > maxBytes) {
          return {
            ok: false,
            response: jsonResponse({ ok: false, error: "PAYLOAD_TOO_LARGE" }, 413),
          };
        }
      }
    }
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
            await reader.cancel().catch(() => {});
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
  } catch {
    return {
      ok: false,
      response: jsonResponse({ ok: false, error: "INVALID_JSON" }, 400),
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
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

function isValidMessageId(raw: unknown): raw is string {
  return (
    typeof raw === "string" &&
    raw.length > 0 &&
    raw.length <= 128 &&
    !raw.includes(":") &&
    !raw.includes("/")
  );
}

function extractAckIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const ids: string[] = [];
  for (const entry of raw) {
    if (isValidMessageId(entry)) {
      ids.push(entry);
    }
  }
  return ids;
}

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function deleteRoomKeys(store: BlobStoreLike, code: string): Promise<void> {
  const { blobs } = await store.list({ prefix: roomPrefix(code) });
  if (blobs.length === 0) return;
  await Promise.all(blobs.map((blob) => store.delete(blob.key)));
}

async function loadRoomMeta(store: BlobStoreLike, code: string): Promise<RoomMeta | null> {
  const raw = await store.get(metaKey(code));
  if (!raw) return null;
  const parsed = parseJson<RoomMeta>(raw);
  if (!parsed || typeof parsed.hostToken !== "string" || typeof parsed.updatedAt !== "number") {
    await deleteRoomKeys(store, code);
    return null;
  }
  if (Date.now() - parsed.updatedAt > ROOM_TTL_MS) {
    await deleteRoomKeys(store, code);
    return null;
  }
  return parsed;
}

async function pruneExcessKeys(
  store: BlobStoreLike,
  prefix: string,
  maxSize: number,
): Promise<void> {
  const { blobs } = await store.list({ prefix });
  if (blobs.length <= maxSize) return;
  const sorted = blobs.map((b) => b.key).sort();
  const excess = sorted.slice(0, sorted.length - maxSize);
  await Promise.all(excess.map((key) => store.delete(key)));
}

async function touchPresence(
  store: BlobStoreLike,
  code: string,
  senderId: string,
  now: number,
  throttleMs: number,
): Promise<void> {
  const key = presenceKey(code, senderId);
  if (throttleMs > 0) {
    const existing = parseJson<PresenceEntry>(await store.get(key));
    if (existing && typeof existing.lastSeen === "number" && now - existing.lastSeen < throttleMs) {
      return;
    }
  }
  const entry: PresenceEntry = { senderId, lastSeen: now };
  await store.set(key, JSON.stringify(entry));
}

type HostRoomAuthResult = { ok: true; meta: RoomMeta } | { ok: false; response: Response };

async function loadAuthorizedHostRoom(
  store: BlobStoreLike,
  code: string,
  hostToken: unknown,
  missingResponse?: () => Response,
): Promise<HostRoomAuthResult> {
  const meta = await loadRoomMeta(store, code);
  if (!meta) {
    return {
      ok: false,
      response: missingResponse
        ? missingResponse()
        : jsonResponse({ ok: false, error: "ROOM_NOT_FOUND" }, 404),
    };
  }
  if (!tokensMatch(hostToken, meta.hostToken)) {
    return {
      ok: false,
      response: jsonResponse({ ok: false, error: "FORBIDDEN" }, 403),
    };
  }
  return { ok: true, meta };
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

  const bodyResult = await readBoundedJsonBody(req, MAX_BROADCAST_REQUEST_BYTES);
  if (!bodyResult.ok) {
    return bodyResult.response;
  }
  const { body, byteLength, declaredLength } = bodyResult;

  const action = body["action"];
  const actionMaxBytes =
    action === "host_broadcast" ? MAX_BROADCAST_REQUEST_BYTES : MAX_STANDARD_REQUEST_BYTES;
  if (byteLength > actionMaxBytes || (declaredLength !== null && declaredLength > actionMaxBytes)) {
    return jsonResponse({ ok: false, error: "PAYLOAD_TOO_LARGE" }, 413);
  }

  const code = normalizeCode(body["code"]);
  if (!code) {
    return jsonResponse({ ok: false, error: "INVALID_ROOM_CODE" }, 400);
  }

  const store = resolveStore();

  switch (action) {
    case "host_open": {
      const clientIp = extractClientIp(req, context);
      const now = Date.now();
      if (
        !consumeRateLimit(
          hostOpenRateBuckets,
          clientIp,
          MAX_HOST_OPEN_PER_WINDOW,
          HOST_OPEN_RATE_WINDOW_MS,
          now,
        )
      ) {
        return jsonResponse({ ok: false, error: "RATE_LIMITED" }, 429);
      }

      const hostToken = body["hostToken"];
      if (!isNonEmptyString(hostToken)) {
        return jsonResponse({ ok: false, error: "INVALID_HOST_TOKEN" }, 400);
      }

      const existing = await loadRoomMeta(store, code);
      if (existing) {
        if (!tokensMatch(hostToken, existing.hostToken)) {
          return jsonResponse({ ok: false, error: "ROOM_ALREADY_EXISTS" }, 409);
        }
        // Idempotent refresh from the same hostToken without wiping active queues
        const refreshed: RoomMeta = { ...existing, updatedAt: Date.now() };
        await store.set(metaKey(code), JSON.stringify(refreshed));
        return jsonResponse({ ok: true });
      }

      const freshMeta: RoomMeta = {
        hostToken,
        createdAt: now,
        updatedAt: now,
      };
      const writeResult = await store.set(metaKey(code), JSON.stringify(freshMeta), {
        onlyIfNew: true,
      });
      if (!writeResult.modified) {
        // Another concurrent host_open won the create race; verify ownership
        const raced = await loadRoomMeta(store, code);
        if (raced && tokensMatch(hostToken, raced.hostToken)) {
          const refreshed: RoomMeta = { ...raced, updatedAt: Date.now() };
          await store.set(metaKey(code), JSON.stringify(refreshed));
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
      const ackIds = extractAckIds(body["ackIds"]);

      const auth = await loadAuthorizedHostRoom(store, code, hostToken);
      if (!auth.ok) return auth.response;
      const { meta } = auth;

      if (ackIds.length > 0) {
        await Promise.all(ackIds.map((id) => store.delete(inboxItemKey(code, id))));
      }

      const [inboxList, presenceList] = await Promise.all([
        store.list({ prefix: inboxPrefix(code) }),
        store.list({ prefix: presencePrefix(code) }),
      ]);

      const sortedInboxKeys = inboxList.blobs.map((b) => b.key).sort();
      const rawInboxValues = await Promise.all(sortedInboxKeys.map((key) => store.get(key)));

      const messages: Array<{ id: string; seq: number; senderId: string; payload: unknown }> = [];
      const keysToDelete: string[] = [];

      for (let i = 0; i < sortedInboxKeys.length; i += 1) {
        const key = sortedInboxKeys[i]!;
        const parsed = parseJson<InboxMessage>(rawInboxValues[i] ?? null);
        if (!parsed || typeof parsed.senderId !== "string" || typeof parsed.seq !== "number") {
          keysToDelete.push(key);
          continue;
        }
        if (ackIds.length === 0 && afterSeq > 0 && parsed.seq <= afterSeq) {
          keysToDelete.push(key);
          continue;
        }
        messages.push({
          id: parsed.id,
          seq: parsed.seq,
          senderId: parsed.senderId,
          payload: parsed.payload,
        });
      }

      if (keysToDelete.length > 0) {
        await Promise.all(keysToDelete.map((key) => store.delete(key)));
      }

      const presence: Record<string, number> = {};
      if (presenceList.blobs.length > 0) {
        const rawPresenceValues = await Promise.all(
          presenceList.blobs.map((blob) => store.get(blob.key)),
        );
        for (const raw of rawPresenceValues) {
          const entry = parseJson<PresenceEntry>(raw);
          if (
            entry &&
            typeof entry.senderId === "string" &&
            typeof entry.lastSeen === "number" &&
            Number.isFinite(entry.lastSeen)
          ) {
            presence[entry.senderId] = entry.lastSeen;
          }
        }
      }

      const now = Date.now();
      if (now - meta.updatedAt > META_TTL_REFRESH_MS) {
        const refreshed: RoomMeta = { ...meta, updatedAt: now };
        await store.set(metaKey(code), JSON.stringify(refreshed));
      }

      return jsonResponse({ ok: true, messages, presence });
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

      const now = Date.now();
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
      await store.set(outboxItemKey(code, targetSenderId, id), serializedEntry);
      await pruneExcessKeys(store, outboxPrefix(code, targetSenderId), MAX_OUTBOX_PER_SENDER);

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

      const auth = await loadAuthorizedHostRoom(store, code, hostToken);
      if (!auth.ok) return auth.response;

      const writes: Array<Promise<BlobWriteResult>> = [];

      if (isPlainObject(baseRoom)) {
        const cleanSubs: Record<string, unknown> = {};
        if (isPlainObject(playerCurrentSubmissions)) {
          for (const [playerId, sub] of Object.entries(playerCurrentSubmissions)) {
            if (isUnsafeKey(playerId)) continue;
            cleanSubs[playerId] = sub;
          }
        }

        const cleanSenderMap: Record<string, string> = {};
        if (isPlainObject(senderToPlayerId)) {
          for (const [senderId, playerId] of Object.entries(senderToPlayerId)) {
            if (isUnsafeKey(senderId) || typeof playerId !== "string" || !playerId) {
              continue;
            }
            cleanSenderMap[senderId] = playerId;
          }
        }

        const broadcastState: BroadcastState = {
          baseRoom: { room: baseRoom, serverNow },
          playerSubmissions: cleanSubs,
          senderToPlayer: cleanSenderMap,
          roomVersion: extractRoomVersion(baseRoom),
        };
        const serializedBroadcast = JSON.stringify(broadcastState);
        if (serializedByteLength(serializedBroadcast) > MAX_BROADCAST_STATE_BYTES) {
          return jsonResponse({ ok: false, error: "PAYLOAD_TOO_LARGE" }, 413);
        }
        const existingSnapshots = await store.list({ prefix: snapshotPrefix(code) });
        await Promise.all([
          store.set(broadcastKey(code), serializedBroadcast),
          ...existingSnapshots.blobs.map((blob) => store.delete(blob.key)),
        ]);
      } else if (isPlainObject(perSenderRooms)) {
        const activeSnapshotKeys = new Set<string>();
        const serializedEntries: Array<{ key: string; serialized: string }> = [];
        let totalSnapshotBytes = 0;

        for (const [senderId, sanitized] of Object.entries(perSenderRooms)) {
          if (!isNonEmptyString(senderId) || isUnsafeKey(senderId)) {
            continue;
          }
          if (serializedEntries.length >= MAX_CLIENTS_PER_ROOM) {
            return jsonResponse({ ok: false, error: "PAYLOAD_TOO_LARGE" }, 413);
          }
          const key = snapshotKey(code, senderId);
          activeSnapshotKeys.add(key);
          const entry: RoomSnapshotEntry = { room: sanitized, serverNow };
          const serialized = JSON.stringify(entry);
          totalSnapshotBytes += serializedByteLength(serialized);
          if (totalSnapshotBytes > MAX_BROADCAST_STATE_BYTES) {
            return jsonResponse({ ok: false, error: "PAYLOAD_TOO_LARGE" }, 413);
          }
          serializedEntries.push({ key, serialized });
        }

        for (const { key, serialized } of serializedEntries) {
          writes.push(store.set(key, serialized));
        }

        const existingSnapshots = await store.list({ prefix: snapshotPrefix(code) });
        const staleDeletes = existingSnapshots.blobs
          .map((blob) => blob.key)
          .filter((key) => !activeSnapshotKeys.has(key))
          .map((key) => store.delete(key));

        await Promise.all([...writes, ...staleDeletes, store.delete(broadcastKey(code))]);
      }
      return jsonResponse({ ok: true });
    }

    case "host_close": {
      const hostToken = body["hostToken"];
      const auth = await loadAuthorizedHostRoom(store, code, hostToken, () =>
        jsonResponse({ ok: true }),
      );
      if (!auth.ok) return auth.response;
      await deleteRoomKeys(store, code);
      return jsonResponse({ ok: true });
    }

    case "client_send": {
      const senderId = body["senderId"];
      const clientToken = body["clientToken"];
      const payload = body["payload"];

      if (!isNonEmptyString(senderId) || !isValidClientMessage(payload)) {
        return jsonResponse({ ok: false, error: "INVALID_PAYLOAD" }, 400);
      }

      const serializedPayload = JSON.stringify(payload);
      if (serializedByteLength(serializedPayload) > MAX_CLIENT_PAYLOAD_BYTES) {
        return jsonResponse({ ok: false, error: "PAYLOAD_TOO_LARGE" }, 413);
      }

      const meta = await loadRoomMeta(store, code);
      if (!meta) {
        return jsonResponse({ ok: false, error: "ROOM_NOT_FOUND" }, 404);
      }

      const tokenKey = clientTokenKey(code, senderId);
      const existingTokenEntry = parseJson<ClientTokenEntry>(await store.get(tokenKey));
      const isNewSender = !existingTokenEntry || !isNonEmptyString(existingTokenEntry.token);

      if (!isNewSender && !tokensMatch(clientToken, existingTokenEntry.token)) {
        return jsonResponse({ ok: false, error: "FORBIDDEN" }, 403);
      }

      const now = Date.now();
      if (
        !consumeRateLimit(
          clientSendRateBuckets,
          `${code}:${senderId}`,
          MAX_CLIENT_SEND_PER_WINDOW,
          CLIENT_SEND_RATE_WINDOW_MS,
          now,
        )
      ) {
        return jsonResponse({ ok: false, error: "RATE_LIMITED" }, 429);
      }

      const senderTag = senderInboxTag(senderId);
      const [inboxList, clientList] = await Promise.all([
        store.list({ prefix: inboxPrefix(code) }),
        isNewSender ? store.list({ prefix: clientTokenPrefix(code) }) : Promise.resolve(null),
      ]);

      if (clientList && clientList.blobs.length >= MAX_CLIENTS_PER_ROOM) {
        return jsonResponse({ ok: false, error: "TOO_MANY_CLIENTS" }, 429);
      }

      if (inboxList.blobs.length >= MAX_INBOX_SIZE) {
        return jsonResponse({ ok: false, error: "INBOX_FULL" }, 429);
      }

      const senderTagSegment = `_${senderTag}_`;
      let senderPendingCount = 0;
      for (const blob of inboxList.blobs) {
        if (blob.key.includes(senderTagSegment)) {
          senderPendingCount += 1;
        }
      }
      if (senderPendingCount >= MAX_INBOX_PER_SENDER) {
        return jsonResponse({ ok: false, error: "INBOX_QUOTA_EXCEEDED" }, 429);
      }

      let issuedToken: string | undefined;
      if (isNewSender) {
        const candidateToken = randomBytes(32).toString("hex");
        const tokenWrite = await store.set(
          tokenKey,
          JSON.stringify({ token: candidateToken } satisfies ClientTokenEntry),
          { onlyIfNew: true },
        );
        if (tokenWrite.modified) {
          issuedToken = candidateToken;
        } else {
          const racedEntry = parseJson<ClientTokenEntry>(await store.get(tokenKey));
          if (!racedEntry || !tokensMatch(clientToken, racedEntry.token)) {
            return jsonResponse({ ok: false, error: "FORBIDDEN" }, 403);
          }
        }
      }

      const { id, seq } = createSortableMessageMeta(now, senderTag);
      const entry: InboxMessage = {
        id,
        seq,
        senderId,
        payload,
        createdAt: now,
      };
      await Promise.all([
        store.set(inboxItemKey(code, id), JSON.stringify(entry)),
        touchPresence(store, code, senderId, now, 0),
      ]);

      return jsonResponse(
        issuedToken !== undefined
          ? { ok: true, id, seq, clientToken: issuedToken }
          : { ok: true, id, seq },
      );
    }

    case "client_poll": {
      const senderId = body["senderId"];
      const clientToken = body["clientToken"];
      const afterSeq =
        typeof body["afterSeq"] === "number" && Number.isFinite(body["afterSeq"])
          ? body["afterSeq"]
          : 0;
      const ackIds = extractAckIds(body["ackIds"]);
      const sinceVersion =
        typeof body["sinceVersion"] === "number" && Number.isFinite(body["sinceVersion"])
          ? body["sinceVersion"]
          : null;

      if (!isNonEmptyString(senderId)) {
        return jsonResponse({ ok: false, error: "INVALID_SENDER" }, 400);
      }

      const meta = await loadRoomMeta(store, code);
      if (!meta) {
        return jsonResponse({ ok: false, error: "ROOM_NOT_FOUND" }, 404);
      }

      const expectedTokenEntry = parseJson<ClientTokenEntry>(
        await store.get(clientTokenKey(code, senderId)),
      );
      if (
        !expectedTokenEntry ||
        !isNonEmptyString(expectedTokenEntry.token) ||
        !tokensMatch(clientToken, expectedTokenEntry.token)
      ) {
        return jsonResponse({ ok: false, error: "FORBIDDEN" }, 403);
      }

      if (ackIds.length > 0) {
        await Promise.all(ackIds.map((id) => store.delete(outboxItemKey(code, senderId, id))));
      }

      const now = Date.now();
      const [outboxList, rawBroadcast, rawSnapshot] = await Promise.all([
        store.list({ prefix: outboxPrefix(code, senderId) }),
        store.get(broadcastKey(code)),
        store.get(snapshotKey(code, senderId)),
        touchPresence(store, code, senderId, now, PRESENCE_WRITE_THROTTLE_MS),
      ]);

      const sortedOutboxKeys = outboxList.blobs.map((b) => b.key).sort();
      const rawOutboxValues = await Promise.all(sortedOutboxKeys.map((key) => store.get(key)));

      const messages: Array<{ id: string; seq: number; payload: unknown }> = [];
      const keysToDelete: string[] = [];

      for (let i = 0; i < sortedOutboxKeys.length; i += 1) {
        const key = sortedOutboxKeys[i]!;
        const parsed = parseJson<OutboxMessage>(rawOutboxValues[i] ?? null);
        if (!parsed || typeof parsed.seq !== "number") {
          keysToDelete.push(key);
          continue;
        }
        if (ackIds.length === 0 && afterSeq > 0 && parsed.seq <= afterSeq) {
          keysToDelete.push(key);
          continue;
        }
        messages.push({
          id: parsed.id,
          seq: parsed.seq,
          payload: parsed.payload,
        });
      }

      if (keysToDelete.length > 0) {
        await Promise.all(keysToDelete.map((key) => store.delete(key)));
      }

      let roomSync: RoomSnapshotEntry | null = null;
      const broadcastState = parseJson<BroadcastState>(rawBroadcast);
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
      } else {
        const senderEntry = parseJson<RoomSnapshotEntry>(rawSnapshot);
        if (senderEntry) {
          const storedVersion = extractRoomVersion(senderEntry.room);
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
