import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClientToHostMessage } from "@/types";
import { createClientRelayChannel } from "./clientRelayChannel";
import type { FetchLike, HostPromotionPayload } from "./protocol";

function makeJsonResponse(status: number, body: unknown, headers?: Record<string, string>) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => headers?.[name.toLowerCase()] ?? null,
    },
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function makeBaseRoom(code = "ABCD"): Record<string, unknown> {
  return {
    code,
    version: 3,
    updatedAt: 1_700_000_000_000,
    phase: "lobby",
    country: "IL",
    settings: {
      rounds: 5,
      roundSeconds: 60,
      maxPlayers: 8,
      language: "he",
      gameMode: "classic",
      scoringMode: "classic",
      customConstraintPool: [],
      customConstraintId: "none",
    },
    hostId: "host_1",
    players: {},
    spectators: {},
    round: 0,
    letter: null,
    constraint: "none",
    roundEndsAt: null,
    currentSubmissions: {},
    roundResults: [],
    usedLetters: [],
    usedConstraints: [],
  };
}

function createHarness(
  relayFetch: FetchLike | null,
  overrides?: Partial<Parameters<typeof createClientRelayChannel>[0]>,
) {
  const diagnostics: Array<Record<string, unknown>> = [];
  let reconnectState: {
    readonly state: "idle" | "reconnecting" | "migrating" | "offline";
    readonly attempt: number;
    readonly maxAttempts: number;
    readonly reason: "connection_lost" | "room_closed" | null;
  } = {
    state: "idle",
    attempt: 0,
    maxAttempts: 3,
    reason: null,
  };
  const onFallbackToPeer = vi.fn();
  const onUnexpectedDisconnect = vi.fn();
  const onHostMessage = vi.fn();
  const onHostPromotion = vi.fn();
  const onRoomClosed = vi.fn();
  const onRoomNotFound = vi.fn();
  const onRoomFull = vi.fn();
  const onRelayActivated = vi.fn();
  const onInvalidJoinPayload = vi.fn();
  const armConnectTimeout = vi.fn();
  const clearConnectTimeout = vi.fn();
  const setReconnectState = vi.fn((next) => {
    reconnectState = next;
  });

  const channel = createClientRelayChannel({
    relayFetch,
    relayEndpoint: "/api/relay",
    relayStreamEndpoint: "/api/relay-stream",
    relayPollIntervalMs: 50,
    relayHandshakePollIntervalMs: 25,
    relayStreamHeartbeatPollIntervalMs: 500,
    relayHiddenPollIntervalMs: 500,
    maxReconnectAttempts: 3,
    isInactive: () => false,
    getRoomCode: () => "ABCD",
    getTabSenderId: () => "sender_1",
    hasJoinedOnce: () => false,
    getLastSyncVersion: () => 0,
    getReconnectState: () => reconnectState,
    setReconnectState,
    emitDiagnostic: (payload) => diagnostics.push(payload as unknown as Record<string, unknown>),
    armConnectTimeout,
    clearConnectTimeout,
    buildHandshakeMessage: (useRejoin): ClientToHostMessage =>
      useRejoin
        ? { type: "REJOIN", playerId: "p1", nickname: "Alice" }
        : { type: "JOIN", playerId: "p1", nickname: "Alice" },
    onRelayActivated,
    onHostMessage,
    onHostPromotion,
    onInvalidJoinPayload,
    onRoomFull,
    onRoomClosed,
    onRoomNotFound,
    onUnexpectedDisconnect,
    onFallbackToPeer,
    ...overrides,
  });

  return {
    channel,
    diagnostics,
    getReconnectState: () => reconnectState,
    setReconnectState,
    onFallbackToPeer,
    onUnexpectedDisconnect,
    onHostMessage,
    onHostPromotion,
    onRoomClosed,
    onRoomNotFound,
    onRoomFull,
    onRelayActivated,
    armConnectTimeout,
    clearConnectTimeout,
  };
}

