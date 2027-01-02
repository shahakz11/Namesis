import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sanitizeRoomForPeer } from "@/engine/room";
import {
  __resetDiagnosticsForTests,
  type DiagnosticRecord,
  registerDiagnosticSink,
} from "@/telemetry/diagnostics";
import { createTransportDiagnosticBridge } from "@/telemetry/transportDiagnostics";
import { resetMemoryStoreForTests } from "../../server/room";
import { flushAsync, makeRelayFetch, makeRoom } from "../../tests/helpers/relayTestHarness";
import { createClientTransport } from "./clientTransport";
import { createHostTransport } from "./hostTransport";
import {
  BROADCAST_CHANNEL_NAME,
  type FetchLike,
  type PeerLike,
  postRelayJsonWithTiming,
  type TransportDiagnosticEvent,
} from "./protocol";

describe("Transport diagnostic bus & relay telemetry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetMemoryStoreForTests();
  });

  it("host emits fallback_to_peer with HTTP status, reason, RTT, and hashed room ID on non-JSON 502", async () => {
    const sinkEvents: TransportDiagnosticEvent[] = [];
    const mockPeer: PeerLike = {
      id: "namesis-FB502",
      connect: () => {
        throw new Error("unused");
      },
      destroy: vi.fn(),
      on: vi.fn(),
    };

    const failingRelayFetch: FetchLike = async () => {
      vi.setSystemTime(Date.now() + 35);
      return new Response("<html>Bad Gateway</html>", {
        status: 502,
        headers: { "Content-Type": "text/html" },
      });
    };

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: () => ({ accepted: true }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => mockPeer,
        broadcastChannelFactory: () => null,
        relayFetch: failingRelayFetch,
        onDiagnostic: (ev) => {
          sinkEvents.push(ev);
        },
      },
    );

    host.start("FB502");
    await flushAsync();

    const events = host.getDiagnostics?.() ?? [];
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "fallback_to_peer",
        role: "host",
        mode: "relay",
        reason: "relay_http_error",
        httpStatus: 502,
        rttMs: 35,
        hasRoomCode: true,
        roomIdHash: expect.stringMatching(/^r_[0-9a-f]{16}$/),
      }),
    );
    expect(sinkEvents).toEqual(events);
    expect(JSON.stringify(events)).not.toContain("FB502");

    host.dispose();
    expect(host.getDiagnostics?.()).toEqual([]);
  });

  it("host emits room_rotation on 409 conflict, relay_open_failed + offline on structured error, and relay_poll_failed + offline on poll outage", async () => {
    let openAttempt = 0;
    const conflictThenFailFetch: FetchLike = async () => {
      openAttempt += 1;
      vi.setSystemTime(Date.now() + 20);
      if (openAttempt === 1) {
        return new Response(JSON.stringify({ ok: false, error: "ROOM_CONFLICT" }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: false, error: "RELAY_SATURATED" }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    };

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: () => ({ accepted: true }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: conflictThenFailFetch,
        generateRoomCode: () => "CF409",
      },
    );

    host.start("CF408");
    await flushAsync();

    const openEvents = host.getDiagnostics?.() ?? [];
    expect(openEvents).toContainEqual(
      expect.objectContaining({
        kind: "room_rotation",
        role: "host",
        mode: "relay",
        reason: "relay_conflict",
        httpStatus: 409,
        rttMs: 20,
      }),
    );
    expect(openEvents).toContainEqual(
      expect.objectContaining({
        kind: "relay_open_failed",
        role: "host",
        mode: "relay",
        httpStatus: 503,
        errorCode: "RELAY_SATURATED",
        rttMs: 20,
        terminalStatus: "offline",
      }),
    );
    expect(openEvents).toContainEqual(
      expect.objectContaining({
        kind: "offline",
        role: "host",
        mode: "relay",
        reason: "relay_open_failed",
        httpStatus: 503,
        errorCode: "RELAY_SATURATED",
      }),
    );
    expect(JSON.stringify(openEvents)).not.toContain("CF408");
    expect(JSON.stringify(openEvents)).not.toContain("CF409");
    host.dispose();

    // Poll failure -> offline after consecutive errors
    let pollCalls = 0;
    const pollFailFetch: FetchLike = async (input, init) => {
      if (input.endsWith("/stream")) {
        return new Response(null, { status: 405 });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
      vi.setSystemTime(Date.now() + 15);
      if (body.action === "host_open") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      pollCalls += 1;
      return new Response("Gateway Timeout", { status: 504 });
    };

    const pollHost = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: () => ({ accepted: true }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: pollFailFetch,
        relayPollIntervalMs: 50,
        relayReconnectingErrors: 1,
        relayMaxConsecutiveErrors: 2,
      },
    );

    pollHost.start("PL504");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(120);
    await flushAsync();

    expect(pollCalls).toBeGreaterThanOrEqual(2);
    const pollEvents = pollHost.getDiagnostics?.() ?? [];
    expect(pollEvents).toContainEqual(
      expect.objectContaining({
        kind: "relay_poll_failed",
        role: "host",
        mode: "relay",
        httpStatus: 504,
        rttMs: 15,
        consecutiveErrors: 2,
      }),
    );
    expect(pollEvents).toContainEqual(
      expect.objectContaining({
        kind: "offline",
        role: "host",
        mode: "relay",
        reason: "relay_poll_failed",
        httpStatus: 504,
      }),
    );
    const serializedPoll = JSON.stringify(pollEvents);
    expect(serializedPoll).not.toContain("PL504");
    if (pollHost.relayHostToken) {
      expect(serializedPoll).not.toContain(pollHost.relayHostToken);
    }
    pollHost.dispose();
  });

  it("client emits fallback_to_peer on relay 503 and offline on relay room_closed with zero PII/token leaks", async () => {
    const mockPeer: PeerLike = {
      id: "client-fallback-peer",
      connect: () => {
        throw new Error("unused");
      },
      destroy: vi.fn(),
      on: vi.fn(),
    };

    const failingFetch: FetchLike = async () => {
      vi.setSystemTime(Date.now() + 42);
      return new Response("Service Unavailable", { status: 503 });
    };

    const fallbackClient = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: () => mockPeer,
        broadcastChannelFactory: () => null,
        relayFetch: failingFetch,
        localProbeTimeoutMs: 5,
      },
    );

    fallbackClient.connect("CL503", "p_fb", "PrivatePlayerName");
    await flushAsync();

    const fbEvents = fallbackClient.getDiagnostics?.() ?? [];
    expect(fbEvents).toContainEqual(
      expect.objectContaining({
        kind: "fallback_to_peer",
        role: "client",
        mode: "relay",
        reason: "relay_http_error",
        httpStatus: 503,
        rttMs: 42,
        hasRoomCode: true,
      }),
    );
    const serializedFb = JSON.stringify(fbEvents);
    expect(serializedFb).not.toContain("CL503");
    expect(serializedFb).not.toContain("PrivatePlayerName");
    fallbackClient.dispose();

    // Active relay room closed -> client emits offline with room_closed and zero secret tokens
    const baseFetch = makeRelayFetch();
    let capturedClientToken = "";
    const spyingFetch: FetchLike = async (input, init) => {
      const res = await baseFetch(input, init);
      const cloned = res.clone();
      try {
        const data = (await cloned.json()) as { clientToken?: string };
        if (typeof data.clientToken === "string") {
          capturedClientToken = data.clientToken;
        }
      } catch {
        // benign-catch: non-JSON response in spy wrapper is ignored
      }
      return res;
    };

    const room = makeRoom("RLY77");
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
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: spyingFetch,
        relayPollIntervalMs: 50,
      },
    );
    host.start("RLY77");
    await flushAsync();
    const hostToken = host.relayHostToken;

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
        relayFetch: spyingFetch,
        relayPollIntervalMs: 50,
        localProbeTimeoutMs: 5,
      },
    );

    client.connect("RLY77", "p_closed", "SecretAlias");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(120);
    await flushAsync();
    expect(client.status).toBe("ready");
    expect(capturedClientToken.length).toBeGreaterThan(0);

    // Host closes the room -> client poll receives 410 ROOM_CLOSED -> offline
    host.dispose();
    await flushAsync();
    await vi.advanceTimersByTimeAsync(80);
    await flushAsync();

    const clientEvents = client.getDiagnostics?.() ?? [];
    expect(clientEvents).toContainEqual(
      expect.objectContaining({
        kind: "offline",
        role: "client",
        mode: "relay",
        reason: "room_closed",
        httpStatus: 410,
        errorCode: "ROOM_CLOSED",
      }),
    );
    const serialized = JSON.stringify(clientEvents);
    expect(serialized).not.toContain("RLY77");
    expect(serialized).not.toContain("SecretAlias");
    expect(serialized).not.toContain(hostToken);
    expect(serialized).not.toContain(capturedClientToken);

    client.dispose();
  });

  it("postRelayJsonWithTiming sends X-Request-Id, captures server X-Request-Id, and propagates requestId + roomIdHash on failure events", async () => {
    // 1. Sends a safe client-generated X-Request-Id and prefers server-echoed X-Request-Id
    let capturedOutboundHeader: string | null = null;
    const echoFetch: FetchLike = async (_input, init) => {
      const headers = new Headers(init?.headers);
      capturedOutboundHeader = headers.get("x-request-id");
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "X-Request-Id": "srv-req-echo-98765",
        },
      });
    };

    const okResult = await postRelayJsonWithTiming(echoFetch, "/api/room", {
      action: "host_open",
    });
    expect(capturedOutboundHeader).toMatch(/^req_[A-Za-z0-9._-]+$/);
    expect(okResult.requestId).toBe("srv-req-echo-98765");
    expect(okResult.httpStatus).toBe(200);

    // 2. Preserves client-generated X-Request-Id when the network request throws (response lost)
    let lostOutboundHeader: string | null = null;
    const throwingFetch: FetchLike = async (_input, init) => {
      const headers = new Headers(init?.headers);
      lostOutboundHeader = headers.get("x-request-id");
      throw new TypeError("Failed to fetch");
    };
    const lostResult = await postRelayJsonWithTiming(throwingFetch, "/api/room", {
      action: "host_poll",
    });
    expect(lostResult.response).toBeNull();
    expect(lostOutboundHeader).toMatch(/^req_[A-Za-z0-9._-]+$/);
    expect(lostResult.requestId).toBe(lostOutboundHeader);

    // 3. Transport failure diagnostics carry both server X-Request-Id and roomIdHash
    const failingOpenFetch: FetchLike = async () =>
      new Response(JSON.stringify({ ok: false, error: "RELAY_OVERLOADED" }), {
        status: 503,
        headers: {
          "Content-Type": "application/json",
          "X-Request-Id": "srv-open-fail-503",
        },
      });

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: () => ({ accepted: true }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: failingOpenFetch,
      },
    );
    host.start("REQ53");
    await flushAsync();

    const hostEvents = host.getDiagnostics?.() ?? [];
    expect(hostEvents).toContainEqual(
      expect.objectContaining({
        kind: "relay_open_failed",
        httpStatus: 503,
        errorCode: "RELAY_OVERLOADED",
        requestId: "srv-open-fail-503",
        roomIdHash: expect.stringMatching(/^r_[0-9a-f]{16}$/),
      }),
    );
    expect(hostEvents).toContainEqual(
      expect.objectContaining({
        kind: "offline",
        reason: "relay_open_failed",
        httpStatus: 503,
        requestId: "srv-open-fail-503",
        roomIdHash: expect.stringMatching(/^r_[0-9a-f]{16}$/),
      }),
    );
    host.dispose();

    // 4. Client fallback_to_peer carries server X-Request-Id and roomIdHash
    const mockPeer: PeerLike = {
      id: "client-req-fb",
      connect: () => {
        throw new Error("unused");
      },
      destroy: vi.fn(),
      on: vi.fn(),
    };
    const clientFallbackFetch: FetchLike = async () =>
      new Response("Bad Gateway", {
        status: 502,
        headers: { "X-Request-Id": "srv-client-fb-502" },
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
        peerFactory: () => mockPeer,
        broadcastChannelFactory: () => null,
        relayFetch: clientFallbackFetch,
        localProbeTimeoutMs: 5,
      },
    );
    client.connect("FB502", "p_req", "Tester");
    await flushAsync();

    const fbEvents = client.getDiagnostics?.() ?? [];
    expect(fbEvents).toContainEqual(
      expect.objectContaining({
        kind: "fallback_to_peer",
        httpStatus: 502,
        requestId: "srv-client-fb-502",
        roomIdHash: expect.stringMatching(/^r_[0-9a-f]{16}$/),
      }),
    );
    client.dispose();
  });
});

