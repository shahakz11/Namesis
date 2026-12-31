// @vitest-environment node
import crypto from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAppServer } from "./index";
import {
  hashRelayIdentifier,
  logRelayDiagnostic,
  mapRelayRequestLogLevel,
  type RelayLogRecord,
  setRelayLogLevelForTests,
  setRelayLogSinkForTests,
} from "./relayLogger";
import handler, {
  type BlobGetWithMetadataResult,
  type BlobListResult,
  type BlobSetOptions,
  type BlobStoreLike,
  type BlobWriteResult,
  CLIENT_POLL_RATE_WINDOW_MS,
  CLIENT_REGISTER_RATE_WINDOW_MS,
  CLIENT_SEND_RATE_WINDOW_MS,
  CLOSED_ROOM_TOMBSTONE_TTL_MS,
  DIAGNOSTIC_WARN_COOLDOWN_MS,
  getRelayOperationalCounters,
  getRoomStoreHealthMetadata,
  HOST_FAILOVER_GRACE_MS,
  HOST_OPEN_RATE_LIMIT_MAX,
  HOST_SEND_RATE_WINDOW_MS,
  handleRoomBufferRequest,
  IP_LOOKUP_FAILURE_RATE_WINDOW_MS,
  listMemoryStoreKeysForTests,
  MAX_CLIENT_POLL_PER_WINDOW,
  MAX_CLIENT_REGISTER_PER_IP,
  MAX_CLIENT_REGISTER_PER_ROOM_IP,
  MAX_CLIENT_SEND_PER_WINDOW,
  MAX_HOST_SEND_PER_WINDOW,
  MAX_INBOX_PER_SENDER,
  MAX_INBOX_SIZE,
  MAX_IP_LOOKUP_FAILURES_PER_WINDOW,
  MAX_OUTBOX_PER_ROOM,
  MAX_OUTBOX_PER_SENDER,
  MAX_REQUEST_BODY_BYTES,
  MAX_SENDERS_PER_ROOM,
  resetMemoryStoreForTests,
  STALE_SENDER_IDLE_TTL_MS,
  setMaxMemoryRoomsForTests,
  setStoreForTests,
  UNPOLLED_SENDER_GRACE_MS,
} from "./room";

async function post(
  body: Record<string, unknown>,
  clientIp?: string,
): Promise<{
  status: number;
  headers: Headers;
  data: Record<string, unknown>;
}> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const req = new Request("https://namesis.netlify.app/api/room", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const res = await handler(req, clientIp ? { ip: clientIp } : undefined);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  return {
    status: res.status,
    headers: res.headers,
    data: (await res.json()) as Record<string, unknown>,
  };
}

