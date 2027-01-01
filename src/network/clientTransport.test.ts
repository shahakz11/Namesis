import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sanitizeRoomForPeer } from "@/engine/room";
import type { PeerStatus, SanitizedRoomState } from "@/types";
import {
  flushMicrotasks,
  MockBroadcastChannelHub,
  MockDataConnection,
  type MockPeer,
  MockPeerNetwork,
  makeTestRoom,
} from "../../tests/helpers/peerTestHarness";
import { createClientTransport } from "./clientTransport";
import { createHostTransport } from "./hostTransport";
import { peerIdForRoom, type TransportDiagnosticEvent } from "./protocol";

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

describe("ClientTransport PeerJS handshake, reconnect backoff & heartbeat", () => {
  it("transitions connecting -> ready -> reconnecting -> ready and handles heartbeat timeout", async () => {
    const peerNet = new MockPeerNetwork();
    const hostStatuses: PeerStatus[] = [];
    const clientStatuses: PeerStatus[] = [];
    const roomSyncs: SanitizedRoomState[] = [];
    const onJoinAck = vi.fn();
    const onHostDisconnected = vi.fn();
    const onKicked = vi.fn();
    const onError = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange: (s) => hostStatuses.push(s),
        onClientJoin: (_id, nick) => ({
          accepted: true,
          assignedNickname: nick || "נועם",
          room: sanitizeRoomForPeer(makeTestRoom({ code: "LIVE1" }), _id),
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
    host.start("LIVE1");
    await flushMicrotasks();

    const client = createClientTransport(
      {
        onStatusChange: (s) => clientStatuses.push(s),
        onRoomSync: (room) => roomSyncs.push(room),
        onJoinAck,
        onKicked,
        onError,
        onHostDisconnected,
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
        reconnectBaseDelayMs: 500,
        maxReconnectAttempts: 3,
        heartbeatIntervalMs: 2000,
        heartbeatTimeoutMs: 1000,
      },
    );

    client.connect("LIVE1", "p_noam", "נועם");
    await flushMicrotasks();

    expect(client.status).toBe("ready");
    expect(clientStatuses).toEqual(["connecting", "ready"]);
    expect(onJoinAck).toHaveBeenCalledTimes(1);

    // Heartbeat PING -> host replies PONG -> stays ready
    vi.advanceTimersByTime(2500);
    await flushMicrotasks();
    expect(client.status).toBe("ready");

    // Simulate connection drop -> client enters reconnecting -> succeeds via REJOIN!
    const hostPeer = peerNet.getPeer(peerIdForRoom("LIVE1"))!;
    hostPeer.connections[0]!.close();
    expect(client.status).toBe("reconnecting");

    vi.advanceTimersByTime(500);
    await flushMicrotasks();
    expect(client.status).toBe("ready");
    expect(onJoinAck).toHaveBeenCalledTimes(2);
    expect(onHostDisconnected).not.toHaveBeenCalled();

    // Now host goes permanently away -> exhaust 3 retries -> offline + onHostDisconnected
    host.dispose();
    // Closing host closes conn -> starts retry 1 (500ms), retry 2 (1000ms), retry 3 (2000ms)
    expect(client.status).toBe("reconnecting");

    vi.advanceTimersByTime(500);
    await flushMicrotasks();
    expect(client.status).toBe("reconnecting");

    vi.advanceTimersByTime(1000);
    await flushMicrotasks();
    expect(client.status).toBe("reconnecting");

    vi.advanceTimersByTime(2000);
    await flushMicrotasks();

    expect(client.status).toBe("offline");
    expect(onHostDisconnected).toHaveBeenCalledTimes(1);

    client.dispose();
  });

  it("detects dead silent mobile socket via heartbeat timeout and triggers reconnect", async () => {
    const peerNet = new MockPeerNetwork();
    const silentHostPeer = peerNet.createPeer(peerIdForRoom("DEAD1"));
    await flushMicrotasks();

    // Custom silent host that accepts JOIN once, then drops all PINGS
    silentHostPeer.on("connection", (conn: unknown) => {
      const dc = conn as MockDataConnection;
      dc.on("data", (raw: unknown) => {
        const msg = raw as { type?: string; playerId?: string };
        if (msg.type === "JOIN") {
          dc.send({ type: "JOIN_ACK", playerId: msg.playerId, accepted: true });
        }
        // Intentionally ignore PING!
      });
    });

    const statuses: PeerStatus[] = [];
    const client = createClientTransport(
      {
        onStatusChange: (s) => statuses.push(s),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
        heartbeatIntervalMs: 1000,
        heartbeatTimeoutMs: 500,
        reconnectBaseDelayMs: 500,
        maxReconnectAttempts: 1,
      },
    );

    client.connect("DEAD1", "p_mobile", "דנה");
    await flushMicrotasks();
    expect(client.status).toBe("ready");

    // Advance past heartbeat interval (1000ms) + pong deadline (500ms)
    vi.advanceTimersByTime(1500);
    expect(client.status).toBe("reconnecting");

    client.dispose();
  });

  it("rejects stale out-of-order SYNC_ROOM packets and handles KICKED without reconnecting", async () => {
    const peerNet = new MockPeerNetwork();
    const receivedVersions: number[] = [];
    const onKicked = vi.fn();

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
        kickCloseDelayMs: 20,
      },
    );
    host.start("VER01");
    await flushMicrotasks();

    const client = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: (room) => receivedVersions.push(room.version),
        onJoinAck: vi.fn(),
        onKicked,
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
      },
    );

    client.connect("VER01", "p_alice", "אליס");
    await flushMicrotasks();

    const now = Date.now();
    host.broadcast(
      makeTestRoom({ code: "VER01", version: 5, updatedAt: now + 5000 }),
      sanitizeRoomForPeer,
    );
    // Duplicate equal-version packet should be dropped
    host.broadcast(
      makeTestRoom({ code: "VER01", version: 5, updatedAt: now + 5000 }),
      sanitizeRoomForPeer,
    );
    // Stale older packet should be ignored
    host.broadcast(
      makeTestRoom({ code: "VER01", version: 3, updatedAt: now + 1000 }),
      sanitizeRoomForPeer,
    );
    host.broadcast(
      makeTestRoom({ code: "VER01", version: 6, updatedAt: now + 6000 }),
      sanitizeRoomForPeer,
    );

    expect(receivedVersions).toEqual([5, 6]);

    // Kick client -> client gets onKicked and never enters reconnecting
    host.kickPeer("p_alice", "ביי");
    vi.advanceTimersByTime(2000);
    expect(onKicked).toHaveBeenCalledWith("ביי");
    expect(client.status).toBe("offline");

    client.dispose();
    host.dispose();
  });
});

