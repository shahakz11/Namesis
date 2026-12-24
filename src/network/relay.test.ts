import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import handler, { resetMemoryStoreForTests } from "../../netlify/functions/room";
import { sanitizeRoomForPeer } from "@/engine";
import { DEFAULT_GAME_SETTINGS, type HostToClientMessage, type RoomState } from "@/types";
import { createClientTransport, createHostTransport, type FetchLike } from "./index";

function makeRelayFetch(): FetchLike {
  return async (input: string, init?: RequestInit): Promise<Response> => {
    const req = new Request(`https://namesis.netlify.app${input}`, {
      method: init?.method ?? "POST",
      headers: init?.headers,
      body: init?.body,
    });
    return handler(req);
  };
}

function makeRoom(code = "RLY01"): RoomState {
  const now = Date.now();
  return {
    code,
    phase: "input",
    round: 1,
    constraint: "none",
    usedConstraints: [],
    settings: { ...DEFAULT_GAME_SETTINGS },
    phaseStartedAt: now,
    roundEndsAt: now + 30_000,
    roundRemainingMs: 30_000,
    roundToken: 1,
    isFinalizingRound: false,
    players: {
      p_alice: {
        id: "p_alice",
        nickname: "אליס",
        score: 100,
        isBot: false,
        isHost: false,
        connected: true,
        joinedMidRound: false,
        streak: 1,
        validRounds: 1,
        firstPlaceCount: 1,
        bestRarityCount: 42,
      },
      p_bob: {
        id: "p_bob",
        nickname: "בוב",
        score: 70,
        isBot: false,
        isHost: false,
        connected: true,
        joinedMidRound: false,
        streak: 0,
        validRounds: 1,
        firstPlaceCount: 0,
        bestRarityCount: 300,
      },
    },
    submissions: {
      1: {
        p_alice: {
          playerId: "p_alice",
          rawName: "אחיתופל",
          normalizedName: "אחיתופל",
          submittedAt: now,
        },
        p_bob: {
          playerId: "p_bob",
          rawName: "עתליה",
          normalizedName: "עתליה",
          submittedAt: now,
        },
      },
    },
    submittedPlayerIds: ["p_alice", "p_bob"],
    roundResults: {},
    rarestOverall: null,
    mostCommonOverall: null,
    mostConsistentPlayer: null,
    totalDuplicateCollisions: 0,
    customDbCount: 0,
    version: 5,
    updatedAt: now,
  };
}