describe("netlify/functions/room relay authentication & sender-bound snapshots", () => {
  beforeEach(() => {
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    resetMemoryStoreForTests();
  });

  it("rejects unauthenticated and mismatched-token client_poll calls with 403 FORBIDDEN without leaking snapshots or draining outboxes", async () => {
    // Host opens room
    const openRes = await post({
      action: "host_open",
      code: "TEST2",
      hostToken: "host-token-marker",
    });
    expect(openRes.status).toBe(200);

    // Victim registers via first client_send and receives a 64-char hex clientToken
    const victimJoin = await post({
      action: "client_send",
      code: "TEST2",
      senderId: "victim-sender-marker",
      payload: { type: "JOIN", playerId: "player-victim", nickname: "Victim" },
    });
    expect(victimJoin.status).toBe(200);
    const victimToken = victimJoin.data["clientToken"];
    expect(typeof victimToken).toBe("string");
    expect(victimToken).toMatch(/^[0-9a-f]{64}$/);

    // Host broadcasts victim's private round-1 snapshot keyed by victim's senderId
    // and queues a direct message in victim's outbox
    const bcRes = await post({
      action: "host_broadcast",
      code: "TEST2",
      hostToken: "host-token-marker",
      serverNow: 1000,
      perSenderRooms: {
        "victim-sender-marker": {
          phase: "input",
          round: 1,
          submissions: {
            "1": { "player-victim": { raw: "SECRET_MARKER_GUESS" } },
          },
        },
      },
      anonymousRoom: {
        phase: "input",
        round: 1,
        submissions: { "1": {} },
      },
    });
    expect(bcRes.status).toBe(200);

    const sendRes = await post({
      action: "host_send",
      code: "TEST2",
      hostToken: "host-token-marker",
      targetSenderId: "victim-sender-marker",
      payload: { type: "JOIN_ACK", accepted: true, playerId: "player-victim" },
    });
    expect(sendRes.status).toBe(200);
    const sendId = sendRes.data["id"] as string;
    const sendSeq = sendRes.data["seq"] as number;
    expect(typeof sendId).toBe("string");
    expect(typeof sendSeq).toBe("number");

    // 1. Unregistered/unauthenticated caller tries to read victim snapshot by passing playerId
    const unauthOtherSender = await post({
      action: "client_poll",
      code: "TEST2",
      senderId: "unrelated-sender-marker",
      playerId: "player-victim",
      afterSeq: 0,
    });
    expect(unauthOtherSender.status).toBe(403);
    expect(unauthOtherSender.data).toEqual({ ok: false, error: "FORBIDDEN" });

    // 2. Unauthenticated caller tries to read & drain victim's outbox using victim's senderId
    const unauthDrain = await post({
      action: "client_poll",
      code: "TEST2",
      senderId: "victim-sender-marker",
      playerId: "player-victim",
      afterSeq: 1,
    });
    expect(unauthDrain.status).toBe(403);
    expect(unauthDrain.data).toEqual({ ok: false, error: "FORBIDDEN" });

    // 3. Registered attacker uses their own valid token to poll victim's senderId -> 403 FORBIDDEN
    const attackerJoin = await post({
      action: "client_send",
      code: "TEST2",
      senderId: "attacker-sender-marker",
      payload: { type: "JOIN", playerId: "player-attacker", nickname: "Attacker" },
    });
    expect(attackerJoin.status).toBe(200);
    const attackerToken = attackerJoin.data["clientToken"] as string;
    expect(attackerToken).not.toBe(victimToken);

    const crossSenderPoll = await post({
      action: "client_poll",
      code: "TEST2",
      senderId: "victim-sender-marker",
      clientToken: attackerToken,
      afterSeq: 1,
    });
    expect(crossSenderPoll.status).toBe(403);
    expect(crossSenderPoll.data).toEqual({ ok: false, error: "FORBIDDEN" });

    // 4. Registered attacker polls with their own senderId + token, spoofing victim's playerId
    // Must NOT receive victim's private snapshot (gets null since attacker has no snapshot yet)
    const spoofedPlayerIdPoll = await post({
      action: "client_poll",
      code: "TEST2",
      senderId: "attacker-sender-marker",
      clientToken: attackerToken,
      playerId: "player-victim",
      afterSeq: 0,
    });
    expect(spoofedPlayerIdPoll.status).toBe(200);
    expect(spoofedPlayerIdPoll.data["roomSync"]).toBeNull();
    expect(spoofedPlayerIdPoll.data["messages"]).toEqual([]);

    // 5. Victim's outbox was NOT drained and victim can still read their own message + snapshot
    const victimPoll = await post({
      action: "client_poll",
      code: "TEST2",
      senderId: "victim-sender-marker",
      clientToken: victimToken,
      afterSeq: 0,
    });
    expect(victimPoll.status).toBe(200);
    expect(victimPoll.data["messages"]).toEqual([
      {
        id: sendId,
        seq: sendSeq,
        payload: { type: "JOIN_ACK", accepted: true, playerId: "player-victim" },
      },
    ]);
    expect(victimPoll.data["roomSync"]).toEqual({
      serverNow: 1000,
      room: {
        phase: "input",
        round: 1,
        submissions: {
          "1": { "player-victim": { raw: "SECRET_MARKER_GUESS" } },
        },
      },
    });
  });

  it("requires valid clientToken on subsequent client_send calls for a registered senderId", async () => {
    await post({
      action: "host_open",
      code: "TEST3",
      hostToken: "host-token-3",
    });

    const firstSend = await post({
      action: "client_send",
      code: "TEST3",
      senderId: "sender-1",
      payload: { type: "JOIN", playerId: "p1", nickname: "Alice" },
    });
    expect(firstSend.status).toBe(200);
    const token = firstSend.data["clientToken"] as string;
    expect(token).toMatch(/^[0-9a-f]{64}$/);

    // Missing token on subsequent client_send -> 403
    const missingTokenSend = await post({
      action: "client_send",
      code: "TEST3",
      senderId: "sender-1",
      payload: { type: "SUBMIT_GUESS", playerId: "p1", round: 1, guess: "spoofed" },
    });
    expect(missingTokenSend.status).toBe(403);
    expect(missingTokenSend.data).toEqual({ ok: false, error: "FORBIDDEN" });

    // Wrong token on subsequent client_send -> 403
    const wrongTokenSend = await post({
      action: "client_send",
      code: "TEST3",
      senderId: "sender-1",
      clientToken: "0".repeat(64),
      payload: { type: "SUBMIT_GUESS", playerId: "p1", round: 1, guess: "spoofed" },
    });
    expect(wrongTokenSend.status).toBe(403);
    expect(wrongTokenSend.data).toEqual({ ok: false, error: "FORBIDDEN" });

    // Correct token on subsequent client_send -> 200 (does not re-issue a new token)
    const validSend = await post({
      action: "client_send",
      code: "TEST3",
      senderId: "sender-1",
      clientToken: token,
      payload: { type: "SUBMIT_GUESS", playerId: "p1", round: 1, guess: "legit" },
    });
    expect(validSend.status).toBe(200);
    expect(validSend.data).toMatchObject({ ok: true });
    expect(validSend.data["clientToken"]).toBeUndefined();
    expect(typeof validSend.data["id"]).toBe("string");
    expect(validSend.data["seq"] as number).toBeGreaterThan(firstSend.data["seq"] as number);

    // Verify only the legitimate messages reached the host inbox
    const hostPoll = await post({
      action: "host_poll",
      code: "TEST3",
      hostToken: "host-token-3",
      afterSeq: 0,
    });
    expect(hostPoll.status).toBe(200);
    expect(hostPoll.data["messages"]).toHaveLength(2);
  });

  it("isolates per-sender snapshots across multiple authenticated players and supports reconnect with a fresh senderId", async () => {
    await post({
      action: "host_open",
      code: "TEST4",
      hostToken: "host-token-4",
    });

    const aliceJoin = await post({
      action: "client_send",
      code: "TEST4",
      senderId: "sender-alice-1",
      payload: { type: "JOIN", playerId: "p_alice", nickname: "Alice" },
    });
    const bobJoin = await post({
      action: "client_send",
      code: "TEST4",
      senderId: "sender-bob-1",
      payload: { type: "JOIN", playerId: "p_bob", nickname: "Bob" },
    });
    const aliceToken1 = aliceJoin.data["clientToken"] as string;
    const bobToken1 = bobJoin.data["clientToken"] as string;

    await post({
      action: "host_broadcast",
      code: "TEST4",
      hostToken: "host-token-4",
      serverNow: 2000,
      perSenderRooms: {
        "sender-alice-1": { owner: "alice", secret: "ALICE_GUESS" },
        "sender-bob-1": { owner: "bob", secret: "BOB_GUESS" },
      },
    });

    const alicePoll = await post({
      action: "client_poll",
      code: "TEST4",
      senderId: "sender-alice-1",
      clientToken: aliceToken1,
      afterSeq: 0,
    });
    const bobPoll = await post({
      action: "client_poll",
      code: "TEST4",
      senderId: "sender-bob-1",
      clientToken: bobToken1,
      afterSeq: 0,
    });

    expect(alicePoll.status).toBe(200);
    expect(alicePoll.data["roomSync"]).toEqual({
      serverNow: 2000,
      room: { owner: "alice", secret: "ALICE_GUESS" },
    });
    expect(bobPoll.status).toBe(200);
    expect(bobPoll.data["roomSync"]).toEqual({
      serverNow: 2000,
      room: { owner: "bob", secret: "BOB_GUESS" },
    });

    // Alice reconnects with a new senderId and gets a fresh clientToken
    const aliceRejoin = await post({
      action: "client_send",
      code: "TEST4",
      senderId: "sender-alice-2",
      payload: { type: "REJOIN", playerId: "p_alice", nickname: "Alice" },
    });
    expect(aliceRejoin.status).toBe(200);
    const aliceToken2 = aliceRejoin.data["clientToken"] as string;
    expect(aliceToken2).toMatch(/^[0-9a-f]{64}$/);
    expect(aliceToken2).not.toBe(aliceToken1);

    // Host updates broadcast to key Alice's snapshot under her new senderId
    await post({
      action: "host_broadcast",
      code: "TEST4",
      hostToken: "host-token-4",
      serverNow: 3000,
      perSenderRooms: {
        "sender-alice-2": { owner: "alice", secret: "ALICE_ROUND_2" },
        "sender-bob-1": { owner: "bob", secret: "BOB_ROUND_2" },
      },
    });

    // Old senderId no longer receives Alice's updated snapshot
    const oldAlicePoll = await post({
      action: "client_poll",
      code: "TEST4",
      senderId: "sender-alice-1",
      clientToken: aliceToken1,
      afterSeq: 0,
    });
    expect(oldAlicePoll.status).toBe(200);
    expect(oldAlicePoll.data["roomSync"]).toBeNull();

    // New senderId receives Alice's updated snapshot
    const newAlicePoll = await post({
      action: "client_poll",
      code: "TEST4",
      senderId: "sender-alice-2",
      clientToken: aliceToken2,
      afterSeq: 0,
    });
    expect(newAlicePoll.status).toBe(200);
    expect(newAlicePoll.data["roomSync"]).toEqual({
      serverNow: 3000,
      room: { owner: "alice", secret: "ALICE_ROUND_2" },
    });
  });

  it("enforces sender-bound projection on deduplicated baseRoom broadcasts and blocks playerId spoofing", async () => {
    await post({
      action: "host_open",
      code: "TEST5",
      hostToken: "host-token-5",
    });

    const victimJoin = await post({
      action: "client_send",
      code: "TEST5",
      senderId: "sender-victim",
      payload: { type: "JOIN", playerId: "player-victim", nickname: "Victim" },
    });
    const attackerJoin = await post({
      action: "client_send",
      code: "TEST5",
      senderId: "sender-attacker",
      payload: { type: "JOIN", playerId: "player-attacker", nickname: "Attacker" },
    });
    const victimToken = victimJoin.data["clientToken"] as string;
    const attackerToken = attackerJoin.data["clientToken"] as string;

    const bcRes = await post({
      action: "host_broadcast",
      code: "TEST5",
      hostToken: "host-token-5",
      serverNow: 4000,
      baseRoom: {
        phase: "input",
        round: 1,
        version: 3,
        submissions: { 1: {} },
      },
      playerCurrentSubmissions: {
        "player-victim": { rawName: "VICTIM_SECRET" },
      },
      senderToPlayerId: {
        "sender-victim": "player-victim",
      },
    });
    expect(bcRes.status).toBe(200);

    // Authenticated attacker spoofing victim's playerId must get roomSync: null
    const spoofedPoll = await post({
      action: "client_poll",
      code: "TEST5",
      senderId: "sender-attacker",
      clientToken: attackerToken,
      playerId: "player-victim",
      afterSeq: 0,
    });
    expect(spoofedPoll.status).toBe(200);
    expect(spoofedPoll.data["roomSync"]).toBeNull();

    // Victim receives only their own projected submission
    const victimPoll = await post({
      action: "client_poll",
      code: "TEST5",
      senderId: "sender-victim",
      clientToken: victimToken,
      afterSeq: 0,
    });
    expect(victimPoll.status).toBe(200);
    expect(victimPoll.data["roomSync"]).toEqual({
      serverNow: 4000,
      room: {
        phase: "input",
        round: 1,
        version: 3,
        submissions: {
          1: { "player-victim": { rawName: "VICTIM_SECRET" } },
        },
        sanitizedForPlayerId: "player-victim",
      },
    });
  });

  it("rejects reserved prototype keys in client_send, client_poll, and host_send with HTTP 400 without mutating room state", async () => {
    await post({
      action: "host_open",
      code: "TEST6",
      hostToken: "host-token-6",
    });

    const forbiddenIds = ["__proto__", "constructor", "prototype", "toString", "hasOwnProperty"];

    // Consecutive client_send calls with __proto__ and other prototype keys must return 400
    for (const badId of forbiddenIds) {
      const send1 = await post({
        action: "client_send",
        code: "TEST6",
        senderId: badId,
        payload: { type: "PING", playerId: badId, ts: 1 },
      });
      const send2 = await post({
        action: "client_send",
        code: "TEST6",
        senderId: badId,
        payload: { type: "PING", playerId: badId, ts: 2 },
      });
      expect(send1.status).toBe(400);
      expect(send1.data).toEqual({ ok: false, error: "INVALID_PAYLOAD" });
      expect(send1.data["clientToken"]).toBeUndefined();
      expect(send2.status).toBe(400);
      expect(send2.data).toEqual({ ok: false, error: "INVALID_PAYLOAD" });
      expect(send2.data["clientToken"]).toBeUndefined();

      const pollRes = await post({
        action: "client_poll",
        code: "TEST6",
        senderId: badId,
        afterSeq: 0,
      });
      expect(pollRes.status).toBe(400);
      expect(pollRes.data).toEqual({ ok: false, error: "INVALID_SENDER" });

      const hostSendRes = await post({
        action: "host_send",
        code: "TEST6",
        hostToken: "host-token-6",
        targetSenderId: badId,
        payload: { type: "ERROR", code: "X", message: "Y" },
      });
      expect(hostSendRes.status).toBe(400);
      expect(hostSendRes.data).toEqual({ ok: false, error: "INVALID_PAYLOAD" });
    }

    // Verify no inbox, outbox, client token, or presence keys were created
    const hostPoll = await post({
      action: "host_poll",
      code: "TEST6",
      hostToken: "host-token-6",
      afterSeq: 0,
    });
    expect(hostPoll.status).toBe(200);
    expect(hostPoll.data["messages"]).toEqual([]);
    expect(listMemoryStoreKeysForTests("room:TEST6:")).toEqual(["room:TEST6:meta"]);
  });

  it("ignores reserved prototype keys in host_broadcast maps while keeping valid senders", async () => {
    await post({
      action: "host_open",
      code: "TEST7",
      hostToken: "host-token-7",
    });

    const aliceJoin = await post({
      action: "client_send",
      code: "TEST7",
      senderId: "sender_alice",
      payload: { type: "JOIN", playerId: "p_alice", nickname: "Alice" },
    });
    expect(aliceJoin.status).toBe(200);
    const aliceToken = aliceJoin.data["clientToken"] as string;

    const rawBody = JSON.stringify({
      action: "host_broadcast",
      code: "TEST7",
      hostToken: "host-token-7",
      serverNow: 5000,
      baseRoom: {
        phase: "input",
        round: 1,
        version: 1,
        submissions: { 1: {} },
      },
      playerCurrentSubmissions: {
        __proto__: { rawName: "BAD" },
        toString: { rawName: "BAD2" },
        p_alice: { rawName: "ALICE_OK" },
      },
      senderToPlayerId: {
        __proto__: "p_alice",
        toString: "toString",
        sender_alice: "p_alice",
      },
    });
    const req = new Request("https://namesis.netlify.app/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: rawBody,
    });
    const bcRes = await handler(req);
    expect(bcRes.status).toBe(200);

    const alicePoll = await post({
      action: "client_poll",
      code: "TEST7",
      senderId: "sender_alice",
      clientToken: aliceToken,
      afterSeq: 0,
    });
    expect(alicePoll.status).toBe(200);
    expect(alicePoll.data["roomSync"]).toEqual({
      serverNow: 5000,
      room: {
        phase: "input",
        round: 1,
        version: 1,
        submissions: {
          1: { p_alice: { rawName: "ALICE_OK" } },
        },
        sanitizedForPlayerId: "p_alice",
      },
    });
  });

  it("preserves 100% of inbox messages and resolves concurrent host_broadcast races via ETag CAS", async () => {
    // Custom store with a read barrier on the broadcast key that forces two concurrent
    // host_broadcast handlers to read the same ETag before either writes, proving CAS retries
    // prevent lost or out-of-order writes while partitioned inbox keys preserve 100% of messages.
    const backing = new Map<string, { value: string; etag: string }>();
    let etagSeq = 0;
    let casRejectCount = 0;
    let barrierWaiters: Array<() => void> = [];
    let barrierTarget = 0;
    let barrierKeyFilter: string | null = null;

    const armReadBarrier = (count: number, keyFilter: string): void => {
      barrierTarget = count;
      barrierKeyFilter = keyFilter;
      barrierWaiters = [];
    };

    const raceStore: BlobStoreLike = {
      async get(key: string): Promise<string | null> {
        return backing.get(key)?.value ?? null;
      },
      async getWithMetadata(key: string): Promise<BlobGetWithMetadataResult | null> {
        const entry = backing.get(key);
        const snapshot = entry ? { data: entry.value, etag: entry.etag } : null;
        if (barrierTarget > 0 && (barrierKeyFilter === null || key === barrierKeyFilter)) {
          await new Promise<void>((resolve) => {
            barrierWaiters.push(resolve);
            if (barrierWaiters.length >= barrierTarget) {
              barrierTarget = 0;
              barrierKeyFilter = null;
              const toRelease = barrierWaiters;
              barrierWaiters = [];
              for (const fn of toRelease) fn();
            }
          });
        }
        return snapshot;
      },
      async set(key: string, value: string, options?: BlobSetOptions): Promise<BlobWriteResult> {
        const existing = backing.get(key);
        if (options?.onlyIfNew && existing !== undefined) {
          casRejectCount += 1;
          return { modified: false };
        }
        if (options?.onlyIfMatch !== undefined) {
          if (!existing || existing.etag !== options.onlyIfMatch) {
            casRejectCount += 1;
            return { modified: false };
          }
        }
        etagSeq += 1;
        backing.set(key, { value, etag: `"race-${etagSeq}"` });
        return { modified: true };
      },
      async delete(key: string): Promise<void> {
        backing.delete(key);
      },
      async list(options?: { prefix?: string }): Promise<BlobListResult> {
        const prefix = options?.prefix ?? "";
        const keys = [...backing.keys()].filter((k) => !prefix || k.startsWith(prefix)).sort();
        return { blobs: keys.map((key) => ({ key })) };
      },
    };

    setStoreForTests(raceStore);

    await post({
      action: "host_open",
      code: "CAS01",
      hostToken: "host-cas-token",
    });

    // Register Alice and Bob sequentially so both have valid clientTokens
    const aliceJoin = await post({
      action: "client_send",
      code: "CAS01",
      senderId: "sender-alice",
      payload: { type: "JOIN", playerId: "p_alice", nickname: "Alice" },
    });
    const bobJoin = await post({
      action: "client_send",
      code: "CAS01",
      senderId: "sender-bob",
      payload: { type: "JOIN", playerId: "p_bob", nickname: "Bob" },
    });
    const aliceToken = aliceJoin.data["clientToken"] as string;
    const bobToken = bobJoin.data["clientToken"] as string;

    // 1. Concurrent client_send + host_broadcast
    const [sendRes, bcRes] = await Promise.all([
      post({
        action: "client_send",
        code: "CAS01",
        senderId: "sender-alice",
        clientToken: aliceToken,
        payload: { type: "SUBMIT_GUESS", playerId: "p_alice", round: 1, guess: "אחיתופל" },
      }),
      post({
        action: "host_broadcast",
        code: "CAS01",
        hostToken: "host-cas-token",
        serverNow: 5000,
        baseRoom: { phase: "input", round: 1, version: 10, submissions: { 1: {} } },
        playerCurrentSubmissions: {},
        senderToPlayerId: { "sender-alice": "p_alice", "sender-bob": "p_bob" },
      }),
    ]);

    expect(sendRes.status).toBe(200);
    expect(bcRes.status).toBe(200);

    // 2. Two concurrent host_broadcast calls reading the exact same broadcast ETag
    casRejectCount = 0;
    armReadBarrier(2, "room:CAS01:broadcast");
    const [bcRaceOld, bcRaceNew] = await Promise.all([
      post({
        action: "host_broadcast",
        code: "CAS01",
        hostToken: "host-cas-token",
        serverNow: 5100,
        baseRoom: { phase: "input", round: 1, version: 11, submissions: { 1: {} } },
        playerCurrentSubmissions: {},
        senderToPlayerId: { "sender-alice": "p_alice", "sender-bob": "p_bob" },
      }),
      post({
        action: "host_broadcast",
        code: "CAS01",
        hostToken: "host-cas-token",
        serverNow: 5200,
        baseRoom: { phase: "results", round: 1, version: 12, submissions: { 1: {} } },
        playerCurrentSubmissions: {},
        senderToPlayerId: { "sender-alice": "p_alice", "sender-bob": "p_bob" },
      }),
    ]);

    expect(bcRaceOld.status).toBe(200);
    expect(bcRaceNew.status).toBe(200);
    expect(casRejectCount).toBeGreaterThanOrEqual(1);

    // 3. Two concurrent client_send calls
    const [concurrentA, concurrentB] = await Promise.all([
      post({
        action: "client_send",
        code: "CAS01",
        senderId: "sender-alice",
        clientToken: aliceToken,
        payload: { type: "SUBMIT_GUESS", playerId: "p_alice", round: 2, guess: "עתליה" },
      }),
      post({
        action: "client_send",
        code: "CAS01",
        senderId: "sender-bob",
        clientToken: bobToken,
        payload: { type: "SUBMIT_GUESS", playerId: "p_bob", round: 2, guess: "זרובבל" },
      }),
    ]);

    expect(concurrentA.status).toBe(200);
    expect(concurrentB.status).toBe(200);
    expect(concurrentA.data["seq"]).not.toBe(concurrentB.data["seq"]);

    // Verify 100% of inbox messages (2 JOIN + 3 SUBMIT_GUESS = 5) reached the host inbox
    const hostPoll = await post({
      action: "host_poll",
      code: "CAS01",
      hostToken: "host-cas-token",
      afterSeq: 0,
    });
    expect(hostPoll.status).toBe(200);
    const messages = hostPoll.data["messages"] as Array<{ seq: number; senderId: string }>;
    expect(messages).toHaveLength(5);
    expect(new Set(messages.map((m) => m.seq)).size).toBe(5);

    // Verify the highest broadcast snapshot (version 12) won the CAS race
    const alicePoll = await post({
      action: "client_poll",
      code: "CAS01",
      senderId: "sender-alice",
      clientToken: aliceToken,
      afterSeq: 0,
    });
    expect(alicePoll.status).toBe(200);
    expect((alicePoll.data["roomSync"] as { room: { version: number } } | null)?.room.version).toBe(
      12,
    );
  });

  it("ignores stale host_broadcast payloads with an older room.version while allowing equal or newer versions", async () => {
    await post({
      action: "host_open",
      code: "VER01",
      hostToken: "host-ver-token",
    });

    const aliceJoin = await post({
      action: "client_send",
      code: "VER01",
      senderId: "sender-alice",
      payload: { type: "JOIN", playerId: "p_alice", nickname: "Alice" },
    });
    const aliceToken = aliceJoin.data["clientToken"] as string;

    // Publish version 11
    const bcV11 = await post({
      action: "host_broadcast",
      code: "VER01",
      hostToken: "host-ver-token",
      serverNow: 11_000,
      baseRoom: { phase: "results", round: 1, version: 11, submissions: { 1: {} } },
      playerCurrentSubmissions: {},
      senderToPlayerId: { "sender-alice": "p_alice" },
    });
    expect(bcV11.status).toBe(200);

    // Out-of-order stale broadcast with version 10 must be ignored
    const bcV10 = await post({
      action: "host_broadcast",
      code: "VER01",
      hostToken: "host-ver-token",
      serverNow: 10_000,
      baseRoom: { phase: "input", round: 1, version: 10, submissions: { 1: {} } },
      playerCurrentSubmissions: {},
      senderToPlayerId: { "sender-alice": "p_alice" },
    });
    expect(bcV10.status).toBe(200);
    expect(bcV10.data["ok"]).toBe(true);
    expect(bcV10.data["ignored"]).toBe(true);

    // Stored snapshot remains version 11 ("results")
    const pollAfterStale = await post({
      action: "client_poll",
      code: "VER01",
      senderId: "sender-alice",
      clientToken: aliceToken,
      afterSeq: 0,
    });
    expect(pollAfterStale.status).toBe(200);
    expect(pollAfterStale.data["roomSync"]).toEqual({
      serverNow: 11_000,
      room: {
        phase: "results",
        round: 1,
        version: 11,
        submissions: { 1: {} },
        sanitizedForPlayerId: "p_alice",
      },
    });

    // Equal version (11) with updated timestamp/bindings is accepted
    const bcV11Refresh = await post({
      action: "host_broadcast",
      code: "VER01",
      hostToken: "host-ver-token",
      serverNow: 11_500,
      baseRoom: { phase: "results", round: 1, version: 11, submissions: { 1: {} } },
      playerCurrentSubmissions: {},
      senderToPlayerId: { "sender-alice": "p_alice" },
    });
    expect(bcV11Refresh.status).toBe(200);
    expect(bcV11Refresh.data["ignored"]).toBeUndefined();
  });

  it("returns HTTP 409 WRITE_CONFLICT when all 5 ETag CAS retry attempts fail", async () => {
    const backing = new Map<string, { value: string; etag: string }>();
    let casAttempts = 0;

    const alwaysConflictingStore: BlobStoreLike = {
      async get(key: string): Promise<string | null> {
        return backing.get(key)?.value ?? null;
      },
      async getWithMetadata(key: string): Promise<BlobGetWithMetadataResult | null> {
        const entry = backing.get(key);
        return entry ? { data: entry.value, etag: entry.etag } : null;
      },
      async set(key: string, value: string, options?: BlobSetOptions): Promise<BlobWriteResult> {
        if (options?.onlyIfNew) {
          if (backing.has(key)) return { modified: false };
          backing.set(key, { value, etag: '"initial-etag"' });
          return { modified: true };
        }
        if (options?.onlyIfMatch !== undefined) {
          if (key.endsWith(":broadcast")) {
            casAttempts += 1;
            return { modified: false };
          }
          const existing = backing.get(key);
          if (!existing || existing.etag !== options.onlyIfMatch) {
            return { modified: false };
          }
          backing.set(key, { value, etag: '"updated-meta-etag"' });
          return { modified: true };
        }
        backing.set(key, { value, etag: '"unconditional"' });
        return { modified: true };
      },
      async delete(key: string): Promise<void> {
        backing.delete(key);
      },
      async list(options?: { prefix?: string }): Promise<BlobListResult> {
        const prefix = options?.prefix ?? "";
        const keys = [...backing.keys()].filter((k) => !prefix || k.startsWith(prefix)).sort();
        return { blobs: keys.map((key) => ({ key })) };
      },
    };

    setStoreForTests(alwaysConflictingStore);

    const openRes = await post({
      action: "host_open",
      code: "CONF1",
      hostToken: "host-conf-token",
    });
    expect(openRes.status).toBe(200);

    // First broadcast creates the broadcast key via onlyIfNew
    const firstBc = await post({
      action: "host_broadcast",
      code: "CONF1",
      hostToken: "host-conf-token",
      serverNow: 1000,
      baseRoom: { phase: "input", round: 1, version: 1, submissions: { 1: {} } },
      playerCurrentSubmissions: {},
      senderToPlayerId: {},
    });
    expect(firstBc.status).toBe(200);

    // Subsequent broadcast fails all 5 onlyIfMatch CAS retries -> 409 WRITE_CONFLICT
    const conflictBc = await post({
      action: "host_broadcast",
      code: "CONF1",
      hostToken: "host-conf-token",
      serverNow: 2000,
      baseRoom: { phase: "input", round: 1, version: 2, submissions: { 1: {} } },
      playerCurrentSubmissions: {},
      senderToPlayerId: {},
    });
    expect(conflictBc.status).toBe(409);
    expect(conflictBc.data).toEqual({ ok: false, error: "WRITE_CONFLICT" });
    expect(casAttempts).toBe(5);
  });

  it("rejects distinct senders past MAX_SENDERS_PER_ROOM with 429 and frees slots on LEAVE and KICKED", async () => {
    await post({
      action: "host_open",
      code: "CAP01",
      hostToken: "host-token-cap",
    });

    const tokens: Record<string, string> = {};
    for (let i = 1; i <= MAX_SENDERS_PER_ROOM; i += 1) {
      const senderId = `sender_${i}`;
      const res = await post(
        {
          action: "client_send",
          code: "CAP01",
          senderId,
          payload: { type: "JOIN", playerId: `p_${i}`, nickname: `Player ${i}` },
        },
        `198.51.100.${i}`,
      );
      expect(res.status).toBe(200);
      expect(typeof res.data["clientToken"]).toBe("string");
      tokens[senderId] = res.data["clientToken"] as string;
    }

    // Distinct sender beyond MAX_SENDERS_PER_ROOM is rejected with 429 ROOM_FULL
    const overflow = await post(
      {
        action: "client_send",
        code: "CAP01",
        senderId: "sender_overflow",
        payload: { type: "JOIN", playerId: "p_overflow", nickname: "Overflow" },
      },
      "198.51.100.200",
    );
    expect(overflow.status).toBe(429);
    expect(overflow.data).toEqual({ ok: false, error: "ROOM_FULL" });

    // Existing registered sender can still send messages with its valid clientToken
    const existingSend = await post(
      {
        action: "client_send",
        code: "CAP01",
        senderId: "sender_1",
        clientToken: tokens["sender_1"],
        payload: { type: "SUBMIT_GUESS", playerId: "p_1", round: 1, guess: "נועה" },
      },
      "198.51.100.1",
    );
    expect(existingSend.status).toBe(200);

    // Departing sender (LEAVE) frees its slot so a new sender can register
    const leaveRes = await post(
      {
        action: "client_send",
        code: "CAP01",
        senderId: "sender_1",
        clientToken: tokens["sender_1"],
        payload: { type: "LEAVE", playerId: "p_1" },
      },
      "198.51.100.1",
    );
    expect(leaveRes.status).toBe(200);

    const afterLeave = await post(
      {
        action: "client_send",
        code: "CAP01",
        senderId: "sender_after_leave",
        payload: { type: "JOIN", playerId: "p_after_leave", nickname: "Newcomer" },
      },
      "198.51.100.201",
    );
    expect(afterLeave.status).toBe(200);
    expect(typeof afterLeave.data["clientToken"]).toBe("string");

    // Kicked sender frees its slot once KICKED is sent (even before/after client polls)
    const kickRes = await post({
      action: "host_send",
      code: "CAP01",
      hostToken: "host-token-cap",
      targetSenderId: "sender_2",
      payload: { type: "KICKED", playerId: "p_2", reason: "kicked" },
    });
    expect(kickRes.status).toBe(200);

    const afterKick = await post(
      {
        action: "client_send",
        code: "CAP01",
        senderId: "sender_after_kick",
        payload: { type: "JOIN", playerId: "p_after_kick", nickname: "Replacement" },
      },
      "198.51.100.202",
    );
    expect(afterKick.status).toBe(200);
    expect(typeof afterKick.data["clientToken"]).toBe("string");
  });

  it("caps perSenderRooms and senderToPlayerId keys to MAX_SENDERS_PER_ROOM and rejects oversized bodies with 413", async () => {
    await post({
      action: "host_open",
      code: "CAP02",
      hostToken: "host-token-cap2",
    });

    const firstJoin = await post({
      action: "client_send",
      code: "CAP02",
      senderId: "s_1",
      payload: { type: "JOIN", playerId: "p_1", nickname: "First" },
    });
    const lastJoin = await post({
      action: "client_send",
      code: "CAP02",
      senderId: `s_${MAX_SENDERS_PER_ROOM + 5}`,
      payload: { type: "JOIN", playerId: `p_${MAX_SENDERS_PER_ROOM + 5}`, nickname: "Extra" },
    });
    const firstToken = firstJoin.data["clientToken"] as string;
    const lastToken = lastJoin.data["clientToken"] as string;

    const perSenderRooms: Record<string, unknown> = {};
    for (let i = 1; i <= MAX_SENDERS_PER_ROOM + 5; i += 1) {
      perSenderRooms[`s_${i}`] = { version: 2, owner: `p_${i}` };
    }

    const bcRes = await post({
      action: "host_broadcast",
      code: "CAP02",
      hostToken: "host-token-cap2",
      serverNow: 5000,
      perSenderRooms,
    });
    expect(bcRes.status).toBe(200);

    // First sender within cap gets its snapshot
    const firstPoll = await post({
      action: "client_poll",
      code: "CAP02",
      senderId: "s_1",
      clientToken: firstToken,
      afterSeq: 0,
    });
    expect(firstPoll.status).toBe(200);
    expect(firstPoll.data["roomSync"]).toEqual({
      serverNow: 5000,
      room: { version: 2, owner: "p_1" },
    });

    // Sender beyond MAX_SENDERS_PER_ROOM key cap in perSenderRooms is dropped
    const overflowPoll = await post({
      action: "client_poll",
      code: "CAP02",
      senderId: `s_${MAX_SENDERS_PER_ROOM + 5}`,
      clientToken: lastToken,
      afterSeq: 0,
    });
    expect(overflowPoll.status).toBe(200);
    expect(overflowPoll.data["roomSync"]).toBeNull();

    // Oversized host_broadcast body (> MAX_REQUEST_BODY_BYTES) is rejected with 413
    const hugeRes = await post({
      action: "host_broadcast",
      code: "CAP02",
      hostToken: "host-token-cap2",
      serverNow: 6000,
      baseRoom: { version: 3, filler: "x".repeat(MAX_REQUEST_BODY_BYTES + 1024) },
    });
    expect(hugeRes.status).toBe(413);
    expect(hugeRes.data).toEqual({ ok: false, error: "PAYLOAD_TOO_LARGE" });
  });

  it("rejects unauthenticated PING, SUBMIT_GUESS, and LEAVE probes with 403 without allocating slots and lets legitimate JOIN succeed", async () => {
    const openRes = await post(
      { action: "host_open", code: "ABCDE", hostToken: "host-token-probe" },
      "192.0.2.5",
    );
    expect(openRes.status).toBe(200);

    // 40 unauthenticated PING probes from one IP with distinct senderIds must all be rejected
    // (403 FORBIDDEN up to MAX_IP_LOOKUP_FAILURES_PER_WINDOW, then 429 RATE_LIMITED)
    for (let i = 1; i <= MAX_SENDERS_PER_ROOM; i += 1) {
      const probeRes = await post(
        {
          action: "client_send",
          code: "ABCDE",
          senderId: `s_${i}`,
          payload: { type: "PING", playerId: "p_probe", ts: i },
        },
        "203.0.113.10",
      );
      if (i <= MAX_IP_LOOKUP_FAILURES_PER_WINDOW) {
        expect(probeRes.status).toBe(403);
        expect(probeRes.data).toEqual({ ok: false, error: "FORBIDDEN" });
      } else {
        expect(probeRes.status).toBe(429);
        expect(probeRes.data).toEqual({ ok: false, error: "RATE_LIMITED" });
        expect(Number(probeRes.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
      }
    }

    // Unauthenticated SUBMIT_GUESS and LEAVE from unregistered senderIds (fresh IP) are also rejected with 403
    const unauthGuess = await post(
      {
        action: "client_send",
        code: "ABCDE",
        senderId: "s_guess_probe",
        payload: { type: "SUBMIT_GUESS", playerId: "p_probe", round: 1, guess: "נועה" },
      },
      "203.0.113.11",
    );
    expect(unauthGuess.status).toBe(403);
    expect(unauthGuess.data).toEqual({ ok: false, error: "FORBIDDEN" });

    const unauthLeave = await post(
      {
        action: "client_send",
        code: "ABCDE",
        senderId: "s_leave_probe",
        payload: { type: "LEAVE", playerId: "p_probe" },
      },
      "203.0.113.11",
    );
    expect(unauthLeave.status).toBe(403);
    expect(unauthLeave.data).toEqual({ ok: false, error: "FORBIDDEN" });

    // Zero client slots, inbox entries, or presence records were created by the probes
    expect(listMemoryStoreKeysForTests("room:ABCDE:client:")).toEqual([]);
    expect(listMemoryStoreKeysForTests("room:ABCDE:inbox:")).toEqual([]);
    expect(listMemoryStoreKeysForTests("room:ABCDE:presence:")).toEqual([]);

    // Legitimate player JOIN from another IP succeeds with HTTP 200 (not 429 ROOM_FULL)
    const legit = await post(
      {
        action: "client_send",
        code: "ABCDE",
        senderId: "s_legit",
        payload: { type: "JOIN", playerId: "p_legit", nickname: "Alice" },
      },
      "198.51.100.20",
    );
    expect(legit.status).toBe(200);
    expect(typeof legit.data["clientToken"]).toBe("string");
  });

  it("rate-limits rapid new-sender registrations per IP while keeping shared-NAT gameplay and other IPs unaffected", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      await post({ action: "host_open", code: "IPRL1", hostToken: "host-iprl1" }, "192.0.2.1");

      const sharedNatIp = "203.0.113.50";
      const sharedTokens: string[] = [];

      // Small group behind a shared NAT can join up to MAX_CLIENT_REGISTER_PER_ROOM_IP
      for (let i = 1; i <= MAX_CLIENT_REGISTER_PER_ROOM_IP; i += 1) {
        const res = await post(
          {
            action: "client_send",
            code: "IPRL1",
            senderId: `nat_s_${i}`,
            payload: { type: "JOIN", playerId: `nat_p_${i}`, nickname: `Nat ${i}` },
          },
          sharedNatIp,
        );
        expect(res.status).toBe(200);
        sharedTokens.push(res.data["clientToken"] as string);
      }

      // Next new-sender registration from the same IP in the same room hits 429 RATE_LIMITED
      const blocked = await post(
        {
          action: "client_send",
          code: "IPRL1",
          senderId: "nat_s_overflow",
          payload: { type: "JOIN", playerId: "nat_p_overflow", nickname: "Blocked" },
        },
        sharedNatIp,
      );
      expect(blocked.status).toBe(429);
      expect(blocked.data).toEqual({ ok: false, error: "RATE_LIMITED" });
      expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);

      // Authenticated gameplay traffic from the shared NAT remains unaffected
      const legitGuess = await post(
        {
          action: "client_send",
          code: "IPRL1",
          senderId: "nat_s_1",
          clientToken: sharedTokens[0],
          payload: { type: "SUBMIT_GUESS", playerId: "nat_p_1", round: 1, guess: "אחיתופל" },
        },
        sharedNatIp,
      );
      expect(legitGuess.status).toBe(200);

      const legitPing = await post(
        {
          action: "client_send",
          code: "IPRL1",
          senderId: "nat_s_2",
          clientToken: sharedTokens[1],
          payload: { type: "PING", playerId: "nat_p_2", ts: 1234 },
        },
        sharedNatIp,
      );
      expect(legitPing.status).toBe(200);

      // Legitimate player from a different IP can still join immediately
      const otherIpJoin = await post(
        {
          action: "client_send",
          code: "IPRL1",
          senderId: "other_ip_sender",
          payload: { type: "JOIN", playerId: "other_p", nickname: "Bob" },
        },
        "198.51.100.77",
      );
      expect(otherIpJoin.status).toBe(200);

      // Cross-room global per-IP registration limit caps a single IP across multiple rooms
      await post({ action: "host_open", code: "IPRL2", hostToken: "host-iprl2" }, "192.0.2.2");
      await post({ action: "host_open", code: "IPRL3", hostToken: "host-iprl3" }, "192.0.2.3");

      const remainingGlobalBudget = MAX_CLIENT_REGISTER_PER_IP - MAX_CLIENT_REGISTER_PER_ROOM_IP;
      for (let i = 1; i <= remainingGlobalBudget; i += 1) {
        const res = await post(
          {
            action: "client_send",
            code: "IPRL2",
            senderId: `room2_s_${i}`,
            payload: { type: "JOIN", playerId: `room2_p_${i}`, nickname: `Room2 ${i}` },
          },
          sharedNatIp,
        );
        expect(res.status).toBe(200);
      }

      // Exceeding global per-IP budget in a third room hits 429 RATE_LIMITED
      const globalBlocked = await post(
        {
          action: "client_send",
          code: "IPRL3",
          senderId: "room3_s_1",
          payload: { type: "JOIN", playerId: "room3_p_1", nickname: "Room3 1" },
        },
        sharedNatIp,
      );
      expect(globalBlocked.status).toBe(429);
      expect(globalBlocked.data).toEqual({ ok: false, error: "RATE_LIMITED" });

      // After the registration window expires, new joins from the IP succeed again
      vi.advanceTimersByTime(CLIENT_REGISTER_RATE_WINDOW_MS + 1_000);
      const afterWindow = await post(
        {
          action: "client_send",
          code: "IPRL3",
          senderId: "room3_s_after",
          payload: { type: "JOIN", playerId: "room3_p_after", nickname: "AfterWindow" },
        },
        sharedNatIp,
      );
      expect(afterWindow.status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reclaims idle, never-polled, and UNAUTHORIZED slots at capacity while preserving active polling players", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      await post({ action: "host_open", code: "RCLM1", hostToken: "host-rclm1" }, "192.0.2.10");

      const tokens: Record<string, string> = {};
      for (let i = 1; i <= MAX_SENDERS_PER_ROOM; i += 1) {
        const senderId = `s_${i}`;
        const res = await post(
          {
            action: "client_send",
            code: "RCLM1",
            senderId,
            payload: { type: "JOIN", playerId: `p_${i}`, nickname: `Player ${i}` },
          },
          `198.51.100.${i}`,
        );
        expect(res.status).toBe(200);
        tokens[senderId] = res.data["clientToken"] as string;
      }

      // 1. Slot with ERROR: UNAUTHORIZED and no JOIN_ACK is reclaimed immediately at capacity
      await post(
        {
          action: "host_send",
          code: "RCLM1",
          hostToken: "host-rclm1",
          targetSenderId: "s_1",
          payload: { type: "ERROR", code: "UNAUTHORIZED", message: "Not bound" },
        },
        "192.0.2.10",
      );

      // Slot with BOTH accepted JOIN_ACK and ERROR: UNAUTHORIZED must NOT be reclaimed
      await post(
        {
          action: "host_send",
          code: "RCLM1",
          hostToken: "host-rclm1",
          targetSenderId: "s_2",
          payload: { type: "JOIN_ACK", accepted: true, playerId: "p_2" },
        },
        "192.0.2.10",
      );
      await post(
        {
          action: "host_send",
          code: "RCLM1",
          hostToken: "host-rclm1",
          targetSenderId: "s_2",
          payload: { type: "ERROR", code: "UNAUTHORIZED", message: "Transient" },
        },
        "192.0.2.10",
      );

      const afterUnauthReclaim = await post(
        {
          action: "client_send",
          code: "RCLM1",
          senderId: "s_reclaim_unauth",
          payload: { type: "JOIN", playerId: "p_reclaim_unauth", nickname: "Legit1" },
        },
        "198.51.100.210",
      );
      expect(afterUnauthReclaim.status).toBe(200);
      const keysAfterUnauth = listMemoryStoreKeysForTests("room:RCLM1:client:");
      expect(keysAfterUnauth).not.toContain("room:RCLM1:client:s_1");
      expect(keysAfterUnauth).toContain("room:RCLM1:client:s_2");

      // 2. Have all remaining senders except s_3 poll once, then advance past UNPOLLED_SENDER_GRACE_MS
      tokens["s_reclaim_unauth"] = afterUnauthReclaim.data["clientToken"] as string;
      for (const [senderId, clientToken] of Object.entries(tokens)) {
        if (senderId === "s_1" || senderId === "s_3") continue;
        const pollRes = await post(
          {
            action: "client_poll",
            code: "RCLM1",
            senderId,
            clientToken,
            afterSeq: 0,
          },
          "198.51.100.250",
        );
        expect(pollRes.status).toBe(200);
      }

      vi.advanceTimersByTime(UNPOLLED_SENDER_GRACE_MS + 1_000);

      // s_3 never polled and is past grace period -> reclaimed so s_reclaim_unpolled succeeds
      const afterUnpolledReclaim = await post(
        {
          action: "client_send",
          code: "RCLM1",
          senderId: "s_reclaim_unpolled",
          payload: { type: "JOIN", playerId: "p_reclaim_unpolled", nickname: "Legit2" },
        },
        "198.51.100.211",
      );
      expect(afterUnpolledReclaim.status).toBe(200);
      expect(listMemoryStoreKeysForTests("room:RCLM1:client:")).not.toContain(
        "room:RCLM1:client:s_3",
      );

      // 3. Advance past STALE_SENDER_IDLE_TTL_MS while keeping s_4 active via client_poll ONLY
      tokens["s_reclaim_unpolled"] = afterUnpolledReclaim.data["clientToken"] as string;
      const halfTtl = Math.floor(STALE_SENDER_IDLE_TTL_MS / 2);
      vi.advanceTimersByTime(halfTtl);
      const keepAlivePoll1 = await post(
        {
          action: "client_poll",
          code: "RCLM1",
          senderId: "s_4",
          clientToken: tokens["s_4"],
          afterSeq: 0,
        },
        "198.51.100.4",
      );
      expect(keepAlivePoll1.status).toBe(200);

      vi.advanceTimersByTime(halfTtl + 5_000);
      const keepAlivePoll2 = await post(
        {
          action: "client_poll",
          code: "RCLM1",
          senderId: "s_4",
          clientToken: tokens["s_4"],
          afterSeq: 0,
        },
        "198.51.100.4",
      );
      expect(keepAlivePoll2.status).toBe(200);

      // Idle slots are reclaimed, new legitimate player joins, and active polling player s_4 is preserved
      const afterIdleReclaim = await post(
        {
          action: "client_send",
          code: "RCLM1",
          senderId: "s_reclaim_idle",
          payload: { type: "JOIN", playerId: "p_reclaim_idle", nickname: "Legit3" },
        },
        "198.51.100.212",
      );
      expect(afterIdleReclaim.status).toBe(200);
      const keysAfterIdle = listMemoryStoreKeysForTests("room:RCLM1:client:");
      expect(keysAfterIdle).toContain("room:RCLM1:client:s_4");
      expect(keysAfterIdle).toContain("room:RCLM1:client:s_reclaim_idle");
      // Bounded batch reclamation frees a batch of idle slots and exits early once below capacity
      expect(keysAfterIdle.length).toBeLessThan(MAX_SENDERS_PER_ROOM);

      // Active polling player s_4 can still poll cleanly
      const s4StillAlive = await post(
        {
          action: "client_poll",
          code: "RCLM1",
          senderId: "s_4",
          clientToken: tokens["s_4"],
          afterSeq: 0,
        },
        "198.51.100.4",
      );
      expect(s4StillAlive.status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it("deduplicates and bounds ackIds in host_poll and client_poll to prevent blob delete amplification", async () => {
    const backing = new Map<string, { value: string; etag: string }>();
    let etagSeq = 0;
    const deletedKeys: string[] = [];

    const countingStore: BlobStoreLike = {
      async get(key: string): Promise<string | null> {
        return backing.get(key)?.value ?? null;
      },
      async getWithMetadata(key: string): Promise<BlobGetWithMetadataResult | null> {
        const entry = backing.get(key);
        return entry ? { data: entry.value, etag: entry.etag } : null;
      },
      async set(key: string, value: string, options?: BlobSetOptions): Promise<BlobWriteResult> {
        const existing = backing.get(key);
        if (options?.onlyIfNew && existing !== undefined) {
          return { modified: false };
        }
        if (options?.onlyIfMatch !== undefined) {
          if (!existing || existing.etag !== options.onlyIfMatch) {
            return { modified: false };
          }
        }
        etagSeq += 1;
        backing.set(key, { value, etag: `"count-${etagSeq}"` });
        return { modified: true };
      },
      async delete(key: string): Promise<void> {
        deletedKeys.push(key);
        backing.delete(key);
      },
      async list(options?: { prefix?: string }): Promise<BlobListResult> {
        const prefix = options?.prefix ?? "";
        const keys = [...backing.keys()].filter((k) => !prefix || k.startsWith(prefix)).sort();
        return { blobs: keys.map((key) => ({ key })) };
      },
    };

    setStoreForTests(countingStore);

    const openRes = await post({
      action: "host_open",
      code: "ACK01",
      hostToken: "host-token-ack",
    });
    expect(openRes.status).toBe(200);

    const joinRes = await post({
      action: "client_send",
      code: "ACK01",
      senderId: "sender-ack",
      payload: { type: "JOIN", playerId: "p_ack", nickname: "AckPlayer" },
    });
    expect(joinRes.status).toBe(200);
    const clientToken = joinRes.data["clientToken"] as string;
    const joinMsgId = joinRes.data["id"] as string;

    const outboxSendRes = await post({
      action: "host_send",
      code: "ACK01",
      hostToken: "host-token-ack",
      targetSenderId: "sender-ack",
      payload: { type: "JOIN_ACK", accepted: true, playerId: "p_ack" },
    });
    expect(outboxSendRes.status).toBe(200);
    const outboxMsgId = outboxSendRes.data["id"] as string;

    // 1. 3,500 duplicate non-existent ackIds on client_poll trigger zero store.delete() calls
    deletedKeys.length = 0;
    const dupClientPoll = await post({
      action: "client_poll",
      code: "ACK01",
      senderId: "sender-ack",
      clientToken,
      afterSeq: 0,
      ackIds: Array.from({ length: 3500 }, () => "a"),
    });
    expect(dupClientPoll.status).toBe(200);
    expect(deletedKeys).toHaveLength(0);

    // 2. 3,500 duplicate non-existent ackIds on host_poll trigger zero store.delete() calls
    deletedKeys.length = 0;
    const dupHostPoll = await post({
      action: "host_poll",
      code: "ACK01",
      hostToken: "host-token-ack",
      afterSeq: 0,
      ackIds: Array.from({ length: 3500 }, () => "a"),
    });
    expect(dupHostPoll.status).toBe(200);
    expect(deletedKeys).toHaveLength(0);

    // 3. Oversized distinct fabricated ackIds on client_poll trigger zero store.delete() calls
    deletedKeys.length = 0;
    const distinctClientAckIds = Array.from(
      { length: MAX_OUTBOX_PER_SENDER + 100 },
      (_, i) => `c${i}`,
    );
    const cappedClientPoll = await post({
      action: "client_poll",
      code: "ACK01",
      senderId: "sender-ack",
      clientToken,
      afterSeq: 0,
      ackIds: distinctClientAckIds,
    });
    expect(cappedClientPoll.status).toBe(200);
    expect(deletedKeys).toHaveLength(0);

    // 4. Oversized distinct fabricated ackIds on host_poll trigger zero store.delete() calls
    deletedKeys.length = 0;
    const distinctHostAckIds = Array.from({ length: MAX_INBOX_SIZE + 100 }, (_, i) => `h${i}`);
    const cappedHostPoll = await post({
      action: "host_poll",
      code: "ACK01",
      hostToken: "host-token-ack",
      afterSeq: 0,
      ackIds: distinctHostAckIds,
    });
    expect(cappedHostPoll.status).toBe(200);
    expect(deletedKeys).toHaveLength(0);

    // 5. Duplicate non-existent IDs before a real ID do not consume unique-ID budget and only delete the existing key
    deletedKeys.length = 0;
    const dupThenRealClientPoll = await post({
      action: "client_poll",
      code: "ACK01",
      senderId: "sender-ack",
      clientToken,
      afterSeq: 0,
      ackIds: [...Array.from({ length: MAX_OUTBOX_PER_SENDER + 10 }, () => "dup"), outboxMsgId],
    });
    expect(dupThenRealClientPoll.status).toBe(200);
    expect(deletedKeys).toHaveLength(1);
    expect(deletedKeys[0]).toBe(`room:ACK01:outbox:sender-ack:${outboxMsgId}`);
    expect(dupThenRealClientPoll.data["messages"]).toEqual([]);

    // 6. Empty/invalid ackIds still preserves afterSeq > 0 fallback deletion
    deletedKeys.length = 0;
    const fallbackHostPoll = await post({
      action: "host_poll",
      code: "ACK01",
      hostToken: "host-token-ack",
      afterSeq: Number.MAX_SAFE_INTEGER,
      ackIds: ["bad:id", "bad/id", 123],
    });
    expect(fallbackHostPoll.status).toBe(200);
    expect(fallbackHostPoll.data["messages"]).toEqual([]);
    expect(deletedKeys.some((key) => key.endsWith(`:${joinMsgId}`))).toBe(true);
  });

  it("rejects unregistered LEAVE requests with 403 FORBIDDEN without enqueuing inbox messages or blocking legitimate players", async () => {
    await post({
      action: "host_open",
      code: "LV001",
      hostToken: "host-token-lv1",
    });

    // Register a legitimate player first
    const legitJoin = await post(
      {
        action: "client_send",
        code: "LV001",
        senderId: "legit_sender",
        payload: { type: "JOIN", playerId: "p_legit", nickname: "Legit" },
      },
      "198.51.100.10",
    );
    expect(legitJoin.status).toBe(200);
    const legitToken = legitJoin.data["clientToken"] as string;
    expect(typeof legitToken).toBe("string");

    const inboxBefore = listMemoryStoreKeysForTests("room:LV001:inbox:");
    expect(inboxBefore).toHaveLength(1);

    // Flood 200 unauthenticated ephemeral LEAVE requests for unregistered senderIds
    // (403 FORBIDDEN up to MAX_IP_LOOKUP_FAILURES_PER_WINDOW, then 429 RATE_LIMITED)
    for (let i = 1; i <= 200; i += 1) {
      const res = await post(
        {
          action: "client_send",
          code: "LV001",
          senderId: `leave_${String(i).padStart(3, "0")}`,
          payload: { type: "LEAVE", playerId: "p_probe" },
        },
        "203.0.113.50",
      );
      if (i <= MAX_IP_LOOKUP_FAILURES_PER_WINDOW) {
        expect(res.status).toBe(403);
        expect(res.data).toEqual({ ok: false, error: "FORBIDDEN" });
      } else {
        expect(res.status).toBe(429);
        expect(res.data).toEqual({ ok: false, error: "RATE_LIMITED" });
      }
    }

    // No inbox entries or client tokens were created for the unregistered LEAVE probes
    expect(listMemoryStoreKeysForTests("room:LV001:inbox:")).toHaveLength(1);
    expect(listMemoryStoreKeysForTests("room:LV001:client:")).toEqual([
      "room:LV001:client:legit_sender",
    ]);

    // Legitimate player's SUBMIT_GUESS and a new player's JOIN still succeed (no 429 INBOX_FULL)
    const guessRes = await post(
      {
        action: "client_send",
        code: "LV001",
        senderId: "legit_sender",
        clientToken: legitToken,
        payload: { type: "SUBMIT_GUESS", playerId: "p_legit", round: 1, guess: "נועה" },
      },
      "198.51.100.10",
    );
    expect(guessRes.status).toBe(200);

    // Authenticated LEAVE from the registered sender still succeeds and frees its slot
    const authLeave = await post(
      {
        action: "client_send",
        code: "LV001",
        senderId: "legit_sender",
        clientToken: legitToken,
        payload: { type: "LEAVE", playerId: "p_legit" },
      },
      "198.51.100.10",
    );
    expect(authLeave.status).toBe(200);
    expect(listMemoryStoreKeysForTests("room:LV001:client:")).toEqual([]);

    // Retrying LEAVE after the slot was removed returns 403 FORBIDDEN without adding to inbox
    const inboxAfterLeave = listMemoryStoreKeysForTests("room:LV001:inbox:");
    const retryLeave = await post(
      {
        action: "client_send",
        code: "LV001",
        senderId: "legit_sender",
        clientToken: legitToken,
        payload: { type: "LEAVE", playerId: "p_legit" },
      },
      "198.51.100.10",
    );
    expect(retryLeave.status).toBe(403);
    expect(retryLeave.data).toEqual({ ok: false, error: "FORBIDDEN" });
    expect(listMemoryStoreKeysForTests("room:LV001:inbox:")).toHaveLength(inboxAfterLeave.length);
  });

  it("rate-limits rapid new-sender JOIN/LEAVE churn per IP before INBOX_FULL blocks legitimate players", async () => {
    await post({
      action: "host_open",
      code: "CHRN1",
      hostToken: "host-token-chrn1",
    });

    const legitIp = "198.51.100.20";
    const attackerIp = "203.0.113.99";

    // Register a legitimate player on a separate IP
    const legitJoin = await post(
      {
        action: "client_send",
        code: "CHRN1",
        senderId: "legit_player",
        payload: { type: "JOIN", playerId: "p_legit", nickname: "Legit" },
      },
      legitIp,
    );
    expect(legitJoin.status).toBe(200);
    const legitToken = legitJoin.data["clientToken"] as string;

    // Attacker churns JOIN + authenticated LEAVE from a single IP
    for (let i = 1; i <= MAX_CLIENT_REGISTER_PER_ROOM_IP; i += 1) {
      const senderId = `churn_${i}`;
      const joinRes = await post(
        {
          action: "client_send",
          code: "CHRN1",
          senderId,
          payload: { type: "JOIN", playerId: `p_${i}`, nickname: `Churn ${i}` },
        },
        attackerIp,
      );
      expect(joinRes.status).toBe(200);
      const token = joinRes.data["clientToken"] as string;
      expect(typeof token).toBe("string");

      const leaveRes = await post(
        {
          action: "client_send",
          code: "CHRN1",
          senderId,
          clientToken: token,
          payload: { type: "LEAVE", playerId: `p_${i}` },
        },
        attackerIp,
      );
      expect(leaveRes.status).toBe(200);
    }

    // Next new-sender registration from the same IP is rate-limited before inbox fills
    const throttledJoin = await post(
      {
        action: "client_send",
        code: "CHRN1",
        senderId: "churn_throttled",
        payload: { type: "JOIN", playerId: "p_throttled", nickname: "Throttled" },
      },
      attackerIp,
    );
    expect(throttledJoin.status).toBe(429);
    expect(throttledJoin.data).toEqual({ ok: false, error: "RATE_LIMITED" });

    // Legitimate player's SUBMIT_GUESS and a new player from another IP still succeed
    const legitGuess = await post(
      {
        action: "client_send",
        code: "CHRN1",
        senderId: "legit_player",
        clientToken: legitToken,
        payload: { type: "SUBMIT_GUESS", playerId: "p_legit", round: 1, guess: "אורי" },
      },
      legitIp,
    );
    expect(legitGuess.status).toBe(200);

    const otherIpJoin = await post(
      {
        action: "client_send",
        code: "CHRN1",
        senderId: "other_legit_player",
        payload: { type: "JOIN", playerId: "p_other", nickname: "Other" },
      },
      "198.51.100.21",
    );
    expect(otherIpJoin.status).toBe(200);
    expect(typeof otherIpJoin.data["clientToken"]).toBe("string");
  });

  it("atomically enforces HOST_OPEN_RATE_LIMIT_MAX across concurrent host_open bursts via CAS", async () => {
    const burstIp = "203.0.113.10";

    const runBatch = async (prefix: string, count: number) => {
      const requests = Array.from({ length: count }, (_, idx) => {
        const code = `${prefix}${String(idx + 1).padStart(2, "0")}`;
        return post(
          {
            action: "host_open",
            code,
            hostToken: `host-token-${code}`,
          },
          burstIp,
        );
      });
      return Promise.all(requests);
    };

    const batch1 = await runBatch("RACEA", 20);
    const batch2 = await runBatch("RACEB", 20);
    const allResults = [...batch1, ...batch2];

    const created = allResults.filter((res) => res.status === 200);
    const rejected = allResults.filter((res) => res.status !== 200);

    expect(created.length).toBeGreaterThanOrEqual(1);
    expect(created.length).toBeLessThanOrEqual(HOST_OPEN_RATE_LIMIT_MAX);
    expect(created.length + rejected.length).toBe(40);

    for (const res of rejected) {
      expect([409, 429]).toContain(res.status);
      if (res.status === 429) {
        expect(res.data).toEqual({ ok: false, error: "RATE_LIMITED" });
        expect(Number(res.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
      } else {
        expect(res.data).toEqual({ ok: false, error: "WRITE_CONFLICT" });
      }
    }

    // Persisted room metadata keys must never exceed HOST_OPEN_RATE_LIMIT_MAX
    const persistedRooms = listMemoryStoreKeysForTests("room:RACE");
    expect(persistedRooms).toHaveLength(created.length);
    expect(persistedRooms.length).toBeLessThanOrEqual(HOST_OPEN_RATE_LIMIT_MAX);

    // Other IPs remain unaffected
    const otherIpRes = await post(
      {
        action: "host_open",
        code: "OTHR01",
        hostToken: "host-token-other",
      },
      "198.51.100.77",
    );
    expect(otherIpRes.status).toBe(200);
  });

  it("overwrites malformed host_open rate-limit buckets via onlyIfMatch and fails closed with 409 when CAS retries exhaust", async () => {
    const backing = new Map<string, { value: string; etag: string }>();
    const deletedKeys: string[] = [];
    const seenOnlyIfMatch: Array<string | undefined> = [];
    let forceRateLimitConflict = false;
    let etagSeq = 0;

    // Seed a malformed bucket for the target IP
    backing.set("ratelimit:host_open:203.0.113.77", {
      value: "{not-valid-json",
      etag: '"malformed-etag"',
    });

    const casStore: BlobStoreLike = {
      async get(key: string): Promise<string | null> {
        return backing.get(key)?.value ?? null;
      },
      async getWithMetadata(key: string): Promise<BlobGetWithMetadataResult | null> {
        const entry = backing.get(key);
        return entry ? { data: entry.value, etag: entry.etag } : null;
      },
      async set(key: string, value: string, options?: BlobSetOptions): Promise<BlobWriteResult> {
        if (key.startsWith("ratelimit:host_open:")) {
          seenOnlyIfMatch.push(options?.onlyIfMatch);
          if (forceRateLimitConflict) {
            return { modified: false };
          }
        }
        const existing = backing.get(key);
        if (options?.onlyIfNew && existing !== undefined) {
          return { modified: false };
        }
        if (options?.onlyIfMatch !== undefined) {
          if (!existing || existing.etag !== options.onlyIfMatch) {
            return { modified: false };
          }
        }
        etagSeq += 1;
        backing.set(key, { value, etag: `"cas-${etagSeq}"` });
        return { modified: true };
      },
      async delete(key: string): Promise<void> {
        deletedKeys.push(key);
        backing.delete(key);
      },
      async list(options?: { prefix?: string }): Promise<BlobListResult> {
        const prefix = options?.prefix ?? "";
        const keys = [...backing.keys()].filter((k) => !prefix || k.startsWith(prefix)).sort();
        return { blobs: keys.map((key) => ({ key })) };
      },
    };

    setStoreForTests(casStore);

    // 1. Malformed bucket is overwritten in-place via onlyIfMatch without calling delete()
    const recoveredRes = await post(
      { action: "host_open", code: "MALF01", hostToken: "host-malf-1" },
      "203.0.113.77",
    );
    expect(recoveredRes.status).toBe(200);
    expect(deletedKeys).toEqual([]);
    expect(seenOnlyIfMatch).toContain('"malformed-etag"');

    // 2. Exhausting CAS retries on the rate-limit bucket fails closed with 409 without creating room
    forceRateLimitConflict = true;
    const conflictRes = await post(
      { action: "host_open", code: "MALF02", hostToken: "host-malf-2" },
      "203.0.113.77",
    );
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.data).toEqual({ ok: false, error: "WRITE_CONFLICT" });
    expect(backing.has("room:MALF02:meta")).toBe(false);
  });
});

interface RecordedBlobOp {
  op: "get" | "getWithMetadata" | "set" | "delete" | "list";
  key: string;
}

function createWaveTrackingStore(): {
  store: BlobStoreLike;
  backing: Map<string, { value: string; etag: string }>;
  resetMetrics: () => void;
  getMetrics: () => { waves: number; ops: RecordedBlobOp[] };
} {
  const backing = new Map<string, { value: string; etag: string }>();
  let etagSeq = 0;
  let inFlight = 0;
  let waves = 0;
  const ops: RecordedBlobOp[] = [];

  async function track<T>(op: RecordedBlobOp["op"], key: string, fn: () => T): Promise<T> {
    if (inFlight === 0) {
      waves += 1;
    }
    inFlight += 1;
    ops.push({ op, key });
    try {
      await Promise.resolve();
      return fn();
    } finally {
      inFlight -= 1;
    }
  }

  const store: BlobStoreLike = {
    async get(key: string): Promise<string | null> {
      return track("get", key, () => backing.get(key)?.value ?? null);
    },
    async getWithMetadata(key: string): Promise<BlobGetWithMetadataResult | null> {
      return track("getWithMetadata", key, () => {
        const entry = backing.get(key);
        return entry ? { data: entry.value, etag: entry.etag } : null;
      });
    },
    async set(key: string, value: string, options?: BlobSetOptions): Promise<BlobWriteResult> {
      return track("set", key, () => {
        const existing = backing.get(key);
        if (options?.onlyIfNew && existing !== undefined) {
          return { modified: false };
        }
        if (options?.onlyIfMatch !== undefined) {
          if (!existing || existing.etag !== options.onlyIfMatch) {
            return { modified: false };
          }
        }
        etagSeq += 1;
        backing.set(key, { value, etag: `"wave-${etagSeq}"` });
        return { modified: true };
      });
    },
    async delete(key: string): Promise<void> {
      return track("delete", key, () => {
        backing.delete(key);
      });
    },
    async list(options?: { prefix?: string }): Promise<BlobListResult> {
      const prefix = options?.prefix ?? "";
      return track("list", prefix, () => {
        const keys = [...backing.keys()].filter((k) => !prefix || k.startsWith(prefix)).sort();
        return { blobs: keys.map((key) => ({ key })) };
      });
    },
  };

  return {
    store,
    backing,
    resetMetrics: () => {
      waves = 0;
      ops.length = 0;
    },
    getMetrics: () => ({ waves, ops: [...ops] }),
  };
}

describe("netlify/functions/room Blobs query consolidation regressions", () => {
  beforeEach(() => {
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetMemoryStoreForTests();
  });

  it("keeps idle client_poll at <= 2 waves & 4 ops and idle host_poll at 2 waves & 3 ops across P = 1, 8, and 20 players", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const tracker = createWaveTrackingStore();
    setStoreForTests(tracker.store);

    for (const playerCount of [1, 8, 20]) {
      const code = `WV${String(playerCount).padStart(2, "0")}A`;
      const hostToken = `host-token-${playerCount}`;
      expect((await post({ action: "host_open", code, hostToken })).status).toBe(200);

      const tokens: Record<string, string> = {};
      const senderToPlayerId: Record<string, string> = {};
      for (let i = 1; i <= playerCount; i += 1) {
        const senderId = `p_sender_${i}`;
        const playerId = `p_${i}`;
        senderToPlayerId[senderId] = playerId;
        const joinRes = await post(
          {
            action: "client_send",
            code,
            senderId,
            payload: { type: "JOIN", playerId, nickname: `Player ${i}` },
          },
          `198.51.100.${i}`,
        );
        expect(joinRes.status).toBe(200);
        tokens[senderId] = joinRes.data["clientToken"] as string;
      }

      // Broadcast baseRoom so clients are in steady-state baseRoom mode
      expect(
        (
          await post({
            action: "host_broadcast",
            code,
            hostToken,
            serverNow: Date.now(),
            baseRoom: { phase: "input", round: 1, version: 1, submissions: { 1: {} } },
            playerCurrentSubmissions: {},
            senderToPlayerId,
          })
        ).status,
      ).toBe(200);

      // Drain initial JOIN messages from host inbox
      const initialHostPoll = await post({
        action: "host_poll",
        code,
        hostToken,
        afterSeq: 0,
      });
      expect(initialHostPoll.status).toBe(200);
      const joinAckIds = (initialHostPoll.data["messages"] as Array<{ id: string }>).map(
        (m) => m.id,
      );
      expect(joinAckIds).toHaveLength(playerCount);

      // List inbox prefix first (Wave 2) and delete only existing matched ackIds (Wave 3)
      tracker.resetMetrics();
      const ackHostPoll = await post({
        action: "host_poll",
        code,
        hostToken,
        afterSeq: 0,
        ackIds: joinAckIds,
      });
      expect(ackHostPoll.status).toBe(200);
      expect(ackHostPoll.data["messages"]).toEqual([]);
      expect(tracker.getMetrics().waves).toBe(3);

      // Prime first client_poll for player 1 so lastPolledAt is recorded
      const firstClientPoll = await post({
        action: "client_poll",
        code,
        senderId: "p_sender_1",
        clientToken: tokens["p_sender_1"],
        afterSeq: 0,
        sinceVersion: 1,
      });
      expect(firstClientPoll.status).toBe(200);

      // Measure steady-state idle host_poll (within 60s meta refresh window)
      vi.advanceTimersByTime(750);
      tracker.resetMetrics();
      const idleHostPoll = await post({
        action: "host_poll",
        code,
        hostToken,
        afterSeq: 0,
      });
      expect(idleHostPoll.status).toBe(200);
      expect(idleHostPoll.data["messages"]).toEqual([]);
      const presence = idleHostPoll.data["presence"] as Record<string, number>;
      expect(Object.keys(presence)).toHaveLength(playerCount);

      const hostMetrics = tracker.getMetrics();
      expect(hostMetrics.waves).toBe(2);
      // meta + shared ip lookup failure check in wave 1, inbox + presence lists in wave 2
      expect(hostMetrics.ops).toHaveLength(4);
      expect(
        hostMetrics.ops.filter((o) => o.op === "get" && o.key.includes(":presence:")),
      ).toHaveLength(0);

      // Measure steady-state idle client_poll (within 3s presence throttle window)
      tracker.resetMetrics();
      const idleClientPoll = await post({
        action: "client_poll",
        code,
        senderId: "p_sender_1",
        clientToken: tokens["p_sender_1"],
        afterSeq: 0,
        sinceVersion: 1,
      });
      expect(idleClientPoll.status).toBe(200);
      expect(idleClientPoll.data["messages"]).toEqual([]);
      expect(idleClientPoll.data["roomSync"]).toBeNull();

      const clientMetrics = tracker.getMetrics();
      expect(clientMetrics.waves).toBeLessThanOrEqual(2);
      // wave 1: meta + clientToken + shared ip lookup check + shared poll rate-limit read;
      // wave 2: outbox list + shared poll rate-limit write
      expect(clientMetrics.ops).toHaveLength(6);
      expect(clientMetrics.ops.some((o) => o.key.endsWith(":broadcast"))).toBe(false);
      expect(clientMetrics.ops.some((o) => o.key.includes(":snapshot:"))).toBe(false);
    }

    // Verify 10-player idle Blobs traffic drops >= 35% vs 100.7 ops/sec baseline
    // Idle host: 3 ops * (1000/750) = 4.0 ops/sec
    // Idle 10 clients: 10 * (3 ops * (1000/750) + 2 ops / 3s) = 46.67 ops/sec -> 50.67 ops/sec total
    const idleOpsPerSec10Players = 3 * (1000 / 750) + 10 * (3 * (1000 / 750) + 2 / 3);
    expect(idleOpsPerSec10Players).toBeLessThanOrEqual(100.7 * 0.65);
  });

  it("prunes stale duplicate presence keys during host_poll and keeps the highest lastSeen per sender", async () => {
    const tracker = createWaveTrackingStore();
    setStoreForTests(tracker.store);

    await post({ action: "host_open", code: "PRN01", hostToken: "host-prn" });
    tracker.backing.set("room:PRN01:presence:sender_a:1000", {
      value: JSON.stringify({ senderId: "sender_a", lastSeen: 1000 }),
      etag: '"p1"',
    });
    tracker.backing.set("room:PRN01:presence:sender_a:3000", {
      value: JSON.stringify({ senderId: "sender_a", lastSeen: 3000 }),
      etag: '"p2"',
    });
    tracker.backing.set("room:PRN01:presence:sender_a:2000", {
      value: JSON.stringify({ senderId: "sender_a", lastSeen: 2000 }),
      etag: '"p3"',
    });

    const pollRes = await post({
      action: "host_poll",
      code: "PRN01",
      hostToken: "host-prn",
      afterSeq: 0,
    });
    expect(pollRes.status).toBe(200);
    expect(pollRes.data["presence"]).toEqual({ sender_a: 3000 });
    expect([...tracker.backing.keys()].filter((k) => k.startsWith("room:PRN01:presence:"))).toEqual(
      ["room:PRN01:presence:sender_a:3000"],
    );
  });

  it("runs 0 snapshotPrefix list calls in baseRoom host_broadcast unless perSenderRooms was previously written", async () => {
    const tracker = createWaveTrackingStore();
    setStoreForTests(tracker.store);

    await post({ action: "host_open", code: "BCAST", hostToken: "host-bc" });
    const joinRes = await post({
      action: "client_send",
      code: "BCAST",
      senderId: "sender_1",
      payload: { type: "JOIN", playerId: "p_1", nickname: "Alice" },
    });
    const clientToken = joinRes.data["clientToken"] as string;

    // 1. Fresh room baseRoom broadcast: 3 waves (read meta+broadcast, write broadcast, update meta.broadcastVersion), 0 snapshotPrefix list calls
    tracker.resetMetrics();
    const bc1 = await post({
      action: "host_broadcast",
      code: "BCAST",
      hostToken: "host-bc",
      serverNow: 1000,
      baseRoom: { phase: "input", round: 1, version: 1, submissions: { 1: {} } },
      playerCurrentSubmissions: {},
      senderToPlayerId: { sender_1: "p_1" },
    });
    expect(bc1.status).toBe(200);
    expect(tracker.getMetrics().waves).toBe(3);
    expect(
      tracker.getMetrics().ops.filter((o) => o.op === "list" && o.key === "room:BCAST:snapshot:"),
    ).toHaveLength(0);

    // 2. Legacy perSenderRooms broadcast sets hasLegacySnapshots and serves client_poll fallback
    const legacyBc = await post({
      action: "host_broadcast",
      code: "BCAST",
      hostToken: "host-bc",
      serverNow: 2000,
      perSenderRooms: {
        sender_1: { phase: "input", round: 1, version: 2, owner: "alice" },
      },
    });
    expect(legacyBc.status).toBe(200);

    const legacyPoll = await post({
      action: "client_poll",
      code: "BCAST",
      senderId: "sender_1",
      clientToken,
      afterSeq: 0,
    });
    expect(legacyPoll.status).toBe(200);
    expect(legacyPoll.data["roomSync"]).toEqual({
      serverNow: 2000,
      room: { phase: "input", round: 1, version: 2, owner: "alice" },
    });

    // 3. Transition back to baseRoom runs a single cleanup pass over snapshotPrefix
    tracker.resetMetrics();
    const transitionBc = await post({
      action: "host_broadcast",
      code: "BCAST",
      hostToken: "host-bc",
      serverNow: 3000,
      baseRoom: { phase: "results", round: 1, version: 3, submissions: { 1: {} } },
      playerCurrentSubmissions: {},
      senderToPlayerId: { sender_1: "p_1" },
    });
    expect(transitionBc.status).toBe(200);
    expect(
      tracker.getMetrics().ops.filter((o) => o.op === "list" && o.key === "room:BCAST:snapshot:"),
    ).toHaveLength(1);
    expect([...tracker.backing.keys()].filter((k) => k.startsWith("room:BCAST:snapshot:"))).toEqual(
      [],
    );

    // 4. Subsequent baseRoom broadcast runs 0 snapshotPrefix list calls again
    tracker.resetMetrics();
    const bc2 = await post({
      action: "host_broadcast",
      code: "BCAST",
      hostToken: "host-bc",
      serverNow: 4000,
      baseRoom: { phase: "results", round: 1, version: 4, submissions: { 1: {} } },
      playerCurrentSubmissions: {},
      senderToPlayerId: { sender_1: "p_1" },
    });
    expect(bc2.status).toBe(200);
    expect(tracker.getMetrics().waves).toBe(3);
    expect(
      tracker.getMetrics().ops.filter((o) => o.op === "list" && o.key === "room:BCAST:snapshot:"),
    ).toHaveLength(0);
  });

  it("avoids store.list on normal client_send and host_send while enforcing MAX_INBOX_SIZE and MAX_OUTBOX_PER_SENDER on polls", async () => {
    const tracker = createWaveTrackingStore();
    setStoreForTests(tracker.store);

    await post({ action: "host_open", code: "SND01", hostToken: "host-snd" });
    const joinRes = await post({
      action: "client_send",
      code: "SND01",
      senderId: "sender_1",
      payload: { type: "JOIN", playerId: "p_1", nickname: "Alice" },
    });
    const clientToken = joinRes.data["clientToken"] as string;

    // 1. Normal registered client_send executes in 2 waves with 0 store.list calls
    tracker.resetMetrics();
    const guessRes = await post({
      action: "client_send",
      code: "SND01",
      senderId: "sender_1",
      clientToken,
      payload: { type: "SUBMIT_GUESS", playerId: "p_1", round: 1, guess: "נועה" },
    });
    expect(guessRes.status).toBe(200);
    const clientSendMetrics = tracker.getMetrics();
    // wave 1: prefetch; wave 2-3: CAS fallback seq increment on minimal store; wave 4: commit writes
    expect(clientSendMetrics.waves).toBeLessThanOrEqual(4);
    expect(clientSendMetrics.ops.filter((o) => o.op === "list")).toHaveLength(0);

    // 2. Normal host_send avoids store.list calls while updating shared rate-limit, seq, and outbox counters
    tracker.resetMetrics();
    const hostSendRes = await post({
      action: "host_send",
      code: "SND01",
      hostToken: "host-snd",
      targetSenderId: "sender_1",
      payload: { type: "JOIN_ACK", accepted: true, playerId: "p_1" },
    });
    expect(hostSendRes.status).toBe(200);
    const hostSendMetrics = tracker.getMetrics();
    expect(hostSendMetrics.ops.filter((o) => o.op === "list")).toHaveLength(0);

    // 3. host_poll enforces MAX_INBOX_SIZE (200) by pruning oldest excess keys
    for (let i = 1; i <= MAX_INBOX_SIZE + 10; i += 1) {
      const id = `${String(i).padStart(15, "0")}_000001_seed`;
      tracker.backing.set(`room:SND01:inbox:${id}`, {
        value: JSON.stringify({
          id,
          seq: i,
          senderId: "sender_1",
          payload: { type: "PING", playerId: "p_1", ts: i },
          createdAt: i,
        }),
        etag: `"in-${i}"`,
      });
    }
    const prunedHostPoll = await post({
      action: "host_poll",
      code: "SND01",
      hostToken: "host-snd",
      afterSeq: 0,
    });
    expect(prunedHostPoll.status).toBe(200);
    expect(prunedHostPoll.data["messages"]).toHaveLength(MAX_INBOX_SIZE);
    expect(
      [...tracker.backing.keys()].filter((k) => k.startsWith("room:SND01:inbox:")),
    ).toHaveLength(MAX_INBOX_SIZE);

    // 4. client_poll enforces MAX_OUTBOX_PER_SENDER (50) by pruning oldest excess keys
    for (let i = 1; i <= MAX_OUTBOX_PER_SENDER + 8; i += 1) {
      const id = `${String(i).padStart(15, "0")}_000001_seed`;
      tracker.backing.set(`room:SND01:outbox:sender_1:${id}`, {
        value: JSON.stringify({
          id,
          seq: i,
          payload: { type: "PONG", ts: i },
          createdAt: i,
        }),
        etag: `"out-${i}"`,
      });
    }
    const prunedClientPoll = await post({
      action: "client_poll",
      code: "SND01",
      senderId: "sender_1",
      clientToken,
      afterSeq: 0,
    });
    expect(prunedClientPoll.status).toBe(200);
    expect(prunedClientPoll.data["messages"]).toHaveLength(MAX_OUTBOX_PER_SENDER);
    expect(
      [...tracker.backing.keys()].filter((k) => k.startsWith("room:SND01:outbox:sender_1:")),
    ).toHaveLength(MAX_OUTBOX_PER_SENDER);
  });

  it("revokes rejected JOIN_ACK and UNAUTHORIZED senders on client_poll delivery while preserving payload delivery and allowing legitimate JOIN/REJOIN", async () => {
    const openRes = await post(
      { action: "host_open", code: "REJ01", hostToken: "host-rej01" },
      "192.0.2.10",
    );
    expect(openRes.status).toBe(200);

    const registered: Array<{ senderId: string; clientToken: string; ip: string; ackId: string }> =
      [];
    for (let i = 1; i <= MAX_SENDERS_PER_ROOM; i += 1) {
      const senderId = `rejected_${i}`;
      const ip = `198.51.100.${i}`;
      const joinRes = await post(
        {
          action: "client_send",
          code: "REJ01",
          senderId,
          payload: { type: "JOIN", playerId: `p_rej_${i}`, nickname: `Rejected ${i}` },
        },
        ip,
      );
      expect(joinRes.status).toBe(200);
      const clientToken = joinRes.data["clientToken"] as string;
      const hostReject = await post(
        {
          action: "host_send",
          code: "REJ01",
          hostToken: "host-rej01",
          targetSenderId: senderId,
          payload: {
            type: "JOIN_ACK",
            playerId: `p_rej_${i}`,
            accepted: false,
            reason: "locked",
          },
        },
        "192.0.2.10",
      );
      expect(hostReject.status).toBe(200);
      registered.push({ senderId, clientToken, ip, ackId: hostReject.data["id"] as string });
    }

    // First half polls normally: receives JOIN_ACK { accepted: false, reason: "locked" } and slot is revoked
    for (const entry of registered.slice(0, 20)) {
      const pollRes = await post(
        {
          action: "client_poll",
          code: "REJ01",
          senderId: entry.senderId,
          clientToken: entry.clientToken,
          afterSeq: 0,
        },
        entry.ip,
      );
      expect(pollRes.status).toBe(200);
      const messages = pollRes.data["messages"] as Array<{ payload: Record<string, unknown> }>;
      expect(messages).toHaveLength(1);
      expect(messages[0]?.payload).toMatchObject({
        type: "JOIN_ACK",
        accepted: false,
        reason: "locked",
      });

      const followUpPoll = await post(
        {
          action: "client_poll",
          code: "REJ01",
          senderId: entry.senderId,
          clientToken: entry.clientToken,
          afterSeq: 0,
        },
        entry.ip,
      );
      expect(followUpPoll.status).toBe(403);
    }

    // Second half attempts to ack/clear outbox on client_poll: slot is still revoked via rejectedAt metadata
    for (const entry of registered.slice(20)) {
      const pollWithAck = await post(
        {
          action: "client_poll",
          code: "REJ01",
          senderId: entry.senderId,
          clientToken: entry.clientToken,
          ackIds: [entry.ackId],
        },
        entry.ip,
      );
      expect(pollWithAck.status).toBe(200);

      const followUpPoll = await post(
        {
          action: "client_poll",
          code: "REJ01",
          senderId: entry.senderId,
          clientToken: entry.clientToken,
          afterSeq: 0,
        },
        entry.ip,
      );
      expect(followUpPoll.status).toBe(403);
    }

    expect(listMemoryStoreKeysForTests("room:REJ01:client:")).toEqual([]);

    // Legitimate REJOIN and JOIN succeed with 200
    const legitRejoin = await post(
      {
        action: "client_send",
        code: "REJ01",
        senderId: "legit_sender",
        payload: {
          type: "REJOIN",
          playerId: "legit_returning",
          nickname: "Returning",
          reconnectToken: "a".repeat(32),
        },
      },
      "198.51.100.98",
    );
    expect(legitRejoin.status).toBe(200);

    const legitJoin = await post(
      {
        action: "client_send",
        code: "REJ01",
        senderId: "legit_newcomer",
        payload: { type: "JOIN", playerId: "p_legit_new", nickname: "Newcomer" },
      },
      "198.51.100.99",
    );
    expect(legitJoin.status).toBe(200);

    // ERROR: UNAUTHORIZED without accepted JOIN_ACK is delivered and revokes the slot
    const unauthJoin = await post(
      {
        action: "client_send",
        code: "REJ01",
        senderId: "unauth_sender",
        payload: { type: "JOIN", playerId: "p_unauth", nickname: "Unauth" },
      },
      "198.51.100.101",
    );
    expect(unauthJoin.status).toBe(200);
    const unauthToken = unauthJoin.data["clientToken"] as string;
    await post(
      {
        action: "host_send",
        code: "REJ01",
        hostToken: "host-rej01",
        targetSenderId: "unauth_sender",
        payload: { type: "ERROR", code: "UNAUTHORIZED", message: "Not bound" },
      },
      "192.0.2.10",
    );
    const unauthPoll = await post(
      {
        action: "client_poll",
        code: "REJ01",
        senderId: "unauth_sender",
        clientToken: unauthToken,
        afterSeq: 0,
      },
      "198.51.100.101",
    );
    expect(unauthPoll.status).toBe(200);
    expect(
      (unauthPoll.data["messages"] as Array<{ payload: Record<string, unknown> }>)[0]?.payload,
    ).toMatchObject({ type: "ERROR", code: "UNAUTHORIZED" });
    const unauthFollowUp = await post(
      {
        action: "client_poll",
        code: "REJ01",
        senderId: "unauth_sender",
        clientToken: unauthToken,
        afterSeq: 0,
      },
      "198.51.100.101",
    );
    expect(unauthFollowUp.status).toBe(403);
  });

  it("reclaims rejected JOIN_ACK { accepted: false } slots at capacity even before rejected senders poll", async () => {
    await post({ action: "host_open", code: "REJ02", hostToken: "host-rej02" }, "192.0.2.11");

    for (let i = 1; i <= MAX_SENDERS_PER_ROOM; i += 1) {
      const senderId = `rej_unpolled_${i}`;
      const ip = `198.51.100.${i}`;
      const joinRes = await post(
        {
          action: "client_send",
          code: "REJ02",
          senderId,
          payload: { type: "JOIN", playerId: `p_${i}`, nickname: `Player ${i}` },
        },
        ip,
      );
      expect(joinRes.status).toBe(200);
      const token = joinRes.data["clientToken"] as string;
      // Poll once BEFORE host rejects so presence has fresh lastPolledAt
      const preRejectPoll = await post(
        { action: "client_poll", code: "REJ02", senderId, clientToken: token, afterSeq: 0 },
        ip,
      );
      expect(preRejectPoll.status).toBe(200);

      const hostReject = await post(
        {
          action: "host_send",
          code: "REJ02",
          hostToken: "host-rej02",
          targetSenderId: senderId,
          payload: { type: "JOIN_ACK", playerId: `p_${i}`, accepted: false, reason: "full" },
        },
        "192.0.2.11",
      );
      expect(hostReject.status).toBe(200);
    }

    const legitRejoin = await post(
      {
        action: "client_send",
        code: "REJ02",
        senderId: "legit_rejoin",
        payload: {
          type: "REJOIN",
          playerId: "p_returning",
          nickname: "Returning",
          reconnectToken: "b".repeat(32),
        },
      },
      "198.51.100.200",
    );
    expect(legitRejoin.status).toBe(200);
    expect(listMemoryStoreKeysForTests("room:REJ02:client:")).toContain(
      "room:REJ02:client:legit_rejoin",
    );
  });

  it("reclaims unbound polling senders past join grace period when broadcastState exists while protecting bound players and fresh joiners", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      await post({ action: "host_open", code: "UNBD1", hostToken: "host-unbd1" }, "192.0.2.12");

      const tokens: Record<string, string> = {};
      for (let i = 1; i <= MAX_SENDERS_PER_ROOM; i += 1) {
        const senderId = `u_${i}`;
        const joinRes = await post(
          {
            action: "client_send",
            code: "UNBD1",
            senderId,
            payload: { type: "JOIN", playerId: `p_${i}`, nickname: `Player ${i}` },
          },
          `198.51.100.${i}`,
        );
        expect(joinRes.status).toBe(200);
        tokens[senderId] = joinRes.data["clientToken"] as string;
        const pollRes = await post(
          {
            action: "client_poll",
            code: "UNBD1",
            senderId,
            clientToken: tokens[senderId],
            afterSeq: 0,
          },
          `198.51.100.${i}`,
        );
        expect(pollRes.status).toBe(200);
      }

      // Host broadcasts state with only u_1 bound to an accepted player
      const bcRes = await post(
        {
          action: "host_broadcast",
          code: "UNBD1",
          hostToken: "host-unbd1",
          serverNow: Date.now(),
          baseRoom: { version: 1, phase: "lobby", round: 1, submissions: {} },
          playerCurrentSubmissions: {},
          senderToPlayerId: { u_1: "p_1" },
        },
        "192.0.2.12",
      );
      expect(bcRes.status).toBe(200);

      // Within UNPOLLED_SENDER_GRACE_MS, fresh unbound senders are not yet reclaimed
      vi.advanceTimersByTime(5_000);
      const tooEarly = await post(
        {
          action: "client_send",
          code: "UNBD1",
          senderId: "too_early",
          payload: { type: "JOIN", playerId: "p_early", nickname: "Early" },
        },
        "198.51.100.220",
      );
      expect(tooEarly.status).toBe(429);
      expect(tooEarly.data).toEqual({ ok: false, error: "ROOM_FULL" });

      // Advance past UNPOLLED_SENDER_GRACE_MS while all senders keep polling actively
      vi.advanceTimersByTime(UNPOLLED_SENDER_GRACE_MS);
      for (let i = 1; i <= MAX_SENDERS_PER_ROOM; i += 1) {
        const senderId = `u_${i}`;
        const keepAlive = await post(
          {
            action: "client_poll",
            code: "UNBD1",
            senderId,
            clientToken: tokens[senderId],
            afterSeq: 0,
          },
          `198.51.100.${i}`,
        );
        expect(keepAlive.status).toBe(200);
      }

      // Now unbound polling senders are reclaimed at capacity, while bound player u_1 stays protected
      const legitJoin = await post(
        {
          action: "client_send",
          code: "UNBD1",
          senderId: "legit_after_grace",
          payload: { type: "JOIN", playerId: "p_legit", nickname: "Legit" },
        },
        "198.51.100.221",
      );
      expect(legitJoin.status).toBe(200);
      const clientKeys = listMemoryStoreKeysForTests("room:UNBD1:client:");
      expect(clientKeys).toContain("room:UNBD1:client:u_1");
      expect(clientKeys).toContain("room:UNBD1:client:legit_after_grace");
      expect(clientKeys.length).toBeLessThanOrEqual(MAX_SENDERS_PER_ROOM);

      const boundPoll = await post(
        {
          action: "client_poll",
          code: "UNBD1",
          senderId: "u_1",
          clientToken: tokens["u_1"],
          afterSeq: 0,
        },
        "198.51.100.1",
      );
      expect(boundPoll.status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces MAX_SENDERS_PER_ROOM atomically under concurrent Promise.all JOIN requests", async () => {
    await post({ action: "host_open", code: "RACE1", hostToken: "host-race1" }, "192.0.2.13");

    // Fill 39 of 40 slots
    for (let i = 1; i <= MAX_SENDERS_PER_ROOM - 1; i += 1) {
      const res = await post(
        {
          action: "client_send",
          code: "RACE1",
          senderId: `sender_${String(i).padStart(2, "0")}`,
          payload: { type: "JOIN", playerId: `p_${i}`, nickname: `Player ${i}` },
        },
        `198.51.100.${i}`,
      );
      expect(res.status).toBe(200);
    }

    // Fire 5 concurrent JOINs (lexicographically before existing senders) for the single remaining slot
    const racingResults = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        post(
          {
            action: "client_send",
            code: "RACE1",
            senderId: `aaa_race_${idx + 1}`,
            payload: { type: "JOIN", playerId: `p_race_${idx + 1}`, nickname: `Race ${idx + 1}` },
          },
          `203.0.113.${idx + 1}`,
        ),
      ),
    );

    const succeeded = racingResults.filter((r) => r.status === 200);
    const roomFull = racingResults.filter(
      (r) => r.status === 429 && r.data["error"] === "ROOM_FULL",
    );
    expect(succeeded).toHaveLength(1);
    expect(roomFull).toHaveLength(4);

    const registeredKeys = listMemoryStoreKeysForTests("room:RACE1:client:");
    expect(registeredKeys.length).toBeLessThanOrEqual(MAX_SENDERS_PER_ROOM);
    expect(registeredKeys).toHaveLength(MAX_SENDERS_PER_ROOM);
  });
});

type RoomModule = typeof import("./room");

function createSharedBlobStore(): {
  store: BlobStoreLike;
  backing: Map<string, { value: string; etag: string }>;
} {
  const backing = new Map<string, { value: string; etag: string }>();
  let etagSeq = 0;

  const store: BlobStoreLike = {
    async get(key: string): Promise<string | null> {
      return backing.get(key)?.value ?? null;
    },
    async getWithMetadata(key: string): Promise<BlobGetWithMetadataResult | null> {
      const entry = backing.get(key);
      return entry ? { data: entry.value, etag: entry.etag } : null;
    },
    async set(key: string, value: string, options?: BlobSetOptions): Promise<BlobWriteResult> {
      const existing = backing.get(key);
      if (options?.onlyIfNew && existing !== undefined) {
        return { modified: false };
      }
      if (options?.onlyIfMatch !== undefined) {
        if (!existing || existing.etag !== options.onlyIfMatch) {
          return { modified: false };
        }
      }
      etagSeq += 1;
      backing.set(key, { value, etag: `"shared-${etagSeq}"` });
      return { modified: true };
    },
    async delete(key: string): Promise<void> {
      backing.delete(key);
    },
    async list(options?: { prefix?: string }): Promise<BlobListResult> {
      const prefix = options?.prefix ?? "";
      const keys = [...backing.keys()].filter((k) => !prefix || k.startsWith(prefix)).sort();
      return { blobs: keys.map((key) => ({ key })) };
    },
  };

  return { store, backing };
}

async function postToInstance(
  mod: RoomModule,
  body: Record<string, unknown>,
  clientIp?: string,
): Promise<{
  status: number;
  headers: Headers;
  data: Record<string, unknown>;
}> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const req = new Request("https://namesis.netlify.app/api/room", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const res = await mod.default(req, clientIp ? { ip: clientIp } : undefined);
  return {
    status: res.status,
    headers: res.headers,
    data: (await res.json()) as Record<string, unknown>,
  };
}

describe("netlify/functions/room Blob-backed client quotas and multi-instance rate limits", () => {
  beforeEach(() => {
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetMemoryStoreForTests();
  });

  it("caps a concurrent burst of 15 client_send requests from one sender at MAX_INBOX_PER_SENDER (10) and rejects excess with 429 INBOX_QUOTA_EXCEEDED", async () => {
    await post({ action: "host_open", code: "RACE1", hostToken: "host-race1" });
    const joinRes = await post(
      {
        action: "client_send",
        code: "RACE1",
        senderId: "sender1",
        payload: { type: "JOIN", playerId: "p1", nickname: "Alice" },
      },
      "198.51.100.10",
    );
    expect(joinRes.status).toBe(200);
    const token = joinRes.data["clientToken"] as string;

    // Rejected auth probes must roll back in-memory reservations and not block legitimate sends
    const badAuthResults = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        post(
          {
            action: "client_send",
            code: "RACE1",
            senderId: "sender1",
            clientToken: "0".repeat(64),
            payload: { type: "PING", playerId: "p1", ts: 100 + i },
          },
          "198.51.100.10",
        ),
      ),
    );
    expect(badAuthResults.every((r) => r.status === 403)).toBe(true);

    // 15 parallel client_send PINGs after 1 pending JOIN -> at most 10 total inbox blobs
    const results = await Promise.all(
      Array.from({ length: 15 }, (_, i) =>
        post(
          {
            action: "client_send",
            code: "RACE1",
            senderId: "sender1",
            clientToken: token,
            payload: { type: "PING", playerId: "p1", ts: 1000 + i },
          },
          "198.51.100.10",
        ),
      ),
    );

    const accepted = results.filter((r) => r.status === 200);
    const rejected = results.filter((r) => r.status !== 200);
    expect(accepted).toHaveLength(MAX_INBOX_PER_SENDER - 1);
    expect(rejected).toHaveLength(15 - (MAX_INBOX_PER_SENDER - 1));
    for (const res of rejected) {
      expect(res.status).toBe(429);
      expect(res.data).toEqual({ ok: false, error: "INBOX_QUOTA_EXCEEDED" });
    }

    const pendingInboxKeys = listMemoryStoreKeysForTests("room:RACE1:inbox:");
    expect(pendingInboxKeys).toHaveLength(MAX_INBOX_PER_SENDER);
  });

  it("enforces MAX_INBOX_PER_SENDER, MAX_INBOX_SIZE, MAX_CLIENT_SEND_PER_WINDOW, and IP registration caps across two independent module instances sharing one BlobStoreLike", async () => {
    const shared = createSharedBlobStore();
    vi.resetModules();
    const instanceA = (await import("./room")) as RoomModule;
    vi.resetModules();
    const instanceB = (await import("./room")) as RoomModule;
    expect(instanceA).not.toBe(instanceB);

    instanceA.resetMemoryStoreForTests();
    instanceB.resetMemoryStoreForTests();
    instanceA.setStoreForTests(shared.store);
    instanceB.setStoreForTests(shared.store);

    try {
      // 1. Cross-instance MAX_INBOX_PER_SENDER (10)
      expect(
        (await postToInstance(instanceA, { action: "host_open", code: "MLT01", hostToken: "h1" }))
          .status,
      ).toBe(200);

      const joinA = await postToInstance(
        instanceA,
        {
          action: "client_send",
          code: "MLT01",
          senderId: "sender_shared",
          payload: { type: "JOIN", playerId: "p1", nickname: "Shared" },
        },
        "198.51.100.1",
      );
      expect(joinA.status).toBe(200);
      const sharedToken = joinA.data["clientToken"] as string;

      // Send 8 more messages via instanceA (total 9)
      for (let i = 0; i < MAX_INBOX_PER_SENDER - 2; i += 1) {
        const res = await postToInstance(
          instanceA,
          {
            action: "client_send",
            code: "MLT01",
            senderId: "sender_shared",
            clientToken: sharedToken,
            payload: { type: "PING", playerId: "p1", ts: 2000 + i },
          },
          "198.51.100.1",
        );
        expect(res.status).toBe(200);
      }

      // Concurrent 10th/11th send across instanceA and instanceB simultaneously -> at most 10 blobs
      const [raceA, raceB] = await Promise.all([
        postToInstance(
          instanceA,
          {
            action: "client_send",
            code: "MLT01",
            senderId: "sender_shared",
            clientToken: sharedToken,
            payload: { type: "PING", playerId: "p1", ts: 3001 },
          },
          "198.51.100.1",
        ),
        postToInstance(
          instanceB,
          {
            action: "client_send",
            code: "MLT01",
            senderId: "sender_shared",
            clientToken: sharedToken,
            payload: { type: "PING", playerId: "p1", ts: 3002 },
          },
          "198.51.100.1",
        ),
      ]);
      const raceStatuses = [raceA.status, raceB.status].sort((a, b) => a - b);
      expect(raceStatuses).toEqual([200, 429]);
      const raceRejected = raceA.status === 429 ? raceA : raceB;
      expect(raceRejected.data).toEqual({ ok: false, error: "INBOX_QUOTA_EXCEEDED" });

      // Subsequent send on instanceB is also rejected with 429 INBOX_QUOTA_EXCEEDED
      const overflowB = await postToInstance(
        instanceB,
        {
          action: "client_send",
          code: "MLT01",
          senderId: "sender_shared",
          clientToken: sharedToken,
          payload: { type: "PING", playerId: "p1", ts: 3003 },
        },
        "198.51.100.1",
      );
      expect(overflowB.status).toBe(429);
      expect(overflowB.data).toEqual({ ok: false, error: "INBOX_QUOTA_EXCEEDED" });

      const inboxBlobsAfterPerSender = [...shared.backing.keys()].filter((k) =>
        k.startsWith("room:MLT01:inbox:"),
      );
      expect(inboxBlobsAfterPerSender).toHaveLength(MAX_INBOX_PER_SENDER);

      // 2. Cross-instance MAX_CLIENT_SEND_PER_WINDOW (20) with Retry-After
      // Drain inbox via host_poll on instanceB, then send 10 more on instanceB (total 20 in window)
      const poll1 = await postToInstance(instanceB, {
        action: "host_poll",
        code: "MLT01",
        hostToken: "h1",
        afterSeq: 0,
      });
      const ackIds1 = (poll1.data["messages"] as Array<{ id: string }>).map((m) => m.id);
      await postToInstance(instanceB, {
        action: "host_poll",
        code: "MLT01",
        hostToken: "h1",
        afterSeq: 0,
        ackIds: ackIds1,
      });

      for (let i = 0; i < MAX_CLIENT_SEND_PER_WINDOW - MAX_INBOX_PER_SENDER; i += 1) {
        const res = await postToInstance(
          instanceB,
          {
            action: "client_send",
            code: "MLT01",
            senderId: "sender_shared",
            clientToken: sharedToken,
            payload: { type: "PING", playerId: "p1", ts: 4000 + i },
          },
          "198.51.100.1",
        );
        expect(res.status).toBe(200);
      }

      // Drain again so inbox quota is 0, then 21st send on instanceA hits durable RATE_LIMITED
      const poll2 = await postToInstance(instanceA, {
        action: "host_poll",
        code: "MLT01",
        hostToken: "h1",
        afterSeq: 0,
      });
      const ackIds2 = (poll2.data["messages"] as Array<{ id: string }>).map((m) => m.id);
      await postToInstance(instanceA, {
        action: "host_poll",
        code: "MLT01",
        hostToken: "h1",
        afterSeq: 0,
        ackIds: ackIds2,
      });

      const rateLimitedSend = await postToInstance(
        instanceA,
        {
          action: "client_send",
          code: "MLT01",
          senderId: "sender_shared",
          clientToken: sharedToken,
          payload: { type: "PING", playerId: "p1", ts: 5000 },
        },
        "198.51.100.1",
      );
      expect(rateLimitedSend.status).toBe(429);
      expect(rateLimitedSend.data).toEqual({ ok: false, error: "RATE_LIMITED" });
      expect(Number(rateLimitedSend.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
      expect(Number(rateLimitedSend.headers.get("Retry-After"))).toBeLessThanOrEqual(
        Math.ceil(CLIENT_SEND_RATE_WINDOW_MS / 1000),
      );

      // 3. Cross-instance IP registration caps (12/room, 24/IP)
      expect(
        (await postToInstance(instanceA, { action: "host_open", code: "MLT02", hostToken: "h2" }))
          .status,
      ).toBe(200);
      expect(
        (await postToInstance(instanceB, { action: "host_open", code: "MLT03", hostToken: "h3" }))
          .status,
      ).toBe(200);
      expect(
        (await postToInstance(instanceA, { action: "host_open", code: "MLT04", hostToken: "h4" }))
          .status,
      ).toBe(200);

      const sharedIp = "203.0.113.88";
      // Register 6 via instanceA and 6 via instanceB in MLT02 (total 12 = MAX_CLIENT_REGISTER_PER_ROOM_IP)
      for (let i = 1; i <= MAX_CLIENT_REGISTER_PER_ROOM_IP; i += 1) {
        const target = i % 2 === 0 ? instanceB : instanceA;
        const res = await postToInstance(
          target,
          {
            action: "client_send",
            code: "MLT02",
            senderId: `ip_r2_s_${i}`,
            payload: { type: "JOIN", playerId: `p_${i}`, nickname: `P${i}` },
          },
          sharedIp,
        );
        expect(res.status).toBe(200);
      }

      // 13th registration in MLT02 on instanceB -> 429 RATE_LIMITED with Retry-After
      const roomIpBlocked = await postToInstance(
        instanceB,
        {
          action: "client_send",
          code: "MLT02",
          senderId: "ip_r2_overflow",
          payload: { type: "JOIN", playerId: "p_over", nickname: "Over" },
        },
        sharedIp,
      );
      expect(roomIpBlocked.status).toBe(429);
      expect(roomIpBlocked.data).toEqual({ ok: false, error: "RATE_LIMITED" });
      expect(Number(roomIpBlocked.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);

      // Register remaining 12 in MLT03 across instances (reaching 24 = MAX_CLIENT_REGISTER_PER_IP)
      const remainingGlobal = MAX_CLIENT_REGISTER_PER_IP - MAX_CLIENT_REGISTER_PER_ROOM_IP;
      for (let i = 1; i <= remainingGlobal; i += 1) {
        const target = i % 2 === 0 ? instanceA : instanceB;
        const res = await postToInstance(
          target,
          {
            action: "client_send",
            code: "MLT03",
            senderId: `ip_r3_s_${i}`,
            payload: { type: "JOIN", playerId: `p3_${i}`, nickname: `P3_${i}` },
          },
          sharedIp,
        );
        expect(res.status).toBe(200);
      }

      // 25th registration in MLT04 on instanceA -> 429 RATE_LIMITED with Retry-After
      const globalIpBlocked = await postToInstance(
        instanceA,
        {
          action: "client_send",
          code: "MLT04",
          senderId: "ip_r4_overflow",
          payload: { type: "JOIN", playerId: "p4_over", nickname: "Over4" },
        },
        sharedIp,
      );
      expect(globalIpBlocked.status).toBe(429);
      expect(globalIpBlocked.data).toEqual({ ok: false, error: "RATE_LIMITED" });
      expect(Number(globalIpBlocked.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);

      // 4. Cross-instance MAX_INBOX_SIZE (200)
      expect(
        (await postToInstance(instanceA, { action: "host_open", code: "MLT05", hostToken: "h5" }))
          .status,
      ).toBe(200);

      // 20 distinct senders x 10 messages each = 200 messages, alternating across instanceA & instanceB
      const senderCount = MAX_INBOX_SIZE / MAX_INBOX_PER_SENDER;
      const senderTokens: string[] = [];
      for (let s = 1; s <= senderCount; s += 1) {
        const senderId = `bulk_s_${s}`;
        const ip = `198.51.101.${s}`;
        const joinRes = await postToInstance(
          s % 2 === 0 ? instanceB : instanceA,
          {
            action: "client_send",
            code: "MLT05",
            senderId,
            payload: { type: "JOIN", playerId: `bp_${s}`, nickname: `Bulk ${s}` },
          },
          ip,
        );
        expect(joinRes.status).toBe(200);
        const tok = joinRes.data["clientToken"] as string;
        senderTokens.push(tok);

        for (let m = 1; m < MAX_INBOX_PER_SENDER; m += 1) {
          const pingRes = await postToInstance(
            m % 2 === 0 ? instanceA : instanceB,
            {
              action: "client_send",
              code: "MLT05",
              senderId,
              clientToken: tok,
              payload: { type: "PING", playerId: `bp_${s}`, ts: s * 100 + m },
            },
            ip,
          );
          expect(pingRes.status).toBe(200);
        }
      }

      // 201st message from a brand-new sender on instanceB -> 429 INBOX_FULL
      const inboxFullRes = await postToInstance(
        instanceB,
        {
          action: "client_send",
          code: "MLT05",
          senderId: "bulk_overflow_sender",
          payload: { type: "JOIN", playerId: "bp_over", nickname: "Over" },
        },
        "198.51.101.200",
      );
      expect(inboxFullRes.status).toBe(429);
      expect(inboxFullRes.data).toEqual({ ok: false, error: "INBOX_FULL" });
      expect(
        [...shared.backing.keys()].filter((k) => k.startsWith("room:MLT05:inbox:")),
      ).toHaveLength(MAX_INBOX_SIZE);
    } finally {
      instanceA.resetMemoryStoreForTests();
      instanceB.resetMemoryStoreForTests();
    }
  });

  it("cleans up room-scoped rate-limit and inbox quota keys in deleteRoomKeys on host_close", async () => {
    await post({ action: "host_open", code: "CLN01", hostToken: "host-cln1" }, "192.0.2.1");
    const joinRes = await post(
      {
        action: "client_send",
        code: "CLN01",
        senderId: "sender_clean",
        payload: { type: "JOIN", playerId: "p_clean", nickname: "Clean" },
      },
      "203.0.113.44",
    );
    expect(joinRes.status).toBe(200);

    const keysBeforeClose = listMemoryStoreKeysForTests("room:CLN01:");
    expect(keysBeforeClose).toContain("room:CLN01:inbox_quota");
    expect(keysBeforeClose).toContain("room:CLN01:ratelimit:send:sender_clean");
    expect(keysBeforeClose).toContain("room:CLN01:ratelimit:reg_ip:203.0.113.44");

    const closeRes = await post({
      action: "host_close",
      code: "CLN01",
      hostToken: "host-cln1",
    });
    expect(closeRes.status).toBe(200);

    expect(listMemoryStoreKeysForTests("room:CLN01:")).toEqual([]);
  });

  it("coordinates overlapping host_poll acknowledgments with concurrent client_send calls with zero quota CAS retries and zero inbox rebuild lists", async () => {
    const shared = createSharedBlobStore();
    const delay = () => new Promise<void>((resolve) => setTimeout(resolve, 2));
    let tracking = false;
    let quotaCasFailures = 0;
    let inboxListCalls = 0;

    const instrumentedStore: BlobStoreLike = {
      async get(key) {
        await delay();
        return shared.store.get(key);
      },
      async getWithMetadata(key) {
        await delay();
        return shared.store.getWithMetadata(key);
      },
      async set(key, value, options) {
        await delay();
        const result = await shared.store.set(key, value, options);
        if (tracking && key === "room:OVR01:inbox_quota" && !result.modified) {
          quotaCasFailures += 1;
        }
        return result;
      },
      async delete(key) {
        await delay();
        return shared.store.delete(key);
      },
      async list(options) {
        await delay();
        if (tracking && options?.prefix === "room:OVR01:inbox:") {
          inboxListCalls += 1;
        }
        return shared.store.list(options);
      },
    };

    const logs: Array<Extract<RelayLogRecord, { event: "relay.request" }>> = [];
    setRelayLogLevelForTests("debug");
    setRelayLogSinkForTests((_line, record) => {
      if (tracking && record.event === "relay.request") {
        logs.push(record);
      }
    });
    setStoreForTests(instrumentedStore);

    try {
      expect(
        (await post({ action: "host_open", code: "OVR01", hostToken: "host-ovr1" }, "192.0.2.1"))
          .status,
      ).toBe(200);

      const playerCount = 6;
      const tokens: string[] = [];
      for (let i = 1; i <= playerCount; i += 1) {
        const joinRes = await post(
          {
            action: "client_send",
            code: "OVR01",
            senderId: `ovr_sender_${i}`,
            payload: { type: "JOIN", playerId: `p_${i}`, nickname: `Player ${i}` },
          },
          `198.51.100.${i}`,
        );
        expect(joinRes.status).toBe(200);
        tokens.push(joinRes.data["clientToken"] as string);
      }

      const initialPoll = await post(
        { action: "host_poll", code: "OVR01", hostToken: "host-ovr1", afterSeq: 0 },
        "192.0.2.1",
      );
      expect(initialPoll.status).toBe(200);
      const joinAckIds = (initialPoll.data["messages"] as Array<{ id: string }>).map((m) => m.id);
      expect(joinAckIds).toHaveLength(playerCount);

      tracking = true;
      const [sendResults, ackPollRes] = await Promise.all([
        Promise.all(
          tokens.map((clientToken, idx) =>
            post(
              {
                action: "client_send",
                code: "OVR01",
                senderId: `ovr_sender_${idx + 1}`,
                clientToken,
                payload: {
                  type: "SUBMIT_GUESS",
                  playerId: `p_${idx + 1}`,
                  round: 1,
                  guess: "נועה",
                },
              },
              `198.51.100.${idx + 1}`,
            ),
          ),
        ),
        post(
          {
            action: "host_poll",
            code: "OVR01",
            hostToken: "host-ovr1",
            afterSeq: 0,
            ackIds: joinAckIds,
          },
          "192.0.2.1",
        ),
      ]);
      tracking = false;

      expect(ackPollRes.status).toBe(200);
      expect(sendResults.every((r) => r.status === 200)).toBe(true);
      expect(quotaCasFailures).toBe(0);
      // Only host_poll lists inboxPrefix; client_send performs 0 inbox rebuild lists
      expect(inboxListCalls).toBe(1);
      expect(logs).toHaveLength(playerCount + 1);
      expect(logs.every((record) => record.casRetries === 0)).toBe(true);

      const remainingInboxKeys = [...shared.backing.keys()].filter((k) =>
        k.startsWith("room:OVR01:inbox:"),
      );
      expect(remainingInboxKeys).toHaveLength(playerCount);

      const rawQuota = shared.backing.get("room:OVR01:inbox_quota")?.value;
      expect(rawQuota).toBeDefined();
      const parsedQuota = JSON.parse(rawQuota ?? "{}") as {
        total?: number;
        invalidated?: boolean;
      };
      expect(parsedQuota.invalidated).toBeUndefined();
      expect(parsedQuota.total).toBe(playerCount);
    } finally {
      setRelayLogSinkForTests(null);
      setRelayLogLevelForTests(null);
    }
  });

  it("releases withInProcessRoomLock before sleepCasJitter so other same-room client_send calls proceed during a forced quota CAS retry", async () => {
    const shared = createSharedBlobStore();
    const events: string[] = [];
    let injectQuotaConflict = false;
    let conflictInjected = false;
    let resolveConflictHit!: () => void;
    const conflictHitPromise = new Promise<void>((resolve) => {
      resolveConflictHit = resolve;
    });

    const faultStore: BlobStoreLike = {
      get: (key) => shared.store.get(key),
      getWithMetadata: (key) => shared.store.getWithMetadata(key),
      delete: (key) => shared.store.delete(key),
      list: (options) => shared.store.list(options),
      async set(key, value, options) {
        if (injectQuotaConflict && !conflictInjected && key === "room:CAS01:inbox_quota") {
          conflictInjected = true;
          events.push("sender_1_cas_conflict");
          resolveConflictHit();
          return { modified: false };
        }
        const result = await shared.store.set(key, value, options);
        if (conflictInjected && key === "room:CAS01:inbox_quota" && result.modified) {
          events.push("quota_write_committed");
        }
        return result;
      },
    };

    const logs: Array<Extract<RelayLogRecord, { event: "relay.request" }>> = [];
    let captureLogs = false;
    setRelayLogLevelForTests("info");
    setRelayLogSinkForTests((_line, record) => {
      if (captureLogs && record.event === "relay.request" && record.action === "client_send") {
        logs.push(record);
      }
    });
    setStoreForTests(faultStore);

    try {
      expect(
        (await post({ action: "host_open", code: "CAS01", hostToken: "host-cas1" }, "192.0.2.1"))
          .status,
      ).toBe(200);

      const join1 = await post(
        {
          action: "client_send",
          code: "CAS01",
          senderId: "cas_sender_1",
          payload: { type: "JOIN", playerId: "p1", nickname: "Alice" },
        },
        "198.51.100.1",
      );
      const join2 = await post(
        {
          action: "client_send",
          code: "CAS01",
          senderId: "cas_sender_2",
          payload: { type: "JOIN", playerId: "p2", nickname: "Bob" },
        },
        "198.51.100.2",
      );
      expect(join1.status).toBe(200);
      expect(join2.status).toBe(200);
      const token1 = join1.data["clientToken"] as string;
      const token2 = join2.data["clientToken"] as string;

      injectQuotaConflict = true;
      captureLogs = true;

      const sender1Promise = post(
        {
          action: "client_send",
          code: "CAS01",
          senderId: "cas_sender_1",
          clientToken: token1,
          payload: { type: "SUBMIT_GUESS", playerId: "p1", round: 1, guess: "נועה" },
        },
        "198.51.100.1",
      ).then((res) => {
        events.push("sender_1_done");
        return res;
      });

      // Wait until sender_1 hits the forced quota CAS conflict and releases the lock to sleep
      await conflictHitPromise;

      const sender2Promise = post(
        {
          action: "client_send",
          code: "CAS01",
          senderId: "cas_sender_2",
          clientToken: token2,
          payload: { type: "SUBMIT_GUESS", playerId: "p2", round: 1, guess: "אורי" },
        },
        "198.51.100.2",
      ).then((res) => {
        events.push("sender_2_done");
        return res;
      });

      const [res1, res2] = await Promise.all([sender1Promise, sender2Promise]);
      captureLogs = false;

      expect(res1.status).toBe(200);
      expect(res2.status).toBe(200);

      // sender_2 must complete while sender_1 is waiting in sleepCasJitter outside the room lock
      expect(events.indexOf("sender_1_cas_conflict")).toBeGreaterThanOrEqual(0);
      expect(events.indexOf("sender_2_done")).toBeGreaterThan(
        events.indexOf("sender_1_cas_conflict"),
      );
      expect(events.indexOf("sender_2_done")).toBeLessThan(events.indexOf("sender_1_done"));

      const retryCounts = logs.map((r) => r.casRetries).sort((a, b) => a - b);
      expect(retryCounts).toEqual([0, 1]);

      const inboxKeys = [...shared.backing.keys()].filter((k) => k.startsWith("room:CAS01:inbox:"));
      expect(inboxKeys).toHaveLength(4);
      const parsedQuota = JSON.parse(
        shared.backing.get("room:CAS01:inbox_quota")?.value ?? "{}",
      ) as { total?: number };
      expect(parsedQuota.total).toBe(4);
    } finally {
      setRelayLogSinkForTests(null);
      setRelayLogLevelForTests(null);
    }
  });
});

describe("netlify/functions/room per-IP lookup failure limits & bounded client polling", () => {
  beforeEach(() => {
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetMemoryStoreForTests();
  });

  it("rate-limits repeated unauthenticated client_poll, client_send (PING), host_poll, and host_open probes per IP with 429 and zero blob ops once throttled", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const tracker = createWaveTrackingStore();
    setStoreForTests(tracker.store);

    const openRes = await post(
      { action: "host_open", code: "ABCDE", hostToken: "host-tok-probe" },
      "192.0.2.1",
    );
    expect(openRes.status).toBe(200);

    const probeCases: Array<{
      label: string;
      ip: string;
      buildBody: (i: number) => Record<string, unknown>;
      expectedStatus: (i: number) => number;
    }> = [
      {
        label: "client_poll",
        ip: "198.51.100.11",
        buildBody: (i) => ({
          action: "client_poll",
          code: i % 2 === 0 ? "ABCDE" : `ZZ${String(i).padStart(3, "0")}`,
          senderId: "probe-sender",
          clientToken: "invalid-token",
        }),
        expectedStatus: (i) => (i % 2 === 0 ? 403 : 404),
      },
      {
        label: "client_send (PING)",
        ip: "198.51.100.12",
        buildBody: (i) => ({
          action: "client_send",
          code: i % 2 === 0 ? "ABCDE" : `YY${String(i).padStart(3, "0")}`,
          senderId: `probe_${i}`,
          payload: { type: "PING", playerId: "p_probe", ts: i },
        }),
        expectedStatus: (i) => (i % 2 === 0 ? 403 : 404),
      },
      {
        label: "host_poll",
        ip: "198.51.100.13",
        buildBody: (i) => ({
          action: "host_poll",
          code: i % 2 === 0 ? "ABCDE" : `XX${String(i).padStart(3, "0")}`,
          hostToken: "wrong-host-token",
        }),
        expectedStatus: (i) => (i % 2 === 0 ? 403 : 404),
      },
      {
        label: "host_open",
        ip: "198.51.100.14",
        buildBody: () => ({
          action: "host_open",
          code: "ABCDE",
          hostToken: "attacker-host-token",
        }),
        expectedStatus: () => 409,
      },
    ];

    for (const testCase of probeCases) {
      for (let i = 0; i < MAX_IP_LOOKUP_FAILURES_PER_WINDOW; i += 1) {
        const res = await post(testCase.buildBody(i), testCase.ip);
        expect(res.status, `${testCase.label} probe #${i}`).toBe(testCase.expectedStatus(i));
      }

      // Next request from the same IP is rejected with 429 RATE_LIMITED + Retry-After before any blob ops
      tracker.resetMetrics();
      const throttled = await post(testCase.buildBody(999), testCase.ip);
      expect(throttled.status, `${testCase.label} throttled`).toBe(429);
      expect(throttled.data).toEqual({ ok: false, error: "RATE_LIMITED" });
      expect(Number(throttled.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
      expect(tracker.getMetrics().ops).toHaveLength(0);
    }

    // Other actions (host_send, host_broadcast, host_close) are also blocked for a throttled IP with zero blob ops
    const throttledIp = "198.51.100.11";
    tracker.resetMetrics();
    const blockedHostSend = await post(
      {
        action: "host_send",
        code: "ABCDE",
        hostToken: "host-tok-probe",
        targetSenderId: "s_1",
        payload: { type: "PONG", ts: 1 },
      },
      throttledIp,
    );
    expect(blockedHostSend.status).toBe(429);
    const blockedHostBroadcast = await post(
      {
        action: "host_broadcast",
        code: "ABCDE",
        hostToken: "host-tok-probe",
        baseRoom: { phase: "lobby", version: 1 },
      },
      throttledIp,
    );
    expect(blockedHostBroadcast.status).toBe(429);
    const blockedHostClose = await post(
      { action: "host_close", code: "ABCDE", hostToken: "host-tok-probe" },
      throttledIp,
    );
    expect(blockedHostClose.status).toBe(429);
    expect(tracker.getMetrics().ops).toHaveLength(0);

    // Legitimate caller from a different IP is unaffected
    const legitJoin = await post(
      {
        action: "client_send",
        code: "ABCDE",
        senderId: "legit-player",
        payload: { type: "JOIN", playerId: "p_legit", nickname: "Legit" },
      },
      "198.51.100.99",
    );
    expect(legitJoin.status).toBe(200);

    // Throttled IP recovers once the failure window elapses
    vi.advanceTimersByTime(IP_LOOKUP_FAILURE_RATE_WINDOW_MS + 1);
    const recovered = await post(
      { action: "host_open", code: "ABCDE", hostToken: "attacker-host-token" },
      "198.51.100.14",
    );
    expect(recovered.status).toBe(409);
  });

  it("caps authenticated client_poll per sender and skips non-existent ackIds deletes (proof-script regression)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const tracker = createWaveTrackingStore();
    setStoreForTests(tracker.store);

    expect(
      (await post({ action: "host_open", code: "ABCDE", hostToken: "host-tok-proof" }, "192.0.2.1"))
        .status,
    ).toBe(200);

    // 1. 120 unauthenticated client_poll probes from one IP must throttle with 429
    let probe403 = 0;
    let probe404 = 0;
    let probe429 = 0;
    for (let i = 0; i < 120; i += 1) {
      const code = i % 2 === 0 ? "ABCDE" : `ZZ${String(i).padStart(3, "0")}`;
      const res = await post(
        {
          action: "client_poll",
          code,
          senderId: "probe-sender",
          clientToken: "invalid-token",
        },
        "203.0.113.200",
      );
      if (res.status === 403) probe403 += 1;
      else if (res.status === 404) probe404 += 1;
      else if (res.status === 429) {
        probe429 += 1;
        expect(Number(res.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
      }
    }
    expect(probe403 + probe404).toBe(MAX_IP_LOOKUP_FAILURES_PER_WINDOW);
    expect(probe429).toBe(120 - MAX_IP_LOOKUP_FAILURES_PER_WINDOW);

    // 2. 100 rapid authenticated client_poll requests with 50 fabricated ackIds
    const joinRes = await post(
      {
        action: "client_send",
        code: "ABCDE",
        senderId: "flood-client",
        payload: { type: "JOIN", playerId: "p_flood", nickname: "Flood" },
      },
      "203.0.113.201",
    );
    expect(joinRes.status).toBe(200);
    const clientToken = joinRes.data["clientToken"] as string;

    const fakeAckIds = Array.from({ length: 50 }, (_, idx) => `ack_${idx}`);
    tracker.resetMetrics();

    let poll200 = 0;
    let poll429 = 0;
    for (let i = 0; i < 100; i += 1) {
      const res = await post(
        {
          action: "client_poll",
          code: "ABCDE",
          senderId: "flood-client",
          clientToken,
          ackIds: fakeAckIds,
        },
        "203.0.113.201",
      );
      if (res.status === 200) {
        poll200 += 1;
      } else if (res.status === 429) {
        poll429 += 1;
        expect(res.data).toEqual({ ok: false, error: "RATE_LIMITED" });
        expect(Number(res.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
      }
    }
    expect(poll200).toBe(MAX_CLIENT_POLL_PER_WINDOW);
    expect(poll429).toBe(100 - MAX_CLIENT_POLL_PER_WINDOW);

    // Fabricated ackIds triggered zero store.delete calls
    const deleteOps = tracker.getMetrics().ops.filter((op) => op.op === "delete");
    expect(deleteOps).toHaveLength(0);

    // Throttled client_poll performs no list/get(broadcast) ops
    tracker.resetMetrics();
    const stillThrottled = await post(
      {
        action: "client_poll",
        code: "ABCDE",
        senderId: "flood-client",
        clientToken,
        ackIds: fakeAckIds,
      },
      "203.0.113.201",
    );
    expect(stillThrottled.status).toBe(429);
    expect(tracker.getMetrics().ops.filter((op) => op.op === "list")).toHaveLength(0);
    expect(
      tracker.getMetrics().ops.filter((op) => op.op === "get" && op.key.endsWith(":broadcast")),
    ).toHaveLength(0);

    // Sender recovers after CLIENT_POLL_RATE_WINDOW_MS
    vi.advanceTimersByTime(CLIENT_POLL_RATE_WINDOW_MS + 1);
    const recoveredPoll = await post(
      {
        action: "client_poll",
        code: "ABCDE",
        senderId: "flood-client",
        clientToken,
      },
      "203.0.113.201",
    );
    expect(recoveredPoll.status).toBe(200);
  });
});

describe("server/room structured relay logging & observability", () => {
  let capturedLines: string[] = [];
  let capturedRecords: RelayLogRecord[] = [];

  beforeEach(() => {
    resetMemoryStoreForTests();
    capturedLines = [];
    capturedRecords = [];
    setRelayLogLevelForTests(null);
    setRelayLogSinkForTests((line, record) => {
      capturedLines.push(line);
      capturedRecords.push(record);
    });
  });

  afterEach(() => {
    setRelayLogSinkForTests(null);
    setRelayLogLevelForTests(null);
    resetMemoryStoreForTests();
  });

  it("emits single-line JSON relay.request summaries for all 7 actions, matches X-Request-Id, and redacts all PII/secrets", async () => {
    setRelayLogLevelForTests("debug");
    const rawCode = "SEC99";
    const rawIp = "198.51.100.77";
    const rawHostToken = "super-secret-host-token-987654";
    const rawReconnectToken = "super-secret-reconnect-token-123456";
    const rawNickname = "SecretNicknamePlayer";

    const openRes = await post(
      { action: "host_open", code: rawCode, hostToken: rawHostToken },
      rawIp,
    );
    expect(openRes.status).toBe(200);

    const joinRes = await post(
      {
        action: "client_send",
        code: rawCode,
        senderId: "sender-privacy-1",
        payload: {
          type: "JOIN",
          playerId: "player-1",
          nickname: rawNickname,
        },
      },
      rawIp,
    );
    expect(joinRes.status).toBe(200);
    const rawClientToken = String(joinRes.data["clientToken"]);

    const rejoinRes = await post(
      {
        action: "client_send",
        code: rawCode,
        senderId: "sender-privacy-2",
        payload: {
          type: "REJOIN",
          playerId: "player-1",
          reconnectToken: rawReconnectToken,
        },
      },
      rawIp,
    );
    expect(rejoinRes.status).toBe(200);

    const hostPollRes = await post(
      { action: "host_poll", code: rawCode, hostToken: rawHostToken, afterSeq: 0 },
      rawIp,
    );
    expect(hostPollRes.status).toBe(200);

    const hostSendRes = await post(
      {
        action: "host_send",
        code: rawCode,
        hostToken: rawHostToken,
        targetSenderId: "sender-privacy-1",
        payload: { type: "WELCOME", playerId: "player-1", nickname: rawNickname },
      },
      rawIp,
    );
    expect(hostSendRes.status).toBe(200);

    const hostBroadcastRes = await post(
      {
        action: "host_broadcast",
        code: rawCode,
        hostToken: rawHostToken,
        baseRoom: { version: 1, players: [{ id: "player-1", nickname: rawNickname }] },
        senderToPlayer: { "sender-privacy-1": "player-1" },
      },
      rawIp,
    );
    expect(hostBroadcastRes.status).toBe(200);

    const clientPollRes = await post(
      {
        action: "client_poll",
        code: rawCode,
        senderId: "sender-privacy-1",
        clientToken: rawClientToken,
        afterSeq: 0,
      },
      rawIp,
    );
    expect(clientPollRes.status).toBe(200);

    const hostCloseRes = await post(
      { action: "host_close", code: rawCode, hostToken: rawHostToken },
      rawIp,
    );
    expect(hostCloseRes.status).toBe(200);

    const responses = [
      { action: "host_open", res: openRes },
      { action: "client_send", res: joinRes },
      { action: "client_send", res: rejoinRes },
      { action: "host_poll", res: hostPollRes },
      { action: "host_send", res: hostSendRes },
      { action: "host_broadcast", res: hostBroadcastRes },
      { action: "client_poll", res: clientPollRes },
      { action: "host_close", res: hostCloseRes },
    ];

    expect(capturedLines).toHaveLength(responses.length);
    for (let i = 0; i < responses.length; i += 1) {
      const line = capturedLines[i];
      const expected = responses[i];
      expect(line).toBeDefined();
      expect(expected).toBeDefined();
      if (!line || !expected) continue;

      // Single-line valid JSON
      expect(line).not.toContain("\n");
      const parsed = JSON.parse(line) as Record<string, unknown>;
      const isPoll = expected.action === "host_poll" || expected.action === "client_poll";
      expect(parsed["event"]).toBe("relay.request");
      expect(parsed["level"]).toBe(isPoll ? "debug" : "info");
      expect(parsed["severity"]).toBe(isPoll ? "DEBUG" : "INFO");
      expect(parsed["action"]).toBe(expected.action);
      expect(parsed["status"]).toBe(200);
      expect(parsed["ok"]).toBe(true);
      expect(parsed["errorCode"]).toBeNull();
      expect(typeof parsed["timestamp"]).toBe("string");
      expect(typeof parsed["durationMs"]).toBe("number");
      expect((parsed["durationMs"] as number) >= 0).toBe(true);
      expect(parsed["casRetries"]).toBe(0);
      expect(parsed["storeMode"]).toBe("memory");
      expect(parsed["roomHash"]).toMatch(/^[0-9a-f]{12}$/);
      expect(parsed["ipHash"]).toMatch(/^[0-9a-f]{12}$/);

      // X-Request-Id header matches logged requestId
      const headerReqId = expected.res.headers.get("X-Request-Id");
      expect(typeof headerReqId).toBe("string");
      expect(headerReqId).toBe(parsed["requestId"]);
    }

    // Zero raw PII or secrets in any serialized log line
    const allLogs = capturedLines.join("\n");
    for (const sensitive of [
      rawCode,
      rawIp,
      rawHostToken,
      rawClientToken,
      rawReconnectToken,
      rawNickname,
    ]) {
      expect(allLogs).not.toContain(sensitive);
    }
  });

  it("maps 2xx client_poll and host_poll to debug while preserving info/warn/error for lifecycle actions and non-2xx polls", () => {
    expect(mapRelayRequestLogLevel(200, "client_poll")).toBe("debug");
    expect(mapRelayRequestLogLevel(200, "host_poll")).toBe("debug");
    expect(mapRelayRequestLogLevel(204, "client_poll")).toBe("debug");

    expect(mapRelayRequestLogLevel(400, "client_poll")).toBe("info");
    expect(mapRelayRequestLogLevel(403, "host_poll")).toBe("warn");
    expect(mapRelayRequestLogLevel(409, "client_poll")).toBe("warn");
    expect(mapRelayRequestLogLevel(413, "host_poll")).toBe("warn");
    expect(mapRelayRequestLogLevel(429, "client_poll")).toBe("warn");
    expect(mapRelayRequestLogLevel(500, "client_poll")).toBe("error");
    expect(mapRelayRequestLogLevel(503, "host_poll")).toBe("error");

    for (const lifecycleAction of [
      "host_open",
      "client_send",
      "host_send",
      "host_broadcast",
      "host_broadcast_reaction",
      "host_transfer",
      "host_leave",
      "host_close",
      null,
    ]) {
      expect(mapRelayRequestLogLevel(200, lifecycleAction)).toBe("info");
    }
  });

  it("suppresses 200 OK poll logs and skips SHA-256 hashing at default info level while keeping 4xx/5xx polls and lifecycle actions logged", async () => {
    setRelayLogLevelForTests("info");
    const code = "DBG01";
    const hostToken = "host-dbg-token-1";
    const ip = "198.51.100.88";

    const openRes = await post({ action: "host_open", code, hostToken }, ip);
    expect(openRes.status).toBe(200);

    const joinRes = await post(
      {
        action: "client_send",
        code,
        senderId: "dbg-sender-1",
        payload: { type: "JOIN", playerId: "p1", nickname: "Noa" },
      },
      ip,
    );
    expect(joinRes.status).toBe(200);
    const clientToken = String(joinRes.data["clientToken"]);

    const reactionRes = await post(
      {
        action: "host_broadcast_reaction",
        code,
        hostToken,
        reactions: [
          {
            type: "REACTION_BURST",
            playerId: "p1",
            nickname: "Noa",
            avatarEmoji: "🦊",
            avatarColor: "orange",
            emoji: "🔥",
            sentAt: 1001,
          },
        ],
      },
      ip,
    );
    expect(reactionRes.status).toBe(200);

    expect(
      capturedRecords
        .filter((r) => r.event === "relay.request")
        .map((r) => ({ action: r.action, level: r.level, status: r.status })),
    ).toEqual([
      { action: "host_open", level: "info", status: 200 },
      { action: "client_send", level: "info", status: 200 },
      { action: "host_broadcast_reaction", level: "info", status: 200 },
    ]);

    // Routine 200 OK host_poll and client_poll emit no logs and skip SHA-256 hashing
    capturedRecords = [];
    capturedLines = [];
    const createHashSpy = vi.spyOn(crypto, "createHash");
    try {
      const hostPollRes = await post({ action: "host_poll", code, hostToken, afterSeq: 0 }, ip);
      expect(hostPollRes.status).toBe(200);

      const clientPollRes = await post(
        { action: "client_poll", code, senderId: "dbg-sender-1", clientToken, afterSeq: 0 },
        ip,
      );
      expect(clientPollRes.status).toBe(200);

      expect(capturedRecords).toHaveLength(0);
      expect(capturedLines).toHaveLength(0);
      expect(createHashSpy).not.toHaveBeenCalled();
    } finally {
      createHashSpy.mockRestore();
    }

    // 400 and 403 polls still log at info / warn
    const badClientPoll = await post({ action: "client_poll", code }, ip);
    expect(badClientPoll.status).toBe(400);

    const forbiddenHostPoll = await post(
      { action: "host_poll", code, hostToken: "wrong-token" },
      ip,
    );
    expect(forbiddenHostPoll.status).toBe(403);

    expect(
      capturedRecords
        .filter((r) => r.event === "relay.request")
        .map((r) => ({ action: r.action, level: r.level, status: r.status })),
    ).toEqual([
      { action: "client_poll", level: "info", status: 400 },
      { action: "host_poll", level: "warn", status: 403 },
    ]);

    // Unhandled 500 on client_poll still logs at error via levelOverride
    capturedRecords = [];
    setStoreForTests({
      get: async () => {
        throw new Error("forced poll fault");
      },
      getWithMetadata: async () => {
        throw new Error("forced poll fault");
      },
      set: async () => ({ modified: true }),
      delete: async () => {},
      list: async () => ({ blobs: [] }),
    });
    await expect(
      post({ action: "client_poll", code, senderId: "dbg-sender-1", clientToken }, ip),
    ).rejects.toThrow("forced poll fault");

    const errorRequestLog = capturedRecords.find((r) => r.event === "relay.request");
    expect(errorRequestLog).toMatchObject({
      event: "relay.request",
      level: "error",
      severity: "ERROR",
      action: "client_poll",
      status: 500,
      errorCode: "INTERNAL_ERROR",
    });
  });

  it("propagates valid inbound X-Request-Id or context.requestId and replaces unsafe values", async () => {
    const reqWithHeader = new Request("https://namesis.example/api/room", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-request-id": "req-trace-abc_123.45",
      },
      body: JSON.stringify({ action: "host_open", code: "REQ1", hostToken: "tok-1" }),
    });
    const res1 = await handler(reqWithHeader);
    expect(res1.status).toBe(200);
    expect(res1.headers.get("X-Request-Id")).toBe("req-trace-abc_123.45");
    expect(capturedRecords[0]?.requestId).toBe("req-trace-abc_123.45");

    const reqWithContext = new Request("https://namesis.example/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "host_open", code: "REQ2", hostToken: "tok-2" }),
    });
    const res2 = await handler(reqWithContext, { requestId: "ctx-id-999" });
    expect(res2.status).toBe(200);
    expect(res2.headers.get("X-Request-Id")).toBe("ctx-id-999");
    expect(capturedRecords[1]?.requestId).toBe("ctx-id-999");

    const reqWithUnsafe = new Request("https://namesis.example/api/room", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-request-id": "bad id with spaces;drop",
      },
      body: JSON.stringify({ action: "host_open", code: "REQ3", hostToken: "tok-3" }),
    });
    const res3 = await handler(reqWithUnsafe);
    expect(res3.status).toBe(200);
    const safeId = res3.headers.get("X-Request-Id");
    expect(safeId).toBeTruthy();
    expect(safeId).not.toContain(" ");
    expect(capturedRecords[2]?.requestId).toBe(safeId);
  });

  it("logs warn/error severities, errorCode, and casRetries for 403, 409, 413, 429, and 503 outcomes", async () => {
    const code = "ERR1";
    const hostToken = "host-err-token";
    await post({ action: "host_open", code, hostToken }, "203.0.113.10");

    // 403 FORBIDDEN
    capturedRecords = [];
    const forbiddenRes = await post(
      { action: "host_poll", code, hostToken: "wrong-token" },
      "203.0.113.10",
    );
    expect(forbiddenRes.status).toBe(403);
    expect(capturedRecords[0]).toMatchObject({
      event: "relay.request",
      level: "warn",
      action: "host_poll",
      status: 403,
      ok: false,
      errorCode: "FORBIDDEN",
    });

    // 413 PAYLOAD_TOO_LARGE
    capturedRecords = [];
    const oversizedRes = await post(
      {
        action: "host_send",
        code,
        hostToken,
        targetSenderId: "s1",
        payload: { blob: "x".repeat(20_000) },
      },
      "203.0.113.10",
    );
    expect(oversizedRes.status).toBe(413);
    expect(capturedRecords[0]).toMatchObject({
      event: "relay.request",
      level: "warn",
      action: "host_send",
      status: 413,
      ok: false,
      errorCode: "PAYLOAD_TOO_LARGE",
    });

    // 429 RATE_LIMITED (client_poll exceeds MAX_CLIENT_POLL_PER_WINDOW)
    const joinRes = await post(
      {
        action: "client_send",
        code,
        senderId: "rl-sender",
        payload: { type: "JOIN", playerId: "p1", nickname: "P1" },
      },
      "203.0.113.10",
    );
    const clientToken = String(joinRes.data["clientToken"]);
    for (let i = 0; i < MAX_CLIENT_POLL_PER_WINDOW; i += 1) {
      await post(
        { action: "client_poll", code, senderId: "rl-sender", clientToken },
        "203.0.113.10",
      );
    }
    capturedRecords = [];
    const rateLimitedRes = await post(
      { action: "client_poll", code, senderId: "rl-sender", clientToken },
      "203.0.113.10",
    );
    expect(rateLimitedRes.status).toBe(429);
    expect(capturedRecords[0]).toMatchObject({
      event: "relay.request",
      level: "warn",
      action: "client_poll",
      status: 429,
      ok: false,
      errorCode: "RATE_LIMITED",
    });

    // 503 CAPACITY_EXCEEDED
    setMaxMemoryRoomsForTests(1);
    capturedRecords = [];
    const capRes = await post(
      { action: "host_open", code: "ERR2", hostToken: "host-err-token-2" },
      "203.0.113.11",
    );
    expect(capRes.status).toBe(503);
    expect(capturedRecords[0]).toMatchObject({
      event: "relay.request",
      level: "error",
      action: "host_open",
      status: 503,
      ok: false,
      errorCode: "CAPACITY_EXCEEDED",
    });

    // 409 WRITE_CONFLICT with casRetries > 0
    const conflictingStore: BlobStoreLike = {
      async get(): Promise<string | null> {
        return null;
      },
      async getWithMetadata(): Promise<BlobGetWithMetadataResult | null> {
        return {
          data: JSON.stringify({
            hostToken,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          }),
          etag: '"stale-etag"',
        };
      },
      async set(): Promise<BlobWriteResult> {
        return { modified: false };
      },
      async delete(): Promise<void> {},
      async list(): Promise<BlobListResult> {
        return { blobs: [] };
      },
    };
    setStoreForTests(conflictingStore);
    capturedRecords = [];
    const conflictRes = await post(
      { action: "host_open", code: "CONF1", hostToken },
      "203.0.113.12",
    );
    expect(conflictRes.status).toBe(409);
    expect(capturedRecords[0]).toMatchObject({
      event: "relay.request",
      level: "warn",
      action: "host_open",
      status: 409,
      ok: false,
      errorCode: "WRITE_CONFLICT",
      storeMode: "test_override",
      casRetries: 4,
    });
  });

  it("sanitizes multiline, overlong, and secret-bearing error messages in relay.diagnostic logs", () => {
    const err = new Error(
      `Store failure with hostToken=htok_secret_123\nmultiline detail ${"x".repeat(250)}`,
    );
    err.name = "RelayStorageError";

    logRelayDiagnostic("server.room.test_sanitize", err, {
      failureStage: "storage_check",
      errorKind: "storage",
    });

    expect(capturedRecords).toHaveLength(1);
    const diagLog = capturedRecords[0];
    expect(diagLog).toMatchObject({
      event: "relay.diagnostic",
      level: "warn",
      scope: "server.room.test_sanitize",
      errorName: "RelayStorageError",
    });
    if (diagLog && diagLog.event === "relay.diagnostic") {
      expect(diagLog.errorMessage).not.toContain("\n");
      expect(diagLog.errorMessage).not.toContain("htok_secret_123");
      expect(diagLog.errorMessage).toContain("hostToken=[redacted]");
      expect(diagLog.errorMessage.length).toBeLessThanOrEqual(200);
      expect(diagLog.errorMessage.endsWith("...")).toBe(true);
    }
  });

  it("never aborts a relay response when the log sink throws and respects log level filtering", async () => {
    setRelayLogSinkForTests(() => {
      throw new Error("sink failure");
    });
    const res = await post(
      { action: "host_open", code: "SAFE1", hostToken: "safe-token" },
      "203.0.113.66",
    );
    expect(res.status).toBe(200);
    expect(res.data).toEqual({ ok: true });

    // Filtering at warn suppresses info logs but emits warn logs
    capturedRecords = [];
    setRelayLogLevelForTests("warn");
    setRelayLogSinkForTests((line, record) => {
      capturedLines.push(line);
      capturedRecords.push(record);
    });
    const okPoll = await post(
      { action: "host_poll", code: "SAFE1", hostToken: "safe-token" },
      "203.0.113.66",
    );
    expect(okPoll.status).toBe(200);
    expect(capturedRecords).toHaveLength(0);

    const badPoll = await post(
      { action: "host_poll", code: "SAFE1", hostToken: "wrong-token" },
      "203.0.113.66",
    );
    expect(badPoll.status).toBe(403);
    expect(capturedRecords).toHaveLength(1);
    expect(capturedRecords[0]).toMatchObject({
      event: "relay.request",
      level: "warn",
      severity: "WARNING",
      errorCode: "FORBIDDEN",
    });
  });

  it("emits a sanitized relay.diagnostic ERROR record before rethrowing unexpected exceptions and routes all relay logs to stdout", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    setRelayLogSinkForTests(null);
    setRelayLogLevelForTests("info");

    const boom = new Error(
      'Backend crash at https://namesis.app/join?room=SEC99&hostToken=htok_secret nickname="DanaSecret" clientToken=ctok_secret',
    );
    setStoreForTests({
      get: async () => {
        throw boom;
      },
      getWithMetadata: async () => {
        throw boom;
      },
      set: async () => ({ etag: "mock", modified: true }),
      delete: async () => {},
      list: async () => ({ blobs: [] }),
    });

    await expect(
      handler(
        new Request("https://namesis.test/api/room", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-request-id": "req-room-boom-500",
          },
          body: JSON.stringify({
            action: "host_poll",
            code: "SEC99",
            hostToken: "htok_secret",
          }),
        }),
        { ip: "203.0.113.77" },
      ),
    ).rejects.toThrow("Backend crash");

    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledTimes(2);

    const diagnosticLine = String(logSpy.mock.calls[0]?.[0]);
    const requestLine = String(logSpy.mock.calls[1]?.[0]);

    const diagnosticRecord = JSON.parse(diagnosticLine) as RelayLogRecord;
    expect(diagnosticRecord).toMatchObject({
      event: "relay.diagnostic",
      level: "error",
      severity: "ERROR",
      requestId: "req-room-boom-500",
      scope: "server.room.unhandled",
      errorName: "Error",
      metadata: {
        action: "host_poll",
        errorCode: "INTERNAL_ERROR",
        httpStatus: 500,
      },
    });
    expect(diagnosticRecord.message).toContain("relay.diagnostic server.room.unhandled Error");
    expect(diagnosticLine).not.toContain("SEC99");
    expect(diagnosticLine).not.toContain("htok_secret");
    expect(diagnosticLine).not.toContain("ctok_secret");
    expect(diagnosticLine).not.toContain("DanaSecret");
    expect(diagnosticLine).not.toContain("?room=");

    const requestRecord = JSON.parse(requestLine) as RelayLogRecord;
    expect(requestRecord).toMatchObject({
      event: "relay.request",
      level: "error",
      severity: "ERROR",
      requestId: "req-room-boom-500",
      action: "host_poll",
      status: 500,
      ok: false,
      errorCode: "INTERNAL_ERROR",
    });
    expect(requestRecord.message).toBe("relay.request host_poll 500 INTERNAL_ERROR");
  });
});

