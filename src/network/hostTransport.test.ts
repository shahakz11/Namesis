import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sanitizeRoomForPeer } from "@/engine/room";
import { loadPlayerSession, savePlayerSession } from "@/network/storage/sessions";
import { type HostToClientMessage, MAX_PLAYERS_PER_ROOM, type PeerStatus } from "@/types";
import { isValidRoomCode } from "@/typesValidators";
import {
  flushMicrotasks,
  MockBroadcastChannelHub,
  MockDataConnection,
  type MockPeer,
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

describe("HostTransport security, binding, sanitization & lifecycle", () => {
  it("does NOT send SYNC_ROOM on conn.open and rejects unauthenticated or malformed messages", async () => {
    const peerNet = new MockPeerNetwork();
    const onClientJoin = vi.fn<HostTransportCallbacks["onClientJoin"]>(() => ({
      accepted: true,
      assignedNickname: "אליס",
    }));
    const onClientSubmit = vi.fn();
    const onClientLeave = vi.fn();
    const onPeerDisconnected = vi.fn();
    const onPeerStatusChange = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange,
        onClientJoin,
        onClientSubmit,
        onClientLeave,
        onPeerDisconnected,
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
      },
    );

    host.start("K7P2M");
    await flushMicrotasks();
    expect(host.status).toBe("ready");

    const hostPeer = peerNet.getPeer(peerIdForRoom("K7P2M"))!;
    const rawConn = new MockDataConnection("attacker");
    hostPeer.emit("connection", rawConn);
    rawConn.simulateOpen();

    // Fix #6 P1-9: Zero messages sent on open before JOIN
    expect(rawConn.sent).toHaveLength(0);

    // Malformed payload dropped with INVALID_MESSAGE
    rawConn.simulateData({ type: "SUBMIT_GUESS", playerId: "x" });
    expect(onClientSubmit).not.toHaveBeenCalled();
    expect(rawConn.sent[0]).toMatchObject({ type: "ERROR", code: "INVALID_MESSAGE" });

    // Valid shape but unauthenticated SUBMIT_GUESS rejected with UNAUTHORIZED
    rawConn.simulateData({
      type: "SUBMIT_GUESS",
      playerId: "p_alice",
      round: 1,
      guess: "דוד",
    });
    expect(onClientSubmit).not.toHaveBeenCalled();
    expect(rawConn.sent[1]).toMatchObject({ type: "ERROR", code: "UNAUTHORIZED" });

    // Unauthenticated LEAVE rejected
    rawConn.simulateData({ type: "LEAVE", playerId: "p_alice" });
    expect(onClientLeave).not.toHaveBeenCalled();
    expect(rawConn.sent[2]).toMatchObject({ type: "ERROR", code: "UNAUTHORIZED" });

    host.dispose();
  });

  it("enforces conn -> playerId binding and blocks spoofing & seat hijacking (Fix #6 P0-7)", async () => {
    const peerNet = new MockPeerNetwork();
    const onClientSubmit = vi.fn();
    const onClientLeave = vi.fn();
    const onPeerDisconnected = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_playerId, nickname) => ({
          accepted: true,
          assignedNickname: nickname,
        }),
        onClientSubmit,
        onClientLeave,
        onPeerDisconnected,
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
      },
    );

    host.start("ROOM1");
    await flushMicrotasks();
    const hostPeer = peerNet.getPeer(peerIdForRoom("ROOM1"))!;

    // Peer A joins as p_alice
    const connA = new MockDataConnection("peer-a");
    hostPeer.emit("connection", connA);
    connA.simulateOpen();
    connA.simulateData({ type: "JOIN", playerId: "p_alice", nickname: "אליס" });
    expect(connA.sent[0]).toMatchObject({
      type: "JOIN_ACK",
      playerId: "p_alice",
      accepted: true,
      assignedNickname: "אליס",
    });

    // Peer B tries to hijack p_alice with JOIN (not REJOIN) while Peer A is open -> rejected!
    const connHijack = new MockDataConnection("peer-hijack");
    hostPeer.emit("connection", connHijack);
    connHijack.simulateOpen();
    connHijack.simulateData({ type: "JOIN", playerId: "p_alice", nickname: "מתחזה" });
    expect(connHijack.sent[0]).toMatchObject({
      type: "JOIN_ACK",
      playerId: "p_alice",
      accepted: false,
    });

    // Peer A tries to submit as p_bob -> FORBIDDEN!
    connA.simulateData({
      type: "SUBMIT_GUESS",
      playerId: "p_bob",
      round: 1,
      guess: "נועם",
    });
    expect(onClientSubmit).not.toHaveBeenCalled();
    expect(connA.sent[1]).toMatchObject({ type: "ERROR", code: "FORBIDDEN" });

    // Peer A tries to LEAVE as p_bob -> FORBIDDEN!
    connA.simulateData({ type: "LEAVE", playerId: "p_bob" });
    expect(onClientLeave).not.toHaveBeenCalled();
    expect(connA.sent[2]).toMatchObject({ type: "ERROR", code: "FORBIDDEN" });

    // Peer A tries to re-JOIN as p_bob on the same bound connection -> ALREADY_BOUND!
    connA.simulateData({ type: "JOIN", playerId: "p_bob", nickname: "בוב" });
    expect(connA.sent[3]).toMatchObject({ type: "ERROR", code: "ALREADY_BOUND" });

    // Peer A submitting as itself succeeds!
    connA.simulateData({
      type: "SUBMIT_GUESS",
      playerId: "p_alice",
      round: 1,
      guess: "אחיתופל",
    });
    expect(onClientSubmit).toHaveBeenCalledTimes(1);
    expect(onClientSubmit).toHaveBeenCalledWith("p_alice", 1, "אחיתופל");

    host.dispose();
  });

  it("sanitizes SYNC_ROOM individually per peer so secret guesses never leak (Fix #6 P0-7)", async () => {
    const peerNet = new MockPeerNetwork();
    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
      },
    );

    host.start("ABCDE");
    await flushMicrotasks();
    const hostPeer = peerNet.getPeer(peerIdForRoom("ABCDE"))!;

    const connAlice = new MockDataConnection("peer-alice");
    const connBob = new MockDataConnection("peer-bob");
    hostPeer.emit("connection", connAlice);
    hostPeer.emit("connection", connBob);
    connAlice.simulateOpen();
    connBob.simulateOpen();

    connAlice.simulateData({ type: "JOIN", playerId: "p_alice", nickname: "אליס" });
    connBob.simulateData({ type: "JOIN", playerId: "p_bob", nickname: "בוב" });

    const room = makeTestRoom({ code: "ABCDE", phase: "input" });
    const sanitizeSpy = vi.fn(sanitizeRoomForPeer);

    host.broadcast(room, sanitizeSpy);

    // Called only for connected peers (Alice and Bob), never for an anonymous snapshot
    expect(sanitizeSpy).toHaveBeenCalledTimes(2);
    expect(sanitizeSpy).toHaveBeenCalledWith(room, "p_alice");
    expect(sanitizeSpy).toHaveBeenCalledWith(room, "p_bob");
    expect(sanitizeSpy).not.toHaveBeenCalledWith(room, null);

    const aliceSync = connAlice.sent.find(
      (m): m is Extract<HostToClientMessage, { type: "SYNC_ROOM" }> =>
        typeof m === "object" && m !== null && (m as { type?: string }).type === "SYNC_ROOM",
    );
    const bobSync = connBob.sent.find(
      (m): m is Extract<HostToClientMessage, { type: "SYNC_ROOM" }> =>
        typeof m === "object" && m !== null && (m as { type?: string }).type === "SYNC_ROOM",
    );

    expect(aliceSync).toBeDefined();
    expect(bobSync).toBeDefined();
    expect(Object.keys(aliceSync!.room.submissions[1] ?? {})).toEqual(["p_alice"]);
    expect(aliceSync!.room.submissions[1]?.["p_bob"]).toBeUndefined();
    expect(Object.keys(bobSync!.room.submissions[1] ?? {})).toEqual(["p_bob"]);
    expect(bobSync!.room.submissions[1]?.["p_alice"]).toBeUndefined();

    // broadcast() must not write any namesis_room_* snapshot keys to localStorage
    const roomKeys: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key?.startsWith("namesis_room_")) {
        roomKeys.push(key);
      }
    }
    expect(roomKeys).toEqual([]);

    host.dispose();
  });

  it("supports REJOIN (after disconnect or half-open refresh), disconnect callback, and kickPeer", async () => {
    const peerNet = new MockPeerNetwork();
    const onClientJoin = vi.fn<HostTransportCallbacks["onClientJoin"]>((_id, nick) => ({
      accepted: true,
      assignedNickname: nick || "אליס",
    }));
    const onPeerDisconnected = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin,
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected,
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
        kickCloseDelayMs: 50,
      },
    );

    host.start("REJ01");
    await flushMicrotasks();
    const hostPeer = peerNet.getPeer(peerIdForRoom("REJ01"))!;

    // Initial JOIN
    const conn1 = new MockDataConnection("p1-old");
    hostPeer.emit("connection", conn1);
    conn1.simulateOpen();
    conn1.simulateData({ type: "JOIN", playerId: "p_alice", nickname: "אליס" });

    const initialAck = conn1.sent[0] as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
    expect(initialAck.accepted).toBe(true);
    expect(typeof initialAck.reconnectToken).toBe("string");
    expect(initialAck.reconnectToken!.length).toBeGreaterThanOrEqual(32);

    // Mobile refresh sends REJOIN on a new connection while old socket is still half-open
    const conn2 = new MockDataConnection("p1-new");
    hostPeer.emit("connection", conn2);
    conn2.simulateOpen();
    conn2.simulateData({
      type: "REJOIN",
      playerId: "p_alice",
      nickname: "אליס",
      reconnectToken: initialAck.reconnectToken,
    });

    expect(onClientJoin).toHaveBeenLastCalledWith("p_alice", "אליס", true);
    expect(conn1.closed).toBe(true);
    // Old socket closing during REJOIN replacement must NOT mark player disconnected
    expect(onPeerDisconnected).not.toHaveBeenCalled();
    expect(conn2.sent[0]).toMatchObject({
      type: "JOIN_ACK",
      playerId: "p_alice",
      accepted: true,
      reconnectToken: initialAck.reconnectToken,
    });

    // Unexpected close on active connection triggers onPeerDisconnected
    conn2.close();
    expect(onPeerDisconnected).toHaveBeenCalledTimes(1);
    expect(onPeerDisconnected).toHaveBeenCalledWith("p_alice");

    // Rejoin again on conn3, then host kicks peer
    const conn3 = new MockDataConnection("p1-third");
    hostPeer.emit("connection", conn3);
    conn3.simulateOpen();
    conn3.simulateData({
      type: "REJOIN",
      playerId: "p_alice",
      reconnectToken: initialAck.reconnectToken,
    });

    host.kickPeer("p_alice", "הוסרת על ידי המארח");
    expect(conn3.sent.at(-1)).toEqual({
      type: "KICKED",
      playerId: "p_alice",
      reason: "הוסרת על ידי המארח",
    });
    expect(conn3.closed).toBe(false);

    // Flush tick closes socket without triggering onPeerDisconnected again
    vi.advanceTimersByTime(60);
    expect(conn3.closed).toBe(true);
    expect(onPeerDisconnected).toHaveBeenCalledTimes(1);

    // After kickPeer, the revoked reconnectToken MUST be rejected on REJOIN
    const connAfterKick = new MockDataConnection("p1-after-kick");
    hostPeer.emit("connection", connAfterKick);
    connAfterKick.simulateOpen();
    connAfterKick.simulateData({
      type: "REJOIN",
      playerId: "p_alice",
      reconnectToken: initialAck.reconnectToken,
    });
    expect(connAfterKick.sent[0]).toMatchObject({
      type: "JOIN_ACK",
      playerId: "p_alice",
      accepted: false,
    });

    host.dispose();
  });

  it("blocks unauthenticated REJOIN seat hijacking, secret guess exfiltration, and disconnected playerId reclaim across PeerJS & BroadcastChannel", async () => {
    const peerNet = new MockPeerNetwork();
    const bcNet = new MockBroadcastChannelHub();
    const room = makeTestRoom({ code: "SEC01", phase: "input" });
    const onClientJoin = vi.fn<HostTransportCallbacks["onClientJoin"]>(
      (playerId, nickname, _isRejoin) => {
        const existing = room.players[playerId];
        if (existing) {
          existing.connected = true;
          return {
            accepted: true,
            assignedNickname: existing.nickname,
            room: sanitizeRoomForPeer(room, playerId),
          };
        }
        room.players[playerId] = {
          id: playerId,
          nickname,
          score: 0,
          isBot: false,
          isHost: false,
          connected: true,
          joinedMidRound: true,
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
    );
    const onClientSubmit = vi.fn();
    const onPeerDisconnected = vi.fn((playerId: string) => {
      const p = room.players[playerId];
      if (p) p.connected = false;
    });

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin,
        onClientSubmit,
        onClientLeave: vi.fn(),
        onPeerDisconnected,
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: bcNet.create,
      },
    );

    host.start("SEC01");
    await flushMicrotasks();
    const hostPeer = peerNet.getPeer(peerIdForRoom("SEC01"))!;

    // Victim (p_alice) joins and receives host-issued secret reconnectToken
    const victimConn = new MockDataConnection("victim-peer");
    hostPeer.emit("connection", victimConn);
    victimConn.simulateOpen();
    victimConn.simulateData({ type: "JOIN", playerId: "p_alice", nickname: "אליס" });

    const victimAck = victimConn.sent[0] as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
    expect(victimAck.accepted).toBe(true);
    expect(victimAck.reconnectToken).toBeDefined();
    host.broadcast(room, sanitizeRoomForPeer);

    const joinCallsBeforeAttack = onClientJoin.mock.calls.length;

    // Attacker tries REJOIN without reconnectToken -> rejected, no room/guess leaked, victim untouched
    const attackerConn = new MockDataConnection("attacker-peer");
    hostPeer.emit("connection", attackerConn);
    attackerConn.simulateOpen();
    attackerConn.simulateData({ type: "REJOIN", playerId: "p_alice", nickname: "אליס" });

    expect(attackerConn.sent[0]).toMatchObject({
      type: "JOIN_ACK",
      playerId: "p_alice",
      accepted: false,
    });
    const missingTokenAck = attackerConn.sent[0] as Extract<
      HostToClientMessage,
      { type: "JOIN_ACK" }
    >;
    expect(missingTokenAck.reason).toBeTruthy();
    expect(missingTokenAck.reason).not.toContain("אסימון");
    expect(missingTokenAck.room).toBeUndefined();
    expect(onClientJoin).toHaveBeenCalledTimes(joinCallsBeforeAttack);
    expect(victimConn.closed).toBe(false);

    // Attacker tries REJOIN with wrong valid-format reconnectToken -> rejected, victim untouched
    attackerConn.simulateData({
      type: "REJOIN",
      playerId: "p_alice",
      reconnectToken: "f".repeat(64),
    });
    expect(attackerConn.sent[1]).toMatchObject({
      type: "JOIN_ACK",
      playerId: "p_alice",
      accepted: false,
    });
    const wrongTokenAck = attackerConn.sent[1] as Extract<
      HostToClientMessage,
      { type: "JOIN_ACK" }
    >;
    expect(wrongTokenAck.reason).toBeTruthy();
    expect(wrongTokenAck.reason).not.toContain("אסימון");
    expect(victimConn.closed).toBe(false);

    // Attacker tries to submit as victim -> UNAUTHORIZED
    attackerConn.simulateData({
      type: "SUBMIT_GUESS",
      playerId: "p_alice",
      round: 1,
      guess: "גנוב",
    });
    expect(attackerConn.sent[2]).toMatchObject({ type: "ERROR", code: "UNAUTHORIZED" });
    expect(onClientSubmit).not.toHaveBeenCalled();

    // Victim connection is still bound and works
    victimConn.simulateData({
      type: "SUBMIT_GUESS",
      playerId: "p_alice",
      round: 1,
      guess: "אחיתופל",
    });
    expect(onClientSubmit).toHaveBeenCalledWith("p_alice", 1, "אחיתופל");

    // Victim disconnects; attacker tries JOIN with disconnected p_alice -> rejected!
    victimConn.close();
    expect(room.players["p_alice"]!.connected).toBe(false);
    host.broadcast(room, sanitizeRoomForPeer);

    const reclaimConn = new MockDataConnection("attacker-reclaim");
    hostPeer.emit("connection", reclaimConn);
    reclaimConn.simulateOpen();
    reclaimConn.simulateData({ type: "JOIN", playerId: "p_alice", nickname: "אליס" });
    expect(reclaimConn.sent[0]).toMatchObject({
      type: "JOIN_ACK",
      playerId: "p_alice",
      accepted: false,
    });

    // Local BroadcastChannel REJOIN without valid token is also rejected
    const attackerTab = bcNet.create(BROADCAST_CHANNEL_NAME);
    const attackerTabReplies: HostToClientMessage[] = [];
    attackerTab.onmessage = (ev) => {
      const env = ev.data as {
        direction?: string;
        targetId?: string;
        payload?: HostToClientMessage;
      };
      if (env.direction === "h2c" && env.targetId === "tab_attacker" && env.payload) {
        attackerTabReplies.push(env.payload);
      }
    };
    attackerTab.postMessage({
      channel: BROADCAST_CHANNEL_NAME,
      roomCode: "SEC01",
      direction: "c2h",
      senderId: "tab_attacker",
      payload: { type: "REJOIN", playerId: "p_alice", reconnectToken: "0".repeat(64) },
    });
    expect(attackerTabReplies[0]).toMatchObject({
      type: "JOIN_ACK",
      playerId: "p_alice",
      accepted: false,
    });

    // Legitimate victim REJOIN via BroadcastChannel with valid token succeeds
    const victimTab = bcNet.create(BROADCAST_CHANNEL_NAME);
    const victimTabReplies: HostToClientMessage[] = [];
    victimTab.onmessage = (ev) => {
      const env = ev.data as {
        direction?: string;
        targetId?: string;
        payload?: HostToClientMessage;
      };
      if (env.direction === "h2c" && env.targetId === "tab_victim" && env.payload) {
        victimTabReplies.push(env.payload);
      }
    };
    victimTab.postMessage({
      channel: BROADCAST_CHANNEL_NAME,
      roomCode: "SEC01",
      direction: "c2h",
      senderId: "tab_victim",
      payload: {
        type: "REJOIN",
        playerId: "p_alice",
        nickname: "אליס",
        reconnectToken: victimAck.reconnectToken,
      },
    });
    expect(victimTabReplies[0]).toMatchObject({
      type: "JOIN_ACK",
      playerId: "p_alice",
      accepted: true,
      reconnectToken: victimAck.reconnectToken,
    });

    attackerTab.close();
    victimTab.close();
    host.dispose();
  });

  it("recovers disconnected player seat via authenticated REJOIN after tab close (localStorage) and does not allow unauthenticated nickname takeover", async () => {
    const peerNet = new MockPeerNetwork();
    const room = makeTestRoom({
      code: "REC01",
      phase: "input",
      players: {
        p_alice: {
          id: "p_alice",
          nickname: "אליס",
          score: 170,
          isBot: false,
          isHost: false,
          connected: true,
          joinedMidRound: false,
          streak: 2,
          validRounds: 2,
          firstPlaceCount: 1,
          bestRarityCount: 42,
        },
        p_bot: {
          id: "p_bot",
          nickname: "בוט-דני",
          score: 50,
          isBot: true,
          isHost: false,
          connected: false,
          joinedMidRound: false,
          streak: 0,
          validRounds: 1,
          firstPlaceCount: 0,
          bestRarityCount: 500,
        },
      },
    });

    const onClientJoin = vi.fn<HostTransportCallbacks["onClientJoin"]>(
      (playerId, nickname, _isRejoin) => {
        const existing = room.players[playerId];
        if (existing) {
          existing.connected = true;
          return {
            accepted: true,
            assignedNickname: existing.nickname,
            room: sanitizeRoomForPeer(room, playerId),
          };
        }
        room.players[playerId] = {
          id: playerId,
          nickname,
          score: 0,
          isBot: false,
          isHost: false,
          connected: true,
          joinedMidRound: true,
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
    );
    const onClientSubmit = vi.fn();
    const onPeerDisconnected = vi.fn((playerId: string) => {
      const p = room.players[playerId];
      if (p) p.connected = false;
    });

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin,
        onClientSubmit,
        onClientLeave: vi.fn(),
        onPeerDisconnected,
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
      },
    );

    host.start("REC01");
    await flushMicrotasks();

    // Initial client joins and saves session in localStorage
    const client1 = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: (ack) => {
          if (ack.accepted) {
            savePlayerSession({
              playerId: ack.playerId,
              roomCode: "REC01",
              nickname: ack.assignedNickname ?? "אליס",
              reconnectToken: ack.reconnectToken,
              savedAt: Date.now(),
            });
          }
        },
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
      },
    );

    client1.connect("REC01", "p_alice", "אליס");
    await flushMicrotasks();
    host.broadcast(room, sanitizeRoomForPeer);

    // Simulate accidental tab close: dispose client and wipe sessionStorage
    client1.dispose();
    sessionStorage.clear();
    expect(onPeerDisconnected).toHaveBeenCalledWith("p_alice");
    expect(room.players["p_alice"]!.connected).toBe(false);
    host.broadcast(room, sanitizeRoomForPeer);

    // Reopen tab: localStorage still holds the saved player session + secret reconnectToken!
    const recovered = loadPlayerSession();
    expect(recovered).toMatchObject({
      playerId: "p_alice",
      roomCode: "REC01",
      nickname: "אליס",
    });
    expect(typeof recovered!.reconnectToken).toBe("string");

    // Part A: Reconnect via authenticated REJOIN using saved playerId + reconnectToken
    const rejoinAcks: Array<Extract<HostToClientMessage, { type: "JOIN_ACK" }>> = [];
    const client2 = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: (ack) => rejoinAcks.push(ack),
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
      },
    );

    client2.connect(
      recovered!.roomCode,
      recovered!.playerId,
      recovered!.nickname,
      true,
      recovered!.reconnectToken,
    );
    await flushMicrotasks();

    expect(client2.status).toBe("ready");
    expect(onClientJoin).toHaveBeenLastCalledWith("p_alice", "אליס", true);
    expect(room.players["p_alice"]!.connected).toBe(true);
    expect(room.players["p_alice"]!.score).toBe(170);
    expect(room.players["p_alice"]!.joinedMidRound).toBe(false);
    expect(rejoinAcks[0]).toMatchObject({
      playerId: "p_alice",
      accepted: true,
      assignedNickname: "אליס",
      reconnectToken: recovered!.reconnectToken,
    });

    // Part B: Disconnect again; JOIN with a fresh playerId & matching nickname MUST NOT hijack p_alice's seat
    client2.dispose();
    expect(room.players["p_alice"]!.connected).toBe(false);
    host.broadcast(room, sanitizeRoomForPeer);

    const joinNewAcks: Array<Extract<HostToClientMessage, { type: "JOIN_ACK" }>> = [];
    const client3 = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: (ack) => joinNewAcks.push(ack),
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
      },
    );

    client3.connect("REC01", "p_fresh_device", "אליס", false);
    await flushMicrotasks();

    expect(client3.status).toBe("ready");
    expect(onClientJoin).toHaveBeenLastCalledWith("p_fresh_device", "אליס", false);
    expect(joinNewAcks[0]).toMatchObject({
      playerId: "p_fresh_device",
      accepted: true,
    });
    expect(room.players["p_alice"]!.connected).toBe(false);
    expect(room.players["p_alice"]!.score).toBe(170);
    expect(room.players["p_fresh_device"]).toBeDefined();
    expect(room.players["p_fresh_device"]!.score).toBe(0);

    // Submitting a guess from client3 submits as its own new playerId, NOT p_alice
    expect(await client3.submitGuess(1, "אחיתופל")).toBe(true);
    expect(onClientSubmit).toHaveBeenCalledWith("p_fresh_device", 1, "אחיתופל");

    // Joining with a disconnected BOT's nickname must NOT reclaim the bot's seat
    const clientBotName = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
      },
    );
    clientBotName.connect("REC01", "p_human_new", "בוט-דני", false);
    await flushMicrotasks();
    expect(onClientJoin).toHaveBeenLastCalledWith("p_human_new", "בוט-דני", false);

    client3.dispose();
    clientBotName.dispose();
    host.dispose();
  });

  it("retries unavailable-id with a fresh room code and reports offline/error accurately", async () => {
    const peerNet = new MockPeerNetwork();
    peerNet.unavailableIds.add(peerIdForRoom("TAKEN"));

    const statuses: Array<[PeerStatus, string]> = [];
    const onRoomCodeChanged = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange: (status, code) => statuses.push([status, code]),
        onClientJoin: () => ({ accepted: true }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
        onRoomCodeChanged,
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
        generateRoomCode: () => "FRESH",
      },
    );

    host.start("TAKEN");
    await flushMicrotasks();

    expect(onRoomCodeChanged).toHaveBeenCalledWith("FRESH");
    expect(host.roomCode).toBe("FRESH");
    expect(host.status).toBe("ready");

    // Simulate network error on host peer -> offline
    const activePeer = peerNet.getPeer(peerIdForRoom("FRESH"))!;
    activePeer.emit("error", { type: "network", message: "Lost signalling server" });
    expect(host.status).toBe("offline");
    expect(statuses.at(-1)).toEqual(["offline", "FRESH"]);

    host.dispose();
  });

  it("uses canonical generateRoomCode for default collision retry and invalid initial code fallback", async () => {
    const peerNet = new MockPeerNetwork();
    peerNet.unavailableIds.add(peerIdForRoom("TAKEN"));

    const getRandomValuesSpy = vi.spyOn(crypto, "getRandomValues");
    const onRoomCodeChanged = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: () => ({ accepted: true }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
        onRoomCodeChanged,
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
      },
    );

    // 1. Default unavailable-id collision retry without options.generateRoomCode
    host.start("TAKEN");
    await flushMicrotasks();

    expect(onRoomCodeChanged).toHaveBeenCalledTimes(1);
    const retryCode = host.roomCode;
    expect(retryCode).not.toBe("TAKEN");
    expect(retryCode).toHaveLength(5);
    expect(isValidRoomCode(retryCode)).toBe(true);
    expect(retryCode).not.toMatch(/[01IO]/);
    expect(host.status).toBe("ready");
    expect(getRandomValuesSpy).toHaveBeenCalled();

    // 2. Invalid initial room code fallback without options.generateRoomCode
    getRandomValuesSpy.mockClear();
    onRoomCodeChanged.mockClear();

    host.start("!!!");
    await flushMicrotasks();

    expect(onRoomCodeChanged).toHaveBeenCalledTimes(1);
    const fallbackCode = host.roomCode;
    expect(fallbackCode).toHaveLength(5);
    expect(isValidRoomCode(fallbackCode)).toBe(true);
    expect(fallbackCode).not.toMatch(/[01IO]/);
    expect(host.status).toBe("ready");
    expect(getRandomValuesSpy).toHaveBeenCalled();

    getRandomValuesSpy.mockRestore();
    host.dispose();
  });

  it("reports error when unavailable-id retries are exhausted and handles conn error + LEAVE", async () => {
    const peerNet = new MockPeerNetwork();
    peerNet.unavailableIds.add(peerIdForRoom("BUSY1"));
    peerNet.unavailableIds.add(peerIdForRoom("BUSY2"));

    const onPeerDisconnected = vi.fn();
    const onClientLeave = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSubmit: vi.fn(),
        onClientLeave,
        onPeerDisconnected,
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
        generateRoomCode: () => "BUSY2",
        maxUnavailableIdRetries: 1,
      },
    );

    host.start("BUSY1");
    await flushMicrotasks();
    expect(host.status).toBe("error");

    // Restart with an available code and verify conn error + LEAVE
    host.start("OKAY1");
    await flushMicrotasks();
    expect(host.status).toBe("ready");
    const hostPeer = peerNet.getPeer(peerIdForRoom("OKAY1"))!;

    const connErr = new MockDataConnection("p-err");
    hostPeer.emit("connection", connErr);
    connErr.simulateOpen();
    connErr.simulateData({ type: "JOIN", playerId: "p_err", nickname: "שגיא" });
    connErr.simulateError({ type: "network", message: "RTC drop" });
    expect(onPeerDisconnected).toHaveBeenCalledWith("p_err");

    const connLeave = new MockDataConnection("p-leave");
    hostPeer.emit("connection", connLeave);
    connLeave.simulateOpen();
    connLeave.simulateData({ type: "JOIN", playerId: "p_leave", nickname: "ליאור" });
    connLeave.simulateData({ type: "LEAVE", playerId: "p_leave" });
    expect(onClientLeave).toHaveBeenCalledWith("p_leave");
    expect(connLeave.closed).toBe(true);
    // Intentional LEAVE must not also emit onPeerDisconnected
    expect(onPeerDisconnected).toHaveBeenCalledTimes(1);

    host.dispose();
  });

  it("closes idle unauthenticated PeerJS connections after handshake timeout so 48 idle peers cannot exhaust slots", async () => {
    const peerNet = new MockPeerNetwork();
    const onPeerDisconnected = vi.fn();
    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_playerId, nickname) => ({
          accepted: true,
          assignedNickname: nickname,
        }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected,
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
      },
    );

    host.start("SLOT1");
    await flushMicrotasks();
    const hostPeer = peerNet.getPeer(peerIdForRoom("SLOT1"))!;

    const slotCap = MAX_PLAYERS_PER_ROOM * 2;
    const idleConns: MockDataConnection[] = [];
    for (let i = 0; i < slotCap; i += 1) {
      const conn = new MockDataConnection(`idle-peer-${i}`);
      hostPeer.emit("connection", conn);
      idleConns.push(conn);
    }

    // While all 48 slots are occupied, an extra incoming connection is rejected immediately
    const blockedConn = new MockDataConnection("blocked-while-full");
    hostPeer.emit("connection", blockedConn);
    expect(blockedConn.closed).toBe(true);

    // Before the default 10s handshake timeout elapses, idle sockets remain open
    vi.advanceTimersByTime(9_999);
    expect(idleConns.every((c) => !c.closed)).toBe(true);

    // Once the handshake timeout elapses, all 48 idle sockets are closed without disconnect callbacks
    vi.advanceTimersByTime(1);
    expect(idleConns.every((c) => c.closed)).toBe(true);
    expect(onPeerDisconnected).not.toHaveBeenCalled();

    // A 49th legitimate PeerJS player can now connect and JOIN successfully
    const legitConn = new MockDataConnection("legit-player-peer");
    hostPeer.emit("connection", legitConn);
    expect(legitConn.closed).toBe(false);
    legitConn.simulateOpen();
    legitConn.simulateData({ type: "JOIN", playerId: "p_legit", nickname: "שחקן" });
    expect(legitConn.sent[0]).toMatchObject({
      type: "JOIN_ACK",
      playerId: "p_legit",
      accepted: true,
      assignedNickname: "שחקן",
    });

    host.dispose();
  });

  it("cancels handshake timeout on authenticated PeerJS JOIN/REJOIN and keeps connection open past timeout", async () => {
    const peerNet = new MockPeerNetwork();
    const onClientSubmit = vi.fn();
    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_playerId, nickname) => ({
          accepted: true,
          assignedNickname: nickname || "אליס",
        }),
        onClientSubmit,
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
        peerHandshakeTimeoutMs: 5_000,
      },
    );

    host.start("AUTH1");
    await flushMicrotasks();
    const hostPeer = peerNet.getPeer(peerIdForRoom("AUTH1"))!;

    const conn = new MockDataConnection("auth-peer");
    hostPeer.emit("connection", conn);
    conn.simulateOpen();
    conn.simulateData({ type: "JOIN", playerId: "p_alice", nickname: "אליס" });

    const ack = conn.sent[0] as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
    expect(ack.accepted).toBe(true);
    expect(typeof ack.reconnectToken).toBe("string");

    // Advance well past peerHandshakeTimeoutMs -> authenticated connection stays open
    vi.advanceTimersByTime(60_000);
    expect(conn.closed).toBe(false);

    conn.simulateData({
      type: "SUBMIT_GUESS",
      playerId: "p_alice",
      round: 1,
      guess: "אחיתופל",
    });
    expect(onClientSubmit).toHaveBeenCalledWith("p_alice", 1, "אחיתופל");

    // REJOIN on a fresh connection also cancels its handshake timer
    const rejoinConn = new MockDataConnection("rejoin-peer");
    hostPeer.emit("connection", rejoinConn);
    rejoinConn.simulateOpen();
    rejoinConn.simulateData({
      type: "REJOIN",
      playerId: "p_alice",
      reconnectToken: ack.reconnectToken,
    });
    expect(rejoinConn.sent[0]).toMatchObject({
      type: "JOIN_ACK",
      playerId: "p_alice",
      accepted: true,
    });

    vi.advanceTimersByTime(60_000);
    expect(rejoinConn.closed).toBe(false);

    host.dispose();
  });

  it("closes unauthenticated PeerJS sockets promptly after rejected JOIN or REJOIN", async () => {
    const peerNet = new MockPeerNetwork();
    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: () => ({
          accepted: false,
          reason: "המשחק כבר התחיל",
        }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
        kickCloseDelayMs: 50,
        peerHandshakeTimeoutMs: 10_000,
      },
    );

    host.start("REJ02");
    await flushMicrotasks();
    const hostPeer = peerNet.getPeer(peerIdForRoom("REJ02"))!;

    const rejectedJoinConn = new MockDataConnection("rejected-join");
    hostPeer.emit("connection", rejectedJoinConn);
    rejectedJoinConn.simulateOpen();
    rejectedJoinConn.simulateData({ type: "JOIN", playerId: "p_denied", nickname: "חסום" });

    expect(rejectedJoinConn.sent[0]).toMatchObject({
      type: "JOIN_ACK",
      playerId: "p_denied",
      accepted: false,
    });
    expect(rejectedJoinConn.closed).toBe(false);

    const rejectedRejoinConn = new MockDataConnection("rejected-rejoin");
    hostPeer.emit("connection", rejectedRejoinConn);
    rejectedRejoinConn.simulateOpen();
    rejectedRejoinConn.simulateData({
      type: "REJOIN",
      playerId: "p_unknown",
      reconnectToken: "a".repeat(64),
    });
    expect(rejectedRejoinConn.sent[0]).toMatchObject({
      type: "JOIN_ACK",
      playerId: "p_unknown",
      accepted: false,
    });
    expect(rejectedRejoinConn.closed).toBe(false);

    // After the brief flush delay (much shorter than 10s handshake timeout), both sockets close
    vi.advanceTimersByTime(60);
    expect(rejectedJoinConn.closed).toBe(true);
    expect(rejectedRejoinConn.closed).toBe(true);

    host.dispose();
  });

  it("clears pending handshake timers on dispose() and room-code rotation", async () => {
    const peerNet = new MockPeerNetwork();
    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
        peerHandshakeTimeoutMs: 5_000,
        generateRoomCode: () => "NEXT1",
      },
    );

    host.start("INIT1");
    await flushMicrotasks();
    const firstPeer = peerNet.getPeer(peerIdForRoom("INIT1"))!;

    const staleConn = new MockDataConnection("stale-before-rotation");
    const closeSpy = vi.spyOn(staleConn, "close");
    hostPeerEmit(firstPeer, staleConn);

    // Trigger room-code regeneration via unavailable-id on the active peer
    firstPeer.emit("error", { type: "unavailable-id", message: "ID collision" });
    await flushMicrotasks();
    expect(host.roomCode).toBe("NEXT1");
    expect(staleConn.closed).toBe(true);
    const closesAfterRotation = closeSpy.mock.calls.length;

    // Advancing timers must not trigger any stale handshake close callback
    vi.advanceTimersByTime(10_000);
    expect(closeSpy).toHaveBeenCalledTimes(closesAfterRotation);

    // Open an unauthenticated connection on the new peer, then dispose()
    const nextPeer = peerNet.getPeer(peerIdForRoom("NEXT1"))!;
    const connBeforeDispose = new MockDataConnection("before-dispose");
    const disposeCloseSpy = vi.spyOn(connBeforeDispose, "close");
    hostPeerEmit(nextPeer, connBeforeDispose);

    host.dispose();
    expect(connBeforeDispose.closed).toBe(true);
    const closesAfterDispose = disposeCloseSpy.mock.calls.length;

    vi.advanceTimersByTime(10_000);
    expect(disposeCloseSpy).toHaveBeenCalledTimes(closesAfterDispose);

    function hostPeerEmit(peer: MockPeer, conn: MockDataConnection): void {
      peer.emit("connection", conn);
    }
  });
});

