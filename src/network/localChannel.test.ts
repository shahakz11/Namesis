import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sanitizeRoomForPeer } from "@/engine/room";
import type { HostToClientMessage, SanitizedRoomState } from "@/types";
import relayHandler, { resetMemoryStoreForTests } from "../../server/room";
import {
  flushMicrotasks,
  MockBroadcastChannelHub,
  MockDataConnection,
  MockPeerNetwork,
  makeTestRoom,
} from "../../tests/helpers/peerTestHarness";
import { createClientTransport } from "./clientTransport";
import { createHostTransport, type HostTransportCallbacks } from "./hostTransport";
import { BROADCAST_CHANNEL_NAME, peerIdForRoom } from "./protocol";

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

describe("Same-browser multi-tab BroadcastChannel (namesis_channel_v2)", () => {
  it("connects local tabs via message passing with per-peer sanitization and ignores stale localStorage", async () => {
    const hub = new MockBroadcastChannelHub();
    const peerNet = new MockPeerNetwork();
    const onClientSubmit = vi.fn();
    const onHostDisconnected = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSubmit,
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: hub.create,
      },
    );
    host.start("LOCAL");
    await flushMicrotasks();

    const aliceSyncs: SanitizedRoomState[] = [];
    const bobSyncs: SanitizedRoomState[] = [];

    const clientAlice = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: (r) => aliceSyncs.push(r),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected,
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: hub.create,
      },
    );

    const clientBob = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: (r) => bobSyncs.push(r),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: hub.create,
      },
    );

    clientAlice.connect("LOCAL", "p_alice", "אליס");
    clientBob.connect("LOCAL", "p_bob", "בוב");

    expect(clientAlice.isLocalTab).toBe(true);
    expect(clientAlice.status).toBe("ready");
    expect(clientBob.isLocalTab).toBe(true);
    expect(clientBob.status).toBe("ready");

    // Submit over BroadcastChannel
    expect(await clientAlice.submitGuess(1, "אחיתופל")).toBe(true);
    expect(onClientSubmit).toHaveBeenCalledWith("p_alice", 1, "אחיתופל");

    // Broadcast sanitized per-peer state over BroadcastChannel
    host.broadcast(makeTestRoom({ code: "LOCAL", phase: "input" }), sanitizeRoomForPeer);
    expect(Object.keys(aliceSyncs.at(-1)!.submissions[1] ?? {})).toEqual(["p_alice"]);
    expect(Object.keys(bobSyncs.at(-1)!.submissions[1] ?? {})).toEqual(["p_bob"]);

    // Host dispose notifies local tabs immediately
    host.dispose();
    expect(onHostDisconnected).toHaveBeenCalledTimes(1);
    expect(clientAlice.status).toBe("offline");

    // Stale localStorage entry MUST NOT hijack a new client join when no live host answers probe
    localStorage.setItem("namesis_room_STALE", JSON.stringify(makeTestRoom({ code: "STALE" })));
    const onError = vi.fn();
    const clientStale = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError,
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: hub.create,
        localProbeTimeoutMs: 50,
        maxPeerUnavailableRetries: 0,
      },
    );
    clientStale.connect("STALE", "p_test", "טסט");
    vi.advanceTimersByTime(60);
    await flushMicrotasks();

    expect(clientStale.isLocalTab).toBe(false);
    expect(onError).toHaveBeenCalledWith("PEER_UNAVAILABLE", expect.any(String));

    clientAlice.dispose();
    clientBob.dispose();
    clientStale.dispose();
  });
});