describe("Normalized relay errorCode parsing and bridged transport diagnostics", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    __resetDiagnosticsForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetMemoryStoreForTests();
  });

  it("emits sanitized errorCode across all nine non-OK relay handlers and stays safe on non-JSON bodies", async () => {
    // 1. Client handlers: client_send, client_poll, submitGuess
    let clientSendFailMode: "json" | "non_json" | "ok" = "ok";
    let clientPollFailMode: "json" | "non_json" | "ok" = "ok";
    let submitGuessFailMode: "json" | "non_json" | "ok" = "ok";
    let clientSendCount = 0;

    const clientFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        action?: string;
        payload?: { type?: string };
      };
      if (body.action === "client_send") {
        clientSendCount += 1;
        if (clientSendCount === 1) {
          return new Response(JSON.stringify({ ok: true, clientToken: "ctok_err_1" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (body.payload?.type === "SUBMIT_GUESS") {
          if (submitGuessFailMode === "json") {
            return new Response(JSON.stringify({ ok: false, error: "PAYLOAD_TOO_LARGE" }), {
              status: 413,
              headers: { "Content-Type": "application/json" },
            });
          }
          if (submitGuessFailMode === "non_json") {
            return new Response("<html>Bad Gateway</html>", { status: 502 });
          }
        }
        if (clientSendFailMode === "json") {
          return new Response(JSON.stringify({ ok: false, error: "RATE_LIMITED" }), {
            status: 429,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (clientSendFailMode === "non_json") {
          return new Response("Service Unavailable", { status: 503 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (body.action === "client_poll") {
        if (clientPollFailMode === "json") {
          return new Response(JSON.stringify({ ok: false, error: "INVALID_CLIENT_TOKEN" }), {
            status: 403,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (clientPollFailMode === "non_json") {
          return new Response("Gateway Timeout", { status: 504 });
        }
        return new Response(
          JSON.stringify({
            ok: true,
            messages: [
              {
                id: "m_ack_1",
                seq: 1,
                payload: {
                  type: "JOIN_ACK",
                  accepted: true,
                  playerId: "p_err_1",
                  assignedNickname: "Dana",
                  room: sanitizeRoomForPeer(makeRoom("ERR01"), "p_err_1"),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const clientEvents: TransportDiagnosticEvent[] = [];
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
        broadcastChannelFactory: () => null,
        relayFetch: clientFetch,
        relayPollIntervalMs: 100,
        onDiagnostic: (ev) => clientEvents.push(ev),
      },
    );

    client.connect("ERR01", "p_err_1", "Dana");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(200);
    await flushAsync();
    expect(client.status).toBe("ready");

    // client_send JSON error + non-JSON error
    clientSendFailMode = "json";
    client.sendReaction?.("🔥");
    await flushAsync();
    clientSendFailMode = "non_json";
    client.sendReaction?.("👏");
    await flushAsync();
    clientSendFailMode = "ok";

    // submitGuess JSON error + non-JSON error
    submitGuessFailMode = "json";
    const guessRes1 = await client.submitGuess(1, "דנה");
    expect(guessRes1).toBe(false);
    submitGuessFailMode = "non_json";
    const guessRes2 = await client.submitGuess(1, "יעל");
    expect(guessRes2).toBe(false);
    submitGuessFailMode = "ok";

    // client_poll JSON error + non-JSON error
    clientPollFailMode = "json";
    await vi.advanceTimersByTimeAsync(100);
    await flushAsync();
    clientPollFailMode = "non_json";
    await vi.advanceTimersByTimeAsync(100);
    await flushAsync();
    client.dispose();

    const clientWriteFailures = clientEvents.filter(
      (e): e is Extract<TransportDiagnosticEvent, { kind: "relay_write_failed" }> =>
        e.kind === "relay_write_failed",
    );
    expect(clientWriteFailures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "client_send",
          httpStatus: 429,
          errorCode: "RATE_LIMITED",
        }),
        expect.objectContaining({
          action: "client_send",
          httpStatus: 503,
        }),
        expect.objectContaining({
          action: "client_send",
          httpStatus: 413,
          errorCode: "PAYLOAD_TOO_LARGE",
        }),
        expect.objectContaining({
          action: "client_send",
          httpStatus: 502,
        }),
      ]),
    );
    expect(clientWriteFailures.find((e) => e.httpStatus === 503)?.errorCode).toBeUndefined();
    expect(clientWriteFailures.find((e) => e.httpStatus === 502)?.errorCode).toBeUndefined();

    const clientPollFailures = clientEvents.filter(
      (e): e is Extract<TransportDiagnosticEvent, { kind: "relay_poll_failed" }> =>
        e.kind === "relay_poll_failed",
    );
    expect(clientPollFailures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          httpStatus: 403,
          errorCode: "INVALID_CLIENT_TOKEN",
        }),
        expect.objectContaining({
          httpStatus: 504,
          errorCode: undefined,
        }),
      ]),
    );

    // 2. Host handlers: host_send, host_broadcast, host_broadcast_reaction, host_poll, host_transfer, host_leave
    const hostActionModes: Record<string, "ok" | "json" | "non_json"> = {
      host_send: "json",
      host_broadcast: "json",
      host_broadcast_reaction: "json",
      host_poll: "ok",
      host_transfer: "json",
      host_leave: "json",
    };
    let hostPollCalls = 0;

    const hostFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
      const action = body.action ?? "";
      if (action === "host_open") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (action === "host_poll") {
        hostPollCalls += 1;
        if (hostPollCalls === 1) {
          return new Response(
            JSON.stringify({
              ok: true,
              messages: [
                {
                  id: "in_join_1",
                  seq: 1,
                  senderId: "sender_1",
                  payload: {
                    type: "JOIN",
                    playerId: "p_h1",
                    nickname: "Avi",
                  },
                },
              ],
              presence: { sender_1: Date.now() },
            }),
            { status: 200 },
          );
        }
        if (hostActionModes["host_poll"] === "json") {
          return new Response(JSON.stringify({ ok: false, error: "STORE_UNAVAILABLE" }), {
            status: 503,
          });
        }
        if (hostActionModes["host_poll"] === "non_json") {
          return new Response("Bad Gateway", { status: 502 });
        }
        return new Response(JSON.stringify({ ok: true, messages: [], presence: {} }), {
          status: 200,
        });
      }
      const mode = hostActionModes[action] ?? "ok";
      if (mode === "json") {
        return new Response(JSON.stringify({ ok: false, error: `${action.toUpperCase()}_ERR` }), {
          status: 500,
        });
      }
      if (mode === "non_json") {
        return new Response("<html>502</html>", { status: 502 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const hostEvents: TransportDiagnosticEvent[] = [];
    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({
          accepted: true,
          assignedNickname: nick || "Avi",
          room: sanitizeRoomForPeer(makeRoom("HERR1"), _id),
        }),
        onClientSubmit: vi.fn(),
        onClientReaction: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        broadcastChannelFactory: () => null,
        relayFetch: hostFetch,
        relayPollIntervalMs: 100,
        onDiagnostic: (ev) => hostEvents.push(ev),
      },
    );

    host.start("HERR1");
    await flushAsync();
    expect(host.status).toBe("ready");

    // host_send already fired on JOIN above; explicitly trigger host_broadcast and host_broadcast_reaction
    host.broadcast(makeRoom("HERR1"), sanitizeRoomForPeer);
    host.broadcastReaction?.({
      playerId: "p_h1",
      nickname: "Avi",
      avatarEmoji: "🦊",
      avatarColor: "orange",
      emoji: "🔥",
      sentAt: Date.now(),
    });
    await flushAsync();

    // host_poll JSON error + non-JSON error
    hostActionModes["host_poll"] = "json";
    await vi.advanceTimersByTimeAsync(100);
    await flushAsync();
    hostActionModes["host_poll"] = "non_json";
    await vi.advanceTimersByTimeAsync(100);
    await flushAsync();
    hostActionModes["host_poll"] = "ok";

    // host_transfer JSON error + non-JSON error
    const transfer1 = await host.transferHost?.("p_h1");
    expect(transfer1).toEqual({ ok: false });
    hostActionModes["host_transfer"] = "non_json";
    const transfer2 = await host.transferHost?.("p_h1");
    expect(transfer2).toEqual({ ok: false });

    // host_leave JSON error
    const leave1 = await host.leaveRoom?.({ handoff: true });
    expect(leave1).toBe(false);
    host.dispose();

    const hostWriteFailures = hostEvents.filter(
      (e): e is Extract<TransportDiagnosticEvent, { kind: "relay_write_failed" }> =>
        e.kind === "relay_write_failed",
    );
    expect(hostWriteFailures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "host_send",
          httpStatus: 500,
          errorCode: "HOST_SEND_ERR",
        }),
        expect.objectContaining({
          action: "host_broadcast",
          httpStatus: 500,
          errorCode: "HOST_BROADCAST_ERR",
        }),
        expect.objectContaining({
          action: "host_broadcast_reaction",
          httpStatus: 500,
          errorCode: "HOST_BROADCAST_REACTION_ERR",
        }),
      ]),
    );

    const hostPollFailures = hostEvents.filter(
      (e): e is Extract<TransportDiagnosticEvent, { kind: "relay_poll_failed" }> =>
        e.kind === "relay_poll_failed",
    );
    expect(hostPollFailures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ httpStatus: 503, errorCode: "STORE_UNAVAILABLE" }),
        expect.objectContaining({ httpStatus: 502, errorCode: undefined }),
      ]),
    );

    const hostFailovers = hostEvents.filter(
      (e): e is Extract<TransportDiagnosticEvent, { kind: "host_failover" }> =>
        e.kind === "host_failover",
    );
    expect(hostFailovers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "host_transfer",
          ok: false,
          httpStatus: 500,
          errorCode: "HOST_TRANSFER_ERR",
        }),
        expect.objectContaining({
          action: "host_transfer",
          ok: false,
          httpStatus: 502,
        }),
        expect.objectContaining({
          action: "host_leave",
          ok: false,
          httpStatus: 500,
          errorCode: "HOST_LEAVE_ERR",
        }),
      ]),
    );
    expect(
      hostFailovers.find((e) => e.action === "host_transfer" && e.httpStatus === 502)?.errorCode,
    ).toBeUndefined();
  });

  it("emits zero network.relay_post diagnostics on thrown fetch, one caller diagnostic with roomIdHash/requestId, and stays silent on host_close abort", async () => {
    const records: DiagnosticRecord[] = [];
    registerDiagnosticSink((record) => records.push(record));

    let failWrites = false;
    let abortClose = false;
    const hostFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
      if (body.action === "host_open") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (body.action === "host_poll") {
        return new Response(JSON.stringify({ ok: true, messages: [], presence: {} }), {
          status: 200,
        });
      }
      if (body.action === "host_close" && abortClose) {
        const abortErr = new Error("Aborted");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      if (failWrites) {
        throw new TypeError("Failed to fetch");
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const bridge = createTransportDiagnosticBridge({
      throttleWindowMs: 10_000,
      attachLifecycleListeners: false,
    });

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: () => ({ accepted: false, reason: "full" }),
        onClientSubmit: vi.fn(),
        onClientReaction: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        broadcastChannelFactory: () => null,
        relayFetch: hostFetch,
        relayPollIntervalMs: 60_000,
        onDiagnostic: bridge.onDiagnostic,
      },
    );

    host.start("SNGL1");
    await flushAsync();
    expect(host.status).toBe("ready");
    expect(records).toHaveLength(0);

    // Thrown fetch during host_transfer -> 0 network.relay_post, exactly 1 host_failover with roomIdHash + requestId
    failWrites = true;
    const transferred = await host.transferHost?.("p_missing");
    expect(transferred).toEqual({ ok: false });
    expect(records.filter((r) => r.scope === "network.relay_post")).toHaveLength(0);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      scope: "network.transport.host",
      metadata: {
        failureStage: "host_failover",
        action: "host_transfer",
        errorCode: "NETWORK_ERROR",
        roomIdHash: expect.stringMatching(/^r_[0-9a-f]{16}$/),
        requestId: expect.stringMatching(/^req_/),
      },
    });

    // Fire-and-forget host_close abort on dispose emits zero additional diagnostic events
    records.length = 0;
    abortClose = true;
    host.dispose();
    await flushAsync();
    expect(records).toHaveLength(0);

    bridge.dispose();
  });

  it("routes former direct reportDiagnostic paths through onDiagnostic with roomIdHash and 10s burst throttling", async () => {
    const records: DiagnosticRecord[] = [];
    registerDiagnosticSink((record) => records.push(record));

    let currentNow = 10_000;
    const bridge = createTransportDiagnosticBridge({
      throttleWindowMs: 10_000,
      now: () => currentNow,
      attachLifecycleListeners: false,
    });

    // Client peer_init throw -> routes through transport_error with roomIdHash and obeys 10s throttle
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
        broadcastChannelFactory: () => ({
          name: BROADCAST_CHANNEL_NAME,
          onmessage: null,
          postMessage: () => {
            throw new Error("Broadcast probe failed");
          },
          close: vi.fn(),
        }),
        peerFactory: () => {
          throw new TypeError("PeerJS init boom");
        },
        relayFetch: null,
        reconnectBaseDelayMs: 50,
        maxReconnectAttempts: 3,
        onDiagnostic: bridge.onDiagnostic,
      },
    );

    client.connect("THRT1", "p_t1", "Noa");
    await flushAsync();

    const probeRecords = records.filter((r) => r.metadata.failureStage === "broadcast_probe");
    expect(probeRecords).toHaveLength(1);
    expect(probeRecords[0]).toMatchObject({
      scope: "network.transport.client",
      level: "debug",
      metadata: {
        failureStage: "broadcast_probe",
        transportMode: "local",
        roomIdHash: expect.stringMatching(/^r_[0-9a-f]{16}$/),
      },
    });

    const peerInitBefore = records.filter((r) => r.metadata.failureStage === "peer_init");
    expect(peerInitBefore).toHaveLength(1);
    expect(peerInitBefore[0]).toMatchObject({
      scope: "network.transport.client",
      level: "warn",
      metadata: {
        failureStage: "peer_init",
        transportMode: "peer",
        roomIdHash: expect.stringMatching(/^r_[0-9a-f]{16}$/),
      },
    });

    // Second peer_init within 10s throttle window is suppressed
    client.reconnect?.();
    await flushAsync();
    expect(records.filter((r) => r.metadata.failureStage === "peer_init")).toHaveLength(1);

    // Advance clock past 10s throttle window -> next peer_init emits
    currentNow += 10_001;
    client.reconnect?.();
    await flushAsync();
    expect(records.filter((r) => r.metadata.failureStage === "peer_init")).toHaveLength(2);

    // Zero direct legacy scopes ever emitted
    expect(
      records.filter(
        (r) =>
          r.scope === "network.client_transport" ||
          r.scope === "network.host_transport" ||
          r.scope === "network.relay_post",
      ),
    ).toHaveLength(0);

    client.dispose();
    bridge.dispose();
  });
});