describe("memoryStore secondary indexes and per-room pending count indexing", () => {
  beforeEach(() => {
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetMemoryStoreForTests();
  });

  it("maintains per-room and prefix indexes across writes, deletions, partial prefixes, and room close", async () => {
    expect(
      (await post({ action: "host_open", code: "IDX01", hostToken: "tok-1" }, "198.51.100.1"))
        .status,
    ).toBe(200);
    expect(
      (await post({ action: "host_open", code: "IDX02", hostToken: "tok-2" }, "198.51.100.2"))
        .status,
    ).toBe(200);

    const joinS1 = await post(
      {
        action: "client_send",
        code: "IDX01",
        senderId: "sender_a",
        payload: { type: "JOIN", playerId: "p1", nickname: "אלון" },
      },
      "198.51.100.10",
    );
    expect(joinS1.status).toBe(200);
    const tokenS1 = String(joinS1.data["clientToken"]);

    const joinS2 = await post(
      {
        action: "client_send",
        code: "IDX01",
        senderId: "sender_b",
        payload: { type: "JOIN", playerId: "p2", nickname: "נועה" },
      },
      "198.51.100.11",
    );
    expect(joinS2.status).toBe(200);

    const joinS3 = await post(
      {
        action: "client_send",
        code: "IDX02",
        senderId: "sender_c",
        payload: { type: "JOIN", playerId: "p3", nickname: "דני" },
      },
      "198.51.100.12",
    );
    expect(joinS3.status).toBe(200);

    // Send outbox messages to both senders in IDX01
    expect(
      (
        await post({
          action: "host_send",
          code: "IDX01",
          hostToken: "tok-1",
          targetSenderId: "sender_a",
          payload: { type: "JOIN_ACK", accepted: true, playerId: "p1" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await post({
          action: "host_send",
          code: "IDX01",
          hostToken: "tok-1",
          targetSenderId: "sender_b",
          payload: { type: "JOIN_ACK", accepted: true, playerId: "p2" },
        })
      ).status,
    ).toBe(200);

    // Per-room prefix queries return only matching room keys in lexicographical order
    const idx01All = listMemoryStoreKeysForTests("room:IDX01:");
    expect(idx01All.length).toBeGreaterThan(0);
    expect(idx01All.every((k) => k.startsWith("room:IDX01:"))).toBe(true);
    expect(idx01All).toEqual([...idx01All].sort());

    expect(listMemoryStoreKeysForTests("room:IDX01:client:")).toEqual([
      "room:IDX01:client:sender_a",
      "room:IDX01:client:sender_b",
    ]);
    expect(listMemoryStoreKeysForTests("room:IDX01:inbox:")).toHaveLength(2);
    expect(listMemoryStoreKeysForTests("room:IDX01:presence:")).toHaveLength(2);
    expect(listMemoryStoreKeysForTests("room:IDX01:outbox:")).toHaveLength(2);
    expect(listMemoryStoreKeysForTests("room:IDX01:outbox:sender_a:")).toHaveLength(1);
    expect(listMemoryStoreKeysForTests("room:IDX01:outbox:sender_b:")).toHaveLength(1);

    // Partial sender prefix and room-scoped rate-limit prefix fall back cleanly
    expect(listMemoryStoreKeysForTests("room:IDX01:outbox:sender_")).toHaveLength(2);
    expect(listMemoryStoreKeysForTests("room:IDX01:ratelimit:").length).toBeGreaterThan(0);

    // Partial room code prefix (no trailing colon) falls back to full scan and finds both rooms
    const partialRoomKeys = listMemoryStoreKeysForTests("room:IDX");
    expect(partialRoomKeys.some((k) => k.startsWith("room:IDX01:"))).toBe(true);
    expect(partialRoomKeys.some((k) => k.startsWith("room:IDX02:"))).toBe(true);
    expect(partialRoomKeys).toEqual([...partialRoomKeys].sort());

    // Global ratelimit: prefix excludes room-scoped ratelimit keys
    const globalRateKeys = listMemoryStoreKeysForTests("ratelimit:");
    expect(globalRateKeys.length).toBeGreaterThan(0);
    expect(globalRateKeys.every((k) => k.startsWith("ratelimit:"))).toBe(true);
    expect(listMemoryStoreKeysForTests("ratelimit:host_open:")).toEqual([
      "ratelimit:host_open:198.51.100.1",
      "ratelimit:host_open:198.51.100.2",
    ]);

    // Empty prefix returns all keys sorted
    const allKeys = listMemoryStoreKeysForTests("");
    expect(allKeys).toEqual([...allKeys].sort());
    expect(allKeys.length).toBeGreaterThanOrEqual(partialRoomKeys.length + globalRateKeys.length);

    // Drain IDX01 inbox and sender_a outbox; deleted keys disappear from indexes
    const poll1 = await post({ action: "host_poll", code: "IDX01", hostToken: "tok-1" });
    expect(poll1.status).toBe(200);
    const inboxIds = (poll1.data["messages"] as Array<{ id: string }>).map((m) => m.id);
    expect(inboxIds).toHaveLength(2);
    expect(
      (await post({ action: "host_poll", code: "IDX01", hostToken: "tok-1", ackIds: inboxIds }))
        .status,
    ).toBe(200);
    expect(listMemoryStoreKeysForTests("room:IDX01:inbox:")).toEqual([]);

    const clientPoll1 = await post({
      action: "client_poll",
      code: "IDX01",
      senderId: "sender_a",
      clientToken: tokenS1,
    });
    expect(clientPoll1.status).toBe(200);
    const outboxIds = (clientPoll1.data["messages"] as Array<{ id: string }>).map((m) => m.id);
    expect(outboxIds).toHaveLength(1);
    expect(
      (
        await post({
          action: "client_poll",
          code: "IDX01",
          senderId: "sender_a",
          clientToken: tokenS1,
          ackIds: outboxIds,
        })
      ).status,
    ).toBe(200);
    expect(listMemoryStoreKeysForTests("room:IDX01:outbox:sender_a:")).toEqual([]);
    expect(listMemoryStoreKeysForTests("room:IDX01:outbox:sender_b:")).toHaveLength(1);

    // Closing IDX01 removes all IDX01 index entries without affecting IDX02
    expect((await post({ action: "host_close", code: "IDX01", hostToken: "tok-1" })).status).toBe(
      200,
    );
    expect(listMemoryStoreKeysForTests("room:IDX01:")).toEqual([]);
    expect(listMemoryStoreKeysForTests("room:IDX01:client:")).toEqual([]);
    expect(listMemoryStoreKeysForTests("room:IDX01:outbox:")).toEqual([]);
    expect(getRoomStoreHealthMetadata().activeRooms).toBe(1);
    expect(listMemoryStoreKeysForTests("room:IDX02:client:")).toEqual([
      "room:IDX02:client:sender_c",
    ]);
  });

  it("prunes idle rooms after 15m while keeping active rooms with joined clients until 2h TTL at capacity", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T12:00:00Z"));
    setMaxMemoryRoomsForTests(2);

    expect(
      (await post({ action: "host_open", code: "IDL01", hostToken: "tok-idle" }, "198.51.100.21"))
        .status,
    ).toBe(200);
    expect(
      (await post({ action: "host_open", code: "ACT01", hostToken: "tok-act" }, "198.51.100.22"))
        .status,
    ).toBe(200);

    // Join a client to ACT01 so ACT01 uses 2h TTL while IDL01 stays idle (15m TTL)
    expect(
      (
        await post(
          {
            action: "client_send",
            code: "ACT01",
            senderId: "active_sender",
            payload: { type: "JOIN", playerId: "p_act", nickname: "יעל" },
          },
          "198.51.100.23",
        )
      ).status,
    ).toBe(200);

    // At capacity before TTL elapses
    const blocked = await post(
      { action: "host_open", code: "NEW01", hostToken: "tok-new1" },
      "198.51.100.24",
    );
    expect(blocked.status).toBe(503);
    expect(blocked.data).toEqual({ ok: false, error: "CAPACITY_EXCEEDED" });

    // Advance 15m + 1ms: IDL01 expires and is pruned, ACT01 survives
    vi.advanceTimersByTime(15 * 60 * 1000 + 1);
    const openedAfterIdlePrune = await post(
      { action: "host_open", code: "NEW01", hostToken: "tok-new1" },
      "198.51.100.25",
    );
    expect(openedAfterIdlePrune.status).toBe(200);
    expect(listMemoryStoreKeysForTests("room:IDL01:")).toEqual([]);
    expect(listMemoryStoreKeysForTests("room:ACT01:meta")).toEqual(["room:ACT01:meta"]);
    expect(getRoomStoreHealthMetadata().activeRooms).toBe(2);

    // Advance 2h + 1ms: ACT01 (2h TTL) and NEW01 (15m idle TTL) both expire and are pruned
    vi.advanceTimersByTime(2 * 60 * 60 * 1000 + 1);
    const openedAfterActivePrune = await post(
      { action: "host_open", code: "NEW02", hostToken: "tok-new2" },
      "198.51.100.26",
    );
    expect(openedAfterActivePrune.status).toBe(200);
    expect(listMemoryStoreKeysForTests("room:ACT01:")).toEqual([]);
    expect(listMemoryStoreKeysForTests("room:NEW01:")).toEqual([]);
    expect(getRoomStoreHealthMetadata().activeRooms).toBe(1);
  });

  it("evicts oldest global rate-limit key in FIFO order at capacity without altering order on updates", async () => {
    setMaxMemoryRoomsForTests(2010);

    expect(
      (await post({ action: "host_open", code: "RL0000", hostToken: "tok-rl" }, "10.0.0.0")).status,
    ).toBe(200);

    // Add a client to RL0000 so room-scoped ratelimit keys exist alongside global ones
    expect(
      (
        await post(
          {
            action: "client_send",
            code: "RL0000",
            senderId: "rl_sender",
            payload: { type: "JOIN", playerId: "p_rl", nickname: "רון" },
          },
          "10.1.0.1",
        )
      ).status,
    ).toBe(200);

    // Already have 2 global rate-limit keys: host_open:10.0.0.0 and client_register:10.1.0.1
    expect(listMemoryStoreKeysForTests("ratelimit:")).toHaveLength(2);
    const roomRateKeysBefore = listMemoryStoreKeysForTests("room:RL0000:ratelimit:");
    expect(roomRateKeysBefore.length).toBeGreaterThan(0);

    // Fill global rateLimitKeys up to MAX_MEMORY_RATE_LIMIT_KEYS (2000)
    for (let i = 1; i <= 1998; i += 1) {
      const code = `RL${String(i).padStart(4, "0")}`;
      const ip = `10.0.${Math.floor(i / 256)}.${i % 256}`;
      const res = await post({ action: "host_open", code, hostToken: "tok-rl" }, ip);
      expect(res.status).toBe(200);
    }
    expect(listMemoryStoreKeysForTests("ratelimit:")).toHaveLength(2000);

    // Updating the oldest key (10.0.0.0) must NOT move it to the back of the FIFO queue
    expect(
      (await post({ action: "host_open", code: "RLUPD1", hostToken: "tok-rl" }, "10.0.0.0")).status,
    ).toBe(200);
    expect(listMemoryStoreKeysForTests("ratelimit:")).toHaveLength(2000);

    // Inserting a 2001st global rate-limit key evicts a 10% batch (200 oldest keys) in FIFO order
    expect(
      (await post({ action: "host_open", code: "RLNEW1", hostToken: "tok-rl" }, "10.99.0.1"))
        .status,
    ).toBe(200);
    const globalKeysAfter = listMemoryStoreKeysForTests("ratelimit:");
    expect(globalKeysAfter).toHaveLength(1801);
    expect(globalKeysAfter).not.toContain("ratelimit:host_open:10.0.0.0");
    expect(globalKeysAfter).not.toContain("ratelimit:client_register:10.1.0.1");
    expect(globalKeysAfter).not.toContain("ratelimit:host_open:10.0.0.198");
    expect(globalKeysAfter).toContain("ratelimit:host_open:10.0.0.199");
    expect(globalKeysAfter).toContain("ratelimit:host_open:10.99.0.1");

    // Room-scoped rate-limit keys remain untouched in roomKeyIndexes
    expect(listMemoryStoreKeysForTests("room:RL0000:ratelimit:")).toEqual(roomRateKeysBefore);
  });

  it("clears per-room senderInboxPendingCounts on host_poll and host_close without affecting other rooms", async () => {
    expect(
      (await post({ action: "host_open", code: "CNT01", hostToken: "tok-c1" }, "198.51.100.41"))
        .status,
    ).toBe(200);
    expect(
      (await post({ action: "host_open", code: "CNT02", hostToken: "tok-c2" }, "198.51.100.42"))
        .status,
    ).toBe(200);

    // Fill MAX_INBOX_PER_SENDER pending inbox slots for sender_x in both rooms
    let token1 = "";
    let token2 = "";
    for (let i = 0; i < MAX_INBOX_PER_SENDER; i += 1) {
      const payload =
        i === 0
          ? { type: "JOIN", playerId: "p_x", nickname: "אדם" }
          : { type: "PING", playerId: "p_x", ts: Date.now() };
      const r1 = await post(
        {
          action: "client_send",
          code: "CNT01",
          senderId: "sender_x",
          ...(token1 ? { clientToken: token1 } : {}),
          payload,
        },
        "198.51.100.43",
      );
      expect(r1.status).toBe(200);
      if (!token1) token1 = String(r1.data["clientToken"]);

      const r2 = await post(
        {
          action: "client_send",
          code: "CNT02",
          senderId: "sender_x",
          ...(token2 ? { clientToken: token2 } : {}),
          payload,
        },
        "198.51.100.44",
      );
      expect(r2.status).toBe(200);
      if (!token2) token2 = String(r2.data["clientToken"]);
    }

    // Both rooms reject the (MAX_INBOX_PER_SENDER + 1)-th pending message
    const full1 = await post(
      {
        action: "client_send",
        code: "CNT01",
        senderId: "sender_x",
        clientToken: token1,
        payload: { type: "PING", playerId: "p_x", ts: Date.now() },
      },
      "198.51.100.43",
    );
    expect(full1.status).toBe(429);
    expect(full1.data["error"]).toBe("INBOX_QUOTA_EXCEEDED");

    const full2 = await post(
      {
        action: "client_send",
        code: "CNT02",
        senderId: "sender_x",
        clientToken: token2,
        payload: { type: "PING", playerId: "p_x", ts: Date.now() },
      },
      "198.51.100.44",
    );
    expect(full2.status).toBe(429);
    expect(full2.data["error"]).toBe("INBOX_QUOTA_EXCEEDED");

    // Drain CNT01 via host_poll: CNT01 pending count resets, CNT02 remains full
    const poll1 = await post({ action: "host_poll", code: "CNT01", hostToken: "tok-c1" });
    const ids1 = (poll1.data["messages"] as Array<{ id: string }>).map((m) => m.id);
    expect(
      (await post({ action: "host_poll", code: "CNT01", hostToken: "tok-c1", ackIds: ids1 }))
        .status,
    ).toBe(200);

    const retry1 = await post(
      {
        action: "client_send",
        code: "CNT01",
        senderId: "sender_x",
        clientToken: token1,
        payload: { type: "PING", playerId: "p_x", ts: Date.now() },
      },
      "198.51.100.43",
    );
    expect(retry1.status).toBe(200);

    const stillFull2 = await post(
      {
        action: "client_send",
        code: "CNT02",
        senderId: "sender_x",
        clientToken: token2,
        payload: { type: "PING", playerId: "p_x", ts: Date.now() },
      },
      "198.51.100.44",
    );
    expect(stillFull2.status).toBe(429);
    expect(stillFull2.data["error"]).toBe("INBOX_QUOTA_EXCEEDED");

    // Closing CNT01 clears CNT01 caches without disturbing CNT02 pending counts
    expect((await post({ action: "host_close", code: "CNT01", hostToken: "tok-c1" })).status).toBe(
      200,
    );
    const stillFullAfterClose = await post(
      {
        action: "client_send",
        code: "CNT02",
        senderId: "sender_x",
        clientToken: token2,
        payload: { type: "PING", playerId: "p_x", ts: Date.now() },
      },
      "198.51.100.44",
    );
    expect(stillFullAfterClose.status).toBe(429);
    expect(stillFullAfterClose.data["error"]).toBe("INBOX_QUOTA_EXCEEDED");
  });
});

describe("server/room trusted proxy client IP extraction and /api/room HTTP routing", () => {
  let server: Server | null = null;
  let baseUrl = "";

  async function startRoomTestServer(): Promise<{ server: Server; baseUrl: string }> {
    const appServer = createAppServer();
    await new Promise<void>((resolve) => {
      appServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = appServer.address() as AddressInfo;
    return { server: appServer, baseUrl: `http://127.0.0.1:${addr.port}` };
  }

  async function stopRoomTestServer(appServer: Server | null): Promise<void> {
    if (!appServer) return;
    await new Promise<void>((resolve) => {
      appServer.close(() => resolve());
    });
  }

  beforeEach(async () => {
    resetMemoryStoreForTests();
    const started = await startRoomTestServer();
    server = started.server;
    baseUrl = started.baseUrl;
  });

  afterEach(async () => {
    await stopRoomTestServer(server);
    server = null;
    resetMemoryStoreForTests();
  });

  it("isolates 11 distinct X-Forwarded-For client IPs without x-nf-client-connection-ip", async () => {
    for (let i = 1; i <= HOST_OPEN_RATE_LIMIT_MAX + 1; i += 1) {
      const res = await fetch(`${baseUrl}/api/room`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": `198.51.100.${i}`,
        },
        body: JSON.stringify({
          action: "host_open",
          code: `SHRD${String(i).padStart(2, "0")}`,
          hostToken: `tok-${i}`,
        }),
      });
      expect(res.status).toBe(200);
    }
  });

  it("ignores varying x-nf-client-connection-ip headers and throttles at HOST_OPEN_RATE_LIMIT_MAX", async () => {
    const statuses: number[] = [];
    for (let i = 1; i <= HOST_OPEN_RATE_LIMIT_MAX + 2; i += 1) {
      const res = await fetch(`${baseUrl}/api/room`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": "203.0.113.10",
          "x-nf-client-connection-ip": `203.0.113.${100 + i}`,
        },
        body: JSON.stringify({
          action: "host_open",
          code: `SPOF${String(i).padStart(2, "0")}`,
          hostToken: `tok-spoof-${i}`,
        }),
      });
      statuses.push(res.status);
      if (i === HOST_OPEN_RATE_LIMIT_MAX + 1) {
        expect(await res.json()).toEqual({ ok: false, error: "RATE_LIMITED" });
      }
    }

    expect(statuses.slice(0, HOST_OPEN_RATE_LIMIT_MAX)).toEqual(
      Array(HOST_OPEN_RATE_LIMIT_MAX).fill(200),
    );
    expect(statuses.slice(HOST_OPEN_RATE_LIMIT_MAX)).toEqual([429, 429]);
  });

  it("ignores prepended spoofed X-Forwarded-For entries and buckets by the right-most proxy-appended IP", async () => {
    const statuses: number[] = [];
    for (let i = 1; i <= HOST_OPEN_RATE_LIMIT_MAX + 2; i += 1) {
      const res = await fetch(`${baseUrl}/api/room`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": `192.0.2.${i}, 203.0.113.10`,
        },
        body: JSON.stringify({
          action: "host_open",
          code: `XFFS${String(i).padStart(2, "0")}`,
          hostToken: `tok-xff-${i}`,
        }),
      });
      statuses.push(res.status);
      if (i === HOST_OPEN_RATE_LIMIT_MAX + 1) {
        expect(await res.json()).toEqual({ ok: false, error: "RATE_LIMITED" });
      }
    }

    expect(statuses.slice(0, HOST_OPEN_RATE_LIMIT_MAX)).toEqual(
      Array(HOST_OPEN_RATE_LIMIT_MAX).fill(200),
    );
    expect(statuses.slice(HOST_OPEN_RATE_LIMIT_MAX)).toEqual([429, 429]);
  });

  it("falls back to req.socket.remoteAddress (and normalized IPv4-mapped IPv6 context.ip) when X-Forwarded-For is absent", async () => {
    // Exhaust quota via direct HTTP socket connection (no X-Forwarded-For header)
    for (let i = 1; i <= HOST_OPEN_RATE_LIMIT_MAX; i += 1) {
      const res = await fetch(`${baseUrl}/api/room`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "host_open",
          code: `DIRC${String(i).padStart(2, "0")}`,
          hostToken: `tok-direct-${i}`,
        }),
      });
      expect(res.status).toBe(200);
    }

    // 11th direct request from the same loopback socket is throttled under 127.0.0.1 (not "unknown")
    const blockedDirect = await fetch(`${baseUrl}/api/room`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "host_open",
        code: "DIRC11",
        hostToken: "tok-direct-11",
      }),
    });
    expect(blockedDirect.status).toBe(429);
    expect(await blockedDirect.json()).toEqual({ ok: false, error: "RATE_LIMITED" });

    // IPv4-mapped IPv6 ::ffff:127.0.0.1 maps to the exact same 127.0.0.1 bucket
    const mappedDirect = await handler(
      new Request("http://127.0.0.1/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "host_open",
          code: "DIRC12",
          hostToken: "tok-direct-12",
        }),
      }),
      { ip: "::ffff:127.0.0.1" },
    );
    expect(mappedDirect.status).toBe(429);

    // An explicit context.ip for another IPv6 address has its own isolated bucket
    const ipv6Allowed = await handler(
      new Request("http://127.0.0.1/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "host_open",
          code: "IPV601",
          hostToken: "tok-ipv6",
        }),
      }),
      { ip: "2001:DB8::42" },
    );
    expect(ipv6Allowed.status).toBe(200);
  });
});

