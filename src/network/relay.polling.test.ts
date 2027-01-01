import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sanitizeRoomForPeer } from "@/engine/room";
import {
  type BlobGetWithMetadataResult,
  type BlobListResult,
  type BlobSetOptions,
  type BlobStoreLike,
  type BlobWriteResult,
  clearPresenceCacheForTests,
  getMemoryStoreSetCountForTests,
  resetMemoryStoreForTests,
  setStoreForTests,
} from "../../server/room";
import { flushAsync, makeRelayFetch, makeRoom } from "../../tests/helpers/relayTestHarness";
import { createClientTransport } from "./clientTransport";
import { createHostTransport } from "./hostTransport";
import {
  DEFAULT_RELAY_CLIENT_TIMEOUT_MS,
  DEFAULT_RELAY_HIDDEN_POLL_INTERVAL_MS,
  DEFAULT_RELAY_POLL_INTERVAL_MS,
  type FetchLike,
} from "./protocol";
import { createRelayPollController } from "./transportHelpers";

describe("Netlify HTTPS Relay (/api/room) — presence throttling", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetMemoryStoreForTests();
  });

  it("throttles presence blob writes on frequent client_poll ticks", async () => {
    const relayFetch = makeRelayFetch();
    const post = async (body: Record<string, unknown>) => {
      const res = await relayFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    };

    await post({ action: "host_open", code: "PRSN1", hostToken: "tok" });
    const reg = await post({
      action: "client_send",
      code: "PRSN1",
      senderId: "s_1",
      payload: { type: "JOIN", playerId: "p_1", nickname: "אליס" },
    });
    const clientToken = reg.data["clientToken"] as string;
    expect(typeof clientToken).toBe("string");

    // Advance past initial presence throttle window so the first client_poll writes presence
    vi.advanceTimersByTime(3_000);
    const setsBeforePoll = getMemoryStoreSetCountForTests();

    // First client_poll writes presence + persisted client token timestamps
    const firstPoll = await post({
      action: "client_poll",
      code: "PRSN1",
      senderId: "s_1",
      clientToken,
      afterSeq: 0,
    });
    expect(firstPoll.status).toBe(200);
    expect(getMemoryStoreSetCountForTests()).toBe(setsBeforePoll + 2);

    // Next 3 polls within 3s (750ms, 1500ms, 2250ms) do NOT write presence again
    for (let i = 0; i < 3; i += 1) {
      vi.advanceTimersByTime(750);
      await post({
        action: "client_poll",
        code: "PRSN1",
        senderId: "s_1",
        clientToken,
        afterSeq: 0,
      });
    }
    expect(getMemoryStoreSetCountForTests()).toBe(setsBeforePoll + 2);

    // After 3s total elapsed, next client_poll writes updated presence + token timestamps
    vi.advanceTimersByTime(750);
    await post({
      action: "client_poll",
      code: "PRSN1",
      senderId: "s_1",
      clientToken,
      afterSeq: 0,
    });
    expect(getMemoryStoreSetCountForTests()).toBe(setsBeforePoll + 4);
  });

  it("enforces 3s presence throttling and clean key replacement across cross-instance cache misses", async () => {
    const backing = new Map<string, { value: string; etag: string }>();
    let etagCounter = 0;
    const ops: Array<{ op: "get" | "getWithMetadata" | "set" | "delete" | "list"; key: string }> =
      [];

    const trackedStore: BlobStoreLike = {
      async get(key) {
        ops.push({ op: "get", key });
        return backing.get(key)?.value ?? null;
      },
      async getWithMetadata(key) {
        ops.push({ op: "getWithMetadata", key });
        const entry = backing.get(key);
        return entry ? { data: entry.value, etag: entry.etag } : null;
      },
      async set(key, value, options) {
        ops.push({ op: "set", key });
        const existing = backing.get(key);
        if (options?.onlyIfNew && existing) {
          return { modified: false };
        }
        if (options?.onlyIfMatch !== undefined && existing?.etag !== options.onlyIfMatch) {
          return { modified: false };
        }
        etagCounter += 1;
        backing.set(key, { value, etag: `"t-${etagCounter}"` });
        return { modified: true };
      },
      async delete(key) {
        ops.push({ op: "delete", key });
        backing.delete(key);
      },
      async list(options) {
        const prefix = options?.prefix ?? "";
        ops.push({ op: "list", key: prefix });
        const blobs: Array<{ key: string }> = [];
        for (const key of backing.keys()) {
          if (!prefix || key.startsWith(prefix)) {
            blobs.push({ key });
          }
        }
        blobs.sort((a, b) => a.key.localeCompare(b.key));
        return { blobs };
      },
    };

    setStoreForTests(trackedStore);
    const relayFetch = makeRelayFetch();
    const post = async (body: Record<string, unknown>) => {
      const res = await relayFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    };

    await post({ action: "host_open", code: "XINST", hostToken: "host-tok" });

    // Initial join writes ClientTokenEntry once (no redundant token write during registration)
    ops.length = 0;
    const joinTs = Date.now();
    const reg = await post({
      action: "client_send",
      code: "XINST",
      senderId: "s_1",
      payload: { type: "JOIN", playerId: "p_1", nickname: "אליס" },
    });
    expect(reg.status).toBe(200);
    const clientToken = reg.data["clientToken"] as string;
    const tokenKey = "room:XINST:client:s_1";
    expect(ops.filter((o) => o.op === "set" && o.key === tokenKey)).toHaveLength(1);
    const initialTokenEntry = JSON.parse(backing.get(tokenKey)!.value) as {
      token: string;
      createdAt: number;
      lastPresenceAt: number;
      lastPolledAt?: number;
    };
    expect(initialTokenEntry.token).toBe(clientToken);
    expect(initialTokenEntry.createdAt).toBe(joinTs);
    expect(initialTokenEntry.lastPresenceAt).toBe(joinTs);
    expect(initialTokenEntry.lastPolledAt).toBeUndefined();

    // First client_poll within 3s on a cold instance records lastPolledAt in place on both presence and token
    clearPresenceCacheForTests();
    vi.advanceTimersByTime(750);
    const firstPollTs = Date.now();
    ops.length = 0;
    const firstPoll = await post({
      action: "client_poll",
      code: "XINST",
      senderId: "s_1",
      clientToken,
      afterSeq: 0,
    });
    expect(firstPoll.status).toBe(200);
    expect(
      ops
        .filter((o) => o.op === "set" && !o.key.includes(":ratelimit:"))
        .map((o) => o.key)
        .sort(),
    ).toEqual([tokenKey, `room:XINST:presence:s_1:${joinTs}`]);
    expect(ops.filter((o) => o.op === "delete")).toHaveLength(0);
    const afterFirstPollToken = JSON.parse(backing.get(tokenKey)!.value) as {
      token: string;
      createdAt: number;
      lastPresenceAt: number;
      lastPolledAt?: number;
    };
    expect(afterFirstPollToken).toEqual({
      token: clientToken,
      createdAt: joinTs,
      lastPresenceAt: joinTs,
      lastPolledAt: firstPollTs,
    });

    // Next two cold-instance polls within 3s of joinTs produce zero sets and zero deletes
    for (let i = 0; i < 2; i += 1) {
      clearPresenceCacheForTests();
      vi.advanceTimersByTime(750);
      ops.length = 0;
      const throttled = await post({
        action: "client_poll",
        code: "XINST",
        senderId: "s_1",
        clientToken,
        afterSeq: 0,
      });
      expect(throttled.status).toBe(200);
      expect(ops.filter((o) => o.op === "set" && !o.key.includes(":ratelimit:"))).toHaveLength(0);
      expect(ops.filter((o) => o.op === "delete")).toHaveLength(0);
    }

    // After 3s from joinTs, a cold-instance poll writes a new presence key, updates token, and deletes joinTs key
    clearPresenceCacheForTests();
    vi.advanceTimersByTime(750);
    const poll1Ts = Date.now();
    expect(poll1Ts - joinTs).toBe(3_000);
    ops.length = 0;
    const poll1 = await post({
      action: "client_poll",
      code: "XINST",
      senderId: "s_1",
      clientToken,
      afterSeq: 0,
    });
    expect(poll1.status).toBe(200);
    expect(
      ops
        .filter((o) => o.op === "set" && !o.key.includes(":ratelimit:"))
        .map((o) => o.key)
        .sort(),
    ).toEqual([tokenKey, `room:XINST:presence:s_1:${poll1Ts}`]);
    expect(ops.filter((o) => o.op === "delete").map((o) => o.key)).toEqual([
      `room:XINST:presence:s_1:${joinTs}`,
    ]);
    expect(JSON.parse(backing.get(tokenKey)!.value)).toEqual({
      token: clientToken,
      createdAt: joinTs,
      lastPresenceAt: poll1Ts,
      lastPolledAt: poll1Ts,
    });

    // Two consecutive cold-instance polls within 3s of poll1Ts produce zero sets and zero deletes
    for (let i = 0; i < 2; i += 1) {
      clearPresenceCacheForTests();
      vi.advanceTimersByTime(750);
      ops.length = 0;
      const throttled = await post({
        action: "client_poll",
        code: "XINST",
        senderId: "s_1",
        clientToken,
        afterSeq: 0,
      });
      expect(throttled.status).toBe(200);
      expect(ops.filter((o) => o.op === "set" && !o.key.includes(":ratelimit:"))).toHaveLength(0);
      expect(ops.filter((o) => o.op === "delete")).toHaveLength(0);
    }

    // After 3s from poll1Ts, a cold-instance poll deletes poll1Ts (NOT stale joinTs) and writes poll2Ts
    clearPresenceCacheForTests();
    vi.advanceTimersByTime(1_500);
    const poll2Ts = Date.now();
    expect(poll2Ts - poll1Ts).toBe(3_000);
    ops.length = 0;
    const poll2 = await post({
      action: "client_poll",
      code: "XINST",
      senderId: "s_1",
      clientToken,
      afterSeq: 0,
    });
    expect(poll2.status).toBe(200);
    expect(
      ops
        .filter((o) => o.op === "set" && !o.key.includes(":ratelimit:"))
        .map((o) => o.key)
        .sort(),
    ).toEqual([tokenKey, `room:XINST:presence:s_1:${poll2Ts}`]);
    expect(ops.filter((o) => o.op === "delete").map((o) => o.key)).toEqual([
      `room:XINST:presence:s_1:${poll1Ts}`,
    ]);

    // host_poll sees exactly one presence key and performs zero presence gets or orphan deletes
    ops.length = 0;
    const hostPoll = await post({
      action: "host_poll",
      code: "XINST",
      hostToken: "host-tok",
      afterSeq: 0,
    });
    expect(hostPoll.status).toBe(200);
    expect(hostPoll.data["presence"]).toEqual({ s_1: poll2Ts });
    expect([...backing.keys()].filter((k) => k.startsWith("room:XINST:presence:"))).toEqual([
      `room:XINST:presence:s_1:${poll2Ts}`,
    ]);
    expect(ops.filter((o) => o.op === "get" && o.key.includes(":presence:"))).toHaveLength(0);
    expect(ops.filter((o) => o.op === "delete" && o.key.includes(":presence:"))).toHaveLength(0);
  });

  it("prefers newer ClientTokenEntry timestamps over stale warm-instance senderPresenceCache entries", async () => {
    const backing = new Map<string, { value: string; etag: string }>();
    let etagCounter = 0;
    const ops: Array<{ op: "get" | "getWithMetadata" | "set" | "delete" | "list"; key: string }> =
      [];

    const trackedStore: BlobStoreLike = {
      async get(key) {
        ops.push({ op: "get", key });
        return backing.get(key)?.value ?? null;
      },
      async getWithMetadata(key) {
        ops.push({ op: "getWithMetadata", key });
        const entry = backing.get(key);
        return entry ? { data: entry.value, etag: entry.etag } : null;
      },
      async set(key, value, options) {
        ops.push({ op: "set", key });
        const existing = backing.get(key);
        if (options?.onlyIfNew && existing) {
          return { modified: false };
        }
        if (options?.onlyIfMatch !== undefined && existing?.etag !== options.onlyIfMatch) {
          return { modified: false };
        }
        etagCounter += 1;
        backing.set(key, { value, etag: `"w-${etagCounter}"` });
        return { modified: true };
      },
      async delete(key) {
        ops.push({ op: "delete", key });
        backing.delete(key);
      },
      async list(options) {
        const prefix = options?.prefix ?? "";
        ops.push({ op: "list", key: prefix });
        const blobs: Array<{ key: string }> = [];
        for (const key of backing.keys()) {
          if (!prefix || key.startsWith(prefix)) {
            blobs.push({ key });
          }
        }
        blobs.sort((a, b) => a.key.localeCompare(b.key));
        return { blobs };
      },
    };

    setStoreForTests(trackedStore);
    const relayFetch = makeRelayFetch();
    const post = async (body: Record<string, unknown>) => {
      const res = await relayFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    };

    await post({ action: "host_open", code: "WARM1", hostToken: "host-tok" });
    const joinTs = Date.now();
    const reg = await post({
      action: "client_send",
      code: "WARM1",
      senderId: "s_1",
      payload: { type: "JOIN", playerId: "p_1", nickname: "אליס" },
    });
    const clientToken = reg.data["clientToken"] as string;
    const tokenKey = "room:WARM1:client:s_1";

    // Instance A handles a poll at T1 = joinTs + 3000, warming its local senderPresenceCache
    vi.advanceTimersByTime(3_000);
    const t1 = Date.now();
    await post({
      action: "client_poll",
      code: "WARM1",
      senderId: "s_1",
      clientToken,
      afterSeq: 0,
    });

    // Simulate Instance B handling a poll at T2 = T1 + 3000 without updating Instance A's cache
    vi.advanceTimersByTime(3_000);
    const t2 = Date.now();
    backing.delete(`room:WARM1:presence:s_1:${t1}`);
    backing.set(`room:WARM1:presence:s_1:${t2}`, {
      value: JSON.stringify({ senderId: "s_1", lastSeen: t2, lastPolledAt: t2 }),
      etag: '"inst-b-presence"',
    });
    backing.set(tokenKey, {
      value: JSON.stringify({
        token: clientToken,
        createdAt: joinTs,
        lastPresenceAt: t2,
        lastPolledAt: t2,
      }),
      etag: '"inst-b-token"',
    });

    // Client returns to warm Instance A 750ms later (cache still has T1, which is 3750ms old)
    vi.advanceTimersByTime(750);
    ops.length = 0;
    const warmPoll = await post({
      action: "client_poll",
      code: "WARM1",
      senderId: "s_1",
      clientToken,
      afterSeq: 0,
    });
    expect(warmPoll.status).toBe(200);
    expect(ops.filter((o) => o.op === "set" && !o.key.includes(":ratelimit:"))).toHaveLength(0);
    expect(ops.filter((o) => o.op === "delete")).toHaveLength(0);

    // After 3s from T2, Instance A writes T3 and deletes T2 (NOT stale cached T1)
    vi.advanceTimersByTime(2_250);
    const t3 = Date.now();
    expect(t3 - t2).toBe(3_000);
    ops.length = 0;
    const afterWindowPoll = await post({
      action: "client_poll",
      code: "WARM1",
      senderId: "s_1",
      clientToken,
      afterSeq: 0,
    });
    expect(afterWindowPoll.status).toBe(200);
    expect(
      ops
        .filter((o) => o.op === "set" && !o.key.includes(":ratelimit:"))
        .map((o) => o.key)
        .sort(),
    ).toEqual([tokenKey, `room:WARM1:presence:s_1:${t3}`]);
    expect(ops.filter((o) => o.op === "delete").map((o) => o.key)).toEqual([
      `room:WARM1:presence:s_1:${t2}`,
    ]);
    expect(JSON.parse(backing.get(tokenKey)!.value)).toEqual({
      token: clientToken,
      createdAt: joinTs,
      lastPresenceAt: t3,
      lastPolledAt: t3,
    });
    expect([...backing.keys()].filter((k) => k.startsWith("room:WARM1:presence:"))).toEqual([
      `room:WARM1:presence:s_1:${t3}`,
    ]);
  });
});