describe("Clean dispose()", () => {
  it("closes all sockets, BroadcastChannels, Peers, and clears pending timers cleanly", async () => {
    const peerNet = new MockPeerNetwork();
    const hub = new MockBroadcastChannelHub();
    const onPeerStatusChange = vi.fn();
    const onPeerDisconnected = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange,
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected,
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: hub.create,
        kickCloseDelayMs: 500,
      },
    );

    host.start("DISP1");
    await flushMicrotasks();
    const hostPeer = peerNet.getPeer(peerIdForRoom("DISP1"))!;

    // Unauthenticated + authenticated sockets
    const unauthConn = new MockDataConnection("unauth");
    const authConn = new MockDataConnection("auth");
    hostPeer.emit("connection", unauthConn);
    hostPeer.emit("connection", authConn);
    unauthConn.simulateOpen();
    authConn.simulateOpen();
    authConn.simulateData({ type: "JOIN", playerId: "p_a", nickname: "אליס" });

    host.broadcast(makeTestRoom({ code: "DISP1" }), sanitizeRoomForPeer);
    expect(localStorage.getItem("namesis_room_DISP1")).toBeNull();

    host.dispose();

    expect(host.status).toBe("idle");
    expect(hostPeer.destroyed).toBe(true);
    expect(unauthConn.closed).toBe(true);
    expect(authConn.closed).toBe(true);
    expect(hub.allCreated[0]!.name).toBe(BROADCAST_CHANNEL_NAME);
    expect(hub.allCreated[0]!.closed).toBe(true);
    expect(localStorage.getItem("namesis_room_DISP1")).toBeNull();
    expect(onPeerDisconnected).not.toHaveBeenCalled();

    // Advancing timers after dispose causes zero late callbacks
    const statusCallsAfterDispose = onPeerStatusChange.mock.calls.length;
    vi.advanceTimersByTime(60_000);
    expect(onPeerStatusChange.mock.calls.length).toBe(statusCallsAfterDispose);
  });
});

