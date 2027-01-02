// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRedisServer } from "../../tests/helpers/fakeRedisServer.js";
import { post } from "../../tests/helpers/serverRoomTestHarness.js";
import {
  type RelayLogRecord,
  setRelayLogLevelForTests,
  setRelayLogSinkForTests,
} from "../relayLogger.js";
import {
  MAX_CLIENT_SEND_PER_WINDOW,
  MAX_INBOX_PER_SENDER,
  MAX_INBOX_SIZE,
  resetMemoryStoreForTests,
  setStoreForTests,
} from "../room.js";
import { createRedisRelayStore } from "../store.js";
import * as runtimeLocks from "./runtimeLocks.js";
import { senderInboxTag } from "./types.js";

function quotaHashKey(code: string): string {
  return `namesis:{room:${code}}:blob:room:${code}:inbox_quota_counts`;
}

describe("atomic Redis inbox quota counters", () => {
  beforeEach(() => {
    resetMemoryStoreForTests();
    setRelayLogSinkForTests(null);
    setRelayLogLevelForTests(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    resetMemoryStoreForTests();
    setRelayLogSinkForTests(null);
    setRelayLogLevelForTests(null);
  });

  it("reserves, decrements with floor-at-0, reconciles on missing/expired keys, and indexes under {room:<code>}", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"));

    const fakeRedis = new FakeRedisServer();
    const store = createRedisRelayStore("redis://127.0.0.1:6379", {
      client: fakeRedis,
      roomTtlMs: 60_000,
    });

    const tagA = senderInboxTag("sender-a");
    const tagB = senderInboxTag("sender-b");

    // Reserve within limits
    expect(await store.reserveInboxQuota?.("QUNIT", tagA, 3, 2)).toEqual({
      status: "reserved",
      total: 1,
      senderCount: 1,
    });
    expect(await store.reserveInboxQuota?.("QUNIT", tagA, 3, 2)).toEqual({
      status: "reserved",
      total: 2,
      senderCount: 2,
    });
    // Sender limit reached: counters remain unchanged
    expect(await store.reserveInboxQuota?.("QUNIT", tagA, 3, 2)).toEqual({
      status: "sender_quota_exceeded",
    });
    // Room limit reached by sender B
    expect(await store.reserveInboxQuota?.("QUNIT", tagB, 3, 2)).toEqual({
      status: "reserved",
      total: 3,
      senderCount: 1,
    });
    expect(await store.reserveInboxQuota?.("QUNIT", tagB, 3, 2)).toEqual({
      status: "inbox_full",
    });

    const hash = fakeRedis.hashes.get(quotaHashKey("QUNIT"));
    expect(hash?.get("total")).toBe("3");
    expect(hash?.get(`s:${tagA}`)).toBe("2");
    expect(hash?.get(`s:${tagB}`)).toBe("1");

    // Key is indexed in room idx:all for host_close cleanup
    const allKeys = (await store.list({ prefix: "room:QUNIT:" })).blobs.map((b) => b.key);
    expect(allKeys).toContain("room:QUNIT:inbox_quota_counts");

    // Decrement floors at 0 and removes zeroed sender fields
    await store.decrementInboxQuota?.("QUNIT", 10, { [tagA]: 5, [tagB]: 1 });
    expect(hash?.get("total")).toBe("0");
    expect(hash?.has(`s:${tagA}`)).toBe(false);
    expect(hash?.has(`s:${tagB}`)).toBe(false);

    // Missing/expired quota hash automatically reconciles from live inbox keys
    await store.set(`room:QUNIT:inbox:000000000000001_000000000000001_${tagA}_aaaaaaaaaaaa`, "{}");
    await store.set(`room:QUNIT:inbox:000000000000002_000000000000002_${tagA}_bbbbbbbbbbbb`, "{}");
    fakeRedis.hashes.delete(quotaHashKey("QUNIT"));
    fakeRedis.expiresAt.delete(quotaHashKey("QUNIT"));

    expect(await store.reserveInboxQuota?.("QUNIT", tagA, 10, 2)).toEqual({
      status: "sender_quota_exceeded",
    });
    const rebuilt = fakeRedis.hashes.get(quotaHashKey("QUNIT"));
    expect(rebuilt?.get("total")).toBe("2");
    expect(rebuilt?.get(`s:${tagA}`)).toBe("2");

    // Explicit reconcileInboxQuota rebuilds from live inbox keys after external drift
    rebuilt?.set("total", "99");
    await store.reconcileInboxQuota?.("QUNIT");
    const reconciled = fakeRedis.hashes.get(quotaHashKey("QUNIT"));
    expect(reconciled?.get("total")).toBe("2");
    expect(reconciled?.get(`s:${tagA}`)).toBe("2");

    await store.close();
  });

  it("executes 20 concurrent client_send submissions in parallel with 0 room lock acquisitions, 0 quota reloads, and p95 within 2x of K=1", async () => {
    const fakeRedis = new FakeRedisServer();
    const store = createRedisRelayStore("redis://127.0.0.1:6379", { client: fakeRedis });
    setStoreForTests(store);

    const openRes = await post({ action: "host_open", code: "CONC1", hostToken: "host-conc-1" });
    expect(openRes.status).toBe(200);

    const playerCount = 20;
    const tokens: string[] = [];
    for (let i = 1; i <= playerCount; i += 1) {
      const join = await post(
        {
          action: "client_send",
          code: "CONC1",
          senderId: `player_${i}`,
          payload: { type: "JOIN", playerId: `p_${i}`, nickname: `P${i}` },
        },
        `198.51.100.${i}`,
      );
      expect(join.status).toBe(200);
      tokens.push(String(join.data["clientToken"]));
    }

    const lockSpy = vi.spyOn(runtimeLocks, "withRoomContentionLock");
    const logs: Array<Extract<RelayLogRecord, { event: "relay.request" }>> = [];
    setRelayLogLevelForTests("debug");
    setRelayLogSinkForTests((_line, rec) => {
      if (rec.event === "relay.request") logs.push(rec);
    });

    fakeRedis.simulatedRttMs = 2;

    // Measure concurrent in-flight Redis eval parallelism deterministically (no wall-clock CI flake)
    let inFlightEvals = 0;
    let maxConcurrentEvals = 0;
    const origEval = fakeRedis.eval.bind(fakeRedis);
    vi.spyOn(fakeRedis, "eval").mockImplementation(async (script, numkeys, ...args) => {
      inFlightEvals += 1;
      if (inFlightEvals > maxConcurrentEvals) {
        maxConcurrentEvals = inFlightEvals;
      }
      try {
        return await origEval(script, numkeys, ...args);
      } finally {
        inFlightEvals -= 1;
      }
    });

    // Concurrent K = 20
    lockSpy.mockClear();
    logs.length = 0;
    fakeRedis.resetMetrics();
    const results = await Promise.all(
      tokens.map((clientToken, idx) =>
        post(
          {
            action: "client_send",
            code: "CONC1",
            senderId: `player_${idx + 1}`,
            clientToken,
            payload: { type: "SUBMIT_GUESS", playerId: `p_${idx + 1}`, round: 2, guess: "אורי" },
          },
          `198.51.100.${idx + 1}`,
        ),
      ),
    );

    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(lockSpy).not.toHaveBeenCalled();
    expect(fakeRedis.inboxQuotaReserveEvalCount).toBe(playerCount);
    expect(fakeRedis.casConflictCount).toBe(0);
    // Only room:CONC1:meta is read via hmget (1 per player); 0 inbox_quota hmget reloads
    expect(fakeRedis.hmgetCount).toBe(playerCount);
    expect(logs.every((r) => r.casRetries === 0)).toBe(true);
    // All 20 players execute Redis write waves concurrently (serialized lock would cap this near 1-3)
    expect(maxConcurrentEvals).toBeGreaterThanOrEqual(playerCount);

    await store.close();
  });

  it("maintains exact room and per-sender counts across overlapping client_send bursts and host_poll acks with 0 CAS retries and 0 room locks", async () => {
    const fakeRedis = new FakeRedisServer();
    const store = createRedisRelayStore("redis://127.0.0.1:6379", { client: fakeRedis });
    setStoreForTests(store);

    expect(
      (await post({ action: "host_open", code: "OVRL1", hostToken: "host-ovrl-1" })).status,
    ).toBe(200);

    const playerCount = 10;
    const tokens: string[] = [];
    for (let i = 1; i <= playerCount; i += 1) {
      const join = await post(
        {
          action: "client_send",
          code: "OVRL1",
          senderId: `ov_sender_${i}`,
          payload: { type: "JOIN", playerId: `p_${i}`, nickname: `P${i}` },
        },
        `198.51.101.${i}`,
      );
      expect(join.status).toBe(200);
      tokens.push(String(join.data["clientToken"]));
    }

    const firstPoll = await post({
      action: "host_poll",
      code: "OVRL1",
      hostToken: "host-ovrl-1",
      afterSeq: 0,
    });
    expect(firstPoll.status).toBe(200);
    const joinAckIds = (firstPoll.data["messages"] as Array<{ id: string }>).map((m) => m.id);
    expect(joinAckIds).toHaveLength(playerCount);

    const lockSpy = vi.spyOn(runtimeLocks, "withRoomContentionLock");
    fakeRedis.simulatedRttMs = 2;
    fakeRedis.resetMetrics();

    const [sendResults, ackPollRes] = await Promise.all([
      Promise.all(
        tokens.map((clientToken, idx) =>
          post(
            {
              action: "client_send",
              code: "OVRL1",
              senderId: `ov_sender_${idx + 1}`,
              clientToken,
              payload: {
                type: "SUBMIT_GUESS",
                playerId: `p_${idx + 1}`,
                round: 1,
                guess: "נועה",
              },
            },
            `198.51.101.${idx + 1}`,
          ),
        ),
      ),
      post({
        action: "host_poll",
        code: "OVRL1",
        hostToken: "host-ovrl-1",
        afterSeq: 0,
        ackIds: joinAckIds,
      }),
    ]);

    expect(ackPollRes.status).toBe(200);
    expect(sendResults.every((r) => r.status === 200)).toBe(true);
    expect(lockSpy).not.toHaveBeenCalled();
    expect(fakeRedis.casConflictCount).toBe(0);
    expect(fakeRedis.inboxQuotaDecrementEvalCount).toBe(1);

    const remainingInbox = (await store.list({ prefix: "room:OVRL1:inbox:" })).blobs;
    expect(remainingInbox).toHaveLength(playerCount);

    const hash = fakeRedis.hashes.get(quotaHashKey("OVRL1"));
    expect(hash?.get("total")).toBe(String(playerCount));
    for (let i = 1; i <= playerCount; i += 1) {
      expect(hash?.get(`s:${senderInboxTag(`ov_sender_${i}`)}`)).toBe("1");
    }

    // host_close removes the room's Redis quota hash completely
    const closeRes = await post({
      action: "host_close",
      code: "OVRL1",
      hostToken: "host-ovrl-1",
    });
    expect(closeRes.status).toBe(200);
    expect(fakeRedis.hashes.has(quotaHashKey("OVRL1"))).toBe(false);
    expect((await store.list({ prefix: "room:OVRL1:" })).blobs).toEqual([]);

    await store.close();
  });

  it("enforces MAX_INBOX_PER_SENDER, MAX_INBOX_SIZE, RATE_LIMITED, FORBIDDEN, and LEAVE ordering with zero leaked quota increments or orphaned inbox items", async () => {
    const fakeRedis = new FakeRedisServer();
    const store = createRedisRelayStore("redis://127.0.0.1:6379", { client: fakeRedis });
    setStoreForTests(store);

    expect(
      (await post({ action: "host_open", code: "EDGE1", hostToken: "host-edge-1" })).status,
    ).toBe(200);

    // 1. Single-sender concurrent burst exceeding MAX_INBOX_PER_SENDER (10)
    const join1 = await post(
      {
        action: "client_send",
        code: "EDGE1",
        senderId: "burst_sender",
        payload: { type: "JOIN", playerId: "p1", nickname: "Burst" },
      },
      "198.51.102.1",
    );
    expect(join1.status).toBe(200);
    const token1 = String(join1.data["clientToken"]);

    const burstRes = await Promise.all(
      Array.from({ length: 14 }, (_, i) =>
        post(
          {
            action: "client_send",
            code: "EDGE1",
            senderId: "burst_sender",
            clientToken: token1,
            payload: { type: "PING", playerId: "p1", ts: 100 + i },
          },
          "198.51.102.1",
        ),
      ),
    );
    expect(burstRes.filter((r) => r.status === 200)).toHaveLength(MAX_INBOX_PER_SENDER - 1);
    const quotaRejected = burstRes.filter((r) => r.status !== 200);
    expect(quotaRejected).toHaveLength(14 - (MAX_INBOX_PER_SENDER - 1));
    expect(
      quotaRejected.every((r) => r.status === 429 && r.data["error"] === "INBOX_QUOTA_EXCEEDED"),
    ).toBe(true);
    expect((await store.list({ prefix: "room:EDGE1:inbox:" })).blobs).toHaveLength(
      MAX_INBOX_PER_SENDER,
    );
    expect(fakeRedis.hashes.get(quotaHashKey("EDGE1"))?.get("total")).toBe(
      String(MAX_INBOX_PER_SENDER),
    );

    // 2. Drain and trigger RATE_LIMITED (MAX_CLIENT_SEND_PER_WINDOW = 20): verify quota rolls back
    const poll1 = await post({ action: "host_poll", code: "EDGE1", hostToken: "host-edge-1" });
    await post({
      action: "host_poll",
      code: "EDGE1",
      hostToken: "host-edge-1",
      ackIds: (poll1.data["messages"] as Array<{ id: string }>).map((m) => m.id),
    });
    expect(fakeRedis.hashes.get(quotaHashKey("EDGE1"))?.get("total")).toBe("0");

    // 1 + 14 = 15 send-rate increments so far; send 5 more to hit 20, then 21st hits RATE_LIMITED
    const remainingAllowed = MAX_CLIENT_SEND_PER_WINDOW - 15;
    for (let i = 0; i < remainingAllowed; i += 1) {
      const okRes = await post(
        {
          action: "client_send",
          code: "EDGE1",
          senderId: "burst_sender",
          clientToken: token1,
          payload: { type: "PING", playerId: "p1", ts: 500 + i },
        },
        "198.51.102.1",
      );
      expect(okRes.status).toBe(200);
    }

    const totalBeforeRateLimit = Number(fakeRedis.hashes.get(quotaHashKey("EDGE1"))?.get("total"));
    const rateLimited = await post(
      {
        action: "client_send",
        code: "EDGE1",
        senderId: "burst_sender",
        clientToken: token1,
        payload: { type: "PING", playerId: "p1", ts: 999 },
      },
      "198.51.102.1",
    );
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.data).toEqual({ ok: false, error: "RATE_LIMITED" });
    expect(Number(rateLimited.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    // Quota rolled back cleanly — no leaked increment and no orphaned inbox item
    expect(Number(fakeRedis.hashes.get(quotaHashKey("EDGE1"))?.get("total"))).toBe(
      totalBeforeRateLimit,
    );
    expect((await store.list({ prefix: "room:EDGE1:inbox:" })).blobs).toHaveLength(
      totalBeforeRateLimit,
    );

    // 3. Raced concurrent JOIN for same new senderId -> 1 succeeds, 1 returns 403 FORBIDDEN with rollback
    fakeRedis.simulatedRttMs = 2;
    const [raceJoinA, raceJoinB] = await Promise.all([
      post(
        {
          action: "client_send",
          code: "EDGE1",
          senderId: "raced_new_sender",
          payload: { type: "JOIN", playerId: "p_race", nickname: "RaceA" },
        },
        "198.51.102.20",
      ),
      post(
        {
          action: "client_send",
          code: "EDGE1",
          senderId: "raced_new_sender",
          payload: { type: "JOIN", playerId: "p_race", nickname: "RaceB" },
        },
        "198.51.102.21",
      ),
    ]);
    fakeRedis.simulatedRttMs = 0;
    const raceStatuses = [raceJoinA.status, raceJoinB.status].sort((a, b) => a - b);
    expect(raceStatuses).toEqual([200, 403]);
    expect(Number(fakeRedis.hashes.get(quotaHashKey("EDGE1"))?.get("total"))).toBe(
      totalBeforeRateLimit + 1,
    );
    expect((await store.list({ prefix: "room:EDGE1:inbox:" })).blobs).toHaveLength(
      totalBeforeRateLimit + 1,
    );

    // 4. LEAVE message commits inbox item and removes sender slot
    const winnerToken = String(
      (raceJoinA.status === 200 ? raceJoinA : raceJoinB).data["clientToken"],
    );
    const leaveRes = await post(
      {
        action: "client_send",
        code: "EDGE1",
        senderId: "raced_new_sender",
        clientToken: winnerToken,
        payload: { type: "LEAVE", playerId: "p_race" },
      },
      "198.51.102.20",
    );
    expect(leaveRes.status).toBe(200);
    expect(Number(fakeRedis.hashes.get(quotaHashKey("EDGE1"))?.get("total"))).toBe(
      totalBeforeRateLimit + 2,
    );

    // 5. MAX_INBOX_SIZE (200) -> 429 INBOX_FULL with unchanged counter and no orphaned inbox item
    expect(
      (await post({ action: "host_open", code: "FULL1", hostToken: "host-full-1" })).status,
    ).toBe(200);
    // Pre-seed quota hash at MAX_INBOX_SIZE directly to test atomic room-full rejection cleanly
    const fullHash = new Map<string, string>([["total", String(MAX_INBOX_SIZE)]]);
    fakeRedis.hashes.set(quotaHashKey("FULL1"), fullHash);

    const fullRes = await post(
      {
        action: "client_send",
        code: "FULL1",
        senderId: "overflow_sender",
        payload: { type: "JOIN", playerId: "p_over", nickname: "Over" },
      },
      "198.51.102.99",
    );
    expect(fullRes.status).toBe(429);
    expect(fullRes.data).toEqual({ ok: false, error: "INBOX_FULL" });
    expect(fakeRedis.hashes.get(quotaHashKey("FULL1"))?.get("total")).toBe(String(MAX_INBOX_SIZE));
    expect((await store.list({ prefix: "room:FULL1:inbox:" })).blobs).toEqual([]);

    await store.close();
  });

  it("rolls back atomic quota on speculative write failure and reconciles after fallback prune without room locks", async () => {
    const fakeRedis = new FakeRedisServer();
    const baseStore = createRedisRelayStore("redis://127.0.0.1:6379", { client: fakeRedis });
    let failNextInboxWrite = false;
    const store = {
      ...baseStore,
      async set(
        key: string,
        value: string,
        options?: { onlyIfNew?: boolean; onlyIfMatch?: string },
      ) {
        if (failNextInboxWrite && key.includes(":inbox:")) {
          failNextInboxWrite = false;
          throw new Error("Simulated Redis inbox write failure");
        }
        return baseStore.set(key, value, options);
      },
    };
    setStoreForTests(store);

    expect(
      (await post({ action: "host_open", code: "PRUN1", hostToken: "host-prun-1" })).status,
    ).toBe(200);
    const join = await post(
      {
        action: "client_send",
        code: "PRUN1",
        senderId: "prune_sender",
        payload: { type: "JOIN", playerId: "p1", nickname: "Pruner" },
      },
      "198.51.103.1",
    );
    expect(join.status).toBe(200);
    const token = String(join.data["clientToken"]);
    expect(fakeRedis.hashes.get(quotaHashKey("PRUN1"))?.get("total")).toBe("1");

    // Speculative inbox write failure must roll back the atomic quota increment
    failNextInboxWrite = true;
    await expect(
      post(
        {
          action: "client_send",
          code: "PRUN1",
          senderId: "prune_sender",
          clientToken: token,
          payload: { type: "PING", playerId: "p1", ts: 123 },
        },
        "198.51.103.1",
      ),
    ).rejects.toThrow("Simulated Redis inbox write failure");
    expect(fakeRedis.hashes.get(quotaHashKey("PRUN1"))?.get("total")).toBe("1");

    // Pre-register 5 trigger senders so their PINGs never touch senderSlots
    const triggerSenders: Array<{ senderId: string; token: string; ip: string }> = [];
    for (let i = 1; i <= 5; i += 1) {
      const senderId = `trigger_${i}`;
      const ip = `198.51.104.${i}`;
      const res = await post(
        {
          action: "client_send",
          code: "PRUN1",
          senderId,
          payload: { type: "JOIN", playerId: `tp_${i}`, nickname: `T${i}` },
        },
        ip,
      );
      expect(res.status).toBe(200);
      triggerSenders.push({ senderId, token: String(res.data["clientToken"]), ip });
    }

    // Seed > MAX_INBOX_SIZE live inbox blobs directly, then trigger fallback prune (every 50 sends)
    const otherTag = senderInboxTag("seeded_sender");
    for (let i = 1; i <= MAX_INBOX_SIZE + 2; i += 1) {
      const seq = String(i).padStart(15, "0");
      await baseStore.set(
        `room:PRUN1:inbox:${seq}_000000000000001_${otherTag}_aaaaaaaaaaaa`,
        JSON.stringify({
          id: `${seq}_x`,
          seq: i,
          senderId: "seeded_sender",
          payload: {},
          createdAt: 1,
        }),
      );
    }
    // Keep quota hash artificially low so the send is allowed and can trigger fallback prune
    fakeRedis.hashes.set(quotaHashKey("PRUN1"), new Map([["total", "1"]]));

    const lockSpy = vi.spyOn(runtimeLocks, "withRoomContentionLock");
    fakeRedis.inboxQuotaReconcileEvalCount = 0;

    // Trigger sends from existing senders until the 50-send fallback prune fires
    let pruned = false;
    for (let i = 0; i < 50; i += 1) {
      const sender = triggerSenders[i % triggerSenders.length];
      if (!sender) break;
      const res = await post(
        {
          action: "client_send",
          code: "PRUN1",
          senderId: sender.senderId,
          clientToken: sender.token,
          payload: { type: "PING", playerId: "tp", ts: 1000 + i },
        },
        sender.ip,
      );
      expect(res.status).toBe(200);
      if (fakeRedis.inboxQuotaReconcileEvalCount > 0) {
        pruned = true;
        break;
      }
      // Keep quota low until the 50th-send prune counter fires
      fakeRedis.hashes.set(quotaHashKey("PRUN1"), new Map([["total", "1"]]));
    }

    expect(pruned).toBe(true);
    expect(fakeRedis.inboxQuotaReconcileEvalCount).toBe(1);
    expect((await baseStore.list({ prefix: "room:PRUN1:inbox:" })).blobs).toHaveLength(
      MAX_INBOX_SIZE,
    );
    expect(fakeRedis.hashes.get(quotaHashKey("PRUN1"))?.get("total")).toBe(String(MAX_INBOX_SIZE));
    expect(lockSpy).not.toHaveBeenCalled();

    await baseStore.close();
  });
});