describe("Visibility-aware relay polling backoff", () => {
  function setDocumentVisibility(state: DocumentVisibilityState, dispatch = true): void {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: state,
    });
    if (dispatch) {
      document.dispatchEvent(new Event("visibilitychange"));
    }
  }

  function resetDocumentVisibility(): void {
    Reflect.deleteProperty(document, "visibilityState");
  }

  beforeEach(() => {
    vi.useFakeTimers();
    resetMemoryStoreForTests();
    resetDocumentVisibility();
  });

  afterEach(() => {
    resetDocumentVisibility();
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetMemoryStoreForTests();
  });

  it("throttles client_poll and host_poll to 4,000ms when hidden (80 -> 15 req/min per tab) without false client disconnects", async () => {
    const baseFetch = makeRelayFetch();
    let clientPollCount = 0;
    let hostPollCount = 0;

    const countingFetch: FetchLike = async (input, init) => {
      if (typeof init?.body === "string") {
        const parsed = JSON.parse(init.body) as { action?: string };
        if (parsed.action === "client_poll") clientPollCount += 1;
        if (parsed.action === "host_poll") hostPollCount += 1;
      }
      return baseFetch(input, init);
    };

    const room = makeRoom("VIS01");
    const onPeerDisconnected = vi.fn();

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
          return {
            accepted: true,
            assignedNickname: nickname,
            room: sanitizeRoomForPeer(room, playerId),
          };
        },
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected,
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: countingFetch,
        relayPollIntervalMs: DEFAULT_RELAY_POLL_INTERVAL_MS,
        relayHiddenPollIntervalMs: DEFAULT_RELAY_HIDDEN_POLL_INTERVAL_MS,
        relayClientTimeoutMs: DEFAULT_RELAY_CLIENT_TIMEOUT_MS,
      },
    );

    const onJoinAck = vi.fn();
    const client = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck,
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: countingFetch,
        relayPollIntervalMs: DEFAULT_RELAY_POLL_INTERVAL_MS,
        relayHiddenPollIntervalMs: DEFAULT_RELAY_HIDDEN_POLL_INTERVAL_MS,
      },
    );

    host.start("VIS01");
    await flushAsync();
    client.connect("VIS01", "p_vis", "נראות");
    await flushAsync();

    // Let the initial visible join handshake complete
    await vi.advanceTimersByTimeAsync(DEFAULT_RELAY_POLL_INTERVAL_MS * 2);
    await flushAsync();
    expect(onJoinAck).toHaveBeenCalledWith(expect.objectContaining({ accepted: true }));

    // 1. Measure 60-second visible baseline (750ms cadence -> 80 polls/min per tab)
    clientPollCount = 0;
    hostPollCount = 0;
    await vi.advanceTimersByTimeAsync(60_000);
    await flushAsync();
    const visibleClientPolls = clientPollCount;
    const visibleHostPolls = hostPollCount;
    expect(visibleClientPolls).toBe(80);
    expect(visibleHostPolls).toBe(80);

    // 2. Switch to hidden and measure 60-second hidden window (4,000ms cadence -> 15 polls/min per tab)
    setDocumentVisibility("hidden");
    clientPollCount = 0;
    hostPollCount = 0;
    await vi.advanceTimersByTimeAsync(60_000);
    await flushAsync();
    const hiddenClientPolls = clientPollCount;
    const hiddenHostPolls = hostPollCount;

    expect(hiddenClientPolls).toBe(15);
    expect(hiddenHostPolls).toBe(15);
    expect((visibleClientPolls - hiddenClientPolls) / visibleClientPolls).toBeCloseTo(0.8125, 4);
    // 4,000ms exceeds PRESENCE_WRITE_THROTTLE_MS (3,000ms) and stays well under 12,000ms timeout
    expect(onPeerDisconnected).not.toHaveBeenCalled();

    client.dispose();
    host.dispose();
  });

  it("triggers an immediate catch-up poll on return to visible and deduplicates in-flight polls", async () => {
    const controller = createRelayPollController();
    let pollCalls = 0;
    let releaseInFlight: (() => void) | null = null;

    const pollFn = async () => {
      await controller.run(async () => {
        pollCalls += 1;
        await new Promise<void>((resolve) => {
          releaseInFlight = resolve;
        });
      });
    };

    setDocumentVisibility("hidden", false);
    controller.start(
      pollFn,
      DEFAULT_RELAY_POLL_INTERVAL_MS,
      false,
      DEFAULT_RELAY_HIDDEN_POLL_INTERVAL_MS,
    );

    // No poll at 750ms while hidden; first poll fires at 4,000ms
    await vi.advanceTimersByTimeAsync(DEFAULT_RELAY_POLL_INTERVAL_MS);
    expect(pollCalls).toBe(0);

    await vi.advanceTimersByTimeAsync(
      DEFAULT_RELAY_HIDDEN_POLL_INTERVAL_MS - DEFAULT_RELAY_POLL_INTERVAL_MS,
    );
    expect(pollCalls).toBe(1);
    expect(controller.isInFlight).toBe(true);

    // Transition to visible while a poll is already in flight -> deduplicated, no overlapping call
    setDocumentVisibility("visible");
    expect(pollCalls).toBe(1);

    // Finish the in-flight poll
    const finishFirst = releaseInFlight as (() => void) | null;
    if (finishFirst) finishFirst();
    releaseInFlight = null;
    await flushAsync();
    expect(controller.isInFlight).toBe(false);

    // Transition hidden -> visible when idle -> immediate catch-up poll fires synchronously
    setDocumentVisibility("hidden");
    expect(pollCalls).toBe(1);

    setDocumentVisibility("visible");
    expect(pollCalls).toBe(2);

    const finishSecond = releaseInFlight as (() => void) | null;
    if (finishSecond) finishSecond();
    releaseInFlight = null;
    await flushAsync();

    // Subsequent polls resume at the 750ms active cadence
    await vi.advanceTimersByTimeAsync(DEFAULT_RELAY_POLL_INTERVAL_MS);
    expect(pollCalls).toBe(3);

    const finishThird = releaseInFlight as (() => void) | null;
    if (finishThird) finishThird();
    controller.stop();
  });

  it("removes visibilitychange listeners on dispose and registers none when relayPollIntervalMs is 0", async () => {
    const addSpy = vi.spyOn(document, "addEventListener");
    const removeSpy = vi.spyOn(document, "removeEventListener");

    // 1. relayPollIntervalMs: 0 must not register any visibilitychange listener
    const controller = createRelayPollController();
    controller.start(async () => {}, 0, false, DEFAULT_RELAY_HIDDEN_POLL_INTERVAL_MS);
    expect(addSpy.mock.calls.filter(([type]) => type === "visibilitychange")).toHaveLength(0);
    controller.stop();

    // 2. Host + client transports attach and cleanly detach visibilitychange listeners on dispose()
    const relayFetch = makeRelayFetch();
    const room = makeRoom("VIS02");

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (playerId, nickname) => ({
          accepted: true,
          assignedNickname: nickname,
          room: sanitizeRoomForPeer(room, playerId),
        }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch,
        relayPollIntervalMs: DEFAULT_RELAY_POLL_INTERVAL_MS,
      },
    );

    const client = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch,
        relayPollIntervalMs: DEFAULT_RELAY_POLL_INTERVAL_MS,
      },
    );

    host.start("VIS02");
    await flushAsync();
    client.connect("VIS02", "p_clean", "ניקוי");
    await flushAsync();

    const addedBeforeDispose = addSpy.mock.calls.filter(([type]) => type === "visibilitychange");
    expect(addedBeforeDispose.length).toBeGreaterThanOrEqual(2);

    client.dispose();
    host.dispose();

    const removedAfterDispose = removeSpy.mock.calls.filter(
      ([type]) => type === "visibilitychange",
    );
    expect(removedAfterDispose).toHaveLength(addedBeforeDispose.length);
  });

  it("HostTransport.reconnect() recovers after 5 consecutive relay errors, preserves roomCode/token, resets retry counters, and republishes latest room snapshot", async () => {
    const baseFetch = makeRelayFetch();
    let failPolls = false;
    let broadcastCalls = 0;
    let lastBroadcastToken = "";
    let lastBroadcastCode = "";

    const controlledFetch: FetchLike = async (input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        action?: string;
        code?: string;
        hostToken?: string;
      };
      if (body.action === "host_poll" && failPolls) {
        return new Response(JSON.stringify({ ok: false, error: "UPSTREAM_503" }), {
          status: 503,
        });
      }
      if (body.action === "host_broadcast") {
        broadcastCalls += 1;
        lastBroadcastToken = body.hostToken ?? "";
        lastBroadcastCode = body.code ?? "";
      }
      return baseFetch(input, init);
    };

    const statuses: string[] = [];
    const host = createHostTransport(
      {
        onPeerStatusChange: (status) => statuses.push(status),
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: controlledFetch,
        relayPollIntervalMs: 200,
      },
    );

    const client = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: baseFetch,
        relayPollIntervalMs: 200,
      },
    );

    host.start("REC01");
    await flushAsync();
    expect(host.status).toBe("ready");
    const originalToken = host.relayHostToken;
    expect(originalToken.length).toBeGreaterThan(0);

    // Connect a relay guest and broadcast the active room state
    client.connect("REC01", "p_alice", "אליס");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(200);
    await flushAsync();

    const room = makeRoom("REC01");
    host.broadcast(room, sanitizeRoomForPeer);
    await flushAsync();
    const broadcastsBeforeDrop = broadcastCalls;
    expect(broadcastsBeforeDrop).toBeGreaterThanOrEqual(1);

    // Exhaust 5 consecutive relay poll errors -> offline
    failPolls = true;
    for (let i = 0; i < 5; i += 1) {
      await vi.advanceTimersByTimeAsync(200);
      await flushAsync();
    }
    expect(host.status).toBe("offline");

    // Manual reconnect while relay is still down -> returns to offline cleanly (not stuck in reconnecting)
    statuses.length = 0;
    host.reconnect();
    expect(statuses[0]).toBe("reconnecting");
    await flushAsync();
    expect(host.status).toBe("offline");

    // Network comes back -> manual reconnect restores ready, preserves roomCode & relayHostToken, and republishes latest room
    failPolls = false;
    statuses.length = 0;
    host.reconnect();
    expect(statuses[0]).toBe("reconnecting");
    await flushAsync();

    expect(host.status).toBe("ready");
    expect(statuses).toEqual(["reconnecting", "ready"]);
    expect(host.roomCode).toBe("REC01");
    expect(host.relayHostToken).toBe(originalToken);
    expect(broadcastCalls).toBeGreaterThan(broadcastsBeforeDrop);
    expect(lastBroadcastCode).toBe("REC01");
    expect(lastBroadcastToken).toBe(originalToken);

    // Confirm consecutive error counter was reset (a single 503 stays ready)
    failPolls = true;
    await vi.advanceTimersByTimeAsync(200);
    await flushAsync();
    expect(host.status).toBe("ready");

    client.dispose();
    host.dispose();
  });

  it("HostTransport.reconnect() re-opens an expired relay room after terminal 410 using the existing roomCode and relayHostToken", async () => {
    const baseFetch = makeRelayFetch();
    let force410 = false;
    let hostOpenCalls = 0;

    const controlledFetch: FetchLike = async (input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
      if (body.action === "host_open") {
        hostOpenCalls += 1;
      }
      if (body.action === "host_poll" && force410) {
        return new Response(JSON.stringify({ ok: false, error: "ROOM_CLOSED" }), {
          status: 410,
        });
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
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: controlledFetch,
        relayPollIntervalMs: 200,
      },
    );

    host.start("REC44");
    await flushAsync();
    expect(host.status).toBe("ready");
    const originalToken = host.relayHostToken;
    expect(hostOpenCalls).toBe(1);

    // Terminal 410 stops relay polling and sets offline
    force410 = true;
    await vi.advanceTimersByTimeAsync(200);
    await flushAsync();
    expect(host.status).toBe("offline");

    // Clear store so host_poll returns 404 and reconnect falls back to host_open with same code & token
    resetMemoryStoreForTests();
    force410 = false;
    host.reconnect();
    await flushAsync(80);

    expect(host.status).toBe("ready");
    expect(host.roomCode).toBe("REC44");
    expect(host.relayHostToken).toBe(originalToken);
    expect(hostOpenCalls).toBe(2);

    host.dispose();
  });

  describe("RoomMeta.broadcastVersion fast-path skip in client_poll", () => {
    function createCountingBlobStore() {
      const data = new Map<string, { value: string; etag: string }>();
      let etagCounter = 0;
      const counts = {
        get: [] as string[],
        getWithMetadata: [] as string[],
        set: [] as string[],
        delete: [] as string[],
        list: [] as string[],
      };
      let onBeforeSet:
        | ((key: string, value: string, options?: BlobSetOptions) => Promise<void> | void)
        | null = null;

      const store: BlobStoreLike = {
        async get(key: string): Promise<string | null> {
          counts.get.push(key);
          return data.get(key)?.value ?? null;
        },
        async getWithMetadata(key: string): Promise<BlobGetWithMetadataResult | null> {
          counts.getWithMetadata.push(key);
          const entry = data.get(key);
          if (!entry) return null;
          return { data: entry.value, etag: entry.etag };
        },
        async set(key: string, value: string, options?: BlobSetOptions): Promise<BlobWriteResult> {
          counts.set.push(key);
          if (onBeforeSet) {
            await onBeforeSet(key, value, options);
          }
          const existing = data.get(key);
          if (options?.onlyIfNew && existing !== undefined) {
            return { modified: false };
          }
          if (options?.onlyIfMatch !== undefined) {
            if (!existing || existing.etag !== options.onlyIfMatch) {
              return { modified: false };
            }
          }
          etagCounter += 1;
          data.set(key, { value, etag: `"cnt-${etagCounter}"` });
          return { modified: true };
        },
        async delete(key: string): Promise<void> {
          counts.delete.push(key);
          data.delete(key);
        },
        async list(options?: { prefix?: string }): Promise<BlobListResult> {
          const prefix = options?.prefix ?? "";
          counts.list.push(prefix);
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

      const resetCounts = () => {
        counts.get.length = 0;
        counts.getWithMetadata.length = 0;
        counts.set.length = 0;
        counts.delete.length = 0;
        counts.list.length = 0;
      };

      const totalOps = () =>
        counts.get.length +
        counts.getWithMetadata.length +
        counts.set.length +
        counts.delete.length +
        counts.list.length;

      return {
        store,
        data,
        counts,
        resetCounts,
        totalOps,
        setBeforeSetHook(
          hook:
            | ((key: string, value: string, options?: BlobSetOptions) => Promise<void> | void)
            | null,
        ) {
          onBeforeSet = hook;
        },
      };
    }

    async function postRelay(body: Record<string, unknown>) {
      const res = await makeRelayFetch()("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    }

    it("skips broadcast blob read on unchanged client_poll (0 broadcast gets, 3 total Blobs calls) while reading on initial/changed polls and delivering outbox messages", async () => {
      const counting = createCountingBlobStore();
      setStoreForTests(counting.store);

      await postRelay({ action: "host_open", code: "SKP01", hostToken: "host-tok" });
      const join = await postRelay({
        action: "client_send",
        code: "SKP01",
        senderId: "s_alice",
        payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
      });
      const aliceToken = join.data["clientToken"] as string;

      const room = makeRoom("SKP01");
      room.version = 5;
      const bcastRes = await postRelay({
        action: "host_broadcast",
        code: "SKP01",
        hostToken: "host-tok",
        serverNow: 100_000,
        baseRoom: sanitizeRoomForPeer(room, null),
        playerCurrentSubmissions: room.submissions[1],
        senderToPlayerId: { s_alice: "p_alice" },
      });
      expect(bcastRes.status).toBe(200);

      // Verify broadcastVersion is persisted in RoomMeta
      const rawMeta = counting.data.get("room:SKP01:meta")?.value;
      expect(rawMeta).toBeDefined();
      expect((JSON.parse(rawMeta!) as { broadcastVersion?: number }).broadcastVersion).toBe(5);

      // 1. Initial poll with omitted sinceVersion -> reads broadcastKey and returns roomSync
      counting.resetCounts();
      const initialPoll = await postRelay({
        action: "client_poll",
        code: "SKP01",
        senderId: "s_alice",
        clientToken: aliceToken,
        afterSeq: 0,
      });
      expect(initialPoll.status).toBe(200);
      expect(initialPoll.data["roomSync"]).not.toBeNull();
      expect(counting.counts.get).toContain("room:SKP01:broadcast");

      // 2. Initial poll with sinceVersion: 0 -> reads broadcastKey and returns roomSync
      counting.resetCounts();
      const zeroPoll = await postRelay({
        action: "client_poll",
        code: "SKP01",
        senderId: "s_alice",
        clientToken: aliceToken,
        afterSeq: 0,
        sinceVersion: 0,
      });
      expect(zeroPoll.status).toBe(200);
      expect(zeroPoll.data["roomSync"]).not.toBeNull();
      expect(counting.counts.get).toContain("room:SKP01:broadcast");

      // 3. Steady-state unchanged poll (sinceVersion === 5, presence throttled) -> 0 broadcast reads, 3 total Blobs ops
      counting.resetCounts();
      const unchangedPoll = await postRelay({
        action: "client_poll",
        code: "SKP01",
        senderId: "s_alice",
        clientToken: aliceToken,
        afterSeq: 0,
        sinceVersion: 5,
      });
      expect(unchangedPoll.status).toBe(200);
      expect(unchangedPoll.data["roomSync"]).toBeNull();
      expect(unchangedPoll.data["messages"]).toEqual([]);
      expect(counting.counts.get.filter((k) => k === "room:SKP01:broadcast")).toHaveLength(0);
      expect(counting.counts.getWithMetadata.filter((k) => !k.includes(":ratelimit:"))).toEqual([
        "room:SKP01:meta",
      ]);
      expect(counting.counts.get.filter((k) => !k.startsWith("ratelimit:"))).toEqual([
        "room:SKP01:client:s_alice",
      ]);
      expect(counting.counts.list).toEqual(["room:SKP01:outbox:s_alice:"]);
      expect(counting.counts.set.filter((k) => !k.includes(":ratelimit:"))).toHaveLength(0);
      expect(counting.counts.delete).toHaveLength(0);
      expect(counting.totalOps()).toBe(6);

      // 4. Unread outbox messages are still delivered during skipped-broadcast polls with 0 broadcast reads
      await postRelay({
        action: "host_send",
        code: "SKP01",
        hostToken: "host-tok",
        targetSenderId: "s_alice",
        payload: { type: "PONG", ts: 10, serverNow: 20 },
      });
      counting.resetCounts();
      const outboxPoll = await postRelay({
        action: "client_poll",
        code: "SKP01",
        senderId: "s_alice",
        clientToken: aliceToken,
        afterSeq: 0,
        sinceVersion: 5,
      });
      expect(outboxPoll.status).toBe(200);
      expect(outboxPoll.data["roomSync"]).toBeNull();
      expect(outboxPoll.data["messages"]).toHaveLength(1);
      expect(counting.counts.get.filter((k) => k === "room:SKP01:broadcast")).toHaveLength(0);

      // 5. Changed poll after host broadcasts version 6 -> reads broadcastKey and returns updated roomSync
      const roomV6 = makeRoom("SKP01");
      roomV6.version = 6;
      await postRelay({
        action: "host_broadcast",
        code: "SKP01",
        hostToken: "host-tok",
        serverNow: 101_000,
        baseRoom: sanitizeRoomForPeer(roomV6, null),
        playerCurrentSubmissions: roomV6.submissions[1],
        senderToPlayerId: { s_alice: "p_alice" },
      });
      counting.resetCounts();
      const changedPoll = await postRelay({
        action: "client_poll",
        code: "SKP01",
        senderId: "s_alice",
        clientToken: aliceToken,
        afterSeq: 0,
        sinceVersion: 5,
      });
      expect(changedPoll.status).toBe(200);
      expect(changedPoll.data["roomSync"]).not.toBeNull();
      expect((changedPoll.data["roomSync"] as { room: { version: number } }).room.version).toBe(6);
      expect(counting.counts.get.filter((k) => k === "room:SKP01:broadcast")).toHaveLength(1);
    });

    it("falls back safely for pre-existing rooms without meta.broadcastVersion and legacy perSenderRooms broadcasts", async () => {
      const counting = createCountingBlobStore();
      setStoreForTests(counting.store);

      await postRelay({ action: "host_open", code: "LEG01", hostToken: "host-tok" });
      const join = await postRelay({
        action: "client_send",
        code: "LEG01",
        senderId: "s_alice",
        payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
      });
      const aliceToken = join.data["clientToken"] as string;

      const room = makeRoom("LEG01");
      room.version = 3;
      await postRelay({
        action: "host_broadcast",
        code: "LEG01",
        hostToken: "host-tok",
        serverNow: 200_000,
        baseRoom: sanitizeRoomForPeer(room, null),
        playerCurrentSubmissions: room.submissions[1],
        senderToPlayerId: { s_alice: "p_alice" },
      });

      // Strip broadcastVersion from stored meta to simulate a pre-existing room
      const existingMetaEntry = counting.data.get("room:LEG01:meta")!;
      const strippedMeta = JSON.parse(existingMetaEntry.value) as Record<string, unknown>;
      delete strippedMeta["broadcastVersion"];
      counting.data.set("room:LEG01:meta", {
        value: JSON.stringify(strippedMeta),
        etag: existingMetaEntry.etag,
      });

      // Poll with sinceVersion === 3 falls back to reading broadcastKey, then post-parse guard returns null
      counting.resetCounts();
      const preExistingPoll = await postRelay({
        action: "client_poll",
        code: "LEG01",
        senderId: "s_alice",
        clientToken: aliceToken,
        afterSeq: 0,
        sinceVersion: 3,
      });
      expect(preExistingPoll.status).toBe(200);
      expect(preExistingPoll.data["roomSync"]).toBeNull();
      expect(counting.counts.get.filter((k) => k === "room:LEG01:broadcast")).toHaveLength(1);

      // Legacy perSenderRooms broadcast omits broadcastVersion and sets hasLegacySnapshots: true
      const roomV4 = makeRoom("LEG01");
      roomV4.version = 4;
      await postRelay({
        action: "host_broadcast",
        code: "LEG01",
        hostToken: "host-tok",
        serverNow: 201_000,
        perSenderRooms: {
          s_alice: sanitizeRoomForPeer(roomV4, "p_alice"),
        },
      });

      const legacyMeta = JSON.parse(counting.data.get("room:LEG01:meta")!.value) as {
        hasLegacySnapshots?: boolean;
        broadcastVersion?: number;
      };
      expect(legacyMeta.hasLegacySnapshots).toBe(true);
      expect(legacyMeta.broadcastVersion).toBeUndefined();

      // Legacy client_poll still delivers snapshot
      const legacyPoll = await postRelay({
        action: "client_poll",
        code: "LEG01",
        senderId: "s_alice",
        clientToken: aliceToken,
        afterSeq: 0,
        sinceVersion: 3,
      });
      expect(legacyPoll.status).toBe(200);
      expect((legacyPoll.data["roomSync"] as { room: { version: number } }).room.version).toBe(4);

      // Transitioning back to modern baseRoom broadcast sets broadcastVersion, clears hasLegacySnapshots, and deletes legacy snapshots
      const roomV5 = makeRoom("LEG01");
      roomV5.version = 5;
      await postRelay({
        action: "host_broadcast",
        code: "LEG01",
        hostToken: "host-tok",
        serverNow: 202_000,
        baseRoom: sanitizeRoomForPeer(roomV5, null),
        playerCurrentSubmissions: roomV5.submissions[1],
        senderToPlayerId: { s_alice: "p_alice" },
      });

      const migratedMeta = JSON.parse(counting.data.get("room:LEG01:meta")!.value) as {
        hasLegacySnapshots?: boolean;
        broadcastVersion?: number;
      };
      expect(migratedMeta.hasLegacySnapshots).toBeUndefined();
      expect(migratedMeta.broadcastVersion).toBe(5);
      expect(counting.data.has("room:LEG01:snap:s_alice")).toBe(false);
    });

    it("retries metaKey CAS when host_poll concurrently refreshes updatedAt during host_broadcast", async () => {
      const counting = createCountingBlobStore();
      setStoreForTests(counting.store);

      await postRelay({ action: "host_open", code: "CAS01", hostToken: "host-tok" });
      await postRelay({
        action: "client_send",
        code: "CAS01",
        senderId: "s_alice",
        payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
      });

      const initialMeta = JSON.parse(counting.data.get("room:CAS01:meta")!.value) as {
        updatedAt: number;
      };

      // Advance past META_TTL_REFRESH_MS (60s) so host_poll refreshes meta.updatedAt
      vi.advanceTimersByTime(65_000);
      const refreshedNow = Date.now();

      // Inject a concurrent host_poll right before host_broadcast's first metaKey CAS write
      let injected = false;
      counting.setBeforeSetHook(async (key, _value, options) => {
        if (!injected && key === "room:CAS01:meta" && options?.onlyIfMatch !== undefined) {
          injected = true;
          const pollRes = await postRelay({
            action: "host_poll",
            code: "CAS01",
            hostToken: "host-tok",
            afterSeq: 0,
          });
          expect(pollRes.status).toBe(200);
        }
      });

      const room = makeRoom("CAS01");
      room.version = 9;
      const bcastRes = await postRelay({
        action: "host_broadcast",
        code: "CAS01",
        hostToken: "host-tok",
        serverNow: refreshedNow,
        baseRoom: sanitizeRoomForPeer(room, null),
        playerCurrentSubmissions: room.submissions[1],
        senderToPlayerId: { s_alice: "p_alice" },
      });
      counting.setBeforeSetHook(null);

      expect(injected).toBe(true);
      expect(bcastRes.status).toBe(200);
      expect(bcastRes.data).toEqual({ ok: true });

      const finalMeta = JSON.parse(counting.data.get("room:CAS01:meta")!.value) as {
        updatedAt: number;
        broadcastVersion?: number;
      };
      expect(finalMeta.broadcastVersion).toBe(9);
      expect(finalMeta.updatedAt).toBeGreaterThan(initialMeta.updatedAt);
    });

    it("enforces broadcastVersion monotonicity on out-of-order and same-version broadcasts and resets on host_close recreation", async () => {
      const counting = createCountingBlobStore();
      setStoreForTests(counting.store);

      await postRelay({ action: "host_open", code: "MON01", hostToken: "host-tok" });
      const join = await postRelay({
        action: "client_send",
        code: "MON01",
        senderId: "s_alice",
        payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
      });
      const aliceToken = join.data["clientToken"] as string;

      // Broadcast version 10
      const roomV10 = makeRoom("MON01");
      roomV10.version = 10;
      await postRelay({
        action: "host_broadcast",
        code: "MON01",
        hostToken: "host-tok",
        serverNow: 300_000,
        baseRoom: sanitizeRoomForPeer(roomV10, null),
        playerCurrentSubmissions: roomV10.submissions[1],
        senderToPlayerId: { s_alice: "p_alice" },
      });
      expect(
        (JSON.parse(counting.data.get("room:MON01:meta")!.value) as { broadcastVersion?: number })
          .broadcastVersion,
      ).toBe(10);

      // Out-of-order broadcast version 7 -> ignored, no meta write, broadcastVersion stays 10
      counting.resetCounts();
      const roomV7 = makeRoom("MON01");
      roomV7.version = 7;
      const staleRes = await postRelay({
        action: "host_broadcast",
        code: "MON01",
        hostToken: "host-tok",
        serverNow: 300_500,
        baseRoom: sanitizeRoomForPeer(roomV7, null),
        playerCurrentSubmissions: roomV7.submissions[1],
        senderToPlayerId: { s_alice: "p_alice" },
      });
      expect(staleRes.status).toBe(200);
      expect(staleRes.data).toEqual({ ok: true, ignored: true });
      expect(counting.counts.set.filter((k) => k === "room:MON01:meta")).toHaveLength(0);
      expect(
        (JSON.parse(counting.data.get("room:MON01:meta")!.value) as { broadcastVersion?: number })
          .broadcastVersion,
      ).toBe(10);

      // Same-version rebroadcast (version 10) -> writes broadcastKey but skips metaKey write
      counting.resetCounts();
      const sameRes = await postRelay({
        action: "host_broadcast",
        code: "MON01",
        hostToken: "host-tok",
        serverNow: 301_000,
        baseRoom: sanitizeRoomForPeer(roomV10, null),
        playerCurrentSubmissions: roomV10.submissions[1],
        senderToPlayerId: { s_alice: "p_alice" },
      });
      expect(sameRes.status).toBe(200);
      expect(sameRes.data).toEqual({ ok: true });
      expect(counting.counts.set.filter((k) => k === "room:MON01:broadcast")).toHaveLength(1);
      expect(counting.counts.set.filter((k) => k === "room:MON01:meta")).toHaveLength(0);

      // Close and recreate room -> broadcastVersion starts undefined and client_poll does not falsely skip
      await postRelay({ action: "host_close", code: "MON01", hostToken: "host-tok" });
      await postRelay({ action: "host_open", code: "MON01", hostToken: "host-tok-2" });
      expect(
        (JSON.parse(counting.data.get("room:MON01:meta")!.value) as { broadcastVersion?: number })
          .broadcastVersion,
      ).toBeUndefined();

      const rejoin = await postRelay({
        action: "client_send",
        code: "MON01",
        senderId: "s_alice_2",
        payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
      });
      const aliceToken2 = rejoin.data["clientToken"] as string;
      expect(aliceToken2).not.toBe(aliceToken);

      // Before any broadcast in the recreated room, poll does not crash and reads broadcastKey (no fast-path skip)
      counting.resetCounts();
      const preBroadcastPoll = await postRelay({
        action: "client_poll",
        code: "MON01",
        senderId: "s_alice_2",
        clientToken: aliceToken2,
        afterSeq: 0,
        sinceVersion: 10,
      });
      expect(preBroadcastPoll.status).toBe(200);
      expect(preBroadcastPoll.data["roomSync"]).toBeNull();
      expect(counting.counts.get.filter((k) => k === "room:MON01:broadcast")).toHaveLength(1);

      // After broadcasting version 1 in the recreated room, sinceVersion: 0 fetches v1 and sinceVersion: 1 skips read
      const roomV1 = makeRoom("MON01");
      roomV1.version = 1;
      await postRelay({
        action: "host_broadcast",
        code: "MON01",
        hostToken: "host-tok-2",
        serverNow: 302_000,
        baseRoom: sanitizeRoomForPeer(roomV1, null),
        playerCurrentSubmissions: roomV1.submissions[1],
        senderToPlayerId: { s_alice_2: "p_alice" },
      });

      const v1Poll = await postRelay({
        action: "client_poll",
        code: "MON01",
        senderId: "s_alice_2",
        clientToken: aliceToken2,
        afterSeq: 0,
        sinceVersion: 0,
      });
      expect((v1Poll.data["roomSync"] as { room: { version: number } }).room.version).toBe(1);

      counting.resetCounts();
      const v1IdlePoll = await postRelay({
        action: "client_poll",
        code: "MON01",
        senderId: "s_alice_2",
        clientToken: aliceToken2,
        afterSeq: 0,
        sinceVersion: 1,
      });
      expect(v1IdlePoll.status).toBe(200);
      expect(v1IdlePoll.data["roomSync"]).toBeNull();
      expect(counting.counts.get.filter((k) => k === "room:MON01:broadcast")).toHaveLength(0);
    });
  });
});
