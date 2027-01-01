// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSharedBlobStore,
  createWaveTrackingStore,
  post,
  postToInstance,
  type RoomModule,
} from "../../tests/helpers/serverRoomTestHarness";
import {
  type RelayLogRecord,
  setRelayLogLevelForTests,
  setRelayLogSinkForTests,
} from "../relayLogger";
import {
  type BlobStoreLike,
  CLIENT_POLL_RATE_WINDOW_MS,
  CLIENT_SEND_RATE_WINDOW_MS,
  HOST_SEND_RATE_WINDOW_MS,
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
  resetMemoryStoreForTests,
  setMaxMemoryRoomsForTests,
  setStoreForTests,
} from "../room";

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
    const instanceA = (await import("../room")) as RoomModule;
    vi.resetModules();
    const instanceB = (await import("../room")) as RoomModule;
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