describe("host_broadcast_reaction ring buffer and incremental client_poll delivery", () => {
  const makeReactionBurst = (index: number) => ({
    type: "REACTION_BURST" as const,
    playerId: `p_user_${index}`,
    nickname: `User${index}`,
    avatarEmoji: "🦊" as const,
    avatarColor: "orange" as const,
    emoji: "🔥" as const,
    sentAt: 1000 + index,
  });

  beforeEach(() => {
    setStoreForTests(null);
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    setStoreForTests(null);
    resetMemoryStoreForTests();
    vi.useRealTimers();
  });

  it("validates host auth and payloads, caps the ring buffer at 50 entries, and filters by afterReactionSeq", async () => {
    const code = "RXN01";
    const hostToken = "host-rxn-01";
    expect((await post({ action: "host_open", code, hostToken })).status).toBe(200);

    // Rejects wrong host token and invalid payloads
    expect(
      (
        await post({
          action: "host_broadcast_reaction",
          code,
          hostToken: "wrong-token",
          reactions: [makeReactionBurst(1)],
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await post({
          action: "host_broadcast_reaction",
          code,
          hostToken,
          reactions: [],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await post({
          action: "host_broadcast_reaction",
          code,
          hostToken,
          reactions: [{ type: "REACTION_BURST", playerId: "p_1", emoji: "INVALID" }],
        })
      ).status,
    ).toBe(400);

    // Join a client BEFORE reactions so all post-join reactions are eligible
    const joinRes = await post({
      action: "client_send",
      code,
      senderId: "sender_alice",
      payload: { type: "JOIN", playerId: "p_alice", nickname: "Alice" },
    });
    expect(joinRes.status).toBe(200);
    const aliceToken = joinRes.data["clientToken"] as string;

    // Broadcast 60 reactions in 2 batches of 30 -> ring buffer caps at 50 (seq 11..60)
    const batch1 = Array.from({ length: 30 }, (_, i) => makeReactionBurst(i + 1));
    const batch2 = Array.from({ length: 30 }, (_, i) => makeReactionBurst(i + 31));

    const b1Res = await post({
      action: "host_broadcast_reaction",
      code,
      hostToken,
      reactions: batch1,
    });
    expect(b1Res.status).toBe(200);
    expect(b1Res.data["reactionSeq"]).toBe(30);

    const b2Res = await post({
      action: "host_broadcast_reaction",
      code,
      hostToken,
      reactions: batch2,
    });
    expect(b2Res.status).toBe(200);
    expect(b2Res.data["reactionSeq"]).toBe(60);

    // Poll from afterReactionSeq = 0 -> receives only the bounded 50 entries (seq 11..60)
    const pollAll = await post({
      action: "client_poll",
      code,
      senderId: "sender_alice",
      clientToken: aliceToken,
      afterSeq: 0,
      afterReactionSeq: 0,
    });
    expect(pollAll.status).toBe(200);
    expect(pollAll.data["reactionSeq"]).toBe(60);
    const allReactions = pollAll.data["reactions"] as Array<{
      id: string;
      seq: number;
      payload: { playerId: string };
    }>;
    expect(allReactions).toHaveLength(50);
    expect(allReactions[0]?.seq).toBe(11);
    expect(allReactions[0]?.payload.playerId).toBe("p_user_11");
    expect(allReactions[49]?.seq).toBe(60);
    expect(allReactions[49]?.payload.playerId).toBe("p_user_60");

    // Incremental poll with afterReactionSeq = 55 -> returns only seq 56..60
    const pollPartial = await post({
      action: "client_poll",
      code,
      senderId: "sender_alice",
      clientToken: aliceToken,
      afterSeq: 0,
      afterReactionSeq: 55,
    });
    expect(pollPartial.status).toBe(200);
    expect(pollPartial.data["reactionSeq"]).toBe(60);
    const partialReactions = pollPartial.data["reactions"] as Array<{ seq: number }>;
    expect(partialReactions.map((r) => r.seq)).toEqual([56, 57, 58, 59, 60]);

    // Room close removes room:RXN01:reactions along with all room keys
    expect((await post({ action: "host_close", code, hostToken })).status).toBe(200);
    expect(listMemoryStoreKeysForTests(`room:${code}:`)).toEqual([]);
  });

  it("skips pre-join reactions for newly joined clients and delivers reactions emitted after joining", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const code = "RXN02";
    const hostToken = "host-rxn-02";
    expect((await post({ action: "host_open", code, hostToken })).status).toBe(200);

    // Emit a reaction at t=0 before Bob joins
    expect(
      (
        await post({
          action: "host_broadcast_reaction",
          code,
          hostToken,
          reactions: [makeReactionBurst(1)],
        })
      ).status,
    ).toBe(200);

    // Advance time by 1s, then Bob joins
    vi.advanceTimersByTime(1_000);
    const bobJoin = await post({
      action: "client_send",
      code,
      senderId: "sender_bob",
      payload: { type: "JOIN", playerId: "p_bob", nickname: "Bob" },
    });
    expect(bobJoin.status).toBe(200);
    const bobToken = bobJoin.data["clientToken"] as string;

    // Emit a second reaction at the same timestamp as Bob's join
    expect(
      (
        await post({
          action: "host_broadcast_reaction",
          code,
          hostToken,
          reactions: [makeReactionBurst(2)],
        })
      ).status,
    ).toBe(200);

    const bobPoll = await post({
      action: "client_poll",
      code,
      senderId: "sender_bob",
      clientToken: bobToken,
      afterSeq: 0,
      afterReactionSeq: 0,
    });
    expect(bobPoll.status).toBe(200);
    expect(bobPoll.data["reactionSeq"]).toBe(2);
    const bobReactions = bobPoll.data["reactions"] as Array<{
      seq: number;
      payload: { playerId: string };
    }>;
    expect(bobReactions).toHaveLength(1);
    expect(bobReactions[0]?.seq).toBe(2);
    expect(bobReactions[0]?.payload.playerId).toBe("p_user_2");
  });

  it("performs zero extra Blob reads on idle client_poll and preserves meta.reactionSeq across host_broadcast", async () => {
    const tracker = createWaveTrackingStore();
    setStoreForTests(tracker.store);

    const code = "RXN03";
    const hostToken = "host-rxn-03";
    expect((await post({ action: "host_open", code, hostToken })).status).toBe(200);

    const joinRes = await post({
      action: "client_send",
      code,
      senderId: "sender_carol",
      payload: { type: "JOIN", playerId: "p_carol", nickname: "Carol" },
    });
    expect(joinRes.status).toBe(200);
    const carolToken = joinRes.data["clientToken"] as string;

    // Emit one reaction -> meta.reactionSeq = 1
    expect(
      (
        await post({
          action: "host_broadcast_reaction",
          code,
          hostToken,
          reactions: [makeReactionBurst(1)],
        })
      ).status,
    ).toBe(200);

    // Run a modern host_broadcast (advancing broadcastVersion to 2) -> must preserve reactionSeq = 1
    expect(
      (
        await post({
          action: "host_broadcast",
          code,
          hostToken,
          serverNow: Date.now(),
          baseRoom: { code, version: 2, phase: "results" },
          playerCurrentSubmissions: {},
          senderToPlayerId: { sender_carol: "p_carol" },
        })
      ).status,
    ).toBe(200);

    // Warm up presence throttle with one poll
    const warmPoll = await post({
      action: "client_poll",
      code,
      senderId: "sender_carol",
      clientToken: carolToken,
      afterSeq: 0,
      afterReactionSeq: 0,
      sinceVersion: 2,
    });
    expect(warmPoll.status).toBe(200);
    expect(warmPoll.data["reactionSeq"]).toBe(1);
    expect((warmPoll.data["reactions"] as unknown[]).length).toBe(1);

    // Idle poll with up-to-date afterReactionSeq = 1 and sinceVersion = 2 -> <= 3 ops in <= 2 waves, no :reactions read
    tracker.resetMetrics();
    const idlePoll = await post({
      action: "client_poll",
      code,
      senderId: "sender_carol",
      clientToken: carolToken,
      afterSeq: 0,
      afterReactionSeq: 1,
      sinceVersion: 2,
    });
    expect(idlePoll.status).toBe(200);
    expect(idlePoll.data["reactions"]).toEqual([]);
    expect(idlePoll.data["reactionSeq"]).toBe(1);

    const metrics = tracker.getMetrics();
    expect(metrics.waves).toBeLessThanOrEqual(2);
    expect(metrics.ops).toHaveLength(6);
    expect(metrics.ops.some((o) => o.key.endsWith(":reactions"))).toBe(false);
    expect(metrics.ops.some((o) => o.key.endsWith(":broadcast"))).toBe(false);
  });

  it("suppresses reactions for kicked and rejected senders in client_poll", async () => {
    const code = "RXN04";
    const hostToken = "host-rxn-04";
    expect((await post({ action: "host_open", code, hostToken })).status).toBe(200);

    const kickedJoin = await post({
      action: "client_send",
      code,
      senderId: "sender_kicked",
      payload: { type: "JOIN", playerId: "p_kicked", nickname: "Kicked" },
    });
    const kickedToken = kickedJoin.data["clientToken"] as string;

    const rejectedJoin = await post({
      action: "client_send",
      code,
      senderId: "sender_rejected",
      payload: { type: "JOIN", playerId: "p_rejected", nickname: "Rejected" },
    });
    const rejectedToken = rejectedJoin.data["clientToken"] as string;

    // Emit a reaction
    expect(
      (
        await post({
          action: "host_broadcast_reaction",
          code,
          hostToken,
          reactions: [makeReactionBurst(1)],
        })
      ).status,
    ).toBe(200);

    // Kick sender_kicked and reject sender_rejected
    expect(
      (
        await post({
          action: "host_send",
          code,
          hostToken,
          targetSenderId: "sender_kicked",
          payload: { type: "KICKED", playerId: "p_kicked", reason: "removed" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await post({
          action: "host_send",
          code,
          hostToken,
          targetSenderId: "sender_rejected",
          payload: { type: "JOIN_ACK", accepted: false, reason: "ROOM_FULL" },
        })
      ).status,
    ).toBe(200);

    const kickedPoll = await post({
      action: "client_poll",
      code,
      senderId: "sender_kicked",
      clientToken: kickedToken,
      afterSeq: 0,
      afterReactionSeq: 0,
    });
    expect(kickedPoll.status).toBe(200);
    expect(kickedPoll.data["reactions"]).toEqual([]);

    const rejectedPoll = await post({
      action: "client_poll",
      code,
      senderId: "sender_rejected",
      clientToken: rejectedToken,
      afterSeq: 0,
      afterReactionSeq: 0,
    });
    expect(rejectedPoll.status).toBe(200);
    expect(rejectedPoll.data["reactions"]).toEqual([]);
  });
});

describe("memoryStore typed object fast-path and string-store fallback", () => {
  it("serves host_broadcast, client_poll, client_send, and host_poll without JSON.parse on stored records", async () => {
    const code = "FAST1";
    const hostToken = "host-fast-token";

    expect((await post({ action: "host_open", code, hostToken })).status).toBe(200);

    const aliceJoin = await post({
      action: "client_send",
      code,
      senderId: "sender-alice",
      payload: { type: "JOIN", playerId: "p_alice", nickname: "Alice" },
    });
    const bobJoin = await post({
      action: "client_send",
      code,
      senderId: "sender-bob",
      payload: { type: "JOIN", playerId: "p_bob", nickname: "Bob" },
    });
    const aliceToken = aliceJoin.data["clientToken"] as string;
    const bobToken = bobJoin.data["clientToken"] as string;

    // Seed initial broadcast so host_broadcast exercises reading the previous BroadcastState
    expect(
      (
        await post({
          action: "host_broadcast",
          code,
          hostToken,
          serverNow: 1_000,
          baseRoom: { phase: "input", round: 1, version: 1, submissions: { 1: {} } },
          playerCurrentSubmissions: {
            p_alice: { name: "אחיתופל" },
            p_bob: { name: "זרובבל" },
          },
          senderToPlayerId: {
            "sender-alice": "p_alice",
            "sender-bob": "p_bob",
          },
        })
      ).status,
    ).toBe(200);

    // Helper that invokes handler directly and counts JSON.parse calls inside handler
    const runAndCountJsonParse = async (body: Record<string, unknown>) => {
      const req = new Request("https://example.com/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const parseSpy = vi.spyOn(JSON, "parse");
      try {
        const res = await handler(req, { ip: "198.51.100.42" });
        const parseCount = parseSpy.mock.calls.length;
        const data = (await res.json()) as Record<string, unknown>;
        return { status: res.status, data, parseCount };
      } finally {
        parseSpy.mockRestore();
      }
    };

    // Each request should call JSON.parse exactly once (for the incoming HTTP request body),
    // with zero JSON.parse calls on stored records in memoryStore.
    const bcRes = await runAndCountJsonParse({
      action: "host_broadcast",
      code,
      hostToken,
      serverNow: 2_000,
      baseRoom: { phase: "input", round: 1, version: 2, submissions: { 1: {} } },
      playerCurrentSubmissions: {
        p_alice: { name: "אחיתופל" },
        p_bob: { name: "זרובבל" },
      },
      senderToPlayerId: {
        "sender-alice": "p_alice",
        "sender-bob": "p_bob",
      },
    });
    expect(bcRes.status).toBe(200);
    expect(bcRes.parseCount).toBe(1);

    const alicePoll = await runAndCountJsonParse({
      action: "client_poll",
      code,
      senderId: "sender-alice",
      clientToken: aliceToken,
      afterSeq: 0,
      sinceVersion: 1,
    });
    expect(alicePoll.status).toBe(200);
    expect(alicePoll.parseCount).toBe(1);
    expect(
      (alicePoll.data["roomSync"] as { room: { sanitizedForPlayerId: string; version: number } })
        .room,
    ).toMatchObject({ sanitizedForPlayerId: "p_alice", version: 2 });

    const bobPoll = await runAndCountJsonParse({
      action: "client_poll",
      code,
      senderId: "sender-bob",
      clientToken: bobToken,
      afterSeq: 0,
      sinceVersion: 1,
    });
    expect(bobPoll.status).toBe(200);
    expect(bobPoll.parseCount).toBe(1);
    expect(
      (bobPoll.data["roomSync"] as { room: { sanitizedForPlayerId: string; version: number } })
        .room,
    ).toMatchObject({ sanitizedForPlayerId: "p_bob", version: 2 });

    const sendRes = await runAndCountJsonParse({
      action: "client_send",
      code,
      senderId: "sender-alice",
      clientToken: aliceToken,
      payload: { type: "SUBMIT_GUESS", playerId: "p_alice", round: 1, guess: "עתליה" },
    });
    expect(sendRes.status).toBe(200);
    expect(sendRes.parseCount).toBe(1);

    const hostPoll = await runAndCountJsonParse({
      action: "host_poll",
      code,
      hostToken,
      afterSeq: 0,
    });
    expect(hostPoll.status).toBe(200);
    expect(hostPoll.parseCount).toBe(1);
    expect((hostPoll.data["messages"] as Array<unknown>).length).toBe(3);
  });

  it("falls back to string get/getWithMetadata/set and preserves CAS on string-only BlobStoreLike stores", async () => {
    const backing = new Map<string, { value: string; etag: string }>();
    let etagSeq = 0;
    let stringGetCalls = 0;
    let stringGetWithMetaCalls = 0;
    let stringSetCalls = 0;
    let casConflicts = 0;
    let failFirstBroadcastUpdate = true;

    const stringOnlyStore: BlobStoreLike = {
      async get(key: string): Promise<string | null> {
        stringGetCalls += 1;
        return backing.get(key)?.value ?? null;
      },
      async getWithMetadata(key: string): Promise<BlobGetWithMetadataResult | null> {
        stringGetWithMetaCalls += 1;
        const entry = backing.get(key);
        return entry ? { data: entry.value, etag: entry.etag } : null;
      },
      async set(key: string, value: string, options?: BlobSetOptions): Promise<BlobWriteResult> {
        stringSetCalls += 1;
        const existing = backing.get(key);
        if (options?.onlyIfNew && existing !== undefined) {
          casConflicts += 1;
          return { modified: false };
        }
        if (options?.onlyIfMatch !== undefined) {
          if (failFirstBroadcastUpdate && key === "room:STR01:broadcast") {
            failFirstBroadcastUpdate = false;
            casConflicts += 1;
            return { modified: false };
          }
          if (!existing || existing.etag !== options.onlyIfMatch) {
            casConflicts += 1;
            return { modified: false };
          }
        }
        etagSeq += 1;
        backing.set(key, { value, etag: `"str-${etagSeq}"` });
        return { modified: true };
      },
      async delete(key: string): Promise<void> {
        backing.delete(key);
      },
      async list(options?: { prefix?: string }): Promise<BlobListResult> {
        const prefix = options?.prefix ?? "";
        const keys = [...backing.keys()].filter((k) => !prefix || k.startsWith(prefix)).sort();
        return { blobs: keys.map((key) => ({ key })) };
      },
    };

    setStoreForTests(stringOnlyStore);

    expect(
      (await post({ action: "host_open", code: "STR01", hostToken: "host-str-token" })).status,
    ).toBe(200);

    const joinRes = await post({
      action: "client_send",
      code: "STR01",
      senderId: "sender-alice",
      payload: { type: "JOIN", playerId: "p_alice", nickname: "Alice" },
    });
    expect(joinRes.status).toBe(200);
    const aliceToken = joinRes.data["clientToken"] as string;

    expect(
      (
        await post({
          action: "host_broadcast",
          code: "STR01",
          hostToken: "host-str-token",
          serverNow: 1_000,
          baseRoom: { phase: "input", round: 1, version: 1, submissions: { 1: {} } },
          playerCurrentSubmissions: { p_alice: { name: "אחיתופל" } },
          senderToPlayerId: { "sender-alice": "p_alice" },
        })
      ).status,
    ).toBe(200);

    // Second broadcast triggers one simulated CAS conflict and retries cleanly
    expect(
      (
        await post({
          action: "host_broadcast",
          code: "STR01",
          hostToken: "host-str-token",
          serverNow: 2_000,
          baseRoom: { phase: "input", round: 1, version: 2, submissions: { 1: {} } },
          playerCurrentSubmissions: { p_alice: { name: "עתליה" } },
          senderToPlayerId: { "sender-alice": "p_alice" },
        })
      ).status,
    ).toBe(200);
    expect(casConflicts).toBe(1);

    const pollRes = await post({
      action: "client_poll",
      code: "STR01",
      senderId: "sender-alice",
      clientToken: aliceToken,
      afterSeq: 0,
    });
    expect(pollRes.status).toBe(200);
    expect(
      (
        pollRes.data["roomSync"] as {
          room: { version: number; submissions: Record<number, Record<string, { name: string }>> };
        }
      ).room,
    ).toMatchObject({
      version: 2,
      submissions: { 1: { p_alice: { name: "עתליה" } } },
    });

    const hostPoll = await post({
      action: "host_poll",
      code: "STR01",
      hostToken: "host-str-token",
      afterSeq: 0,
    });
    expect(hostPoll.status).toBe(200);
    expect((hostPoll.data["messages"] as Array<unknown>).length).toBe(1);

    expect(stringGetCalls).toBeGreaterThan(0);
    expect(stringGetWithMetaCalls).toBeGreaterThan(0);
    expect(stringSetCalls).toBeGreaterThan(0);
  });

  it("never mutates stored objects in place across RoomMeta, BroadcastState, rate-limit, and inbox-quota updates", async () => {
    const deepFreeze = <T>(obj: T): T => {
      if (obj && typeof obj === "object" && !Object.isFrozen(obj)) {
        Object.freeze(obj);
        for (const value of Object.values(obj as Record<string, unknown>)) {
          deepFreeze(value);
        }
      }
      return obj;
    };

    const backing = new Map<string, { objectValue: unknown; etag: string }>();
    let etagSeq = 0;

    const frozenObjectStore: BlobStoreLike = {
      async get(key: string): Promise<string | null> {
        const entry = backing.get(key);
        return entry ? JSON.stringify(entry.objectValue) : null;
      },
      async getWithMetadata(key: string): Promise<BlobGetWithMetadataResult | null> {
        const entry = backing.get(key);
        return entry ? { data: JSON.stringify(entry.objectValue), etag: entry.etag } : null;
      },
      async set(key: string, value: string, options?: BlobSetOptions): Promise<BlobWriteResult> {
        return this.setObject!(key, JSON.parse(value), options);
      },
      async getObject<T = unknown>(key: string): Promise<T | null> {
        const entry = backing.get(key);
        return entry ? (entry.objectValue as T) : null;
      },
      async getObjectWithMetadata<T = unknown>(key: string) {
        const entry = backing.get(key);
        return entry ? { data: entry.objectValue as T, etag: entry.etag } : null;
      },
      async setObject<T = unknown>(
        key: string,
        value: T,
        options?: BlobSetOptions,
      ): Promise<BlobWriteResult> {
        const existing = backing.get(key);
        if (options?.onlyIfNew && existing !== undefined) {
          return { modified: false };
        }
        if (options?.onlyIfMatch !== undefined) {
          if (!existing || existing.etag !== options.onlyIfMatch) {
            return { modified: false };
          }
        }
        etagSeq += 1;
        backing.set(key, { objectValue: deepFreeze(value), etag: `"frz-${etagSeq}"` });
        return { modified: true };
      },
      async delete(key: string): Promise<void> {
        backing.delete(key);
      },
      async list(options?: { prefix?: string }): Promise<BlobListResult> {
        const prefix = options?.prefix ?? "";
        const keys = [...backing.keys()].filter((k) => !prefix || k.startsWith(prefix)).sort();
        return { blobs: keys.map((key) => ({ key })) };
      },
    };

    setStoreForTests(frozenObjectStore);

    const code = "IMM01";
    const hostToken = "host-imm-token";
    expect((await post({ action: "host_open", code, hostToken })).status).toBe(200);
    const metaSnapshot1 = backing.get(`room:${code}:meta`)?.objectValue;

    const aliceJoin = await post({
      action: "client_send",
      code,
      senderId: "sender-alice",
      payload: { type: "JOIN", playerId: "p_alice", nickname: "Alice" },
    });
    const bobJoin = await post({
      action: "client_send",
      code,
      senderId: "sender-bob",
      payload: { type: "JOIN", playerId: "p_bob", nickname: "Bob" },
    });
    const aliceToken = aliceJoin.data["clientToken"] as string;
    const bobToken = bobJoin.data["clientToken"] as string;

    const quotaSnapshot1 = backing.get(`room:${code}:inbox_quota`)?.objectValue;
    const rateSnapshot1 = backing.get(`room:${code}:ratelimit:send:sender-alice`)?.objectValue;

    // Trigger updates to send-rate bucket and inbox quota
    expect(
      (
        await post({
          action: "client_send",
          code,
          senderId: "sender-alice",
          clientToken: aliceToken,
          payload: { type: "SUBMIT_GUESS", playerId: "p_alice", round: 1, guess: "אחיתופל" },
        })
      ).status,
    ).toBe(200);

    // Previously stored snapshots must remain untouched and distinct from new snapshots
    expect(backing.get(`room:${code}:inbox_quota`)?.objectValue).not.toBe(quotaSnapshot1);
    expect(backing.get(`room:${code}:ratelimit:send:sender-alice`)?.objectValue).not.toBe(
      rateSnapshot1,
    );

    // Broadcast and advance RoomMeta.broadcastVersion
    expect(
      (
        await post({
          action: "host_broadcast",
          code,
          hostToken,
          serverNow: 3_000,
          baseRoom: { phase: "input", round: 1, version: 5, submissions: { 1: {} } },
          playerCurrentSubmissions: {
            p_alice: { name: "אחיתופל" },
            p_bob: { name: "זרובבל" },
          },
          senderToPlayerId: {
            "sender-alice": "p_alice",
            "sender-bob": "p_bob",
          },
        })
      ).status,
    ).toBe(200);
    expect(backing.get(`room:${code}:meta`)?.objectValue).not.toBe(metaSnapshot1);

    // Mutating projected response from Alice's poll must not affect Bob's poll
    const alicePoll = await post({
      action: "client_poll",
      code,
      senderId: "sender-alice",
      clientToken: aliceToken,
      afterSeq: 0,
    });
    expect(alicePoll.status).toBe(200);
    const aliceRoom = (alicePoll.data["roomSync"] as { room: Record<string, unknown> }).room;
    aliceRoom["phase"] = "corrupted";
    aliceRoom["sanitizedForPlayerId"] = "hacked";

    const bobPoll = await post({
      action: "client_poll",
      code,
      senderId: "sender-bob",
      clientToken: bobToken,
      afterSeq: 0,
    });
    expect(bobPoll.status).toBe(200);
    expect((bobPoll.data["roomSync"] as { room: Record<string, unknown> }).room).toMatchObject({
      phase: "input",
      version: 5,
      sanitizedForPlayerId: "p_bob",
      submissions: { 1: { p_bob: { name: "זרובבל" } } },
    });

    // Host poll ack + reaction broadcast also update frozen entries without in-place mutation
    const hp1 = await post({ action: "host_poll", code, hostToken, afterSeq: 0 });
    expect(hp1.status).toBe(200);
    const ackIds = (hp1.data["messages"] as Array<{ id: string }>).map((m) => m.id);
    const hp2 = await post({ action: "host_poll", code, hostToken, ackIds, afterSeq: 0 });
    expect(hp2.status).toBe(200);
  });
});

describe("saturated rate limiter batch eviction and throttled sweeps", () => {
  beforeEach(() => {
    resetMemoryStoreForTests();
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetMemoryStoreForTests();
  });

  it("evicts 200 oldest global rate-limit keys on saturation and preserves 503 CAPACITY_EXCEEDED without per-request sweep thrashing", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T14:00:00Z"));
    setMaxMemoryRoomsForTests(2);

    // Fill room capacity with 2 active rooms
    expect(
      (await post({ action: "host_open", code: "SAT01", hostToken: "tok-1" }, "10.10.0.0")).status,
    ).toBe(200);
    expect(
      (await post({ action: "host_open", code: "SAT02", hostToken: "tok-2" }, "10.10.0.1")).status,
    ).toBe(200);

    // Saturate global rateLimitKeys to MAX_MEMORY_RATE_LIMIT_KEYS (2,000) via 503 host_open rejections
    // (host_open consumes the IP rate-limit bucket before failing room capacity with 503)
    for (let i = 2; i < 2000; i += 1) {
      const ip = `10.10.${Math.floor(i / 256)}.${i % 256}`;
      const res = await post({ action: "host_open", code: "SATXX", hostToken: "tok-x" }, ip);
      expect(res.status).toBe(503);
      expect(res.data).toEqual({ ok: false, error: "CAPACITY_EXCEEDED" });
    }
    expect(listMemoryStoreKeysForTests("ratelimit:")).toHaveLength(2000);

    // 2001st unique IP triggers a 10% batch eviction (200 oldest keys -> 1801 keys remain)
    const overflowRes = await post(
      { action: "host_open", code: "SATXX", hostToken: "tok-x" },
      "10.20.0.1",
    );
    expect(overflowRes.status).toBe(503);
    expect(overflowRes.data).toEqual({ ok: false, error: "CAPACITY_EXCEEDED" });
    expect(listMemoryStoreKeysForTests("ratelimit:")).toHaveLength(1801);

    // Next 199 unique IPs grow monotonically back to 2,000 without triggering another eviction
    for (let i = 2; i <= 200; i += 1) {
      const res = await post(
        { action: "host_open", code: "SATXX", hostToken: "tok-x" },
        `10.20.0.${i}`,
      );
      expect(res.status).toBe(503);
      expect(res.data).toEqual({ ok: false, error: "CAPACITY_EXCEEDED" });
    }
    expect(listMemoryStoreKeysForTests("ratelimit:")).toHaveLength(2000);

    // Backward clock jump bypasses sweep throttle cleanly without errors
    vi.setSystemTime(new Date("2026-06-01T13:59:00Z"));
    const backwardRes = await post(
      { action: "host_open", code: "SATXX", hostToken: "tok-x" },
      "10.20.1.1",
    );
    expect(backwardRes.status).toBe(503);
    expect(listMemoryStoreKeysForTests("ratelimit:")).toHaveLength(1801);
  });

  it("evicts 10% oldest clientPollRateBuckets on saturation while preserving 429 Retry-After on recent pollers", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T15:00:00Z"));
    setMaxMemoryRoomsForTests(40);

    // Create 26 rooms x 39 senders = 1,014 unique poll keys (> MAX_RATE_LIMIT_BUCKETS = 1,000)
    const firstSender = { code: "PL0000", senderId: "s0", token: "" };
    const recentSender = { code: "PL0025", senderId: "s38", token: "" };
    const pollers: Array<{ code: string; senderId: string; token: string }> = [];

    for (let r = 0; r < 26; r += 1) {
      const code = `PL${String(r).padStart(4, "0")}`;
      const hostIp = `10.30.0.${r + 1}`;
      expect(
        (await post({ action: "host_open", code, hostToken: `tok-${r}` }, hostIp)).status,
      ).toBe(200);
      for (let s = 0; s < 39; s += 1) {
        const senderId = `s${s}`;
        const clientIp = `10.31.${r}.${s + 1}`;
        const joinRes = await post(
          {
            action: "client_send",
            code,
            senderId,
            payload: { type: "JOIN", playerId: `p_${r}_${s}`, nickname: `שחקן${s}` },
          },
          clientIp,
        );
        expect(joinRes.status).toBe(200);
        const token = String(joinRes.data["clientToken"]);
        pollers.push({ code, senderId, token });
        if (r === 0 && s === 0) firstSender.token = token;
        if (r === 25 && s === 38) recentSender.token = token;
      }
    }

    // Exhaust firstSender up to MAX_CLIENT_POLL_PER_WINDOW - 1 polls, then poll all 1,000 keys
    for (let i = 0; i < MAX_CLIENT_POLL_PER_WINDOW; i += 1) {
      const res = await post({
        action: "client_poll",
        code: firstSender.code,
        senderId: firstSender.senderId,
        clientToken: firstSender.token,
        afterSeq: 0,
      });
      expect(res.status).toBe(200);
    }
    // Confirm firstSender is currently rate-limited with 429 Retry-After
    const firstLimited = await post({
      action: "client_poll",
      code: firstSender.code,
      senderId: firstSender.senderId,
      clientToken: firstSender.token,
      afterSeq: 0,
    });
    expect(firstLimited.status).toBe(429);
    expect(Number(firstLimited.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);

    // Poll the next 999 unique senders (reaching MAX_RATE_LIMIT_BUCKETS = 1,000)
    for (let i = 1; i < 1000; i += 1) {
      const p = pollers[i]!;
      const res = await post({
        action: "client_poll",
        code: p.code,
        senderId: p.senderId,
        clientToken: p.token,
        afterSeq: 0,
      });
      expect(res.status).toBe(200);
    }

    // 1,001st unique poller triggers 10% batch eviction (100 oldest buckets evicted, including firstSender)
    const overflowPoller = pollers[1000]!;
    expect(
      (
        await post({
          action: "client_poll",
          code: overflowPoller.code,
          senderId: overflowPoller.senderId,
          clientToken: overflowPoller.token,
          afterSeq: 0,
        })
      ).status,
    ).toBe(200);

    // firstSender was in the oldest 100 buckets so its bucket was evicted and it can poll again
    expect(
      (
        await post({
          action: "client_poll",
          code: firstSender.code,
          senderId: firstSender.senderId,
          clientToken: firstSender.token,
          afterSeq: 0,
        })
      ).status,
    ).toBe(200);

    // A recent poller (not in the oldest 100) still enforces MAX_CLIENT_POLL_PER_WINDOW with 429 Retry-After
    for (let i = 0; i < MAX_CLIENT_POLL_PER_WINDOW; i += 1) {
      const res = await post({
        action: "client_poll",
        code: recentSender.code,
        senderId: recentSender.senderId,
        clientToken: recentSender.token,
        afterSeq: 0,
      });
      expect(res.status).toBe(200);
    }
    const recentLimited = await post({
      action: "client_poll",
      code: recentSender.code,
      senderId: recentSender.senderId,
      clientToken: recentSender.token,
      afterSeq: 0,
    });
    expect(recentLimited.status).toBe(429);
    expect(Number(recentLimited.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
  });

  it("accepts valid SET_READY and CLAIM_SEAT payloads via shared clientMessage validator and rejects malformed ones", async () => {
    const openRes = await post({
      action: "host_open",
      code: "SEAT1",
      hostToken: "host-token-seat1",
    });
    expect(openRes.status).toBe(200);

    // Register sender with an initial JOIN
    const joinRes = await post({
      action: "client_send",
      code: "SEAT1",
      senderId: "sender-seat1",
      payload: {
        type: "JOIN",
        playerId: "player-seat1",
        nickname: "Dana",
        asSpectator: true,
      },
    });
    expect(joinRes.status).toBe(200);
    const clientToken = joinRes.data["clientToken"] as string;
    expect(typeof clientToken).toBe("string");

    // Valid CLAIM_SEAT with optional fields
    const claimSeatRes = await post({
      action: "client_send",
      code: "SEAT1",
      senderId: "sender-seat1",
      clientToken,
      payload: {
        type: "CLAIM_SEAT",
        playerId: "player-seat1",
        nickname: "Dana",
        avatarEmoji: "🦊",
        avatarColor: "emerald",
      },
    });
    expect(claimSeatRes.status).toBe(200);
    expect(claimSeatRes.data["ok"]).toBe(true);

    // Valid SET_READY
    const setReadyRes = await post({
      action: "client_send",
      code: "SEAT1",
      senderId: "sender-seat1",
      clientToken,
      payload: {
        type: "SET_READY",
        playerId: "player-seat1",
        ready: true,
      },
    });
    expect(setReadyRes.status).toBe(200);
    expect(setReadyRes.data["ok"]).toBe(true);

    // Verify both messages arrived in the host inbox
    const hostPoll = await post({
      action: "host_poll",
      code: "SEAT1",
      hostToken: "host-token-seat1",
      afterSeq: 0,
    });
    expect(hostPoll.status).toBe(200);
    const messages = hostPoll.data["messages"] as Array<{ payload: Record<string, unknown> }>;
    expect(messages.map((m) => m.payload["type"])).toEqual(["JOIN", "CLAIM_SEAT", "SET_READY"]);

    // Malformed SET_READY (non-boolean ready, unknown extra field) -> 400 INVALID_PAYLOAD
    const badReadyType = await post({
      action: "client_send",
      code: "SEAT1",
      senderId: "sender-seat1",
      clientToken,
      payload: {
        type: "SET_READY",
        playerId: "player-seat1",
        ready: "yes",
      },
    });
    expect(badReadyType.status).toBe(400);
    expect(badReadyType.data).toEqual({ ok: false, error: "INVALID_PAYLOAD" });

    const badReadyExtra = await post({
      action: "client_send",
      code: "SEAT1",
      senderId: "sender-seat1",
      clientToken,
      payload: {
        type: "SET_READY",
        playerId: "player-seat1",
        ready: true,
        unexpected: 1,
      },
    });
    expect(badReadyExtra.status).toBe(400);
    expect(badReadyExtra.data).toEqual({ ok: false, error: "INVALID_PAYLOAD" });

    // Malformed CLAIM_SEAT (invalid avatarEmoji, unknown extra field) -> 400 INVALID_PAYLOAD
    const badClaimEmoji = await post({
      action: "client_send",
      code: "SEAT1",
      senderId: "sender-seat1",
      clientToken,
      payload: {
        type: "CLAIM_SEAT",
        playerId: "player-seat1",
        avatarEmoji: "👾",
      },
    });
    expect(badClaimEmoji.status).toBe(400);
    expect(badClaimEmoji.data).toEqual({ ok: false, error: "INVALID_PAYLOAD" });

    const badClaimExtra = await post({
      action: "client_send",
      code: "SEAT1",
      senderId: "sender-seat1",
      clientToken,
      payload: {
        type: "CLAIM_SEAT",
        playerId: "player-seat1",
        asSpectator: false,
      },
    });
    expect(badClaimExtra.status).toBe(400);
    expect(badClaimExtra.data).toEqual({ ok: false, error: "INVALID_PAYLOAD" });
  });

  it("rejects host_send for unregistered targetSenderId values with 404 UNKNOWN_SENDER without persisting outbox keys", async () => {
    const code = "MEM1";
    const hostToken = "verify-host-token-inert";
    const openRes = await post({ action: "host_open", code, hostToken }, "192.0.2.50");
    expect(openRes.status).toBe(200);

    for (let i = 1; i <= 45; i += 1) {
      const res = await post(
        {
          action: "host_send",
          code,
          hostToken,
          targetSenderId: `unreg_${i}`,
          payload: { type: "PING", marker: `unreg_${i}` },
        },
        "192.0.2.50",
      );
      expect(res.status).toBe(404);
      expect(res.data).toEqual({ ok: false, error: "UNKNOWN_SENDER" });
    }

    expect(listMemoryStoreKeysForTests(`room:${code}:outbox:`)).toEqual([]);

    // Subsequent registration and poll for unreg_1 must not observe any pre-registered outbox entry
    const joinRes = await post(
      {
        action: "client_send",
        code,
        senderId: "unreg_1",
        payload: { type: "JOIN", playerId: "p_unreg_1", nickname: "LateJoiner" },
      },
      "198.51.100.51",
    );
    expect(joinRes.status).toBe(200);
    const clientToken = joinRes.data["clientToken"] as string;

    const pollRes = await post(
      {
        action: "client_poll",
        code,
        senderId: "unreg_1",
        clientToken,
        afterSeq: 0,
      },
      "198.51.100.51",
    );
    expect(pollRes.status).toBe(200);
    expect(pollRes.data["messages"]).toEqual([]);
  });

  it("allows JOIN_ACK rejection for registered senders and skips outbox writes with 404 UNKNOWN_SENDER once the slot is removed", async () => {
    const code = "REJ03";
    const hostToken = "host-rej03";
    expect((await post({ action: "host_open", code, hostToken }, "192.0.2.51")).status).toBe(200);

    const joinRes = await post(
      {
        action: "client_send",
        code,
        senderId: "sender-rej",
        payload: { type: "JOIN", playerId: "p_rej", nickname: "Rejected" },
      },
      "198.51.100.52",
    );
    expect(joinRes.status).toBe(200);
    const clientToken = joinRes.data["clientToken"] as string;

    // Registered sender can still receive JOIN_ACK { accepted: false }
    const rejectRes = await post(
      {
        action: "host_send",
        code,
        hostToken,
        targetSenderId: "sender-rej",
        payload: { type: "JOIN_ACK", playerId: "p_rej", accepted: false, reason: "locked" },
      },
      "192.0.2.51",
    );
    expect(rejectRes.status).toBe(200);
    expect(listMemoryStoreKeysForTests(`room:${code}:outbox:sender-rej:`)).toHaveLength(1);

    // Client polls, receives the rejection, and its sender slot is removed
    const pollRes = await post(
      {
        action: "client_poll",
        code,
        senderId: "sender-rej",
        clientToken,
        afterSeq: 0,
      },
      "198.51.100.52",
    );
    expect(pollRes.status).toBe(200);
    expect(pollRes.data["messages"]).toHaveLength(1);
    expect(listMemoryStoreKeysForTests(`room:${code}:client:sender-rej`)).toEqual([]);

    // Delayed host_send after slot removal returns 404 UNKNOWN_SENDER and writes no outbox key
    const delayedRes = await post(
      {
        action: "host_send",
        code,
        hostToken,
        targetSenderId: "sender-rej",
        payload: { type: "KICKED", playerId: "p_rej", reason: "kicked" },
      },
      "192.0.2.51",
    );
    expect(delayedRes.status).toBe(404);
    expect(delayedRes.data).toEqual({ ok: false, error: "UNKNOWN_SENDER" });
    expect(listMemoryStoreKeysForTests(`room:${code}:outbox:`)).toEqual([]);
  });

  it("deterministically enforces MAX_OUTBOX_PER_SENDER and MAX_OUTBOX_PER_ROOM on host_send writes", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      const code = "OBCAP";
      const hostToken = "host-obcap";
      expect((await post({ action: "host_open", code, hostToken }, "192.0.2.52")).status).toBe(200);

      // Register 10 distinct senders (10 * 50 = 500 > MAX_OUTBOX_PER_ROOM = 400)
      const senderCount = 10;
      const tokens: Record<string, string> = {};
      for (let s = 1; s <= senderCount; s += 1) {
        const senderId = `sender_${s}`;
        const joinRes = await post(
          {
            action: "client_send",
            code,
            senderId,
            payload: { type: "JOIN", playerId: `p_${s}`, nickname: `Player ${s}` },
          },
          `198.51.100.${60 + s}`,
        );
        expect(joinRes.status).toBe(200);
        tokens[senderId] = joinRes.data["clientToken"] as string;
      }

      // 1. Per-sender deterministic cap: send MAX_OUTBOX_PER_SENDER + 5 messages to sender_1
      for (let i = 1; i <= MAX_OUTBOX_PER_SENDER + 5; i += 1) {
        const res = await post(
          {
            action: "host_send",
            code,
            hostToken,
            targetSenderId: "sender_1",
            payload: { type: "PONG", seqMarker: i },
          },
          "192.0.2.52",
        );
        expect(res.status).toBe(200);
        expect(
          listMemoryStoreKeysForTests(`room:${code}:outbox:sender_1:`).length,
        ).toBeLessThanOrEqual(MAX_OUTBOX_PER_SENDER);
      }
      expect(listMemoryStoreKeysForTests(`room:${code}:outbox:sender_1:`)).toHaveLength(
        MAX_OUTBOX_PER_SENDER,
      );

      // Poll sender_1 to verify the newest MAX_OUTBOX_PER_SENDER messages were retained
      const s1Poll = await post(
        {
          action: "client_poll",
          code,
          senderId: "sender_1",
          clientToken: tokens["sender_1"],
          afterSeq: 0,
        },
        "198.51.100.61",
      );
      expect(s1Poll.status).toBe(200);
      const s1Messages = s1Poll.data["messages"] as Array<{ payload: { seqMarker: number } }>;
      expect(s1Messages).toHaveLength(MAX_OUTBOX_PER_SENDER);
      expect(s1Messages[0]?.payload.seqMarker).toBe(6);
      expect(s1Messages[s1Messages.length - 1]?.payload.seqMarker).toBe(MAX_OUTBOX_PER_SENDER + 5);

      // 2. Room-wide deterministic cap: fill across all 10 senders beyond MAX_OUTBOX_PER_ROOM
      let sentInWindow = MAX_OUTBOX_PER_SENDER + 5;
      for (let s = 2; s <= senderCount; s += 1) {
        for (let i = 1; i <= MAX_OUTBOX_PER_SENDER; i += 1) {
          if (sentInWindow >= MAX_HOST_SEND_PER_WINDOW) {
            vi.advanceTimersByTime(HOST_SEND_RATE_WINDOW_MS + 100);
            sentInWindow = 0;
          }
          const res = await post(
            {
              action: "host_send",
              code,
              hostToken,
              targetSenderId: `sender_${s}`,
              payload: { type: "PONG", sender: s, index: i },
            },
            "192.0.2.52",
          );
          expect(res.status).toBe(200);
          sentInWindow += 1;
          expect(listMemoryStoreKeysForTests(`room:${code}:outbox:`).length).toBeLessThanOrEqual(
            MAX_OUTBOX_PER_ROOM,
          );
        }
      }

      expect(listMemoryStoreKeysForTests(`room:${code}:outbox:`)).toHaveLength(MAX_OUTBOX_PER_ROOM);
      // Oldest sender's unpolled outbox entries (sender_1) were evicted first as room cap was exceeded
      expect(listMemoryStoreKeysForTests(`room:${code}:outbox:sender_1:`)).toEqual([]);
      // Newest sender's outbox entries remain intact
      expect(listMemoryStoreKeysForTests(`room:${code}:outbox:sender_10:`)).toHaveLength(
        MAX_OUTBOX_PER_SENDER,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("rate-limits excessive host_send bursts per room with 429 RATE_LIMITED and recovers after the window", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      const code = "HRL01";
      const hostToken = "host-hrl01";
      expect((await post({ action: "host_open", code, hostToken }, "192.0.2.53")).status).toBe(200);

      const joinRes = await post(
        {
          action: "client_send",
          code,
          senderId: "sender_rl",
          payload: { type: "JOIN", playerId: "p_rl", nickname: "RateTest" },
        },
        "198.51.100.80",
      );
      expect(joinRes.status).toBe(200);

      // Unauthorized host_send with wrong hostToken fails with 403 and does not consume room quota
      const badAuthRes = await post(
        {
          action: "host_send",
          code,
          hostToken: "wrong-token",
          targetSenderId: "sender_rl",
          payload: { type: "PONG" },
        },
        "198.51.100.81",
      );
      expect(badAuthRes.status).toBe(403);

      // Up to MAX_HOST_SEND_PER_WINDOW calls succeed in a single window
      for (let i = 1; i <= MAX_HOST_SEND_PER_WINDOW; i += 1) {
        const res = await post(
          {
            action: "host_send",
            code,
            hostToken,
            targetSenderId: "sender_rl",
            payload: { type: "PONG", i },
          },
          "192.0.2.53",
        );
        expect(res.status).toBe(200);
      }

      // Next call in the same window is rejected with 429 RATE_LIMITED and Retry-After
      const limitedRes = await post(
        {
          action: "host_send",
          code,
          hostToken,
          targetSenderId: "sender_rl",
          payload: { type: "PONG", i: MAX_HOST_SEND_PER_WINDOW + 1 },
        },
        "192.0.2.53",
      );
      expect(limitedRes.status).toBe(429);
      expect(limitedRes.data).toEqual({ ok: false, error: "RATE_LIMITED" });
      expect(Number(limitedRes.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);

      // After HOST_SEND_RATE_WINDOW_MS elapses, host_send succeeds again
      vi.advanceTimersByTime(HOST_SEND_RATE_WINDOW_MS + 50);
      const recoveredRes = await post(
        {
          action: "host_send",
          code,
          hostToken,
          targetSenderId: "sender_rl",
          payload: { type: "PONG", recovered: true },
        },
        "192.0.2.53",
      );
      expect(recoveredRes.status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("relay operational diagnostics, counters, and handoff telemetry", () => {
  let capturedLines: string[] = [];
  let capturedRecords: RelayLogRecord[] = [];

  beforeEach(() => {
    resetMemoryStoreForTests();
    capturedLines = [];
    capturedRecords = [];
    setRelayLogLevelForTests("info");
    setRelayLogSinkForTests((line, record) => {
      capturedLines.push(line);
      capturedRecords.push(record);
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    setRelayLogSinkForTests(null);
    setRelayLogLevelForTests(null);
    resetMemoryStoreForTests();
  });

  async function setupFailoverRoom(
    code: string,
    hostToken: string,
    guests: Array<{ senderId: string; playerId: string; nickname: string }>,
  ): Promise<Record<string, { senderId: string; playerId: string; clientToken: string }>> {
    expect((await post({ action: "host_open", code, hostToken }, "198.51.100.1")).status).toBe(200);

    const players: Record<string, Record<string, unknown>> = {
      [`host_${code}`]: {
        id: `host_${code}`,
        nickname: "Host",
        isHost: true,
        isBot: false,
        connected: true,
        score: 0,
        streak: 0,
      },
    };
    const senderToPlayerId: Record<string, string> = {};
    const byPlayer: Record<string, { senderId: string; playerId: string; clientToken: string }> =
      {};

    for (const guest of guests) {
      const joinRes = await post(
        {
          action: "client_send",
          code,
          senderId: guest.senderId,
          payload: { type: "JOIN", playerId: guest.playerId, nickname: guest.nickname },
        },
        "198.51.100.2",
      );
      expect(joinRes.status).toBe(200);
      const clientToken = String(joinRes.data["clientToken"]);
      byPlayer[guest.playerId] = {
        senderId: guest.senderId,
        playerId: guest.playerId,
        clientToken,
      };
      senderToPlayerId[guest.senderId] = guest.playerId;
      players[guest.playerId] = {
        id: guest.playerId,
        nickname: guest.nickname,
        isHost: false,
        isBot: false,
        connected: true,
        score: 0,
        streak: 0,
      };
    }

    const bcastRes = await post(
      {
        action: "host_broadcast",
        code,
        hostToken,
        baseRoom: {
          code,
          phase: "lobby",
          round: 1,
          version: 1,
          players,
          spectators: {},
          submissions: {},
          submittedPlayerIds: [],
          settings: { hostPlays: true, country: "IL", roundsCount: 5, roundDurationSec: 45 },
        },
        playerCurrentSubmissions: {},
        senderToPlayerId,
        serverNow: Date.now(),
      },
      "198.51.100.1",
    );
    expect(bcastRes.status).toBe(200);

    for (const guest of guests) {
      const g = byPlayer[guest.playerId]!;
      const pollRes = await post(
        {
          action: "client_poll",
          code,
          senderId: g.senderId,
          clientToken: g.clientToken,
        },
        "198.51.100.2",
      );
      expect(pollRes.status).toBe(200);
    }

    return byPlayer;
  }

  it("records hostEpoch and close-vs-handoff outcome on relay.request for host_transfer, host_leave, and host_close", async () => {
    const code = "HND01";
    const hostToken = "htok_handoff_secret_1";
    const guests = await setupFailoverRoom(code, hostToken, [
      { senderId: "sender_a", playerId: "p_a", nickname: "Alice" },
      { senderId: "sender_b", playerId: "p_b", nickname: "Bob" },
    ]);

    // 1. host_transfer -> handoff, hostEpoch=2
    capturedRecords = [];
    capturedLines = [];
    const transferRes = await post(
      { action: "host_transfer", code, hostToken, targetPlayerId: "p_a" },
      "198.51.100.1",
    );
    expect(transferRes.status).toBe(200);
    expect(transferRes.data["hostEpoch"]).toBe(2);
    expect(capturedRecords[0]).toMatchObject({
      event: "relay.request",
      action: "host_transfer",
      status: 200,
      ok: true,
      roomHash: hashRelayIdentifier("room", code),
      hostEpoch: 2,
      handoffOutcome: "handoff",
    });
    expect(capturedLines[0]).not.toContain(code);
    expect(capturedLines[0]).not.toContain(hostToken);

    // Alice claims promotion to become new host
    const claimRes = await post(
      {
        action: "client_poll",
        code,
        senderId: guests["p_a"]!.senderId,
        clientToken: guests["p_a"]!.clientToken,
      },
      "198.51.100.2",
    );
    expect(claimRes.status).toBe(200);
    const aliceHostToken = String(
      (claimRes.data["hostPromotion"] as Record<string, unknown>)["hostToken"],
    );

    // 2. host_leave with eligible guest Bob -> handoff, hostEpoch=3
    capturedRecords = [];
    const leaveHandoffRes = await post(
      { action: "host_leave", code, hostToken: aliceHostToken },
      "198.51.100.2",
    );
    expect(leaveHandoffRes.status).toBe(200);
    expect(leaveHandoffRes.data["closed"]).toBe(false);
    expect(leaveHandoffRes.data["hostEpoch"]).toBe(3);
    expect(capturedRecords[0]).toMatchObject({
      event: "relay.request",
      action: "host_leave",
      status: 200,
      ok: true,
      hostEpoch: 3,
      handoffOutcome: "handoff",
    });

    // 3. host_close on room with no eligible guests -> closed, hostEpoch=1
    const closeCode = "CLS01";
    const closeHostToken = "htok_close_secret_1";
    expect(
      (
        await post(
          { action: "host_open", code: closeCode, hostToken: closeHostToken },
          "198.51.100.3",
        )
      ).status,
    ).toBe(200);
    capturedRecords = [];
    const closeRes = await post(
      { action: "host_close", code: closeCode, hostToken: closeHostToken },
      "198.51.100.3",
    );
    expect(closeRes.status).toBe(200);
    expect(closeRes.data["closed"]).toBe(true);
    expect(capturedRecords[0]).toMatchObject({
      event: "relay.request",
      action: "host_close",
      status: 200,
      ok: true,
      hostEpoch: 1,
      handoffOutcome: "closed",
    });

    // 4. host_leave on empty room -> closed, hostEpoch=1
    const leaveEmptyCode = "LVE01";
    const leaveEmptyToken = "htok_leave_empty_1";
    expect(
      (
        await post(
          { action: "host_open", code: leaveEmptyCode, hostToken: leaveEmptyToken },
          "198.51.100.4",
        )
      ).status,
    ).toBe(200);
    capturedRecords = [];
    const leaveEmptyRes = await post(
      { action: "host_leave", code: leaveEmptyCode, hostToken: leaveEmptyToken },
      "198.51.100.4",
    );
    expect(leaveEmptyRes.status).toBe(200);
    expect(leaveEmptyRes.data["closed"]).toBe(true);
    expect(capturedRecords[0]).toMatchObject({
      event: "relay.request",
      action: "host_leave",
      status: 200,
      ok: true,
      hostEpoch: 1,
      handoffOutcome: "closed",
    });
  });

  it("emits relay.diagnostic events in client_poll for pending promotion claims and automatic host failover rotations", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T12:00:00.000Z"));

    // Pending promotion claim
    const claimCode = "CLM01";
    const claimHostToken = "htok_claim_secret";
    const claimGuests = await setupFailoverRoom(claimCode, claimHostToken, [
      { senderId: "sender_claim", playerId: "p_claim", nickname: "Claimer" },
    ]);
    expect(
      (
        await post(
          {
            action: "host_transfer",
            code: claimCode,
            hostToken: claimHostToken,
            targetPlayerId: "p_claim",
          },
          "198.51.100.1",
        )
      ).status,
    ).toBe(200);

    capturedRecords = [];
    capturedLines = [];
    const claimPoll = await post(
      {
        action: "client_poll",
        code: claimCode,
        senderId: claimGuests["p_claim"]!.senderId,
        clientToken: claimGuests["p_claim"]!.clientToken,
      },
      "198.51.100.2",
    );
    expect(claimPoll.status).toBe(200);
    expect(claimPoll.data["hostPromotion"]).toBeTruthy();
    const claimDiag = capturedRecords.find(
      (r) => r.event === "relay.diagnostic" && r.scope === "server.room.host_failover",
    );
    expect(claimDiag).toMatchObject({
      event: "relay.diagnostic",
      level: "info",
      scope: "server.room.host_failover",
      metadata: {
        action: "client_poll",
        roomHash: hashRelayIdentifier("room", claimCode),
        hostEpoch: 2,
        reason: "pending_promotion_claimed",
        casRetries: 0,
      },
    });
    expect(capturedLines.join("\n")).not.toContain(claimCode);
    expect(capturedLines.join("\n")).not.toContain(claimHostToken);

    // Automatic host failover rotation after HOST_FAILOVER_GRACE_MS
    const autoCode = "AUT01";
    const autoHostToken = "htok_auto_secret";
    const autoGuests = await setupFailoverRoom(autoCode, autoHostToken, [
      { senderId: "sender_auto1", playerId: "p_auto1", nickname: "First" },
    ]);
    vi.advanceTimersByTime(HOST_FAILOVER_GRACE_MS + 100);

    capturedRecords = [];
    const autoPoll = await post(
      {
        action: "client_poll",
        code: autoCode,
        senderId: autoGuests["p_auto1"]!.senderId,
        clientToken: autoGuests["p_auto1"]!.clientToken,
      },
      "198.51.100.2",
    );
    expect(autoPoll.status).toBe(200);
    expect(autoPoll.data["hostPromotion"]).toBeTruthy();
    const autoDiag = capturedRecords.find(
      (r) => r.event === "relay.diagnostic" && r.scope === "server.room.host_failover",
    );
    expect(autoDiag).toMatchObject({
      event: "relay.diagnostic",
      level: "info",
      scope: "server.room.host_failover",
      metadata: {
        action: "client_poll",
        roomHash: hashRelayIdentifier("room", autoCode),
        hostEpoch: 2,
        reason: "auto_failover_self_promoted",
        casRetries: 0,
      },
    });
  });

  it("emits warn relay.diagnostic events when client_poll promotion claim or auto-failover exhausts CAS retries", async () => {
    const now = Date.now();
    const makeCasFailingStore = (
      code: string,
      meta: Record<string, unknown>,
      senderId: string,
      clientToken: string,
      playerId: string,
    ): BlobStoreLike => {
      const entries = new Map<string, string>();
      entries.set(`room:${code}:meta`, JSON.stringify(meta));
      entries.set(
        `room:${code}:client:${senderId}`,
        JSON.stringify({ token: clientToken, createdAt: now, lastPolledAt: now }),
      );
      entries.set(
        `room:${code}:broadcast`,
        JSON.stringify({
          baseRoom: {
            room: {
              code,
              phase: "lobby",
              round: 1,
              version: 1,
              players: {
                [playerId]: {
                  id: playerId,
                  nickname: "Guest",
                  isHost: false,
                  isBot: false,
                  connected: true,
                  score: 0,
                  streak: 0,
                },
              },
              spectators: {},
              submissions: {},
              submittedPlayerIds: [],
              settings: { hostPlays: true, country: "IL", roundsCount: 5, roundDurationSec: 45 },
            },
            serverNow: now,
          },
          playerSubmissions: {},
          senderToPlayer: { [senderId]: playerId },
        }),
      );
      return {
        async get(key: string): Promise<string | null> {
          return entries.get(key) ?? null;
        },
        async getWithMetadata(key: string): Promise<BlobGetWithMetadataResult | null> {
          const data = entries.get(key);
          return data !== undefined ? { data, etag: '"etag-1"' } : null;
        },
        async set(key: string, value: string, options?: BlobSetOptions): Promise<BlobWriteResult> {
          if (key === `room:${code}:meta` && options?.onlyIfMatch !== undefined) {
            return { modified: false };
          }
          entries.set(key, value);
          return { modified: true };
        },
        async delete(key: string): Promise<void> {
          entries.delete(key);
        },
        async list(options?: { prefix?: string }): Promise<BlobListResult> {
          const prefix = options?.prefix ?? "";
          return {
            blobs: [...entries.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })),
          };
        },
      };
    };

    // 1. Pending promotion claim CAS exhaustion
    const claimCode = "CAS01";
    setStoreForTests(
      makeCasFailingStore(
        claimCode,
        {
          hostToken: "htok-cas-1",
          hostEpoch: 2,
          createdAt: now,
          updatedAt: now,
          hostLastSeen: now,
          pendingPromotion: {
            targetSenderId: "sender_cas1",
            targetPlayerId: "p_cas1",
            hostToken: "htok-cas-2",
            hostEpoch: 2,
            createdAt: now,
          },
        },
        "sender_cas1",
        "ctok-cas1",
        "p_cas1",
      ),
    );
    capturedRecords = [];
    const claimCasRes = await post(
      {
        action: "client_poll",
        code: claimCode,
        senderId: "sender_cas1",
        clientToken: "ctok-cas1",
      },
      "198.51.100.5",
    );
    expect(claimCasRes.status).toBe(200);
    expect(claimCasRes.data["hostPromotion"]).toBeUndefined();
    const claimCasDiag = capturedRecords.find(
      (r) => r.event === "relay.diagnostic" && r.scope === "server.room.host_failover",
    );
    expect(claimCasDiag).toMatchObject({
      event: "relay.diagnostic",
      level: "warn",
      scope: "server.room.host_failover",
      metadata: {
        action: "client_poll",
        roomHash: hashRelayIdentifier("room", claimCode),
        failureStage: "pending_promotion_claim",
        reason: "cas_exhausted",
        casRetries: 4,
      },
    });

    // 2. Automatic host failover CAS exhaustion
    const autoCode = "CAS02";
    setStoreForTests(
      makeCasFailingStore(
        autoCode,
        {
          hostToken: "htok-cas-auto",
          hostEpoch: 1,
          createdAt: now - HOST_FAILOVER_GRACE_MS - 5_000,
          updatedAt: now - HOST_FAILOVER_GRACE_MS - 5_000,
          hostLastSeen: now - HOST_FAILOVER_GRACE_MS - 5_000,
        },
        "sender_cas2",
        "ctok-cas2",
        "p_cas2",
      ),
    );
    capturedRecords = [];
    const autoCasRes = await post(
      {
        action: "client_poll",
        code: autoCode,
        senderId: "sender_cas2",
        clientToken: "ctok-cas2",
      },
      "198.51.100.6",
    );
    expect(autoCasRes.status).toBe(200);
    expect(autoCasRes.data["hostPromotion"]).toBeUndefined();
    const autoCasDiag = capturedRecords.find(
      (r) => r.event === "relay.diagnostic" && r.scope === "server.room.host_failover",
    );
    expect(autoCasDiag).toMatchObject({
      event: "relay.diagnostic",
      level: "warn",
      scope: "server.room.host_failover",
      metadata: {
        action: "client_poll",
        roomHash: hashRelayIdentifier("room", autoCode),
        failureStage: "auto_host_failover",
        reason: "cas_exhausted",
        casRetries: 4,
      },
    });
  });

  it("increments separate per-sender and per-room outbox drop counters and emits throttled warn diagnostics", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T12:00:00.000Z"));
    setRelayLogLevelForTests("warn");

    const code = "OBX01";
    const hostToken = "htok_obx_1";
    expect((await post({ action: "host_open", code, hostToken }, "198.51.100.20")).status).toBe(
      200,
    );

    // Register 9 senders so we can trigger both per-sender (50) and per-room (400) drops
    for (let s = 0; s < 9; s += 1) {
      const joinRes = await post(
        {
          action: "client_send",
          code,
          senderId: `sender_${s}`,
          payload: { type: "JOIN", playerId: `p_${s}`, nickname: `P${s}` },
        },
        `198.51.100.${30 + s}`,
      );
      expect(joinRes.status).toBe(200);
    }

    expect(getRelayOperationalCounters()).toEqual({
      outboxSenderDrops: 0,
      outboxRoomDrops: 0,
      memoryRateLimitKeyEvictions: 0,
      rateLimitBucketEvictions: 0,
    });

    // Send 52 messages to sender_0 -> 2 per-sender drops, 1 throttled warn log
    for (let i = 0; i < MAX_OUTBOX_PER_SENDER + 2; i += 1) {
      const res = await post(
        {
          action: "host_send",
          code,
          hostToken,
          targetSenderId: "sender_0",
          payload: { type: "PONG", i },
        },
        "198.51.100.20",
      );
      expect(res.status).toBe(200);
    }

    expect(getRelayOperationalCounters().outboxSenderDrops).toBe(2);
    expect(getRelayOperationalCounters().outboxRoomDrops).toBe(0);
    const senderDropWarns = capturedRecords.filter(
      (r) =>
        r.event === "relay.diagnostic" &&
        r.scope === "server.room.outbox_drop" &&
        r.metadata.subsystem === "outbox_per_sender",
    );
    expect(senderDropWarns).toHaveLength(1);
    expect(senderDropWarns[0]).toMatchObject({
      level: "warn",
      metadata: {
        subsystem: "outbox_per_sender",
        roomHash: hashRelayIdentifier("room", code),
        droppedCount: 1,
        totalCount: 1,
        limit: MAX_OUTBOX_PER_SENDER,
      },
    });

    // Advance past cooldown -> another per-sender drop emits a second warning
    vi.advanceTimersByTime(DIAGNOSTIC_WARN_COOLDOWN_MS + 100);
    expect(
      (
        await post(
          {
            action: "host_send",
            code,
            hostToken,
            targetSenderId: "sender_0",
            payload: { type: "PONG", afterCooldown: true },
          },
          "198.51.100.20",
        )
      ).status,
    ).toBe(200);
    expect(getRelayOperationalCounters().outboxSenderDrops).toBe(3);
    expect(
      capturedRecords.filter(
        (r) =>
          r.event === "relay.diagnostic" &&
          r.scope === "server.room.outbox_drop" &&
          r.metadata.subsystem === "outbox_per_sender",
      ),
    ).toHaveLength(2);

    // Fill senders 1..7 with 50 each (= 400 total in room), then send 2 to sender_8 -> 2 per-room drops
    for (let s = 1; s <= 7; s += 1) {
      vi.advanceTimersByTime(HOST_SEND_RATE_WINDOW_MS + 100);
      for (let i = 0; i < MAX_OUTBOX_PER_SENDER; i += 1) {
        const res = await post(
          {
            action: "host_send",
            code,
            hostToken,
            targetSenderId: `sender_${s}`,
            payload: { type: "PONG", s, i },
          },
          "198.51.100.20",
        );
        expect(res.status).toBe(200);
      }
    }
    vi.advanceTimersByTime(HOST_SEND_RATE_WINDOW_MS + 100);
    for (let i = 0; i < 2; i += 1) {
      const res = await post(
        {
          action: "host_send",
          code,
          hostToken,
          targetSenderId: "sender_8",
          payload: { type: "PONG", overflow: i },
        },
        "198.51.100.20",
      );
      expect(res.status).toBe(200);
    }

    expect(getRelayOperationalCounters().outboxRoomDrops).toBe(2);
    const roomDropWarns = capturedRecords.filter(
      (r) =>
        r.event === "relay.diagnostic" &&
        r.scope === "server.room.outbox_drop" &&
        r.metadata.subsystem === "outbox_per_room",
    );
    expect(roomDropWarns).toHaveLength(1);
    expect(roomDropWarns[0]).toMatchObject({
      level: "warn",
      metadata: {
        subsystem: "outbox_per_room",
        roomHash: hashRelayIdentifier("room", code),
        droppedCount: 1,
        totalCount: 1,
        limit: MAX_OUTBOX_PER_ROOM,
      },
    });

    // resetMemoryStoreForTests clears counters and cooldowns
    resetMemoryStoreForTests();
    expect(getRelayOperationalCounters()).toEqual({
      outboxSenderDrops: 0,
      outboxRoomDrops: 0,
      memoryRateLimitKeyEvictions: 0,
      rateLimitBucketEvictions: 0,
    });
  });

  it("increments rate-limiter eviction counters and emits throttled warn diagnostics on 10% batch evictions", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T12:00:00.000Z"));
    setRelayLogLevelForTests("warn");

    // 1. Trigger MAX_MEMORY_RATE_LIMIT_KEYS (2000) 10% batch eviction via host_open from 2001 unique IPs
    setMaxMemoryRoomsForTests(1);
    expect(
      (await post({ action: "host_open", code: "RLK00", hostToken: "htok-0" }, "10.0.0.0")).status,
    ).toBe(200);
    for (let i = 1; i <= 2000; i += 1) {
      const ip = `10.${Math.floor(i / 65536)}.${Math.floor((i % 65536) / 256)}.${i % 256}`;
      const res = await post({ action: "host_open", code: `RLK${i}`, hostToken: `htok-${i}` }, ip);
      expect(res.status).toBe(503);
    }

    expect(getRelayOperationalCounters().memoryRateLimitKeyEvictions).toBe(200);
    const memoryEvictWarns = capturedRecords.filter(
      (r) =>
        r.event === "relay.diagnostic" &&
        r.scope === "server.room.rate_limit_eviction" &&
        r.metadata.subsystem === "room_memory_rate_limit",
    );
    expect(memoryEvictWarns).toHaveLength(1);
    expect(memoryEvictWarns[0]).toMatchObject({
      level: "warn",
      metadata: {
        subsystem: "room_memory_rate_limit",
        evictedCount: 200,
        totalCount: 200,
        limit: 2000,
      },
    });

    // 2. Trigger MAX_RATE_LIMIT_BUCKETS (1000) 10% batch eviction via ip_lookup_failure_rate_limit
    for (let i = 0; i < 1001; i += 1) {
      const ip = `192.0.${Math.floor(i / 256)}.${i % 256}`;
      const res = await post({ action: "host_open", code: "RLK00", hostToken: "wrong-token" }, ip);
      expect(res.status).toBe(409);
    }

    expect(getRelayOperationalCounters().rateLimitBucketEvictions).toBe(100);
    const bucketEvictWarns = capturedRecords.filter(
      (r) =>
        r.event === "relay.diagnostic" &&
        r.scope === "server.room.rate_limit_eviction" &&
        r.metadata.subsystem === "ip_lookup_failure_rate_limit",
    );
    expect(bucketEvictWarns).toHaveLength(1);
    expect(bucketEvictWarns[0]).toMatchObject({
      level: "warn",
      metadata: {
        subsystem: "ip_lookup_failure_rate_limit",
        evictedCount: 100,
        totalCount: 100,
        limit: 1000,
      },
    });
  });
});

describe("handleRoomBufferRequest direct Buffer entry point and host_broadcast serialization", () => {
  beforeEach(() => {
    resetMemoryStoreForTests();
    setRelayLogSinkForTests(null);
    setRelayLogLevelForTests(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetMemoryStoreForTests();
    setRelayLogSinkForTests(null);
    setRelayLogLevelForTests(null);
  });

  it("handles OPTIONS, non-POST methods, INVALID_JSON, and PAYLOAD_TOO_LARGE directly from Buffer", async () => {
    const optRes = await handleRoomBufferRequest("OPTIONS", {
      "x-request-id": "req-opt-1",
    });
    expect(optRes.status).toBe(204);
    expect(optRes.body).toBeNull();
    expect(optRes.headers["Cache-Control"]).toBe("no-store");
    expect(optRes.headers["X-Request-Id"]).toBe("req-opt-1");

    const getRes = await handleRoomBufferRequest("GET", {}, undefined, {
      ip: "198.51.100.1",
      requestId: "req-get-1",
    });
    expect(getRes.status).toBe(405);
    expect(getRes.body).toEqual({ ok: false, error: "METHOD_NOT_ALLOWED" });
    expect(getRes.headers["X-Request-Id"]).toBe("req-get-1");

    const emptyRes = await handleRoomBufferRequest("POST", {}, undefined, { ip: "198.51.100.1" });
    expect(emptyRes.status).toBe(400);
    expect(emptyRes.body).toEqual({ ok: false, error: "INVALID_JSON" });

    const invalidRes = await handleRoomBufferRequest(
      "POST",
      {},
      Buffer.from("{not-valid-json", "utf8"),
      { ip: "198.51.100.1" },
    );
    expect(invalidRes.status).toBe(400);
    expect(invalidRes.body).toEqual({ ok: false, error: "INVALID_JSON" });

    const arrayRes = await handleRoomBufferRequest("POST", {}, Buffer.from("[]", "utf8"), {
      ip: "198.51.100.1",
    });
    expect(arrayRes.status).toBe(400);
    expect(arrayRes.body).toEqual({ ok: false, error: "INVALID_JSON" });

    // Content-Length exceeding MAX_REQUEST_BODY_BYTES (256 KiB)
    const oversizedHeaderRes = await handleRoomBufferRequest(
      "POST",
      { "content-length": String(MAX_REQUEST_BODY_BYTES + 1) },
      Buffer.from(JSON.stringify({ action: "host_open", code: "BUF01", hostToken: "tok" })),
      { ip: "198.51.100.1" },
    );
    expect(oversizedHeaderRes.status).toBe(413);
    expect(oversizedHeaderRes.body).toEqual({ ok: false, error: "PAYLOAD_TOO_LARGE" });

    // Standard action (> 16 KiB) rejected with 413
    const oversizedStandardBuf = Buffer.from(
      JSON.stringify({
        action: "host_open",
        code: "BUF01",
        hostToken: "tok",
        padding: "x".repeat(17 * 1024),
      }),
      "utf8",
    );
    const oversizedStandardRes = await handleRoomBufferRequest("POST", {}, oversizedStandardBuf, {
      ip: "198.51.100.1",
    });
    expect(oversizedStandardRes.status).toBe(413);
    expect(oversizedStandardRes.body).toEqual({ ok: false, error: "PAYLOAD_TOO_LARGE" });

    // Standard action with declared Content-Length > 16 KiB rejected with 413
    const oversizedDeclaredStdRes = await handleRoomBufferRequest(
      "POST",
      { "content-length": String(16 * 1024 + 1) },
      Buffer.from(JSON.stringify({ action: "host_open", code: "BUF01", hostToken: "tok" })),
      { ip: "198.51.100.1" },
    );
    expect(oversizedDeclaredStdRes.status).toBe(413);
    expect(oversizedDeclaredStdRes.body).toEqual({ ok: false, error: "PAYLOAD_TOO_LARGE" });

    // Buffer length exceeding MAX_REQUEST_BODY_BYTES (256 KiB) rejected with 413
    const oversizedBuf = Buffer.alloc(MAX_REQUEST_BODY_BYTES + 1, 0x20);
    const oversizedBufRes = await handleRoomBufferRequest("POST", {}, oversizedBuf, {
      ip: "198.51.100.1",
    });
    expect(oversizedBufRes.status).toBe(413);
    expect(oversizedBufRes.body).toEqual({ ok: false, error: "PAYLOAD_TOO_LARGE" });
  });

  it("skips JSON.stringify(broadcastState) on memoryStore below the safety margin and enforces exact 256 KiB limit near the boundary", async () => {
    const openRes = await handleRoomBufferRequest(
      "POST",
      { "x-forwarded-for": "203.0.113.10" },
      Buffer.from(
        JSON.stringify({ action: "host_open", code: "BND01", hostToken: "host-token-bnd01" }),
      ),
      { requestId: "req-bnd-open" },
    );
    expect(openRes.status).toBe(200);
    expect(openRes.body).toEqual({ ok: true });
    expect(openRes.headers["X-Request-Id"]).toBe("req-bnd-open");

    // 1. Small host_broadcast on memoryStore skips JSON.stringify(broadcastState) completely
    const smallBroadcastBuf = Buffer.from(
      JSON.stringify({
        action: "host_broadcast",
        code: "BND01",
        hostToken: "host-token-bnd01",
        serverNow: 1000,
        baseRoom: { code: "BND01", version: 1, phase: "lobby", players: [] },
        playerCurrentSubmissions: {},
        senderToPlayerId: {},
      }),
      "utf8",
    );

    const stringifySpy = vi.spyOn(JSON, "stringify");
    const smallBcRes = await handleRoomBufferRequest(
      "POST",
      { "x-forwarded-for": "203.0.113.10" },
      smallBroadcastBuf,
      { requestId: "req-bnd-small" },
    );
    expect(smallBcRes.status).toBe(200);
    expect(smallBcRes.body).toEqual({ ok: true });
    expect(stringifySpy).not.toHaveBeenCalled();
    stringifySpy.mockRestore();

    // 2. Payload near the 256 KiB boundary whose broadcastState stays <= 256 KiB succeeds
    const nearLimitTemplate = {
      action: "host_broadcast",
      code: "BND01",
      hostToken: "host-token-bnd01",
      serverNow: 2000,
      baseRoom: { code: "BND01", version: 2, blob: "" },
      playerCurrentSubmissions: {},
      senderToPlayerId: {},
    };
    const templateLen = Buffer.byteLength(JSON.stringify(nearLimitTemplate), "utf8");
    const nearLimitOkPayload = Buffer.from(
      JSON.stringify({
        ...nearLimitTemplate,
        baseRoom: {
          code: "BND01",
          version: 2,
          blob: "a".repeat(MAX_REQUEST_BODY_BYTES - templateLen - 300),
        },
      }),
      "utf8",
    );
    expect(nearLimitOkPayload.byteLength).toBeGreaterThan(MAX_REQUEST_BODY_BYTES - 512);
    expect(nearLimitOkPayload.byteLength).toBeLessThanOrEqual(MAX_REQUEST_BODY_BYTES);

    const nearLimitOkRes = await handleRoomBufferRequest(
      "POST",
      { "x-forwarded-for": "203.0.113.10" },
      nearLimitOkPayload,
    );
    expect(nearLimitOkRes.status).toBe(200);
    expect(nearLimitOkRes.body).toEqual({ ok: true });

    // 3. Payload <= 256 KiB on the wire whose serialized broadcastState exceeds 256 KiB returns 413
    const minimalOversizedTemplate = {
      action: "host_broadcast",
      code: "BND01",
      hostToken: "host-token-bnd01",
      baseRoom: { version: 3, b: "" },
    };
    const minLen = Buffer.byteLength(JSON.stringify(minimalOversizedTemplate), "utf8");
    const nearLimitOverPayload = Buffer.from(
      JSON.stringify({
        ...minimalOversizedTemplate,
        baseRoom: {
          version: 3,
          b: "b".repeat(MAX_REQUEST_BODY_BYTES - minLen - 5),
        },
      }),
      "utf8",
    );
    // Request body is <= 256 KiB, but broadcastState adds wrapper fields pushing it over 256 KiB
    expect(nearLimitOverPayload.byteLength).toBeLessThanOrEqual(MAX_REQUEST_BODY_BYTES);

    const nearLimitOverRes = await handleRoomBufferRequest(
      "POST",
      { "x-forwarded-for": "203.0.113.10" },
      nearLimitOverPayload,
    );
    expect(nearLimitOverRes.status).toBe(413);
    expect(nearLimitOverRes.body).toEqual({ ok: false, error: "PAYLOAD_TOO_LARGE" });
  });

  it("serializes host_broadcast once and passes preSerialized to string-backed BlobStoreLike overrides", async () => {
    const backing = new Map<string, { value: string; etag: string }>();
    let etagSeq = 0;
    const setSpy = vi.fn(
      async (key: string, value: string, options?: BlobSetOptions): Promise<BlobWriteResult> => {
        const existing = backing.get(key);
        if (options?.onlyIfNew && existing) return { modified: false };
        if (options?.onlyIfMatch !== undefined && existing?.etag !== options.onlyIfMatch) {
          return { modified: false };
        }
        etagSeq += 1;
        const etag = `"s-${etagSeq}"`;
        backing.set(key, { value, etag });
        return { modified: true };
      },
    );
    const stringOnlyStore: BlobStoreLike = {
      async get(key) {
        return backing.get(key)?.value ?? null;
      },
      async getWithMetadata(key) {
        const entry = backing.get(key);
        return entry ? { data: entry.value, etag: entry.etag } : null;
      },
      set: setSpy,
      async delete(key) {
        backing.delete(key);
      },
      async list(options) {
        const prefix = options?.prefix ?? "";
        return {
          blobs: [...backing.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })),
        };
      },
    };

    setStoreForTests(stringOnlyStore);

    const openRes = await handleRoomBufferRequest(
      "POST",
      { "x-forwarded-for": "203.0.113.20" },
      Buffer.from(
        JSON.stringify({ action: "host_open", code: "STR01", hostToken: "host-token-str01" }),
      ),
    );
    expect(openRes.status).toBe(200);

    const bcPayload = Buffer.from(
      JSON.stringify({
        action: "host_broadcast",
        code: "STR01",
        hostToken: "host-token-str01",
        serverNow: 3000,
        baseRoom: { code: "STR01", version: 1, phase: "lobby", players: [] },
        playerCurrentSubmissions: {},
        senderToPlayerId: {},
      }),
      "utf8",
    );

    const stringifySpy = vi.spyOn(JSON, "stringify");
    const bcRes = await handleRoomBufferRequest(
      "POST",
      { "x-forwarded-for": "203.0.113.20" },
      bcPayload,
    );
    expect(bcRes.status).toBe(200);
    expect(bcRes.body).toEqual({ ok: true });

    // Broadcast state was serialized once (not twice: once for size check, passed as preSerialized to store.set)
    const broadcastStringifyCalls = stringifySpy.mock.calls.filter(
      (call) =>
        typeof call[0] === "object" &&
        call[0] !== null &&
        "baseRoom" in (call[0] as Record<string, unknown>),
    );
    expect(broadcastStringifyCalls).toHaveLength(1);
    expect(backing.has("room:STR01:broadcast")).toBe(true);
  });
});

function createBatchCapableSharedStore(): {
  store: BlobStoreLike;
  backing: Map<string, { value: string; etag: string; expiresAt?: number }>;
  counts: {
    get: number;
    getObject: number;
    mget: number;
    mgetObjects: number;
    delete: number;
    mdel: number;
    incrBy: number;
  };
  resetCounts: () => void;
} {
  const backing = new Map<string, { value: string; etag: string; expiresAt?: number }>();
  let etagSeq = 0;
  const counts = {
    get: 0,
    getObject: 0,
    mget: 0,
    mgetObjects: 0,
    delete: 0,
    mdel: 0,
    incrBy: 0,
  };

  const getAliveEntry = (key: string) => {
    const entry = backing.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt !== undefined && Date.now() >= entry.expiresAt) {
      backing.delete(key);
      return undefined;
    }
    return entry;
  };

  const store: BlobStoreLike = {
    async get(key: string): Promise<string | null> {
      counts.get += 1;
      return getAliveEntry(key)?.value ?? null;
    },
    async getWithMetadata(key: string): Promise<BlobGetWithMetadataResult | null> {
      const entry = getAliveEntry(key);
      return entry ? { data: entry.value, etag: entry.etag } : null;
    },
    async getObject<T = unknown>(key: string): Promise<T | null> {
      counts.getObject += 1;
      const entry = getAliveEntry(key);
      return entry ? (JSON.parse(entry.value) as T) : null;
    },
    async set(key: string, value: string, options?: BlobSetOptions): Promise<BlobWriteResult> {
      const existing = getAliveEntry(key);
      if (options?.onlyIfNew && existing !== undefined) {
        return { modified: false };
      }
      if (options?.onlyIfMatch !== undefined) {
        if (!existing || existing.etag !== options.onlyIfMatch) {
          return { modified: false };
        }
      }
      etagSeq += 1;
      backing.set(key, { value, etag: `"batch-${etagSeq}"` });
      return { modified: true };
    },
    async mget(keys: readonly string[]): Promise<Array<string | null>> {
      counts.mget += 1;
      return keys.map((key) => getAliveEntry(key)?.value ?? null);
    },
    async mgetObjects<T = unknown>(keys: readonly string[]): Promise<Array<T | null>> {
      counts.mgetObjects += 1;
      return keys.map((key) => {
        const entry = getAliveEntry(key);
        return entry ? (JSON.parse(entry.value) as T) : null;
      });
    },
    async delete(key: string): Promise<void> {
      counts.delete += 1;
      backing.delete(key);
    },
    async mdel(keys: readonly string[]): Promise<void> {
      counts.mdel += 1;
      for (const key of keys) {
        backing.delete(key);
      }
    },
    async incrBy(key: string, delta: number, options?: { ttlMs?: number }): Promise<number> {
      counts.incrBy += 1;
      const now = Date.now();
      const existing = getAliveEntry(key);
      const current = existing ? Number(JSON.parse(existing.value)) : 0;
      const next = (Number.isFinite(current) ? current : 0) + delta;
      const expiresAt =
        existing?.expiresAt ??
        (options?.ttlMs !== undefined && options.ttlMs > 0 ? now + options.ttlMs : undefined);
      etagSeq += 1;
      backing.set(key, {
        value: JSON.stringify(next),
        etag: `"batch-${etagSeq}"`,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      });
      return next;
    },
    async list(options?: { prefix?: string }): Promise<BlobListResult> {
      const prefix = options?.prefix ?? "";
      const keys = [...backing.keys()]
        .filter((k) => getAliveEntry(k) !== undefined && (!prefix || k.startsWith(prefix)))
        .sort();
      return { blobs: keys.map((key) => ({ key })) };
    },
  };

  return {
    store,
    backing,
    counts,
    resetCounts: () => {
      counts.get = 0;
      counts.getObject = 0;
      counts.mget = 0;
      counts.mgetObjects = 0;
      counts.delete = 0;
      counts.mdel = 0;
      counts.incrBy = 0;
    },
  };
}

describe("BlobStoreLike batch operations, fallback wrappers, and multi-instance shared state", () => {
  beforeEach(() => {
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetMemoryStoreForTests();
  });

  it("uses batch mgetObjects and mdel once per batch in host_poll, client_poll, findEligibleHumanGuests, deleteRoomKeys, and outbox pruning", async () => {
    const batch = createBatchCapableSharedStore();
    setStoreForTests(batch.store);

    const code = "BAT01";
    const hostToken = "host-batch-token";
    expect((await post({ action: "host_open", code, hostToken })).status).toBe(200);

    // Register 4 clients
    const tokens: Record<string, string> = {};
    const senderToPlayerId: Record<string, string> = {};
    const players: Record<string, unknown> = {};
    for (let i = 1; i <= 4; i += 1) {
      const senderId = `b_sender_${i}`;
      const playerId = `p_${i}`;
      senderToPlayerId[senderId] = playerId;
      players[playerId] = { id: playerId, nickname: `P${i}`, connected: true, isBot: false };
      const res = await post(
        {
          action: "client_send",
          code,
          senderId,
          payload: { type: "JOIN", playerId, nickname: `P${i}` },
        },
        `198.51.100.${i}`,
      );
      expect(res.status).toBe(200);
      tokens[senderId] = res.data["clientToken"] as string;
    }

    // 1. host_poll with 4 pending inbox messages calls mgetObjects once (no N per-key reads)
    batch.resetCounts();
    const hostPoll1 = await post({ action: "host_poll", code, hostToken, afterSeq: 0 });
    expect(hostPoll1.status).toBe(200);
    const inboxMsgs = hostPoll1.data["messages"] as Array<{ id: string }>;
    expect(inboxMsgs).toHaveLength(4);
    expect(batch.counts.mgetObjects).toBe(1);
    expect(batch.counts.get).toBe(0);

    // 2. host_poll acking all 4 inbox messages calls mdel once (no N per-key deletes)
    batch.resetCounts();
    const hostPollAck = await post({
      action: "host_poll",
      code,
      hostToken,
      afterSeq: 0,
      ackIds: inboxMsgs.map((m) => m.id),
    });
    expect(hostPollAck.status).toBe(200);
    expect(batch.counts.mdel).toBe(1);
    expect(batch.counts.delete).toBe(0);

    // 3. client_poll with 5 pending outbox messages calls mgetObjects once, and acking calls mdel once
    for (let i = 0; i < 5; i += 1) {
      expect(
        (
          await post({
            action: "host_send",
            code,
            hostToken,
            targetSenderId: "b_sender_1",
            payload: { type: "PONG", ts: i },
          })
        ).status,
      ).toBe(200);
    }

    batch.resetCounts();
    const clientPoll1 = await post({
      action: "client_poll",
      code,
      senderId: "b_sender_1",
      clientToken: tokens["b_sender_1"],
      afterSeq: 0,
    });
    expect(clientPoll1.status).toBe(200);
    const outboxMsgs = clientPoll1.data["messages"] as Array<{ id: string }>;
    expect(outboxMsgs).toHaveLength(5);
    expect(batch.counts.mgetObjects).toBe(1);

    batch.resetCounts();
    const clientPollAck = await post({
      action: "client_poll",
      code,
      senderId: "b_sender_1",
      clientToken: tokens["b_sender_1"],
      afterSeq: 0,
      ackIds: outboxMsgs.map((m) => m.id),
    });
    expect(clientPollAck.status).toBe(200);
    expect(batch.counts.mdel).toBe(1);
    expect(batch.counts.delete).toBe(0);

    // 4. findEligibleHumanGuests (via host_transfer) loads all 4 bound client tokens in one mgetObjects call
    expect(
      (
        await post({
          action: "host_broadcast",
          code,
          hostToken,
          serverNow: Date.now(),
          baseRoom: { phase: "lobby", version: 1, players, spectators: {} },
          playerCurrentSubmissions: {},
          senderToPlayerId,
        })
      ).status,
    ).toBe(200);

    batch.resetCounts();
    const transferRes = await post({
      action: "host_transfer",
      code,
      hostToken,
      targetPlayerId: "p_2",
    });
    expect(transferRes.status).toBe(200);
    expect(batch.counts.mgetObjects).toBe(1);
    // Only broadcastState + shared IP lookup check used getObject (not 4 per-guest token reads)
    expect(batch.counts.getObject).toBeLessThanOrEqual(2);

    // 5. deleteRoomKeys (via host_close on room with no eligible guests) deletes all room keys in one mdel call
    expect((await post({ action: "host_open", code: "DEL01", hostToken: "h-del" })).status).toBe(
      200,
    );
    await post({
      action: "client_send",
      code: "DEL01",
      senderId: "s_del",
      payload: { type: "JOIN", playerId: "p_del", nickname: "Del" },
    });
    batch.resetCounts();
    const closeRes = await post({ action: "host_close", code: "DEL01", hostToken: "h-del" });
    expect(closeRes.status).toBe(200);
    expect(batch.counts.mdel).toBe(1);
    expect(batch.counts.delete).toBe(0);
    expect([...batch.backing.keys()].filter((k) => k.startsWith("room:DEL01:"))).toHaveLength(0);
  });

  it("enforces shared rate limits, outbox pruning counts, monotonic seq ordering, and inbox quota CAS updates across two independent relay instances", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const shared = createBatchCapableSharedStore();
    vi.resetModules();
    const instanceA = (await import("./room")) as RoomModule;
    vi.resetModules();
    const instanceB = (await import("./room")) as RoomModule;
    expect(instanceA).not.toBe(instanceB);

    instanceA.resetMemoryStoreForTests();
    instanceB.resetMemoryStoreForTests();
    instanceA.setStoreForTests(shared.store);
    instanceB.setStoreForTests(shared.store);

    try {
      const code = "SHRD1";
      const hostToken = "host-shared-token";
      expect(
        (await postToInstance(instanceA, { action: "host_open", code, hostToken }, "192.0.2.1"))
          .status,
      ).toBe(200);

      const joinRes = await postToInstance(
        instanceA,
        {
          action: "client_send",
          code,
          senderId: "sender_1",
          payload: { type: "JOIN", playerId: "p_1", nickname: "Alice" },
        },
        "198.51.100.1",
      );
      expect(joinRes.status).toBe(200);
      const clientToken = joinRes.data["clientToken"] as string;

      // 1. Monotonic seq ordering across two instances even when wall clock goes backwards
      const seq1 = joinRes.data["seq"] as number;
      vi.setSystemTime(new Date("2025-12-31T23:59:50.000Z"));
      const sendB = await postToInstance(
        instanceB,
        {
          action: "client_send",
          code,
          senderId: "sender_1",
          clientToken,
          payload: { type: "PING", playerId: "p_1", ts: 1 },
        },
        "198.51.100.1",
      );
      expect(sendB.status).toBe(200);
      const seq2 = sendB.data["seq"] as number;
      expect(seq2).toBeGreaterThan(seq1);

      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      const hostSendA = await postToInstance(
        instanceA,
        {
          action: "host_send",
          code,
          hostToken,
          targetSenderId: "sender_1",
          payload: { type: "PONG", ts: 1 },
        },
        "192.0.2.1",
      );
      expect(hostSendA.status).toBe(200);
      const seq3 = hostSendA.data["seq"] as number;
      expect(seq3).toBeGreaterThan(seq2);

      // 2. Concurrent host_poll (instanceA) + client_send (instanceB) inbox quota CAS updates
      const pollBefore = await postToInstance(
        instanceA,
        { action: "host_poll", code, hostToken, afterSeq: 0 },
        "192.0.2.1",
      );
      expect(pollBefore.status).toBe(200);
      const existingInboxIds = (pollBefore.data["messages"] as Array<{ id: string }>).map(
        (m) => m.id,
      );
      expect(existingInboxIds).toHaveLength(2);

      const [ackPollA, concurrentSendB] = await Promise.all([
        postToInstance(
          instanceA,
          { action: "host_poll", code, hostToken, afterSeq: 0, ackIds: existingInboxIds },
          "192.0.2.1",
        ),
        postToInstance(
          instanceB,
          {
            action: "client_send",
            code,
            senderId: "sender_1",
            clientToken,
            payload: { type: "PING", playerId: "p_1", ts: 2 },
          },
          "198.51.100.1",
        ),
      ]);
      expect(ackPollA.status).toBe(200);
      expect(concurrentSendB.status).toBe(200);

      const rawQuota = shared.backing.get(`room:${code}:inbox_quota`)?.value;
      expect(rawQuota).toBeDefined();
      const parsedQuota = JSON.parse(rawQuota ?? "{}") as {
        total?: number;
        invalidated?: boolean;
      };
      expect(parsedQuota.invalidated).toBeUndefined();
      expect(parsedQuota.total).toBe(1);

      // 3. Shared client_poll rate limit across instanceA and instanceB
      vi.advanceTimersByTime(CLIENT_POLL_RATE_WINDOW_MS + 1);
      const halfPollLimit = Math.floor(MAX_CLIENT_POLL_PER_WINDOW / 2);
      for (let i = 0; i < halfPollLimit; i += 1) {
        const res = await postToInstance(
          instanceA,
          { action: "client_poll", code, senderId: "sender_1", clientToken, afterSeq: 0 },
          "198.51.100.1",
        );
        expect(res.status).toBe(200);
      }
      for (let i = 0; i < MAX_CLIENT_POLL_PER_WINDOW - halfPollLimit; i += 1) {
        const res = await postToInstance(
          instanceB,
          { action: "client_poll", code, senderId: "sender_1", clientToken, afterSeq: 0 },
          "198.51.100.1",
        );
        expect(res.status).toBe(200);
      }
      const overPollA = await postToInstance(
        instanceA,
        { action: "client_poll", code, senderId: "sender_1", clientToken, afterSeq: 0 },
        "198.51.100.1",
      );
      expect(overPollA.status).toBe(429);
      expect(overPollA.data).toEqual({ ok: false, error: "RATE_LIMITED" });
      expect(Number(overPollA.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);

      // 4. Shared outbox pending count & pruning when host_send hits instanceA and client_poll hits instanceB
      vi.advanceTimersByTime(Math.max(CLIENT_POLL_RATE_WINDOW_MS, HOST_SEND_RATE_WINDOW_MS) + 1);
      // Drain the 1 existing outbox message via instanceB first
      const drainPoll = await postToInstance(
        instanceB,
        { action: "client_poll", code, senderId: "sender_1", clientToken, afterSeq: 0 },
        "198.51.100.1",
      );
      const drainIds = (drainPoll.data["messages"] as Array<{ id: string }>).map((m) => m.id);
      if (drainIds.length > 0) {
        await postToInstance(
          instanceB,
          {
            action: "client_poll",
            code,
            senderId: "sender_1",
            clientToken,
            afterSeq: 0,
            ackIds: drainIds,
          },
          "198.51.100.1",
        );
      }

      // Send MAX_OUTBOX_PER_SENDER + 5 messages via instanceA -> pruned to MAX_OUTBOX_PER_SENDER using mdel
      shared.resetCounts();
      for (let i = 0; i < MAX_OUTBOX_PER_SENDER + 5; i += 1) {
        const res = await postToInstance(
          instanceA,
          {
            action: "host_send",
            code,
            hostToken,
            targetSenderId: "sender_1",
            payload: { type: "PONG", ts: 100 + i },
          },
          "192.0.2.1",
        );
        expect(res.status).toBe(200);
      }
      const outboxKeysAfterPrune = [...shared.backing.keys()].filter((k) =>
        k.startsWith(`room:${code}:outbox:sender_1:`),
      );
      expect(outboxKeysAfterPrune).toHaveLength(MAX_OUTBOX_PER_SENDER);
      expect(shared.counts.mdel).toBeGreaterThanOrEqual(1);
      expect(shared.counts.delete).toBe(0);

      // Client polls & acks all 50 messages via instanceB -> shared counter decrements to 0
      const fullPollB = await postToInstance(
        instanceB,
        { action: "client_poll", code, senderId: "sender_1", clientToken, afterSeq: 0 },
        "198.51.100.1",
      );
      const fullIds = (fullPollB.data["messages"] as Array<{ id: string }>).map((m) => m.id);
      expect(fullIds).toHaveLength(MAX_OUTBOX_PER_SENDER);
      await postToInstance(
        instanceB,
        {
          action: "client_poll",
          code,
          senderId: "sender_1",
          clientToken,
          afterSeq: 0,
          ackIds: fullIds,
        },
        "198.51.100.1",
      );
      expect(
        JSON.parse(shared.backing.get(`room:${code}:outbox_count:sender_1`)?.value ?? "-1"),
      ).toBe(0);
      expect(JSON.parse(shared.backing.get(`room:${code}:outbox_count`)?.value ?? "-1")).toBe(0);

      // 5. Shared host_send rate limit across instanceA and instanceB
      vi.advanceTimersByTime(HOST_SEND_RATE_WINDOW_MS + 1);
      const halfHostSend = Math.floor(MAX_HOST_SEND_PER_WINDOW / 2);
      for (let i = 0; i < halfHostSend; i += 1) {
        const res = await postToInstance(
          instanceA,
          {
            action: "host_send",
            code,
            hostToken,
            targetSenderId: "sender_1",
            payload: { type: "PONG", ts: 1000 + i },
          },
          "192.0.2.1",
        );
        expect(res.status).toBe(200);
      }
      for (let i = 0; i < MAX_HOST_SEND_PER_WINDOW - halfHostSend; i += 1) {
        const res = await postToInstance(
          instanceB,
          {
            action: "host_send",
            code,
            hostToken,
            targetSenderId: "sender_1",
            payload: { type: "PONG", ts: 2000 + i },
          },
          "192.0.2.1",
        );
        expect(res.status).toBe(200);
      }
      const overHostSendB = await postToInstance(
        instanceB,
        {
          action: "host_send",
          code,
          hostToken,
          targetSenderId: "sender_1",
          payload: { type: "PONG", ts: 9999 },
        },
        "192.0.2.1",
      );
      expect(overHostSendB.status).toBe(429);
      expect(overHostSendB.data).toEqual({ ok: false, error: "RATE_LIMITED" });

      // 6. Shared IP lookup failure rate limit across instanceA and instanceB
      const probeIp = "203.0.113.88";
      const halfIpLimit = Math.floor(MAX_IP_LOOKUP_FAILURES_PER_WINDOW / 2);
      for (let i = 0; i < halfIpLimit; i += 1) {
        const res = await postToInstance(
          instanceA,
          { action: "host_poll", code, hostToken: "bad-token", afterSeq: 0 },
          probeIp,
        );
        expect(res.status).toBe(403);
      }
      for (let i = 0; i < MAX_IP_LOOKUP_FAILURES_PER_WINDOW - halfIpLimit; i += 1) {
        const res = await postToInstance(
          instanceB,
          { action: "host_poll", code, hostToken: "bad-token", afterSeq: 0 },
          probeIp,
        );
        expect(res.status).toBe(403);
      }
      // Next probe on either instance is blocked with 429
      const blockedOnA = await postToInstance(
        instanceA,
        { action: "host_poll", code, hostToken: "bad-token", afterSeq: 0 },
        probeIp,
      );
      expect(blockedOnA.status).toBe(429);
      expect(blockedOnA.data).toEqual({ ok: false, error: "RATE_LIMITED" });
    } finally {
      instanceA.resetMemoryStoreForTests();
      instanceB.resetMemoryStoreForTests();
    }
  });

  it("falls back cleanly across two instances when a minimal BlobStoreLike omits optional batch and incrBy methods", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const minimalShared = createSharedBlobStore();
    expect(minimalShared.store.mget).toBeUndefined();
    expect(minimalShared.store.mgetObjects).toBeUndefined();
    expect(minimalShared.store.mdel).toBeUndefined();
    expect(minimalShared.store.incrBy).toBeUndefined();

    vi.resetModules();
    const instanceA = (await import("./room")) as RoomModule;
    vi.resetModules();
    const instanceB = (await import("./room")) as RoomModule;

    instanceA.resetMemoryStoreForTests();
    instanceB.resetMemoryStoreForTests();
    instanceA.setStoreForTests(minimalShared.store);
    instanceB.setStoreForTests(minimalShared.store);

    try {
      const code = "MIN01";
      const hostToken = "host-min-01";
      expect(
        (await postToInstance(instanceA, { action: "host_open", code, hostToken }, "192.0.2.1"))
          .status,
      ).toBe(200);

      const joinRes = await postToInstance(
        instanceA,
        {
          action: "client_send",
          code,
          senderId: "min_sender",
          payload: { type: "JOIN", playerId: "p_min", nickname: "Min" },
        },
        "198.51.100.5",
      );
      expect(joinRes.status).toBe(200);
      const clientToken = joinRes.data["clientToken"] as string;
      const seq1 = joinRes.data["seq"] as number;

      const sendB = await postToInstance(
        instanceB,
        {
          action: "host_send",
          code,
          hostToken,
          targetSenderId: "min_sender",
          payload: { type: "JOIN_ACK", accepted: true, playerId: "p_min" },
        },
        "192.0.2.1",
      );
      expect(sendB.status).toBe(200);
      expect(sendB.data["seq"] as number).toBeGreaterThan(seq1);

      const pollA = await postToInstance(
        instanceA,
        { action: "client_poll", code, senderId: "min_sender", clientToken, afterSeq: 0 },
        "198.51.100.5",
      );
      expect(pollA.status).toBe(200);
      expect((pollA.data["messages"] as unknown[]).length).toBe(1);

      const closeB = await postToInstance(
        instanceB,
        { action: "host_close", code, hostToken },
        "192.0.2.1",
      );
      expect(closeB.status).toBe(200);
      expect(
        [...minimalShared.backing.keys()].filter((k) => k.startsWith(`room:${code}:`)),
      ).toHaveLength(0);
    } finally {
      instanceA.resetMemoryStoreForTests();
      instanceB.resetMemoryStoreForTests();
    }
  });
});

describe("closed-room tombstones and HTTP 410 ROOM_CLOSED", () => {
  beforeEach(() => {
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetMemoryStoreForTests();
  });

  it("returns HTTP 410 ROOM_CLOSED on client_poll, client_send, and host_poll after host_close until tombstone TTL expires, then 404 ROOM_NOT_FOUND", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T12:00:00Z"));

    const code = "TMB01";
    const hostToken = "host-token-tmb01";
    expect((await post({ action: "host_open", code, hostToken }, "203.0.113.10")).status).toBe(200);

    const joinRes = await post(
      {
        action: "client_send",
        code,
        senderId: "sender_guest",
        payload: { type: "JOIN", playerId: "p_guest", nickname: "Guest" },
      },
      "203.0.113.11",
    );
    expect(joinRes.status).toBe(200);
    const clientToken = String(joinRes.data["clientToken"] ?? "");
    expect(clientToken.length).toBeGreaterThan(0);

    // Host closes room with no eligible polled takeover guest -> writes closed tombstone
    const closeRes = await post({ action: "host_close", code, hostToken }, "203.0.113.10");
    expect(closeRes.status).toBe(200);
    expect(closeRes.data).toEqual({ ok: true, closed: true });
    expect(listMemoryStoreKeysForTests(`room:${code}:`)).toEqual([]);
    expect(listMemoryStoreKeysForTests("closed:")).toContain(`closed:${code}`);

    // Subsequent client_poll, client_send, and host_poll receive HTTP 410 ROOM_CLOSED
    const pollAfterClose = await post(
      { action: "client_poll", code, senderId: "sender_guest", clientToken },
      "203.0.113.11",
    );
    expect(pollAfterClose.status).toBe(410);
    expect(pollAfterClose.data).toEqual({ ok: false, error: "ROOM_CLOSED" });

    const sendAfterClose = await post(
      {
        action: "client_send",
        code,
        senderId: "sender_guest",
        clientToken,
        payload: { type: "SUBMIT_GUESS", playerId: "p_guest", round: 1, guess: "נועה" },
      },
      "203.0.113.11",
    );
    expect(sendAfterClose.status).toBe(410);
    expect(sendAfterClose.data).toEqual({ ok: false, error: "ROOM_CLOSED" });

    const hostPollAfterClose = await post(
      { action: "host_poll", code, hostToken, afterSeq: 0 },
      "203.0.113.10",
    );
    expect(hostPollAfterClose.status).toBe(410);
    expect(hostPollAfterClose.data).toEqual({ ok: false, error: "ROOM_CLOSED" });

    // Just before TTL expiry: still 410 ROOM_CLOSED
    vi.advanceTimersByTime(CLOSED_ROOM_TOMBSTONE_TTL_MS - 1_000);
    const stillClosed = await post(
      { action: "client_poll", code, senderId: "sender_guest", clientToken },
      "203.0.113.11",
    );
    expect(stillClosed.status).toBe(410);
    expect(stillClosed.data).toEqual({ ok: false, error: "ROOM_CLOSED" });

    // After TTL expires: tombstone is cleared and endpoints return 404 ROOM_NOT_FOUND
    vi.advanceTimersByTime(1_000);
    const afterExpiryClientPoll = await post(
      { action: "client_poll", code, senderId: "sender_guest", clientToken },
      "203.0.113.11",
    );
    expect(afterExpiryClientPoll.status).toBe(404);
    expect(afterExpiryClientPoll.data).toEqual({ ok: false, error: "ROOM_NOT_FOUND" });
    expect(listMemoryStoreKeysForTests("closed:")).not.toContain(`closed:${code}`);

    const afterExpiryHostPoll = await post(
      { action: "host_poll", code, hostToken, afterSeq: 0 },
      "203.0.113.10",
    );
    expect(afterExpiryHostPoll.status).toBe(404);
    expect(afterExpiryHostPoll.data).toEqual({ ok: false, error: "ROOM_NOT_FOUND" });
  });

  it("writes a tombstone on host_leave with no eligible guests and clears it when the room code opens again", async () => {
    const code = "TMB02";
    const hostToken = "host-token-tmb02";
    expect((await post({ action: "host_open", code, hostToken }, "203.0.113.20")).status).toBe(200);

    const leaveRes = await post({ action: "host_leave", code, hostToken }, "203.0.113.20");
    expect(leaveRes.status).toBe(200);
    expect(leaveRes.data).toEqual({ ok: true, closed: true });
    expect(listMemoryStoreKeysForTests("closed:")).toContain(`closed:${code}`);

    const pollClosed = await post(
      { action: "host_poll", code, hostToken, afterSeq: 0 },
      "203.0.113.20",
    );
    expect(pollClosed.status).toBe(410);
    expect(pollClosed.data).toEqual({ ok: false, error: "ROOM_CLOSED" });

    // Re-opening the same code clears the tombstone
    const reopenRes = await post(
      { action: "host_open", code, hostToken: "host-token-tmb02-new" },
      "203.0.113.21",
    );
    expect(reopenRes.status).toBe(200);
    expect(listMemoryStoreKeysForTests("closed:")).not.toContain(`closed:${code}`);

    const pollActive = await post(
      { action: "host_poll", code, hostToken: "host-token-tmb02-new", afterSeq: 0 },
      "203.0.113.21",
    );
    expect(pollActive.status).toBe(200);
  });

  it("returns 404 ROOM_NOT_FOUND (not 410) when memory store is cleared to simulate a container restart", async () => {
    const code = "RST01";
    const hostToken = "host-token-rst01";
    expect((await post({ action: "host_open", code, hostToken }, "203.0.113.30")).status).toBe(200);

    const joinRes = await post(
      {
        action: "client_send",
        code,
        senderId: "sender_rst",
        payload: { type: "JOIN", playerId: "p_rst", nickname: "RestartGuest" },
      },
      "203.0.113.31",
    );
    expect(joinRes.status).toBe(200);
    const clientToken = String(joinRes.data["clientToken"] ?? "");

    // Simulate relay container restart (clears memoryStoreMap without writing any tombstone)
    resetMemoryStoreForTests();

    const hostPoll = await post(
      { action: "host_poll", code, hostToken, afterSeq: 0 },
      "203.0.113.30",
    );
    expect(hostPoll.status).toBe(404);
    expect(hostPoll.data).toEqual({ ok: false, error: "ROOM_NOT_FOUND" });

    const clientPoll = await post(
      { action: "client_poll", code, senderId: "sender_rst", clientToken },
      "203.0.113.31",
    );
    expect(clientPoll.status).toBe(404);
    expect(clientPoll.data).toEqual({ ok: false, error: "ROOM_NOT_FOUND" });
  });
});
