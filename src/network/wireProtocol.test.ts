import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sanitizeRoomForPeer } from "@/engine/room";
import {
  type HostToClientMessage,
  isReservedLocalPlayerId,
  MAX_PLAYERS_PER_ROOM,
  MAX_SPECTATORS_PER_ROOM,
} from "@/types";
import { isValidClientMessage, isValidHostMessage } from "@/typesWire";
import {
  flushMicrotasks,
  MockBroadcastChannelHub,
  MockDataConnection,
  MockPeerNetwork,
  makeTestRoom,
} from "../../tests/helpers/peerTestHarness";
import { createClientTransport } from "./clientTransport";
import { createHostTransport, type HostTransportCallbacks } from "./hostTransport";
import { peerIdForRoom } from "./protocol";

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

describe("Protocol validators & reserved local playerId guards", () => {
  it("accepts null optional fields in protocol validators defensively", () => {
    expect(
      isValidHostMessage({
        type: "JOIN_ACK",
        playerId: "p_null_test",
        accepted: true,
        assignedNickname: "נועה",
        reason: null,
        room: null,
      }),
    ).toBe(true);

    expect(
      isValidHostMessage({
        type: "KICKED",
        playerId: "p_null_test",
        reason: null,
      }),
    ).toBe(true);

    expect(
      isValidClientMessage({
        type: "REJOIN",
        playerId: "p_null_test",
        nickname: null,
        reconnectToken: null,
      }),
    ).toBe(true);

    // Valid reconnectToken accepted; malformed / short / oversized tokens rejected
    const validToken = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
    expect(
      isValidClientMessage({
        type: "REJOIN",
        playerId: "p_tok_test",
        reconnectToken: validToken,
      }),
    ).toBe(true);
    expect(
      isValidHostMessage({
        type: "JOIN_ACK",
        playerId: "p_tok_test",
        accepted: true,
        reconnectToken: validToken,
      }),
    ).toBe(true);
    expect(
      isValidClientMessage({
        type: "REJOIN",
        playerId: "p_tok_test",
        reconnectToken: "too-short",
      }),
    ).toBe(false);
    expect(
      isValidClientMessage({
        type: "REJOIN",
        playerId: "p_tok_test",
        reconnectToken: "!".repeat(64),
      }),
    ).toBe(false);
    expect(
      isValidHostMessage({
        type: "JOIN_ACK",
        playerId: "p_tok_test",
        accepted: true,
        reconnectToken: "a".repeat(200),
      }),
    ).toBe(false);
  });

  it("rejects reserved host_ and bot_ playerIds (case-insensitive) in isValidClientMessage", () => {
    const reservedIds = [
      "host_ABC12",
      "HOST_ABC12",
      "Host_room1",
      "  host_ABC12  ",
      "bot_1",
      "BOT_alpha",
      "Bot_123_abc",
      " bot_99",
    ];

    for (const id of reservedIds) {
      expect(isReservedLocalPlayerId(id)).toBe(true);
      expect(isValidClientMessage({ type: "JOIN", playerId: id, nickname: "מתחזה" })).toBe(false);
      expect(isValidClientMessage({ type: "REJOIN", playerId: id, nickname: "מתחזה" })).toBe(false);
      expect(
        isValidClientMessage({ type: "SUBMIT_GUESS", playerId: id, round: 1, guess: "דוד" }),
      ).toBe(false);
      expect(isValidClientMessage({ type: "LEAVE", playerId: id })).toBe(false);
      expect(isValidClientMessage({ type: "PING", playerId: id, ts: 123 })).toBe(false);
    }

    // Normal human player IDs remain valid
    expect(isReservedLocalPlayerId("p_abc123")).toBe(false);
    expect(isReservedLocalPlayerId("my_host_fan")).toBe(false);
    expect(isReservedLocalPlayerId("robot_1")).toBe(false);
    expect(isValidClientMessage({ type: "JOIN", playerId: "p_abc123", nickname: "דנה" })).toBe(
      true,
    );
  });
});

