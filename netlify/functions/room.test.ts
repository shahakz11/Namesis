import { afterEach, beforeEach, describe, expect, it } from "vitest";
import handler, {
  type BlobGetWithMetadataResult,
  type BlobListResult,
  type BlobSetOptions,
  type BlobStoreLike,
  type BlobWriteResult,
  listMemoryStoreKeysForTests,
  MAX_INBOX_SIZE,
  MAX_NEW_SENDERS_PER_IP_WINDOW,
  MAX_OUTBOX_PER_SENDER,
  MAX_REQUEST_BODY_BYTES,
  MAX_SENDERS_PER_ROOM,
  resetMemoryStoreForTests,
  setStoreForTests,
} from "./room";

async function post(
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): Promise<{
  status: number;
  data: Record<string, unknown>;
}> {
  const req = new Request("https://namesis.netlify.app/api/room", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...extraHeaders },
    body: JSON.stringify(body),
  });
  const res = await handler(req);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  return {
    status: res.status,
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
        baseRoom: { phase: "reveal", round: 1, version: 12, submissions: { 1: {} } },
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
      baseRoom: { phase: "reveal", round: 1, version: 11, submissions: { 1: {} } },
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

    // Stored snapshot remains version 11 ("reveal")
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
        phase: "reveal",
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
      baseRoom: { phase: "reveal", round: 1, version: 11, submissions: { 1: {} } },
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
          casAttempts += 1;
          return { modified: false };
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
      const res = await post({
        action: "client_send",
        code: "CAP01",
        senderId,
        payload: { type: "JOIN", playerId: `p_${i}`, nickname: `Player ${i}` },
      });
      expect(res.status).toBe(200);
      expect(typeof res.data["clientToken"]).toBe("string");
      tokens[senderId] = res.data["clientToken"] as string;
    }

    // Distinct sender beyond MAX_SENDERS_PER_ROOM is rejected with 429 ROOM_FULL
    const overflow = await post({
      action: "client_send",
      code: "CAP01",
      senderId: "sender_overflow",
      payload: { type: "JOIN", playerId: "p_overflow", nickname: "Overflow" },
    });
    expect(overflow.status).toBe(429);
    expect(overflow.data).toEqual({ ok: false, error: "ROOM_FULL" });

    // Existing registered sender can still send messages with its valid clientToken
    const existingSend = await post({
      action: "client_send",
      code: "CAP01",
      senderId: "sender_1",
      clientToken: tokens["sender_1"],
      payload: { type: "SUBMIT_GUESS", playerId: "p_1", round: 1, guess: "נועה" },
    });
    expect(existingSend.status).toBe(200);

    // Departing sender (LEAVE) frees its slot so a new sender can register
    const leaveRes = await post({
      action: "client_send",
      code: "CAP01",
      senderId: "sender_1",
      clientToken: tokens["sender_1"],
      payload: { type: "LEAVE", playerId: "p_1" },
    });
    expect(leaveRes.status).toBe(200);

    const afterLeave = await post({
      action: "client_send",
      code: "CAP01",
      senderId: "sender_after_leave",
      payload: { type: "JOIN", playerId: "p_after_leave", nickname: "Newcomer" },
    });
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

    const afterKick = await post({
      action: "client_send",
      code: "CAP01",
      senderId: "sender_after_kick",
      payload: { type: "JOIN", playerId: "p_after_kick", nickname: "Replacement" },
    });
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

    // 1. 3,500 duplicate ackIds on client_poll deduplicate to a single store.delete() call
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
    expect(deletedKeys).toHaveLength(1);
    expect(deletedKeys.length).toBeLessThanOrEqual(MAX_OUTBOX_PER_SENDER);

    // 2. 3,500 duplicate ackIds on host_poll deduplicate to a single store.delete() call
    deletedKeys.length = 0;
    const dupHostPoll = await post({
      action: "host_poll",
      code: "ACK01",
      hostToken: "host-token-ack",
      afterSeq: 0,
      ackIds: Array.from({ length: 3500 }, () => "a"),
    });
    expect(dupHostPoll.status).toBe(200);
    expect(deletedKeys).toHaveLength(1);
    expect(deletedKeys.length).toBeLessThanOrEqual(MAX_INBOX_SIZE);

    // 3. Oversized distinct ackIds on client_poll are capped at MAX_OUTBOX_PER_SENDER (50)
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
    expect(deletedKeys).toHaveLength(MAX_OUTBOX_PER_SENDER);

    // 4. Oversized distinct ackIds on host_poll are capped at MAX_INBOX_SIZE (200)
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
    expect(deletedKeys).toHaveLength(MAX_INBOX_SIZE);

    // 5. Duplicate IDs before a real ID do not consume unique-ID budget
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
    expect(deletedKeys).toHaveLength(2);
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
      { "x-nf-client-connection-ip": "198.51.100.10" },
    );
    expect(legitJoin.status).toBe(200);
    const legitToken = legitJoin.data["clientToken"] as string;
    expect(typeof legitToken).toBe("string");

    const inboxBefore = listMemoryStoreKeysForTests("room:LV001:inbox:");
    expect(inboxBefore).toHaveLength(1);

    // Flood 200 unauthenticated ephemeral LEAVE requests for unregistered senderIds
    for (let i = 1; i <= 200; i += 1) {
      const res = await post(
        {
          action: "client_send",
          code: "LV001",
          senderId: `leave_${String(i).padStart(3, "0")}`,
          payload: { type: "LEAVE", playerId: "p_probe" },
        },
        { "x-nf-client-connection-ip": "203.0.113.50" },
      );
      expect(res.status).toBe(403);
      expect(res.data).toEqual({ ok: false, error: "FORBIDDEN" });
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
      { "x-nf-client-connection-ip": "198.51.100.10" },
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
      { "x-nf-client-connection-ip": "198.51.100.10" },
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
      { "x-nf-client-connection-ip": "198.51.100.10" },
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

    const legitIp = { "x-nf-client-connection-ip": "198.51.100.20" };
    const attackerIp = { "x-nf-client-connection-ip": "203.0.113.99" };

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
    for (let i = 1; i <= MAX_NEW_SENDERS_PER_IP_WINDOW; i += 1) {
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
      { "x-nf-client-connection-ip": "198.51.100.21" },
    );
    expect(otherIpJoin.status).toBe(200);
    expect(typeof otherIpJoin.data["clientToken"]).toBe("string");
  });
});
