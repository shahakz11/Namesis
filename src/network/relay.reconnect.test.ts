import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { areAllActiveSubmitted, sanitizeRoomForPeer } from "@/engine/room";
import type { HostToClientMessage } from "@/types";
import { createInputScreen } from "@/ui/screens/input";
import { resetMemoryStoreForTests } from "../../server/room";
import { flushAsync, makeRelayFetch, makeRoom } from "../../tests/helpers/relayTestHarness";
import { createClientTransport } from "./clientTransport";
import { createHostTransport } from "./hostTransport";
import type { FetchLike, PeerLike } from "./protocol";

describe("Netlify HTTPS Relay (/api/room) — liveness, REJOIN security & reconnect backoff", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetMemoryStoreForTests();
  });

  it("disconnects silent relay clients after liveness timeout, unblocks round completion, renders mid-round kick button, and preserves REJOIN recovery", async () => {
    const baseFetch = makeRelayFetch();
    let dropBobTraffic = false;

    const bobFetch: FetchLike = async (input, init) => {
      if (dropBobTraffic) {
        throw new Error("Simulated tab closed / offline");
      }
      return baseFetch(input, init);
    };

    const room = makeRoom("LIVE1");
    room.submissions = { 1: {} };
    room.submittedPlayerIds = [];
    room.players["p_alice"]!.connected = true;
    room.players["p_bob"]!.connected = true;

    const onPeerDisconnected = vi.fn((playerId: string) => {
      const p = room.players[playerId];
      if (p) p.connected = false;
    });
    const onClientJoin = vi.fn((playerId: string, nick: string, _isRejoin: boolean) => {
      const p = room.players[playerId];
      if (p) {
        p.connected = true;
      }
      return {
        accepted: true,
        assignedNickname: p?.nickname ?? nick,
        room: sanitizeRoomForPeer(room, playerId),
      };
    });

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin,
        onClientSubmit: (playerId, round, guess) => {
          room.submissions[round] ??= {};
          room.submissions[round]![playerId] = {
            playerId,
            rawName: guess,
            normalizedName: guess,
            submittedAt: Date.now(),
          };
          if (!room.submittedPlayerIds.includes(playerId)) {
            room.submittedPlayerIds.push(playerId);
          }
        },
        onClientLeave: vi.fn(),
        onPeerDisconnected,
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: baseFetch,
        relayPollIntervalMs: 500,
        relayClientTimeoutMs: 6_000,
        relayLivenessSweepIntervalMs: 1_000,
      },
    );

    host.start("LIVE1");
    await flushAsync();

    const alice = createClientTransport(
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
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: baseFetch,
        relayPollIntervalMs: 500,
      },
    );

    let bobReconnectToken: string | undefined;
    const bob = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: (ack) => {
          if (ack.accepted) {
            bobReconnectToken = ack.reconnectToken;
          }
        },
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: bobFetch,
        relayPollIntervalMs: 500,
      },
    );

    alice.connect("LIVE1", "p_alice", "אליס");
    bob.connect("LIVE1", "p_bob", "בוב");
    await vi.advanceTimersByTimeAsync(1_200);
    await flushAsync();
    expect(typeof bobReconnectToken).toBe("string");
    host.broadcast(room, sanitizeRoomForPeer);

    // Both Alice and Bob stay connected over 8s while polling actively (> 6s timeout)
    for (let i = 0; i < 8; i += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
      await flushAsync();
    }
    expect(onPeerDisconnected).not.toHaveBeenCalled();

    // Alice submits her guess, but Bob hasn't submitted yet -> round still waiting
    alice.submitGuess(1, "אחיתופל");
    await vi.advanceTimersByTimeAsync(1_000);
    await flushAsync();
    expect(areAllActiveSubmitted(room)).toBe(false);

    // Bob's browser tab abruptly dies (no LEAVE sent, polls fail/stop)
    dropBobTraffic = true;
    bob.dispose();

    // Advance past liveness timeout (6s) -> host detects silent Bob and fires onPeerDisconnected
    for (let i = 0; i < 7; i += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
      await flushAsync();
    }
    expect(onPeerDisconnected).toHaveBeenCalledTimes(1);
    expect(onPeerDisconnected).toHaveBeenCalledWith("p_bob");
    expect(room.players["p_bob"]?.connected).toBe(false);
    expect(room.players["p_alice"]?.connected).toBe(true);

    // Round completion is now unblocked!
    expect(areAllActiveSubmitted(room)).toBe(true);

    // Mid-round kick button renders for disconnected Bob on the host's input screen
    const inputScreen = createInputScreen(room, "host", null, {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    const kickBtn = inputScreen.element.querySelector('button[aria-label="הסרת שחקן מנותק בוב"]');
    expect(kickBtn).not.toBeNull();

    // Bob reconnects later using REJOIN with his secret seat token -> reclaims disconnected seat and score (70)
    const onBobRejoinAck = vi.fn();
    const bobRejoin = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: onBobRejoinAck,
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: baseFetch,
        relayPollIntervalMs: 500,
      },
    );
    bobRejoin.connect("LIVE1", "p_bob", "בוב", true, bobReconnectToken);
    await vi.advanceTimersByTimeAsync(1_200);
    await flushAsync();

    expect(onClientJoin).toHaveBeenLastCalledWith("p_bob", "בוב", true);
    expect(onBobRejoinAck).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "JOIN_ACK",
        playerId: "p_bob",
        accepted: true,
      }),
    );
    expect(room.players["p_bob"]?.connected).toBe(true);
    expect(room.players["p_bob"]?.score).toBe(70);

    bobRejoin.dispose();
    alice.dispose();
    host.dispose();
  });

  it("escalates 403, 410, and consecutive 5xx host_poll failures away from ready when PeerJS is inactive, and recovers on healthy poll", async () => {
    // 1. Consecutive 5xx -> reconnecting (2) -> offline (5) -> healthy 200 -> ready
    let pollMode: "ok" | "503" | "404" | "410" | "403" = "ok";
    let pollCalls = 0;

    const controlledFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
      if (body.action === "host_open") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (body.action === "host_poll") {
        pollCalls += 1;
        if (pollMode === "503") {
          return new Response(JSON.stringify({ ok: false, error: "UPSTREAM_ERROR" }), {
            status: 503,
          });
        }
        if (pollMode === "404") {
          return new Response(JSON.stringify({ ok: false, error: "ROOM_NOT_FOUND" }), {
            status: 404,
          });
        }
        if (pollMode === "410") {
          return new Response(JSON.stringify({ ok: false, error: "ROOM_CLOSED" }), {
            status: 410,
          });
        }
        if (pollMode === "403") {
          return new Response(JSON.stringify({ ok: false, error: "FORBIDDEN" }), {
            status: 403,
          });
        }
        return new Response(JSON.stringify({ ok: true, messages: [], presence: {} }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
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
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: controlledFetch,
        relayPollIntervalMs: 200,
      },
    );

    host.start("ERR01");
    await flushAsync();
    expect(host.status).toBe("ready");

    // Trigger 2 consecutive 503s -> reconnecting
    pollMode = "503";
    await vi.advanceTimersByTimeAsync(200);
    await flushAsync();
    expect(host.status).toBe("ready");
    await vi.advanceTimersByTimeAsync(200);
    await flushAsync();
    expect(host.status).toBe("reconnecting");

    // 3 more consecutive 503s (total 5) -> offline
    await vi.advanceTimersByTimeAsync(600);
    await flushAsync();
    expect(host.status).toBe("offline");

    // Healthy poll restores ready
    pollMode = "ok";
    await vi.advanceTimersByTimeAsync(200);
    await flushAsync();
    expect(host.status).toBe("ready");

    // 410 ROOM_CLOSED is terminal -> clears relayActive, stops polling, transitions to offline
    pollMode = "410";
    await vi.advanceTimersByTimeAsync(200);
    await flushAsync();
    expect(host.status).toBe("offline");
    const pollsAfter410 = pollCalls;
    await vi.advanceTimersByTimeAsync(1_000);
    await flushAsync();
    expect(pollCalls).toBe(pollsAfter410);
    host.dispose();

    // 2. 403 is terminal -> transitions to error and stops polling
    pollMode = "ok";
    const host403 = createHostTransport(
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
        relayFetch: controlledFetch,
        relayPollIntervalMs: 200,
      },
    );

    host403.start("ERR02");
    await flushAsync();
    expect(host403.status).toBe("ready");

    pollMode = "403";
    await vi.advanceTimersByTimeAsync(200);
    await flushAsync();
    expect(host403.status).toBe("error");
    host403.dispose();

    // 3. When PeerJS IS active (ready), relay 404 does NOT downgrade host status from ready
    const peerListeners: Record<string, Array<(...args: unknown[]) => void>> = {};
    const mockPeer = {
      id: "namesis-ERR03",
      connect: vi.fn(),
      destroy: vi.fn(),
      on(event: string, cb: (...args: unknown[]) => void) {
        const list = peerListeners[event] ?? [];
        list.push(cb);
        peerListeners[event] = list;
        return this;
      },
    } as unknown as PeerLike;

    pollMode = "ok";
    const hostWithPeer = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => mockPeer,
        eagerPeerFallback: true,
        broadcastChannelFactory: () => null,
        relayFetch: controlledFetch,
        relayPollIntervalMs: 200,
      },
    );

    hostWithPeer.start("ERR03");
    await flushAsync();
    for (const cb of peerListeners["open"] ?? []) {
      cb("namesis-ERR03");
    }
    expect(hostWithPeer.status).toBe("ready");

    pollMode = "404";
    await vi.advanceTimersByTimeAsync(200);
    await flushAsync();
    expect(hostWithPeer.status).toBe("ready");
    hostWithPeer.dispose();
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

  it("runs bounded exponential-backoff reconnects in relay mode, supports manual reconnect(), and treats 404 ROOM_NOT_FOUND as terminal room_closed", async () => {
    const baseRelayFetch = makeRelayFetch();
    let failNetwork = false;
    const flakyRelayFetch: FetchLike = async (url, init) => {
      if (failNetwork) {
        throw new Error("Simulated offline network");
      }
      return baseRelayFetch(url, init);
    };

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({
          accepted: true,
          assignedNickname: nick || "אליס",
          room: sanitizeRoomForPeer(makeRoom("RLY77"), _id),
        }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS should not be used");
        },
        broadcastChannelFactory: () => null,
        relayFetch: baseRelayFetch,
        relayPollIntervalMs: 100,
      },
    );

    host.start("RLY77");
    await flushAsync();

    const reconnectStates: Array<{
      state: string;
      attempt: number;
      maxAttempts: number;
      reason: string | null;
    }> = [];
    const onHostDisconnected = vi.fn();

    const client = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onReconnectStateChange: (s) => reconnectStates.push({ ...s }),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected,
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS should not be used during relay reconnect");
        },
        broadcastChannelFactory: () => null,
        relayFetch: flakyRelayFetch,
        relayPollIntervalMs: 100,
        reconnectBaseDelayMs: 200,
        maxReconnectAttempts: 2,
      },
    );

    client.connect("RLY77", "p_alice", "אליס");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();

    expect(client.status).toBe("ready");
    expect(client.reconnectState).toEqual({
      state: "idle",
      attempt: 0,
      maxAttempts: 2,
      reason: null,
    });

    // Drop network -> 5 consecutive poll errors trigger bounded backoff retries (attempt 1: 200ms, attempt 2: 400ms) -> terminal offline
    failNetwork = true;
    for (let i = 0; i < 6; i += 1) {
      await vi.advanceTimersByTimeAsync(110);
      await flushAsync();
    }

    expect(client.status).toBe("reconnecting");
    expect(client.reconnectState).toEqual({
      state: "reconnecting",
      attempt: 1,
      maxAttempts: 2,
      reason: null,
    });
    expect(onHostDisconnected).not.toHaveBeenCalled();

    // Advance past attempt 1 (200ms) -> fails -> schedules attempt 2 (400ms)
    await vi.advanceTimersByTimeAsync(210);
    await flushAsync();
    expect(client.status).toBe("reconnecting");
    expect(client.reconnectState).toEqual({
      state: "reconnecting",
      attempt: 2,
      maxAttempts: 2,
      reason: null,
    });

    // Advance past attempt 2 (400ms) -> exhausts retries -> offline (connection_lost)
    await vi.advanceTimersByTimeAsync(410);
    await flushAsync();
    expect(client.status).toBe("offline");
    expect(client.reconnectState).toEqual({
      state: "offline",
      attempt: 2,
      maxAttempts: 2,
      reason: "connection_lost",
    });
    expect(onHostDisconnected).toHaveBeenCalledTimes(1);

    // Restore network and call manual reconnect() -> transitions back to reconnecting (attempt 1) -> ready
    failNetwork = false;
    expect(client.reconnect()).toBe(true);
    expect(client.status).toBe("reconnecting");
    expect(client.reconnectState).toEqual({
      state: "reconnecting",
      attempt: 1,
      maxAttempts: 2,
      reason: null,
    });

    await flushAsync();
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();

    expect(client.status).toBe("ready");
    expect(client.reconnectState).toEqual({
      state: "idle",
      attempt: 0,
      maxAttempts: 2,
      reason: null,
    });

    // Closing host room -> relay returns 404 ROOM_NOT_FOUND -> immediately enters terminal offline (room_closed) without retries
    host.dispose();
    await flushAsync();
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();

    expect(client.status).toBe("offline");
    expect(client.reconnectState).toEqual({
      state: "offline",
      attempt: 0,
      maxAttempts: 2,
      reason: "room_closed",
    });
    expect(onHostDisconnected).toHaveBeenCalledTimes(2);
    expect(reconnectStates.some((s) => s.state === "reconnecting" && s.attempt === 1)).toBe(true);
    expect(reconnectStates.some((s) => s.state === "offline" && s.reason === "room_closed")).toBe(
      true,
    );

    client.dispose();
  });

  it("awaits relayPost in submitGuess and returns false on network error, 500, 404 ROOM_NOT_FOUND, or 410 ROOM_CLOSED", async () => {
    const baseRelayFetch = makeRelayFetch();
    let mode: "ok" | "network_fail" | "server_500" | "room_404" | "room_410" = "ok";
    const controlledFetch: FetchLike = async (url, init) => {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      if (body.action === "client_send" && body.payload?.type === "SUBMIT_GUESS") {
        if (mode === "network_fail") {
          throw new Error("Network dropped");
        }
        if (mode === "server_500") {
          return new Response(JSON.stringify({ ok: false, error: "INTERNAL" }), { status: 500 });
        }
        if (mode === "room_404") {
          return new Response(JSON.stringify({ ok: false, error: "ROOM_NOT_FOUND" }), {
            status: 404,
          });
        }
        if (mode === "room_410") {
          return new Response(JSON.stringify({ ok: false, error: "ROOM_CLOSED" }), {
            status: 410,
          });
        }
      }
      return baseRelayFetch(url, init);
    };

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({
          accepted: true,
          assignedNickname: nick || "אליס",
          room: sanitizeRoomForPeer(makeRoom("SUB88"), _id),
        }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS should not be used");
        },
        broadcastChannelFactory: () => null,
        relayFetch: baseRelayFetch,
        relayPollIntervalMs: 100,
      },
    );

    host.start("SUB88");
    await flushAsync();

    const onHostDisconnected = vi.fn();
    const client = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected,
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS should not be used");
        },
        broadcastChannelFactory: () => null,
        relayFetch: controlledFetch,
        relayPollIntervalMs: 100,
      },
    );

    client.connect("SUB88", "p_alice", "אליס");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    expect(client.status).toBe("ready");

    mode = "network_fail";
    expect(await client.submitGuess(1, "עתליה")).toBe(false);

    mode = "server_500";
    expect(await client.submitGuess(1, "עתליה")).toBe(false);

    mode = "ok";
    expect(await client.submitGuess(1, "עתליה")).toBe(true);

    mode = "room_410";
    expect(await client.submitGuess(1, "עתליה")).toBe(false);
    expect(client.status).toBe("offline");
    expect(client.reconnectState.reason).toBe("room_closed");
    expect(onHostDisconnected).toHaveBeenCalledTimes(1);

    client.dispose();
    host.dispose();
  });
});