describe("spectator mode transport capacity & write blocking", () => {
  it("allows up to MAX_SPECTATORS_PER_ROOM spectators alongside MAX_PLAYERS_PER_ROOM players and ignores spectator writes", async () => {
    const peerNet = new MockPeerNetwork();
    const onClientSubmit = vi.fn();
    const onClientUpdateAvatar = vi.fn();
    const onClientJoin = vi.fn(
      (
        _id: string,
        nick: string,
        _isRejoin: boolean,
        _avatar?: unknown,
        asSpectator?: boolean,
      ) => ({
        accepted: true,
        assignedNickname: nick,
        role: (asSpectator ? "spectator" : "player") as "player" | "spectator",
      }),
    );

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin,
        onClientSubmit,
        onClientUpdateAvatar,
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
        relayFetch: null,
      },
    );

    host.start("SPC40");
    await Promise.resolve();
    const hostPeer = peerNet.getPeer(peerIdForRoom("SPC40"))!;
    expect(hostPeer).toBeDefined();

    // 1. Bind MAX_PLAYERS_PER_ROOM (24) players
    for (let i = 1; i <= MAX_PLAYERS_PER_ROOM; i += 1) {
      const conn = new MockDataConnection(`peer-p-${i}`);
      hostPeer.emit("connection", conn);
      conn.simulateOpen();
      conn.simulateData({ type: "JOIN", playerId: `p_${i}`, nickname: `Player ${i}` });
      const ack = conn.sent.at(-1) as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
      expect(ack.accepted).toBe(true);
      expect(ack.role).toBe("player");
    }

    // 2. 25th player JOIN is rejected with canSpectate: true
    const overflowPlayerConn = new MockDataConnection("peer-p-25");
    hostPeer.emit("connection", overflowPlayerConn);
    overflowPlayerConn.simulateOpen();
    overflowPlayerConn.simulateData({
      type: "JOIN",
      playerId: "p_25",
      nickname: "Overflow",
    });
    expect(overflowPlayerConn.sent.at(-1)).toMatchObject({
      type: "JOIN_ACK",
      playerId: "p_25",
      accepted: false,
      canSpectate: true,
      spectatorCount: 0,
    });
    overflowPlayerConn.close();

    // 3. Bind MAX_SPECTATORS_PER_ROOM (16) spectators (total 40 bound peers)
    let firstSpecToken = "";
    let firstSpecConn: MockDataConnection | null = null;
    for (let s = 1; s <= MAX_SPECTATORS_PER_ROOM; s += 1) {
      const conn = new MockDataConnection(`peer-s-${s}`);
      hostPeer.emit("connection", conn);
      conn.simulateOpen();
      conn.simulateData({
        type: "JOIN",
        playerId: `spec_${s}`,
        nickname: `Spectator ${s}`,
        asSpectator: true,
      });
      const ack = conn.sent.at(-1) as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
      expect(ack.accepted).toBe(true);
      expect(ack.role).toBe("spectator");
      if (s === 1) {
        firstSpecToken = ack.reconnectToken!;
        firstSpecConn = conn;
      }
    }

    // 4. Spectator SUBMIT_GUESS and UPDATE_AVATAR messages are silently ignored
    firstSpecConn!.simulateData({
      type: "SUBMIT_GUESS",
      playerId: "spec_1",
      round: 1,
      guess: "דוד",
    });
    firstSpecConn!.simulateData({
      type: "UPDATE_AVATAR",
      playerId: "spec_1",
      avatarEmoji: "🚀",
      avatarColor: "cyan",
    });
    expect(onClientSubmit).not.toHaveBeenCalled();
    expect(onClientUpdateAvatar).not.toHaveBeenCalled();

    // 5. 17th spectator (41st total peer) is rejected with canSpectate: false
    const overflowSpecConn = new MockDataConnection("peer-s-17");
    hostPeer.emit("connection", overflowSpecConn);
    overflowSpecConn.simulateOpen();
    overflowSpecConn.simulateData({
      type: "JOIN",
      playerId: "spec_17",
      nickname: "Overflow Spec",
      asSpectator: true,
    });
    expect(overflowSpecConn.sent.at(-1)).toMatchObject({
      type: "JOIN_ACK",
      playerId: "spec_17",
      accepted: false,
      canSpectate: false,
    });
    overflowSpecConn.close();

    // 6. Existing spectator can still REJOIN with valid reconnectToken even when full
    const rejoinSpecConn = new MockDataConnection("peer-s-1-rejoin");
    hostPeer.emit("connection", rejoinSpecConn);
    rejoinSpecConn.simulateOpen();
    rejoinSpecConn.simulateData({
      type: "REJOIN",
      playerId: "spec_1",
      nickname: "Spectator 1",
      reconnectToken: firstSpecToken,
      asSpectator: true,
    });
    expect(rejoinSpecConn.sent.at(-1)).toMatchObject({
      type: "JOIN_ACK",
      playerId: "spec_1",
      accepted: true,
      role: "spectator",
    });

    host.dispose();
  });
});