describe("HostTransport PeerJS buffering, connection caps & signaling recovery", () => {
  it("buffers JOIN_ACK and SYNC_ROOM when host receives data before conn.open === true, flushing on open", async () => {
    const peerNet = new MockPeerNetwork();
    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({
          accepted: true,
          assignedNickname: nick,
          room: sanitizeRoomForPeer(makeTestRoom({ code: "RACE1" }), "p_fast"),
        }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
      },
    );
    host.start("RACE1");
    await flushMicrotasks();

    const hostPeer = peerNet.getPeer(peerIdForRoom("RACE1"))!;
    const conn = new MockDataConnection("client-fast");
    // Simulate real-world PeerJS race: incoming conn emits `data` BEFORE `open` flips to true
    conn.open = false;
    hostPeer.emit("connection", conn);
    conn.simulateData({ type: "JOIN", playerId: "p_fast", nickname: "רוני" });

    // Nothing thrown, and nothing sent yet while conn.open === false
    expect(conn.sent).toHaveLength(0);

    // Broadcast while still opening should coalesce latest SYNC_ROOM in queue
    host.broadcast(makeTestRoom({ code: "RACE1", version: 2 }), sanitizeRoomForPeer);
    host.broadcast(makeTestRoom({ code: "RACE1", version: 3 }), sanitizeRoomForPeer);

    // Now host DataConnection finishes opening -> queued JOIN_ACK + latest SYNC_ROOM flush immediately!
    conn.simulateOpen();
    expect(conn.sent).toHaveLength(2);
    expect(conn.sent[0]).toMatchObject({
      type: "JOIN_ACK",
      playerId: "p_fast",
      accepted: true,
    });
    expect(conn.sent[1]).toMatchObject({
      type: "SYNC_ROOM",
      room: expect.objectContaining({ version: 3 }),
    });

    host.dispose();
  });

  it("caps concurrent PeerJS connections and bound peers at MAX_PLAYERS_PER_ROOM while allowing REJOIN and post-leave joins", async () => {
    const peerNet = new MockPeerNetwork();
    const onClientJoin = vi.fn((_id: string, nick: string) => ({
      accepted: true,
      assignedNickname: nick,
    }));
    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin,
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
        relayFetch: null,
      },
    );

    host.start("CAP11");
    await Promise.resolve();
    const hostPeer = peerNet.getPeer(peerIdForRoom("CAP11"))!;
    expect(hostPeer).toBeDefined();

    // 1. Bind MAX_PLAYERS_PER_ROOM distinct PeerJS players
    const boundConns: MockDataConnection[] = [];
    let firstReconnectToken = "";
    for (let i = 1; i <= MAX_PLAYERS_PER_ROOM; i += 1) {
      const hostConn = new MockDataConnection(`peer-player-${i}`);
      hostPeer.emit("connection", hostConn);
      hostConn.simulateOpen();
      hostConn.simulateData({
        type: "JOIN",
        playerId: `p_${i}`,
        nickname: `Player ${i}`,
      });
      const ack = hostConn.sent.at(-1) as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
      expect(ack.accepted).toBe(true);
      if (i === 1) {
        firstReconnectToken = ack.reconnectToken!;
      }
      boundConns.push(hostConn);
    }

    // 2. Next JOIN beyond MAX_PLAYERS_PER_ROOM is rejected with JOIN_ACK accepted: false
    const overflowConn = new MockDataConnection("peer-overflow");
    hostPeer.emit("connection", overflowConn);
    overflowConn.simulateOpen();
    overflowConn.simulateData({
      type: "JOIN",
      playerId: "p_overflow",
      nickname: "Overflow",
    });
    expect(overflowConn.sent.at(-1)).toMatchObject({
      type: "JOIN_ACK",
      playerId: "p_overflow",
      accepted: false,
    });
    expect(onClientJoin).toHaveBeenCalledTimes(MAX_PLAYERS_PER_ROOM);
    overflowConn.close();

    // 3. Returning player can still REJOIN the full room with valid reconnectToken
    const rejoinConn = new MockDataConnection("peer-player-1-rejoin");
    hostPeer.emit("connection", rejoinConn);
    rejoinConn.simulateOpen();
    rejoinConn.simulateData({
      type: "REJOIN",
      playerId: "p_1",
      nickname: "Player 1",
      reconnectToken: firstReconnectToken,
    });
    expect(rejoinConn.sent.at(-1)).toMatchObject({
      type: "JOIN_ACK",
      playerId: "p_1",
      accepted: true,
    });
    boundConns[0] = rejoinConn;

    // 4. Unauthenticated connections beyond MAX_PLAYERS_PER_ROOM * 2 are closed immediately
    const unauthConns: MockDataConnection[] = [];
    const remainingSlots = MAX_PLAYERS_PER_ROOM * 2 - MAX_PLAYERS_PER_ROOM;
    for (let i = 0; i < remainingSlots; i += 1) {
      const c = new MockDataConnection(`unauth-${i}`);
      hostPeer.emit("connection", c);
      expect(c.closed).toBe(false);
      unauthConns.push(c);
    }
    const rejectedConn = new MockDataConnection("unauth-overflow");
    hostPeer.emit("connection", rejectedConn);
    expect(rejectedConn.closed).toBe(true);

    for (const c of unauthConns) {
      c.close();
    }

    // 5. Departing player (LEAVE) frees a seat so a new player can join
    boundConns[1]!.simulateData({ type: "LEAVE", playerId: "p_2" });
    const replacementConn = new MockDataConnection("peer-replacement");
    hostPeer.emit("connection", replacementConn);
    replacementConn.simulateOpen();
    replacementConn.simulateData({
      type: "JOIN",
      playerId: "p_replacement",
      nickname: "Replacement",
    });
    expect(replacementConn.sent.at(-1)).toMatchObject({
      type: "JOIN_ACK",
      playerId: "p_replacement",
      accepted: true,
    });

    host.dispose();
  });

  it("recovers via reconnect() after 5 PeerJS signaling reconnect failures without changing roomCode", () => {
    vi.useFakeTimers();
    const net = new MockPeerNetwork();
    net.autoOpen = false;
    const createdPeers: Array<{ id: string; peer: MockPeer; reconnectCalls: number }> = [];
    const statuses: Array<[PeerStatus, string]> = [];

    const host = createHostTransport(
      {
        onPeerStatusChange: (status, code) => statuses.push([status, code]),
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: (id) => {
          const peer = net.createPeer(id);
          const entry = { id: peer.id, peer, reconnectCalls: 0 };
          peer.reconnect = () => {
            entry.reconnectCalls += 1;
          };
          createdPeers.push(entry);
          return peer;
        },
        broadcastChannelFactory: () => null,
        relayFetch: null,
        maxHostReconnectAttempts: 5,
        hostReconnectBaseDelayMs: 100,
      },
    );

    host.start("PEER5");
    expect(createdPeers).toHaveLength(1);
    const firstPeer = createdPeers[0]!.peer;
    firstPeer.emit("open", firstPeer.id);
    expect(host.status).toBe("ready");

    // Exhaust all 5 PeerJS signaling reconnect attempts -> 6th disconnect enters offline
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      firstPeer.emit("disconnected");
      expect(host.status).toBe("reconnecting");
      vi.advanceTimersByTime(10_000);
    }
    expect(createdPeers[0]!.reconnectCalls).toBe(5);

    firstPeer.emit("disconnected");
    expect(host.status).toBe("offline");

    // Manual reconnect resets hostReconnectAttempts, re-initializes PeerJS with the same room code, and restores ready
    statuses.length = 0;
    host.reconnect();
    expect(host.status).toBe("reconnecting");
    expect(createdPeers).toHaveLength(2);
    expect(createdPeers[1]!.id).toBe(peerIdForRoom("PEER5"));
    expect(firstPeer.destroyed).toBe(true);

    const secondPeer = createdPeers[1]!.peer;
    secondPeer.emit("open", secondPeer.id);
    expect(host.status).toBe("ready");
    expect(host.roomCode).toBe("PEER5");
    expect(statuses).toEqual([
      ["reconnecting", "PEER5"],
      ["ready", "PEER5"],
    ]);

    // Confirm hostReconnectAttempts was reset: a subsequent disconnect enters reconnecting instead of offline
    secondPeer.emit("disconnected");
    expect(host.status).toBe("reconnecting");
    expect(createdPeers[1]!.reconnectCalls).toBe(1);

    host.dispose();
  });
});