describe("ClientTransport PeerJS reliability, signaling disconnect & reconnectState", () => {
  it("notifies host via tab_closed on local client dispose() and stops all client timers", () => {
    const hub = new MockBroadcastChannelHub();
    const peerNet = new MockPeerNetwork();
    const onPeerDisconnected = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected,
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: hub.create,
      },
    );
    host.start("TAB99");

    const onStatusChange = vi.fn();
    const client = createClientTransport(
      {
        onStatusChange,
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: hub.create,
        heartbeatIntervalMs: 1000,
      },
    );

    client.connect("TAB99", "p_tab", "דני");
    expect(client.isLocalTab).toBe(true);
    expect(client.status).toBe("ready");

    client.dispose();
    expect(client.status).toBe("idle");
    expect(onPeerDisconnected).toHaveBeenCalledWith("p_tab");

    const callsAfterDispose = onStatusChange.mock.calls.length;
    vi.advanceTimersByTime(30_000);
    expect(onStatusChange.mock.calls.length).toBe(callsAfterDispose);

    host.dispose();
  });

  it("connects with JSON serialization and retries peer-unavailable while host finishes registering", async () => {
    const peerNet = new MockPeerNetwork();
    const onJoinAck = vi.fn();
    const onError = vi.fn();

    const client = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck,
        onKicked: vi.fn(),
        onError,
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
        maxPeerUnavailableRetries: 2,
        peerUnavailableRetryDelayMs: 300,
      },
    );

    // Client tries to join BEFORE host peer is registered -> gets peer-unavailable
    client.connect("LATE1", "p_early", "תמר");
    await flushMicrotasks();

    // Must have requested JSON serialization and NOT failed yet (scheduled retry)
    const firstClientPeer = peerNet.createdPeers[0]!;
    expect(firstClientPeer.lastConnectOptions).toEqual({
      reliable: true,
      serialization: "json",
    });
    expect(onError).not.toHaveBeenCalled();
    expect(client.status).toBe("connecting");

    // Host comes online before the retry fires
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
    host.start("LATE1");
    await flushMicrotasks();

    // Advance timer to trigger retry -> succeeds!
    vi.advanceTimersByTime(300);
    await flushMicrotasks();

    expect(client.status).toBe("ready");
    expect(onJoinAck).toHaveBeenCalledWith(
      expect.objectContaining({ type: "JOIN_ACK", playerId: "p_early", accepted: true }),
    );
    expect(onError).not.toHaveBeenCalled();

    client.dispose();
    host.dispose();
  });

  it("keeps active WebRTC DataChannel alive when client signaling server disconnects", async () => {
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
    host.start("SIG01");
    await flushMicrotasks();

    const statuses: PeerStatus[] = [];
    const onHostDisconnected = vi.fn();
    const client = createClientTransport(
      {
        onStatusChange: (s) => statuses.push(s),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected,
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
      },
    );

    client.connect("SIG01", "p_live", "עומר");
    await flushMicrotasks();
    expect(client.status).toBe("ready");

    // Simulate PeerJS signaling server WebSocket idle disconnect (~60s) while P2P DataChannel stays open
    const clientPeer = peerNet.createdPeers.find((p) => p.id.startsWith("client-peer-"))!;
    clientPeer.emit("disconnected");
    await flushMicrotasks();

    // Client MUST stay ready and NOT kill the healthy P2P connection
    expect(client.status).toBe("ready");
    expect(onHostDisconnected).not.toHaveBeenCalled();
    expect(await client.submitGuess(1, "עמית")).toBe(true);

    client.dispose();
    host.dispose();
  });

  it("tracks PeerJS reconnectState attempts and recovers cleanly via manual reconnect()", async () => {
    const peerNet = new MockPeerNetwork();
    const reconnectHistory: Array<{
      state: string;
      attempt: number;
      maxAttempts: number;
      reason: string | null;
    }> = [];
    const onHostDisconnected = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({
          accepted: true,
          assignedNickname: nick || "נועם",
          room: sanitizeRoomForPeer(makeTestRoom({ code: "MAN99" }), _id),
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

    host.start("MAN99");
    await flushMicrotasks();

    let blockClientNetwork = false;
    const clientPeerFactory = (id?: string) => {
      if (blockClientNetwork) {
        throw new Error("Simulated client offline");
      }
      return peerNet.createPeer(id);
    };

    const client = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onReconnectStateChange: (s) => reconnectHistory.push({ ...s }),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected,
      },
      {
        peerFactory: clientPeerFactory,
        broadcastChannelFactory: () => null,
        reconnectBaseDelayMs: 250,
        maxReconnectAttempts: 2,
      },
    );

    client.connect("MAN99", "p_noam", "נועם");
    await flushMicrotasks();
    expect(client.status).toBe("ready");

    // Simulate client network drop -> exhaust 2 automatic retries -> offline
    blockClientNetwork = true;
    const hostPeer = peerNet.getPeer(peerIdForRoom("MAN99"))!;
    hostPeer.connections[0]!.close();
    expect(client.reconnectState).toEqual({
      state: "reconnecting",
      attempt: 1,
      maxAttempts: 2,
      reason: null,
    });

    vi.advanceTimersByTime(250);
    await flushMicrotasks();
    expect(client.reconnectState).toEqual({
      state: "reconnecting",
      attempt: 2,
      maxAttempts: 2,
      reason: null,
    });

    vi.advanceTimersByTime(500);
    await flushMicrotasks();
    expect(client.status).toBe("offline");
    expect(client.reconnectState).toEqual({
      state: "offline",
      attempt: 2,
      maxAttempts: 2,
      reason: "connection_lost",
    });
    expect(onHostDisconnected).toHaveBeenCalledTimes(1);
    expect(await client.submitGuess(1, "אחיתופל")).toBe(false);

    // Client network returns -> manual reconnect() resets counters and rejoins cleanly
    blockClientNetwork = false;
    expect(client.reconnect()).toBe(true);
    expect(client.status).toBe("reconnecting");
    expect(client.reconnectState).toEqual({
      state: "reconnecting",
      attempt: 1,
      maxAttempts: 2,
      reason: null,
    });

    await flushMicrotasks();
    expect(client.status).toBe("ready");
    expect(client.reconnectState).toEqual({
      state: "idle",
      attempt: 0,
      maxAttempts: 2,
      reason: null,
    });
    expect(await client.submitGuess(1, "אחיתופל")).toBe(true);
    expect(
      reconnectHistory.some((s) => s.state === "offline" && s.reason === "connection_lost"),
    ).toBe(true);

    client.dispose();
    host.dispose();
  });
});

