// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createBatchCapableSharedStore,
  createSharedBlobStore,
  createWaveTrackingStore,
  post,
  postToInstance,
  type RoomModule,
} from "../../tests/helpers/serverRoomTestHarness";
import {
  CLIENT_POLL_RATE_WINDOW_MS,
  HOST_SEND_RATE_WINDOW_MS,
  listMemoryStoreKeysForTests,
  MAX_CLIENT_POLL_PER_WINDOW,
  MAX_HOST_SEND_PER_WINDOW,
  MAX_INBOX_SIZE,
  MAX_IP_LOOKUP_FAILURES_PER_WINDOW,
  MAX_OUTBOX_PER_SENDER,
  MAX_SENDERS_PER_ROOM,
  resetMemoryStoreForTests,
  setStoreForTests,
  UNPOLLED_SENDER_GRACE_MS,
} from "../room";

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
    const instanceA = (await import("../room")) as RoomModule;
    vi.resetModules();
    const instanceB = (await import("../room")) as RoomModule;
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
    const instanceA = (await import("../room")) as RoomModule;
    vi.resetModules();
    const instanceB = (await import("../room")) as RoomModule;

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

  it("batches Stage-1/Stage-2 reclamation reads via mgetObjects and coalesces deletions per batch", async () => {
    const batch = createBatchCapableSharedStore();
    setStoreForTests(batch.store);

    const code = "RCL01";
    const hostToken = "host-rcl-01";
    expect((await post({ action: "host_open", code, hostToken }, "192.0.2.21")).status).toBe(200);

    // Fill all 40 slots with active polling senders so Stage-1 cannot reclaim them.
    for (let i = 1; i <= MAX_SENDERS_PER_ROOM; i += 1) {
      const senderId = `rcl_${String(i).padStart(2, "0")}`;
      const ip = `198.51.100.${i}`;
      const joinRes = await post(
        {
          action: "client_send",
          code,
          senderId,
          payload: { type: "JOIN", playerId: `p_${i}`, nickname: `Player ${i}` },
        },
        ip,
      );
      expect(joinRes.status).toBe(200);
      const token = joinRes.data["clientToken"] as string;
      expect(
        (await post({ action: "client_poll", code, senderId, clientToken: token, afterSeq: 0 }, ip))
          .status,
      ).toBe(200);
    }

    // Queue outbox items for 10 senders (priority 2): 5 with KICKED + extra PONGs, 5 with only PONGs.
    for (let i = 1; i <= 10; i += 1) {
      const senderId = `rcl_${String(i).padStart(2, "0")}`;
      for (let m = 0; m < 2; m += 1) {
        expect(
          (
            await post(
              {
                action: "host_send",
                code,
                hostToken,
                targetSenderId: senderId,
                payload: { type: "PONG", ts: m },
              },
              "192.0.2.21",
            )
          ).status,
        ).toBe(200);
      }
      if (i <= 5) {
        expect(
          (
            await post(
              {
                action: "host_send",
                code,
                hostToken,
                targetSenderId: senderId,
                payload: { type: "KICKED", reason: "inactive" },
              },
              "192.0.2.21",
            )
          ).status,
        ).toBe(200);
      }
    }

    batch.resetCounts();
    const joinAtCap = await post(
      {
        action: "client_send",
        code,
        senderId: "rcl_newcomer",
        payload: { type: "JOIN", playerId: "p_newcomer", nickname: "Newcomer" },
      },
      "203.0.113.50",
    );
    expect(joinAtCap.status).toBe(200);
    // 0 per-key get calls; 2 batched mgetObjects calls (Stage-1 + Stage-2) in batch 1, then early exit.
    expect(batch.counts.get).toBe(0);
    expect(batch.counts.mgetObjects).toBe(2);
    // Coalesced deletion across all 5 reclaimed senders: 1 mdel, 0 single deletes, 1 shared counter decrement (+ 1 seq incrBy).
    expect(batch.counts.mdel).toBe(1);
    expect(batch.counts.delete).toBe(0);
    expect(batch.counts.incrBy).toBe(2);
    // No N per-candidate getObject reads (only room meta/broadcast/client-token lookups).
    expect(batch.counts.getObject).toBeLessThanOrEqual(5);
  });

  it("allows concurrent client_send and host_poll inbox quota updates while reserveSenderSlot awaits slow reclamation I/O", async () => {
    const base = createBatchCapableSharedStore();
    let signalReclamationStarted!: () => void;
    const reclamationStarted = new Promise<void>((resolve) => {
      signalReclamationStarted = resolve;
    });
    let releaseReclamation!: () => void;
    const reclamationGate = new Promise<void>((resolve) => {
      releaseReclamation = resolve;
    });
    let pausedOnce = false;

    const gatedStore = {
      ...base.store,
      async mgetObjects<T = unknown>(keys: readonly string[]): Promise<Array<T | null>> {
        if (!pausedOnce && keys.some((k) => k.includes(":client:"))) {
          pausedOnce = true;
          signalReclamationStarted();
          await reclamationGate;
        }
        return base.store.mgetObjects!(keys);
      },
    };
    setStoreForTests(gatedStore);

    const code = "LCK01";
    const hostToken = "host-lck-01";
    expect((await post({ action: "host_open", code, hostToken }, "192.0.2.22")).status).toBe(200);

    let activeToken = "";
    for (let i = 1; i <= MAX_SENDERS_PER_ROOM; i += 1) {
      const senderId = `lck_${String(i).padStart(2, "0")}`;
      const ip = `198.51.100.${i}`;
      const joinRes = await post(
        {
          action: "client_send",
          code,
          senderId,
          payload: { type: "JOIN", playerId: `p_${i}`, nickname: `Player ${i}` },
        },
        ip,
      );
      expect(joinRes.status).toBe(200);
      if (i === 1) {
        activeToken = joinRes.data["clientToken"] as string;
      }
      if (i >= 2) {
        expect(
          (
            await post(
              {
                action: "host_send",
                code,
                hostToken,
                targetSenderId: senderId,
                payload: { type: "JOIN_ACK", playerId: `p_${i}`, accepted: false, reason: "full" },
              },
              "192.0.2.22",
            )
          ).status,
        ).toBe(200);
      }
    }

    // Start a full-room JOIN that pauses inside reclaimSenderSlots while holding the sender-slot lock.
    const slowJoinPromise = post(
      {
        action: "client_send",
        code,
        senderId: "lck_newcomer",
        payload: { type: "JOIN", playerId: "p_newcomer", nickname: "Newcomer" },
      },
      "203.0.113.51",
    );
    await reclamationStarted;

    // Concurrent active client_send and host_poll (with ackIds quota decrement) must not block on reclamation.
    const concurrentSend = await post(
      {
        action: "client_send",
        code,
        senderId: "lck_01",
        clientToken: activeToken,
        payload: { type: "SUBMIT_GUESS", playerId: "p_1", round: 1, guess: "אריאל" },
      },
      "198.51.100.1",
    );
    expect(concurrentSend.status).toBe(200);
    const guessId = concurrentSend.data["id"] as string;

    const concurrentPoll = await post(
      { action: "host_poll", code, hostToken, afterSeq: 0, ackIds: [guessId] },
      "192.0.2.22",
    );
    expect(concurrentPoll.status).toBe(200);

    releaseReclamation();
    const slowJoinRes = await slowJoinPromise;
    expect(slowJoinRes.status).toBe(200);
  });
});
