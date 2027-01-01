// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { post } from "../../tests/helpers/serverRoomTestHarness";
import handler, {
  type BlobGetWithMetadataResult,
  type BlobListResult,
  type BlobSetOptions,
  type BlobStoreLike,
  type BlobWriteResult,
  getRoomStoreHealthMetadata,
  listMemoryStoreKeysForTests,
  MAX_INBOX_PER_SENDER,
  resetMemoryStoreForTests,
  setMaxMemoryRoomsForTests,
  setStoreForTests,
} from "../room";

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
