import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sanitizeRoomForPeer } from "@/engine/room";
import { DEFAULT_GAME_SETTINGS, type RoomState } from "@/types";
import { createClientTransport } from "./clientTransport";
import { createHostTransport } from "./hostTransport";
import {
  DEFAULT_RELAY_POLL_INTERVAL_MS,
  DEFAULT_RELAY_STREAM_HEARTBEAT_POLL_INTERVAL_MS,
  type FetchLike,
  RELAY_STREAM_API_ENDPOINT,
} from "./protocol";
import { createRelayStreamController, createSseFrameParser } from "./relayStream";

async function flushMicrotasks(ticks = 15): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

interface MockSseStreamHandle {
  pushFrame(eventName: string, data: unknown): void;
  pushRaw(text: string): void;
  close(): void;
  error(err?: Error): void;
  readonly aborted: boolean;
}

function createMockSseResponse(): { response: Response; handle: MockSseStreamHandle } {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let closed = false;
  let aborted = false;

  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
    },
    cancel() {
      closed = true;
      aborted = true;
    },
  });

  const response = new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
    },
  });

  const handle: MockSseStreamHandle = {
    get aborted() {
      return aborted;
    },
    pushFrame(eventName: string, data: unknown) {
      if (closed || !controller) return;
      controller.enqueue(encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`));
    },
    pushRaw(text: string) {
      if (closed || !controller) return;
      controller.enqueue(encoder.encode(text));
    },
    close() {
      if (closed || !controller) return;
      closed = true;
      controller.close();
    },
    error(err = new Error("Stream dropped")) {
      if (closed || !controller) return;
      closed = true;
      controller.error(err);
    },
  };

  return { response, handle };
}

function makeRoom(code = "STRM1", version = 1): RoomState {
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
    roundTotalDurationMs: 30_000,
    isPaused: false,
    roundToken: 1,
    isFinalizingRound: false,
    players: {
      p_alice: {
        id: "p_alice",
        nickname: "אליס",
        score: 0,
        isBot: false,
        isHost: false,
        connected: true,
        joinedMidRound: false,
        streak: 0,
        validRounds: 0,
        firstPlaceCount: 0,
        bestRarityCount: null,
      },
    },
    submissions: { 1: {} },
    submittedPlayerIds: [],
    roundResults: {},
    rarestOverall: null,
    mostCommonOverall: null,
    mostConsistentPlayer: null,
    totalDuplicateCollisions: 0,
    version,
    updatedAt: now,
  };
}

describe("createSseFrameParser", () => {
  it("parses chunked SSE frames, multi-line data, CRLF endings, and ignores keepalive comments", () => {
    const frames: Array<{ event: string; data: string }> = [];
    const parser = createSseFrameParser((event, data) => {
      frames.push({ event, data });
    });

    parser.feed(": keepalive\n\n");
    parser.feed('event: inbox\r\ndata: {"a":');
    parser.feed("1}\r\n\r\n");
    parser.feed('event: outbox\ndata: {"line":1}\ndata: {"line":2}\n\n');

    expect(frames).toEqual([
      { event: "inbox", data: '{"a":1}' },
      { event: "outbox", data: '{"line":1}\n{"line":2}' },
    ]);
  });
});

describe("Host & Client SSE push stream with polling fallback", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("steps host and client polling down to 10s heartbeat while SSE is healthy and delivers pushed events immediately", async () => {
    let hostPollCount = 0;
    let clientPollCount = 0;
    let hostStreamHandle: MockSseStreamHandle | null = null;
    let clientStreamHandle: MockSseStreamHandle | null = null;
    const streamRequestUrls: string[] = [];

    const mockFetch: FetchLike = async (input, init) => {
      const body =
        typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      if (input === RELAY_STREAM_API_ENDPOINT) {
        streamRequestUrls.push(input);
        const { response, handle } = createMockSseResponse();
        if (body["role"] === "host") {
          hostStreamHandle = handle;
          handle.pushFrame("connected", { ok: true, role: "host" });
        } else {
          clientStreamHandle = handle;
          handle.pushFrame("connected", { ok: true, role: "client" });
        }
        return response;
      }

      const action = body["action"];
      if (action === "host_open") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (action === "host_poll") {
        hostPollCount += 1;
        return new Response(JSON.stringify({ ok: true, messages: [], presence: {} }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (action === "client_send") {
        return new Response(JSON.stringify({ ok: true, id: "m1", seq: 1, clientToken: "ctok_1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (action === "client_poll") {
        clientPollCount += 1;
        return new Response(
          JSON.stringify({ ok: true, messages: [], roomSync: null, reactions: [], reactionSeq: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const onClientJoin = vi.fn(() => ({ accepted: true, assignedNickname: "אליס" }));
    const onClientSubmit = vi.fn();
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
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: mockFetch,
        relayPollIntervalMs: DEFAULT_RELAY_POLL_INTERVAL_MS,
      },
    );

    const onJoinAck = vi.fn();
    const onRoomSync = vi.fn();
    const client = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync,
        onJoinAck,
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: mockFetch,
        relayPollIntervalMs: DEFAULT_RELAY_POLL_INTERVAL_MS,
      },
    );

    host.start("STRM1");
    await flushMicrotasks();
    expect(hostStreamHandle).not.toBeNull();

    client.connect("STRM1", "p_alice", "אליס");
    await flushMicrotasks();
    expect(clientStreamHandle).not.toBeNull();

    // Verify no secret tokens in stream URLs
    for (const url of streamRequestUrls) {
      expect(url).toBe(RELAY_STREAM_API_ENDPOINT);
      expect(url).not.toContain("?");
    }

    // Push JOIN to host via SSE (no host_poll needed!)
    hostStreamHandle!.pushFrame("inbox", {
      messages: [
        {
          id: "in_1",
          seq: 1,
          senderId: "s_alice",
          payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
        },
      ],
    });
    await flushMicrotasks();
    expect(onClientJoin).toHaveBeenCalledTimes(1);

    // Push JOIN_ACK and room_sync to client via SSE (no client_poll needed!)
    const room = makeRoom("STRM1", 2);
    clientStreamHandle!.pushFrame("outbox", {
      messages: [
        {
          id: "out_1",
          seq: 1,
          payload: {
            type: "JOIN_ACK",
            accepted: true,
            playerId: "p_alice",
            assignedNickname: "אליס",
          },
        },
      ],
    });
    clientStreamHandle!.pushFrame("room_sync", {
      roomSync: {
        room: sanitizeRoomForPeer(room, "p_alice"),
        serverNow: Date.now(),
      },
    });
    await flushMicrotasks();
    expect(onJoinAck).toHaveBeenCalledTimes(1);
    expect(onRoomSync).toHaveBeenCalledTimes(1);

    // Advance 5 seconds: zero 750ms polls should fire while SSE is healthy!
    hostPollCount = 0;
    clientPollCount = 0;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(hostPollCount).toBe(0);
    expect(clientPollCount).toBe(0);

    // Advance another 5 seconds (total 10s): low-frequency heartbeat polls fire once each
    await vi.advanceTimersByTimeAsync(DEFAULT_RELAY_STREAM_HEARTBEAT_POLL_INTERVAL_MS - 5_000);
    expect(hostPollCount).toBe(1);
    expect(clientPollCount).toBe(1);

    client.dispose();
    host.dispose();
  });

  it("immediately falls back to 750ms polling when SSE drops or returns HTTP 502 and retries with bounded backoff", async () => {
    let hostPollCount = 0;
    let clientPollCount = 0;
    let hostStreamAttempts = 0;
    let clientStreamAttempts = 0;
    let hostStreamHandle: MockSseStreamHandle | null = null;
    let return502 = false;

    const mockFetch: FetchLike = async (input, init) => {
      const body =
        typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      if (input === RELAY_STREAM_API_ENDPOINT) {
        if (body["role"] === "host") {
          hostStreamAttempts += 1;
          if (return502) {
            return new Response("Bad Gateway", { status: 502 });
          }
          const { response, handle } = createMockSseResponse();
          hostStreamHandle = handle;
          handle.pushFrame("connected", { ok: true, role: "host" });
          return response;
        }
        clientStreamAttempts += 1;
        // Always return 502 for client SSE to test HTTP 502 fallback
        return new Response("Bad Gateway", { status: 502 });
      }

      const action = body["action"];
      if (action === "host_open") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (action === "host_poll") {
        hostPollCount += 1;
        return new Response(JSON.stringify({ ok: true, messages: [], presence: {} }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (action === "client_send") {
        return new Response(JSON.stringify({ ok: true, id: "m1", seq: 1, clientToken: "ctok_2" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (action === "client_poll") {
        clientPollCount += 1;
        return new Response(
          JSON.stringify({
            ok: true,
            messages:
              clientPollCount === 1
                ? [
                    {
                      id: "ack_1",
                      seq: 1,
                      payload: {
                        type: "JOIN_ACK",
                        accepted: true,
                        playerId: "p_bob",
                        assignedNickname: "בוב",
                      },
                    },
                  ]
                : [],
            roomSync: null,
            reactions: [],
            reactionSeq: 0,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: vi.fn(() => ({ accepted: true })),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: mockFetch,
        relayPollIntervalMs: DEFAULT_RELAY_POLL_INTERVAL_MS,
      },
    );

    const onJoinAck = vi.fn();
    const client = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck,
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: mockFetch,
        relayPollIntervalMs: DEFAULT_RELAY_POLL_INTERVAL_MS,
      },
    );

    host.start("FALL1");
    await flushMicrotasks();
    expect(hostStreamHandle).not.toBeNull();

    // Forcefully drop host SSE and return 502 on retries
    return502 = true;
    hostStreamHandle!.error(new Error("Proxy reset"));
    await flushMicrotasks();

    // Host should immediately fall back to polling (500ms lobby grace / 750ms active)
    hostPollCount = 0;
    await vi.advanceTimersByTimeAsync(1_600);
    expect(hostPollCount).toBeGreaterThanOrEqual(2);
    // Bounded exponential backoff retried SSE after 1000ms
    expect(hostStreamAttempts).toBe(2);

    // Client receives HTTP 502 on SSE -> stays on polling and completes JOIN_ACK without losing messages
    client.connect("FALL1", "p_bob", "בוב");
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(250);
    expect(onJoinAck).toHaveBeenCalledTimes(1);

    // After JOIN_ACK, client polls at 750ms because SSE returned 502
    clientPollCount = 0;
    await vi.advanceTimersByTimeAsync(1_600);
    expect(clientPollCount).toBe(2);
    expect(clientStreamAttempts).toBeGreaterThanOrEqual(2);

    client.dispose();
    host.dispose();
  });

  it("keeps host on fallback polling without marking offline when host SSE returns HTTP 405", async () => {
    let hostPollCount = 0;
    let hostStreamAttempts = 0;

    const mockFetch: FetchLike = async (input, init) => {
      if (input === RELAY_STREAM_API_ENDPOINT) {
        hostStreamAttempts += 1;
        return new Response(JSON.stringify({ ok: false, error: "METHOD_NOT_ALLOWED" }), {
          status: 405,
          headers: { "Content-Type": "application/json" },
        });
      }
      const body =
        typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      if (body["action"] === "host_open") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (body["action"] === "host_poll") {
        hostPollCount += 1;
        return new Response(JSON.stringify({ ok: true, messages: [], presence: {} }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const statuses: string[] = [];
    const host = createHostTransport(
      {
        onPeerStatusChange: (s) => statuses.push(s),
        onClientJoin: vi.fn(() => ({ accepted: true })),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: mockFetch,
        relayPollIntervalMs: DEFAULT_RELAY_POLL_INTERVAL_MS,
      },
    );

    host.start("H405A");
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(2_000);

    expect(hostStreamAttempts).toBe(1);
    expect(hostPollCount).toBeGreaterThanOrEqual(2);
    expect(statuses).not.toContain("offline");
    expect(statuses).not.toContain("error");

    host.dispose();
  });
});

describe("createRelayStreamController terminal statuses and retry bounds", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("stops retrying and reports terminal error for HTTP 400, 401, and 405", async () => {
    for (const status of [400, 401, 405] as const) {
      let attempts = 0;
      const onTerminalError = vi.fn();
      const onOpen = vi.fn();
      const onClose = vi.fn();

      const stream = createRelayStreamController({
        fetchFn: async () => {
          attempts += 1;
          return new Response(JSON.stringify({ error: `ERR_${status}` }), {
            status,
            headers: { "Content-Type": "application/json" },
          });
        },
        endpoint: RELAY_STREAM_API_ENDPOINT,
        getRequestBody: () => ({ role: "client", code: "TEST1" }),
        onOpen,
        onClose,
        onEvent: vi.fn(),
        onTerminalError,
        reconnectBaseDelayMs: 100,
        reconnectMaxDelayMs: 500,
      });

      stream.start();
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(attempts).toBe(1);
      expect(stream.isOpen).toBe(false);
      expect(onOpen).not.toHaveBeenCalled();
      expect(onTerminalError).toHaveBeenCalledWith({
        status,
        error: `ERR_${status}`,
      });

      stream.stop();
    }
  });

  it("stops reconnecting once maxReconnectAttempts is reached and resets budget after a successful open", async () => {
    let attempts = 0;
    const onTerminalError = vi.fn();

    const stream = createRelayStreamController({
      fetchFn: async () => {
        attempts += 1;
        return new Response("Bad Gateway", { status: 502 });
      },
      endpoint: RELAY_STREAM_API_ENDPOINT,
      getRequestBody: () => ({ role: "client", code: "TEST2" }),
      onOpen: vi.fn(),
      onClose: vi.fn(),
      onEvent: vi.fn(),
      onTerminalError,
      reconnectBaseDelayMs: 100,
      reconnectMaxDelayMs: 1_000,
      maxReconnectAttempts: 3,
    });

    stream.start();
    await flushMicrotasks();
    expect(attempts).toBe(1);

    // Retry 1 after 100ms, retry 2 after 200ms, retry 3 after 400ms
    await vi.advanceTimersByTimeAsync(100);
    expect(attempts).toBe(2);
    await vi.advanceTimersByTimeAsync(200);
    expect(attempts).toBe(3);
    await vi.advanceTimersByTimeAsync(400);
    expect(attempts).toBe(4);

    // Further time advance must not loop background SSE requests
    await vi.advanceTimersByTimeAsync(60_000);
    expect(attempts).toBe(4);
    expect(onTerminalError).not.toHaveBeenCalled();
    expect(stream.isOpen).toBe(false);

    // maxReconnectAttempts: 0 stops immediately after initial failure
    let zeroAttempts = 0;
    const zeroRetryStream = createRelayStreamController({
      fetchFn: async () => {
        zeroAttempts += 1;
        throw new TypeError("network down");
      },
      endpoint: RELAY_STREAM_API_ENDPOINT,
      getRequestBody: () => ({ role: "client", code: "TEST3" }),
      onOpen: vi.fn(),
      onClose: vi.fn(),
      onEvent: vi.fn(),
      reconnectBaseDelayMs: 100,
      maxReconnectAttempts: 0,
    });

    zeroRetryStream.start();
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(zeroAttempts).toBe(1);

    // Successful open resets reconnectAttempt budget
    let resetAttempts = 0;
    let openHandle: MockSseStreamHandle | null = null;
    const resetStream = createRelayStreamController({
      fetchFn: async () => {
        resetAttempts += 1;
        if (resetAttempts === 2) {
          const { response, handle } = createMockSseResponse();
          openHandle = handle;
          return response;
        }
        return new Response("Bad Gateway", { status: 502 });
      },
      endpoint: RELAY_STREAM_API_ENDPOINT,
      getRequestBody: () => ({ role: "client", code: "TEST4" }),
      onOpen: vi.fn(),
      onClose: vi.fn(),
      onEvent: vi.fn(),
      reconnectBaseDelayMs: 100,
      maxReconnectAttempts: 1,
    });

    resetStream.start();
    await flushMicrotasks();
    expect(resetAttempts).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(resetAttempts).toBe(2);
    expect(resetStream.isOpen).toBe(true);

    // Drop the opened stream: should get 1 fresh retry, then stop
    openHandle!.error(new Error("dropped"));
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(100);
    expect(resetAttempts).toBe(3);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(resetAttempts).toBe(3);

    resetStream.stop();
  });
});
