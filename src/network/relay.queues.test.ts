import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sanitizeRoomForPeer } from "@/engine/room";
import type { HostToClientMessage } from "@/types";
import {
  type BlobGetWithMetadataResult,
  type BlobListResult,
  type BlobSetOptions,
  type BlobStoreLike,
  type BlobWriteResult,
  clearPresenceCacheForTests,
  resetMemoryStoreForTests,
  setStoreForTests,
} from "../../server/room";
import { flushAsync, makeRelayFetch, makeRoom } from "../../tests/helpers/relayTestHarness";
import { createHostTransport } from "./hostTransport";
import { BROADCAST_CHANNEL_NAME, type FetchLike, type PeerLike } from "./protocol";

describe("Netlify HTTPS Relay (/api/room) — synchronous broadcast coalescing", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetMemoryStoreForTests();
  });

  it("coalesces synchronous back-to-back host.broadcast calls into single-flight POSTs and stores the highest room.version", async () => {
    const baseFetch = makeRelayFetch();
    let inFlightBroadcasts = 0;
    let maxInFlightBroadcasts = 0;
    const sentBroadcastVersions: number[] = [];
    const pendingBroadcastGates: Array<() => void> = [];

    const gatedFetch: FetchLike = async (input, init) => {
      if (typeof init?.body === "string") {
        const parsed = JSON.parse(init.body) as Record<string, unknown>;
        if (parsed["action"] === "host_broadcast") {
          inFlightBroadcasts += 1;
          maxInFlightBroadcasts = Math.max(maxInFlightBroadcasts, inFlightBroadcasts);
          const baseRoom = parsed["baseRoom"] as { version?: number } | undefined;
          if (typeof baseRoom?.version === "number") {
            sentBroadcastVersions.push(baseRoom.version);
          }
          await new Promise<void>((resolve) => {
            pendingBroadcastGates.push(resolve);
          });
          try {
            return await baseFetch(input, init);
          } finally {
            inFlightBroadcasts -= 1;
          }
        }
      }
      return baseFetch(input, init);
    };

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: gatedFetch,
        relayPollIntervalMs: 200,
      },
    );

    host.start("COAL1");
    await flushAsync();

    const joinRes = await baseFetch("/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "client_send",
        code: "COAL1",
        senderId: "sender_alice",
        payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
      }),
    });
    const aliceToken = ((await joinRes.json()) as { clientToken: string }).clientToken;

    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    // Fire three synchronous back-to-back broadcasts while POST #1 is still in flight
    const roomV10 = makeRoom("COAL1");
    roomV10.version = 10;
    const roomV11 = makeRoom("COAL1");
    roomV11.version = 11;
    const roomV12 = makeRoom("COAL1");
    roomV12.version = 12;

    host.broadcast(roomV10, sanitizeRoomForPeer);
    host.broadcast(roomV11, sanitizeRoomForPeer);
    host.broadcast(roomV12, sanitizeRoomForPeer);
    await flushAsync();

    // Only 1 host_broadcast POST may be in flight at any time
    expect(maxInFlightBroadcasts).toBe(1);
    expect(inFlightBroadcasts).toBe(1);
    expect(pendingBroadcastGates).toHaveLength(1);
    expect(sentBroadcastVersions).toEqual([10]);

    // Release POST #1 -> queued v11 was coalesced into v12, so POST #2 sends v12
    pendingBroadcastGates.shift()!();
    await flushAsync();

    expect(maxInFlightBroadcasts).toBe(1);
    expect(inFlightBroadcasts).toBe(1);
    expect(pendingBroadcastGates).toHaveLength(1);
    expect(sentBroadcastVersions).toEqual([10, 12]);

    // Release POST #2 -> queue drains cleanly
    pendingBroadcastGates.shift()!();
    await flushAsync();

    expect(inFlightBroadcasts).toBe(0);
    expect(maxInFlightBroadcasts).toBe(1);

    // Server stored the highest version (12)
    const pollRes = await baseFetch("/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "client_poll",
        code: "COAL1",
        senderId: "sender_alice",
        clientToken: aliceToken,
        afterSeq: 0,
      }),
    });
    const pollData = (await pollRes.json()) as {
      roomSync: { room: { version: number } } | null;
    };
    expect(pollData.roomSync?.room.version).toBe(12);

    host.dispose();
  });
});