describe("PeerJS per-connection rate limiting, strike disconnects & payload size/key checks", () => {
  it("isValidClientMessage rejects unknown extra properties, prototype keys, and non-plain objects while preserving valid optional fields", () => {
    // Valid messages with optional fields still pass
    expect(
      isValidClientMessage({
        type: "JOIN",
        playerId: "player_1",
        nickname: "נועה",
        avatarEmoji: "🦊",
        avatarColor: "indigo",
        asSpectator: false,
      }),
    ).toBe(true);
    expect(
      isValidClientMessage({
        type: "REJOIN",
        playerId: "player_1",
        nickname: "נועה",
        reconnectToken: "a".repeat(64),
        avatarEmoji: "🦊",
        avatarColor: "indigo",
        asSpectator: true,
      }),
    ).toBe(true);
    expect(
      isValidClientMessage({
        type: "PING",
        playerId: "player_1",
        ts: 12345,
      }),
    ).toBe(true);

    // Extra properties on every message type are rejected
    expect(
      isValidClientMessage({
        type: "PING",
        playerId: "player_1",
        ts: 999999,
        extraPadding: "A".repeat(262_144),
      }),
    ).toBe(false);
    expect(
      isValidClientMessage({
        type: "JOIN",
        playerId: "player_1",
        nickname: "נועה",
        isAdmin: true,
      }),
    ).toBe(false);
    expect(
      isValidClientMessage({
        type: "REJOIN",
        playerId: "player_1",
        extra: "bad",
      }),
    ).toBe(false);
    expect(
      isValidClientMessage({
        type: "SUBMIT_GUESS",
        playerId: "player_1",
        round: 1,
        guess: "נועם",
        bonus: 1000,
      }),
    ).toBe(false);
    expect(
      isValidClientMessage({
        type: "LEAVE",
        playerId: "player_1",
        reason: "extra",
      }),
    ).toBe(false);

    // Prototype pollution own-key and non-plain objects are rejected
    const protoPolluted = JSON.parse(
      '{"type":"PING","playerId":"player_1","ts":1,"__proto__":{"polluted":true}}',
    );
    expect(isValidClientMessage(protoPolluted)).toBe(false);
    expect(isValidClientMessage(new Date())).toBe(false);
    expect(isValidClientMessage(new Map())).toBe(false);
    expect(isValidClientMessage([])).toBe(false);
    expect(isValidClientMessage(null)).toBe(false);
  });

  it("disconnects unauthenticated PeerJS connections after invalid-message burst with bounded replies", async () => {
    const peerNet = new MockPeerNetwork();
    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: () => ({ accepted: true }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
      },
    );

    host.start("RLIM1");
    await flushMicrotasks();

    const hostPeer = peerNet.getPeer(peerIdForRoom("RLIM1"))!;
    const unauthConn = new MockDataConnection("attacker-unauth");
    hostPeer.emit("connection", unauthConn);
    unauthConn.simulateOpen();

    for (let i = 0; i < 250; i += 1) {
      unauthConn.emit("data", { type: "NOT_A_VALID_TYPE", seq: i });
    }

    expect(unauthConn.closed).toBe(true);
    expect(unauthConn.sent.length).toBe(5);
    expect(
      unauthConn.sent.slice(0, 4).every((m) => (m as { code?: string }).code === "INVALID_MESSAGE"),
    ).toBe(true);
    expect(unauthConn.sent.at(-1)).toMatchObject({
      type: "ERROR",
      code: "TOO_MANY_INVALID_MESSAGES",
    });

    host.dispose();
  });

  it("disconnects unauthenticated PeerJS connections exceeding the unauth message rate window", async () => {
    const peerNet = new MockPeerNetwork();
    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: () => ({ accepted: true }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
      },
    );

    host.start("RLIM2");
    await flushMicrotasks();

    const hostPeer = peerNet.getPeer(peerIdForRoom("RLIM2"))!;
    const unauthConn = new MockDataConnection("attacker-unauth-valid");
    hostPeer.emit("connection", unauthConn);
    unauthConn.simulateOpen();

    // Send valid-schema PINGs without authenticating -> hits 10/5s unauth rate limit on 11th
    for (let i = 0; i < 50; i += 1) {
      unauthConn.emit("data", { type: "PING", playerId: "player_1", ts: i });
    }

    expect(unauthConn.closed).toBe(true);
    expect(unauthConn.sent.length).toBe(11);
    expect(unauthConn.sent.at(-1)).toMatchObject({ type: "ERROR", code: "RATE_LIMITED" });

    host.dispose();
  });

  it("disconnects authenticated PeerJS connections flooding PING or SUBMIT_GUESS well below 100 messages", async () => {
    const peerNet = new MockPeerNetwork();
    const onClientSubmit = vi.fn();
    const onPeerDisconnected = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: () => ({ accepted: true }),
        onClientSubmit,
        onClientLeave: vi.fn(),
        onPeerDisconnected,
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
      },
    );

    host.start("RLIM3");
    await flushMicrotasks();

    const hostPeer = peerNet.getPeer(peerIdForRoom("RLIM3"))!;

    // 1. Authenticated PING flood
    const pingFloodConn = new MockDataConnection("peer-ping-flood");
    hostPeer.emit("connection", pingFloodConn);
    pingFloodConn.simulateOpen();
    pingFloodConn.simulateData({ type: "JOIN", playerId: "player_1", nickname: "נועה" });
    expect(pingFloodConn.sent[0]).toMatchObject({ type: "JOIN_ACK", accepted: true });
    pingFloodConn.sent.length = 0;

    for (let i = 0; i < 250; i += 1) {
      pingFloodConn.emit("data", { type: "PING", playerId: "player_1", ts: i });
    }

    const pongCount = pingFloodConn.sent.filter(
      (m) => (m as { type?: string }).type === "PONG",
    ).length;
    expect(pingFloodConn.closed).toBe(true);
    expect(pongCount).toBeGreaterThan(0);
    expect(pongCount).toBeLessThan(100);
    expect(pingFloodConn.sent.at(-1)).toMatchObject({ type: "ERROR", code: "RATE_LIMITED" });
    expect(onPeerDisconnected).toHaveBeenCalledWith("player_1");

    // 2. Authenticated SUBMIT_GUESS flood
    const guessFloodConn = new MockDataConnection("peer-guess-flood");
    hostPeer.emit("connection", guessFloodConn);
    guessFloodConn.simulateOpen();
    guessFloodConn.simulateData({ type: "JOIN", playerId: "player_2", nickname: "דני" });
    expect(guessFloodConn.sent[0]).toMatchObject({ type: "JOIN_ACK", accepted: true });
    guessFloodConn.sent.length = 0;

    for (let i = 0; i < 250; i += 1) {
      guessFloodConn.emit("data", {
        type: "SUBMIT_GUESS",
        playerId: "player_2",
        round: 1,
        guess: "Noam",
      });
    }

    expect(guessFloodConn.closed).toBe(true);
    expect(onClientSubmit.mock.calls.length).toBeGreaterThan(0);
    expect(onClientSubmit.mock.calls.length).toBeLessThan(100);
    expect(guessFloodConn.sent.at(-1)).toMatchObject({ type: "ERROR", code: "RATE_LIMITED" });
    expect(onPeerDisconnected).toHaveBeenCalledWith("player_2");

    host.dispose();
  });

  it("rejects oversized (256 KiB), extra-property, >8-key, and circular payloads without PONG and closes after strike limit", async () => {
    const peerNet = new MockPeerNetwork();
    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: () => ({ accepted: true }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
      },
    );

    host.start("RLIM4");
    await flushMicrotasks();

    const hostPeer = peerNet.getPeer(peerIdForRoom("RLIM4"))!;
    const authConn = new MockDataConnection("peer-oversized");
    hostPeer.emit("connection", authConn);
    authConn.simulateOpen();
    authConn.simulateData({ type: "JOIN", playerId: "player_1", nickname: "נועה" });
    authConn.sent.length = 0;

    // 1. 256 KiB extra-property PING
    authConn.emit("data", {
      type: "PING",
      playerId: "player_1",
      ts: 999999,
      extraPadding: "A".repeat(262_144),
    });
    // 2. Small extra-property PING
    authConn.emit("data", {
      type: "PING",
      playerId: "player_1",
      ts: 1000000,
      sneaky: true,
    });
    // 3. > 8 keys object
    authConn.emit("data", {
      type: "PING",
      playerId: "player_1",
      ts: 1,
      k1: 1,
      k2: 2,
      k3: 3,
      k4: 4,
      k5: 5,
      k6: 6,
    });
    // 4. Circular object
    const circular: Record<string, unknown> = { type: "PING", playerId: "player_1", ts: 2 };
    circular["self"] = circular;
    authConn.emit("data", circular);

    expect(authConn.closed).toBe(false);
    expect(authConn.sent.filter((m) => (m as { type?: string }).type === "PONG")).toHaveLength(0);
    expect(authConn.sent).toHaveLength(4);
    expect(authConn.sent.every((m) => (m as { code?: string }).code === "INVALID_MESSAGE")).toBe(
      true,
    );

    // 5th invalid message triggers strike disconnect
    authConn.emit("data", { type: "PING", playerId: "player_1", ts: 3, extra: "strike5" });
    expect(authConn.closed).toBe(true);
    expect(authConn.sent.at(-1)).toMatchObject({
      type: "ERROR",
      code: "TOO_MANY_INVALID_MESSAGES",
    });

    host.dispose();
  });

  it("allows normal gameplay and reconnect bursts across sliding windows without throttling", async () => {
    const peerNet = new MockPeerNetwork();
    const onClientSubmit = vi.fn();
    const onClientUpdateAvatar = vi.fn();
    const onClientUpdateNickname = vi.fn();
    const onClientReaction = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: () => ({ accepted: true }),
        onClientUpdateAvatar,
        onClientUpdateNickname,
        onClientSubmit,
        onClientReaction,
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
      },
    );

    host.start("RLIM5");
    await flushMicrotasks();

    const hostPeer = peerNet.getPeer(peerIdForRoom("RLIM5"))!;
    const conn1 = new MockDataConnection("peer-legit-1");
    hostPeer.emit("connection", conn1);
    conn1.simulateOpen();
    conn1.simulateData({
      type: "JOIN",
      playerId: "player_legit",
      nickname: "נועה",
      avatarEmoji: "🦊",
      avatarColor: "indigo",
    });
    const joinAck = conn1.sent[0] as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
    expect(joinAck.accepted).toBe(true);
    const token = joinAck.reconnectToken!;

    // Simulate reconnect burst: REJOIN + immediate PING + UPDATE_AVATAR + UPDATE_NICKNAME + SUBMIT_GUESS
    const conn2 = new MockDataConnection("peer-legit-2");
    hostPeer.emit("connection", conn2);
    conn2.simulateOpen();
    conn2.simulateData({
      type: "REJOIN",
      playerId: "player_legit",
      nickname: "נועה",
      reconnectToken: token,
      avatarEmoji: "🦊",
      avatarColor: "indigo",
    });
    conn2.simulateData({ type: "PING", playerId: "player_legit", ts: 100 });
    conn2.simulateData({
      type: "UPDATE_AVATAR",
      playerId: "player_legit",
      avatarEmoji: "🦉",
      avatarColor: "sky",
    });
    conn2.simulateData({
      type: "UPDATE_NICKNAME",
      playerId: "player_legit",
      nickname: "שירה",
    });
    conn2.simulateData({
      type: "SUBMIT_GUESS",
      playerId: "player_legit",
      round: 1,
      guess: "נועם",
    });

    expect(conn2.closed).toBe(false);
    expect(onClientUpdateAvatar).toHaveBeenCalledTimes(1);
    expect(onClientUpdateNickname).toHaveBeenCalledTimes(1);
    expect(onClientSubmit).toHaveBeenCalledTimes(1);
    expect(conn2.sent.some((m) => (m as { type?: string }).type === "PONG")).toBe(true);

    // Steady PINGs every 5 seconds for 50 rounds (50 > 30 window cap, spread across windows)
    for (let i = 0; i < 50; i += 1) {
      vi.advanceTimersByTime(5_000);
      conn2.simulateData({ type: "PING", playerId: "player_legit", ts: 1000 + i });
    }
    expect(conn2.closed).toBe(false);
    const pongs = conn2.sent.filter((m) => (m as { type?: string }).type === "PONG");
    expect(pongs.length).toBe(51);

    host.dispose();
  });
});

