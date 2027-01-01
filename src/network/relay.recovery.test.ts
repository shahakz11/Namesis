import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sanitizeRoomForPeer } from "@/engine/room";
import { resetMemoryStoreForTests } from "../../server/room";
import { flushAsync, makeRelayFetch, makeRoom } from "../../tests/helpers/relayTestHarness";
import { createClientTransport } from "./clientTransport";
import { createHostTransport } from "./hostTransport";
import type { FetchLike, TransportDiagnosticEvent } from "./protocol";

describe("Container restart recovery: host auto-rehydration, client grace retries, and terminal 410 ROOM_CLOSED", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetMemoryStoreForTests();
  });

  it("recovers an active match automatically after simulated container restart (memory store reset) with zero player action", async () => {
    const relayFetch = makeRelayFetch();
    const hostStatuses: string[] = [];
    const clientStatuses: string[] = [];
    const receivedVersions: number[] = [];
    const onClientSubmit = vi.fn();
    const onHostDisconnected = vi.fn();

    const room = makeRoom("REC99");
    const host = createHostTransport(
      {
        onPeerStatusChange: (status) => hostStatuses.push(status),
        onClientJoin: (playerId, nick) => ({
          accepted: true,
          assignedNickname: nick || "אליס",
          room: sanitizeRoomForPeer(room, playerId),
        }),
        onClientSubmit,
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch,
        relayPollIntervalMs: 100,
        relayRehydrateBaseDelayMs: 150,
        maxRelayRehydrateAttempts: 4,
      },
    );

    host.start("REC99");
    await flushAsync();
    expect(host.status).toBe("ready");
    const originalHostToken = host.relayHostToken;

    const client = createClientTransport(
      {
        onStatusChange: (status) => clientStatuses.push(status),
        onRoomSync: (synced) => receivedVersions.push(synced.version),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected,
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch,
        relayPollIntervalMs: 100,
        reconnectBaseDelayMs: 250,
        maxReconnectAttempts: 4,
      },
    );

    client.connect("REC99", "p_alice", "אליס");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    expect(client.status).toBe("ready");

    // Publish an active snapshot before restart (makeRoom starts at version 5)
    room.version = 6;
    room.updatedAt = Date.now();
    host.broadcast(room, sanitizeRoomForPeer);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(120);
    await flushAsync();
    expect(receivedVersions).toContain(6);

    hostStatuses.length = 0;
    clientStatuses.length = 0;

    // Simulate relay container restart: wipe memoryStoreMap mid-match (no tombstone)
    resetMemoryStoreForTests();

    // Next poll cycle: both host and client receive 404 ROOM_NOT_FOUND -> both enter "reconnecting"
    await vi.advanceTimersByTimeAsync(120);
    await flushAsync();
    expect(hostStatuses).toContain("reconnecting");
    expect(clientStatuses).toContain("reconnecting");
    expect(onHostDisconnected).not.toHaveBeenCalled();

    // Advance past host re-hydration backoff (150ms): host re-opens room with same code & hostToken
    await vi.advanceTimersByTimeAsync(200);
    await flushAsync(80);
    expect(host.status).toBe("ready");
    expect(host.roomCode).toBe("REC99");
    expect(host.relayHostToken).toBe(originalHostToken);

    // Advance past client grace retry backoff (250ms) and handshake polls: client rejoins & resumes
    await vi.advanceTimersByTimeAsync(300);
    await flushAsync(80);
    await vi.advanceTimersByTimeAsync(200);
    await flushAsync(80);
    await vi.advanceTimersByTimeAsync(200);
    await flushAsync(80);
    expect(client.status).toBe("ready");
    expect(onHostDisconnected).not.toHaveBeenCalled();

    // Verify post-recovery gameplay still works end-to-end
    room.version = 7;
    room.updatedAt = Date.now();
    host.broadcast(room, sanitizeRoomForPeer);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    expect(receivedVersions).toContain(7);

    expect(await client.submitGuess(1, "עתליה")).toBe(true);
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    expect(onClientSubmit).toHaveBeenCalledWith("p_alice", 1, "עתליה");

    client.dispose();
    host.dispose();
  });

  it("bounds host re-hydration attempts with exponential backoff and settles in offline on permanent 404", async () => {
    let openCalls = 0;
    let pollCalls = 0;
    let force404 = false;
    const hostEvents: TransportDiagnosticEvent[] = [];

    const always404PollFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
      if (body.action === "host_open") {
        openCalls += 1;
        if (openCalls === 1) {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: false, error: "UPSTREAM_DOWN" }), {
          status: 503,
        });
      }
      if (body.action === "host_poll") {
        pollCalls += 1;
        if (force404) {
          return new Response(JSON.stringify({ ok: false, error: "ROOM_NOT_FOUND" }), {
            status: 404,
          });
        }
        return new Response(JSON.stringify({ ok: true, messages: [], presence: {} }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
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
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: always404PollFetch,
        relayPollIntervalMs: 100,
        relayRehydrateBaseDelayMs: 100,
        maxRelayRehydrateAttempts: 2,
        onDiagnostic: (ev) => hostEvents.push(ev),
      },
    );

    host.start("CAP01");
    await flushAsync();
    expect(host.status).toBe("ready");

    // Poll returns 404 -> attempt 1 (delay 100ms) -> status reconnecting
    force404 = true;
    await vi.advanceTimersByTimeAsync(100);
    await flushAsync();
    expect(host.status).toBe("reconnecting");

    // Attempt 1 fires at 100ms -> host_open 503 -> attempt 2 scheduled (delay 200ms)
    await vi.advanceTimersByTimeAsync(100);
    await flushAsync();
    expect(host.status).toBe("reconnecting");

    // Attempt 2 fires at 200ms -> host_open 503 -> cap reached -> offline
    await vi.advanceTimersByTimeAsync(200);
    await flushAsync();
    expect(host.status).toBe("offline");

    const callsAfterOffline = openCalls + pollCalls;
    await vi.advanceTimersByTimeAsync(2_000);
    await flushAsync();
    expect(openCalls + pollCalls).toBe(callsAfterOffline);

    const reconnectEvents = hostEvents.filter((e) => e.kind === "reconnect_attempt");
    expect(reconnectEvents).toHaveLength(2);
    expect(reconnectEvents[0]).toMatchObject({ attempt: 1, maxAttempts: 2, delayMs: 100 });
    expect(reconnectEvents[1]).toMatchObject({ attempt: 2, maxAttempts: 2, delayMs: 200 });
    expect(hostEvents).toContainEqual(
      expect.objectContaining({
        kind: "offline",
        reason: "relay_room_not_found",
      }),
    );

    host.dispose();
  });

  it("respects HTTP 409 ROOM_CONFLICT and 403 HOST_SUPERSEDED during host re-hydration without rotating or overwriting another host's room", async () => {
    // 1. 409 ROOM_CONFLICT during re-hydration -> terminal error, roomCode unchanged
    let stage: "initial" | "rehydrate_409" = "initial";
    const onRoomCodeChanged = vi.fn();
    const conflictFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
      if (stage === "initial" && body.action === "host_open") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (stage === "rehydrate_409" && body.action === "host_poll") {
        return new Response(JSON.stringify({ ok: false, error: "ROOM_NOT_FOUND" }), {
          status: 404,
        });
      }
      if (stage === "rehydrate_409" && body.action === "host_open") {
        return new Response(JSON.stringify({ ok: false, error: "ROOM_ALREADY_EXISTS" }), {
          status: 409,
        });
      }
      return new Response(JSON.stringify({ ok: true, messages: [], presence: {} }), {
        status: 200,
      });
    };

    const hostConflict = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
        onRoomCodeChanged,
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: conflictFetch,
        relayPollIntervalMs: 100,
        relayRehydrateBaseDelayMs: 100,
        maxRelayRehydrateAttempts: 3,
      },
    );

    hostConflict.start("CNF01");
    await flushAsync();
    expect(hostConflict.status).toBe("ready");

    stage = "rehydrate_409";
    await vi.advanceTimersByTimeAsync(100);
    await flushAsync();
    expect(hostConflict.status).toBe("reconnecting");

    await vi.advanceTimersByTimeAsync(100);
    await flushAsync();
    expect(hostConflict.status).toBe("error");
    expect(hostConflict.roomCode).toBe("CNF01");
    expect(onRoomCodeChanged).not.toHaveBeenCalled();
    hostConflict.dispose();

    // 2. 403 HOST_SUPERSEDED during re-hydration -> terminal offline + onHostSuperseded
    let supersededStage: "initial" | "rehydrate_superseded" = "initial";
    const onHostSuperseded = vi.fn();
    const supersededFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
      if (supersededStage === "initial" && body.action === "host_open") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (supersededStage === "rehydrate_superseded" && body.action === "host_poll") {
        return new Response(JSON.stringify({ ok: false, error: "ROOM_NOT_FOUND" }), {
          status: 404,
        });
      }
      if (supersededStage === "rehydrate_superseded" && body.action === "host_open") {
        return new Response(JSON.stringify({ ok: false, error: "HOST_SUPERSEDED", hostEpoch: 2 }), {
          status: 403,
        });
      }
      return new Response(JSON.stringify({ ok: true, messages: [], presence: {} }), {
        status: 200,
      });
    };

    const hostSuperseded = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
        onHostSuperseded,
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: supersededFetch,
        relayPollIntervalMs: 100,
        relayRehydrateBaseDelayMs: 100,
        maxRelayRehydrateAttempts: 3,
      },
    );

    hostSuperseded.start("SUP01");
    await flushAsync();
    expect(hostSuperseded.status).toBe("ready");

    supersededStage = "rehydrate_superseded";
    await vi.advanceTimersByTimeAsync(100);
    await flushAsync();
    expect(hostSuperseded.status).toBe("reconnecting");

    await vi.advanceTimersByTimeAsync(100);
    await flushAsync();
    expect(hostSuperseded.status).toBe("offline");
    expect(onHostSuperseded).toHaveBeenCalledWith(2);
    hostSuperseded.dispose();
  });

  it("disconnects joined client immediately on 410 ROOM_CLOSED with zero retries while first-time joiners fail fast on 404 ROOM_NOT_FOUND", async () => {
    const baseFetch = makeRelayFetch();
    let clientSendCalls = 0;
    const countingFetch: FetchLike = async (input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
      if (body.action === "client_send") {
        clientSendCalls += 1;
      }
      return baseFetch(input, init);
    };

    // 1. First-time joiner to unknown room code -> fast fail with ROOM_NOT_FOUND, zero retries
    const onError = vi.fn();
    const firstJoinClient = createClientTransport(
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
        relayFetch: countingFetch,
        relayPollIntervalMs: 100,
        reconnectBaseDelayMs: 100,
        maxReconnectAttempts: 3,
      },
    );

    firstJoinClient.connect("NOPE1", "p_new", "Newbie");
    await flushAsync();
    expect(firstJoinClient.status).toBe("error");
    expect(onError).toHaveBeenCalledWith("ROOM_NOT_FOUND", expect.any(String));
    const sendsAfterFirstFail = clientSendCalls;
    await vi.advanceTimersByTimeAsync(1_000);
    await flushAsync();
    expect(clientSendCalls).toBe(sendsAfterFirstFail);
    firstJoinClient.dispose();

    // 2. Joined client receiving 410 ROOM_CLOSED on host_close -> immediate terminal offline, zero retries
    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({
          accepted: true,
          assignedNickname: nick || "בוב",
          room: sanitizeRoomForPeer(makeRoom("CLS41"), _id),
        }),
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

    host.start("CLS41");
    await flushAsync();

    const onHostDisconnected = vi.fn();
    const joinedClient = createClientTransport(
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
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: baseFetch,
        relayPollIntervalMs: 100,
        reconnectBaseDelayMs: 100,
        maxReconnectAttempts: 3,
      },
    );

    joinedClient.connect("CLS41", "p_bob", "בוב");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    expect(joinedClient.status).toBe("ready");

    // Host explicitly closes room -> 410 ROOM_CLOSED -> immediate offline, 0 retries
    host.dispose();
    await flushAsync();
    await vi.advanceTimersByTimeAsync(120);
    await flushAsync();

    expect(joinedClient.status).toBe("offline");
    expect(joinedClient.reconnectState).toEqual({
      state: "offline",
      attempt: 0,
      maxAttempts: 3,
      reason: "room_closed",
    });
    expect(onHostDisconnected).toHaveBeenCalledTimes(1);

    joinedClient.dispose();
  });

  it("routes pre-join client_join HTTP 410 ROOM_CLOSED and relayOnly HTTP 404 ROOM_NOT_FOUND to onError without PeerJS fallback or enterTerminalOffline", async () => {
    const peerFactory = vi.fn(() => {
      throw new Error("PeerJS must not be invoked for explicit JSON 410/404");
    });

    // 1. Pre-join HTTP 410 ROOM_CLOSED
    const closedEvents: TransportDiagnosticEvent[] = [];
    const onError410 = vi.fn();
    const onHostDisconnected410 = vi.fn();
    const fetch410: FetchLike = async () =>
      new Response(JSON.stringify({ ok: false, error: "ROOM_CLOSED" }), {
        status: 410,
        headers: { "Content-Type": "application/json" },
      });

    const client410 = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: onError410,
        onHostDisconnected: onHostDisconnected410,
      },
      {
        peerFactory,
        broadcastChannelFactory: () => null,
        relayFetch: fetch410,
        relayPollIntervalMs: 100,
        localProbeTimeoutMs: 5,
        onDiagnostic: (e) => closedEvents.push(e),
      },
    );

    client410.connect("CL410", "p_pre410", "Noa");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(20);
    await flushAsync();

    expect(client410.status).toBe("error");
    expect(onError410).toHaveBeenCalledTimes(1);
    expect(onError410).toHaveBeenCalledWith("ROOM_CLOSED", expect.any(String));
    expect(String(onError410.mock.calls[0]?.[1] ?? "")).not.toMatch(/[\u0590-\u05FF]/);
    expect(onHostDisconnected410).not.toHaveBeenCalled();
    expect(peerFactory).not.toHaveBeenCalled();
    expect(closedEvents).toContainEqual(
      expect.objectContaining({
        kind: "relay_open_failed",
        mode: "relay",
        httpStatus: 410,
        errorCode: "ROOM_CLOSED",
        terminalStatus: "error",
      }),
    );
    expect(closedEvents.filter((e) => e.kind === "offline")).toHaveLength(0);
    client410.dispose();

    // 2. Pre-join HTTP 404 ROOM_NOT_FOUND (no PeerJS fallback)
    const notFoundEvents: TransportDiagnosticEvent[] = [];
    const onError404 = vi.fn();
    const onHostDisconnected404 = vi.fn();
    const fetch404: FetchLike = async () =>
      new Response(JSON.stringify({ ok: false, error: "ROOM_NOT_FOUND" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });

    const client404 = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: onError404,
        onHostDisconnected: onHostDisconnected404,
      },
      {
        peerFactory,
        broadcastChannelFactory: () => null,
        relayFetch: fetch404,
        relayPollIntervalMs: 100,
        localProbeTimeoutMs: 5,
        onDiagnostic: (e) => notFoundEvents.push(e),
      },
    );

    client404.connect("NF404", "p_pre404", "Dan");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(20);
    await flushAsync();

    expect(client404.status).toBe("error");
    expect(onError404).toHaveBeenCalledTimes(1);
    expect(onError404).toHaveBeenCalledWith("ROOM_NOT_FOUND", expect.any(String));
    expect(String(onError404.mock.calls[0]?.[1] ?? "")).not.toMatch(/[\u0590-\u05FF]/);
    expect(onHostDisconnected404).not.toHaveBeenCalled();
    expect(peerFactory).not.toHaveBeenCalled();
    expect(notFoundEvents).toContainEqual(
      expect.objectContaining({
        kind: "relay_open_failed",
        mode: "relay",
        httpStatus: 404,
        errorCode: "ROOM_NOT_FOUND",
        terminalStatus: "error",
      }),
    );
    expect(notFoundEvents.filter((e) => e.kind === "offline")).toHaveLength(0);
    client404.dispose();
  });

  it("routes pre-join client_poll and client_send HTTP 410/404 before JOIN_ACK to onError and stops polling", async () => {
    // 1. Pre-join client_poll 410 ROOM_CLOSED
    let pollCount410 = 0;
    const poll410Events: TransportDiagnosticEvent[] = [];
    const onErrorPoll410 = vi.fn();
    const onHostDisconnectedPoll410 = vi.fn();
    const fetchPoll410: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
      if (body.action === "client_send") {
        return new Response(JSON.stringify({ ok: true, clientToken: "tok_pre_poll_410" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (body.action === "client_poll") {
        pollCount410 += 1;
        return new Response(JSON.stringify({ ok: false, error: "ROOM_CLOSED" }), {
          status: 410,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const clientPoll410 = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: onErrorPoll410,
        onHostDisconnected: onHostDisconnectedPoll410,
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: fetchPoll410,
        relayPollIntervalMs: 100,
        localProbeTimeoutMs: 5,
        onDiagnostic: (e) => poll410Events.push(e),
      },
    );

    clientPoll410.connect("PL410", "p_poll410", "Maya");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(120);
    await flushAsync();

    expect(clientPoll410.status).toBe("error");
    expect(onErrorPoll410).toHaveBeenCalledTimes(1);
    expect(onErrorPoll410).toHaveBeenCalledWith("ROOM_CLOSED", expect.any(String));
    expect(onHostDisconnectedPoll410).not.toHaveBeenCalled();
    expect(poll410Events).toContainEqual(
      expect.objectContaining({
        kind: "relay_open_failed",
        httpStatus: 410,
        errorCode: "ROOM_CLOSED",
      }),
    );
    const pollsAfterFail = pollCount410;
    await vi.advanceTimersByTimeAsync(500);
    await flushAsync();
    expect(pollCount410).toBe(pollsAfterFail);
    clientPoll410.dispose();

    // 2. Pre-join client_poll 404 ROOM_NOT_FOUND
    const onErrorPoll404 = vi.fn();
    const onHostDisconnectedPoll404 = vi.fn();
    const fetchPoll404: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
      if (body.action === "client_send") {
        return new Response(JSON.stringify({ ok: true, clientToken: "tok_pre_poll_404" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (body.action === "client_poll") {
        return new Response(JSON.stringify({ ok: false, error: "ROOM_NOT_FOUND" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const clientPoll404 = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: onErrorPoll404,
        onHostDisconnected: onHostDisconnectedPoll404,
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: fetchPoll404,
        relayPollIntervalMs: 100,
        localProbeTimeoutMs: 5,
      },
    );

    clientPoll404.connect("PL404", "p_poll404", "Ori");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(120);
    await flushAsync();

    expect(clientPoll404.status).toBe("error");
    expect(onErrorPoll404).toHaveBeenCalledTimes(1);
    expect(onErrorPoll404).toHaveBeenCalledWith("ROOM_NOT_FOUND", expect.any(String));
    expect(onHostDisconnectedPoll404).not.toHaveBeenCalled();
    clientPoll404.dispose();

    // 3. Post-join client_send (submitGuess) 410 ROOM_CLOSED still enters terminal offline without onError
    const onErrorSend410 = vi.fn();
    const onHostDisconnectedSend410 = vi.fn();
    let sentJoinAck = false;
    const fetchSend410: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        action?: string;
        payload?: { type?: string };
      };
      if (body.action === "client_send" && body.payload?.type === "JOIN") {
        return new Response(JSON.stringify({ ok: true, clientToken: "tok_post_send_410" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (body.action === "client_poll" && !sentJoinAck) {
        sentJoinAck = true;
        return new Response(
          JSON.stringify({
            ok: true,
            messages: [
              {
                id: "ack_send_410",
                seq: 1,
                payload: {
                  type: "JOIN_ACK",
                  playerId: "p_send410",
                  accepted: true,
                  assignedNickname: "Yael",
                  room: sanitizeRoomForPeer(makeRoom("SN410"), "p_send410"),
                },
              },
            ],
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      if (body.action === "client_send") {
        return new Response(JSON.stringify({ ok: false, error: "ROOM_CLOSED" }), {
          status: 410,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true, messages: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const clientSend410 = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: onErrorSend410,
        onHostDisconnected: onHostDisconnectedSend410,
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: fetchSend410,
        relayPollIntervalMs: 100,
        localProbeTimeoutMs: 5,
      },
    );

    clientSend410.connect("SN410", "p_send410", "Yael");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(120);
    await flushAsync();
    expect(clientSend410.status).toBe("ready");

    const sent = await clientSend410.submitGuess(1, "נועה");
    expect(sent).toBe(false);
    expect(clientSend410.status).toBe("offline");
    expect(clientSend410.reconnectState.reason).toBe("room_closed");
    expect(onHostDisconnectedSend410).toHaveBeenCalledTimes(1);
    expect(onErrorSend410).not.toHaveBeenCalled();
    clientSend410.dispose();
  });

  it("routes pre-join SSE room_closed/410/404 to onError while preserving post-join SSE room_closed terminal offline", async () => {
    // 1. Pre-join SSE HTTP 410 terminal error before JOIN_ACK
    const sse410Events: TransportDiagnosticEvent[] = [];
    const onErrorSse410 = vi.fn();
    const onHostDisconnectedSse410 = vi.fn();
    const fetchSse410: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes("/api/room/stream")) {
        return new Response(JSON.stringify({ ok: false, error: "ROOM_CLOSED" }), {
          status: 410,
          headers: { "Content-Type": "application/json" },
        });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
      if (body.action === "client_send") {
        return new Response(JSON.stringify({ ok: true, clientToken: "tok_sse_pre410" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true, messages: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const clientSse410 = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: onErrorSse410,
        onHostDisconnected: onHostDisconnectedSse410,
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: fetchSse410,
        relayStreamEndpoint: "/api/room/stream",
        relayPollIntervalMs: 500,
        localProbeTimeoutMs: 5,
        onDiagnostic: (e) => sse410Events.push(e),
      },
    );

    clientSse410.connect("SS410", "p_sse410", "Tal");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(20);
    await flushAsync();

    expect(clientSse410.status).toBe("error");
    expect(onErrorSse410).toHaveBeenCalledTimes(1);
    expect(onErrorSse410).toHaveBeenCalledWith("ROOM_CLOSED", expect.any(String));
    expect(onHostDisconnectedSse410).not.toHaveBeenCalled();
    expect(sse410Events).toContainEqual(
      expect.objectContaining({
        kind: "relay_open_failed",
        httpStatus: 410,
        errorCode: "ROOM_CLOSED",
      }),
    );
    clientSse410.dispose();

    // 2. Pre-join SSE room_closed frame before JOIN_ACK
    const onErrorSseEvent = vi.fn();
    const onHostDisconnectedSseEvent = vi.fn();
    const encoder = new TextEncoder();
    const fetchSseEvent: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes("/api/room/stream")) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('event: room_closed\ndata: {"reason":"closed"}\n\n'));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
      if (body.action === "client_send") {
        return new Response(JSON.stringify({ ok: true, clientToken: "tok_sse_evt410" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true, messages: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const clientSseEvent = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: onErrorSseEvent,
        onHostDisconnected: onHostDisconnectedSseEvent,
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: fetchSseEvent,
        relayStreamEndpoint: "/api/room/stream",
        relayPollIntervalMs: 500,
        localProbeTimeoutMs: 5,
      },
    );

    clientSseEvent.connect("SE410", "p_sse_evt", "Gil");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(20);
    await flushAsync();

    expect(clientSseEvent.status).toBe("error");
    expect(onErrorSseEvent).toHaveBeenCalledTimes(1);
    expect(onErrorSseEvent).toHaveBeenCalledWith("ROOM_CLOSED", expect.any(String));
    expect(onHostDisconnectedSseEvent).not.toHaveBeenCalled();
    clientSseEvent.dispose();

    // 3. Post-join SSE room_closed frame still enters terminal offline with zero retries and no onError
    const onErrorPostJoinSse = vi.fn();
    const onHostDisconnectedPostJoinSse = vi.fn();
    const controllerHolder: { current: ReadableStreamDefaultController<Uint8Array> | null } = {
      current: null,
    };
    const fetchPostJoinSse: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes("/api/room/stream")) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controllerHolder.current = controller;
            const joinAckFrame = JSON.stringify({
              messages: [
                {
                  id: "ack_1",
                  seq: 1,
                  payload: {
                    type: "JOIN_ACK",
                    playerId: "p_post_sse",
                    accepted: true,
                    assignedNickname: "Gal",
                    room: sanitizeRoomForPeer(makeRoom("SP410"), "p_post_sse"),
                  },
                },
              ],
            });
            controller.enqueue(encoder.encode(`event: outbox\ndata: ${joinAckFrame}\n\n`));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
      if (body.action === "client_send") {
        return new Response(JSON.stringify({ ok: true, clientToken: "tok_sse_post410" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true, messages: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const clientPostJoinSse = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: onErrorPostJoinSse,
        onHostDisconnected: onHostDisconnectedPostJoinSse,
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: fetchPostJoinSse,
        relayStreamEndpoint: "/api/room/stream",
        relayPollIntervalMs: 500,
        localProbeTimeoutMs: 5,
        maxReconnectAttempts: 3,
      },
    );

    clientPostJoinSse.connect("SP410", "p_post_sse", "Gal");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(20);
    await flushAsync();
    expect(clientPostJoinSse.status).toBe("ready");

    controllerHolder.current?.enqueue(
      encoder.encode('event: room_closed\ndata: {"reason":"closed"}\n\n'),
    );
    await flushAsync();

    expect(clientPostJoinSse.status).toBe("offline");
    expect(clientPostJoinSse.reconnectState).toEqual({
      state: "offline",
      attempt: 0,
      maxAttempts: 3,
      reason: "room_closed",
    });
    expect(onHostDisconnectedPostJoinSse).toHaveBeenCalledTimes(1);
    expect(onErrorPostJoinSse).not.toHaveBeenCalled();
    clientPostJoinSse.dispose();
  });
});