describe("HostTransport per-sender relay send queues", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetMemoryStoreForTests();
  });

  function createDeferred<T = void>(): {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (reason?: unknown) => void;
  } {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function okJsonResponse(body: Record<string, unknown> = { ok: true }): Response {
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  it("does not let a stalled host_send for sender A block JOIN_ACK or PONG for sender B", async () => {
    const senderADeferred = createDeferred<Response>();
    const completedForB: HostToClientMessage[] = [];
    let pollCount = 0;

    const customFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        action: string;
        targetSenderId?: string;
        payload?: HostToClientMessage;
      };
      if (body.action === "host_open") {
        return okJsonResponse({ ok: true });
      }
      if (body.action === "host_poll") {
        pollCount += 1;
        if (pollCount === 1) {
          return okJsonResponse({
            ok: true,
            messages: [
              {
                id: "m1",
                seq: 1,
                senderId: "sender_a",
                payload: { type: "JOIN", playerId: "p_a", nickname: "אליס" },
              },
              {
                id: "m2",
                seq: 2,
                senderId: "sender_b",
                payload: { type: "JOIN", playerId: "p_b", nickname: "בוב" },
              },
              {
                id: "m3",
                seq: 3,
                senderId: "sender_b",
                payload: { type: "PING", playerId: "p_b", ts: 42 },
              },
            ],
            presence: {},
          });
        }
        return okJsonResponse({ ok: true, messages: [], presence: {} });
      }
      if (body.action === "host_send") {
        if (body.targetSenderId === "sender_a") {
          return senderADeferred.promise;
        }
        if (body.targetSenderId === "sender_b" && body.payload) {
          completedForB.push(body.payload);
          return okJsonResponse({ ok: true });
        }
      }
      return okJsonResponse({ ok: true });
    };

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: customFetch,
        relayPollIntervalMs: 0,
      },
    );

    host.start("HOL01");
    await flushAsync(60);

    // Sender B receives both JOIN_ACK and PONG even while sender A's host_send is still stalled
    expect(completedForB.map((m) => m.type)).toEqual(["JOIN_ACK", "PONG"]);
    expect(host.relayPendingSendQueueCount).toBe(1);

    // Once sender A settles, no queue entries remain
    senderADeferred.resolve(okJsonResponse({ ok: true }));
    await flushAsync();
    expect(host.relayPendingSendQueueCount).toBe(0);

    host.dispose();
  });

  it("preserves strict per-sender FIFO order for multiple replies to the same sender", async () => {
    const startedOrder: string[] = [];
    const inFlightDeferreds: Array<ReturnType<typeof createDeferred<Response>>> = [];
    let senderAInFlight = 0;
    let senderAPeakInFlight = 0;
    let pollCount = 0;

    const customFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        action: string;
        targetSenderId?: string;
        payload?: HostToClientMessage;
      };
      if (body.action === "host_open") {
        return okJsonResponse({ ok: true });
      }
      if (body.action === "host_poll") {
        pollCount += 1;
        if (pollCount === 1) {
          return okJsonResponse({
            ok: true,
            messages: [
              {
                id: "f1",
                seq: 1,
                senderId: "sender_fifo",
                payload: { type: "JOIN", playerId: "p_fifo", nickname: "פיפו" },
              },
              {
                id: "f2",
                seq: 2,
                senderId: "sender_fifo",
                payload: { type: "PING", playerId: "p_fifo", ts: 101 },
              },
              {
                id: "f3",
                seq: 3,
                senderId: "sender_fifo",
                payload: { type: "PING", playerId: "p_fifo", ts: 102 },
              },
              {
                id: "f4",
                seq: 4,
                senderId: "sender_fifo",
                payload: { type: "PING", playerId: "p_fifo", ts: 103 },
              },
            ],
            presence: {},
          });
        }
        return okJsonResponse({ ok: true, messages: [], presence: {} });
      }
      if (body.action === "host_send" && body.targetSenderId === "sender_fifo" && body.payload) {
        senderAInFlight += 1;
        senderAPeakInFlight = Math.max(senderAPeakInFlight, senderAInFlight);
        const label = body.payload.type === "PONG" ? `PONG:${body.payload.ts}` : body.payload.type;
        startedOrder.push(label);
        const d = createDeferred<Response>();
        inFlightDeferreds.push(d);
        try {
          return await d.promise;
        } finally {
          senderAInFlight -= 1;
        }
      }
      return okJsonResponse({ ok: true });
    };

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: customFetch,
        relayPollIntervalMs: 0,
      },
    );

    host.start("FIFO1");
    await flushAsync();

    // Only the first message (JOIN_ACK) should have started
    expect(startedOrder).toEqual(["JOIN_ACK"]);
    expect(inFlightDeferreds).toHaveLength(1);

    // Resolve each in turn and verify strict FIFO progression with zero overlap
    for (let i = 0; i < 4; i += 1) {
      inFlightDeferreds[i]!.resolve(okJsonResponse({ ok: true }));
      await flushAsync();
    }

    expect(startedOrder).toEqual(["JOIN_ACK", "PONG:101", "PONG:102", "PONG:103"]);
    expect(senderAPeakInFlight).toBe(1);
    expect(host.relayPendingSendQueueCount).toBe(0);

    host.dispose();
  });

  it("caps peak in-flight host_send concurrency at 6 by default, clamps relayMaxConcurrentSends >= 1, and releases slots on error", async () => {
    const runBurst = async (
      relayMaxConcurrentSends?: number,
      failSenders = new Set<string>(),
    ): Promise<{ peakInFlight: number; completedSenders: string[] }> => {
      let inFlight = 0;
      let peakInFlight = 0;
      const completedSenders: string[] = [];
      let pollCount = 0;

      const customFetch: FetchLike = async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          action: string;
          targetSenderId?: string;
        };
        if (body.action === "host_open") {
          return okJsonResponse({ ok: true });
        }
        if (body.action === "host_poll") {
          pollCount += 1;
          if (pollCount === 1) {
            return okJsonResponse({
              ok: true,
              messages: Array.from({ length: 14 }, (_, idx) => ({
                id: `b_${idx}`,
                seq: idx + 1,
                senderId: `sender_${idx}`,
                payload: { type: "JOIN", playerId: `p_${idx}`, nickname: `שחקן_${idx}` },
              })),
              presence: {},
            });
          }
          return okJsonResponse({ ok: true, messages: [], presence: {} });
        }
        if (body.action === "host_send" && body.targetSenderId) {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          try {
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 50);
            });
            if (failSenders.has(body.targetSenderId)) {
              throw new Error("Transient relay failure");
            }
            completedSenders.push(body.targetSenderId);
            return okJsonResponse({ ok: true });
          } finally {
            inFlight -= 1;
          }
        }
        return okJsonResponse({ ok: true });
      };

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: () => {
            throw new Error("PeerJS blocked");
          },
          broadcastChannelFactory: () => null,
          relayFetch: customFetch,
          relayPollIntervalMs: 0,
          relayMaxConcurrentSends,
        },
      );

      host.start("CAP01");
      await flushAsync();
      await vi.advanceTimersByTimeAsync(1_000);
      await flushAsync();
      expect(host.relayPendingSendQueueCount).toBe(0);
      host.dispose();
      return { peakInFlight, completedSenders };
    };

    // Default cap = 6, even when 3 requests throw transient errors
    const defaultResult = await runBurst(undefined, new Set(["sender_0", "sender_2", "sender_5"]));
    expect(defaultResult.peakInFlight).toBe(6);
    expect(defaultResult.completedSenders).toHaveLength(11);

    // Values < 1 clamp to 1
    const clampedResult = await runBurst(0);
    expect(clampedResult.peakInFlight).toBe(1);
    expect(clampedResult.completedSenders).toHaveLength(14);
  });

  it("cleans up queue entries after kickPeer and cancels pending semaphore waiters on dispose", async () => {
    const deferredsBySender = new Map<string, ReturnType<typeof createDeferred<Response>>>();
    const sentPayloads: Array<{ targetSenderId: string; type: string }> = [];
    let pollCount = 0;

    const customFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        action: string;
        targetSenderId?: string;
        payload?: HostToClientMessage;
      };
      if (body.action === "host_open") {
        return okJsonResponse({ ok: true });
      }
      if (body.action === "host_poll") {
        pollCount += 1;
        if (pollCount === 1) {
          return okJsonResponse({
            ok: true,
            messages: [
              {
                id: "k1",
                seq: 1,
                senderId: "sender_kick",
                payload: { type: "JOIN", playerId: "p_kick", nickname: "בועט" },
              },
            ],
            presence: {},
          });
        }
        return okJsonResponse({ ok: true, messages: [], presence: {} });
      }
      if (body.action === "host_send" && body.targetSenderId && body.payload) {
        sentPayloads.push({ targetSenderId: body.targetSenderId, type: body.payload.type });
        const d = deferredsBySender.get(body.targetSenderId);
        if (d) {
          return d.promise;
        }
        return okJsonResponse({ ok: true });
      }
      return okJsonResponse({ ok: true });
    };

    const host1 = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: customFetch,
        relayPollIntervalMs: 0,
      },
    );

    host1.start("KCK01");
    await flushAsync();
    expect(host1.relayPendingSendQueueCount).toBe(0);

    // Kick peer -> KICKED is sent and queue entry is removed once settled
    const kickDeferred = createDeferred<Response>();
    deferredsBySender.set("sender_kick", kickDeferred);
    host1.kickPeer("p_kick", "הוסרת");
    await flushAsync();
    expect(host1.relayPendingSendQueueCount).toBe(1);
    expect(sentPayloads).toContainEqual({ targetSenderId: "sender_kick", type: "KICKED" });

    kickDeferred.resolve(okJsonResponse({ ok: true }));
    await flushAsync();
    expect(host1.relayPendingSendQueueCount).toBe(0);
    host1.dispose();

    // Now test dispose() cancelling queued sends waiting behind the semaphore
    const inFlightDeferreds: Array<ReturnType<typeof createDeferred<Response>>> = [];
    const dispatchedSenders: string[] = [];
    let pollCount2 = 0;

    const disposeFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        action: string;
        targetSenderId?: string;
      };
      if (body.action === "host_open") {
        return okJsonResponse({ ok: true });
      }
      if (body.action === "host_poll") {
        pollCount2 += 1;
        if (pollCount2 === 1) {
          return okJsonResponse({
            ok: true,
            messages: Array.from({ length: 12 }, (_, idx) => ({
              id: `d_${idx}`,
              seq: idx + 1,
              senderId: `disp_sender_${idx}`,
              payload: { type: "JOIN", playerId: `p_disp_${idx}`, nickname: `שחקן_${idx}` },
            })),
            presence: {},
          });
        }
        return okJsonResponse({ ok: true, messages: [], presence: {} });
      }
      if (body.action === "host_send" && body.targetSenderId) {
        dispatchedSenders.push(body.targetSenderId);
        const d = createDeferred<Response>();
        inFlightDeferreds.push(d);
        return d.promise;
      }
      return okJsonResponse({ ok: true });
    };

    const host2 = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: disposeFetch,
        relayPollIntervalMs: 0,
      },
    );

    host2.start("DSP01");
    await flushAsync();

    // First 6 are in-flight, remaining 6 are queued behind the semaphore
    expect(dispatchedSenders).toHaveLength(6);
    expect(host2.relayPendingSendQueueCount).toBe(12);

    // Dispose clears queue immediately and wakes pending waiters so they exit without sending
    host2.dispose();
    expect(host2.relayPendingSendQueueCount).toBe(0);

    for (const d of inFlightDeferreds) {
      d.resolve(okJsonResponse({ ok: true }));
    }
    await flushAsync();

    // None of the 6 queued sends should have executed postRelayJson
    expect(dispatchedSenders).toHaveLength(6);
    expect(host2.relayPendingSendQueueCount).toBe(0);
  });

  it("reduces 20-player join burst dispatch latency at 150 ms RTT from ~3,000 ms (serialized) to ~600 ms (6 concurrent)", async () => {
    const PLAYER_COUNT = 20;
    const MOCK_RTT_MS = 150;

    const measureJoinBurst = async (
      relayMaxConcurrentSends?: number,
    ): Promise<{ elapsedMs: number; peakInFlight: number; completed: number }> => {
      let inFlight = 0;
      let peakInFlight = 0;
      let completed = 0;
      let burstStartTime = 0;
      let burstEndTime = 0;
      let pollCount = 0;

      const customFetch: FetchLike = async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          action: string;
          targetSenderId?: string;
        };
        if (body.action === "host_open") {
          return okJsonResponse({ ok: true });
        }
        if (body.action === "host_poll") {
          pollCount += 1;
          if (pollCount === 1) {
            burstStartTime = Date.now();
            return okJsonResponse({
              ok: true,
              messages: Array.from({ length: PLAYER_COUNT }, (_, idx) => ({
                id: `j_${idx}`,
                seq: idx + 1,
                senderId: `burst_sender_${idx}`,
                payload: {
                  type: "JOIN",
                  playerId: `p_burst_${idx}`,
                  nickname: `שחקן_${idx}`,
                },
              })),
              presence: {},
            });
          }
          return okJsonResponse({ ok: true, messages: [], presence: {} });
        }
        if (body.action === "host_send") {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          try {
            await new Promise<void>((resolve) => {
              setTimeout(resolve, MOCK_RTT_MS);
            });
            completed += 1;
            burstEndTime = Date.now();
            return okJsonResponse({ ok: true });
          } finally {
            inFlight -= 1;
          }
        }
        return okJsonResponse({ ok: true });
      };

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: () => {
            throw new Error("PeerJS blocked");
          },
          broadcastChannelFactory: () => null,
          relayFetch: customFetch,
          relayPollIntervalMs: 0,
          relayMaxConcurrentSends,
        },
      );

      host.start("BST20");
      await flushAsync();
      await vi.advanceTimersByTimeAsync(PLAYER_COUNT * MOCK_RTT_MS + 500);
      await flushAsync();
      expect(host.relayPendingSendQueueCount).toBe(0);
      host.dispose();

      return {
        elapsedMs: burstEndTime - burstStartTime,
        peakInFlight,
        completed,
      };
    };

    const serialized = await measureJoinBurst(1);
    const concurrent = await measureJoinBurst();

    expect(serialized.completed).toBe(PLAYER_COUNT);
    expect(serialized.peakInFlight).toBe(1);
    expect(serialized.elapsedMs).toBe(PLAYER_COUNT * MOCK_RTT_MS); // 3,000 ms

    expect(concurrent.completed).toBe(PLAYER_COUNT);
    expect(concurrent.peakInFlight).toBe(6);
    expect(concurrent.elapsedMs).toBe(Math.ceil(PLAYER_COUNT / 6) * MOCK_RTT_MS); // 600 ms
  });
});