describe("SET_READY validation, auth, spectator ignore, lobby-only & clientTransport.setReady", () => {
  it("strictly validates SET_READY payloads in isValidClientMessage", () => {
    expect(
      isValidClientMessage({
        type: "SET_READY",
        playerId: "p_noa",
        ready: true,
      }),
    ).toBe(true);
    expect(
      isValidClientMessage({
        type: "SET_READY",
        playerId: "p_noa",
        ready: false,
      }),
    ).toBe(true);

    // Invalid ready values (non-boolean, missing, extra keys)
    expect(
      isValidClientMessage({
        type: "SET_READY",
        playerId: "p_noa",
        ready: "true",
      }),
    ).toBe(false);
    expect(
      isValidClientMessage({
        type: "SET_READY",
        playerId: "p_noa",
        ready: 1,
      }),
    ).toBe(false);
    expect(
      isValidClientMessage({
        type: "SET_READY",
        playerId: "p_noa",
      }),
    ).toBe(false);
    expect(
      isValidClientMessage({
        type: "SET_READY",
        playerId: "p_noa",
        ready: true,
        extra: "nope",
      }),
    ).toBe(false);

    // Invalid playerIds (reserved host_/bot_, prototype keys)
    expect(
      isValidClientMessage({
        type: "SET_READY",
        playerId: "host_ABC12",
        ready: true,
      }),
    ).toBe(false);
    expect(
      isValidClientMessage({
        type: "SET_READY",
        playerId: "bot_1",
        ready: true,
      }),
    ).toBe(false);
    expect(
      isValidClientMessage({
        type: "SET_READY",
        playerId: "__proto__",
        ready: true,
      }),
    ).toBe(false);
  });

  it("enforces bound-player auth, spectator ignore, and lobby-only phase on SET_READY", async () => {
    const peerNet = new MockPeerNetwork();
    const onClientJoin = vi.fn<HostTransportCallbacks["onClientJoin"]>(
      (_id, nick, _rejoin, _avatar, asSpectator) => ({
        accepted: true,
        role: asSpectator ? "spectator" : "player",
        assignedNickname: nick,
      }),
    );
    const onClientSetReady = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin,
        onClientSetReady,
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
      },
    );

    host.start("RDY01");
    await flushMicrotasks();
    const hostPeer = peerNet.getPeer(peerIdForRoom("RDY01"))!;

    // Unbound connection -> UNAUTHORIZED
    const connUnbound = new MockDataConnection("peer-unbound");
    hostPeer.emit("connection", connUnbound);
    connUnbound.simulateOpen();
    connUnbound.simulateData({
      type: "SET_READY",
      playerId: "p_noa",
      ready: true,
    });
    expect(connUnbound.sent[0]).toMatchObject({ type: "ERROR", code: "UNAUTHORIZED" });
    expect(onClientSetReady).not.toHaveBeenCalled();

    // Guest joins
    const connNoa = new MockDataConnection("peer-noa");
    hostPeer.emit("connection", connNoa);
    connNoa.simulateOpen();
    connNoa.simulateData({
      type: "JOIN",
      playerId: "p_noa",
      nickname: "נועה",
    });

    // Spectator joins
    const connSpec = new MockDataConnection("peer-spec");
    hostPeer.emit("connection", connSpec);
    connSpec.simulateOpen();
    connSpec.simulateData({
      type: "JOIN",
      playerId: "spec_1",
      nickname: "צופה",
      asSpectator: true,
    });

    // Spoofing another playerId -> FORBIDDEN
    connNoa.simulateData({
      type: "SET_READY",
      playerId: "p_other",
      ready: true,
    });
    expect(connNoa.sent.at(-1)).toMatchObject({ type: "ERROR", code: "FORBIDDEN" });
    expect(onClientSetReady).not.toHaveBeenCalled();

    // Spectator SET_READY is silently ignored
    connSpec.simulateData({
      type: "SET_READY",
      playerId: "spec_1",
      ready: true,
    });
    expect(onClientSetReady).not.toHaveBeenCalled();

    // Valid SET_READY in lobby succeeds for true and false
    host.broadcast(makeTestRoom({ code: "RDY01", phase: "lobby" }), sanitizeRoomForPeer);
    connNoa.simulateData({
      type: "SET_READY",
      playerId: "p_noa",
      ready: true,
    });
    expect(onClientSetReady).toHaveBeenCalledTimes(1);
    expect(onClientSetReady).toHaveBeenLastCalledWith("p_noa", true);

    connNoa.simulateData({
      type: "SET_READY",
      playerId: "p_noa",
      ready: false,
    });
    expect(onClientSetReady).toHaveBeenCalledTimes(2);
    expect(onClientSetReady).toHaveBeenLastCalledWith("p_noa", false);

    // Outside lobby/podium phases (input, results) -> returns READY_LOBBY_ONLY error
    host.broadcast(makeTestRoom({ code: "RDY01", phase: "input" }), sanitizeRoomForPeer);
    connNoa.simulateData({
      type: "SET_READY",
      playerId: "p_noa",
      ready: true,
    });
    expect(connNoa.sent.at(-1)).toMatchObject({ type: "ERROR", code: "READY_LOBBY_ONLY" });
    expect(onClientSetReady).toHaveBeenCalledTimes(2);

    host.broadcast(makeTestRoom({ code: "RDY01", phase: "results" }), sanitizeRoomForPeer);
    connNoa.simulateData({
      type: "SET_READY",
      playerId: "p_noa",
      ready: true,
    });
    expect(connNoa.sent.at(-1)).toMatchObject({ type: "ERROR", code: "READY_LOBBY_ONLY" });
    expect(onClientSetReady).toHaveBeenCalledTimes(2);

    // Valid SET_READY in podium succeeds for true and false
    host.broadcast(makeTestRoom({ code: "RDY01", phase: "podium" }), sanitizeRoomForPeer);
    connNoa.simulateData({
      type: "SET_READY",
      playerId: "p_noa",
      ready: true,
    });
    expect(onClientSetReady).toHaveBeenCalledTimes(3);
    expect(onClientSetReady).toHaveBeenLastCalledWith("p_noa", true);

    connNoa.simulateData({
      type: "SET_READY",
      playerId: "p_noa",
      ready: false,
    });
    expect(onClientSetReady).toHaveBeenCalledTimes(4);
    expect(onClientSetReady).toHaveBeenLastCalledWith("p_noa", false);

    // Spectator SET_READY in podium is silently ignored
    connSpec.simulateData({
      type: "SET_READY",
      playerId: "spec_1",
      ready: true,
    });
    expect(onClientSetReady).toHaveBeenCalledTimes(4);

    host.dispose();
  });

  it("clientTransport.setReady sends SET_READY when connected and returns false when disconnected", async () => {
    const peerNet = new MockPeerNetwork();
    const onClientSetReady = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSetReady,
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
      },
    );

    host.start("RDY02");
    await flushMicrotasks();

    const client = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onJoinAck: vi.fn(),
        onRoomSync: vi.fn(),
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
        localProbeTimeoutMs: 5,
      },
    );

    // Before connecting -> returns false
    expect(client.setReady?.(true)).toBe(false);

    client.connect("RDY02", "p_noa", "נועה", false);
    vi.advanceTimersByTime(50);
    await flushMicrotasks();

    expect(client.setReady?.(true)).toBe(true);
    await flushMicrotasks();
    expect(onClientSetReady).toHaveBeenCalledTimes(1);
    expect(onClientSetReady).toHaveBeenLastCalledWith("p_noa", true);

    expect(client.setReady?.(false)).toBe(true);
    await flushMicrotasks();
    expect(onClientSetReady).toHaveBeenCalledTimes(2);
    expect(onClientSetReady).toHaveBeenLastCalledWith("p_noa", false);

    client.dispose();
    expect(client.setReady?.(true)).toBe(false);
    host.dispose();
  });
});