describe("Heartbeat timeout & open DataChannel send error diagnostics", () => {
  it("preserves HEARTBEAT_TIMEOUT on pongDeadlineTimer disconnects and HEARTBEAT_SEND_FAILED on failed PING send", async () => {
    vi.useFakeTimers();
    try {
      const peerNet = new MockPeerNetwork();
      const clientEvents: TransportDiagnosticEvent[] = [];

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
          relayFetch: null,
        },
      );

      host.start("HB001");
      await flushMicrotasks();

      // maxReconnectAttempts: 0 -> pongDeadlineTimer transitions straight to offline with heartbeat_timeout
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
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
          relayFetch: null,
          heartbeatIntervalMs: 500,
          heartbeatTimeoutMs: 300,
          maxReconnectAttempts: 0,
          onDiagnostic: (ev) => clientEvents.push(ev),
        },
      );

      client.connect("HB001", "p_hb", "Alice");
      await flushMicrotasks();
      expect(client.status).toBe("ready");

      // Block host from replying PONG so pongDeadlineTimer expires
      const hostPeer = peerNet.getPeer(peerIdForRoom("HB001"))!;
      for (const conn of hostPeer.connections) {
        conn.send = vi.fn();
      }

      // Advance past heartbeatIntervalMs (500) + heartbeatTimeoutMs (300)
      await vi.advanceTimersByTimeAsync(900);
      await flushMicrotasks();

      expect(clientEvents).toContainEqual(
        expect.objectContaining({
          kind: "offline",
          role: "client",
          mode: "peer",
          reason: "heartbeat_timeout",
          errorCode: "HEARTBEAT_TIMEOUT",
        }),
      );

      client.dispose();

      // Now test HEARTBEAT_SEND_FAILED when PING send throws on an open connection
      const sendFailEvents: TransportDiagnosticEvent[] = [];
      let client2Peer: MockPeer | null = null;
      const client2 = createClientTransport(
        {
          onStatusChange: vi.fn(),
          onRoomSync: vi.fn(),
          onJoinAck: vi.fn(),
          onKicked: vi.fn(),
          onError: vi.fn(),
          onHostDisconnected: vi.fn(),
        },
        {
          peerFactory: (id) => {
            const peer = peerNet.createPeer(id);
            client2Peer = peer;
            return peer;
          },
          broadcastChannelFactory: () => null,
          relayFetch: null,
          heartbeatIntervalMs: 500,
          heartbeatTimeoutMs: 300,
          maxReconnectAttempts: 1,
          onDiagnostic: (ev) => sendFailEvents.push(ev),
        },
      );

      client2.connect("HB001", "p_hb2", "Bob");
      await flushMicrotasks();
      expect(client2.status).toBe("ready");

      // Make the client's active DataConnection throw on send
      const activeClientConn = (client2Peer as MockPeer | null)?.connections.find((c) => c.open);
      expect(activeClientConn).toBeDefined();
      if (activeClientConn) {
        activeClientConn.send = () => {
          throw new Error("DataChannel send failed");
        };
      }

      await vi.advanceTimersByTimeAsync(550);
      await flushMicrotasks();

      expect(sendFailEvents).toContainEqual(
        expect.objectContaining({
          kind: "peer_error",
          role: "client",
          mode: "peer",
          source: "connection",
          peerErrorType: "HEARTBEAT_SEND_FAILED",
        }),
      );

      client2.dispose();
      host.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("emits peer_error when conn.send throws on an open DataChannel in safeSend and flushPendingPeerMessages, while staying silent on closed sockets", async () => {
    const peerNet = new MockPeerNetwork();
    const hostEvents: TransportDiagnosticEvent[] = [];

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
        relayFetch: null,
        onDiagnostic: (ev) => hostEvents.push(ev),
      },
    );

    host.start("DC001");
    await flushMicrotasks();

    const hostPeer = peerNet.getPeer(peerIdForRoom("DC001"))!;

    // 1. flushPendingPeerMessages: data arrives before conn.open flips true, then open throws while conn.open === true
    const pendingConn = new MockDataConnection("remote-pending");
    pendingConn.open = false;
    hostPeer.emit("connection", pendingConn);
    pendingConn.emit("data", { type: "JOIN", playerId: "p_pend", nickname: "Pending" });
    await flushMicrotasks();

    pendingConn.send = () => {
      throw new TypeError("DataChannel buffer full");
    };
    pendingConn.open = true;
    pendingConn.emit("open");
    await flushMicrotasks();

    expect(hostEvents).toContainEqual(
      expect.objectContaining({
        kind: "peer_error",
        role: "host",
        mode: "peer",
        source: "connection",
        peerErrorType: "TypeError",
      }),
    );
    pendingConn.close();

    // 2. safeSend: open conn throws -> emits peer_error
    hostEvents.length = 0;
    const openConn = new MockDataConnection("remote-open");
    openConn.open = true;
    hostPeer.emit("connection", openConn);
    openConn.emit("data", { type: "JOIN", playerId: "p_open", nickname: "Open" });
    await flushMicrotasks();

    openConn.send = () => {
      throw new RangeError("Packet too large");
    };
    host.broadcastReaction?.({
      playerId: "p_open",
      nickname: "Open",
      avatarEmoji: "🦊",
      avatarColor: "indigo",
      emoji: "🔥",
      sentAt: Date.now(),
    });
    await flushMicrotasks();

    expect(hostEvents).toContainEqual(
      expect.objectContaining({
        kind: "peer_error",
        role: "host",
        mode: "peer",
        source: "connection",
        peerErrorType: "RangeError",
      }),
    );

    // 3. Closed socket: conn.send sets open=false before throwing -> stays silent
    hostEvents.length = 0;
    openConn.send = () => {
      openConn.open = false;
      throw new Error("Socket closed mid-send");
    };
    host.broadcastReaction?.({
      playerId: "p_open",
      nickname: "Open",
      avatarEmoji: "🦊",
      avatarColor: "indigo",
      emoji: "🔥",
      sentAt: Date.now(),
    });
    await flushMicrotasks();

    expect(hostEvents.filter((e) => e.kind === "peer_error")).toHaveLength(0);

    host.dispose();
  });
});