describe("Cross-transport reserved host and bot seat protection", () => {
  it("blocks remote JOIN, REJOIN, SUBMIT_GUESS, and LEAVE on host and bot seats across PeerJS, BroadcastChannel, and HTTP relay", async () => {
    resetMemoryStoreForTests();
    const peerNet = new MockPeerNetwork();
    const bcNet = new MockBroadcastChannelHub();
    const relayFetch = async (input: string, init?: RequestInit): Promise<Response> => {
      const req = new Request(`https://namesis.netlify.app${input}`, {
        method: init?.method ?? "POST",
        headers: init?.headers,
        body: init?.body,
      });
      return relayHandler(req);
    };

    const roomCode = "GUARD";
    const hostId = `host_${roomCode}`;
    const botId = "bot_m1_abcd";
    const customHostId = "p_local_host_flag";
    const customBotId = "p_local_bot_flag";
    const secretHostGuess = "אחיתופל";

    const room = makeTestRoom({ code: roomCode, phase: "input" });
    room.players[hostId] = {
      id: hostId,
      nickname: "מארח",
      score: 0,
      isBot: false,
      isHost: true,
      connected: true,
      joinedMidRound: false,
      streak: 0,
      validRounds: 0,
      firstPlaceCount: 0,
      bestRarityCount: null,
    };
    room.players[botId] = {
      id: botId,
      nickname: "בוט-דני",
      score: 0,
      isBot: true,
      isHost: false,
      connected: true,
      joinedMidRound: false,
      streak: 0,
      validRounds: 0,
      firstPlaceCount: 0,
      bestRarityCount: null,
    };
    // Non-prefixed seats marked isHost/isBot to verify hostTransport's own defense-in-depth guard
    room.players[customHostId] = { ...room.players[hostId]!, id: customHostId };
    room.players[customBotId] = { ...room.players[botId]!, id: customBotId };
    room.submissions[1] = {
      ...room.submissions[1],
      [hostId]: {
        playerId: hostId,
        rawName: secretHostGuess,
        normalizedName: secretHostGuess,
        submittedAt: Date.now(),
      },
      [customHostId]: {
        playerId: customHostId,
        rawName: secretHostGuess,
        normalizedName: secretHostGuess,
        submittedAt: Date.now(),
      },
    };
    room.submittedPlayerIds = [hostId, customHostId];

    const onClientJoin = vi.fn<HostTransportCallbacks["onClientJoin"]>((_id, nick) => ({
      accepted: true,
      assignedNickname: nick,
      room: sanitizeRoomForPeer(room, _id),
    }));
    const onClientSubmit = vi.fn();
    const onClientLeave = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin,
        onClientSubmit,
        onClientLeave,
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        eagerPeerFallback: true,
        broadcastChannelFactory: bcNet.create,
        relayFetch,
        relayPollIntervalMs: 100,
      },
    );

    host.start(roomCode);
    await flushMicrotasks();
    host.broadcast(room, sanitizeRoomForPeer);
    await flushMicrotasks();

    const hostPeer = peerNet.getPeer(peerIdForRoom(roomCode))!;

    // 1. PeerJS: reserved prefixes rejected with INVALID_MESSAGE; isHost/isBot non-prefixed seats rejected with JOIN_ACK(accepted: false)
    // Use a fresh unauthenticated connection per target so each 4-message probe stays below
    // the per-connection invalid-message strike threshold.
    for (const targetId of [hostId, `HOST_${roomCode}`, botId, "Bot_99"]) {
      const peerAttacker = new MockDataConnection(`peer-attacker-${targetId}`);
      hostPeer.emit("connection", peerAttacker);
      peerAttacker.simulateOpen();
      peerAttacker.simulateData({ type: "JOIN", playerId: targetId, nickname: "Hijack" });
      peerAttacker.simulateData({ type: "REJOIN", playerId: targetId, nickname: "Hijack" });
      peerAttacker.simulateData({
        type: "SUBMIT_GUESS",
        playerId: targetId,
        round: 1,
        guess: "דוד",
      });
      peerAttacker.simulateData({ type: "LEAVE", playerId: targetId });

      expect(peerAttacker.sent).toHaveLength(4);
      for (const msg of peerAttacker.sent) {
        expect(msg).toMatchObject({ type: "ERROR", code: "INVALID_MESSAGE" });
        expect(JSON.stringify(msg)).not.toContain(secretHostGuess);
      }
      peerAttacker.close();
    }

    for (const localFlagId of [customHostId, customBotId]) {
      const peerAttacker = new MockDataConnection(`peer-attacker-${localFlagId}`);
      hostPeer.emit("connection", peerAttacker);
      peerAttacker.simulateOpen();
      peerAttacker.simulateData({ type: "JOIN", playerId: localFlagId, nickname: "Hijack" });
      peerAttacker.simulateData({ type: "REJOIN", playerId: localFlagId, nickname: "Hijack" });
      peerAttacker.simulateData({
        type: "SUBMIT_GUESS",
        playerId: localFlagId,
        round: 1,
        guess: "דוד",
      });
      peerAttacker.simulateData({ type: "LEAVE", playerId: localFlagId });

      expect(peerAttacker.sent[0]).toMatchObject({
        type: "JOIN_ACK",
        playerId: localFlagId,
        accepted: false,
      });
      expect(peerAttacker.sent[1]).toMatchObject({
        type: "JOIN_ACK",
        playerId: localFlagId,
        accepted: false,
      });
      expect(peerAttacker.sent[2]).toMatchObject({ type: "ERROR", code: "UNAUTHORIZED" });
      expect(peerAttacker.sent[3]).toMatchObject({ type: "ERROR", code: "UNAUTHORIZED" });
      expect(JSON.stringify(peerAttacker.sent)).not.toContain(secretHostGuess);
      peerAttacker.close();
    }

    // 2. BroadcastChannel: reserved prefixes dropped at envelope validation; isHost/isBot seats rejected with JOIN_ACK(accepted: false)
    const bcAttacker = bcNet.create(BROADCAST_CHANNEL_NAME);
    const bcReceived: unknown[] = [];
    bcAttacker.onmessage = (ev) => bcReceived.push(ev.data);

    for (const targetId of [hostId, botId]) {
      bcAttacker.postMessage({
        channel: BROADCAST_CHANNEL_NAME,
        roomCode,
        direction: "c2h",
        senderId: "bc_attacker_reserved",
        payload: { type: "JOIN", playerId: targetId, nickname: "Hijack" },
      });
      bcAttacker.postMessage({
        channel: BROADCAST_CHANNEL_NAME,
        roomCode,
        direction: "c2h",
        senderId: "bc_attacker_reserved",
        payload: { type: "REJOIN", playerId: targetId, nickname: "Hijack" },
      });
      bcAttacker.postMessage({
        channel: BROADCAST_CHANNEL_NAME,
        roomCode,
        direction: "c2h",
        senderId: "bc_attacker_reserved",
        payload: { type: "SUBMIT_GUESS", playerId: targetId, round: 1, guess: "דוד" },
      });
      bcAttacker.postMessage({
        channel: BROADCAST_CHANNEL_NAME,
        roomCode,
        direction: "c2h",
        senderId: "bc_attacker_reserved",
        payload: { type: "LEAVE", playerId: targetId },
      });
    }
    expect(bcReceived).toHaveLength(0);

    bcAttacker.postMessage({
      channel: BROADCAST_CHANNEL_NAME,
      roomCode,
      direction: "c2h",
      senderId: "bc_attacker_flag",
      payload: { type: "JOIN", playerId: customHostId, nickname: "Hijack" },
    });
    expect(bcReceived).toHaveLength(1);
    expect(bcReceived[0]).toMatchObject({
      direction: "h2c",
      targetId: "bc_attacker_flag",
      payload: { type: "JOIN_ACK", playerId: customHostId, accepted: false },
    });
    expect(JSON.stringify(bcReceived)).not.toContain(secretHostGuess);

    // 3. HTTP relay: reserved prefixes and isHost/isBot seats rejected and never leak secret guess
    const postRelay = async (body: Record<string, unknown>) => {
      const res = await relayFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return (await res.json()) as Record<string, unknown>;
    };

    const relayCases: Array<{
      senderId: string;
      targetId: string;
      expectType: "RELAY_EDGE_REJECT" | "JOIN_ACK";
    }> = [
      { senderId: "relay_atk_host", targetId: hostId, expectType: "RELAY_EDGE_REJECT" },
      { senderId: "relay_atk_bot", targetId: botId, expectType: "RELAY_EDGE_REJECT" },
      { senderId: "relay_atk_flag", targetId: customHostId, expectType: "JOIN_ACK" },
    ];

    for (const tc of relayCases) {
      let clientToken: string | undefined;
      let lastSeq = 0;
      const payloads: Array<{
        payload: Record<string, unknown>;
        expectKind: "RELAY_EDGE_REJECT" | "JOIN_ACK" | "SLOT_RECLAIMED";
      }> = [
        {
          payload: { type: "JOIN", playerId: tc.targetId, nickname: "Hijack" },
          expectKind: tc.expectType,
        },
        {
          payload: { type: "REJOIN", playerId: tc.targetId, nickname: "Hijack" },
          expectKind: tc.expectType,
        },
        {
          payload: { type: "SUBMIT_GUESS", playerId: tc.targetId, round: 1, guess: "דוד" },
          expectKind:
            tc.expectType === "RELAY_EDGE_REJECT" ? "RELAY_EDGE_REJECT" : "SLOT_RECLAIMED",
        },
        {
          payload: { type: "LEAVE", playerId: tc.targetId },
          expectKind:
            tc.expectType === "RELAY_EDGE_REJECT" ? "RELAY_EDGE_REJECT" : "SLOT_RECLAIMED",
        },
      ];

      for (const step of payloads) {
        const sent = await postRelay({
          action: "client_send",
          code: roomCode,
          senderId: tc.senderId,
          ...(clientToken ? { clientToken } : {}),
          payload: step.payload,
        });
        if (step.expectKind === "RELAY_EDGE_REJECT") {
          // Reserved host_/bot_ playerIds are rejected at the HTTP relay boundary
          expect(sent).toMatchObject({ ok: false, error: "INVALID_PAYLOAD" });
          expect(sent["clientToken"]).toBeUndefined();
          expect(JSON.stringify(sent)).not.toContain(secretHostGuess);

          const polled = await postRelay({
            action: "client_poll",
            code: roomCode,
            senderId: tc.senderId,
            clientToken: "unissued",
            afterSeq: lastSeq,
          });
          expect(polled).toMatchObject({ ok: false, error: "FORBIDDEN" });
          expect(JSON.stringify(polled)).not.toContain(secretHostGuess);
          continue;
        }
        if (step.expectKind === "SLOT_RECLAIMED") {
          // Prior rejected JOIN_ACK revoked the sender slot on delivery
          expect(sent).toMatchObject({ ok: false, error: "FORBIDDEN" });
          expect(JSON.stringify(sent)).not.toContain(secretHostGuess);

          const polled = await postRelay({
            action: "client_poll",
            code: roomCode,
            senderId: tc.senderId,
            clientToken,
            afterSeq: lastSeq,
          });
          expect(polled).toMatchObject({ ok: false, error: "FORBIDDEN" });
          expect(JSON.stringify(polled)).not.toContain(secretHostGuess);
          continue;
        }
        if (typeof sent["clientToken"] === "string") {
          clientToken = sent["clientToken"];
        }

        await vi.advanceTimersByTimeAsync(150);
        for (let i = 0; i < 30; i += 1) {
          await Promise.resolve();
        }

        const polled = await postRelay({
          action: "client_poll",
          code: roomCode,
          senderId: tc.senderId,
          clientToken,
          afterSeq: lastSeq,
        });
        const msgs =
          (polled["messages"] as Array<{ seq: number; payload: HostToClientMessage }>) ?? [];
        expect(msgs.length).toBeGreaterThanOrEqual(1);
        lastSeq = msgs[msgs.length - 1]!.seq;
        expect(msgs[0]!.payload).toMatchObject({
          type: "JOIN_ACK",
          playerId: tc.targetId,
          accepted: false,
        });
        expect(JSON.stringify(polled)).not.toContain(secretHostGuess);
      }
    }

    // Host callbacks were NEVER invoked for any attack across any transport
    expect(onClientJoin).not.toHaveBeenCalled();
    expect(onClientSubmit).not.toHaveBeenCalled();
    expect(onClientLeave).not.toHaveBeenCalled();

    bcAttacker.close();
    host.dispose();
    resetMemoryStoreForTests();
  });
});
