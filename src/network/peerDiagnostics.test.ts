import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sanitizeRoomForPeer } from "@/engine/room";
import { type DiagnosticRecord, registerDiagnosticSink } from "@/telemetry/diagnostics";
import { createTransportDiagnosticBridge } from "@/telemetry/transportDiagnostics";
import type { PeerStatus } from "@/types";
import {
  flushMicrotasks,
  MockDataConnection,
  MockPeer,
  MockPeerNetwork,
  makeTestRoom,
} from "../../tests/helpers/peerTestHarness";
import { createClientTransport } from "./clientTransport";
import { createHostTransport } from "./hostTransport";
import { type PeerLike, peerIdForRoom, type TransportDiagnosticEvent } from "./protocol";
import { createTransportDiagnosticBus } from "./transportHelpers";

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

describe("Transport diagnostic bus & PeerJS telemetry", () => {
  it("evicts oldest events at capacity, returns frozen snapshots, isolates throwing sinks, and clears on clear()", () => {
    const forwarded: TransportDiagnosticEvent[] = [];
    let shouldThrow = false;
    const bus = createTransportDiagnosticBus((ev) => {
      if (shouldThrow) {
        throw new Error("sink boom");
      }
      forwarded.push(ev);
    }, 3);

    for (let i = 1; i <= 5; i += 1) {
      shouldThrow = i === 4;
      bus.emit({
        ts: 1000 + i,
        role: "client",
        mode: "peer",
        hasRoomCode: true,
        roomIdHash: "r_deadbeef12345678",
        kind: "heartbeat_rtt",
        rttMs: i * 10,
      });
    }

    const snap = bus.snapshot();
    expect(snap).toHaveLength(3);
    expect(Object.isFrozen(snap)).toBe(true);
    expect(Object.isFrozen(snap[0])).toBe(true);
    expect(snap.map((e) => (e.kind === "heartbeat_rtt" ? e.rttMs : -1))).toEqual([30, 40, 50]);
    // Event 4 threw in the sink, so forwarded received 1,2,3,5 without crashing emit
    expect(forwarded).toHaveLength(4);

    bus.clear();
    expect(bus.snapshot()).toHaveLength(0);
  });

  it("client captures conn.on('error'), peer-unavailable retries, connect timeouts, heartbeat RTT, reconnect backoff, and offline without leaking secrets", async () => {
    const peerNet = new MockPeerNetwork();
    const room = makeTestRoom({ code: "PRV99" });
    const sinkEvents: TransportDiagnosticEvent[] = [];

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (playerId, nickname) => ({
          accepted: true,
          assignedNickname: nickname,
          room: sanitizeRoomForPeer(room, playerId),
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
    host.start("PRV99");
    await flushMicrotasks();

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
        localProbeTimeoutMs: 5,
        heartbeatIntervalMs: 100,
        heartbeatTimeoutMs: 500,
        maxReconnectAttempts: 2,
        reconnectBaseDelayMs: 50,
        onDiagnostic: (ev) => {
          sinkEvents.push(ev);
        },
      },
    );

    const secretNickname = "SecretNick42";
    client.connect("PRV99", "p_secret", secretNickname);
    vi.advanceTimersByTime(20);
    await flushMicrotasks();
    expect(client.status).toBe("ready");

    // 1. Trigger heartbeat PING/PONG to record heartbeat_rtt
    vi.advanceTimersByTime(110);
    await flushMicrotasks();
    expect(client.getDiagnostics?.().some((e) => e.kind === "heartbeat_rtt")).toBe(true);

    // 2. Trigger conn.on("error") with a PeerErrorLike containing sensitive room code in message
    const clientPeers = peerNet.createdPeers.filter((p) => p.id !== peerIdForRoom("PRV99"));
    const activeClientConn = clientPeers.at(-1)?.connections.at(-1);
    expect(activeClientConn).toBeDefined();
    activeClientConn!.simulateError({
      type: "webrtc",
      message: "Failed connecting to namesis-PRV99 for SecretNick42",
    });
    await flushMicrotasks();

    const afterConnErr = client.getDiagnostics?.() ?? [];
    expect(afterConnErr).toContainEqual(
      expect.objectContaining({
        kind: "peer_error",
        role: "client",
        mode: "peer",
        source: "connection",
        peerErrorType: "webrtc",
      }),
    );
    expect(afterConnErr).toContainEqual(
      expect.objectContaining({
        kind: "reconnect_attempt",
        role: "client",
        mode: "peer",
        attempt: 1,
        maxAttempts: 2,
        delayMs: 50,
      }),
    );

    // Exhaust remaining reconnect attempts by failing subsequent peers
    host.dispose();
    vi.advanceTimersByTime(60);
    await flushMicrotasks();
    // peer-unavailable after hasJoinedOnce triggers reconnect attempt 2
    vi.advanceTimersByTime(120);
    await flushMicrotasks();
    // Attempt 2 fails -> terminal offline
    vi.advanceTimersByTime(200);
    await flushMicrotasks();

    const finalClientEvents = client.getDiagnostics?.() ?? [];
    expect(finalClientEvents).toContainEqual(
      expect.objectContaining({
        kind: "offline",
        role: "client",
        mode: "peer",
        reason: "connection_lost",
        reconnectCount: 2,
      }),
    );
    expect(sinkEvents.length).toBeGreaterThanOrEqual(finalClientEvents.length);

    // Privacy guarantee: no raw room code, reconnect token, or player nickname anywhere
    const serialized = JSON.stringify(finalClientEvents);
    expect(serialized).not.toContain("PRV99");
    expect(serialized).not.toContain(secretNickname);
    for (const token of Object.values(host.playerReconnectTokens)) {
      expect(serialized).not.toContain(token);
    }

    // dispose() clears the ring buffer
    client.dispose();
    expect(client.getDiagnostics?.()).toEqual([]);

    // 3. peer-unavailable retries & connect_timeout on a fresh client
    const retryPeerNet = new MockPeerNetwork();
    const retryClient = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: retryPeerNet.createPeer,
        broadcastChannelFactory: () => null,
        localProbeTimeoutMs: 5,
        maxPeerUnavailableRetries: 2,
        peerUnavailableRetryDelayMs: 40,
        connectTimeoutMs: 500,
      },
    );
    retryClient.connect("MISS1", "p_retry", "NoaSecret");
    vi.advanceTimersByTime(20);
    await flushMicrotasks();
    vi.advanceTimersByTime(50);
    await flushMicrotasks();

    const retryEvents = retryClient.getDiagnostics?.() ?? [];
    expect(retryEvents).toContainEqual(
      expect.objectContaining({
        kind: "peer_unavailable_retry",
        role: "client",
        mode: "peer",
        attempt: 1,
        maxAttempts: 2,
        delayMs: 40,
        peerErrorType: "peer-unavailable",
      }),
    );
    expect(JSON.stringify(retryEvents)).not.toContain("MISS1");
    expect(JSON.stringify(retryEvents)).not.toContain("NoaSecret");
    retryClient.dispose();

    // 4. connect_timeout -> offline
    const silentPeer: PeerLike = {
      id: "silent-peer",
      connect: () => {
        throw new Error("should not connect");
      },
      destroy: vi.fn(),
      on: vi.fn(),
    };
    const timeoutClient = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: () => silentPeer,
        broadcastChannelFactory: () => null,
        localProbeTimeoutMs: 5,
        connectTimeoutMs: 120,
      },
    );
    timeoutClient.connect("TIME1", "p_to", "TimeoutNick");
    vi.advanceTimersByTime(150);
    await flushMicrotasks();

    const timeoutEvents = timeoutClient.getDiagnostics?.() ?? [];
    expect(timeoutEvents).toContainEqual(
      expect.objectContaining({
        kind: "connect_timeout",
        role: "client",
        mode: "peer",
        timeoutMs: 120,
      }),
    );
    expect(timeoutEvents).toContainEqual(
      expect.objectContaining({
        kind: "offline",
        role: "client",
        mode: "peer",
        reason: "connect_timeout",
      }),
    );
    expect(JSON.stringify(timeoutEvents)).not.toContain("TIME1");
    expect(JSON.stringify(timeoutEvents)).not.toContain("TimeoutNick");
    timeoutClient.dispose();
  });

  it("host captures conn.on('error'), unavailable-id rotation, and terminal offline transitions", async () => {
    const peerNet = new MockPeerNetwork();
    const codes = ["ROT02", "ROT03"];
    const room = makeTestRoom({ code: "ROT01" });
    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (playerId, nickname) => ({
          accepted: true,
          assignedNickname: nickname,
          room: sanitizeRoomForPeer(room, playerId),
        }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
        generateRoomCode: () => codes.shift() ?? "ROT99",
        maxHostReconnectAttempts: 1,
        hostReconnectBaseDelayMs: 20,
        onDiagnostic: () => {
          // Verify throwing sink does not break host lifecycle
          throw new Error("host sink error");
        },
      },
    );

    host.start("ROT01");
    await flushMicrotasks();

    // 1. unavailable-id triggers room_rotation
    const firstPeer = peerNet.getPeer(peerIdForRoom("ROT01"))!;
    firstPeer.emit("error", { type: "unavailable-id", message: "ID namesis-ROT01 is taken" });
    await flushMicrotasks();
    expect(host.roomCode).toBe("ROT02");

    // 2. conn.on("error") on host captures PeerErrorLike.type
    const rotatedPeer = peerNet.getPeer(peerIdForRoom("ROT02"))!;
    const hostConn = new MockDataConnection("remote-client");
    rotatedPeer.emit("connection", hostConn);
    hostConn.simulateError({ type: "network", message: "drop on ROT02" });
    await flushMicrotasks();

    // 3. peer.on("error") with OFFLINE_PEER_ERRORS emits peer_error + offline
    rotatedPeer.emit("error", { type: "server-error", message: "signaling down" });
    await flushMicrotasks();

    // 4. peer.on("close") emits offline
    rotatedPeer.emit("close");
    await flushMicrotasks();

    const events = host.getDiagnostics?.() ?? [];
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "room_rotation",
        role: "host",
        mode: "peer",
        reason: "unavailable-id",
        attempt: 1,
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "peer_error",
        role: "host",
        mode: "peer",
        source: "connection",
        peerErrorType: "network",
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "offline",
        role: "host",
        mode: "peer",
        reason: "peer_error",
        peerErrorType: "server-error",
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "offline",
        role: "host",
        mode: "peer",
        reason: "peer_closed",
      }),
    );

    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("ROT01");
    expect(serialized).not.toContain("ROT02");

    host.dispose();
    expect(host.getDiagnostics?.()).toEqual([]);
  });

  it("reports bridged host transport_error diagnostic on async peerFactory rejection and respects disposed guard", async () => {
    const records: DiagnosticRecord[] = [];
    const unsubscribe = registerDiagnosticSink((record) => {
      records.push(record);
    });
    const bridge = createTransportDiagnosticBridge({
      throttleWindowMs: 0,
      attachLifecycleListeners: false,
    });

    try {
      // Active host: reports diagnostic through bridge with roomIdHash and transitions to offline
      const activeStatuses: PeerStatus[] = [];
      const activeHost = createHostTransport(
        {
          onPeerStatusChange: (status) => activeStatuses.push(status),
          onClientJoin: () => ({ accepted: false, reason: "test" }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: () => Promise.reject(new TypeError("Failed to fetch peer chunk")),
          broadcastChannelFactory: () => null,
          onDiagnostic: bridge.onDiagnostic,
        },
      );
      activeHost.start("ASYN1");
      await flushMicrotasks();

      expect(records).toContainEqual(
        expect.objectContaining({
          scope: "network.transport.host",
          metadata: expect.objectContaining({
            failureStage: "peer_init",
            transportMode: "peer",
            errorKind: "network",
            roomIdHash: expect.stringMatching(/^r_[0-9a-f]{16}$/),
          }),
        }),
      );
      expect(activeStatuses).toContain("offline");
      activeHost.dispose();

      // Stale/disposed host: disposed guard suppresses post-dispose status mutations and diagnostics
      records.length = 0;
      let rejectStalePeer!: (err: Error) => void;
      const staleStatuses: PeerStatus[] = [];
      const staleHost = createHostTransport(
        {
          onPeerStatusChange: (status) => staleStatuses.push(status),
          onClientJoin: () => ({ accepted: false, reason: "test" }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: () =>
            new Promise<PeerLike>((_, reject) => {
              rejectStalePeer = reject;
            }),
          broadcastChannelFactory: () => null,
          onDiagnostic: bridge.onDiagnostic,
        },
      );
      staleHost.start("ASYN2");
      const statusCountBeforeDispose = staleStatuses.length;
      staleHost.dispose();
      rejectStalePeer(new Error("Request timeout while loading peer"));
      await flushMicrotasks();

      expect(records).toHaveLength(0);
      expect(staleStatuses.slice(statusCountBeforeDispose)).not.toContain("offline");
    } finally {
      bridge.dispose();
      unsubscribe();
    }
  });

  it("reports bridged client transport_error diagnostic on async peerFactory rejection and respects disposed guard", async () => {
    const records: DiagnosticRecord[] = [];
    const unsubscribe = registerDiagnosticSink((record) => {
      records.push(record);
    });
    const bridge = createTransportDiagnosticBridge({
      throttleWindowMs: 0,
      attachLifecycleListeners: false,
    });

    try {
      // Active client: reports diagnostic through bridge with roomIdHash and transitions through disconnect recovery
      const activeStatuses: PeerStatus[] = [];
      const activeClient = createClientTransport(
        {
          onStatusChange: (status) => activeStatuses.push(status),
          onRoomSync: vi.fn(),
          onJoinAck: vi.fn(),
          onKicked: vi.fn(),
          onError: vi.fn(),
          onHostDisconnected: vi.fn(),
        },
        {
          peerFactory: () => Promise.reject(new TypeError("Failed to fetch peer chunk")),
          broadcastChannelFactory: () => null,
          onDiagnostic: bridge.onDiagnostic,
        },
      );
      activeClient.connect("CLNT1", "p_test_1", "Tester");
      await flushMicrotasks();

      expect(records).toContainEqual(
        expect.objectContaining({
          scope: "network.transport.client",
          metadata: expect.objectContaining({
            failureStage: "peer_init",
            transportMode: "peer",
            errorKind: "network",
            roomIdHash: expect.stringMatching(/^r_[0-9a-f]{16}$/),
          }),
        }),
      );
      expect(activeStatuses.some((s) => s === "reconnecting" || s === "offline")).toBe(true);
      activeClient.dispose();

      // Stale/disposed client: disposed guard suppresses post-dispose status changes and diagnostics
      records.length = 0;
      let rejectStalePeer!: (err: Error) => void;
      const staleStatuses: PeerStatus[] = [];
      const staleClient = createClientTransport(
        {
          onStatusChange: (status) => staleStatuses.push(status),
          onRoomSync: vi.fn(),
          onJoinAck: vi.fn(),
          onKicked: vi.fn(),
          onError: vi.fn(),
          onHostDisconnected: vi.fn(),
        },
        {
          peerFactory: () =>
            new Promise<PeerLike>((_, reject) => {
              rejectStalePeer = reject;
            }),
          broadcastChannelFactory: () => null,
          onDiagnostic: bridge.onDiagnostic,
        },
      );
      staleClient.connect("CLNT2", "p_test_2", "Tester");
      staleClient.dispose();
      const statusCountAfterDispose = staleStatuses.length;
      rejectStalePeer(new Error("Request timeout while loading peer"));
      await flushMicrotasks();

      expect(records).toHaveLength(0);
      expect(staleStatuses).toHaveLength(statusCountAfterDispose);
    } finally {
      bridge.dispose();
      unsubscribe();
    }
  });
});

