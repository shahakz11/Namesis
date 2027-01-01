import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sanitizeRoomForPeer } from "@/engine/room";
import type { HostToClientMessage, PeerStatus } from "@/types";
import { resetMemoryStoreForTests } from "../../server/room";
import { flushAsync, makeRelayFetch, makeRoom } from "../../tests/helpers/relayTestHarness";
import { createClientTransport } from "./clientTransport";
import { createHostTransport } from "./hostTransport";
import type { FetchLike, PeerLike, TransportDiagnosticEvent } from "./protocol";

describe("Host relay-first startup with lazy PeerJS fallback", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetMemoryStoreForTests();
  });

  function makeMockPeer(id = "namesis-TEST1"): {
    peer: PeerLike;
    emit: (event: string, ...args: unknown[]) => void;
    destroySpy: ReturnType<typeof vi.fn>;
    reconnectSpy: ReturnType<typeof vi.fn>;
  } {
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const destroySpy = vi.fn();
    const reconnectSpy = vi.fn();
    const peer = {
      id,
      destroyed: false,
      connect: vi.fn(),
      destroy: destroySpy,
      reconnect: reconnectSpy,
      on(event: string, cb: (...args: unknown[]) => void) {
        const list = listeners.get(event) ?? [];
        list.push(cb);
        listeners.set(event, list);
        return this;
      },
    } as unknown as PeerLike;
    return {
      peer,
      emit(event: string, ...args: unknown[]) {
        for (const cb of listeners.get(event) ?? []) {
          cb(...args);
        }
      },
      destroySpy,
      reconnectSpy,
    };
  }

  it("never calls peerFactory during relay start(), reconnect(), or 409 room-code rotation when /api/room succeeds", async () => {
    const baseFetch = makeRelayFetch();
    // Pre-occupy COLL1 with another host so host_open gets HTTP 409 and rotates to COLL2
    const occupyRes = await baseFetch("/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "host_open",
        code: "COLL1",
        hostToken: "other_host_token",
      }),
    });
    expect(occupyRes.status).toBe(200);

    const peerFactory = vi.fn(() => makeMockPeer().peer);
    const statuses: PeerStatus[] = [];
    const rotatedCodes: string[] = [];

    const host = createHostTransport(
      {
        onPeerStatusChange: (status) => statuses.push(status),
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
        onRoomCodeChanged: (code) => rotatedCodes.push(code),
      },
      {
        peerFactory,
        broadcastChannelFactory: () => null,
        relayFetch: baseFetch,
        relayPollIntervalMs: 200,
        generateRoomCode: () => "COLL2",
      },
    );

    // 1. start() hits 409 on COLL1, rotates to COLL2, and activates relay
    host.start("COLL1");
    expect(host.status).toBe("connecting");
    await flushAsync();
    await flushAsync();

    expect(rotatedCodes).toEqual(["COLL2"]);
    expect(host.roomCode).toBe("COLL2");
    expect(host.status).toBe("ready");
    expect(peerFactory).toHaveBeenCalledTimes(0);

    // 2. reconnect() resumes COLL2 over relay without touching PeerJS
    host.reconnect();
    expect(host.status).toBe("reconnecting");
    await flushAsync();

    expect(host.status).toBe("ready");
    expect(peerFactory).toHaveBeenCalledTimes(0);

    // 3. Fresh start() on a clean code also never calls peerFactory
    host.start("CLEAN");
    expect(host.status).toBe("connecting");
    await flushAsync();

    expect(host.roomCode).toBe("CLEAN");
    expect(host.status).toBe("ready");
    expect(peerFactory).toHaveBeenCalledTimes(0);
    expect(statuses).toContain("connecting");
    expect(statuses).toContain("reconnecting");
    expect(statuses).toContain("ready");

    host.dispose();
  });

  it("lazily falls back to PeerJS on non-JSON 404 (static host), network error, or non-JSON 5xx and reaches ready", async () => {
    const scenarios: Array<{ name: string; relayFetch: FetchLike }> = [
      {
        name: "non-JSON 404",
        relayFetch: vi.fn(
          async () =>
            new Response("<html><body>404 Not Found</body></html>", {
              status: 404,
              headers: { "Content-Type": "text/html" },
            }),
        ),
      },
      {
        name: "network error",
        relayFetch: vi.fn(async () => {
          throw new TypeError("Failed to fetch");
        }),
      },
      {
        name: "non-JSON 502",
        relayFetch: vi.fn(
          async () =>
            new Response("<html><body>502 Bad Gateway</body></html>", {
              status: 502,
              headers: { "Content-Type": "text/html" },
            }),
        ),
      },
    ];

    for (const scenario of scenarios) {
      const mockPeer = makeMockPeer("namesis-STAT1");
      const peerFactory = vi.fn(() => mockPeer.peer);

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory,
          broadcastChannelFactory: () => null,
          relayFetch: scenario.relayFetch,
          relayPollIntervalMs: 200,
        },
      );

      host.start("STAT1");
      expect(host.status).toBe("connecting");
      // Before relay response settles, PeerJS has not been initialized yet
      expect(peerFactory).toHaveBeenCalledTimes(0);

      await flushAsync();
      expect(peerFactory).toHaveBeenCalledTimes(1);
      expect(peerFactory).toHaveBeenCalledWith("namesis-STAT1");

      mockPeer.emit("open", "namesis-STAT1");
      expect(host.status).toBe("ready");

      // Reconnecting after static-host PeerJS fallback reconnects PeerJS directly without calling /api/room again
      const fetchCallsBeforeReconnect = vi.mocked(scenario.relayFetch).mock.calls.length;
      host.reconnect();
      expect(host.status).toBe("reconnecting");
      expect(peerFactory).toHaveBeenCalledTimes(2);
      expect(vi.mocked(scenario.relayFetch).mock.calls.length).toBe(fetchCallsBeforeReconnect);

      host.dispose();
    }
  });

  it("does not fall back to PeerJS on structured JSON 403 or when resuming an existing relay room", async () => {
    // 1. Structured JSON 403 from /api/room -> error status, 0 PeerJS calls
    const peerFactory403 = vi.fn(() => makeMockPeer().peer);
    const fetch403: FetchLike = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: false, error: "FORBIDDEN" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        }),
    );

    const host403 = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: peerFactory403,
        broadcastChannelFactory: () => null,
        relayFetch: fetch403,
        relayPollIntervalMs: 200,
      },
    );

    host403.start("FORB1");
    await flushAsync();
    expect(host403.status).toBe("error");
    expect(peerFactory403).toHaveBeenCalledTimes(0);
    host403.dispose();

    // 2. Resuming an existing relay room (resumingExisting = true) when relay fails -> offline, 0 PeerJS calls
    const peerFactoryResume = vi.fn(() => makeMockPeer().peer);
    const fetchNetworkDown: FetchLike = vi.fn(async () => {
      throw new TypeError("Network offline");
    });

    const hostResume = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: peerFactoryResume,
        broadcastChannelFactory: () => null,
        relayFetch: fetchNetworkDown,
        relayPollIntervalMs: 200,
      },
    );

    hostResume.start("RESM1", "host_persisted_token_123");
    await flushAsync();
    expect(hostResume.status).toBe("offline");
    expect(peerFactoryResume).toHaveBeenCalledTimes(0);
    hostResume.dispose();
  });

  it("stops scheduleHostSignalingReconnect from scheduling PeerJS retries once relayActive is true", async () => {
    const baseFetch = makeRelayFetch();
    const mockPeer = makeMockPeer("namesis-SIG01");
    const peerFactory = vi.fn(() => mockPeer.peer);

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory,
        eagerPeerFallback: true,
        broadcastChannelFactory: () => null,
        relayFetch: baseFetch,
        relayPollIntervalMs: 200,
        hostReconnectBaseDelayMs: 100,
      },
    );

    host.start("SIG01");
    await flushAsync();
    expect(host.status).toBe("ready");
    expect(peerFactory).toHaveBeenCalledTimes(1);

    // PeerJS signaling disconnects while relayActive is true -> must NOT schedule PeerJS reconnects
    mockPeer.emit("disconnected");
    await vi.advanceTimersByTimeAsync(5_000);
    await flushAsync();

    expect(mockPeer.reconnectSpy).toHaveBeenCalledTimes(0);
    expect(peerFactory).toHaveBeenCalledTimes(1);
    expect(host.status).toBe("ready");

    host.dispose();
  });

  it("round-trips JOIN_ACK.reasonCode, KICKED.reasonCode, and legacy packets without reasonCode across the HTTP relay", async () => {
    const baseFetch = makeRelayFetch();
    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (id, nick) => {
          if (id === "p_locked") {
            return {
              accepted: false,
              reasonCode: "ROOM_LOCKED",
              reason: "Room is locked",
              canSpectate: true,
            };
          }
          if (id === "p_legacy") {
            return {
              accepted: false,
              reason: "Legacy host rejection",
            };
          }
          return { accepted: true, assignedNickname: nick };
        },
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: baseFetch,
        relayPollIntervalMs: 100,
      },
    );

    host.start("RLY88");
    await flushAsync();

    // 1. Rejected with structured reasonCode
    const lockedAcks: Array<Extract<HostToClientMessage, { type: "JOIN_ACK" }>> = [];
    const lockedClient = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: (ack) => lockedAcks.push(ack),
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: baseFetch,
        relayPollIntervalMs: 100,
        localProbeTimeoutMs: 5,
      },
    );
    lockedClient.connect("RLY88", "p_locked", "Dan");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    expect(lockedAcks[0]).toMatchObject({
      type: "JOIN_ACK",
      accepted: false,
      reasonCode: "ROOM_LOCKED",
      canSpectate: true,
    });
    lockedClient.dispose();

    // 2. Rejected without reasonCode (backward compatibility)
    const legacyAcks: Array<Extract<HostToClientMessage, { type: "JOIN_ACK" }>> = [];
    const legacyClient = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: (ack) => legacyAcks.push(ack),
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: baseFetch,
        relayPollIntervalMs: 100,
        localProbeTimeoutMs: 5,
      },
    );
    legacyClient.connect("RLY88", "p_legacy", "Noa");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    expect(legacyAcks[0]).toMatchObject({
      type: "JOIN_ACK",
      accepted: false,
      reason: "Legacy host rejection",
    });
    expect(legacyAcks[0]?.reasonCode).toBeUndefined();
    legacyClient.dispose();

    // 3. Accepted client kicked via relay receives KICKED.reasonCode: "HOST_KICKED"
    const onKicked = vi.fn();
    const okClient = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked,
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: baseFetch,
        relayPollIntervalMs: 100,
        localProbeTimeoutMs: 5,
      },
    );
    okClient.connect("RLY88", "p_ok", "Maya");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();

    host.kickPeer("p_ok", "Removed by host", "HOST_KICKED");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    expect(onKicked).toHaveBeenCalledWith("Removed by host", "HOST_KICKED");

    okClient.dispose();
    host.dispose();
  });

  it("emits typed ROOM_NOT_FOUND error code with zero Hebrew when joining a missing relay room", async () => {
    const baseFetch = makeRelayFetch();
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
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: baseFetch,
        relayPollIntervalMs: 100,
        localProbeTimeoutMs: 5,
      },
    );

    client.connect("NOPE1", "p_lost", "Dan");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();

    expect(onError).toHaveBeenCalledWith("ROOM_NOT_FOUND", expect.any(String));
    expect(String(onError.mock.calls[0]?.[1] ?? "")).not.toMatch(/[\u0590-\u05FF]/);

    client.dispose();
  });

  describe("Relay write failures, failover diagnostics, and steady-state relay_rtt", () => {
    it("emits relay_write_failed and steady-state relay_rtt for host_send, host_broadcast, host_broadcast_reaction, client_send, and submitGuess", async () => {
      const baseFetch = makeRelayFetch();
      const modeByAction: Record<
        string,
        "ok" | "502" | "null" | "404_not_found" | "410_room_closed"
      > = {};

      const controlledFetch: FetchLike = async (input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
        const action = body.action ?? "";
        const mode = modeByAction[action] ?? "ok";
        if (mode === "null") {
          throw new TypeError("Simulated network error");
        }
        if (mode === "502") {
          return new Response(JSON.stringify({ ok: false, error: "BAD_GATEWAY" }), { status: 502 });
        }
        if (mode === "404_not_found") {
          return new Response(JSON.stringify({ ok: false, error: "ROOM_NOT_FOUND" }), {
            status: 404,
          });
        }
        if (mode === "410_room_closed") {
          return new Response(JSON.stringify({ ok: false, error: "ROOM_CLOSED" }), {
            status: 410,
          });
        }
        return baseFetch(input, init);
      };

      const hostEvents: TransportDiagnosticEvent[] = [];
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
          peerFactory: () => {
            throw new Error("PeerJS disabled");
          },
          broadcastChannelFactory: () => null,
          relayFetch: controlledFetch,
          relayPollIntervalMs: 100,
          onDiagnostic: (ev) => hostEvents.push(ev),
        },
      );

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
            throw new Error("PeerJS disabled");
          },
          broadcastChannelFactory: () => null,
          relayFetch: controlledFetch,
          relayPollIntervalMs: 100,
          onDiagnostic: (ev) => clientEvents.push(ev),
        },
      );

      host.start("WRT01");
      await flushAsync();
      client.connect("WRT01", "p_alice", "אליס");
      await flushAsync();
      await vi.advanceTimersByTimeAsync(250);
      await flushAsync();
      expect(client.status).toBe("ready");

      // Steady-state polls emit relay_rtt
      expect(hostEvents).toContainEqual(
        expect.objectContaining({ kind: "relay_rtt", action: "host_poll", ok: true }),
      );
      expect(clientEvents).toContainEqual(
        expect.objectContaining({ kind: "relay_rtt", action: "client_poll", ok: true }),
      );

      // 1. host_broadcast 502 and null
      hostEvents.length = 0;
      const room = makeRoom("WRT01");
      modeByAction["host_broadcast"] = "502";
      host.broadcast(room, sanitizeRoomForPeer);
      await flushAsync();
      expect(hostEvents).toContainEqual(
        expect.objectContaining({
          kind: "relay_write_failed",
          action: "host_broadcast",
          httpStatus: 502,
        }),
      );
      expect(hostEvents).toContainEqual(
        expect.objectContaining({
          kind: "relay_rtt",
          action: "host_broadcast",
          ok: false,
          httpStatus: 502,
        }),
      );

      hostEvents.length = 0;
      modeByAction["host_broadcast"] = "null";
      host.broadcast(room, sanitizeRoomForPeer);
      await flushAsync();
      expect(hostEvents).toContainEqual(
        expect.objectContaining({
          kind: "relay_write_failed",
          action: "host_broadcast",
          errorCode: "NETWORK_ERROR",
        }),
      );
      modeByAction["host_broadcast"] = "ok";

      // 2. host_broadcast_reaction 502 and null
      hostEvents.length = 0;
      modeByAction["host_broadcast_reaction"] = "502";
      host.broadcastReaction?.({
        playerId: "p_alice",
        nickname: "אליס",
        avatarEmoji: "🦊",
        avatarColor: "indigo",
        emoji: "🔥",
        sentAt: Date.now(),
      });
      await flushAsync();
      expect(hostEvents).toContainEqual(
        expect.objectContaining({
          kind: "relay_write_failed",
          action: "host_broadcast_reaction",
          httpStatus: 502,
        }),
      );

      hostEvents.length = 0;
      modeByAction["host_broadcast_reaction"] = "null";
      host.broadcastReaction?.({
        playerId: "p_alice",
        nickname: "אליס",
        avatarEmoji: "🦊",
        avatarColor: "indigo",
        emoji: "🔥",
        sentAt: Date.now(),
      });
      await flushAsync();
      expect(hostEvents).toContainEqual(
        expect.objectContaining({
          kind: "relay_write_failed",
          action: "host_broadcast_reaction",
          errorCode: "NETWORK_ERROR",
        }),
      );
      modeByAction["host_broadcast_reaction"] = "ok";

      // 3. client_send (sendClientMessage via sendReaction) 502 and null
      clientEvents.length = 0;
      modeByAction["client_send"] = "502";
      expect(client.sendReaction?.("🔥")).toBe(true);
      await flushAsync();
      expect(clientEvents).toContainEqual(
        expect.objectContaining({
          kind: "relay_write_failed",
          action: "client_send",
          httpStatus: 502,
        }),
      );

      clientEvents.length = 0;
      modeByAction["client_send"] = "null";
      expect(client.sendReaction?.("🔥")).toBe(true);
      await flushAsync();
      expect(clientEvents).toContainEqual(
        expect.objectContaining({
          kind: "relay_write_failed",
          action: "client_send",
          errorCode: "NETWORK_ERROR",
        }),
      );

      // 4. submitGuess 502, null, and handled 404 ROOM_NOT_FOUND
      clientEvents.length = 0;
      modeByAction["client_send"] = "502";
      expect(await client.submitGuess(1, "נועה")).toBe(false);
      expect(clientEvents).toContainEqual(
        expect.objectContaining({
          kind: "relay_write_failed",
          action: "client_send",
          httpStatus: 502,
        }),
      );
      expect(clientEvents).toContainEqual(
        expect.objectContaining({
          kind: "relay_rtt",
          action: "client_send",
          ok: false,
          httpStatus: 502,
        }),
      );

      clientEvents.length = 0;
      modeByAction["client_send"] = "null";
      expect(await client.submitGuess(1, "נועה")).toBe(false);
      expect(clientEvents).toContainEqual(
        expect.objectContaining({
          kind: "relay_write_failed",
          action: "client_send",
          errorCode: "NETWORK_ERROR",
        }),
      );

      // 5. host_send 502 and null (triggered via kickPeer)
      hostEvents.length = 0;
      modeByAction["host_send"] = "502";
      host.kickPeer("p_alice", "test");
      await flushAsync();
      expect(hostEvents).toContainEqual(
        expect.objectContaining({
          kind: "relay_write_failed",
          action: "host_send",
          httpStatus: 502,
        }),
      );
      modeByAction["host_send"] = "ok";

      // 6. submitGuess 410 ROOM_CLOSED goes offline WITHOUT emitting relay_write_failed
      clientEvents.length = 0;
      modeByAction["client_send"] = "410_room_closed";
      expect(await client.submitGuess(1, "תמר")).toBe(false);
      expect(clientEvents).toContainEqual(
        expect.objectContaining({
          kind: "offline",
          reason: "room_closed",
          httpStatus: 410,
          errorCode: "ROOM_CLOSED",
        }),
      );
      expect(clientEvents.filter((e) => e.kind === "relay_write_failed")).toHaveLength(0);

      client.dispose();
      host.dispose();
    });

    it("records relay_poll_failed with INVALID_RESPONSE when pollRelayOutbox receives { ok: false }", async () => {
      const baseFetch = makeRelayFetch();
      let returnOkFalse = false;

      const controlledFetch: FetchLike = async (input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
        if (body.action === "client_poll" && returnOkFalse) {
          return new Response(JSON.stringify({ ok: false }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return baseFetch(input, init);
      };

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
          peerFactory: () => {
            throw new Error("PeerJS disabled");
          },
          broadcastChannelFactory: () => null,
          relayFetch: controlledFetch,
          relayPollIntervalMs: 100,
        },
      );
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
            throw new Error("PeerJS disabled");
          },
          broadcastChannelFactory: () => null,
          relayFetch: controlledFetch,
          relayPollIntervalMs: 100,
          onDiagnostic: (ev) => clientEvents.push(ev),
        },
      );

      host.start("OKF01");
      await flushAsync();
      client.connect("OKF01", "p_alice", "אליס");
      await flushAsync();
      await vi.advanceTimersByTimeAsync(250);
      await flushAsync();
      expect(client.status).toBe("ready");

      clientEvents.length = 0;
      returnOkFalse = true;
      await vi.advanceTimersByTimeAsync(150);
      await flushAsync();

      expect(clientEvents).toContainEqual(
        expect.objectContaining({
          kind: "relay_poll_failed",
          role: "client",
          mode: "relay",
          errorCode: "INVALID_RESPONSE",
          consecutiveErrors: 1,
        }),
      );

      client.dispose();
      host.dispose();
    });

    it("emits offline (host_superseded) and host_failover diagnostics for supersession, resume supersession, transferHost, leaveRoom, hostMigrating, and hostPromotion", async () => {
      const baseFetch = makeRelayFetch();
      let transferMode: "ok" | "503" | "null" | "bad_json" = "503";
      let leaveMode: "ok" | "500" | "null" = "500";
      let pollSuperseded = false;

      const controlledFetch: FetchLike = async (input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
        if (body.action === "host_transfer") {
          if (transferMode === "null") throw new TypeError("Network error");
          if (transferMode === "503") {
            return new Response(JSON.stringify({ ok: false }), { status: 503 });
          }
          if (transferMode === "bad_json") {
            return new Response("not-json", { status: 200 });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (body.action === "host_leave") {
          if (leaveMode === "null") throw new TypeError("Network error");
          if (leaveMode === "500") {
            return new Response(JSON.stringify({ ok: false }), { status: 500 });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (body.action === "host_poll" && pollSuperseded) {
          return new Response(
            JSON.stringify({ ok: false, error: "HOST_SUPERSEDED", hostEpoch: 2 }),
            { status: 403 },
          );
        }
        return baseFetch(input, init);
      };

      // 1. transferHost failures (503, null, invalid JSON) + success
      const hostEvents: TransportDiagnosticEvent[] = [];
      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
          onHostSuperseded: vi.fn(),
        },
        {
          peerFactory: () => {
            throw new Error("PeerJS disabled");
          },
          broadcastChannelFactory: () => null,
          relayFetch: controlledFetch,
          relayPollIntervalMs: 100,
          onDiagnostic: (ev) => hostEvents.push(ev),
        },
      );

      host.start("FLV01");
      await flushAsync();
      expect(host.status).toBe("ready");

      expect(await host.transferHost?.("p_alice")).toEqual({ ok: false });
      expect(hostEvents).toContainEqual(
        expect.objectContaining({
          kind: "host_failover",
          action: "host_transfer",
          ok: false,
          httpStatus: 503,
        }),
      );

      transferMode = "null";
      expect(await host.transferHost?.("p_alice")).toEqual({ ok: false });
      expect(hostEvents).toContainEqual(
        expect.objectContaining({
          kind: "host_failover",
          action: "host_transfer",
          ok: false,
          errorCode: "NETWORK_ERROR",
        }),
      );

      transferMode = "bad_json";
      expect(await host.transferHost?.("p_alice")).toEqual({ ok: false });
      expect(hostEvents).toContainEqual(
        expect.objectContaining({
          kind: "host_failover",
          action: "host_transfer",
          ok: false,
          errorCode: "INVALID_JSON",
        }),
      );

      transferMode = "ok";
      expect(await host.transferHost?.("p_alice")).toEqual({ ok: true });
      expect(hostEvents).toContainEqual(
        expect.objectContaining({
          kind: "host_failover",
          action: "host_transfer",
          ok: true,
          httpStatus: 200,
        }),
      );
      host.dispose();

      // 2. leaveRoom({ handoff: true }) 500, null, and success
      for (const [mode, expected] of [
        ["500", { ok: false, httpStatus: 500 }],
        ["null", { ok: false, errorCode: "NETWORK_ERROR" }],
        ["ok", { ok: true, httpStatus: 200 }],
      ] as const) {
        leaveMode = mode;
        const leaveEvents: TransportDiagnosticEvent[] = [];
        const h = createHostTransport(
          {
            onPeerStatusChange: vi.fn(),
            onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
            onClientSubmit: vi.fn(),
            onClientLeave: vi.fn(),
            onPeerDisconnected: vi.fn(),
          },
          {
            peerFactory: () => {
              throw new Error("PeerJS disabled");
            },
            broadcastChannelFactory: () => null,
            relayFetch: controlledFetch,
            relayPollIntervalMs: 100,
            onDiagnostic: (ev) => leaveEvents.push(ev),
          },
        );
        h.start(`LV0${mode === "ok" ? "1" : mode === "500" ? "2" : "3"}`);
        await flushAsync();
        expect(await h.leaveRoom?.({ handoff: true })).toBe(mode === "ok");
        expect(leaveEvents).toContainEqual(
          expect.objectContaining({
            kind: "host_failover",
            action: "host_leave",
            ...expected,
          }),
        );
        h.dispose();
      }

      // 3. handleHostSuperseded via steady-state poll + resume-mode HOST_SUPERSEDED
      const supersededEvents: TransportDiagnosticEvent[] = [];
      const hSup = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
          onHostSuperseded: vi.fn(),
        },
        {
          peerFactory: () => {
            throw new Error("PeerJS disabled");
          },
          broadcastChannelFactory: () => null,
          relayFetch: controlledFetch,
          relayPollIntervalMs: 100,
          onDiagnostic: (ev) => supersededEvents.push(ev),
        },
      );
      hSup.start("SUP01");
      await flushAsync();
      pollSuperseded = true;
      await vi.advanceTimersByTimeAsync(150);
      await flushAsync();
      expect(supersededEvents).toContainEqual(
        expect.objectContaining({
          kind: "offline",
          mode: "relay",
          reason: "host_superseded",
          httpStatus: 403,
          errorCode: "HOST_SUPERSEDED",
        }),
      );
      hSup.dispose();

      // Resume-mode HOST_SUPERSEDED
      const resumeEvents: TransportDiagnosticEvent[] = [];
      const hResume = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
          onHostSuperseded: vi.fn(),
        },
        {
          peerFactory: () => {
            throw new Error("PeerJS disabled");
          },
          broadcastChannelFactory: () => null,
          relayFetch: controlledFetch,
          onDiagnostic: (ev) => resumeEvents.push(ev),
        },
      );
      hResume.start("SUP01", "stale-host-token");
      await flushAsync();
      expect(resumeEvents).toContainEqual(
        expect.objectContaining({
          kind: "offline",
          mode: "relay",
          reason: "host_superseded",
          httpStatus: 403,
          errorCode: "HOST_SUPERSEDED",
        }),
      );
      hResume.dispose();
      pollSuperseded = false;

      // 4. Client hostMigrating + hostPromotion diagnostics in pollRelayOutbox
      let clientPollStage: "normal" | "migrating" | "promoted" = "normal";
      const promoFetch: FetchLike = async (input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
        if (body.action === "client_poll" && clientPollStage === "migrating") {
          return new Response(JSON.stringify({ ok: true, messages: [], hostMigrating: true }), {
            status: 200,
          });
        }
        if (body.action === "client_poll" && clientPollStage === "promoted") {
          return new Response(
            JSON.stringify({
              ok: true,
              messages: [],
              hostPromotion: {
                hostToken: "new-host-tok",
                hostEpoch: 2,
                promotedPlayerId: "p_alice",
                baseRoom: { room: makeRoom("PRM01"), serverNow: Date.now() },
                playerSubmissions: {},
                senderToPlayer: {},
              },
            }),
            { status: 200 },
          );
        }
        return baseFetch(input, init);
      };

      const promoClientEvents: TransportDiagnosticEvent[] = [];
      const hPromo = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: () => {
            throw new Error("PeerJS disabled");
          },
          broadcastChannelFactory: () => null,
          relayFetch: promoFetch,
          relayPollIntervalMs: 100,
        },
      );
      const cPromo = createClientTransport(
        {
          onStatusChange: vi.fn(),
          onRoomSync: vi.fn(),
          onJoinAck: vi.fn(),
          onKicked: vi.fn(),
          onError: vi.fn(),
          onHostDisconnected: vi.fn(),
          onHostPromotion: vi.fn(),
        },
        {
          peerFactory: () => {
            throw new Error("PeerJS disabled");
          },
          broadcastChannelFactory: () => null,
          relayFetch: promoFetch,
          relayPollIntervalMs: 100,
          onDiagnostic: (ev) => promoClientEvents.push(ev),
        },
      );

      hPromo.start("PRM01");
      await flushAsync();
      cPromo.connect("PRM01", "p_alice", "אליס");
      await flushAsync();
      await vi.advanceTimersByTimeAsync(250);
      await flushAsync();

      clientPollStage = "migrating";
      await vi.advanceTimersByTimeAsync(150);
      await flushAsync();
      expect(promoClientEvents).toContainEqual(
        expect.objectContaining({
          kind: "host_failover",
          role: "client",
          mode: "relay",
          action: "host_migrating",
          ok: true,
        }),
      );

      clientPollStage = "promoted";
      await vi.advanceTimersByTimeAsync(150);
      await flushAsync();
      expect(promoClientEvents).toContainEqual(
        expect.objectContaining({
          kind: "host_failover",
          role: "client",
          mode: "relay",
          action: "host_promotion",
          ok: true,
        }),
      );

      cPromo.dispose();
      hPromo.dispose();
    });
  });
});