async function flushAsync(turns = 30): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe("Netlify HTTPS Relay (/api/room)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetMemoryStoreForTests();
  });

  it("handles full host/client lifecycle directly against netlify/functions/room.ts", async () => {
    const relayFetch = makeRelayFetch();
    const post = async (body: Record<string, unknown>) => {
      const res = await relayFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    };

    // 1. host_open
    const openRes = await post({
      action: "host_open",
      code: "AB12C",
      hostToken: "secret-host-token",
    });
    expect(openRes.status).toBe(200);
    expect(openRes.data).toEqual({ ok: true });

    // 2. Wrong hostToken is rejected with 403
    const badPoll = await post({
      action: "host_poll",
      code: "AB12C",
      hostToken: "wrong-token",
      afterSeq: 0,
    });
    expect(badPoll.status).toBe(403);

    // 3. client_send JOIN
    const joinRes = await post({
      action: "client_send",
      code: "AB12C",
      senderId: "sender_alice",
      payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
    });
    expect(joinRes.status).toBe(200);
    expect(joinRes.data).toMatchObject({ ok: true, seq: 1 });

    // 4. host_poll receives JOIN
    const pollRes = await post({
      action: "host_poll",
      code: "AB12C",
      hostToken: "secret-host-token",
      afterSeq: 0,
    });
    expect(pollRes.status).toBe(200);
    expect(pollRes.data["messages"]).toEqual([
      {
        seq: 1,
        senderId: "sender_alice",
        payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
      },
    ]);

    // 5. host_send JOIN_ACK + host_broadcast
    const ackSend = await post({
      action: "host_send",
      code: "AB12C",
      hostToken: "secret-host-token",
      targetSenderId: "sender_alice",
      payload: { type: "JOIN_ACK", playerId: "p_alice", accepted: true, assignedNickname: "אליס" },
    });
    expect(ackSend.status).toBe(200);

    const room = makeRoom("AB12C");
    const bcRes = await post({
      action: "host_broadcast",
      code: "AB12C",
      hostToken: "secret-host-token",
      serverNow: 123456,
      perPlayerRooms: {
        p_alice: sanitizeRoomForPeer(room, "p_alice"),
        p_bob: sanitizeRoomForPeer(room, "p_bob"),
      },
      anonymousRoom: sanitizeRoomForPeer(room, null),
    });
    expect(bcRes.status).toBe(200);

    // 6. client_poll receives JOIN_ACK + sanitized roomSync (only Alice's guess!)
    const clientPoll = await post({
      action: "client_poll",
      code: "AB12C",
      senderId: "sender_alice",
      playerId: "p_alice",
      afterSeq: 0,
    });
    expect(clientPoll.status).toBe(200);
    expect(clientPoll.data["messages"]).toHaveLength(1);
    const roomSync = clientPoll.data["roomSync"] as {
      room: { submissions: Record<number, Record<string, unknown>> };
      serverNow: number;
    };
    expect(roomSync.serverNow).toBe(123456);
    expect(Object.keys(roomSync.room.submissions[1] ?? {})).toEqual(["p_alice"]);

    // 7. client_send SUBMIT_GUESS
    const guessRes = await post({
      action: "client_send",
      code: "AB12C",
      senderId: "sender_alice",
      payload: { type: "SUBMIT_GUESS", playerId: "p_alice", round: 1, guess: "אחיתופל" },
    });
    expect(guessRes.status).toBe(200);
    expect(guessRes.data).toMatchObject({ ok: true, seq: 2 });

    // 8. host_close -> subsequent client_poll returns 404 ROOM_NOT_FOUND
    const closeRes = await post({
      action: "host_close",
      code: "AB12C",
      hostToken: "secret-host-token",
    });
    expect(closeRes.status).toBe(200);

    const afterClose = await post({
      action: "client_poll",
      code: "AB12C",
      senderId: "sender_alice",
      playerId: "p_alice",
      afterSeq: 1,
    });
    expect(afterClose.status).toBe(404);
    expect(afterClose.data).toEqual({ ok: false, error: "ROOM_NOT_FOUND" });
  });

  it("wires hostTransport + clientTransport end-to-end over HTTPS Relay (JOIN, sanitized broadcast, SUBMIT_GUESS, KICKED)", async () => {
    const relayFetch = makeRelayFetch();
    const onClientSubmit = vi.fn();
    const onHostStatus = vi.fn();
    const onClientStatus = vi.fn();
    const onJoinAck = vi.fn();
    const onRoomSync = vi.fn();
    const onKicked = vi.fn();
    const onClientError = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange: onHostStatus,
        onClientJoin: (_id, nick) => ({
          accepted: true,
          assignedNickname: nick,
        }),
        onClientSubmit,
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        // Even if PeerJS throws/is unavailable, HTTPS Relay still makes host ready!
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch,
        relayPollIntervalMs: 200,
      },
    );

    host.start("RLY01");
    await flushAsync();
    expect(host.status).toBe("ready");

    const client = createClientTransport(
      {
        onStatusChange: onClientStatus,
        onRoomSync,
        onJoinAck,
        onKicked,
        onError: onClientError,
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS should not be used when relay succeeds");
        },
        broadcastChannelFactory: () => null,
        relayFetch,
        relayPollIntervalMs: 200,
      },
    );

    client.connect("RLY01", "p_alice", "אליס");
    await flushAsync();

    // Advance one poll cycle so host polls JOIN, sends JOIN_ACK, and client polls JOIN_ACK
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    expect(onJoinAck).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "JOIN_ACK",
        playerId: "p_alice",
        accepted: true,
        assignedNickname: "אליס",
      } satisfies Partial<Extract<HostToClientMessage, { type: "JOIN_ACK" }>>),
    );
    expect(client.status).toBe("ready");
    expect(onClientError).not.toHaveBeenCalled();

    // Host broadcasts room -> Alice receives only her own guess, never Bob's
    host.broadcast(makeRoom("RLY01"), sanitizeRoomForPeer);
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    expect(onRoomSync).toHaveBeenCalled();
    const lastRoom = onRoomSync.mock.calls.at(-1)?.[0];
    expect(Object.keys(lastRoom.submissions[1] ?? {})).toEqual(["p_alice"]);
    expect(lastRoom.submissions[1]?.["p_bob"]).toBeUndefined();

    // Client submits guess -> host receives it via relay
    expect(client.submitGuess(1, "אחיתופל")).toBe(true);
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();
    expect(onClientSubmit).toHaveBeenCalledWith("p_alice", 1, "אחיתופל");

    // Host kicks Alice -> client receives KICKED
    host.kickPeer("p_alice", "הוסרת");
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();
    expect(onKicked).toHaveBeenCalledWith("הוסרת");

    client.dispose();
    host.dispose();
  });

  it("falls back to PeerJS when /api/room returns non-JSON 404 (e.g. vite preview)", async () => {
    const peerFactory = vi.fn(() => {
      throw new Error("PeerJS fallback invoked");
    });
    const staticHostFetch: FetchLike = async () =>
      new Response("<!doctype html><html>404</html>", {
        status: 404,
        headers: { "Content-Type": "text/html" },
      });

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
        peerFactory,
        broadcastChannelFactory: () => null,
        relayFetch: staticHostFetch,
      },
    );

    client.connect("RLY02", "p_alice", "אליס");
    await flushAsync();

    expect(peerFactory).toHaveBeenCalledTimes(1);
    client.dispose();
  });

  it("uploads single baseRoom + playerCurrentSubmissions (no perPlayerRooms) and projects without leaking opponent guesses", async () => {
    const capturedRequests: Array<Record<string, unknown>> = [];
    const baseFetch = makeRelayFetch();
    const spyingFetch: FetchLike = async (input, init) => {
      if (typeof init?.body === "string") {
        capturedRequests.push(JSON.parse(init.body) as Record<string, unknown>);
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
        relayPollIntervalMs: 200,
      },
    );

    host.start("DEDU1");
    await flushAsync();

    for (const phase of ["countdown", "input", "finalizing"] as const) {
      const room = makeRoom("DEDU1");
      room.phase = phase;
      room.version += phase === "countdown" ? 1 : phase === "input" ? 2 : 3;
      host.broadcast(room, sanitizeRoomForPeer);
      await flushAsync();

      const lastBroadcast = [...capturedRequests]
        .reverse()
        .find((r) => r["action"] === "host_broadcast");
      expect(lastBroadcast).toBeDefined();
      expect(lastBroadcast!["baseRoom"]).toBeDefined();
      expect(lastBroadcast!["playerCurrentSubmissions"]).toBeDefined();
      expect(lastBroadcast!["perPlayerRooms"]).toBeUndefined();

      // baseRoom itself must never leak any player's guess during secret phases
      const baseRoom = lastBroadcast!["baseRoom"] as {
        submissions: Record<number, Record<string, unknown>>;
      };
      expect(baseRoom.submissions[1]).toEqual({});

      // Polling as Alice returns ONLY Alice's guess and sanitizedForPlayerId === "p_alice"
      const aliceRes = await baseFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "client_poll",
          code: "DEDU1",
          senderId: "sender_alice",
          playerId: "p_alice",
          afterSeq: 0,
        }),
      });
      const aliceData = (await aliceRes.json()) as {
        roomSync: {
          room: {
            submissions: Record<number, Record<string, unknown>>;
            sanitizedForPlayerId: string | null;
          };
        };
      };
      expect(aliceData.roomSync.room.sanitizedForPlayerId).toBe("p_alice");
      expect(Object.keys(aliceData.roomSync.room.submissions[1] ?? {})).toEqual(["p_alice"]);
      expect(aliceData.roomSync.room.submissions[1]?.["p_bob"]).toBeUndefined();

      // Polling as Bob returns ONLY Bob's guess and sanitizedForPlayerId === "p_bob"
      const bobRes = await baseFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "client_poll",
          code: "DEDU1",
          senderId: "sender_bob",
          playerId: "p_bob",
          afterSeq: 0,
        }),
      });
      const bobData = (await bobRes.json()) as {
        roomSync: {
          room: {
            submissions: Record<number, Record<string, unknown>>;
            sanitizedForPlayerId: string | null;
          };
        };
      };
      expect(bobData.roomSync.room.sanitizedForPlayerId).toBe("p_bob");
      expect(Object.keys(bobData.roomSync.room.submissions[1] ?? {})).toEqual(["p_bob"]);
      expect(bobData.roomSync.room.submissions[1]?.["p_alice"]).toBeUndefined();
    }

    host.dispose();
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
    const room = makeRoom("VER77");
    room.version = 5;

    await postRaw({
      action: "host_broadcast",
      code: "VER77",
      hostToken: "tok",
      serverNow: 555_000,
      baseRoom: sanitizeRoomForPeer(room, null),
      playerCurrentSubmissions: room.submissions[1],
    });

    // 1. Poll with sinceVersion === current version -> roomSync: null and < 200 bytes
    const idlePoll = await postRaw({
      action: "client_poll",
      code: "VER77",
      senderId: "s_alice",
      playerId: "p_alice",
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
      playerId: "p_alice",
      afterSeq: 0,
      sinceVersion: 5,
    });
    expect(msgPoll.data["roomSync"]).toBeNull();
    expect(msgPoll.data["messages"]).toHaveLength(1);

    // 3. Mid-round reconnect with sinceVersion: 0 recovers Alice's locked submission without leaking Bob's
    const rejoinPoll = await postRaw({
      action: "client_poll",
      code: "VER77",
      senderId: "s_alice_rejoined",
      playerId: "p_alice",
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
});