describe("WebRTC ICE state and signaling diagnostics", () => {
  it("emits ICE state snapshots on connect_timeout, HEARTBEAT_TIMEOUT, peer_error, and offline when peerConnection is present", async () => {
    vi.useFakeTimers();
    try {
      const peerNet = new MockPeerNetwork();
      // 1. connect_timeout + offline with ICE snapshot
      const timeoutEvents: TransportDiagnosticEvent[] = [];
      let timeoutConn: MockDataConnection | null = null;
      const timeoutPeer = new MockPeer("client-ice-timeout", peerNet);
      timeoutPeer.connect = (remoteId: string) => {
        const conn = new MockDataConnection(remoteId);
        conn.open = false;
        conn.peerConnection = {
          iceConnectionState: "checking",
          iceGatheringState: "gathering",
          connectionState: "connecting",
          signalingState: "have-local-offer",
        };
        timeoutConn = conn;
        return conn;
      };

      const timeoutClient = createClientTransport(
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
            queueMicrotask(() => timeoutPeer.emit("open", timeoutPeer.id));
            return timeoutPeer;
          },
          broadcastChannelFactory: () => null,
          relayFetch: null,
          connectTimeoutMs: 500,
          onDiagnostic: (ev) => timeoutEvents.push(ev),
        },
      );

      timeoutClient.connect("ICE01", "p_ice1", "Alice");
      await flushMicrotasks();
      expect(timeoutConn).not.toBeNull();

      vi.advanceTimersByTime(500);

      expect(timeoutEvents).toContainEqual(
        expect.objectContaining({
          kind: "connect_timeout",
          mode: "peer",
          iceConnectionState: "checking",
          iceGatheringState: "gathering",
          connectionState: "connecting",
          signalingState: "have-local-offer",
        }),
      );
      expect(timeoutEvents).toContainEqual(
        expect.objectContaining({
          kind: "offline",
          mode: "peer",
          reason: "connect_timeout",
          iceConnectionState: "checking",
          iceGatheringState: "gathering",
          connectionState: "connecting",
          signalingState: "have-local-offer",
        }),
      );
      timeoutClient.dispose();

      // 2. HEARTBEAT_TIMEOUT (peer_error) + conn error (peer_error) with ICE snapshot
      const hbEvents: TransportDiagnosticEvent[] = [];
      let hbConn: MockDataConnection | null = null;
      const hbPeer = new MockPeer("client-ice-hb", peerNet);
      hbPeer.connect = (remoteId: string) => {
        const conn = new MockDataConnection(remoteId);
        conn.open = true;
        conn.peerConnection = {
          iceConnectionState: "disconnected",
          iceGatheringState: "complete",
          connectionState: "disconnected",
          signalingState: "stable",
        };
        hbConn = conn;
        return conn;
      };

      const hbClient = createClientTransport(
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
            queueMicrotask(() => hbPeer.emit("open", hbPeer.id));
            return hbPeer;
          },
          broadcastChannelFactory: () => null,
          relayFetch: null,
          heartbeatIntervalMs: 100,
          heartbeatTimeoutMs: 200,
          maxReconnectAttempts: 2,
          onDiagnostic: (ev) => hbEvents.push(ev),
        },
      );

      hbClient.connect("ICE02", "p_ice2", "Bob");
      await flushMicrotasks();
      hbConn!.emit("data", {
        type: "JOIN_ACK",
        playerId: "p_ice2",
        accepted: true,
        assignedNickname: "Bob",
      });
      await flushMicrotasks();

      // Trigger HEARTBEAT_TIMEOUT
      vi.advanceTimersByTime(350);

      expect(hbEvents).toContainEqual(
        expect.objectContaining({
          kind: "peer_error",
          mode: "peer",
          source: "connection",
          peerErrorType: "HEARTBEAT_TIMEOUT",
          iceConnectionState: "disconnected",
          iceGatheringState: "complete",
          connectionState: "disconnected",
          signalingState: "stable",
        }),
      );
      hbClient.dispose();

      // 3. conn.on("error") emits peer_error with ICE snapshot
      const errEvents: TransportDiagnosticEvent[] = [];
      let errConn: MockDataConnection | null = null;
      const errPeer = new MockPeer("client-ice-err", peerNet);
      errPeer.connect = (remoteId: string) => {
        const conn = new MockDataConnection(remoteId);
        conn.open = true;
        conn.peerConnection = {
          iceConnectionState: "failed",
          iceGatheringState: "complete",
          connectionState: "failed",
          signalingState: "stable",
        };
        errConn = conn;
        return conn;
      };

      const errClient = createClientTransport(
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
            queueMicrotask(() => errPeer.emit("open", errPeer.id));
            return errPeer;
          },
          broadcastChannelFactory: () => null,
          relayFetch: null,
          onDiagnostic: (ev) => errEvents.push(ev),
        },
      );

      errClient.connect("ICE03", "p_ice3", "Dana");
      await flushMicrotasks();
      errConn!.emit("error", { type: "network", message: "ICE failed" });

      expect(errEvents).toContainEqual(
        expect.objectContaining({
          kind: "peer_error",
          mode: "peer",
          source: "connection",
          peerErrorType: "network",
          iceConnectionState: "failed",
          iceGatheringState: "complete",
          connectionState: "failed",
          signalingState: "stable",
        }),
      );
      errClient.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("emits signaling_disconnected on client and host peer.on('disconnected') including when data channel is open or relayActive is true", async () => {
    const peerNet = new MockPeerNetwork();
    // 1. Client: keeps live P2P DataChannel open and emits signaling_disconnected
    const clientEvents: TransportDiagnosticEvent[] = [];
    let clientConn: MockDataConnection | null = null;
    const clientPeer = new MockPeer("client-sig", peerNet);
    clientPeer.connect = (remoteId: string) => {
      const conn = new MockDataConnection(remoteId);
      conn.open = true;
      conn.peerConnection = {
        iceConnectionState: "connected",
        iceGatheringState: "complete",
        connectionState: "connected",
        signalingState: "stable",
      };
      clientConn = conn;
      return conn;
    };

    const clientStatuses: PeerStatus[] = [];
    const client = createClientTransport(
      {
        onStatusChange: (s) => clientStatuses.push(s),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          queueMicrotask(() => clientPeer.emit("open", clientPeer.id));
          return clientPeer;
        },
        broadcastChannelFactory: () => null,
        relayFetch: null,
        onDiagnostic: (ev) => clientEvents.push(ev),
      },
    );

    client.connect("SIG01", "p_sig", "Eli");
    await flushMicrotasks();
    clientConn!.emit("data", {
      type: "JOIN_ACK",
      playerId: "p_sig",
      accepted: true,
      assignedNickname: "Eli",
    });
    await flushMicrotasks();

    // Signaling socket disconnects while live DataChannel is open
    clientPeer.emit("disconnected");

    expect(client.status).toBe("ready");
    expect(clientEvents).toContainEqual(
      expect.objectContaining({
        kind: "signaling_disconnected",
        role: "client",
        mode: "peer",
        dataChannelOpen: true,
        peerDestroyed: false,
        iceConnectionState: "connected",
        signalingState: "stable",
      }),
    );
    client.dispose();

    // 2. Host: emits signaling_disconnected even when relayActive is true
    const hostEvents: TransportDiagnosticEvent[] = [];
    const hostPeer = new MockPeer(peerIdForRoom("SIG02"), peerNet);
    const relayFetch = vi.fn().mockImplementation(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ ok: true, hostToken: "ht_sig", roomCode: "SIG02", messages: [] }),
      text: async () => JSON.stringify({ ok: true, hostToken: "ht_sig", roomCode: "SIG02" }),
    }));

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
          queueMicrotask(() => hostPeer.emit("open", hostPeer.id));
          return hostPeer;
        },
        broadcastChannelFactory: () => null,
        relayFetch,
        eagerPeerFallback: true,
        relayPollIntervalMs: 0,
        onDiagnostic: (ev) => hostEvents.push(ev),
      },
    );

    host.start("SIG02");
    await flushMicrotasks();
    await flushMicrotasks();

    // Signaling disconnects while relayActive is true
    hostPeer.emit("disconnected");

    expect(hostEvents).toContainEqual(
      expect.objectContaining({
        kind: "signaling_disconnected",
        role: "host",
        mode: "peer",
        relayActive: true,
        peerDestroyed: false,
      }),
    );
    expect(host.status).toBe("ready");
    host.dispose();
  });

  it("captures one-shot ice_candidate_pair on open, attaches ICE snapshot on host peer errors/drops, and degrades silently when getStats rejects", async () => {
    const peerNet = new MockPeerNetwork();
    const statsMap = new Map<string, Record<string, unknown>>([
      [
        "t1",
        {
          id: "t1",
          type: "transport",
          selectedCandidatePairId: "pair-1",
        },
      ],
      [
        "pair-1",
        {
          id: "pair-1",
          type: "candidate-pair",
          state: "succeeded",
          nominated: true,
          localCandidateId: "lc-1",
          remoteCandidateId: "rc-1",
        },
      ],
      [
        "lc-1",
        {
          id: "lc-1",
          type: "local-candidate",
          candidateType: "srflx",
          protocol: "udp",
          address: "203.0.113.55",
          port: 44444,
        },
      ],
      [
        "rc-1",
        {
          id: "rc-1",
          type: "remote-candidate",
          candidateType: "host",
          protocol: "udp",
          address: "198.51.100.99",
          port: 55555,
        },
      ],
    ]);

    const hostGetStats = vi.fn().mockResolvedValue(statsMap);
    const clientGetStats = vi.fn().mockRejectedValue(new Error("getStats unavailable"));

    const hostEvents: TransportDiagnosticEvent[] = [];
    const hostPeer = new MockPeer(peerIdForRoom("ICE04"), peerNet);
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
          queueMicrotask(() => hostPeer.emit("open", hostPeer.id));
          return hostPeer;
        },
        broadcastChannelFactory: () => null,
        relayFetch: null,
        onDiagnostic: (ev) => hostEvents.push(ev),
      },
    );

    host.start("ICE04");
    await flushMicrotasks();

    // Incoming peer connection with getStats() -> one-shot ice_candidate_pair on open
    const incomingConn = new MockDataConnection("remote-ice");
    incomingConn.open = false;
    incomingConn.peerConnection = {
      iceConnectionState: "connected",
      iceGatheringState: "complete",
      connectionState: "connected",
      signalingState: "stable",
      getStats: hostGetStats,
    };
    hostPeer.emit("connection", incomingConn);
    incomingConn.open = true;
    incomingConn.emit("open");
    incomingConn.emit("open"); // duplicate open must not re-poll getStats()
    await flushMicrotasks();

    expect(hostGetStats).toHaveBeenCalledTimes(1);
    const candidatePairEvent = hostEvents.find((e) => e.kind === "ice_candidate_pair");
    expect(candidatePairEvent).toMatchObject({
      kind: "ice_candidate_pair",
      role: "host",
      mode: "peer",
      localCandidateType: "srflx",
      remoteCandidateType: "host",
      candidateProtocol: "udp",
      iceConnectionState: "connected",
      signalingState: "stable",
    });
    const serialized = JSON.stringify(candidatePairEvent);
    expect(serialized).not.toContain("203.0.113.55");
    expect(serialized).not.toContain("44444");

    // Unexpected drop on host incoming connection emits peer_error with ICE state snapshot
    incomingConn.peerConnection = {
      iceConnectionState: "disconnected",
      iceGatheringState: "complete",
      connectionState: "disconnected",
      signalingState: "stable",
    };
    incomingConn.close();

    expect(hostEvents).toContainEqual(
      expect.objectContaining({
        kind: "peer_error",
        role: "host",
        mode: "peer",
        source: "connection",
        peerErrorType: "connection_closed",
        iceConnectionState: "disconnected",
        iceGatheringState: "complete",
        connectionState: "disconnected",
        signalingState: "stable",
      }),
    );

    // Client with rejecting getStats() degrades silently without breaking connection setup
    const clientEvents: TransportDiagnosticEvent[] = [];
    const clientPeer = new MockPeer("client-reject-stats", peerNet);
    let clientConn: MockDataConnection | null = null;
    clientPeer.connect = (remoteId: string) => {
      const conn = new MockDataConnection(remoteId);
      conn.open = true;
      conn.peerConnection = {
        iceConnectionState: "connected",
        iceGatheringState: "complete",
        connectionState: "connected",
        signalingState: "stable",
        getStats: clientGetStats,
      };
      clientConn = conn;
      return conn;
    };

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
        peerFactory: () => {
          queueMicrotask(() => clientPeer.emit("open", clientPeer.id));
          return clientPeer;
        },
        broadcastChannelFactory: () => null,
        relayFetch: null,
        onDiagnostic: (ev) => clientEvents.push(ev),
      },
    );

    client.connect("ICE04", "p_stats", "Noa");
    await flushMicrotasks();
    clientConn!.emit("data", {
      type: "JOIN_ACK",
      playerId: "p_stats",
      accepted: true,
      assignedNickname: "Noa",
    });
    await flushMicrotasks();

    expect(clientGetStats).toHaveBeenCalledTimes(1);
    expect(client.status).toBe("ready");
    expect(clientEvents.filter((e) => e.kind === "ice_candidate_pair")).toHaveLength(0);

    client.dispose();
    host.dispose();
  });
});
