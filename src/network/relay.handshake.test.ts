import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sanitizeRoomForPeer } from "@/engine/room";
import { clearPresenceCacheForTests, resetMemoryStoreForTests } from "../../server/room";
import { flushAsync, makeRelayFetch, makeRoom } from "../../tests/helpers/relayTestHarness";
import { createClientTransport } from "./clientTransport";
import { createHostTransport } from "./hostTransport";
import {
  type BroadcastChannelLike,
  DEFAULT_LOCAL_PROBE_TIMEOUT_MS,
  DEFAULT_RELAY_HANDSHAKE_FAST_WINDOW_MS,
  DEFAULT_RELAY_HANDSHAKE_POLL_INTERVAL_MS,
  DEFAULT_RELAY_HIDDEN_POLL_INTERVAL_MS,
  DEFAULT_RELAY_IDLE_POLL_INTERVAL_MS,
  DEFAULT_RELAY_LOBBY_GRACE_MS,
  DEFAULT_RELAY_LOBBY_POLL_INTERVAL_MS,
  DEFAULT_RELAY_POLL_INTERVAL_MS,
  type FetchLike,
} from "./protocol";

describe("Netlify HTTPS Relay (/api/room) — sinceVersion & idle polling", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetMemoryStoreForTests();
  });

  it("gates client_poll by sinceVersion (< 200 bytes when unchanged) while still delivering unread messages and supporting mid-round reconnect", async () => {
    const relayFetch = makeRelayFetch();
    const postRaw = async (body: Record<string, unknown>) => {
      const res = await relayFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      return {
        status: res.status,
        byteLength: new TextEncoder().encode(text).byteLength,
        data: JSON.parse(text) as Record<string, unknown>,
      };
    };

    await postRaw({ action: "host_open", code: "VER77", hostToken: "tok" });
    const aliceJoin = await postRaw({
      action: "client_send",
      code: "VER77",
      senderId: "s_alice",
      payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
    });
    const aliceToken = aliceJoin.data["clientToken"] as string;

    const room = makeRoom("VER77");
    room.version = 5;

    await postRaw({
      action: "host_broadcast",
      code: "VER77",
      hostToken: "tok",
      serverNow: 555_000,
      baseRoom: sanitizeRoomForPeer(room, null),
      playerCurrentSubmissions: room.submissions[1],
      senderToPlayerId: { s_alice: "p_alice" },
    });

    // 1. Poll with sinceVersion === current version -> roomSync: null and < 200 bytes
    const idlePoll = await postRaw({
      action: "client_poll",
      code: "VER77",
      senderId: "s_alice",
      clientToken: aliceToken,
      afterSeq: 0,
      sinceVersion: 5,
    });
    expect(idlePoll.status).toBe(200);
    expect(idlePoll.data["roomSync"]).toBeNull();
    expect(idlePoll.byteLength).toBeLessThan(200);

    // 2. Unread outbox messages are STILL returned even when sinceVersion matches
    await postRaw({
      action: "host_send",
      code: "VER77",
      hostToken: "tok",
      targetSenderId: "s_alice",
      payload: { type: "PONG", ts: 1, serverNow: 2 },
    });
    const msgPoll = await postRaw({
      action: "client_poll",
      code: "VER77",
      senderId: "s_alice",
      clientToken: aliceToken,
      afterSeq: 0,
      sinceVersion: 5,
    });
    expect(msgPoll.data["roomSync"]).toBeNull();
    expect(msgPoll.data["messages"]).toHaveLength(1);

    // 3. Mid-round reconnect with fresh senderId + sinceVersion: 0 recovers Alice's locked submission without leaking Bob's
    const aliceRejoin = await postRaw({
      action: "client_send",
      code: "VER77",
      senderId: "s_alice_rejoined",
      payload: { type: "REJOIN", playerId: "p_alice", nickname: "אליס" },
    });
    const aliceRejoinToken = aliceRejoin.data["clientToken"] as string;

    await postRaw({
      action: "host_broadcast",
      code: "VER77",
      hostToken: "tok",
      serverNow: 556_000,
      baseRoom: sanitizeRoomForPeer(room, null),
      playerCurrentSubmissions: room.submissions[1],
      senderToPlayerId: { s_alice_rejoined: "p_alice" },
    });

    const rejoinPoll = await postRaw({
      action: "client_poll",
      code: "VER77",
      senderId: "s_alice_rejoined",
      clientToken: aliceRejoinToken,
      afterSeq: 0,
      sinceVersion: 0,
    });
    const rejoinSync = rejoinPoll.data["roomSync"] as {
      room: {
        version: number;
        submissions: Record<number, Record<string, { rawName: string }>>;
        sanitizedForPlayerId: string;
      };
      serverNow: number;
    };
    expect(rejoinSync).not.toBeNull();
    expect(rejoinSync.room.version).toBe(5);
    expect(rejoinSync.room.sanitizedForPlayerId).toBe("p_alice");
    expect(rejoinSync.room.submissions[1]?.["p_alice"]?.rawName).toBe("אחיתופל");
    expect(rejoinSync.room.submissions[1]?.["p_bob"]).toBeUndefined();

    // Old senderId no longer receives snapshots once rebound
    const stalePoll = await postRaw({
      action: "client_poll",
      code: "VER77",
      senderId: "s_alice",
      clientToken: aliceToken,
      afterSeq: 0,
      sinceVersion: 0,
    });
    expect(stalePoll.status).toBe(200);
    expect(stalePoll.data["roomSync"]).toBeNull();
  });

  it("stops invoking onRoomSync on idle relay polls when room.version is unchanged", async () => {
    const pollBodies: Array<Record<string, unknown>> = [];
    const baseFetch = makeRelayFetch();
    const spyingFetch: FetchLike = async (input, init) => {
      if (typeof init?.body === "string") {
        const parsed = JSON.parse(init.body) as Record<string, unknown>;
        if (parsed["action"] === "client_poll") {
          pollBodies.push(parsed);
        }
      }
      return baseFetch(input, init);
    };

    const onRoomSync = vi.fn();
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
        relayFetch: spyingFetch,
        relayPollIntervalMs: 200,
      },
    );

    host.start("IDL01");
    await flushAsync();

    const client = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync,
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: spyingFetch,
        relayPollIntervalMs: 200,
      },
    );

    client.connect("IDL01", "p_alice", "אליס");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    // Host broadcasts version 5 once
    const roomV5 = makeRoom("IDL01");
    roomV5.version = 5;
    host.broadcast(roomV5, sanitizeRoomForPeer);
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    expect(onRoomSync).toHaveBeenCalledTimes(1);

    // Advance 5 more idle poll cycles -> client sends sinceVersion: 5 and onRoomSync stays at 1
    for (let i = 0; i < 5; i += 1) {
      await vi.advanceTimersByTimeAsync(250);
      await flushAsync();
    }
    expect(onRoomSync).toHaveBeenCalledTimes(1);
    expect(pollBodies.at(-1)?.["sinceVersion"]).toBe(5);

    // Host broadcasts version 6 -> client receives the update once
    const roomV6 = makeRoom("IDL01");
    roomV6.version = 6;
    roomV6.updatedAt = roomV5.updatedAt + 1000;
    host.broadcast(roomV6, sanitizeRoomForPeer);
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    expect(onRoomSync).toHaveBeenCalledTimes(2);
    expect(onRoomSync.mock.calls.at(-1)?.[0].version).toBe(6);

    client.dispose();
    host.dispose();
  });

  it("skips host_broadcast and backs off host_poll to idle interval when 0 relay players exist, then sends immediate snapshot and resumes 750ms polling on first join", async () => {
    const actions: Array<{ action: string; version?: number }> = [];
    const baseFetch = makeRelayFetch();
    const spyingFetch: FetchLike = async (input, init) => {
      if (typeof init?.body === "string") {
        const parsed = JSON.parse(init.body) as Record<string, unknown>;
        const baseRoom = parsed["baseRoom"] as { version?: number } | undefined;
        actions.push({
          action: String(parsed["action"]),
          version: baseRoom?.version,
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
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: spyingFetch,
        // Use production defaults: 750ms active, 3000ms idle
      },
    );

    host.start("IDLE1");
    await flushAsync();
    expect(host.status).toBe("ready");

    // Multiple broadcasts with 0 relay players must emit 0 host_broadcast POSTs
    const roomV1 = makeRoom("IDLE1");
    roomV1.players = {};
    roomV1.version = 1;
    const roomV2 = makeRoom("IDLE1");
    roomV2.players = {};
    roomV2.version = 2;
    host.broadcast(roomV1, sanitizeRoomForPeer);
    host.broadcast(roomV2, sanitizeRoomForPeer);
    await flushAsync();

    expect(actions.filter((a) => a.action === "host_broadcast")).toHaveLength(0);

    // Clear initial open + initial poll, then advance 6000ms -> should poll only twice at 3000ms idle interval
    actions.length = 0;
    await vi.advanceTimersByTimeAsync(6000);
    await flushAsync();
    const idlePolls = actions.filter((a) => a.action === "host_poll");
    expect(idlePolls).toHaveLength(2);
    expect(actions.filter((a) => a.action === "host_broadcast")).toHaveLength(0);

    // First relay player joins
    const joinRes = await baseFetch("/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "client_send",
        code: "IDLE1",
        senderId: "sender_alice",
        payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
      }),
    });
    const aliceToken = ((await joinRes.json()) as { clientToken: string }).clientToken;

    // Advance one idle interval (3000ms) so host picks up JOIN, plus 50ms for any CAS retry jitter
    actions.length = 0;
    await vi.advanceTimersByTimeAsync(3000);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(50);
    await flushAsync();

    // First relay join must immediately publish the latest snapshot (version 2)
    const immediateBroadcasts = actions.filter((a) => a.action === "host_broadcast");
    expect(immediateBroadcasts).toHaveLength(1);
    expect(immediateBroadcasts[0]?.version).toBe(2);

    // Verify Alice can immediately poll the snapshot
    const alicePollRes = await baseFetch("/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "client_poll",
        code: "IDLE1",
        senderId: "sender_alice",
        clientToken: aliceToken,
        afterSeq: 0,
      }),
    });
    const alicePollData = (await alicePollRes.json()) as {
      roomSync: { room: { version: number } } | null;
    };
    expect(alicePollData.roomSync?.room.version).toBe(2);

    // With 1 active relay player, polling resumes 750ms interval (4 polls in 3000ms)
    actions.length = 0;
    await vi.advanceTimersByTimeAsync(3000);
    await flushAsync();
    expect(actions.filter((a) => a.action === "host_poll")).toHaveLength(4);

    // Kick the only relay player -> backs off to 3000ms idle interval and skips broadcasts again
    host.kickPeer("p_alice", "done");
    await flushAsync();

    actions.length = 0;
    const roomV3 = makeRoom("IDLE1");
    roomV3.version = 3;
    host.broadcast(roomV3, sanitizeRoomForPeer);
    await vi.advanceTimersByTimeAsync(6000);
    await flushAsync();

    expect(actions.filter((a) => a.action === "host_broadcast")).toHaveLength(0);
    expect(actions.filter((a) => a.action === "host_poll")).toHaveLength(2);

    host.dispose();
  });
});

