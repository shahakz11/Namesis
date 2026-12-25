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

    // 3. client_send JOIN (issues per-sender clientToken)
    const joinRes = await post({
      action: "client_send",
      code: "AB12C",
      senderId: "sender_alice",
      payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
    });
    expect(joinRes.status).toBe(200);
    expect(joinRes.data).toMatchObject({ ok: true, seq: 1 });
    const aliceClientToken = joinRes.data["clientToken"];
    expect(typeof aliceClientToken).toBe("string");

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

    // 5. host_send JOIN_ACK + host_broadcast keyed by senderId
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
      perSenderRooms: {
        sender_alice: sanitizeRoomForPeer(room, "p_alice"),
        sender_bob: sanitizeRoomForPeer(room, "p_bob"),
      },
    });
    expect(bcRes.status).toBe(200);

    // 6. client_poll receives JOIN_ACK + sanitized roomSync (only Alice's guess!)
    const clientPoll = await post({
      action: "client_poll",
      code: "AB12C",
      senderId: "sender_alice",
      clientToken: aliceClientToken,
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

    // 7. client_send SUBMIT_GUESS with valid clientToken
    const guessRes = await post({
      action: "client_send",
      code: "AB12C",
      senderId: "sender_alice",
      clientToken: aliceClientToken,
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
      clientToken: aliceClientToken,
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

  it("resumes an existing relay room via host_poll without calling host_open and reconnects remote clients automatically", async () => {
    const actions: string[] = [];
    const baseFetch = makeRelayFetch();
    const spyingFetch: FetchLike = async (input, init) => {
      if (typeof init?.body === "string") {
        const parsed = JSON.parse(init.body) as { action?: string };
        if (parsed.action) actions.push(parsed.action);
      }
      return baseFetch(input, init);
    };

    const onClientSubmit1 = vi.fn();
    const host1 = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSubmit: onClientSubmit1,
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

    host1.start("RSM01");
    await flushAsync();
    const savedToken = host1.relayHostToken;
    expect(savedToken.length).toBeGreaterThan(0);

    const onRoomSync = vi.fn();
    const onJoinAck = vi.fn();
    const client = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync,
        onJoinAck,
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

    client.connect("RSM01", "p_alice", "אליס");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();
    expect(client.status).toBe("ready");

    // Capture persisted sender bindings before simulated host tab reload
    const savedSenders = host1.relayPlayerSenders;
    expect(savedSenders["p_alice"]).toBeTruthy();

    // Simulate host tab reload WITHOUT calling host1.dispose() (no host_close sent)
    actions.length = 0;
    const onClientJoin2 = vi.fn((_id: string, nick: string) => ({
      accepted: true,
      assignedNickname: nick,
    }));
    const onClientSubmit2 = vi.fn();
    const onRoomCodeChanged2 = vi.fn();

    const host2 = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: onClientJoin2,
        onClientSubmit: onClientSubmit2,
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
        onRoomCodeChanged: onRoomCodeChanged2,
      },
      {
        // Simulate PeerJS unavailable-id while resuming relay room
        peerFactory: () => {
          const listeners: Record<string, Array<(...args: unknown[]) => void>> = {};
          const mockPeer = {
            connect: vi.fn(),
            destroy: vi.fn(),
            on(event: string, cb: (...args: unknown[]) => void) {
              listeners[event] = listeners[event] ?? [];
              listeners[event].push(cb);
              if (event === "error") {
                queueMicrotask(() => cb({ type: "unavailable-id", message: "taken" }));
              }
              return mockPeer;
            },
          };
          return mockPeer as unknown as ReturnType<
            NonNullable<Parameters<typeof createHostTransport>[1]>["peerFactory"] &
              ((id?: string) => never)
          >;
        },
        broadcastChannelFactory: () => null,
        relayFetch: spyingFetch,
        relayPollIntervalMs: 200,
      },
    );

    host2.start("RSM01", savedToken, savedSenders);
    const resumedRoom = makeRoom("RSM01");
    resumedRoom.version = 10;
    resumedRoom.players["p_alice"]!.connected = false;
    host2.broadcast(resumedRoom, sanitizeRoomForPeer);

    await flushAsync();

    // Must NOT call host_open when existing relay room is alive, and must NOT change roomCode!
    expect(actions).toContain("host_poll");
    expect(actions).not.toContain("host_open");
    expect(host2.roomCode).toBe("RSM01");
    expect(onRoomCodeChanged2).not.toHaveBeenCalled();
    expect(host2.status).toBe("ready");

    // Advance poll cycles: client receives SYNC_ROOM with connected=false, auto-sends REJOIN, host2 binds Alice
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    expect(onRoomSync).toHaveBeenCalled();
    expect(onClientJoin2).toHaveBeenCalledWith("p_alice", "אליס", true);

    // Client can now submit guesses to the resumed host
    expect(client.submitGuess(1, "עתליה")).toBe(true);
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();
    expect(onClientSubmit2).toHaveBeenCalledWith("p_alice", 1, "עתליה");

    client.dispose();
    host2.dispose();
    host1.dispose();
  });

  it("falls back to host_open with the same room code and token if host_poll returns ROOM_NOT_FOUND on resume", async () => {
    const calls: Array<{ action: string; code: string; hostToken?: string }> = [];
    const baseFetch = makeRelayFetch();
    const spyingFetch: FetchLike = async (input, init) => {
      if (typeof init?.body === "string") {
        const parsed = JSON.parse(init.body) as {
          action: string;
          code: string;
          hostToken?: string;
        };
        calls.push(parsed);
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

    // Relay store is empty -> host_poll returns 404 ROOM_NOT_FOUND -> must fall back to host_open with same code & token
    host.start("RSM02", "host_persisted_token_42");
    await flushAsync(60);
    await vi.advanceTimersByTimeAsync(10);
    await flushAsync(60);

    expect(calls[0]).toMatchObject({
      action: "host_poll",
      code: "RSM02",
      hostToken: "host_persisted_token_42",
    });
    expect(calls[1]).toMatchObject({
      action: "host_open",
      code: "RSM02",
      hostToken: "host_persisted_token_42",
    });
    expect(host.status).toBe("ready");
    expect(host.roomCode).toBe("RSM02");
    expect(host.relayHostToken).toBe("host_persisted_token_42");

    host.dispose();
  });

  it("re-registers a fresh senderId and clientToken cleanly when a relay client reconnects via REJOIN", async () => {
    const relayFetch = makeRelayFetch();
    const onRoomSync = vi.fn();
    const onJoinAck = vi.fn();
    const onClientError = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({
          accepted: true,
          assignedNickname: nick || "אליס",
        }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch,
        relayPollIntervalMs: 200,
      },
    );

    host.start("RLY03");
    await flushAsync();
    expect(host.status).toBe("ready");

    const client = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync,
        onJoinAck,
        onKicked: vi.fn(),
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

    // Initial JOIN
    client.connect("RLY03", "p_alice", "אליס");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();
    expect(client.status).toBe("ready");

    // Leave clears token; reconnect with REJOIN registers a fresh senderId + clientToken
    client.leave();
    await flushAsync();
    expect(client.status).toBe("idle");

    client.connect("RLY03", "p_alice", "אליס", true);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();
    expect(client.status).toBe("ready");
    expect(onClientError).not.toHaveBeenCalled();

    // Host broadcasts after REJOIN -> new senderId receives Alice's sanitized snapshot
    host.broadcast(makeRoom("RLY03"), sanitizeRoomForPeer);
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    expect(onRoomSync).toHaveBeenCalled();
    const lastRoom = onRoomSync.mock.calls.at(-1)?.[0];
    expect(Object.keys(lastRoom.submissions[1] ?? {})).toEqual(["p_alice"]);
    expect(lastRoom.submissions[1]?.["p_bob"]).toBeUndefined();

    client.dispose();
    host.dispose();
  });

  it("rejects host_open overwrite from a different hostToken and preserves original host access", async () => {
    const relayFetch = makeRelayFetch();
    const post = async (body: Record<string, unknown>) => {
      const res = await relayFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    };

    // 1. Legitimate host opens room
    const open1 = await post({
      action: "host_open",
      code: "TEST1",
      hostToken: "legit-host-token-marker",
    });
    expect(open1.status).toBe(200);
    expect(open1.data).toEqual({ ok: true });

    // Queue a client message so we can confirm state is not wiped
    const sendRes = await post({
      action: "client_send",
      code: "TEST1",
      senderId: "sender_alice",
      payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
    });
    expect(sendRes.status).toBe(200);

    // 2. Different hostToken attempting host_open is rejected with 409 ROOM_ALREADY_EXISTS
    const open2 = await post({
      action: "host_open",
      code: "TEST1",
      hostToken: "takeover-host-token-marker",
    });
    expect(open2.status).toBe(409);
    expect(open2.data).toEqual({ ok: false, error: "ROOM_ALREADY_EXISTS" });

    // 3. Original host retains host_poll access and queued messages
    const legitPoll = await post({
      action: "host_poll",
      code: "TEST1",
      hostToken: "legit-host-token-marker",
      afterSeq: 0,
    });
    expect(legitPoll.status).toBe(200);
    expect(legitPoll.data).toEqual({
      ok: true,
      messages: [
        {
          seq: 1,
          senderId: "sender_alice",
          payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
        },
      ],
    });

    // 4. Attacker host_poll is rejected with 403 FORBIDDEN
    const attackerPoll = await post({
      action: "host_poll",
      code: "TEST1",
      hostToken: "takeover-host-token-marker",
      afterSeq: 0,
    });
    expect(attackerPoll.status).toBe(403);
    expect(attackerPoll.data).toEqual({ ok: false, error: "FORBIDDEN" });
  });

  it("treats host_open with the same hostToken as an idempotent refresh without wiping queues", async () => {
    const relayFetch = makeRelayFetch();
    const post = async (body: Record<string, unknown>) => {
      const res = await relayFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    };

    expect(
      (await post({ action: "host_open", code: "IDEM1", hostToken: "host-token-1" })).status,
    ).toBe(200);

    await post({
      action: "client_send",
      code: "IDEM1",
      senderId: "sender_alice",
      payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
    });

    // Advance 1 hour and retry host_open with the same token
    vi.advanceTimersByTime(60 * 60 * 1000);
    const retryOpen = await post({
      action: "host_open",
      code: "IDEM1",
      hostToken: "host-token-1",
    });
    expect(retryOpen.status).toBe(200);
    expect(retryOpen.data).toEqual({ ok: true });

    // Queued message is still intact
    const pollRes = await post({
      action: "host_poll",
      code: "IDEM1",
      hostToken: "host-token-1",
      afterSeq: 0,
    });
    expect(pollRes.status).toBe(200);
    expect(pollRes.data["messages"]).toHaveLength(1);
  });

  it("allows a new host_open after host_close or ROOM_TTL_MS expiry", async () => {
    const relayFetch = makeRelayFetch();
    const post = async (body: Record<string, unknown>) => {
      const res = await relayFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    };

    // Reuse after host_close
    expect((await post({ action: "host_open", code: "REUS1", hostToken: "host-a" })).status).toBe(
      200,
    );
    expect((await post({ action: "host_close", code: "REUS1", hostToken: "host-a" })).status).toBe(
      200,
    );
    expect((await post({ action: "host_open", code: "REUS1", hostToken: "host-b" })).status).toBe(
      200,
    );
    expect(
      (await post({ action: "host_poll", code: "REUS1", hostToken: "host-b", afterSeq: 0 })).status,
    ).toBe(200);

    // Reuse after ROOM_TTL_MS (2 hours) expiry
    vi.advanceTimersByTime(2 * 60 * 60 * 1000 + 1);
    const afterExpiry = await post({
      action: "host_open",
      code: "REUS1",
      hostToken: "host-c",
    });
    expect(afterExpiry.status).toBe(200);
    expect(afterExpiry.data).toEqual({ ok: true });

    expect(
      (await post({ action: "host_poll", code: "REUS1", hostToken: "host-c", afterSeq: 0 })).status,
    ).toBe(200);
    expect(
      (await post({ action: "host_poll", code: "REUS1", hostToken: "host-b", afterSeq: 0 })).status,
    ).toBe(403);
  });

  it("prevents concurrent host_open requests from overwriting each other", async () => {
    const relayFetch = makeRelayFetch();
    const post = async (body: Record<string, unknown>) => {
      const res = await relayFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    };

    const [resA, resB] = await Promise.all([
      post({ action: "host_open", code: "RACE1", hostToken: "host-alpha" }),
      post({ action: "host_open", code: "RACE1", hostToken: "host-beta" }),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const winnerToken = resA.status === 200 ? "host-alpha" : "host-beta";
    const loserToken = resA.status === 200 ? "host-beta" : "host-alpha";

    expect(
      (await post({ action: "host_poll", code: "RACE1", hostToken: winnerToken, afterSeq: 0 }))
        .status,
    ).toBe(200);
    expect(
      (await post({ action: "host_poll", code: "RACE1", hostToken: loserToken, afterSeq: 0 }))
        .status,
    ).toBe(403);
  });

  it("retries with a fresh room code in HostTransport when relay host_open returns 409", async () => {
    const relayFetch = makeRelayFetch();

    // Occupy TAKEN1 with another host
    const host1 = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: () => ({ accepted: true }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch,
        relayPollIntervalMs: 0,
      },
    );
    host1.start("TAKEN1");
    await flushAsync();
    expect(host1.status).toBe("ready");
    expect(host1.roomCode).toBe("TAKEN1");

    // Second host collides on TAKEN1 and should rotate to FRESH1
    const onRoomCodeChanged = vi.fn();
    const host2 = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: () => ({ accepted: true }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
        onRoomCodeChanged,
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch,
        relayPollIntervalMs: 0,
        generateRoomCode: () => "FRESH1",
      },
    );

    host2.start("TAKEN1");
    await flushAsync(60);

    expect(onRoomCodeChanged).toHaveBeenCalledWith("FRESH1");
    expect(host2.roomCode).toBe("FRESH1");
    expect(host2.status).toBe("ready");

    // Exhausting retries on consecutive 409s transitions host to error
    const host3 = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: () => ({ accepted: true }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch,
        relayPollIntervalMs: 0,
        generateRoomCode: () => "FRESH1",
        maxUnavailableIdRetries: 1,
      },
    );

    host3.start("TAKEN1");
    await flushAsync(60);
    expect(host3.status).toBe("error");

    host3.dispose();
    host2.dispose();
    host1.dispose();
  });
});