describe("CLAIM_SEAT protocol & spectator seat-claim transport flow", () => {
  it("validates CLAIM_SEAT payloads strictly via isValidClientMessage", () => {
    expect(
      isValidClientMessage({
        type: "CLAIM_SEAT",
        playerId: "spec_1",
      }),
    ).toBe(true);

    expect(
      isValidClientMessage({
        type: "CLAIM_SEAT",
        playerId: "spec_1",
        nickname: "דנה",
        avatarEmoji: "🦊",
        avatarColor: "amber",
      }),
    ).toBe(true);

    // Extra unknown keys rejected
    expect(
      isValidClientMessage({
        type: "CLAIM_SEAT",
        playerId: "spec_1",
        nickname: "דנה",
        extra: true,
      }),
    ).toBe(false);

    // Too-short nickname or reserved playerId or invalid avatar rejected
    expect(
      isValidClientMessage({
        type: "CLAIM_SEAT",
        playerId: "spec_1",
        nickname: "א",
      }),
    ).toBe(false);
    expect(
      isValidClientMessage({
        type: "CLAIM_SEAT",
        playerId: "host_ABC12",
        nickname: "דנה",
      }),
    ).toBe(false);
    expect(
      isValidClientMessage({
        type: "CLAIM_SEAT",
        playerId: "spec_1",
        avatarEmoji: "INVALID_EMOJI",
      }),
    ).toBe(false);
  });

  it("promotes a bound spectator to player on CLAIM_SEAT, preserves reconnectToken, upgrades boundRoles, and handles rejections safely", async () => {
    const peerNet = new MockPeerNetwork();
    const onClientJoin = vi.fn<HostTransportCallbacks["onClientJoin"]>(
      (_id, nick, _rejoin, _avatar, asSpectator) => ({
        accepted: true,
        role: asSpectator ? "spectator" : "player",
        assignedNickname: nick,
      }),
    );
    let allowClaim = true;
    const onClientClaimSeat = vi.fn<NonNullable<HostTransportCallbacks["onClientClaimSeat"]>>(
      (_id, nick) =>
        allowClaim
          ? {
              accepted: true,
              role: "player",
              assignedNickname: nick ?? "דנה",
            }
          : {
              accepted: false,
              reason: "החדר נעול על ידי המארח ולא ניתן לתפוס מושב כרגע",
            },
    );
    const onClientUpdateNickname = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin,
        onClientClaimSeat,
        onClientUpdateNickname,
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
      },
    );

    host.start("CLM01");
    await flushMicrotasks();
    const hostPeer = peerNet.getPeer(peerIdForRoom("CLM01"))!;

    // Spectator joins
    const connSpec = new MockDataConnection("peer-spec-claim");
    hostPeer.emit("connection", connSpec);
    connSpec.simulateOpen();
    connSpec.simulateData({
      type: "JOIN",
      playerId: "spec_dana",
      nickname: "דנה",
      asSpectator: true,
    });
    const initialAck = connSpec.sent.at(-1) as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
    expect(initialAck.accepted).toBe(true);
    expect(initialAck.role).toBe("spectator");
    const originalToken = initialAck.reconnectToken;
    expect(originalToken).toBeTruthy();

    // Rejected claim (e.g. locked) returns ERROR without closing the spectator connection
    allowClaim = false;
    connSpec.simulateData({
      type: "CLAIM_SEAT",
      playerId: "spec_dana",
      nickname: "דנה",
    });
    expect(connSpec.sent.at(-1)).toMatchObject({
      type: "ERROR",
      code: "CLAIM_SEAT_REJECTED",
    });
    expect(connSpec.closed).toBe(false);

    // Transitional phases (countdown, finalizing) reject with CLAIM_SEAT_REJECTED
    allowClaim = true;
    for (const blockedPhase of ["countdown", "finalizing"] as const) {
      host.broadcast(makeTestRoom({ code: "CLM01", phase: blockedPhase }), (r) => r);
      connSpec.simulateData({
        type: "CLAIM_SEAT",
        playerId: "spec_dana",
        nickname: "דנה",
      });
      expect(connSpec.sent.at(-1)).toMatchObject({
        type: "ERROR",
        code: "CLAIM_SEAT_REJECTED",
      });
    }

    // Mid-match phases (input, results, podium) allow valid CLAIM_SEAT
    for (const allowedPhase of ["input", "results", "podium"] as const) {
      const specId = `spec_${allowedPhase}`;
      const connMid = new MockDataConnection(`peer_${specId}`);
      hostPeer.emit("connection", connMid);
      connMid.simulateOpen();
      connMid.simulateData({
        type: "JOIN",
        playerId: specId,
        nickname: "צופה",
        asSpectator: true,
      });
      const midAck = connMid.sent.at(-1) as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
      expect(midAck.accepted).toBe(true);
      expect(midAck.role).toBe("spectator");

      host.broadcast(makeTestRoom({ code: "CLM01", phase: allowedPhase }), (r) => r);
      connMid.simulateData({
        type: "CLAIM_SEAT",
        playerId: specId,
        nickname: `דנה_${allowedPhase}`,
      });
      expect(connMid.sent.at(-1)).toMatchObject({
        type: "JOIN_ACK",
        playerId: specId,
        accepted: true,
        role: "player",
        assignedNickname: `דנה_${allowedPhase}`,
        reconnectToken: midAck.reconnectToken,
      });
    }

    // Back to lobby -> valid CLAIM_SEAT promotes spectator and preserves reconnectToken
    const lobbyRoom = makeTestRoom({ code: "CLM01", phase: "lobby" });
    host.broadcast(lobbyRoom, (r) => r);
    connSpec.simulateData({
      type: "CLAIM_SEAT",
      playerId: "spec_dana",
      nickname: "דנה המלכה",
      avatarEmoji: "🦊",
      avatarColor: "amber",
    });
    const promotedAck = connSpec.sent.at(-1) as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
    expect(promotedAck).toMatchObject({
      type: "JOIN_ACK",
      playerId: "spec_dana",
      accepted: true,
      role: "player",
      assignedNickname: "דנה המלכה",
      reconnectToken: originalToken,
    });

    // Bound role is now "player": UPDATE_NICKNAME succeeds and a duplicate CLAIM_SEAT returns INVALID_ROLE
    connSpec.simulateData({
      type: "UPDATE_NICKNAME",
      playerId: "spec_dana",
      nickname: "דנה2",
    });
    expect(onClientUpdateNickname).toHaveBeenCalledWith("spec_dana", "דנה2");

    connSpec.simulateData({
      type: "CLAIM_SEAT",
      playerId: "spec_dana",
    });
    expect(connSpec.sent.at(-1)).toMatchObject({
      type: "ERROR",
      code: "INVALID_ROLE",
    });

    host.dispose();
  });

  it("sends CLAIM_SEAT via ClientTransport.claimSeat over local BroadcastChannel and updates role on JOIN_ACK", async () => {
    const hub = new MockBroadcastChannelHub();
    const onClientClaimSeat = vi.fn<NonNullable<HostTransportCallbacks["onClientClaimSeat"]>>(
      (_id, nick) => ({
        accepted: true,
        role: "player",
        assignedNickname: nick ?? "דנה",
      }),
    );
    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick, _rejoin, _avatar, asSpectator) => ({
          accepted: true,
          role: asSpectator ? "spectator" : "player",
          assignedNickname: nick,
        }),
        onClientClaimSeat,
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: new MockPeerNetwork().createPeer,
        broadcastChannelFactory: hub.create,
      },
    );
    host.start("CLM02");

    const joinAcks: Array<Extract<HostToClientMessage, { type: "JOIN_ACK" }>> = [];
    const client = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: (ack) => joinAcks.push(ack),
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: new MockPeerNetwork().createPeer,
        broadcastChannelFactory: hub.create,
      },
    );

    client.connect("CLM02", "spec_local", "דנה", false, undefined, undefined, true);
    await flushMicrotasks();
    expect(joinAcks).toHaveLength(1);
    expect(joinAcks[0]?.role).toBe("spectator");

    // Invalid short nickname returns false without sending
    expect(client.claimSeat?.("א")).toBe(false);
    expect(onClientClaimSeat).not.toHaveBeenCalled();

    // Valid claimSeat sends CLAIM_SEAT and receives JOIN_ACK with role: "player"
    expect(client.claimSeat?.("דנה", { emoji: "🦊", color: "amber" })).toBe(true);
    await flushMicrotasks();
    expect(onClientClaimSeat).toHaveBeenCalledWith("spec_local", "דנה", {
      emoji: "🦊",
      color: "amber",
    });
    expect(joinAcks).toHaveLength(2);
    expect(joinAcks[1]).toMatchObject({
      accepted: true,
      role: "player",
      assignedNickname: "דנה",
      reconnectToken: joinAcks[0]?.reconnectToken,
    });

    client.dispose();
    host.dispose();
  });
});

