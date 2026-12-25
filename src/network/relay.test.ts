import type { Context } from "@netlify/functions";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import handler, {
  resetMemoryStoreForTests,
  setMaxMemoryRoomsForTests,
} from "../../netlify/functions/room";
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

    // Step 1: Victim joins via relay and receives secret reconnectToken + per-sender clientToken
    const victimJoinSend = await postRelay({
      action: "client_send",
      code: "SEC99",
      senderId: "sender_victim",
      payload: { type: "JOIN", playerId: "p-victim-marker", nickname: "VictimMarker" },
    });
    const victimClientToken = victimJoinSend["clientToken"] as string;
    expect(typeof victimClientToken).toBe("string");
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();

    const victimPoll1 = await postRelay({
      action: "client_poll",
      code: "SEC99",
      senderId: "sender_victim",
      clientToken: victimClientToken,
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
      clientToken: victimClientToken,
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
    await flushAsync();
    expect(room.submissions[1]?.["p-victim-marker"]?.rawName).toBe("VictimSecretMarker");

    // Step 3: Control JOIN hijack attempt rejected
    const attackerJoinSend = await postRelay({
      action: "client_send",
      code: "SEC99",
      senderId: "sender_attacker_join",
      payload: { type: "JOIN", playerId: "p-victim-marker", nickname: "Attacker" },
    });
    const attackerJoinClientToken = attackerJoinSend["clientToken"] as string;
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    const attackerJoinPoll = await postRelay({
      action: "client_poll",
      code: "SEC99",
      senderId: "sender_attacker_join",
      clientToken: attackerJoinClientToken,
      afterSeq: 0,
    });
    expect((attackerJoinPoll["messages"] as Array<{ payload: unknown }>)[0]?.payload).toMatchObject(
      {
        type: "JOIN_ACK",
        playerId: "p-victim-marker",
        accepted: false,
      },
    );

    // Step 4: Attacker REJOIN without victim's reconnectToken MUST be rejected without leaking guess
    const attackerRejoinSend = await postRelay({
      action: "client_send",
      code: "SEC99",
      senderId: "sender_attacker_rejoin",
      payload: { type: "REJOIN", playerId: "p-victim-marker", nickname: "VictimMarker" },
    });
    const attackerRejoinClientToken = attackerRejoinSend["clientToken"] as string;
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    const attackerRejoinPoll = await postRelay({
      action: "client_poll",
      code: "SEC99",
      senderId: "sender_attacker_rejoin",
      clientToken: attackerRejoinClientToken,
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
      clientToken: attackerRejoinClientToken,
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
      clientToken: victimClientToken,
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
    await flushAsync();

    const nickAttackSend = await postRelay({
      action: "client_send",
      code: "SEC99",
      senderId: "sender_nickname_attacker",
      payload: { type: "JOIN", playerId: "p-attacker-new", nickname: "VictimMarker" },
    });
    const nickAttackClientToken = nickAttackSend["clientToken"] as string;
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    const nickAttackPoll = await postRelay({
      action: "client_poll",
      code: "SEC99",
      senderId: "sender_nickname_attacker",
      clientToken: nickAttackClientToken,
      afterSeq: 0,
    });
    const nickAttackAck = (nickAttackPoll["messages"] as Array<{ payload: HostToClientMessage }>)[0]
      ?.payload as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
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
    const victimRejoinSend = await postRelay({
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
    const victimRejoinClientToken = victimRejoinSend["clientToken"] as string;
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    const victimRejoinPoll = await postRelay({
      action: "client_poll",
      code: "SEC99",
      senderId: "sender_victim_reconnected",
      clientToken: victimRejoinClientToken,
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

  it("uploads single baseRoom + playerCurrentSubmissions + senderToPlayerId (no perPlayerRooms / perSenderRooms) and projects without leaking opponent guesses", async () => {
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

    // Register Alice and Bob via client_send so they receive clientTokens and bind on host
    const aliceJoinRes = await baseFetch("/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "client_send",
        code: "DEDU1",
        senderId: "sender_alice",
        payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
      }),
    });
    const aliceToken = ((await aliceJoinRes.json()) as { clientToken: string }).clientToken;

    const bobJoinRes = await baseFetch("/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "client_send",
        code: "DEDU1",
        senderId: "sender_bob",
        payload: { type: "JOIN", playerId: "p_bob", nickname: "בוב" },
      }),
    });
    const bobToken = ((await bobJoinRes.json()) as { clientToken: string }).clientToken;

    // Advance one poll cycle so host binds sender_alice -> p_alice and sender_bob -> p_bob
    await vi.advanceTimersByTimeAsync(250);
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
      expect(lastBroadcast!["senderToPlayerId"]).toEqual({
        sender_alice: "p_alice",
        sender_bob: "p_bob",
      });
      expect(lastBroadcast!["perPlayerRooms"]).toBeUndefined();
      expect(lastBroadcast!["perSenderRooms"]).toBeUndefined();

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
          clientToken: aliceToken,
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
          clientToken: bobToken,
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

    // Initial JOIN issues host reconnectToken
    client.connect("RLY03", "p_alice", "אליס");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();
    expect(client.status).toBe("ready");

    const initialAck = onJoinAck.mock.calls.at(-1)?.[0] as Extract<
      HostToClientMessage,
      { type: "JOIN_ACK" }
    >;
    expect(typeof initialAck?.reconnectToken).toBe("string");

    // Reconnect with REJOIN + host-issued reconnectToken registers a fresh senderId + clientToken
    client.connect("RLY03", "p_alice", "אליס", true, initialAck.reconnectToken);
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

  it("rate-limits burst host_open room creation per IP with 429 RATE_LIMITED and Retry-After", async () => {
    const statuses: number[] = [];
    let firstThrottledRetryAfter: string | null = null;
    let firstThrottledBody: Record<string, unknown> | null = null;

    for (let i = 1; i <= 50; i += 1) {
      const code = `TEST${String(i).padStart(4, "0")}`;
      const req = new Request("https://namesis.local/api/room", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-nf-client-connection-ip": "203.0.113.10",
        },
        body: JSON.stringify({ action: "host_open", code, hostToken: "probe-host-token" }),
      });
      const res = await handler(req, { ip: "203.0.113.10" } as Context);
      statuses.push(res.status);
      if (res.status === 429 && firstThrottledBody === null) {
        firstThrottledRetryAfter = res.headers.get("Retry-After");
        firstThrottledBody = (await res.json()) as Record<string, unknown>;
      }
    }

    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(200));
    expect(statuses.slice(10)).toEqual(Array(40).fill(429));
    expect(firstThrottledBody).toEqual({ ok: false, error: "RATE_LIMITED" });
    expect(Number(firstThrottledRetryAfter)).toBeGreaterThanOrEqual(1);
    expect(Number(firstThrottledRetryAfter)).toBeLessThanOrEqual(600);

    // Rejected room TEST0050 was not persisted
    const pollRejected = await handler(
      new Request("https://namesis.local/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "host_poll",
          code: "TEST0050",
          hostToken: "probe-host-token",
          afterSeq: 0,
        }),
      }),
    );
    expect(pollRejected.status).toBe(404);

    // Advancing past the 10-minute window restores room creation quota
    vi.advanceTimersByTime(10 * 60 * 1000 + 1);
    const afterWindow = await handler(
      new Request("https://namesis.local/api/room", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-nf-client-connection-ip": "203.0.113.10",
        },
        body: JSON.stringify({
          action: "host_open",
          code: "TEST0051",
          hostToken: "probe-host-token",
        }),
      }),
      { ip: "203.0.113.10" } as Context,
    );
    expect(afterWindow.status).toBe(200);
  });

  it("exempts idempotent same-hostToken refreshes from host_open rate limiting", async () => {
    const ip = "203.0.113.55";
    const postAsIp = (body: Record<string, unknown>) =>
      handler(
        new Request("https://namesis.local/api/room", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
        { ip } as Context,
      );

    // Create 10 rooms to exhaust the per-IP window
    for (let i = 1; i <= 10; i += 1) {
      const res = await postAsIp({
        action: "host_open",
        code: `IDMP${String(i).padStart(2, "0")}`,
        hostToken: `token-${i}`,
      });
      expect(res.status).toBe(200);
    }

    // Creating an 11th distinct room is throttled
    const blocked = await postAsIp({
      action: "host_open",
      code: "IDMP11",
      hostToken: "token-11",
    });
    expect(blocked.status).toBe(429);

    // Idempotent refresh on an existing room with matching hostToken still succeeds
    for (let i = 0; i < 5; i += 1) {
      const refresh = await postAsIp({
        action: "host_open",
        code: "IDMP01",
        hostToken: "token-1",
      });
      expect(refresh.status).toBe(200);
      expect(await refresh.json()).toEqual({ ok: true });
    }
  });

  it("isolates host_open rate limits per IP, prefers context.ip, and ignores spoofed x-forwarded-for", async () => {
    // Exhaust IP A via x-nf-client-connection-ip fallback
    for (let i = 1; i <= 10; i += 1) {
      const res = await handler(
        new Request("https://namesis.local/api/room", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-nf-client-connection-ip": "198.51.100.1",
          },
          body: JSON.stringify({
            action: "host_open",
            code: `IPA${String(i).padStart(3, "0")}`,
            hostToken: "tok-a",
          }),
        }),
      );
      expect(res.status).toBe(200);
    }

    const blockedA = await handler(
      new Request("https://namesis.local/api/room", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-nf-client-connection-ip": "198.51.100.1",
        },
        body: JSON.stringify({ action: "host_open", code: "IPA011", hostToken: "tok-a" }),
      }),
    );
    expect(blockedA.status).toBe(429);

    // Different IP B is unaffected; context.ip takes precedence over x-nf-client-connection-ip
    const allowedB = await handler(
      new Request("https://namesis.local/api/room", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-nf-client-connection-ip": "198.51.100.1",
        },
        body: JSON.stringify({ action: "host_open", code: "IPB001", hostToken: "tok-b" }),
      }),
      { ip: "198.51.100.2" } as Context,
    );
    expect(allowedB.status).toBe(200);

    // Spoofing x-forwarded-for without Netlify IP headers maps to the shared fallback bucket
    for (let i = 1; i <= 10; i += 1) {
      const res = await handler(
        new Request("https://namesis.local/api/room", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-forwarded-for": `192.0.2.${i}`,
          },
          body: JSON.stringify({
            action: "host_open",
            code: `XFF${String(i).padStart(3, "0")}`,
            hostToken: "tok-xff",
          }),
        }),
      );
      expect(res.status).toBe(200);
    }

    const blockedSpoof = await handler(
      new Request("https://namesis.local/api/room", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-for": "192.0.2.99",
        },
        body: JSON.stringify({ action: "host_open", code: "XFF011", hostToken: "tok-xff" }),
      }),
    );
    expect(blockedSpoof.status).toBe(429);
  });

  it("enforces memoryStoreMap room capacity with 503 CAPACITY_EXCEEDED and prunes expired idle rooms", async () => {
    setMaxMemoryRoomsForTests(3);

    const openRoom = (code: string, ip: string, hostToken = "tok") =>
      handler(
        new Request("https://namesis.local/api/room", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "host_open", code, hostToken }),
        }),
        { ip } as Context,
      );

    expect((await openRoom("CAP01", "203.0.113.1")).status).toBe(200);
    expect((await openRoom("CAP02", "203.0.113.2")).status).toBe(200);
    expect((await openRoom("CAP03", "203.0.113.3")).status).toBe(200);

    // 4th active room exceeds capacity even from a fresh IP
    const rejected = await openRoom("CAP04", "203.0.113.4");
    expect(rejected.status).toBe(503);
    expect(await rejected.json()).toEqual({ ok: false, error: "CAPACITY_EXCEEDED" });

    // Join a client to CAP01 so CAP01 uses full 2h TTL while CAP02/CAP03 remain idle (15m TTL)
    const joinRes = await handler(
      new Request("https://namesis.local/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "client_send",
          code: "CAP01",
          senderId: "sender_alive",
          payload: { type: "JOIN", playerId: "p_alive", nickname: "אליס" },
        }),
      }),
    );
    expect(joinRes.status).toBe(200);

    // Advance 15 minutes + 1ms: idle rooms CAP02 & CAP03 expire and are pruned on next host_open
    vi.advanceTimersByTime(15 * 60 * 1000 + 1);

    const afterPrune = await openRoom("CAP04", "203.0.113.4");
    expect(afterPrune.status).toBe(200);
    expect(await afterPrune.json()).toEqual({ ok: true });

    // Active room CAP01 (with a joined client) is still alive after 15 minutes
    const cap01Poll = await handler(
      new Request("https://namesis.local/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "host_poll",
          code: "CAP01",
          hostToken: "tok",
          afterSeq: 0,
        }),
      }),
    );
    expect(cap01Poll.status).toBe(200);
  });
});