describe("Host poll/sweep batch broadcast coalescing", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetMemoryStoreForTests();
    clearPresenceCacheForTests();
  });

  afterEach(() => {
    setStoreForTests(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetMemoryStoreForTests();
    clearPresenceCacheForTests();
  });

  function createCountingBlobStore() {
    const data = new Map<string, { value: string; etag: string }>();
    let etagCounter = 0;
    const ops = {
      get: 0,
      getWithMetadata: 0,
      set: 0,
      delete: 0,
      list: 0,
    };

    const resetCounts = () => {
      ops.get = 0;
      ops.getWithMetadata = 0;
      ops.set = 0;
      ops.delete = 0;
      ops.list = 0;
    };

    const store: BlobStoreLike = {
      async get(key: string): Promise<string | null> {
        ops.get += 1;
        return data.get(key)?.value ?? null;
      },
      async getWithMetadata(key: string): Promise<BlobGetWithMetadataResult | null> {
        ops.getWithMetadata += 1;
        const entry = data.get(key);
        if (!entry) return null;
        return { data: entry.value, etag: entry.etag };
      },
      async set(key: string, value: string, options?: BlobSetOptions): Promise<BlobWriteResult> {
        ops.set += 1;
        const existing = data.get(key);
        if (options?.onlyIfNew && existing !== undefined) {
          return { modified: false };
        }
        if (options?.onlyIfMatch !== undefined && existing?.etag !== options.onlyIfMatch) {
          return { modified: false };
        }
        etagCounter += 1;
        data.set(key, { value, etag: `"cnt-${etagCounter}"` });
        return { modified: true };
      },
      async delete(key: string): Promise<void> {
        ops.delete += 1;
        data.delete(key);
      },
      async list(options?: { prefix?: string }): Promise<BlobListResult> {
        ops.list += 1;
        const prefix = options?.prefix ?? "";
        const keys: string[] = [];
        for (const key of data.keys()) {
          if (!prefix || key.startsWith(prefix)) {
            keys.push(key);
          }
        }
        keys.sort();
        return { blobs: keys.map((key) => ({ key })) };
      },
    };

    return {
      store,
      resetCounts,
      getCounts: () => ({
        ...ops,
        reads: ops.get + ops.getWithMetadata,
        writes: ops.set + ops.delete,
        total: ops.get + ops.getWithMetadata + ops.set + ops.delete + ops.list,
      }),
    };
  }

  it.each([1, 2, 5, 10])(
    "coalesces a host_poll batch of K=%i SUBMIT_GUESS messages into 1 host_broadcast and 4 Blobs ops",
    async (k) => {
      const counting = createCountingBlobStore();
      setStoreForTests(counting.store);
      const baseFetch = makeRelayFetch();

      let trackingBroadcasts = false;
      let broadcastCalls = 0;
      let lastBroadcastVersion = 0;
      let broadcastBlobReads = 0;
      let broadcastBlobWrites = 0;
      let broadcastBlobTotal = 0;

      const instrumentedFetch: FetchLike = async (input, init) => {
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : null;
        if (trackingBroadcasts && body?.["action"] === "host_broadcast") {
          broadcastCalls += 1;
          const baseRoom = body["baseRoom"] as { version?: number } | undefined;
          if (typeof baseRoom?.version === "number") {
            lastBroadcastVersion = baseRoom.version;
          }
          counting.resetCounts();
          const res = await baseFetch(input, init);
          const counts = counting.getCounts();
          broadcastBlobReads += counts.reads;
          broadcastBlobWrites += counts.writes;
          broadcastBlobTotal += counts.total;
          return res;
        }
        return baseFetch(input, init);
      };

      const code = `BCH${String(k).padStart(2, "0")}`;
      const room = makeRoom(code);
      room.phase = "input";
      room.round = 1;
      room.players = {};
      room.submissions = { 1: {} };
      room.submittedPlayerIds = [];
      room.version = 1;

      const onBatchStart = vi.fn();
      const onBatchEnd = vi.fn();

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onBatchStart,
          onBatchEnd,
          onClientJoin: (playerId, nickname) => {
            room.players[playerId] = {
              id: playerId,
              nickname,
              score: 0,
              isBot: false,
              isHost: false,
              connected: true,
              joinedMidRound: false,
              streak: 0,
              validRounds: 0,
              firstPlaceCount: 0,
              bestRarityCount: null,
            };
            room.version += 1;
            host.broadcast(room, sanitizeRoomForPeer);
            return {
              accepted: true,
              assignedNickname: nickname,
              room: sanitizeRoomForPeer(room, playerId),
            };
          },
          onClientSubmit: (playerId, round, guess) => {
            const roundSubs = room.submissions[round] ?? {};
            roundSubs[playerId] = {
              playerId,
              rawName: guess,
              normalizedName: guess,
              submittedAt: Date.now(),
            };
            room.submissions[round] = roundSubs;
            if (!room.submittedPlayerIds.includes(playerId)) {
              room.submittedPlayerIds = [...room.submittedPlayerIds, playerId];
            }
            room.version += 1;
            host.broadcast(room, sanitizeRoomForPeer);
          },
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: () => {
            throw new Error("PeerJS blocked");
          },
          broadcastChannelFactory: () => null,
          relayFetch: instrumentedFetch,
          relayPollIntervalMs: 200,
        },
      );

      host.start(code);
      await flushAsync();

      // Join K players first
      const clientTokens: string[] = [];
      for (let i = 1; i <= k; i += 1) {
        const res = await baseFetch("/api/room", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "client_send",
            code,
            senderId: `sender_${i}`,
            payload: { type: "JOIN", playerId: `p_${i}`, nickname: `שחקן${i}` },
          }),
        });
        const data = (await res.json()) as { clientToken: string };
        clientTokens.push(data.clientToken);
      }

      await vi.advanceTimersByTimeAsync(250);
      await flushAsync();

      const versionBeforeGuesses = room.version;
      trackingBroadcasts = true;
      onBatchStart.mockClear();
      onBatchEnd.mockClear();

      // Queue K SUBMIT_GUESS messages before the next host_poll tick
      for (let i = 1; i <= k; i += 1) {
        await baseFetch("/api/room", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "client_send",
            code,
            senderId: `sender_${i}`,
            clientToken: clientTokens[i - 1],
            payload: { type: "SUBMIT_GUESS", playerId: `p_${i}`, round: 1, guess: `שם${i}` },
          }),
        });
      }

      // Trigger one host_poll batch carrying all K messages
      await vi.advanceTimersByTimeAsync(250);
      await flushAsync();

      expect(broadcastCalls).toBe(1);
      expect(lastBroadcastVersion).toBe(versionBeforeGuesses + k);
      expect(room.submittedPlayerIds).toHaveLength(k);
      expect(broadcastBlobReads).toBe(3);
      expect(broadcastBlobWrites).toBe(2);
      expect(broadcastBlobTotal).toBe(5);
      expect(onBatchStart).toHaveBeenCalledTimes(1);
      expect(onBatchEnd).toHaveBeenCalledTimes(1);

      // Verify a relay client receives the final room version with all K submissions recorded
      const clientPollRes = await baseFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "client_poll",
          code,
          senderId: "sender_1",
          clientToken: clientTokens[0],
          afterSeq: 0,
        }),
      });
      const clientPollData = (await clientPollRes.json()) as {
        roomSync: { room: { version: number; submittedPlayerIds: string[] } } | null;
      };
      expect(clientPollData.roomSync?.room.version).toBe(versionBeforeGuesses + k);
      expect(clientPollData.roomSync?.room.submittedPlayerIds).toHaveLength(k);

      host.dispose();
    },
  );

  it("coalesces simultaneous JOINs in one host_poll batch: K JOIN_ACKs, complete senderToPlayerId, 1 host_broadcast", async () => {
    const baseFetch = makeRelayFetch();
    const joinAckTargets: string[] = [];
    const broadcastPayloads: Array<{
      version: number;
      senderToPlayerId: Record<string, string>;
      playerIds: string[];
    }> = [];

    const spyFetch: FetchLike = async (input, init) => {
      if (typeof init?.body === "string") {
        const body = JSON.parse(init.body) as Record<string, unknown>;
        if (body["action"] === "host_send") {
          const payload = body["payload"] as { type?: string } | undefined;
          if (payload?.type === "JOIN_ACK" && typeof body["targetSenderId"] === "string") {
            joinAckTargets.push(body["targetSenderId"]);
          }
        } else if (body["action"] === "host_broadcast") {
          const baseRoom = body["baseRoom"] as {
            version: number;
            players: Record<string, unknown>;
          };
          broadcastPayloads.push({
            version: baseRoom.version,
            senderToPlayerId: body["senderToPlayerId"] as Record<string, string>,
            playerIds: Object.keys(baseRoom.players),
          });
        }
      }
      return baseFetch(input, init);
    };

    const code = "JOIN4";
    const room = makeRoom(code);
    room.phase = "lobby";
    room.players = {};
    room.version = 1;

    const onBatchStart = vi.fn();
    const onBatchEnd = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onBatchStart,
        onBatchEnd,
        onClientJoin: (playerId, nickname) => {
          room.players[playerId] = {
            id: playerId,
            nickname,
            score: 0,
            isBot: false,
            isHost: false,
            connected: true,
            joinedMidRound: false,
            streak: 0,
            validRounds: 0,
            firstPlaceCount: 0,
            bestRarityCount: null,
          };
          room.version += 1;
          host.broadcast(room, sanitizeRoomForPeer);
          return {
            accepted: true,
            assignedNickname: nickname,
            room: sanitizeRoomForPeer(room, playerId),
          };
        },
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: spyFetch,
        relayPollIntervalMs: 200,
      },
    );

    host.start(code);
    await flushAsync();
    onBatchStart.mockClear();
    onBatchEnd.mockClear();

    for (let i = 1; i <= 4; i += 1) {
      await baseFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "client_send",
          code,
          senderId: `sender_j${i}`,
          payload: { type: "JOIN", playerId: `p_j${i}`, nickname: `מצטרף${i}` },
        }),
      });
    }

    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    expect(joinAckTargets).toHaveLength(4);
    expect(new Set(joinAckTargets)).toEqual(
      new Set(["sender_j1", "sender_j2", "sender_j3", "sender_j4"]),
    );
    expect(broadcastPayloads).toHaveLength(1);
    expect(broadcastPayloads[0]?.version).toBe(5);
    expect(broadcastPayloads[0]?.senderToPlayerId).toEqual({
      sender_j1: "p_j1",
      sender_j2: "p_j2",
      sender_j3: "p_j3",
      sender_j4: "p_j4",
    });
    expect(broadcastPayloads[0]?.playerIds).toHaveLength(4);
    expect(onBatchStart).toHaveBeenCalledTimes(1);
    expect(onBatchEnd).toHaveBeenCalledTimes(1);

    host.dispose();
  });

  it("coalesces PeerJS and BroadcastChannel SYNC_ROOM fan-out to 1 per peer per relay batch", async () => {
    const baseFetch = makeRelayFetch();
    let broadcastCalls = 0;
    const spyFetch: FetchLike = async (input, init) => {
      if (typeof init?.body === "string") {
        const body = JSON.parse(init.body) as Record<string, unknown>;
        if (body["action"] === "host_broadcast") {
          broadcastCalls += 1;
        }
      }
      return baseFetch(input, init);
    };

    // Minimal PeerJS mock
    const peerListeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const mockPeer = {
      destroyed: false,
      on(event: string, cb: (...args: unknown[]) => void) {
        const list = peerListeners.get(event) ?? [];
        list.push(cb);
        peerListeners.set(event, list);
      },
      destroy: vi.fn(),
    } as unknown as PeerLike;
    const connListeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const peerSent: HostToClientMessage[] = [];
    const mockConn = {
      open: true,
      on(event: string, cb: (...args: unknown[]) => void) {
        const list = connListeners.get(event) ?? [];
        list.push(cb);
        connListeners.set(event, list);
      },
      send(data: unknown) {
        peerSent.push(data as HostToClientMessage);
      },
      close: vi.fn(),
    };

    // Minimal BroadcastChannel mock
    const bcPosted: Array<{ direction: string; targetId?: string; payload?: HostToClientMessage }> =
      [];
    let bcOnMessage: ((ev: { data: unknown }) => void) | null = null;
    const mockBc = {
      name: BROADCAST_CHANNEL_NAME,
      get onmessage() {
        return bcOnMessage;
      },
      set onmessage(fn: ((ev: { data: unknown }) => void) | null) {
        bcOnMessage = fn;
      },
      postMessage(data: unknown) {
        bcPosted.push(
          data as { direction: string; targetId?: string; payload?: HostToClientMessage },
        );
      },
      close: vi.fn(),
    };

    const code = "MIX01";
    const room = makeRoom(code);
    room.phase = "input";
    room.round = 1;
    room.players = {};
    room.submissions = { 1: {} };
    room.submittedPlayerIds = [];
    room.version = 1;

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (playerId, nickname) => {
          room.players[playerId] = {
            id: playerId,
            nickname,
            score: 0,
            isBot: false,
            isHost: false,
            connected: true,
            joinedMidRound: false,
            streak: 0,
            validRounds: 0,
            firstPlaceCount: 0,
            bestRarityCount: null,
          };
          room.version += 1;
          host.broadcast(room, sanitizeRoomForPeer);
          return {
            accepted: true,
            assignedNickname: nickname,
            room: sanitizeRoomForPeer(room, playerId),
          };
        },
        onClientSubmit: (playerId, round, guess) => {
          const roundSubs = room.submissions[round] ?? {};
          roundSubs[playerId] = {
            playerId,
            rawName: guess,
            normalizedName: guess,
            submittedAt: Date.now(),
          };
          room.submissions[round] = roundSubs;
          room.submittedPlayerIds = [...room.submittedPlayerIds, playerId];
          room.version += 1;
          host.broadcast(room, sanitizeRoomForPeer);
        },
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => mockPeer,
        eagerPeerFallback: true,
        broadcastChannelFactory: () => mockBc,
        relayFetch: spyFetch,
        relayPollIntervalMs: 200,
      },
    );

    host.start(code);
    await flushAsync();

    // Connect 1 PeerJS player
    for (const cb of peerListeners.get("open") ?? []) cb();
    for (const cb of peerListeners.get("connection") ?? []) cb(mockConn);
    for (const cb of connListeners.get("data") ?? []) {
      cb({ type: "JOIN", playerId: "p_peer", nickname: "פיר" });
    }

    // Connect 1 BroadcastChannel local-tab player
    mockBc.onmessage?.({
      data: {
        channel: BROADCAST_CHANNEL_NAME,
        roomCode: code,
        direction: "c2h",
        senderId: "local_tab_1",
        payload: { type: "JOIN", playerId: "p_local", nickname: "טאב" },
      },
    });

    // Connect 3 Relay players
    const tokens: string[] = [];
    for (let i = 1; i <= 3; i += 1) {
      const res = await baseFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "client_send",
          code,
          senderId: `relay_s${i}`,
          payload: { type: "JOIN", playerId: `p_r${i}`, nickname: `ריליי${i}` },
        }),
      });
      tokens.push(((await res.json()) as { clientToken: string }).clientToken);
    }

    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    // Clear counters before the 3-guess relay batch
    peerSent.length = 0;
    bcPosted.length = 0;
    broadcastCalls = 0;
    const versionBefore = room.version;

    for (let i = 1; i <= 3; i += 1) {
      await baseFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "client_send",
          code,
          senderId: `relay_s${i}`,
          clientToken: tokens[i - 1],
          payload: { type: "SUBMIT_GUESS", playerId: `p_r${i}`, round: 1, guess: `ניחוש${i}` },
        }),
      });
    }

    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    const peerSyncs = peerSent.filter((m) => m.type === "SYNC_ROOM");
    const bcSyncs = bcPosted.filter(
      (e) =>
        e.direction === "h2c" && e.targetId === "local_tab_1" && e.payload?.type === "SYNC_ROOM",
    );

    expect(peerSyncs).toHaveLength(1);
    expect(peerSyncs[0]?.type === "SYNC_ROOM" && peerSyncs[0].room.version).toBe(versionBefore + 3);
    expect(bcSyncs).toHaveLength(1);
    expect(bcSyncs[0]?.payload?.type === "SYNC_ROOM" && bcSyncs[0].payload.room.version).toBe(
      versionBefore + 3,
    );
    expect(broadcastCalls).toBe(1);

    host.dispose();
  });

  it("coalesces multi-player sweepExpiredRelaySenders disconnects and recovers cleanly if a batch callback throws", async () => {
    const baseFetch = makeRelayFetch();
    let broadcastCalls = 0;
    const spyFetch: FetchLike = async (input, init) => {
      if (typeof init?.body === "string") {
        const body = JSON.parse(init.body) as Record<string, unknown>;
        if (body["action"] === "host_broadcast") {
          broadcastCalls += 1;
        }
      }
      return baseFetch(input, init);
    };

    const code = "SWP01";
    const room = makeRoom(code);
    room.phase = "lobby";
    room.players = {};
    room.version = 1;

    const disconnectedIds: string[] = [];
    let shouldThrowOnSubmit = false;
    const onBatchStart = vi.fn();
    const onBatchEnd = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onBatchStart,
        onBatchEnd,
        onClientJoin: (playerId, nickname) => {
          room.players[playerId] = {
            id: playerId,
            nickname,
            score: 0,
            isBot: false,
            isHost: false,
            connected: true,
            joinedMidRound: false,
            streak: 0,
            validRounds: 0,
            firstPlaceCount: 0,
            bestRarityCount: null,
          };
          room.version += 1;
          host.broadcast(room, sanitizeRoomForPeer);
          return {
            accepted: true,
            assignedNickname: nickname,
            room: sanitizeRoomForPeer(room, playerId),
          };
        },
        onClientSubmit: () => {
          if (shouldThrowOnSubmit) {
            throw new Error("simulated callback failure");
          }
          room.version += 1;
          host.broadcast(room, sanitizeRoomForPeer);
        },
        onClientLeave: vi.fn(),
        onPeerDisconnected: (playerId) => {
          disconnectedIds.push(playerId);
          if (room.players[playerId]) {
            room.players[playerId].connected = false;
          }
          room.version += 1;
          host.broadcast(room, sanitizeRoomForPeer);
        },
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: spyFetch,
        relayPollIntervalMs: 200,
        relayClientTimeoutMs: 1_000,
        relayLivenessSweepIntervalMs: 250,
      },
    );

    host.start(code);
    await flushAsync();

    // Join 3 relay players
    const tokens: string[] = [];
    for (let i = 1; i <= 3; i += 1) {
      const res = await baseFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "client_send",
          code,
          senderId: `swp_s${i}`,
          payload: { type: "JOIN", playerId: `p_swp_${i}`, nickname: `שחקן${i}` },
        }),
      });
      tokens.push(((await res.json()) as { clientToken: string }).clientToken);
    }

    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    // Keep player 3 alive with a poll/ping while players 1 and 2 expire together
    await vi.advanceTimersByTimeAsync(600);
    await baseFetch("/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "client_send",
        code,
        senderId: "swp_s3",
        clientToken: tokens[2],
        payload: { type: "PING", playerId: "p_swp_3", ts: Date.now() },
      }),
    });
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    broadcastCalls = 0;
    onBatchStart.mockClear();
    onBatchEnd.mockClear();

    // Advance past timeout for players 1 & 2 (player 3 still fresh)
    await vi.advanceTimersByTimeAsync(300);
    await flushAsync();

    expect(new Set(disconnectedIds)).toEqual(new Set(["p_swp_1", "p_swp_2"]));
    expect(broadcastCalls).toBe(1);
    expect(onBatchStart).toHaveBeenCalledTimes(1);
    expect(onBatchEnd).toHaveBeenCalledTimes(1);

    // Now verify exception safety: a throwing callback does not leave batch suppression stuck
    shouldThrowOnSubmit = true;
    await baseFetch("/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "client_send",
        code,
        senderId: "swp_s3",
        clientToken: tokens[2],
        payload: { type: "SUBMIT_GUESS", playerId: "p_swp_3", round: 1, guess: "אדם" },
      }),
    });
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    // Subsequent direct host.broadcast must still dispatch immediately
    broadcastCalls = 0;
    room.version += 1;
    host.broadcast(room, sanitizeRoomForPeer);
    await flushAsync();
    expect(broadcastCalls).toBe(1);

    host.dispose();
  });
});