describe("Structured wire reasonCode & error codes (i18n wire protocol)", () => {
  it("isValidHostMessage validates optional JOIN_ACK and KICKED reasonCode strictly", () => {
    // Valid JOIN_ACK with and without reasonCode
    expect(
      isValidHostMessage({
        type: "JOIN_ACK",
        playerId: "p_1",
        accepted: false,
        reason: "Room is locked",
        reasonCode: "ROOM_LOCKED",
        canSpectate: true,
      }),
    ).toBe(true);
    expect(
      isValidHostMessage({
        type: "JOIN_ACK",
        playerId: "p_1",
        accepted: false,
        reason: "Legacy host message without reasonCode",
      }),
    ).toBe(true);
    expect(
      isValidHostMessage({
        type: "JOIN_ACK",
        playerId: "p_1",
        accepted: false,
        reasonCode: "FUTURE_REASON_CODE_V2",
      }),
    ).toBe(true);

    // Valid KICKED with and without reasonCode
    expect(
      isValidHostMessage({
        type: "KICKED",
        playerId: "p_1",
        reason: "Removed by host",
        reasonCode: "HOST_KICKED",
      }),
    ).toBe(true);
    expect(isValidHostMessage({ type: "KICKED", playerId: "p_1", reason: "Legacy kick" })).toBe(
      true,
    );

    // Malformed reasonCode values must be rejected
    const badCodes: unknown[] = [
      "",
      "A",
      "room_locked",
      "ROOM LOCKED",
      "ROOM-LOCKED",
      "123_CODE",
      "__proto__",
      "constructor",
      "<script>alert(1)</script>",
      "A".repeat(65),
      42,
      null,
      {},
    ];
    for (const bad of badCodes) {
      expect(
        isValidHostMessage({
          type: "JOIN_ACK",
          playerId: "p_1",
          accepted: false,
          reasonCode: bad,
        }),
      ).toBe(false);
      expect(
        isValidHostMessage({
          type: "KICKED",
          playerId: "p_1",
          reasonCode: bad,
        }),
      ).toBe(false);
    }
  });

  it("hostTransport emits structured reasonCode on rejections and kickPeer, and clientTransport forwards it", async () => {
    const peerNet = new MockPeerNetwork();
    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (id, nick) => {
          if (id === "p_locked") {
            return {
              accepted: false,
              reasonCode: "ROOM_LOCKED",
              reason: "Room locked",
              canSpectate: true,
            };
          }
          return { accepted: true, assignedNickname: nick };
        },
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
      },
    );

    host.start("WRC01");
    await flushMicrotasks();
    const hostPeer = peerNet.getPeer(peerIdForRoom("WRC01"))!;

    // 1. Callback rejection forwards reasonCode and canSpectate
    const connLocked = new MockDataConnection("peer-locked");
    hostPeer.emit("connection", connLocked);
    connLocked.simulateOpen();
    connLocked.simulateData({ type: "JOIN", playerId: "p_locked", nickname: "Dan" });
    expect(connLocked.sent.at(-1)).toMatchObject({
      type: "JOIN_ACK",
      accepted: false,
      reasonCode: "ROOM_LOCKED",
      canSpectate: true,
    });

    // 2. Invalid rejoin token emits INVALID_REJOIN
    const connRejoin = new MockDataConnection("peer-rejoin");
    hostPeer.emit("connection", connRejoin);
    connRejoin.simulateOpen();
    connRejoin.simulateData({
      type: "REJOIN",
      playerId: "p_unknown",
      nickname: "Dan",
      reconnectToken: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4",
    });
    expect(connRejoin.sent.at(-1)).toMatchObject({
      type: "JOIN_ACK",
      accepted: false,
      reasonCode: "INVALID_REJOIN",
    });

    // 3. kickPeer emits KICKED with HOST_KICKED and client receives (reason, reasonCode)
    const onKicked = vi.fn();
    const client = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked,
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
        localProbeTimeoutMs: 5,
      },
    );
    client.connect("WRC01", "p_victim", "Maya");
    vi.advanceTimersByTime(50);
    await flushMicrotasks();

    host.kickPeer("p_victim", "Removed by host", "HOST_KICKED");
    await flushMicrotasks();
    expect(onKicked).toHaveBeenCalledWith("Removed by host", "HOST_KICKED");

    client.dispose();
    host.dispose();
  });

  it("clientTransport emits typed ClientTransportErrorCode with zero Hebrew strings", async () => {
    const onError = vi.fn();
    const client = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError,
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: new MockPeerNetwork().createPeer,
        broadcastChannelFactory: () => null,
        localProbeTimeoutMs: 5,
      },
    );

    // Invalid room code emits INVALID_ROOM_CODE with zero Hebrew
    client.connect("!!!", "p_1", "Noa");
    expect(onError).toHaveBeenCalledWith("INVALID_ROOM_CODE", expect.any(String));
    expect(String(onError.mock.calls[0]?.[1] ?? "")).not.toMatch(/[\u0590-\u05FF]/);

    client.dispose();

    // Pre-join HTTP 410 ROOM_CLOSED emits typed ROOM_CLOSED with zero Hebrew
    const onClosedError = vi.fn();
    const closedClient = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: onClosedError,
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: new MockPeerNetwork().createPeer,
        broadcastChannelFactory: () => null,
        relayFetch: async () =>
          new Response(JSON.stringify({ ok: false, error: "ROOM_CLOSED" }), {
            status: 410,
            headers: { "Content-Type": "application/json" },
          }),
        localProbeTimeoutMs: 5,
      },
    );
    closedClient.connect("CL410", "p_2", "Maya");
    await vi.advanceTimersByTimeAsync(20);
    await flushMicrotasks();
    expect(onClosedError).toHaveBeenCalledWith("ROOM_CLOSED", expect.any(String));
    expect(String(onClosedError.mock.calls[0]?.[1] ?? "")).not.toMatch(/[\u0590-\u05FF]/);

    closedClient.dispose();
  });
});
