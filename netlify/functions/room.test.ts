import { afterEach, beforeEach, describe, expect, it } from "vitest";
import handler, {
  listMemoryStoreKeysForTests,
  MAX_REQUEST_BODY_BYTES,
  MAX_SENDERS_PER_ROOM,
  resetMemoryStoreForTests,
} from "./room";

async function post(body: Record<string, unknown>): Promise<{
  status: number;
  data: Record<string, unknown>;
}> {
  const req = new Request("https://namesis.netlify.app/api/room", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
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
});
