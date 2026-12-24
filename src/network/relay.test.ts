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

  it("blocks unauthenticated REJOIN hijack, guess exfiltration, and disconnected nickname takeover over HTTPS Relay", async () => {
    const relayFetch = makeRelayFetch();
    const room = makeRoom("SEC99");
    room.players = {};
    room.submissions = { 1: {} };
    room.submittedPlayerIds = [];

    const onClientJoin = vi.fn((playerId: string, nickname: string, isRejoin: boolean) => {
      const existing = room.players[playerId];
      if (existing) {
        if (!isRejoin) {
          return { accepted: false, reason: "שחקן עם מזהה זה כבר מחובר לחדר" };
        }
        existing.connected = true;
        return {
          accepted: true,
          assignedNickname: existing.nickname,
          room: sanitizeRoomForPeer(room, playerId),
        };
      }
      const assignedNickname = Object.values(room.players).some((p) => p.nickname === nickname)
        ? `${nickname} 2`
        : nickname;
      room.players[playerId] = {
        id: playerId,
        nickname: assignedNickname,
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
        assignedNickname,
        room: sanitizeRoomForPeer(room, playerId),
      };
    });

    const onClientSubmit = vi.fn((playerId: string, round: number, guess: string) => {
      if (!room.submissions[round]) room.submissions[round] = {};
      room.submissions[round]![playerId] = {
        playerId,
        rawName: guess,
        normalizedName: guess,
        submittedAt: Date.now(),
      };
      if (!room.submittedPlayerIds.includes(playerId)) {
        room.submittedPlayerIds.push(playerId);
      }
    });

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin,
        onClientSubmit,
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled for relay test");
        },
        broadcastChannelFactory: () => null,
        relayFetch,
        relayPollIntervalMs: 100,
      },
    );

    const postRelay = async (body: Record<string, unknown>) => {
      const res = await relayFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return (await res.json()) as Record<string, unknown>;
    };

    host.start("SEC99");
    await flushAsync();
    expect(host.status).toBe("ready");

    // Step 1: Victim joins via relay and receives secret reconnectToken
    await postRelay({
      action: "client_send",
      code: "SEC99",
      senderId: "sender_victim",
      payload: { type: "JOIN", playerId: "p-victim-marker", nickname: "VictimMarker" },
    });
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();

    const victimPoll1 = await postRelay({
      action: "client_poll",
      code: "SEC99",
      senderId: "sender_victim",
      playerId: "p-victim-marker",
      afterSeq: 0,
    });
    const victimAck = (victimPoll1["messages"] as Array<{ payload: HostToClientMessage }>)[0]
      ?.payload as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
    expect(victimAck.accepted).toBe(true);
    expect(typeof victimAck.reconnectToken).toBe("string");
    const victimToken = victimAck.reconnectToken!;

    // Step 2: Victim submits secret guess in round 1
    await postRelay({
      action: "client_send",
      code: "SEC99",
      senderId: "sender_victim",
      payload: {
        type: "SUBMIT_GUESS",
        playerId: "p-victim-marker",
        round: 1,
        guess: "VictimSecretMarker",
      },
    });
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    host.broadcast(room, sanitizeRoomForPeer);
    expect(room.submissions[1]?.["p-victim-marker"]?.rawName).toBe("VictimSecretMarker");

    // Step 3: Control JOIN hijack attempt rejected
    await postRelay({
      action: "client_send",
      code: "SEC99",
      senderId: "sender_attacker_join",
      payload: { type: "JOIN", playerId: "p-victim-marker", nickname: "Attacker" },
    });
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    const attackerJoinPoll = await postRelay({
      action: "client_poll",
      code: "SEC99",
      senderId: "sender_attacker_join",
      afterSeq: 0,
    });
    expect((attackerJoinPoll["messages"] as Array<{ payload: unknown }>)[0]?.payload).toMatchObject({
      type: "JOIN_ACK",
      playerId: "p-victim-marker",
      accepted: false,
    });

    // Step 4: Attacker REJOIN without victim's reconnectToken MUST be rejected without leaking guess
    await postRelay({
      action: "client_send",
      code: "SEC99",
      senderId: "sender_attacker_rejoin",
      payload: { type: "REJOIN", playerId: "p-victim-marker", nickname: "VictimMarker" },
    });
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    const attackerRejoinPoll = await postRelay({
      action: "client_poll",
      code: "SEC99",
      senderId: "sender_attacker_rejoin",
      afterSeq: 0,
    });
    const attackerRejoinAck = (
      attackerRejoinPoll["messages"] as Array<{ payload: HostToClientMessage }>
    )[0]?.payload as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
    expect(attackerRejoinAck).toMatchObject({
      type: "JOIN_ACK",
      playerId: "p-victim-marker",
      accepted: false,
    });
    expect(attackerRejoinAck.room).toBeUndefined();

    // Step 5: Attacker cannot impersonate victim SUBMIT_GUESS
    await postRelay({
      action: "client_send",
      code: "SEC99",
      senderId: "sender_attacker_rejoin",
      payload: {
        type: "SUBMIT_GUESS",
        playerId: "p-victim-marker",
        round: 1,
        guess: "OverwrittenByAttacker",
      },
    });
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    expect(room.submissions[1]?.["p-victim-marker"]?.rawName).toBe("VictimSecretMarker");

    // Step 6: Legitimate victim's relay binding is still intact (NOT evicted)
    await postRelay({
      action: "client_send",
      code: "SEC99",
      senderId: "sender_victim",
      payload: {
        type: "SUBMIT_GUESS",
        playerId: "p-victim-marker",
        round: 1,
        guess: "VictimUpdatedSecret",
      },
    });
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    expect(room.submissions[1]?.["p-victim-marker"]?.rawName).toBe("VictimUpdatedSecret");

    // Step 7: Mark victim disconnected; unauthenticated JOIN with only "VictimMarker" creates a NEW player
    room.players["p-victim-marker"]!.connected = false;
    room.players["p-victim-marker"]!.score = 120;
    host.broadcast(room, sanitizeRoomForPeer);

    await postRelay({
      action: "client_send",
      code: "SEC99",
      senderId: "sender_nickname_attacker",
      payload: { type: "JOIN", playerId: "p-attacker-new", nickname: "VictimMarker" },
    });
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    const nickAttackPoll = await postRelay({
      action: "client_poll",
      code: "SEC99",
      senderId: "sender_nickname_attacker",
      afterSeq: 0,
    });
    const nickAttackAck = (
      nickAttackPoll["messages"] as Array<{ payload: HostToClientMessage }>
    )[0]?.payload as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
    expect(nickAttackAck).toMatchObject({
      type: "JOIN_ACK",
      playerId: "p-attacker-new",
      accepted: true,
      assignedNickname: "VictimMarker 2",
    });
    expect(room.players["p-victim-marker"]!.connected).toBe(false);
    expect(room.players["p-victim-marker"]!.score).toBe(120);
    expect(room.players["p-attacker-new"]!.score).toBe(0);

    // Step 8: Legitimate victim REJOIN with valid reconnectToken succeeds and restores seat
    await postRelay({
      action: "client_send",
      code: "SEC99",
      senderId: "sender_victim_reconnected",
      payload: {
        type: "REJOIN",
        playerId: "p-victim-marker",
        nickname: "VictimMarker",
        reconnectToken: victimToken,
      },
    });
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    const victimRejoinPoll = await postRelay({
      action: "client_poll",
      code: "SEC99",
      senderId: "sender_victim_reconnected",
      afterSeq: 0,
    });
    const victimRejoinAck = (
      victimRejoinPoll["messages"] as Array<{ payload: HostToClientMessage }>
    )[0]?.payload as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
    expect(victimRejoinAck).toMatchObject({
      type: "JOIN_ACK",
      playerId: "p-victim-marker",
      accepted: true,
      reconnectToken: victimToken,
    });
    expect(room.players["p-victim-marker"]!.connected).toBe(true);
    expect(room.players["p-victim-marker"]!.score).toBe(120);

    host.dispose();
  });
});