describe("Join handshake polling optimization & 40ms-RTT latency regression benchmark", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetMemoryStoreForTests();
  });

  it("polls an empty host lobby at 500ms during the lobby grace window and steps down to 3,000ms after grace expiry or leaving lobby", async () => {
    const hostPollTimestamps: number[] = [];
    const baseFetch = makeRelayFetch();
    const spyingFetch: FetchLike = async (input, init) => {
      if (typeof init?.body === "string") {
        const parsed = JSON.parse(init.body) as { action?: string };
        if (parsed.action === "host_poll") {
          hostPollTimestamps.push(Date.now());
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
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: spyingFetch,
        // Production defaults: 500ms lobby, 120s grace, 3,000ms idle, 750ms active
      },
    );

    host.start("LBY01");
    await flushAsync();
    expect(host.status).toBe("ready");

    // 1. Newly opened empty room (latestRoom === null) polls at 500ms -> 6 polls in 3,000ms
    hostPollTimestamps.length = 0;
    await vi.advanceTimersByTimeAsync(3_000);
    await flushAsync();
    expect(hostPollTimestamps).toHaveLength(6);

    // 2. Broadcasting phase="lobby" keeps fast 500ms polling without resetting grace window
    const lobbyRoom = makeRoom("LBY01");
    lobbyRoom.phase = "lobby";
    lobbyRoom.players = {};
    host.broadcast(lobbyRoom, sanitizeRoomForPeer);
    await flushAsync();

    hostPollTimestamps.length = 0;
    await vi.advanceTimersByTimeAsync(2_000);
    await flushAsync();
    expect(hostPollTimestamps).toHaveLength(4);

    // 3. Advance past the remaining 120,000ms lobby grace window -> steps down to 3,000ms idle
    await vi.advanceTimersByTimeAsync(DEFAULT_RELAY_LOBBY_GRACE_MS - 5_000);
    await flushAsync();
    hostPollTimestamps.length = 0;
    await vi.advanceTimersByTimeAsync(6_000);
    await flushAsync();
    expect(hostPollTimestamps).toHaveLength(2);

    host.dispose();

    // 4. Separate room: leaving "lobby" (e.g. phase="input") immediately steps down to 3,000ms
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
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: spyingFetch,
      },
    );

    host2.start("LBY02");
    await flushAsync();
    const inputRoom = makeRoom("LBY02");
    inputRoom.phase = "input";
    inputRoom.players = {};
    host2.broadcast(inputRoom, sanitizeRoomForPeer);
    await flushAsync();

    hostPollTimestamps.length = 0;
    await vi.advanceTimersByTimeAsync(6_000);
    await flushAsync();
    expect(hostPollTimestamps).toHaveLength(2);

    host2.dispose();
  });

  it("polls clientTransport at 200ms with immediate=false before JOIN_ACK, switches to 750ms after JOIN_ACK, and stays below server client_poll rate limit", async () => {
    const clientPollTimes: number[] = [];
    const baseFetch = makeRelayFetch();
    const spyingFetch: FetchLike = async (input, init) => {
      if (typeof init?.body === "string") {
        const parsed = JSON.parse(init.body) as { action?: string };
        if (parsed.action === "client_poll") {
          clientPollTimes.push(Date.now());
        }
      }
      return baseFetch(input, init);
    };

    // Open room directly via relay API (no host_poll yet) so we control exact JOIN_ACK delivery
    const hostToken = "host_ctrl_token";
    const openRes = await baseFetch("/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "host_open", code: "HSK01", hostToken }),
    });
    expect(openRes.ok).toBe(true);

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
        relayFetch: spyingFetch,
        // Production defaults: 200ms handshake, 750ms steady-state
      },
    );

    const t0 = Date.now();
    client.connect("HSK01", "p_alice", "אליס");
    await flushAsync();

    // Zero wasted t=0 client_poll right after client_send completes
    expect(clientPollTimes).toHaveLength(0);

    // Advance 600ms -> 3 handshake polls at t0+200, t0+400, t0+600
    await vi.advanceTimersByTimeAsync(600);
    await flushAsync();
    expect(clientPollTimes).toEqual([t0 + 200, t0 + 400, t0 + 600]);
    expect(onJoinAck).not.toHaveBeenCalled();

    // Deliver JOIN_ACK via host_poll + host_send
    const hostPollRes = await baseFetch("/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "host_poll", code: "HSK01", hostToken, afterSeq: 0 }),
    });
    const hostPollData = (await hostPollRes.json()) as {
      messages: Array<{ senderId: string }>;
    };
    const aliceSenderId = hostPollData.messages[0]?.senderId;
    expect(aliceSenderId).toBeTruthy();

    const lobbyRoom = makeRoom("HSK01");
    lobbyRoom.phase = "lobby";
    await baseFetch("/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "host_send",
        code: "HSK01",
        hostToken,
        targetSenderId: aliceSenderId,
        payload: {
          type: "JOIN_ACK",
          playerId: "p_alice",
          accepted: true,
          role: "player",
          assignedNickname: "אליס",
          room: sanitizeRoomForPeer(lobbyRoom, "p_alice"),
        },
      }),
    });

    // Next 200ms handshake tick (t0+800) picks up JOIN_ACK and switches to 750ms steady-state
    await vi.advanceTimersByTimeAsync(200);
    await flushAsync();
    expect(onJoinAck).toHaveBeenCalledTimes(1);
    expect(client.status).toBe("ready");

    // Advance 3,000ms after JOIN_ACK -> exactly 4 steady-state polls at 750ms intervals
    clientPollTimes.length = 0;
    await vi.advanceTimersByTimeAsync(3_000);
    await flushAsync();
    expect(clientPollTimes).toHaveLength(4);
    const [firstSteadyPoll, secondSteadyPoll] = clientPollTimes;
    expect(firstSteadyPoll).toBe(t0 + 800 + DEFAULT_RELAY_POLL_INTERVAL_MS);
    expect(secondSteadyPoll).toBe(t0 + 800 + DEFAULT_RELAY_POLL_INTERVAL_MS * 2);

    client.dispose();

    // Verify rate-limit compliance if a host never replies for 10,000ms (< 30 MAX_CLIENT_POLL_PER_WINDOW)
    clientPollTimes.length = 0;
    const stalledClient = createClientTransport(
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
        relayFetch: spyingFetch,
      },
    );

    stalledClient.connect("HSK01", "p_stalled", "ממתין");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(10_000);
    await flushAsync();
    // 3,000ms / 200ms (15) + 7,000ms / 750ms (9) = 24 polls, strictly below 30/10s server limit
    expect(clientPollTimes.length).toBeLessThan(30);
    expect(clientPollTimes.length).toBeLessThanOrEqual(
      Math.floor(
        DEFAULT_RELAY_HANDSHAKE_FAST_WINDOW_MS / DEFAULT_RELAY_HANDSHAKE_POLL_INTERVAL_MS,
      ) +
        Math.floor(
          (10_000 - DEFAULT_RELAY_HANDSHAKE_FAST_WINDOW_MS) / DEFAULT_RELAY_POLL_INTERVAL_MS,
        ),
    );
    stalledClient.dispose();
  });

  it("preserves BroadcastChannel local-tab precedence within 30ms with zero /api/room HTTP requests", async () => {
    const listeners = new Set<BroadcastChannelLike>();
    const makeLocalChannel = (name: string): BroadcastChannelLike => {
      const ch: BroadcastChannelLike = {
        name,
        onmessage: null,
        postMessage(data: unknown) {
          for (const peer of listeners) {
            if (peer !== ch) {
              peer.onmessage?.({ data });
            }
          }
        },
        close() {
          listeners.delete(ch);
          ch.onmessage = null;
        },
      };
      listeners.add(ch);
      return ch;
    };

    const relayRequests: string[] = [];
    const baseFetch = makeRelayFetch();
    const spyingFetch: FetchLike = async (input, init) => {
      if (typeof init?.body === "string") {
        const parsed = JSON.parse(init.body) as { action?: string };
        if (parsed.action) relayRequests.push(parsed.action);
      }
      return baseFetch(input, init);
    };

    const lobbyRoom = makeRoom("LOC01");
    lobbyRoom.phase = "lobby";

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (playerId, nickname) => ({
          accepted: true,
          assignedNickname: nickname,
          room: sanitizeRoomForPeer(lobbyRoom, playerId),
        }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: makeLocalChannel,
        relayFetch: spyingFetch,
      },
    );

    host.start("LOC01");
    await flushAsync();
    relayRequests.length = 0;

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
        broadcastChannelFactory: makeLocalChannel,
        relayFetch: spyingFetch,
      },
    );

    client.connect("LOC01", "p_local", "מקומי");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(DEFAULT_LOCAL_PROBE_TIMEOUT_MS);
    await flushAsync();

    expect(onJoinAck).toHaveBeenCalledWith(expect.objectContaining({ accepted: true }));
    expect(client.isLocalTab).toBe(true);
    expect(client.status).toBe("ready");
    expect(relayRequests.filter((a) => a === "client_send" || a === "client_poll")).toHaveLength(0);

    client.dispose();
    host.dispose();
  });

  it("guards against regressions in default handshake constants and proves 40ms-RTT before-and-after latency reduction", async () => {
    // Explicit regression assertions on production default constants
    expect(DEFAULT_LOCAL_PROBE_TIMEOUT_MS).toBe(30);
    expect(DEFAULT_RELAY_LOBBY_POLL_INTERVAL_MS).toBe(500);
    expect(DEFAULT_RELAY_LOBBY_GRACE_MS).toBe(120_000);
    expect(DEFAULT_RELAY_HANDSHAKE_POLL_INTERVAL_MS).toBe(200);
    expect(DEFAULT_RELAY_POLL_INTERVAL_MS).toBe(750);
    expect(DEFAULT_RELAY_IDLE_POLL_INTERVAL_MS).toBe(3000);
    expect(DEFAULT_RELAY_HIDDEN_POLL_INTERVAL_MS).toBe(4_000);

    const RTT_MS = 40;
    const HALF_RTT_MS = RTT_MS / 2;
    const STEP_MS = 10;

    const makeRttSpyFetch = (
      baseFetch: FetchLike,
      counts: Record<string, number>,
      actionTimes: Array<{ action: string; at: number }>,
    ): FetchLike => {
      return async (input, init) => {
        let action = "unknown";
        if (typeof init?.body === "string") {
          const parsed = JSON.parse(init.body) as { action?: string };
          if (parsed.action) action = parsed.action;
        }
        counts[action] = (counts[action] ?? 0) + 1;
        actionTimes.push({ action, at: Date.now() });
        await new Promise<void>((resolve) => {
          setTimeout(resolve, HALF_RTT_MS);
        });
        const res = await baseFetch(input, init);
        await new Promise<void>((resolve) => {
          setTimeout(resolve, HALF_RTT_MS);
        });
        return res;
      };
    };

    const makeNoHostChannel = (name: string): BroadcastChannelLike => ({
      name,
      onmessage: null,
      postMessage() {
        // No local host on remote device -> probe times out after localProbeTimeoutMs
      },
      close() {
        this.onmessage = null;
      },
    });

    const runJoinTrial = async (opts: {
      roomCode: string;
      phaseOffsetMs: number;
      withExistingPlayer: boolean;
      legacyTimings: boolean;
    }): Promise<{
      latencyMs: number;
      clientPolls: number;
      wastedT0ClientPoll: boolean;
      totalHttpRequests: number;
    }> => {
      resetMemoryStoreForTests();
      clearPresenceCacheForTests();
      const baseFetch = makeRelayFetch();
      const counts: Record<string, number> = {};
      const actionTimes: Array<{ action: string; at: number }> = [];
      const rttFetch = makeRttSpyFetch(baseFetch, counts, actionTimes);

      const lobbyRoom = makeRoom(opts.roomCode);
      lobbyRoom.phase = "lobby";

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (playerId, nickname) => ({
            accepted: true,
            assignedNickname: nickname,
            room: sanitizeRoomForPeer(lobbyRoom, playerId),
          }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        opts.legacyTimings
          ? {
              peerFactory: () => {
                throw new Error("PeerJS disabled");
              },
              broadcastChannelFactory: () => null,
              relayFetch: rttFetch,
              relayLobbyGraceMs: 0,
            }
          : {
              peerFactory: () => {
                throw new Error("PeerJS disabled");
              },
              broadcastChannelFactory: () => null,
              relayFetch: rttFetch,
            },
      );

      host.start(opts.roomCode);
      while (host.status !== "ready") {
        await vi.advanceTimersByTimeAsync(STEP_MS);
        await flushAsync();
      }
      host.broadcast(lobbyRoom, sanitizeRoomForPeer);
      await flushAsync();

      let existingClient: ReturnType<typeof createClientTransport> | null = null;
      if (opts.withExistingPlayer) {
        let firstJoined = false;
        existingClient = createClientTransport(
          {
            onStatusChange: vi.fn(),
            onRoomSync: vi.fn(),
            onJoinAck: () => {
              firstJoined = true;
            },
            onKicked: vi.fn(),
            onError: vi.fn(),
            onHostDisconnected: vi.fn(),
          },
          {
            peerFactory: () => {
              throw new Error("PeerJS disabled");
            },
            broadcastChannelFactory: () => null,
            relayFetch: rttFetch,
          },
        );
        existingClient.connect(opts.roomCode, "p_existing", "ראשון");
        while (!firstJoined) {
          await vi.advanceTimersByTimeAsync(STEP_MS);
          await flushAsync();
        }
      }

      // Advance to the requested phase offset within the host's poll cycle
      if (opts.phaseOffsetMs > 0) {
        await vi.advanceTimersByTimeAsync(opts.phaseOffsetMs);
        await flushAsync();
      }

      for (const key of Object.keys(counts)) {
        delete counts[key];
      }
      actionTimes.length = 0;

      let joinedAt: number | null = null;
      const joinStartedAt = Date.now();
      const client = createClientTransport(
        {
          onStatusChange: vi.fn(),
          onRoomSync: vi.fn(),
          onJoinAck: () => {
            joinedAt = Date.now();
          },
          onKicked: vi.fn(),
          onError: vi.fn(),
          onHostDisconnected: vi.fn(),
        },
        opts.legacyTimings
          ? {
              peerFactory: () => {
                throw new Error("PeerJS disabled");
              },
              broadcastChannelFactory: makeNoHostChannel,
              relayFetch: rttFetch,
              localProbeTimeoutMs: 120,
              relayHandshakePollIntervalMs: DEFAULT_RELAY_POLL_INTERVAL_MS,
            }
          : {
              peerFactory: () => {
                throw new Error("PeerJS disabled");
              },
              broadcastChannelFactory: makeNoHostChannel,
              relayFetch: rttFetch,
            },
      );

      client.connect(opts.roomCode, "p_target", "שחקן");
      let elapsed = 0;
      while (joinedAt === null && elapsed < 10_000) {
        await vi.advanceTimersByTimeAsync(STEP_MS);
        await flushAsync();
        elapsed += STEP_MS;
      }
      expect(joinedAt).not.toBeNull();

      const clientSendTime = actionTimes.find((e) => e.action === "client_send")?.at ?? -1;
      const firstClientPollTime =
        actionTimes.find((e) => e.action === "client_poll" && e.at >= clientSendTime)?.at ?? -1;
      const wastedT0ClientPoll =
        clientSendTime >= 0 &&
        firstClientPollTime >= 0 &&
        firstClientPollTime - (clientSendTime + RTT_MS) < 50;

      const latencyMs = (joinedAt ?? joinStartedAt) - joinStartedAt;
      const clientPolls = counts["client_poll"] ?? 0;
      const totalHttpRequests = Object.values(counts).reduce((sum, n) => sum + n, 0);

      client.dispose();
      existingClient?.dispose();
      host.dispose();

      return { latencyMs, clientPolls, wastedT0ClientPoll, totalHttpRequests };
    };

    const sampleCount = 10;
    const summarize = (latencies: number[]) => ({
      avg: latencies.reduce((a, b) => a + b, 0) / latencies.length,
      max: Math.max(...latencies),
    });

    // Measure BEFORE (legacy timings: 120ms probe, 3,000ms empty-lobby poll, 750ms handshake poll)
    const beforeFirstLatencies: number[] = [];
    for (let i = 0; i < sampleCount; i += 1) {
      const res = await runJoinTrial({
        roomCode: `BF10${i}`,
        phaseOffsetMs: Math.floor((i * DEFAULT_RELAY_IDLE_POLL_INTERVAL_MS) / sampleCount),
        withExistingPlayer: false,
        legacyTimings: true,
      });
      beforeFirstLatencies.push(res.latencyMs);
    }

    // Measure BEFORE for subsequent-player remote join (legacy timings: 120ms probe, 750ms host poll, 750ms client poll)
    const beforeSubsequentLatencies: number[] = [];
    for (let i = 0; i < sampleCount; i += 1) {
      const res = await runJoinTrial({
        roomCode: `BF20${i}`,
        phaseOffsetMs: Math.floor((i * DEFAULT_RELAY_POLL_INTERVAL_MS) / sampleCount),
        withExistingPlayer: true,
        legacyTimings: true,
      });
      beforeSubsequentLatencies.push(res.latencyMs);
    }

    // Measure AFTER (production defaults: 30ms probe, 500ms lobby poll, 200ms immediate=false poll)
    const afterFirstLatencies: number[] = [];
    const afterFirstClientPolls: number[] = [];
    for (let i = 0; i < sampleCount; i += 1) {
      const res = await runJoinTrial({
        roomCode: `AF10${i}`,
        phaseOffsetMs: Math.floor((i * DEFAULT_RELAY_LOBBY_POLL_INTERVAL_MS) / sampleCount),
        withExistingPlayer: false,
        legacyTimings: false,
      });
      afterFirstLatencies.push(res.latencyMs);
      afterFirstClientPolls.push(res.clientPolls);
      expect(res.wastedT0ClientPoll).toBe(false);
      expect(res.totalHttpRequests).toBeGreaterThanOrEqual(4);
    }

    // Measure AFTER for subsequent-player remote join
    const afterSubsequentLatencies: number[] = [];
    const afterSubsequentClientPolls: number[] = [];
    for (let i = 0; i < sampleCount; i += 1) {
      const res = await runJoinTrial({
        roomCode: `AF20${i}`,
        phaseOffsetMs: Math.floor((i * DEFAULT_RELAY_LOBBY_POLL_INTERVAL_MS) / sampleCount),
        withExistingPlayer: true,
        legacyTimings: false,
      });
      afterSubsequentLatencies.push(res.latencyMs);
      afterSubsequentClientPolls.push(res.clientPolls);
      expect(res.wastedT0ClientPoll).toBe(false);
    }

    const beforeFirst = summarize(beforeFirstLatencies);
    const beforeSubsequent = summarize(beforeSubsequentLatencies);
    const afterFirst = summarize(afterFirstLatencies);
    const afterSubsequent = summarize(afterSubsequentLatencies);

    // Before baseline confirms the ~2.1s first-player and ~1.0s subsequent-player waterfalls
    expect(beforeFirst.avg).toBeGreaterThan(1_800);
    expect(beforeFirst.max).toBeGreaterThan(3_000);
    expect(beforeSubsequent.avg).toBeGreaterThan(850);

    // After optimization meets every target metric
    expect(afterFirst.avg).toBeLessThan(650);
    expect(afterFirst.max).toBeLessThan(1_000);
    expect(afterSubsequent.avg).toBeLessThan(600);
    expect(afterSubsequent.max).toBeLessThan(950);
    expect(afterFirst.avg).toBeLessThan(beforeFirst.avg / 3);
    expect(afterSubsequent.avg).toBeLessThan(beforeSubsequent.avg);
    expect(Math.max(...afterFirstClientPolls)).toBeLessThanOrEqual(5);
    expect(Math.max(...afterSubsequentClientPolls)).toBeLessThanOrEqual(5);
  });
});