describe("clientRelayChannel (isolated)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("falls back to PeerJS when relayFetch is null", () => {
    const h = createHarness(null);
    h.channel.tryRelayOrFallbackToPeer(false);
    expect(h.onFallbackToPeer).toHaveBeenCalledWith(false);
    expect(h.onUnexpectedDisconnect).not.toHaveBeenCalled();
    h.channel.dispose();
  });

  it("falls back to PeerJS on relay network error and emits fallback_to_peer diagnostic", async () => {
    const fetchMock: FetchLike = vi.fn().mockRejectedValue(new TypeError("network down"));
    const h = createHarness(fetchMock);
    h.channel.tryRelayOrFallbackToPeer(false);
    await vi.waitFor(() => {
      expect(h.onFallbackToPeer).toHaveBeenCalledWith(false);
    });
    expect(
      h.diagnostics.some(
        (d) => d.kind === "fallback_to_peer" && d.reason === "relay_network_error",
      ),
    ).toBe(true);
    h.channel.dispose();
  });

  it("falls back to PeerJS on HTTP 503 and non-JSON responses", async () => {
    const fetch503: FetchLike = vi
      .fn()
      .mockResolvedValue(makeJsonResponse(503, { error: "UNAVAILABLE" }));
    const h1 = createHarness(fetch503);
    h1.channel.tryRelayOrFallbackToPeer(false);
    await vi.waitFor(() => {
      expect(h1.onFallbackToPeer).toHaveBeenCalledWith(false);
    });
    expect(
      h1.diagnostics.some((d) => d.kind === "fallback_to_peer" && d.reason === "relay_http_error"),
    ).toBe(true);
    h1.channel.dispose();

    const fetchBadJson: FetchLike = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => {
        throw new SyntaxError("bad json");
      },
    });
    const h2 = createHarness(fetchBadJson);
    h2.channel.tryRelayOrFallbackToPeer(true);
    await vi.waitFor(() => {
      expect(h2.onFallbackToPeer).toHaveBeenCalledWith(true);
    });
    expect(
      h2.diagnostics.some(
        (d) => d.kind === "fallback_to_peer" && d.reason === "relay_invalid_response",
      ),
    ).toBe(true);
    h2.channel.dispose();
  });

  it("calls onUnexpectedDisconnect instead of PeerJS fallback when relayOnly is true", async () => {
    const fetchMock: FetchLike = vi.fn().mockRejectedValue(new TypeError("offline"));
    const h = createHarness(fetchMock);
    h.channel.tryRelayOrFallbackToPeer(true, true);
    await vi.waitFor(() => {
      expect(h.onUnexpectedDisconnect).toHaveBeenCalledWith(
        expect.objectContaining({ mode: "relay", errorCode: "NETWORK_ERROR" }),
      );
    });
    expect(h.onFallbackToPeer).not.toHaveBeenCalled();
    h.channel.dispose();
  });

  it("routes 404 ROOM_NOT_FOUND and 410 ROOM_CLOSED to their terminal callbacks", async () => {
    const fetch404: FetchLike = vi
      .fn()
      .mockResolvedValue(makeJsonResponse(404, { ok: false, error: "ROOM_NOT_FOUND" }));
    const h404 = createHarness(fetch404);
    h404.channel.tryRelayOrFallbackToPeer(false);
    await vi.waitFor(() => {
      expect(h404.onRoomNotFound).toHaveBeenCalledWith(
        expect.objectContaining({ httpStatus: 404 }),
      );
    });
    h404.channel.dispose();

    const fetch410: FetchLike = vi
      .fn()
      .mockResolvedValue(makeJsonResponse(410, { ok: false, error: "ROOM_CLOSED" }));
    const h410 = createHarness(fetch410);
    h410.channel.tryRelayOrFallbackToPeer(false);
    await vi.waitFor(() => {
      expect(h410.onRoomClosed).toHaveBeenCalledWith(expect.objectContaining({ httpStatus: 410 }));
    });
    h410.channel.dispose();
  });

  it("handles host_migrating and host_promotion during relay outbox polling", async () => {
    vi.useFakeTimers();
    const promotionPayload: HostPromotionPayload = {
      promotedPlayerId: "p1",
      hostToken: "new_host_token_123",
      hostEpoch: 2,
      baseRoom: {
        room: makeBaseRoom("ABCD"),
        serverNow: 1_700_000_000_000,
      },
      playerSubmissions: {},
      senderToPlayer: { sender_1: "p1" },
    };

    let pollCount = 0;
    const fetchMock: FetchLike = vi.fn(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
      if (parsed.action === "client_send") {
        return makeJsonResponse(200, { ok: true, clientToken: "ctok_1" });
      }
      if (parsed.action === "client_poll") {
        pollCount += 1;
        if (pollCount === 1) {
          return makeJsonResponse(200, { ok: true, hostMigrating: true, messages: [] });
        }
        return makeJsonResponse(200, {
          ok: true,
          hostPromotion: promotionPayload,
          messages: [],
        });
      }
      return makeJsonResponse(500, { error: "UNEXPECTED" });
    });

    const h = createHarness(fetchMock, {
      relayStreamEndpoint: "",
      relayPollIntervalMs: 40,
      relayHandshakePollIntervalMs: 40,
    });

    h.channel.tryRelayOrFallbackToPeer(false);
    await vi.advanceTimersByTimeAsync(10);
    expect(h.channel.isActive).toBe(true);
    expect(h.onRelayActivated).toHaveBeenCalledTimes(1);

    // First poll triggers host_migrating
    await vi.advanceTimersByTimeAsync(45);
    expect(h.getReconnectState().state).toBe("migrating");
    expect(
      h.diagnostics.some((d) => d.kind === "host_failover" && d.action === "host_migrating"),
    ).toBe(true);

    // Second poll triggers host_promotion and clears relayMode
    await vi.advanceTimersByTimeAsync(45);
    expect(h.onHostPromotion).toHaveBeenCalledWith(promotionPayload);
    expect(h.channel.isActive).toBe(false);
    expect(h.getReconnectState().state).toBe("idle");
    expect(
      h.diagnostics.some((d) => d.kind === "host_failover" && d.action === "host_promotion"),
    ).toBe(true);

    h.channel.dispose();
  });
});
