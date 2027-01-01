import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { areAllActiveSubmitted, sanitizeRoomForPeer } from "@/engine/room";
import {
  __resetDiagnosticsForTests,
  type DiagnosticRecord,
  registerDiagnosticSink,
} from "@/telemetry/diagnostics";
import { createTransportDiagnosticBridge } from "@/telemetry/transportDiagnostics";
import {
  DEFAULT_GAME_SETTINGS,
  type HostToClientMessage,
  MAX_PLAYERS_PER_ROOM,
  type PeerStatus,
  type RoomState,
} from "@/types";
import { createInputScreen } from "@/ui/screens/input";
import handler, {
  type BlobGetWithMetadataResult,
  type BlobListResult,
  type BlobSetOptions,
  type BlobStoreLike,
  type BlobWriteResult,
  type RoomRequestContext as Context,
  clearPresenceCacheForTests,
  getMemoryStoreSetCountForTests,
  listMemoryStoreKeysForTests,
  MAX_SENDERS_PER_ROOM,
  resetMemoryStoreForTests,
  STALE_SENDER_IDLE_TTL_MS,
  setMaxMemoryRoomsForTests,
  setStoreForTests,
  UNPOLLED_SENDER_GRACE_MS,
} from "../../server/room";
import { createClientTransport } from "./clientTransport";
import { createHostTransport } from "./hostTransport";
import {
  BROADCAST_CHANNEL_NAME,
  type BroadcastChannelLike,
  DEFAULT_LOCAL_PROBE_TIMEOUT_MS,
  DEFAULT_RELAY_CLIENT_TIMEOUT_MS,
  DEFAULT_RELAY_HANDSHAKE_FAST_WINDOW_MS,
  DEFAULT_RELAY_HANDSHAKE_POLL_INTERVAL_MS,
  DEFAULT_RELAY_HIDDEN_POLL_INTERVAL_MS,
  DEFAULT_RELAY_IDLE_POLL_INTERVAL_MS,
  DEFAULT_RELAY_LOBBY_GRACE_MS,
  DEFAULT_RELAY_LOBBY_POLL_INTERVAL_MS,
  DEFAULT_RELAY_POLL_INTERVAL_MS,
  type FetchLike,
  type PeerLike,
  postRelayJsonWithTiming,
  type TransportDiagnosticEvent,
} from "./protocol";
import { createRelayPollController } from "./transportHelpers";

function makeRelayFetch(): FetchLike {
  return async (input: string, init?: RequestInit): Promise<Response> => {
    const req = new Request(`https://namesis.netlify.app${input}`, {
      method: init?.method ?? "POST",
      headers: init?.headers,
      body: init?.body,
    });
    return handler(req);
  };
}

function makeRoom(code = "RLY01"): RoomState {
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
        score: 100,
        isBot: false,
        isHost: false,
        connected: true,
        joinedMidRound: false,
        streak: 1,
        validRounds: 1,
        firstPlaceCount: 1,
        bestRarityCount: 42,
      },
      p_bob: {
        id: "p_bob",
        nickname: "בוב",
        score: 70,
        isBot: false,
        isHost: false,
        connected: true,
        joinedMidRound: false,
        streak: 0,
        validRounds: 1,
        firstPlaceCount: 0,
        bestRarityCount: 300,
      },
    },
    submissions: {
      1: {
        p_alice: {
          playerId: "p_alice",
          rawName: "אחיתופל",
          normalizedName: "אחיתופל",
          submittedAt: now,
        },
        p_bob: {
          playerId: "p_bob",
          rawName: "עתליה",
          normalizedName: "עתליה",
          submittedAt: now,
        },
      },
    },
    submittedPlayerIds: ["p_alice", "p_bob"],
    roundResults: {},
    rarestOverall: null,
    mostCommonOverall: null,
    mostConsistentPlayer: null,
    totalDuplicateCollisions: 0,
    version: 5,
    updatedAt: now,
  };
}

async function flushAsync(turns = 30): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe("Netlify HTTPS Relay (/api/room)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetMemoryStoreForTests();
  });

  it("handles full host/client lifecycle directly against netlify/functions/room.ts", async () => {
    const relayFetch = makeRelayFetch();
    const post = async (body: Record<string, unknown>) => {
      const res = await relayFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    };

    // 1. host_open
    const openRes = await post({
      action: "host_open",
      code: "AB12C",
      hostToken: "secret-host-token",
    });
    expect(openRes.status).toBe(200);
    expect(openRes.data).toEqual({ ok: true });

    // 2. Wrong hostToken is rejected with 403
    const badPoll = await post({
      action: "host_poll",
      code: "AB12C",
      hostToken: "wrong-token",
      afterSeq: 0,
    });
    expect(badPoll.status).toBe(403);

    // 3. client_send JOIN (issues per-sender clientToken)
    const joinRes = await post({
      action: "client_send",
      code: "AB12C",
      senderId: "sender_alice",
      payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
    });
    expect(joinRes.status).toBe(200);
    expect(joinRes.data).toMatchObject({ ok: true });
    const joinId = joinRes.data["id"] as string;
    const joinSeq = joinRes.data["seq"] as number;
    const aliceClientToken = joinRes.data["clientToken"];
    expect(typeof joinId).toBe("string");
    expect(typeof joinSeq).toBe("number");
    expect(typeof aliceClientToken).toBe("string");

    // 4. host_poll receives JOIN and sender presence
    const pollRes = await post({
      action: "host_poll",
      code: "AB12C",
      hostToken: "secret-host-token",
      afterSeq: 0,
    });
    expect(pollRes.status).toBe(200);
    expect(pollRes.data["messages"]).toEqual([
      {
        id: joinId,
        seq: joinSeq,
        senderId: "sender_alice",
        payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
      },
    ]);
    expect(pollRes.data["presence"]).toMatchObject({
      sender_alice: expect.any(Number),
    });

    // 5. host_send JOIN_ACK + host_broadcast keyed by senderId
    const ackSend = await post({
      action: "host_send",
      code: "AB12C",
      hostToken: "secret-host-token",
      targetSenderId: "sender_alice",
      payload: { type: "JOIN_ACK", playerId: "p_alice", accepted: true, assignedNickname: "אליס" },
    });
    expect(ackSend.status).toBe(200);

    const room = makeRoom("AB12C");
    const bcRes = await post({
      action: "host_broadcast",
      code: "AB12C",
      hostToken: "secret-host-token",
      serverNow: 123456,
      perSenderRooms: {
        sender_alice: sanitizeRoomForPeer(room, "p_alice"),
        sender_bob: sanitizeRoomForPeer(room, "p_bob"),
      },
    });
    expect(bcRes.status).toBe(200);

    // 6. client_poll receives JOIN_ACK + sanitized roomSync (only Alice's guess!)
    const clientPoll = await post({
      action: "client_poll",
      code: "AB12C",
      senderId: "sender_alice",
      clientToken: aliceClientToken,
      afterSeq: 0,
    });
    expect(clientPoll.status).toBe(200);
    expect(clientPoll.data["messages"]).toHaveLength(1);
    const roomSync = clientPoll.data["roomSync"] as {
      room: { submissions: Record<number, Record<string, unknown>> };
      serverNow: number;
    };
    expect(roomSync.serverNow).toBe(123456);
    expect(Object.keys(roomSync.room.submissions[1] ?? {})).toEqual(["p_alice"]);

    // 7. client_send SUBMIT_GUESS with valid clientToken
    const guessRes = await post({
      action: "client_send",
      code: "AB12C",
      senderId: "sender_alice",
      clientToken: aliceClientToken,
      payload: { type: "SUBMIT_GUESS", playerId: "p_alice", round: 1, guess: "אחיתופל" },
    });
    expect(guessRes.status).toBe(200);
    expect(guessRes.data).toMatchObject({ ok: true });
    expect(guessRes.data["seq"] as number).toBeGreaterThan(joinSeq);

    // Partitioned keys should exist before close (meta, client token, inbox, snapshots, presence)
    const keysBeforeClose = listMemoryStoreKeysForTests("room:AB12C:");
    expect(keysBeforeClose).toContain("room:AB12C:meta");
    expect(keysBeforeClose).toContain("room:AB12C:client:sender_alice");
    expect(keysBeforeClose).toContain("room:AB12C:snapshot:sender_alice");
    expect(keysBeforeClose).toContain("room:AB12C:snapshot:sender_bob");
    expect(keysBeforeClose.some((k) => k.startsWith("room:AB12C:inbox:"))).toBe(true);
    expect(keysBeforeClose.some((k) => k.startsWith("room:AB12C:presence:"))).toBe(true);

    // 8. host_close -> deletes all partitioned keys & subsequent client_poll returns 410 ROOM_CLOSED
    const closeRes = await post({
      action: "host_close",
      code: "AB12C",
      hostToken: "secret-host-token",
    });
    expect(closeRes.status).toBe(200);
    expect(listMemoryStoreKeysForTests("room:AB12C:")).toEqual([]);

    const afterClose = await post({
      action: "client_poll",
      code: "AB12C",
      senderId: "sender_alice",
      clientToken: aliceClientToken,
      afterSeq: 1,
    });
    expect(afterClose.status).toBe(410);
    expect(afterClose.data).toEqual({ ok: false, error: "ROOM_CLOSED" });
  });

  it("wires hostTransport + clientTransport end-to-end over HTTPS Relay (JOIN, sanitized broadcast, SUBMIT_GUESS, KICKED)", async () => {
    const relayFetch = makeRelayFetch();
    const onClientSubmit = vi.fn();
    const onHostStatus = vi.fn();
    const onClientStatus = vi.fn();
    const onJoinAck = vi.fn();
    const onRoomSync = vi.fn();
    const onKicked = vi.fn();
    const onClientError = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange: onHostStatus,
        onClientJoin: (_id, nick) => ({
          accepted: true,
          assignedNickname: nick,
        }),
        onClientSubmit,
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        // Even if PeerJS throws/is unavailable, HTTPS Relay still makes host ready!
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch,
        relayPollIntervalMs: 200,
      },
    );

    host.start("RLY01");
    await flushAsync();
    expect(host.status).toBe("ready");

    const client = createClientTransport(
      {
        onStatusChange: onClientStatus,
        onRoomSync,
        onJoinAck,
        onKicked,
        onError: onClientError,
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS should not be used when relay succeeds");
        },
        broadcastChannelFactory: () => null,
        relayFetch,
        relayPollIntervalMs: 200,
      },
    );

    client.connect("RLY01", "p_alice", "אליס");
    await flushAsync();

    // Advance one poll cycle so host polls JOIN, sends JOIN_ACK, and client polls JOIN_ACK
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    expect(onJoinAck).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "JOIN_ACK",
        playerId: "p_alice",
        accepted: true,
        assignedNickname: "אליס",
      } satisfies Partial<Extract<HostToClientMessage, { type: "JOIN_ACK" }>>),
    );
    expect(client.status).toBe("ready");
    expect(onClientError).not.toHaveBeenCalled();

    // Host broadcasts room -> Alice receives only her own guess, never Bob's
    host.broadcast(makeRoom("RLY01"), sanitizeRoomForPeer);
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    expect(onRoomSync).toHaveBeenCalled();
    const lastRoom = onRoomSync.mock.calls.at(-1)?.[0];
    expect(Object.keys(lastRoom.submissions[1] ?? {})).toEqual(["p_alice"]);
    expect(lastRoom.submissions[1]?.["p_bob"]).toBeUndefined();

    // Client submits guess -> host receives it via relay
    expect(await client.submitGuess(1, "אחיתופל")).toBe(true);
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();
    expect(onClientSubmit).toHaveBeenCalledWith("p_alice", 1, "אחיתופל");

    // Host kicks Alice -> client receives KICKED
    host.kickPeer("p_alice", "הוסרת");
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();
    expect(onKicked).toHaveBeenCalledWith("הוסרת");

    client.dispose();
    host.dispose();
  });

  it("falls back to PeerJS when /api/room returns non-JSON 404 (e.g. vite preview)", async () => {
    const peerFactory = vi.fn(() => {
      throw new Error("PeerJS fallback invoked");
    });
    const staticHostFetch: FetchLike = async () =>
      new Response("<!doctype html><html>404</html>", {
        status: 404,
        headers: { "Content-Type": "text/html" },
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
        peerFactory,
        broadcastChannelFactory: () => null,
        relayFetch: staticHostFetch,
      },
    );

    client.connect("RLY02", "p_alice", "אליס");
    await flushAsync();

    expect(peerFactory).toHaveBeenCalledTimes(1);
    client.dispose();
  });

  it("resumes an existing relay room via host_poll without calling host_open and reconnects remote clients automatically", async () => {
    const actions: string[] = [];
    const baseFetch = makeRelayFetch();
    const spyingFetch: FetchLike = async (input, init) => {
      if (typeof init?.body === "string") {
        const parsed = JSON.parse(init.body) as { action?: string };
        if (parsed.action) actions.push(parsed.action);
      }
      return baseFetch(input, init);
    };

    const onClientSubmit1 = vi.fn();
    const host1 = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSubmit: onClientSubmit1,
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: spyingFetch,
        relayPollIntervalMs: 200,
      },
    );

    host1.start("RSM01");
    await flushAsync();
    const savedToken = host1.relayHostToken;
    expect(savedToken.length).toBeGreaterThan(0);

    const onRoomSync = vi.fn();
    const onJoinAck = vi.fn();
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
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: spyingFetch,
        relayPollIntervalMs: 200,
      },
    );

    client.connect("RSM01", "p_alice", "אליס");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();
    expect(client.status).toBe("ready");

    // Capture persisted sender bindings and seat reconnect tokens before simulated host tab reload
    const savedSenders = host1.relayPlayerSenders;
    const savedReconnectTokens = host1.playerReconnectTokens;
    expect(savedSenders["p_alice"]).toBeTruthy();
    expect(savedReconnectTokens["p_alice"]).toBeTruthy();

    // Simulate host tab reload WITHOUT calling host1.dispose() (no host_close sent)
    actions.length = 0;
    const onClientJoin2 = vi.fn((_id: string, nick: string) => ({
      accepted: true,
      assignedNickname: nick,
    }));
    const onClientSubmit2 = vi.fn();
    const onRoomCodeChanged2 = vi.fn();

    const host2 = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: onClientJoin2,
        onClientSubmit: onClientSubmit2,
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
        onRoomCodeChanged: onRoomCodeChanged2,
      },
      {
        // Simulate PeerJS unavailable-id while resuming relay room
        peerFactory: () => {
          const listeners: Record<string, Array<(...args: unknown[]) => void>> = {};
          const mockPeer = {
            connect: vi.fn(),
            destroy: vi.fn(),
            on(event: string, cb: (...args: unknown[]) => void) {
              listeners[event] = listeners[event] ?? [];
              listeners[event].push(cb);
              if (event === "error") {
                queueMicrotask(() => cb({ type: "unavailable-id", message: "taken" }));
              }
              return mockPeer;
            },
          };
          return mockPeer as unknown as ReturnType<
            NonNullable<Parameters<typeof createHostTransport>[1]>["peerFactory"] &
              ((id?: string) => never)
          >;
        },
        broadcastChannelFactory: () => null,
        relayFetch: spyingFetch,
        relayPollIntervalMs: 200,
      },
    );

    host2.start("RSM01", savedToken, savedSenders, savedReconnectTokens);
    const resumedRoom = makeRoom("RSM01");
    resumedRoom.version = 10;
    resumedRoom.players["p_alice"]!.connected = false;
    host2.broadcast(resumedRoom, sanitizeRoomForPeer);

    await flushAsync();

    // Must NOT call host_open when existing relay room is alive, and must NOT change roomCode!
    expect(actions).toContain("host_poll");
    expect(actions).not.toContain("host_open");
    expect(host2.roomCode).toBe("RSM01");
    expect(onRoomCodeChanged2).not.toHaveBeenCalled();
    expect(host2.status).toBe("ready");

    // Advance poll cycles: client receives SYNC_ROOM with connected=false, auto-sends authenticated REJOIN, host2 binds Alice
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    expect(onRoomSync).toHaveBeenCalled();
    expect(onClientJoin2).toHaveBeenCalledWith("p_alice", "אליס", true);

    // Client can now submit guesses to the resumed host
    expect(await client.submitGuess(1, "עתליה")).toBe(true);
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();
    expect(onClientSubmit2).toHaveBeenCalledWith("p_alice", 1, "עתליה");

    client.dispose();
    host2.dispose();
    host1.dispose();
  });

  it("falls back to host_open with the same room code and token if host_poll returns ROOM_NOT_FOUND on resume", async () => {
    const calls: Array<{ action: string; code: string; hostToken?: string }> = [];
    const baseFetch = makeRelayFetch();
    const spyingFetch: FetchLike = async (input, init) => {
      if (typeof init?.body === "string") {
        const parsed = JSON.parse(init.body) as {
          action: string;
          code: string;
          hostToken?: string;
        };
        calls.push(parsed);
      }
      return baseFetch(input, init);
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
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: spyingFetch,
        relayPollIntervalMs: 200,
      },
    );

    // Relay store is empty -> host_poll returns 404 ROOM_NOT_FOUND -> must fall back to host_open with same code & token
    host.start("RSM02", "host_persisted_token_42");
    await flushAsync(60);
    await vi.advanceTimersByTimeAsync(10);
    await flushAsync(60);

    expect(calls[0]).toMatchObject({
      action: "host_poll",
      code: "RSM02",
      hostToken: "host_persisted_token_42",
    });
    expect(calls[1]).toMatchObject({
      action: "host_open",
      code: "RSM02",
      hostToken: "host_persisted_token_42",
    });
    expect(host.status).toBe("ready");
    expect(host.roomCode).toBe("RSM02");
    expect(host.relayHostToken).toBe("host_persisted_token_42");

    host.dispose();
  });

  it("delivers every message with zero dropped writes under concurrent client_send, client_poll, host_poll, host_send, and host_broadcast", async () => {
    const relayFetch = makeRelayFetch();
    const post = async (body: Record<string, unknown>) => {
      const res = await relayFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    };

    const openRes = await post({
      action: "host_open",
      code: "CONC1",
      hostToken: "host-tok-conc",
    });
    expect(openRes.status).toBe(200);

    const room = makeRoom("CONC1");
    const playerSenders = ["s_p1", "s_p2", "s_p3", "s_p4", "s_p5"];

    // Pre-register all 5 senders to obtain their per-sender clientTokens and clear initial JOINs
    const clientTokens: Record<string, string> = {};
    for (let i = 0; i < playerSenders.length; i += 1) {
      const senderId = playerSenders[i]!;
      const reg = await post({
        action: "client_send",
        code: "CONC1",
        senderId,
        payload: { type: "JOIN", playerId: `p_${i + 1}`, nickname: `שחקן_${i + 1}` },
      });
      expect(reg.status).toBe(200);
      clientTokens[senderId] = reg.data["clientToken"] as string;
    }
    const initialPoll = await post({
      action: "host_poll",
      code: "CONC1",
      hostToken: "host-tok-conc",
      afterSeq: 0,
    });
    const initialIds = (initialPoll.data["messages"] as Array<{ id: string }>).map((m) => m.id);
    await post({
      action: "host_poll",
      code: "CONC1",
      hostToken: "host-tok-conc",
      ackIds: initialIds,
    });

    // Fire 15 parallel operations simultaneously:
    // - 5 authenticated client_send guesses
    // - 5 host_send replies (one per sender)
    // - 2 host_broadcast calls keyed by senderId
    // - 1 host_poll
    // - 2 authenticated client_poll calls
    const parallelOps = [
      ...playerSenders.map((senderId, idx) =>
        post({
          action: "client_send",
          code: "CONC1",
          senderId,
          clientToken: clientTokens[senderId],
          payload: {
            type: "SUBMIT_GUESS",
            playerId: `p_${idx + 1}`,
            round: 1,
            guess: `שם_${idx + 1}`,
          },
        }),
      ),
      ...playerSenders.map((targetSenderId, idx) =>
        post({
          action: "host_send",
          code: "CONC1",
          hostToken: "host-tok-conc",
          targetSenderId,
          payload: { type: "PONG", ts: idx + 1, serverNow: 1000 + idx },
        }),
      ),
      post({
        action: "host_broadcast",
        code: "CONC1",
        hostToken: "host-tok-conc",
        serverNow: 5000,
        perSenderRooms: {
          s_p1: sanitizeRoomForPeer(room, "p_alice"),
          s_p2: sanitizeRoomForPeer(room, "p_bob"),
        },
      }),
      post({
        action: "host_broadcast",
        code: "CONC1",
        hostToken: "host-tok-conc",
        serverNow: 5001,
        perSenderRooms: {
          s_p1: sanitizeRoomForPeer(room, "p_alice"),
          s_p2: sanitizeRoomForPeer(room, "p_bob"),
        },
      }),
      post({
        action: "host_poll",
        code: "CONC1",
        hostToken: "host-tok-conc",
        afterSeq: 0,
      }),
      post({
        action: "client_poll",
        code: "CONC1",
        senderId: "s_p1",
        clientToken: clientTokens["s_p1"],
        afterSeq: 0,
      }),
      post({
        action: "client_poll",
        code: "CONC1",
        senderId: "s_p2",
        clientToken: clientTokens["s_p2"],
        afterSeq: 0,
      }),
    ];

    const results = await Promise.all(parallelOps);
    for (const r of results) {
      expect(r.status).toBe(200);
      expect(r.data["ok"]).toBe(true);
    }

    // Drain host inbox and verify all 5 client_send messages arrived intact
    const hostPoll = await post({
      action: "host_poll",
      code: "CONC1",
      hostToken: "host-tok-conc",
      afterSeq: 0,
    });
    const hostMessages = hostPoll.data["messages"] as Array<{
      id: string;
      senderId: string;
      payload: { guess: string };
    }>;
    expect(hostMessages).toHaveLength(5);
    expect(new Set(hostMessages.map((m) => m.senderId))).toEqual(new Set(playerSenders));

    // Acknowledging those IDs deletes them from storage
    const ackPoll = await post({
      action: "host_poll",
      code: "CONC1",
      hostToken: "host-tok-conc",
      ackIds: hostMessages.map((m) => m.id),
    });
    expect(ackPoll.data["messages"]).toEqual([]);
    expect(listMemoryStoreKeysForTests("room:CONC1:inbox:")).toEqual([]);

    // Every target sender receives its host_send PONG and sanitized snapshot
    for (let i = 0; i < playerSenders.length; i += 1) {
      const senderId = playerSenders[i]!;
      const cPoll = await post({
        action: "client_poll",
        code: "CONC1",
        senderId,
        clientToken: clientTokens[senderId],
        afterSeq: 0,
      });
      const msgs = cPoll.data["messages"] as Array<{ id: string; payload: { ts: number } }>;
      expect(msgs).toHaveLength(1);
      expect(msgs[0]?.payload.ts).toBe(i + 1);
      if (i === 0) {
        const sync = cPoll.data["roomSync"] as {
          room: { submissions: Record<number, Record<string, unknown>> };
        };
        expect(Object.keys(sync.room.submissions[1] ?? {})).toEqual(["p_alice"]);
      } else if (i === 1) {
        const sync = cPoll.data["roomSync"] as {
          room: { submissions: Record<number, Record<string, unknown>> };
        };
        expect(Object.keys(sync.room.submissions[1] ?? {})).toEqual(["p_bob"]);
      }
    }
  });

  it("returns 409 ROOM_ALREADY_EXISTS on colliding host_open without overwriting active room, allows reuse after TTL, and HostTransport retries with a new code", async () => {
    const relayFetch = makeRelayFetch();
    const post = async (body: Record<string, unknown>) => {
      const res = await relayFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    };

    // Host 1 opens TAKEN
    const open1 = await post({
      action: "host_open",
      code: "TAKEN",
      hostToken: "host-1-token",
    });
    expect(open1.status).toBe(200);

    // Host 2 tries to open TAKEN -> 409 ROOM_ALREADY_EXISTS
    const open2 = await post({
      action: "host_open",
      code: "TAKEN",
      hostToken: "host-2-token",
    });
    expect(open2.status).toBe(409);
    expect(open2.data).toEqual({ ok: false, error: "ROOM_ALREADY_EXISTS" });

    // Host 1 still owns TAKEN (host-2-token is forbidden)
    const poll1 = await post({
      action: "host_poll",
      code: "TAKEN",
      hostToken: "host-1-token",
      afterSeq: 0,
    });
    expect(poll1.status).toBe(200);
    const poll2 = await post({
      action: "host_poll",
      code: "TAKEN",
      hostToken: "host-2-token",
      afterSeq: 0,
    });
    expect(poll2.status).toBe(403);

    // HostTransport starting with TAKEN automatically regenerates code and notifies callback
    const onRoomCodeChanged = vi.fn();
    const host2 = createHostTransport(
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
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch,
        generateRoomCode: () => "FRESH",
      },
    );

    host2.start("TAKEN");
    await flushAsync(80);

    expect(onRoomCodeChanged).toHaveBeenCalledWith("FRESH");
    expect(host2.roomCode).toBe("FRESH");
    expect(host2.status).toBe("ready");
    host2.dispose();

    // After TTL expires (> 2 hours), TAKEN can be opened cleanly and stale keys are pruned
    vi.advanceTimersByTime(2 * 60 * 60 * 1000 + 1000);
    const openAfterExpiry = await post({
      action: "host_open",
      code: "TAKEN",
      hostToken: "host-3-token",
    });
    expect(openAfterExpiry.status).toBe(200);
  });

  it("throttles presence blob writes on frequent client_poll ticks", async () => {
    const relayFetch = makeRelayFetch();
    const post = async (body: Record<string, unknown>) => {
      const res = await relayFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    };

    await post({ action: "host_open", code: "PRSN1", hostToken: "tok" });
    const reg = await post({
      action: "client_send",
      code: "PRSN1",
      senderId: "s_1",
      payload: { type: "JOIN", playerId: "p_1", nickname: "אליס" },
    });
    const clientToken = reg.data["clientToken"] as string;
    expect(typeof clientToken).toBe("string");

    // Advance past initial presence throttle window so the first client_poll writes presence
    vi.advanceTimersByTime(3_000);
    const setsBeforePoll = getMemoryStoreSetCountForTests();

    // First client_poll writes presence + persisted client token timestamps
    const firstPoll = await post({
      action: "client_poll",
      code: "PRSN1",
      senderId: "s_1",
      clientToken,
      afterSeq: 0,
    });
    expect(firstPoll.status).toBe(200);
    expect(getMemoryStoreSetCountForTests()).toBe(setsBeforePoll + 2);

    // Next 3 polls within 3s (750ms, 1500ms, 2250ms) do NOT write presence again
    for (let i = 0; i < 3; i += 1) {
      vi.advanceTimersByTime(750);
      await post({
        action: "client_poll",
        code: "PRSN1",
        senderId: "s_1",
        clientToken,
        afterSeq: 0,
      });
    }
    expect(getMemoryStoreSetCountForTests()).toBe(setsBeforePoll + 2);

    // After 3s total elapsed, next client_poll writes updated presence + token timestamps
    vi.advanceTimersByTime(750);
    await post({
      action: "client_poll",
      code: "PRSN1",
      senderId: "s_1",
      clientToken,
      afterSeq: 0,
    });
    expect(getMemoryStoreSetCountForTests()).toBe(setsBeforePoll + 4);
  });

  it("enforces 3s presence throttling and clean key replacement across cross-instance cache misses", async () => {
    const backing = new Map<string, { value: string; etag: string }>();
    let etagCounter = 0;
    const ops: Array<{ op: "get" | "getWithMetadata" | "set" | "delete" | "list"; key: string }> =
      [];

    const trackedStore: BlobStoreLike = {
      async get(key) {
        ops.push({ op: "get", key });
        return backing.get(key)?.value ?? null;
      },
      async getWithMetadata(key) {
        ops.push({ op: "getWithMetadata", key });
        const entry = backing.get(key);
        return entry ? { data: entry.value, etag: entry.etag } : null;
      },
      async set(key, value, options) {
        ops.push({ op: "set", key });
        const existing = backing.get(key);
        if (options?.onlyIfNew && existing) {
          return { modified: false };
        }
        if (options?.onlyIfMatch !== undefined && existing?.etag !== options.onlyIfMatch) {
          return { modified: false };
        }
        etagCounter += 1;
        backing.set(key, { value, etag: `"t-${etagCounter}"` });
        return { modified: true };
      },
      async delete(key) {
        ops.push({ op: "delete", key });
        backing.delete(key);
      },
      async list(options) {
        const prefix = options?.prefix ?? "";
        ops.push({ op: "list", key: prefix });
        const blobs: Array<{ key: string }> = [];
        for (const key of backing.keys()) {
          if (!prefix || key.startsWith(prefix)) {
            blobs.push({ key });
          }
        }
        blobs.sort((a, b) => a.key.localeCompare(b.key));
        return { blobs };
      },
    };

    setStoreForTests(trackedStore);
    const relayFetch = makeRelayFetch();
    const post = async (body: Record<string, unknown>) => {
      const res = await relayFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    };

    await post({ action: "host_open", code: "XINST", hostToken: "host-tok" });

    // Initial join writes ClientTokenEntry once (no redundant token write during registration)
    ops.length = 0;
    const joinTs = Date.now();
    const reg = await post({
      action: "client_send",
      code: "XINST",
      senderId: "s_1",
      payload: { type: "JOIN", playerId: "p_1", nickname: "אליס" },
    });
    expect(reg.status).toBe(200);
    const clientToken = reg.data["clientToken"] as string;
    const tokenKey = "room:XINST:client:s_1";
    expect(ops.filter((o) => o.op === "set" && o.key === tokenKey)).toHaveLength(1);
    const initialTokenEntry = JSON.parse(backing.get(tokenKey)!.value) as {
      token: string;
      createdAt: number;
      lastPresenceAt: number;
      lastPolledAt?: number;
    };
    expect(initialTokenEntry.token).toBe(clientToken);
    expect(initialTokenEntry.createdAt).toBe(joinTs);
    expect(initialTokenEntry.lastPresenceAt).toBe(joinTs);
    expect(initialTokenEntry.lastPolledAt).toBeUndefined();

    // First client_poll within 3s on a cold instance records lastPolledAt in place on both presence and token
    clearPresenceCacheForTests();
    vi.advanceTimersByTime(750);
    const firstPollTs = Date.now();
    ops.length = 0;
    const firstPoll = await post({
      action: "client_poll",
      code: "XINST",
      senderId: "s_1",
      clientToken,
      afterSeq: 0,
    });
    expect(firstPoll.status).toBe(200);
    expect(
      ops
        .filter((o) => o.op === "set" && !o.key.includes(":ratelimit:"))
        .map((o) => o.key)
        .sort(),
    ).toEqual([tokenKey, `room:XINST:presence:s_1:${joinTs}`]);
    expect(ops.filter((o) => o.op === "delete")).toHaveLength(0);
    const afterFirstPollToken = JSON.parse(backing.get(tokenKey)!.value) as {
      token: string;
      createdAt: number;
      lastPresenceAt: number;
      lastPolledAt?: number;
    };
    expect(afterFirstPollToken).toEqual({
      token: clientToken,
      createdAt: joinTs,
      lastPresenceAt: joinTs,
      lastPolledAt: firstPollTs,
    });

    // Next two cold-instance polls within 3s of joinTs produce zero sets and zero deletes
    for (let i = 0; i < 2; i += 1) {
      clearPresenceCacheForTests();
      vi.advanceTimersByTime(750);
      ops.length = 0;
      const throttled = await post({
        action: "client_poll",
        code: "XINST",
        senderId: "s_1",
        clientToken,
        afterSeq: 0,
      });
      expect(throttled.status).toBe(200);
      expect(ops.filter((o) => o.op === "set" && !o.key.includes(":ratelimit:"))).toHaveLength(0);
      expect(ops.filter((o) => o.op === "delete")).toHaveLength(0);
    }

    // After 3s from joinTs, a cold-instance poll writes a new presence key, updates token, and deletes joinTs key
    clearPresenceCacheForTests();
    vi.advanceTimersByTime(750);
    const poll1Ts = Date.now();
    expect(poll1Ts - joinTs).toBe(3_000);
    ops.length = 0;
    const poll1 = await post({
      action: "client_poll",
      code: "XINST",
      senderId: "s_1",
      clientToken,
      afterSeq: 0,
    });
    expect(poll1.status).toBe(200);
    expect(
      ops
        .filter((o) => o.op === "set" && !o.key.includes(":ratelimit:"))
        .map((o) => o.key)
        .sort(),
    ).toEqual([tokenKey, `room:XINST:presence:s_1:${poll1Ts}`]);
    expect(ops.filter((o) => o.op === "delete").map((o) => o.key)).toEqual([
      `room:XINST:presence:s_1:${joinTs}`,
    ]);
    expect(JSON.parse(backing.get(tokenKey)!.value)).toEqual({
      token: clientToken,
      createdAt: joinTs,
      lastPresenceAt: poll1Ts,
      lastPolledAt: poll1Ts,
    });

    // Two consecutive cold-instance polls within 3s of poll1Ts produce zero sets and zero deletes
    for (let i = 0; i < 2; i += 1) {
      clearPresenceCacheForTests();
      vi.advanceTimersByTime(750);
      ops.length = 0;
      const throttled = await post({
        action: "client_poll",
        code: "XINST",
        senderId: "s_1",
        clientToken,
        afterSeq: 0,
      });
      expect(throttled.status).toBe(200);
      expect(ops.filter((o) => o.op === "set" && !o.key.includes(":ratelimit:"))).toHaveLength(0);
      expect(ops.filter((o) => o.op === "delete")).toHaveLength(0);
    }

    // After 3s from poll1Ts, a cold-instance poll deletes poll1Ts (NOT stale joinTs) and writes poll2Ts
    clearPresenceCacheForTests();
    vi.advanceTimersByTime(1_500);
    const poll2Ts = Date.now();
    expect(poll2Ts - poll1Ts).toBe(3_000);
    ops.length = 0;
    const poll2 = await post({
      action: "client_poll",
      code: "XINST",
      senderId: "s_1",
      clientToken,
      afterSeq: 0,
    });
    expect(poll2.status).toBe(200);
    expect(
      ops
        .filter((o) => o.op === "set" && !o.key.includes(":ratelimit:"))
        .map((o) => o.key)
        .sort(),
    ).toEqual([tokenKey, `room:XINST:presence:s_1:${poll2Ts}`]);
    expect(ops.filter((o) => o.op === "delete").map((o) => o.key)).toEqual([
      `room:XINST:presence:s_1:${poll1Ts}`,
    ]);

    // host_poll sees exactly one presence key and performs zero presence gets or orphan deletes
    ops.length = 0;
    const hostPoll = await post({
      action: "host_poll",
      code: "XINST",
      hostToken: "host-tok",
      afterSeq: 0,
    });
    expect(hostPoll.status).toBe(200);
    expect(hostPoll.data["presence"]).toEqual({ s_1: poll2Ts });
    expect([...backing.keys()].filter((k) => k.startsWith("room:XINST:presence:"))).toEqual([
      `room:XINST:presence:s_1:${poll2Ts}`,
    ]);
    expect(ops.filter((o) => o.op === "get" && o.key.includes(":presence:"))).toHaveLength(0);
    expect(ops.filter((o) => o.op === "delete" && o.key.includes(":presence:"))).toHaveLength(0);
  });

  it("prefers newer ClientTokenEntry timestamps over stale warm-instance senderPresenceCache entries", async () => {
    const backing = new Map<string, { value: string; etag: string }>();
    let etagCounter = 0;
    const ops: Array<{ op: "get" | "getWithMetadata" | "set" | "delete" | "list"; key: string }> =
      [];

    const trackedStore: BlobStoreLike = {
      async get(key) {
        ops.push({ op: "get", key });
        return backing.get(key)?.value ?? null;
      },
      async getWithMetadata(key) {
        ops.push({ op: "getWithMetadata", key });
        const entry = backing.get(key);
        return entry ? { data: entry.value, etag: entry.etag } : null;
      },
      async set(key, value, options) {
        ops.push({ op: "set", key });
        const existing = backing.get(key);
        if (options?.onlyIfNew && existing) {
          return { modified: false };
        }
        if (options?.onlyIfMatch !== undefined && existing?.etag !== options.onlyIfMatch) {
          return { modified: false };
        }
        etagCounter += 1;
        backing.set(key, { value, etag: `"w-${etagCounter}"` });
        return { modified: true };
      },
      async delete(key) {
        ops.push({ op: "delete", key });
        backing.delete(key);
      },
      async list(options) {
        const prefix = options?.prefix ?? "";
        ops.push({ op: "list", key: prefix });
        const blobs: Array<{ key: string }> = [];
        for (const key of backing.keys()) {
          if (!prefix || key.startsWith(prefix)) {
            blobs.push({ key });
          }
        }
        blobs.sort((a, b) => a.key.localeCompare(b.key));
        return { blobs };
      },
    };

    setStoreForTests(trackedStore);
    const relayFetch = makeRelayFetch();
    const post = async (body: Record<string, unknown>) => {
      const res = await relayFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    };

    await post({ action: "host_open", code: "WARM1", hostToken: "host-tok" });
    const joinTs = Date.now();
    const reg = await post({
      action: "client_send",
      code: "WARM1",
      senderId: "s_1",
      payload: { type: "JOIN", playerId: "p_1", nickname: "אליס" },
    });
    const clientToken = reg.data["clientToken"] as string;
    const tokenKey = "room:WARM1:client:s_1";

    // Instance A handles a poll at T1 = joinTs + 3000, warming its local senderPresenceCache
    vi.advanceTimersByTime(3_000);
    const t1 = Date.now();
    await post({
      action: "client_poll",
      code: "WARM1",
      senderId: "s_1",
      clientToken,
      afterSeq: 0,
    });

    // Simulate Instance B handling a poll at T2 = T1 + 3000 without updating Instance A's cache
    vi.advanceTimersByTime(3_000);
    const t2 = Date.now();
    backing.delete(`room:WARM1:presence:s_1:${t1}`);
    backing.set(`room:WARM1:presence:s_1:${t2}`, {
      value: JSON.stringify({ senderId: "s_1", lastSeen: t2, lastPolledAt: t2 }),
      etag: '"inst-b-presence"',
    });
    backing.set(tokenKey, {
      value: JSON.stringify({
        token: clientToken,
        createdAt: joinTs,
        lastPresenceAt: t2,
        lastPolledAt: t2,
      }),
      etag: '"inst-b-token"',
    });

    // Client returns to warm Instance A 750ms later (cache still has T1, which is 3750ms old)
    vi.advanceTimersByTime(750);
    ops.length = 0;
    const warmPoll = await post({
      action: "client_poll",
      code: "WARM1",
      senderId: "s_1",
      clientToken,
      afterSeq: 0,
    });
    expect(warmPoll.status).toBe(200);
    expect(ops.filter((o) => o.op === "set" && !o.key.includes(":ratelimit:"))).toHaveLength(0);
    expect(ops.filter((o) => o.op === "delete")).toHaveLength(0);

    // After 3s from T2, Instance A writes T3 and deletes T2 (NOT stale cached T1)
    vi.advanceTimersByTime(2_250);
    const t3 = Date.now();
    expect(t3 - t2).toBe(3_000);
    ops.length = 0;
    const afterWindowPoll = await post({
      action: "client_poll",
      code: "WARM1",
      senderId: "s_1",
      clientToken,
      afterSeq: 0,
    });
    expect(afterWindowPoll.status).toBe(200);
    expect(
      ops
        .filter((o) => o.op === "set" && !o.key.includes(":ratelimit:"))
        .map((o) => o.key)
        .sort(),
    ).toEqual([tokenKey, `room:WARM1:presence:s_1:${t3}`]);
    expect(ops.filter((o) => o.op === "delete").map((o) => o.key)).toEqual([
      `room:WARM1:presence:s_1:${t2}`,
    ]);
    expect(JSON.parse(backing.get(tokenKey)!.value)).toEqual({
      token: clientToken,
      createdAt: joinTs,
      lastPresenceAt: t3,
      lastPolledAt: t3,
    });
    expect([...backing.keys()].filter((k) => k.startsWith("room:WARM1:presence:"))).toEqual([
      `room:WARM1:presence:s_1:${t3}`,
    ]);
  });

  it("disconnects silent relay clients after liveness timeout, unblocks round completion, renders mid-round kick button, and preserves REJOIN recovery", async () => {
    const baseFetch = makeRelayFetch();
    let dropBobTraffic = false;

    const bobFetch: FetchLike = async (input, init) => {
      if (dropBobTraffic) {
        throw new Error("Simulated tab closed / offline");
      }
      return baseFetch(input, init);
    };

    const room = makeRoom("LIVE1");
    room.submissions = { 1: {} };
    room.submittedPlayerIds = [];
    room.players["p_alice"]!.connected = true;
    room.players["p_bob"]!.connected = true;

    const onPeerDisconnected = vi.fn((playerId: string) => {
      const p = room.players[playerId];
      if (p) p.connected = false;
    });
    const onClientJoin = vi.fn((playerId: string, nick: string, _isRejoin: boolean) => {
      const p = room.players[playerId];
      if (p) {
        p.connected = true;
      }
      return {
        accepted: true,
        assignedNickname: p?.nickname ?? nick,
        room: sanitizeRoomForPeer(room, playerId),
      };
    });

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin,
        onClientSubmit: (playerId, round, guess) => {
          room.submissions[round] ??= {};
          room.submissions[round]![playerId] = {
            playerId,
            rawName: guess,
            normalizedName: guess,
            submittedAt: Date.now(),
          };
          if (!room.submittedPlayerIds.includes(playerId)) {
            room.submittedPlayerIds.push(playerId);
          }
        },
        onClientLeave: vi.fn(),
        onPeerDisconnected,
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: baseFetch,
        relayPollIntervalMs: 500,
        relayClientTimeoutMs: 6_000,
        relayLivenessSweepIntervalMs: 1_000,
      },
    );

    host.start("LIVE1");
    await flushAsync();

    const alice = createClientTransport(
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
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: baseFetch,
        relayPollIntervalMs: 500,
      },
    );

    let bobReconnectToken: string | undefined;
    const bob = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: (ack) => {
          if (ack.accepted) {
            bobReconnectToken = ack.reconnectToken;
          }
        },
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: bobFetch,
        relayPollIntervalMs: 500,
      },
    );

    alice.connect("LIVE1", "p_alice", "אליס");
    bob.connect("LIVE1", "p_bob", "בוב");
    await vi.advanceTimersByTimeAsync(1_200);
    await flushAsync();
    expect(typeof bobReconnectToken).toBe("string");
    host.broadcast(room, sanitizeRoomForPeer);

    // Both Alice and Bob stay connected over 8s while polling actively (> 6s timeout)
    for (let i = 0; i < 8; i += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
      await flushAsync();
    }
    expect(onPeerDisconnected).not.toHaveBeenCalled();

    // Alice submits her guess, but Bob hasn't submitted yet -> round still waiting
    alice.submitGuess(1, "אחיתופל");
    await vi.advanceTimersByTimeAsync(1_000);
    await flushAsync();
    expect(areAllActiveSubmitted(room)).toBe(false);

    // Bob's browser tab abruptly dies (no LEAVE sent, polls fail/stop)
    dropBobTraffic = true;
    bob.dispose();

    // Advance past liveness timeout (6s) -> host detects silent Bob and fires onPeerDisconnected
    for (let i = 0; i < 7; i += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
      await flushAsync();
    }
    expect(onPeerDisconnected).toHaveBeenCalledTimes(1);
    expect(onPeerDisconnected).toHaveBeenCalledWith("p_bob");
    expect(room.players["p_bob"]?.connected).toBe(false);
    expect(room.players["p_alice"]?.connected).toBe(true);

    // Round completion is now unblocked!
    expect(areAllActiveSubmitted(room)).toBe(true);

    // Mid-round kick button renders for disconnected Bob on the host's input screen
    const inputScreen = createInputScreen(room, "host", null, {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    const kickBtn = inputScreen.element.querySelector('button[aria-label="הסרת שחקן מנותק בוב"]');
    expect(kickBtn).not.toBeNull();

    // Bob reconnects later using REJOIN with his secret seat token -> reclaims disconnected seat and score (70)
    const onBobRejoinAck = vi.fn();
    const bobRejoin = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: onBobRejoinAck,
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: baseFetch,
        relayPollIntervalMs: 500,
      },
    );
    bobRejoin.connect("LIVE1", "p_bob", "בוב", true, bobReconnectToken);
    await vi.advanceTimersByTimeAsync(1_200);
    await flushAsync();

    expect(onClientJoin).toHaveBeenLastCalledWith("p_bob", "בוב", true);
    expect(onBobRejoinAck).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "JOIN_ACK",
        playerId: "p_bob",
        accepted: true,
      }),
    );
    expect(room.players["p_bob"]?.connected).toBe(true);
    expect(room.players["p_bob"]?.score).toBe(70);

    bobRejoin.dispose();
    alice.dispose();
    host.dispose();
  });

  it("escalates 403, 410, and consecutive 5xx host_poll failures away from ready when PeerJS is inactive, and recovers on healthy poll", async () => {
    // 1. Consecutive 5xx -> reconnecting (2) -> offline (5) -> healthy 200 -> ready
    let pollMode: "ok" | "503" | "404" | "410" | "403" = "ok";
    let pollCalls = 0;

    const controlledFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
      if (body.action === "host_open") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (body.action === "host_poll") {
        pollCalls += 1;
        if (pollMode === "503") {
          return new Response(JSON.stringify({ ok: false, error: "UPSTREAM_ERROR" }), {
            status: 503,
          });
        }
        if (pollMode === "404") {
          return new Response(JSON.stringify({ ok: false, error: "ROOM_NOT_FOUND" }), {
            status: 404,
          });
        }
        if (pollMode === "410") {
          return new Response(JSON.stringify({ ok: false, error: "ROOM_CLOSED" }), {
            status: 410,
          });
        }
        if (pollMode === "403") {
          return new Response(JSON.stringify({ ok: false, error: "FORBIDDEN" }), {
            status: 403,
          });
        }
        return new Response(JSON.stringify({ ok: true, messages: [], presence: {} }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const statuses: string[] = [];
    const host = createHostTransport(
      {
        onPeerStatusChange: (status) => statuses.push(status),
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: controlledFetch,
        relayPollIntervalMs: 200,
      },
    );

    host.start("ERR01");
    await flushAsync();
    expect(host.status).toBe("ready");

    // Trigger 2 consecutive 503s -> reconnecting
    pollMode = "503";
    await vi.advanceTimersByTimeAsync(200);
    await flushAsync();
    expect(host.status).toBe("ready");
    await vi.advanceTimersByTimeAsync(200);
    await flushAsync();
    expect(host.status).toBe("reconnecting");

    // 3 more consecutive 503s (total 5) -> offline
    await vi.advanceTimersByTimeAsync(600);
    await flushAsync();
    expect(host.status).toBe("offline");

    // Healthy poll restores ready
    pollMode = "ok";
    await vi.advanceTimersByTimeAsync(200);
    await flushAsync();
    expect(host.status).toBe("ready");

    // 410 ROOM_CLOSED is terminal -> clears relayActive, stops polling, transitions to offline
    pollMode = "410";
    await vi.advanceTimersByTimeAsync(200);
    await flushAsync();
    expect(host.status).toBe("offline");
    const pollsAfter410 = pollCalls;
    await vi.advanceTimersByTimeAsync(1_000);
    await flushAsync();
    expect(pollCalls).toBe(pollsAfter410);
    host.dispose();

    // 2. 403 is terminal -> transitions to error and stops polling
    pollMode = "ok";
    const host403 = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: controlledFetch,
        relayPollIntervalMs: 200,
      },
    );

    host403.start("ERR02");
    await flushAsync();
    expect(host403.status).toBe("ready");

    pollMode = "403";
    await vi.advanceTimersByTimeAsync(200);
    await flushAsync();
    expect(host403.status).toBe("error");
    host403.dispose();

    // 3. When PeerJS IS active (ready), relay 404 does NOT downgrade host status from ready
    const peerListeners: Record<string, Array<(...args: unknown[]) => void>> = {};
    const mockPeer = {
      id: "namesis-ERR03",
      connect: vi.fn(),
      destroy: vi.fn(),
      on(event: string, cb: (...args: unknown[]) => void) {
        const list = peerListeners[event] ?? [];
        list.push(cb);
        peerListeners[event] = list;
        return this;
      },
    } as unknown as PeerLike;

    pollMode = "ok";
    const hostWithPeer = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => mockPeer,
        eagerPeerFallback: true,
        broadcastChannelFactory: () => null,
        relayFetch: controlledFetch,
        relayPollIntervalMs: 200,
      },
    );

    hostWithPeer.start("ERR03");
    await flushAsync();
    for (const cb of peerListeners["open"] ?? []) {
      cb("namesis-ERR03");
    }
    expect(hostWithPeer.status).toBe("ready");

    pollMode = "404";
    await vi.advanceTimersByTimeAsync(200);
    await flushAsync();
    expect(hostWithPeer.status).toBe("ready");
    hostWithPeer.dispose();
  });

  it("blocks unauthenticated REJOIN hijack, guess exfiltration, and disconnected nickname takeover over HTTPS Relay", async () => {
    const relayFetch = makeRelayFetch();
    const room = makeRoom("SEC99");
    room.players = {};
    room.submissions = { 1: {} };
    room.submittedPlayerIds = [];

    const onClientJoin = vi.fn((playerId: string, nickname: string, isRejoin: boolean) => {
      const existing = room.players[playerId];
      if (existing) {
        if (!isRejoin) {
          return { accepted: false, reason: "שחקן עם מזהה זה כבר מחובר לחדר" };
        }
        existing.connected = true;
        return {
          accepted: true,
          assignedNickname: existing.nickname,
          room: sanitizeRoomForPeer(room, playerId),
        };
      }
      const assignedNickname = Object.values(room.players).some((p) => p.nickname === nickname)
        ? `${nickname} 2`
        : nickname;
      room.players[playerId] = {
        id: playerId,
        nickname: assignedNickname,
        score: 0,
        isBot: false,
        isHost: false,
        connected: true,
        joinedMidRound: false,
        streak: 0,
        validRounds: 0,
        firstPlaceCount: 0,
        bestRarityCount: null,
      };
      return {
        accepted: true,
        assignedNickname,
        room: sanitizeRoomForPeer(room, playerId),
      };
    });

    const onClientSubmit = vi.fn((playerId: string, round: number, guess: string) => {
      if (!room.submissions[round]) room.submissions[round] = {};
      room.submissions[round]![playerId] = {
        playerId,
        rawName: guess,
        normalizedName: guess,
        submittedAt: Date.now(),
      };
      if (!room.submittedPlayerIds.includes(playerId)) {
        room.submittedPlayerIds.push(playerId);
      }
    });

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
          throw new Error("PeerJS disabled for relay test");
        },
        broadcastChannelFactory: () => null,
        relayFetch,
        relayPollIntervalMs: 100,
      },
    );

    const postRelay = async (body: Record<string, unknown>) => {
      const res = await relayFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return (await res.json()) as Record<string, unknown>;
    };

    host.start("SEC99");
    await flushAsync();
    expect(host.status).toBe("ready");

    // Step 1: Victim joins via relay and receives secret reconnectToken + per-sender clientToken
    const victimJoinSend = await postRelay({
      action: "client_send",
      code: "SEC99",
      senderId: "sender_victim",
      payload: { type: "JOIN", playerId: "p-victim-marker", nickname: "VictimMarker" },
    });
    const victimClientToken = victimJoinSend["clientToken"] as string;
    expect(typeof victimClientToken).toBe("string");
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();

    const victimPoll1 = await postRelay({
      action: "client_poll",
      code: "SEC99",
      senderId: "sender_victim",
      clientToken: victimClientToken,
      afterSeq: 0,
    });
    const victimAck = (victimPoll1["messages"] as Array<{ payload: HostToClientMessage }>)[0]
      ?.payload as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
    expect(victimAck.accepted).toBe(true);
    expect(typeof victimAck.reconnectToken).toBe("string");
    const victimToken = victimAck.reconnectToken!;

    // Step 2: Victim submits secret guess in round 1
    await postRelay({
      action: "client_send",
      code: "SEC99",
      senderId: "sender_victim",
      clientToken: victimClientToken,
      payload: {
        type: "SUBMIT_GUESS",
        playerId: "p-victim-marker",
        round: 1,
        guess: "VictimSecretMarker",
      },
    });
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    host.broadcast(room, sanitizeRoomForPeer);
    await flushAsync();
    expect(room.submissions[1]?.["p-victim-marker"]?.rawName).toBe("VictimSecretMarker");

    // Step 3: Control JOIN hijack attempt rejected
    const attackerJoinSend = await postRelay({
      action: "client_send",
      code: "SEC99",
      senderId: "sender_attacker_join",
      payload: { type: "JOIN", playerId: "p-victim-marker", nickname: "Attacker" },
    });
    const attackerJoinClientToken = attackerJoinSend["clientToken"] as string;
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    const attackerJoinPoll = await postRelay({
      action: "client_poll",
      code: "SEC99",
      senderId: "sender_attacker_join",
      clientToken: attackerJoinClientToken,
      afterSeq: 0,
    });
    expect((attackerJoinPoll["messages"] as Array<{ payload: unknown }>)[0]?.payload).toMatchObject(
      {
        type: "JOIN_ACK",
        playerId: "p-victim-marker",
        accepted: false,
      },
    );

    // Step 4: Attacker REJOIN without victim's reconnectToken MUST be rejected without leaking guess
    const attackerRejoinSend = await postRelay({
      action: "client_send",
      code: "SEC99",
      senderId: "sender_attacker_rejoin",
      payload: { type: "REJOIN", playerId: "p-victim-marker", nickname: "VictimMarker" },
    });
    const attackerRejoinClientToken = attackerRejoinSend["clientToken"] as string;
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    const attackerRejoinPoll = await postRelay({
      action: "client_poll",
      code: "SEC99",
      senderId: "sender_attacker_rejoin",
      clientToken: attackerRejoinClientToken,
      afterSeq: 0,
    });
    const attackerRejoinAck = (
      attackerRejoinPoll["messages"] as Array<{ payload: HostToClientMessage }>
    )[0]?.payload as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
    expect(attackerRejoinAck).toMatchObject({
      type: "JOIN_ACK",
      playerId: "p-victim-marker",
      accepted: false,
    });
    expect(attackerRejoinAck.room).toBeUndefined();

    // Step 5: Attacker cannot impersonate victim SUBMIT_GUESS
    await postRelay({
      action: "client_send",
      code: "SEC99",
      senderId: "sender_attacker_rejoin",
      clientToken: attackerRejoinClientToken,
      payload: {
        type: "SUBMIT_GUESS",
        playerId: "p-victim-marker",
        round: 1,
        guess: "OverwrittenByAttacker",
      },
    });
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    expect(room.submissions[1]?.["p-victim-marker"]?.rawName).toBe("VictimSecretMarker");

    // Step 6: Legitimate victim's relay binding is still intact (NOT evicted)
    await postRelay({
      action: "client_send",
      code: "SEC99",
      senderId: "sender_victim",
      clientToken: victimClientToken,
      payload: {
        type: "SUBMIT_GUESS",
        playerId: "p-victim-marker",
        round: 1,
        guess: "VictimUpdatedSecret",
      },
    });
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    expect(room.submissions[1]?.["p-victim-marker"]?.rawName).toBe("VictimUpdatedSecret");

    // Step 7: Mark victim disconnected; unauthenticated JOIN with only "VictimMarker" creates a NEW player
    room.players["p-victim-marker"]!.connected = false;
    room.players["p-victim-marker"]!.score = 120;
    host.broadcast(room, sanitizeRoomForPeer);
    await flushAsync();

    const nickAttackSend = await postRelay({
      action: "client_send",
      code: "SEC99",
      senderId: "sender_nickname_attacker",
      payload: { type: "JOIN", playerId: "p-attacker-new", nickname: "VictimMarker" },
    });
    const nickAttackClientToken = nickAttackSend["clientToken"] as string;
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    const nickAttackPoll = await postRelay({
      action: "client_poll",
      code: "SEC99",
      senderId: "sender_nickname_attacker",
      clientToken: nickAttackClientToken,
      afterSeq: 0,
    });
    const nickAttackAck = (nickAttackPoll["messages"] as Array<{ payload: HostToClientMessage }>)[0]
      ?.payload as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
    expect(nickAttackAck).toMatchObject({
      type: "JOIN_ACK",
      playerId: "p-attacker-new",
      accepted: true,
      assignedNickname: "VictimMarker 2",
    });
    expect(room.players["p-victim-marker"]!.connected).toBe(false);
    expect(room.players["p-victim-marker"]!.score).toBe(120);
    expect(room.players["p-attacker-new"]!.score).toBe(0);

    // Step 8: Legitimate victim REJOIN with valid reconnectToken succeeds and restores seat
    const victimRejoinSend = await postRelay({
      action: "client_send",
      code: "SEC99",
      senderId: "sender_victim_reconnected",
      payload: {
        type: "REJOIN",
        playerId: "p-victim-marker",
        nickname: "VictimMarker",
        reconnectToken: victimToken,
      },
    });
    const victimRejoinClientToken = victimRejoinSend["clientToken"] as string;
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    const victimRejoinPoll = await postRelay({
      action: "client_poll",
      code: "SEC99",
      senderId: "sender_victim_reconnected",
      clientToken: victimRejoinClientToken,
      afterSeq: 0,
    });
    const victimRejoinAck = (
      victimRejoinPoll["messages"] as Array<{ payload: HostToClientMessage }>
    )[0]?.payload as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
    expect(victimRejoinAck).toMatchObject({
      type: "JOIN_ACK",
      playerId: "p-victim-marker",
      accepted: true,
      reconnectToken: victimToken,
    });
    expect(room.players["p-victim-marker"]!.connected).toBe(true);
    expect(room.players["p-victim-marker"]!.score).toBe(120);

    host.dispose();
  });

  it("uploads single baseRoom + playerCurrentSubmissions + senderToPlayerId (no perPlayerRooms / perSenderRooms) and projects without leaking opponent guesses", async () => {
    const capturedRequests: Array<Record<string, unknown>> = [];
    const baseFetch = makeRelayFetch();
    const spyingFetch: FetchLike = async (input, init) => {
      if (typeof init?.body === "string") {
        capturedRequests.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return baseFetch(input, init);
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
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: spyingFetch,
        relayPollIntervalMs: 200,
      },
    );

    host.start("DEDU1");
    await flushAsync();

    // Register Alice and Bob via client_send so they receive clientTokens and bind on host
    const aliceJoinRes = await baseFetch("/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "client_send",
        code: "DEDU1",
        senderId: "sender_alice",
        payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
      }),
    });
    const aliceToken = ((await aliceJoinRes.json()) as { clientToken: string }).clientToken;

    const bobJoinRes = await baseFetch("/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "client_send",
        code: "DEDU1",
        senderId: "sender_bob",
        payload: { type: "JOIN", playerId: "p_bob", nickname: "בוב" },
      }),
    });
    const bobToken = ((await bobJoinRes.json()) as { clientToken: string }).clientToken;

    // Advance one poll cycle so host binds sender_alice -> p_alice and sender_bob -> p_bob
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    for (const phase of ["countdown", "input", "finalizing"] as const) {
      const room = makeRoom("DEDU1");
      room.phase = phase;
      room.version += phase === "countdown" ? 1 : phase === "input" ? 2 : 3;
      host.broadcast(room, sanitizeRoomForPeer);
      await flushAsync();

      const lastBroadcast = [...capturedRequests]
        .reverse()
        .find((r) => r["action"] === "host_broadcast");
      expect(lastBroadcast).toBeDefined();
      expect(lastBroadcast!["baseRoom"]).toBeDefined();
      expect(lastBroadcast!["playerCurrentSubmissions"]).toBeDefined();
      expect(lastBroadcast!["senderToPlayerId"]).toEqual({
        sender_alice: "p_alice",
        sender_bob: "p_bob",
      });
      expect(lastBroadcast!["perPlayerRooms"]).toBeUndefined();
      expect(lastBroadcast!["perSenderRooms"]).toBeUndefined();

      // baseRoom itself must never leak any player's guess during secret phases
      const baseRoom = lastBroadcast!["baseRoom"] as {
        submissions: Record<number, Record<string, unknown>>;
      };
      expect(baseRoom.submissions[1]).toEqual({});

      // Polling as Alice returns ONLY Alice's guess and sanitizedForPlayerId === "p_alice"
      const aliceRes = await baseFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "client_poll",
          code: "DEDU1",
          senderId: "sender_alice",
          clientToken: aliceToken,
          afterSeq: 0,
        }),
      });
      const aliceData = (await aliceRes.json()) as {
        roomSync: {
          room: {
            submissions: Record<number, Record<string, unknown>>;
            sanitizedForPlayerId: string | null;
          };
        };
      };
      expect(aliceData.roomSync.room.sanitizedForPlayerId).toBe("p_alice");
      expect(Object.keys(aliceData.roomSync.room.submissions[1] ?? {})).toEqual(["p_alice"]);
      expect(aliceData.roomSync.room.submissions[1]?.["p_bob"]).toBeUndefined();

      // Polling as Bob returns ONLY Bob's guess and sanitizedForPlayerId === "p_bob"
      const bobRes = await baseFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "client_poll",
          code: "DEDU1",
          senderId: "sender_bob",
          clientToken: bobToken,
          afterSeq: 0,
        }),
      });
      const bobData = (await bobRes.json()) as {
        roomSync: {
          room: {
            submissions: Record<number, Record<string, unknown>>;
            sanitizedForPlayerId: string | null;
          };
        };
      };
      expect(bobData.roomSync.room.sanitizedForPlayerId).toBe("p_bob");
      expect(Object.keys(bobData.roomSync.room.submissions[1] ?? {})).toEqual(["p_bob"]);
      expect(bobData.roomSync.room.submissions[1]?.["p_alice"]).toBeUndefined();
    }

    host.dispose();
  });

  it("gates client_poll by sinceVersion (< 200 bytes when unchanged) while still delivering unread messages and supporting mid-round reconnect", async () => {
    const relayFetch = makeRelayFetch();
    const postRaw = async (body: Record<string, unknown>) => {
      const res = await relayFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      return {
        status: res.status,
        byteLength: new TextEncoder().encode(text).byteLength,
        data: JSON.parse(text) as Record<string, unknown>,
      };
    };

    await postRaw({ action: "host_open", code: "VER77", hostToken: "tok" });
    const aliceJoin = await postRaw({
      action: "client_send",
      code: "VER77",
      senderId: "s_alice",
      payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
    });
    const aliceToken = aliceJoin.data["clientToken"] as string;

    const room = makeRoom("VER77");
    room.version = 5;

    await postRaw({
      action: "host_broadcast",
      code: "VER77",
      hostToken: "tok",
      serverNow: 555_000,
      baseRoom: sanitizeRoomForPeer(room, null),
      playerCurrentSubmissions: room.submissions[1],
      senderToPlayerId: { s_alice: "p_alice" },
    });

    // 1. Poll with sinceVersion === current version -> roomSync: null and < 200 bytes
    const idlePoll = await postRaw({
      action: "client_poll",
      code: "VER77",
      senderId: "s_alice",
      clientToken: aliceToken,
      afterSeq: 0,
      sinceVersion: 5,
    });
    expect(idlePoll.status).toBe(200);
    expect(idlePoll.data["roomSync"]).toBeNull();
    expect(idlePoll.byteLength).toBeLessThan(200);

    // 2. Unread outbox messages are STILL returned even when sinceVersion matches
    await postRaw({
      action: "host_send",
      code: "VER77",
      hostToken: "tok",
      targetSenderId: "s_alice",
      payload: { type: "PONG", ts: 1, serverNow: 2 },
    });
    const msgPoll = await postRaw({
      action: "client_poll",
      code: "VER77",
      senderId: "s_alice",
      clientToken: aliceToken,
      afterSeq: 0,
      sinceVersion: 5,
    });
    expect(msgPoll.data["roomSync"]).toBeNull();
    expect(msgPoll.data["messages"]).toHaveLength(1);

    // 3. Mid-round reconnect with fresh senderId + sinceVersion: 0 recovers Alice's locked submission without leaking Bob's
    const aliceRejoin = await postRaw({
      action: "client_send",
      code: "VER77",
      senderId: "s_alice_rejoined",
      payload: { type: "REJOIN", playerId: "p_alice", nickname: "אליס" },
    });
    const aliceRejoinToken = aliceRejoin.data["clientToken"] as string;

    await postRaw({
      action: "host_broadcast",
      code: "VER77",
      hostToken: "tok",
      serverNow: 556_000,
      baseRoom: sanitizeRoomForPeer(room, null),
      playerCurrentSubmissions: room.submissions[1],
      senderToPlayerId: { s_alice_rejoined: "p_alice" },
    });

    const rejoinPoll = await postRaw({
      action: "client_poll",
      code: "VER77",
      senderId: "s_alice_rejoined",
      clientToken: aliceRejoinToken,
      afterSeq: 0,
      sinceVersion: 0,
    });
    const rejoinSync = rejoinPoll.data["roomSync"] as {
      room: {
        version: number;
        submissions: Record<number, Record<string, { rawName: string }>>;
        sanitizedForPlayerId: string;
      };
      serverNow: number;
    };
    expect(rejoinSync).not.toBeNull();
    expect(rejoinSync.room.version).toBe(5);
    expect(rejoinSync.room.sanitizedForPlayerId).toBe("p_alice");
    expect(rejoinSync.room.submissions[1]?.["p_alice"]?.rawName).toBe("אחיתופל");
    expect(rejoinSync.room.submissions[1]?.["p_bob"]).toBeUndefined();

    // Old senderId no longer receives snapshots once rebound
    const stalePoll = await postRaw({
      action: "client_poll",
      code: "VER77",
      senderId: "s_alice",
      clientToken: aliceToken,
      afterSeq: 0,
      sinceVersion: 0,
    });
    expect(stalePoll.status).toBe(200);
    expect(stalePoll.data["roomSync"]).toBeNull();
  });

  it("stops invoking onRoomSync on idle relay polls when room.version is unchanged", async () => {
    const pollBodies: Array<Record<string, unknown>> = [];
    const baseFetch = makeRelayFetch();
    const spyingFetch: FetchLike = async (input, init) => {
      if (typeof init?.body === "string") {
        const parsed = JSON.parse(init.body) as Record<string, unknown>;
        if (parsed["action"] === "client_poll") {
          pollBodies.push(parsed);
        }
      }
      return baseFetch(input, init);
    };

    const onRoomSync = vi.fn();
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
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: spyingFetch,
        relayPollIntervalMs: 200,
      },
    );

    host.start("IDL01");
    await flushAsync();

    const client = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync,
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: spyingFetch,
        relayPollIntervalMs: 200,
      },
    );

    client.connect("IDL01", "p_alice", "אליס");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    // Host broadcasts version 5 once
    const roomV5 = makeRoom("IDL01");
    roomV5.version = 5;
    host.broadcast(roomV5, sanitizeRoomForPeer);
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    expect(onRoomSync).toHaveBeenCalledTimes(1);

    // Advance 5 more idle poll cycles -> client sends sinceVersion: 5 and onRoomSync stays at 1
    for (let i = 0; i < 5; i += 1) {
      await vi.advanceTimersByTimeAsync(250);
      await flushAsync();
    }
    expect(onRoomSync).toHaveBeenCalledTimes(1);
    expect(pollBodies.at(-1)?.["sinceVersion"]).toBe(5);

    // Host broadcasts version 6 -> client receives the update once
    const roomV6 = makeRoom("IDL01");
    roomV6.version = 6;
    roomV6.updatedAt = roomV5.updatedAt + 1000;
    host.broadcast(roomV6, sanitizeRoomForPeer);
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    expect(onRoomSync).toHaveBeenCalledTimes(2);
    expect(onRoomSync.mock.calls.at(-1)?.[0].version).toBe(6);

    client.dispose();
    host.dispose();
  });
  it("re-registers a fresh senderId and clientToken cleanly when a relay client reconnects via REJOIN", async () => {
    const relayFetch = makeRelayFetch();
    const onRoomSync = vi.fn();
    const onJoinAck = vi.fn();
    const onClientError = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({
          accepted: true,
          assignedNickname: nick || "אליס",
        }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch,
        relayPollIntervalMs: 200,
      },
    );

    host.start("RLY03");
    await flushAsync();
    expect(host.status).toBe("ready");

    const client = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync,
        onJoinAck,
        onKicked: vi.fn(),
        onError: onClientError,
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS should not be used when relay succeeds");
        },
        broadcastChannelFactory: () => null,
        relayFetch,
        relayPollIntervalMs: 200,
      },
    );

    // Initial JOIN issues host reconnectToken
    client.connect("RLY03", "p_alice", "אליס");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();
    expect(client.status).toBe("ready");

    const initialAck = onJoinAck.mock.calls.at(-1)?.[0] as Extract<
      HostToClientMessage,
      { type: "JOIN_ACK" }
    >;
    expect(typeof initialAck?.reconnectToken).toBe("string");

    // Reconnect with REJOIN + host-issued reconnectToken registers a fresh senderId + clientToken
    client.connect("RLY03", "p_alice", "אליס", true, initialAck.reconnectToken);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();
    expect(client.status).toBe("ready");
    expect(onClientError).not.toHaveBeenCalled();

    // Host broadcasts after REJOIN -> new senderId receives Alice's sanitized snapshot
    host.broadcast(makeRoom("RLY03"), sanitizeRoomForPeer);
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    expect(onRoomSync).toHaveBeenCalled();
    const lastRoom = onRoomSync.mock.calls.at(-1)?.[0];
    expect(Object.keys(lastRoom.submissions[1] ?? {})).toEqual(["p_alice"]);
    expect(lastRoom.submissions[1]?.["p_bob"]).toBeUndefined();

    client.dispose();
    host.dispose();
  });
  it("rejects host_open overwrite from a different hostToken and preserves original host access", async () => {
    const relayFetch = makeRelayFetch();
    const post = async (body: Record<string, unknown>) => {
      const res = await relayFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    };

    // 1. Legitimate host opens room
    const open1 = await post({
      action: "host_open",
      code: "TEST1",
      hostToken: "legit-host-token-marker",
    });
    expect(open1.status).toBe(200);
    expect(open1.data).toEqual({ ok: true });

    // Queue a client message so we can confirm state is not wiped
    const sendRes = await post({
      action: "client_send",
      code: "TEST1",
      senderId: "sender_alice",
      payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
    });
    expect(sendRes.status).toBe(200);

    // 2. Different hostToken attempting host_open is rejected with 409 ROOM_ALREADY_EXISTS
    const open2 = await post({
      action: "host_open",
      code: "TEST1",
      hostToken: "takeover-host-token-marker",
    });
    expect(open2.status).toBe(409);
    expect(open2.data).toEqual({ ok: false, error: "ROOM_ALREADY_EXISTS" });

    // 3. Original host retains host_poll access and queued messages
    const legitPoll = await post({
      action: "host_poll",
      code: "TEST1",
      hostToken: "legit-host-token-marker",
      afterSeq: 0,
    });
    expect(legitPoll.status).toBe(200);
    expect(legitPoll.data).toEqual({
      ok: true,
      messages: [
        {
          id: expect.any(String),
          seq: expect.any(Number),
          senderId: "sender_alice",
          payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
        },
      ],
      presence: {
        sender_alice: expect.any(Number),
      },
    });

    // 4. Attacker host_poll is rejected with 403 FORBIDDEN
    const attackerPoll = await post({
      action: "host_poll",
      code: "TEST1",
      hostToken: "takeover-host-token-marker",
      afterSeq: 0,
    });
    expect(attackerPoll.status).toBe(403);
    expect(attackerPoll.data).toEqual({ ok: false, error: "FORBIDDEN" });
  });

  it("treats host_open with the same hostToken as an idempotent refresh without wiping queues", async () => {
    const relayFetch = makeRelayFetch();
    const post = async (body: Record<string, unknown>) => {
      const res = await relayFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    };

    expect(
      (await post({ action: "host_open", code: "IDEM1", hostToken: "host-token-1" })).status,
    ).toBe(200);

    await post({
      action: "client_send",
      code: "IDEM1",
      senderId: "sender_alice",
      payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
    });

    // Advance 1 hour and retry host_open with the same token
    vi.advanceTimersByTime(60 * 60 * 1000);
    const retryOpen = await post({
      action: "host_open",
      code: "IDEM1",
      hostToken: "host-token-1",
    });
    expect(retryOpen.status).toBe(200);
    expect(retryOpen.data).toEqual({ ok: true });

    // Queued message is still intact
    const pollRes = await post({
      action: "host_poll",
      code: "IDEM1",
      hostToken: "host-token-1",
      afterSeq: 0,
    });
    expect(pollRes.status).toBe(200);
    expect(pollRes.data["messages"]).toHaveLength(1);
  });

  it("allows a new host_open after host_close or ROOM_TTL_MS expiry", async () => {
    const relayFetch = makeRelayFetch();
    const post = async (body: Record<string, unknown>) => {
      const res = await relayFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    };

    // Reuse after host_close
    expect((await post({ action: "host_open", code: "REUS1", hostToken: "host-a" })).status).toBe(
      200,
    );
    expect((await post({ action: "host_close", code: "REUS1", hostToken: "host-a" })).status).toBe(
      200,
    );
    expect((await post({ action: "host_open", code: "REUS1", hostToken: "host-b" })).status).toBe(
      200,
    );
    expect(
      (await post({ action: "host_poll", code: "REUS1", hostToken: "host-b", afterSeq: 0 })).status,
    ).toBe(200);

    // Reuse after ROOM_TTL_MS (2 hours) expiry
    vi.advanceTimersByTime(2 * 60 * 60 * 1000 + 1);
    const afterExpiry = await post({
      action: "host_open",
      code: "REUS1",
      hostToken: "host-c",
    });
    expect(afterExpiry.status).toBe(200);
    expect(afterExpiry.data).toEqual({ ok: true });

    expect(
      (await post({ action: "host_poll", code: "REUS1", hostToken: "host-c", afterSeq: 0 })).status,
    ).toBe(200);
    expect(
      (await post({ action: "host_poll", code: "REUS1", hostToken: "host-b", afterSeq: 0 })).status,
    ).toBe(403);
  });

  it("prevents concurrent host_open requests from overwriting each other", async () => {
    const relayFetch = makeRelayFetch();
    const post = async (body: Record<string, unknown>) => {
      const res = await relayFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    };

    const [resA, resB] = await Promise.all([
      post({ action: "host_open", code: "RACE1", hostToken: "host-alpha" }),
      post({ action: "host_open", code: "RACE1", hostToken: "host-beta" }),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const winnerToken = resA.status === 200 ? "host-alpha" : "host-beta";
    const loserToken = resA.status === 200 ? "host-beta" : "host-alpha";

    expect(
      (await post({ action: "host_poll", code: "RACE1", hostToken: winnerToken, afterSeq: 0 }))
        .status,
    ).toBe(200);
    expect(
      (await post({ action: "host_poll", code: "RACE1", hostToken: loserToken, afterSeq: 0 }))
        .status,
    ).toBe(403);
  });

  it("retries with a fresh room code in HostTransport when relay host_open returns 409", async () => {
    const relayFetch = makeRelayFetch();

    // Occupy TAKEN1 with another host
    const host1 = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: () => ({ accepted: true }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch,
        relayPollIntervalMs: 0,
      },
    );
    host1.start("TAKEN1");
    await flushAsync();
    expect(host1.status).toBe("ready");
    expect(host1.roomCode).toBe("TAKEN1");

    // Second host collides on TAKEN1 and should rotate to FRESH1
    const onRoomCodeChanged = vi.fn();
    const host2 = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: () => ({ accepted: true }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
        onRoomCodeChanged,
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch,
        relayPollIntervalMs: 0,
        generateRoomCode: () => "FRESH1",
      },
    );

    host2.start("TAKEN1");
    await flushAsync(60);

    expect(onRoomCodeChanged).toHaveBeenCalledWith("FRESH1");
    expect(host2.roomCode).toBe("FRESH1");
    expect(host2.status).toBe("ready");

    // Exhausting retries on consecutive 409s transitions host to error
    const host3 = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: () => ({ accepted: true }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch,
        relayPollIntervalMs: 0,
        generateRoomCode: () => "FRESH1",
        maxUnavailableIdRetries: 1,
      },
    );

    host3.start("TAKEN1");
    await flushAsync(60);
    expect(host3.status).toBe("error");

    host3.dispose();
    host2.dispose();
    host1.dispose();
  });

  it("runs bounded exponential-backoff reconnects in relay mode, supports manual reconnect(), and treats 404 ROOM_NOT_FOUND as terminal room_closed", async () => {
    const baseRelayFetch = makeRelayFetch();
    let failNetwork = false;
    const flakyRelayFetch: FetchLike = async (url, init) => {
      if (failNetwork) {
        throw new Error("Simulated offline network");
      }
      return baseRelayFetch(url, init);
    };

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({
          accepted: true,
          assignedNickname: nick || "אליס",
          room: sanitizeRoomForPeer(makeRoom("RLY77"), _id),
        }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS should not be used");
        },
        broadcastChannelFactory: () => null,
        relayFetch: baseRelayFetch,
        relayPollIntervalMs: 100,
      },
    );

    host.start("RLY77");
    await flushAsync();

    const reconnectStates: Array<{
      state: string;
      attempt: number;
      maxAttempts: number;
      reason: string | null;
    }> = [];
    const onHostDisconnected = vi.fn();

    const client = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onReconnectStateChange: (s) => reconnectStates.push({ ...s }),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected,
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS should not be used during relay reconnect");
        },
        broadcastChannelFactory: () => null,
        relayFetch: flakyRelayFetch,
        relayPollIntervalMs: 100,
        reconnectBaseDelayMs: 200,
        maxReconnectAttempts: 2,
      },
    );

    client.connect("RLY77", "p_alice", "אליס");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();

    expect(client.status).toBe("ready");
    expect(client.reconnectState).toEqual({
      state: "idle",
      attempt: 0,
      maxAttempts: 2,
      reason: null,
    });

    // Drop network -> 5 consecutive poll errors trigger bounded backoff retries (attempt 1: 200ms, attempt 2: 400ms) -> terminal offline
    failNetwork = true;
    for (let i = 0; i < 6; i += 1) {
      await vi.advanceTimersByTimeAsync(110);
      await flushAsync();
    }

    expect(client.status).toBe("reconnecting");
    expect(client.reconnectState).toEqual({
      state: "reconnecting",
      attempt: 1,
      maxAttempts: 2,
      reason: null,
    });
    expect(onHostDisconnected).not.toHaveBeenCalled();

    // Advance past attempt 1 (200ms) -> fails -> schedules attempt 2 (400ms)
    await vi.advanceTimersByTimeAsync(210);
    await flushAsync();
    expect(client.status).toBe("reconnecting");
    expect(client.reconnectState).toEqual({
      state: "reconnecting",
      attempt: 2,
      maxAttempts: 2,
      reason: null,
    });

    // Advance past attempt 2 (400ms) -> exhausts retries -> offline (connection_lost)
    await vi.advanceTimersByTimeAsync(410);
    await flushAsync();
    expect(client.status).toBe("offline");
    expect(client.reconnectState).toEqual({
      state: "offline",
      attempt: 2,
      maxAttempts: 2,
      reason: "connection_lost",
    });
    expect(onHostDisconnected).toHaveBeenCalledTimes(1);

    // Restore network and call manual reconnect() -> transitions back to reconnecting (attempt 1) -> ready
    failNetwork = false;
    expect(client.reconnect()).toBe(true);
    expect(client.status).toBe("reconnecting");
    expect(client.reconnectState).toEqual({
      state: "reconnecting",
      attempt: 1,
      maxAttempts: 2,
      reason: null,
    });

    await flushAsync();
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();

    expect(client.status).toBe("ready");
    expect(client.reconnectState).toEqual({
      state: "idle",
      attempt: 0,
      maxAttempts: 2,
      reason: null,
    });

    // Closing host room -> relay returns 404 ROOM_NOT_FOUND -> immediately enters terminal offline (room_closed) without retries
    host.dispose();
    await flushAsync();
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();

    expect(client.status).toBe("offline");
    expect(client.reconnectState).toEqual({
      state: "offline",
      attempt: 0,
      maxAttempts: 2,
      reason: "room_closed",
    });
    expect(onHostDisconnected).toHaveBeenCalledTimes(2);
    expect(reconnectStates.some((s) => s.state === "reconnecting" && s.attempt === 1)).toBe(true);
    expect(reconnectStates.some((s) => s.state === "offline" && s.reason === "room_closed")).toBe(
      true,
    );

    client.dispose();
  });

  it("awaits relayPost in submitGuess and returns false on network error, 500, 404 ROOM_NOT_FOUND, or 410 ROOM_CLOSED", async () => {
    const baseRelayFetch = makeRelayFetch();
    let mode: "ok" | "network_fail" | "server_500" | "room_404" | "room_410" = "ok";
    const controlledFetch: FetchLike = async (url, init) => {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      if (body.action === "client_send" && body.payload?.type === "SUBMIT_GUESS") {
        if (mode === "network_fail") {
          throw new Error("Network dropped");
        }
        if (mode === "server_500") {
          return new Response(JSON.stringify({ ok: false, error: "INTERNAL" }), { status: 500 });
        }
        if (mode === "room_404") {
          return new Response(JSON.stringify({ ok: false, error: "ROOM_NOT_FOUND" }), {
            status: 404,
          });
        }
        if (mode === "room_410") {
          return new Response(JSON.stringify({ ok: false, error: "ROOM_CLOSED" }), {
            status: 410,
          });
        }
      }
      return baseRelayFetch(url, init);
    };

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({
          accepted: true,
          assignedNickname: nick || "אליס",
          room: sanitizeRoomForPeer(makeRoom("SUB88"), _id),
        }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS should not be used");
        },
        broadcastChannelFactory: () => null,
        relayFetch: baseRelayFetch,
        relayPollIntervalMs: 100,
      },
    );

    host.start("SUB88");
    await flushAsync();

    const onHostDisconnected = vi.fn();
    const client = createClientTransport(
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
          throw new Error("PeerJS should not be used");
        },
        broadcastChannelFactory: () => null,
        relayFetch: controlledFetch,
        relayPollIntervalMs: 100,
      },
    );

    client.connect("SUB88", "p_alice", "אליס");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();
    expect(client.status).toBe("ready");

    mode = "network_fail";
    expect(await client.submitGuess(1, "עתליה")).toBe(false);

    mode = "server_500";
    expect(await client.submitGuess(1, "עתליה")).toBe(false);

    mode = "ok";
    expect(await client.submitGuess(1, "עתליה")).toBe(true);

    mode = "room_410";
    expect(await client.submitGuess(1, "עתליה")).toBe(false);
    expect(client.status).toBe("offline");
    expect(client.reconnectState.reason).toBe("room_closed");
    expect(onHostDisconnected).toHaveBeenCalledTimes(1);

    client.dispose();
    host.dispose();
  });

  it("skips host_broadcast and backs off host_poll to idle interval when 0 relay players exist, then sends immediate snapshot and resumes 750ms polling on first join", async () => {
    const actions: Array<{ action: string; version?: number }> = [];
    const baseFetch = makeRelayFetch();
    const spyingFetch: FetchLike = async (input, init) => {
      if (typeof init?.body === "string") {
        const parsed = JSON.parse(init.body) as Record<string, unknown>;
        const baseRoom = parsed["baseRoom"] as { version?: number } | undefined;
        actions.push({
          action: String(parsed["action"]),
          version: baseRoom?.version,
        });
      }
      return baseFetch(input, init);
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
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: spyingFetch,
        // Use production defaults: 750ms active, 3000ms idle
      },
    );

    host.start("IDLE1");
    await flushAsync();
    expect(host.status).toBe("ready");

    // Multiple broadcasts with 0 relay players must emit 0 host_broadcast POSTs
    const roomV1 = makeRoom("IDLE1");
    roomV1.players = {};
    roomV1.version = 1;
    const roomV2 = makeRoom("IDLE1");
    roomV2.players = {};
    roomV2.version = 2;
    host.broadcast(roomV1, sanitizeRoomForPeer);
    host.broadcast(roomV2, sanitizeRoomForPeer);
    await flushAsync();

    expect(actions.filter((a) => a.action === "host_broadcast")).toHaveLength(0);

    // Clear initial open + initial poll, then advance 6000ms -> should poll only twice at 3000ms idle interval
    actions.length = 0;
    await vi.advanceTimersByTimeAsync(6000);
    await flushAsync();
    const idlePolls = actions.filter((a) => a.action === "host_poll");
    expect(idlePolls).toHaveLength(2);
    expect(actions.filter((a) => a.action === "host_broadcast")).toHaveLength(0);

    // First relay player joins
    const joinRes = await baseFetch("/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "client_send",
        code: "IDLE1",
        senderId: "sender_alice",
        payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
      }),
    });
    const aliceToken = ((await joinRes.json()) as { clientToken: string }).clientToken;

    // Advance one idle interval (3000ms) so host picks up JOIN, plus 50ms for any CAS retry jitter
    actions.length = 0;
    await vi.advanceTimersByTimeAsync(3000);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(50);
    await flushAsync();

    // First relay join must immediately publish the latest snapshot (version 2)
    const immediateBroadcasts = actions.filter((a) => a.action === "host_broadcast");
    expect(immediateBroadcasts).toHaveLength(1);
    expect(immediateBroadcasts[0]?.version).toBe(2);

    // Verify Alice can immediately poll the snapshot
    const alicePollRes = await baseFetch("/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "client_poll",
        code: "IDLE1",
        senderId: "sender_alice",
        clientToken: aliceToken,
        afterSeq: 0,
      }),
    });
    const alicePollData = (await alicePollRes.json()) as {
      roomSync: { room: { version: number } } | null;
    };
    expect(alicePollData.roomSync?.room.version).toBe(2);

    // With 1 active relay player, polling resumes 750ms interval (4 polls in 3000ms)
    actions.length = 0;
    await vi.advanceTimersByTimeAsync(3000);
    await flushAsync();
    expect(actions.filter((a) => a.action === "host_poll")).toHaveLength(4);

    // Kick the only relay player -> backs off to 3000ms idle interval and skips broadcasts again
    host.kickPeer("p_alice", "done");
    await flushAsync();

    actions.length = 0;
    const roomV3 = makeRoom("IDLE1");
    roomV3.version = 3;
    host.broadcast(roomV3, sanitizeRoomForPeer);
    await vi.advanceTimersByTimeAsync(6000);
    await flushAsync();

    expect(actions.filter((a) => a.action === "host_broadcast")).toHaveLength(0);
    expect(actions.filter((a) => a.action === "host_poll")).toHaveLength(2);

    host.dispose();
  });

  it("coalesces synchronous back-to-back host.broadcast calls into single-flight POSTs and stores the highest room.version", async () => {
    const baseFetch = makeRelayFetch();
    let inFlightBroadcasts = 0;
    let maxInFlightBroadcasts = 0;
    const sentBroadcastVersions: number[] = [];
    const pendingBroadcastGates: Array<() => void> = [];

    const gatedFetch: FetchLike = async (input, init) => {
      if (typeof init?.body === "string") {
        const parsed = JSON.parse(init.body) as Record<string, unknown>;
        if (parsed["action"] === "host_broadcast") {
          inFlightBroadcasts += 1;
          maxInFlightBroadcasts = Math.max(maxInFlightBroadcasts, inFlightBroadcasts);
          const baseRoom = parsed["baseRoom"] as { version?: number } | undefined;
          if (typeof baseRoom?.version === "number") {
            sentBroadcastVersions.push(baseRoom.version);
          }
          await new Promise<void>((resolve) => {
            pendingBroadcastGates.push(resolve);
          });
          try {
            return await baseFetch(input, init);
          } finally {
            inFlightBroadcasts -= 1;
          }
        }
      }
      return baseFetch(input, init);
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
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: gatedFetch,
        relayPollIntervalMs: 200,
      },
    );

    host.start("COAL1");
    await flushAsync();

    const joinRes = await baseFetch("/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "client_send",
        code: "COAL1",
        senderId: "sender_alice",
        payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
      }),
    });
    const aliceToken = ((await joinRes.json()) as { clientToken: string }).clientToken;

    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    // Fire three synchronous back-to-back broadcasts while POST #1 is still in flight
    const roomV10 = makeRoom("COAL1");
    roomV10.version = 10;
    const roomV11 = makeRoom("COAL1");
    roomV11.version = 11;
    const roomV12 = makeRoom("COAL1");
    roomV12.version = 12;

    host.broadcast(roomV10, sanitizeRoomForPeer);
    host.broadcast(roomV11, sanitizeRoomForPeer);
    host.broadcast(roomV12, sanitizeRoomForPeer);
    await flushAsync();

    // Only 1 host_broadcast POST may be in flight at any time
    expect(maxInFlightBroadcasts).toBe(1);
    expect(inFlightBroadcasts).toBe(1);
    expect(pendingBroadcastGates).toHaveLength(1);
    expect(sentBroadcastVersions).toEqual([10]);

    // Release POST #1 -> queued v11 was coalesced into v12, so POST #2 sends v12
    pendingBroadcastGates.shift()!();
    await flushAsync();

    expect(maxInFlightBroadcasts).toBe(1);
    expect(inFlightBroadcasts).toBe(1);
    expect(pendingBroadcastGates).toHaveLength(1);
    expect(sentBroadcastVersions).toEqual([10, 12]);

    // Release POST #2 -> queue drains cleanly
    pendingBroadcastGates.shift()!();
    await flushAsync();

    expect(inFlightBroadcasts).toBe(0);
    expect(maxInFlightBroadcasts).toBe(1);

    // Server stored the highest version (12)
    const pollRes = await baseFetch("/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "client_poll",
        code: "COAL1",
        senderId: "sender_alice",
        clientToken: aliceToken,
        afterSeq: 0,
      }),
    });
    const pollData = (await pollRes.json()) as {
      roomSync: { room: { version: number } } | null;
    };
    expect(pollData.roomSync?.room.version).toBe(12);

    host.dispose();
  });

  it("rate-limits burst host_open room creation per IP with 429 RATE_LIMITED and Retry-After", async () => {
    const statuses: number[] = [];
    let firstThrottledRetryAfter: string | null = null;
    let firstThrottledBody: Record<string, unknown> | null = null;

    for (let i = 1; i <= 50; i += 1) {
      const code = `TEST${String(i).padStart(4, "0")}`;
      const req = new Request("https://namesis.local/api/room", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-nf-client-connection-ip": "203.0.113.10",
        },
        body: JSON.stringify({ action: "host_open", code, hostToken: "probe-host-token" }),
      });
      const res = await handler(req, { ip: "203.0.113.10" } as Context);
      statuses.push(res.status);
      if (res.status === 429 && firstThrottledBody === null) {
        firstThrottledRetryAfter = res.headers.get("Retry-After");
        firstThrottledBody = (await res.json()) as Record<string, unknown>;
      }
    }

    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(200));
    expect(statuses.slice(10)).toEqual(Array(40).fill(429));
    expect(firstThrottledBody).toEqual({ ok: false, error: "RATE_LIMITED" });
    expect(Number(firstThrottledRetryAfter)).toBeGreaterThanOrEqual(1);
    expect(Number(firstThrottledRetryAfter)).toBeLessThanOrEqual(600);

    // Rejected room TEST0050 was not persisted
    const pollRejected = await handler(
      new Request("https://namesis.local/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "host_poll",
          code: "TEST0050",
          hostToken: "probe-host-token",
          afterSeq: 0,
        }),
      }),
    );
    expect(pollRejected.status).toBe(404);

    // Advancing past the 10-minute window restores room creation quota
    vi.advanceTimersByTime(10 * 60 * 1000 + 1);
    const afterWindow = await handler(
      new Request("https://namesis.local/api/room", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-nf-client-connection-ip": "203.0.113.10",
        },
        body: JSON.stringify({
          action: "host_open",
          code: "TEST0051",
          hostToken: "probe-host-token",
        }),
      }),
      { ip: "203.0.113.10" } as Context,
    );
    expect(afterWindow.status).toBe(200);
  });

  it("exempts idempotent same-hostToken refreshes from host_open rate limiting", async () => {
    const ip = "203.0.113.55";
    const postAsIp = (body: Record<string, unknown>) =>
      handler(
        new Request("https://namesis.local/api/room", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
        { ip } as Context,
      );

    // Create 10 rooms to exhaust the per-IP window
    for (let i = 1; i <= 10; i += 1) {
      const res = await postAsIp({
        action: "host_open",
        code: `IDMP${String(i).padStart(2, "0")}`,
        hostToken: `token-${i}`,
      });
      expect(res.status).toBe(200);
    }

    // Creating an 11th distinct room is throttled
    const blocked = await postAsIp({
      action: "host_open",
      code: "IDMP11",
      hostToken: "token-11",
    });
    expect(blocked.status).toBe(429);

    // Idempotent refresh on an existing room with matching hostToken still succeeds
    for (let i = 0; i < 5; i += 1) {
      const refresh = await postAsIp({
        action: "host_open",
        code: "IDMP01",
        hostToken: "token-1",
      });
      expect(refresh.status).toBe(200);
      expect(await refresh.json()).toEqual({ ok: true });
    }
  });

  it("isolates host_open rate limits per trusted X-Forwarded-For IP, ignores spoofed prefixes and x-nf-client-connection-ip, and falls back to context.ip", async () => {
    // Exhaust IP A via trusted right-most X-Forwarded-For IP while prepending spoofed entries
    for (let i = 1; i <= 10; i += 1) {
      const res = await handler(
        new Request("https://namesis.local/api/room", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-forwarded-for": `192.0.2.${i}, 198.51.100.1`,
            "x-nf-client-connection-ip": `203.0.113.${i}`,
          },
          body: JSON.stringify({
            action: "host_open",
            code: `IPA${String(i).padStart(3, "0")}`,
            hostToken: "tok-a",
          }),
        }),
      );
      expect(res.status).toBe(200);
    }

    const blockedA = await handler(
      new Request("https://namesis.local/api/room", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-for": "192.0.2.99, 198.51.100.1",
          "x-nf-client-connection-ip": "203.0.113.99",
        },
        body: JSON.stringify({ action: "host_open", code: "IPA011", hostToken: "tok-a" }),
      }),
    );
    expect(blockedA.status).toBe(429);

    // Different IP B via direct context.ip fallback is unaffected (x-nf-client-connection-ip is ignored)
    const allowedB = await handler(
      new Request("https://namesis.local/api/room", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-nf-client-connection-ip": "198.51.100.1",
        },
        body: JSON.stringify({ action: "host_open", code: "IPB001", hostToken: "tok-b" }),
      }),
      { ip: "198.51.100.2" } as Context,
    );
    expect(allowedB.status).toBe(200);

    // Distinct trusted X-Forwarded-For client IPs receive isolated buckets
    for (let i = 1; i <= 11; i += 1) {
      const res = await handler(
        new Request("https://namesis.local/api/room", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-forwarded-for": `192.0.2.${i}`,
          },
          body: JSON.stringify({
            action: "host_open",
            code: `XFF${String(i).padStart(3, "0")}`,
            hostToken: "tok-xff",
          }),
        }),
      );
      expect(res.status).toBe(200);
    }
  });

  it("enforces memoryStoreMap room capacity with 503 CAPACITY_EXCEEDED and prunes expired idle rooms", async () => {
    setMaxMemoryRoomsForTests(3);

    const openRoom = (code: string, ip: string, hostToken = "tok") =>
      handler(
        new Request("https://namesis.local/api/room", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "host_open", code, hostToken }),
        }),
        { ip } as Context,
      );

    expect((await openRoom("CAP01", "203.0.113.1")).status).toBe(200);
    expect((await openRoom("CAP02", "203.0.113.2")).status).toBe(200);
    expect((await openRoom("CAP03", "203.0.113.3")).status).toBe(200);

    // 4th active room exceeds capacity even from a fresh IP
    const rejected = await openRoom("CAP04", "203.0.113.4");
    expect(rejected.status).toBe(503);
    expect(await rejected.json()).toEqual({ ok: false, error: "CAPACITY_EXCEEDED" });

    // Join a client to CAP01 so CAP01 uses full 2h TTL while CAP02/CAP03 remain idle (15m TTL)
    const joinRes = await handler(
      new Request("https://namesis.local/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "client_send",
          code: "CAP01",
          senderId: "sender_alive",
          payload: { type: "JOIN", playerId: "p_alive", nickname: "אליס" },
        }),
      }),
    );
    expect(joinRes.status).toBe(200);

    // Advance 15 minutes + 1ms: idle rooms CAP02 & CAP03 expire and are pruned on next host_open
    vi.advanceTimersByTime(15 * 60 * 1000 + 1);

    const afterPrune = await openRoom("CAP04", "203.0.113.4");
    expect(afterPrune.status).toBe(200);
    expect(await afterPrune.json()).toEqual({ ok: true });

    // Active room CAP01 (with a joined client) is still alive after 15 minutes
    const cap01Poll = await handler(
      new Request("https://namesis.local/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "host_poll",
          code: "CAP01",
          hostToken: "tok",
          afterSeq: 0,
        }),
      }),
    );
    expect(cap01Poll.status).toBe(200);
  });

  it("caps synthetic relay JOIN floods at MAX_PLAYERS_PER_ROOM, rejects excess senders at MAX_SENDERS_PER_ROOM, allows REJOIN when full, and frees seats on kick/leave", async () => {
    const relayFetch = makeRelayFetch();
    const room = makeRoom("CAP99");
    room.players = {};
    room.submissions = { 1: {} };
    room.submittedPlayerIds = [];

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (playerId, nickname, isRejoin) => {
          const existing = room.players[playerId];
          if (existing) {
            if (!isRejoin) {
              return { accepted: false, reason: "שחקן עם מזהה זה כבר מחובר לחדר" };
            }
            existing.connected = true;
            return {
              accepted: true,
              assignedNickname: existing.nickname,
              room: sanitizeRoomForPeer(room, playerId),
            };
          }
          if (Object.keys(room.players).length >= MAX_PLAYERS_PER_ROOM) {
            return { accepted: false, reason: "החדר מלא" };
          }
          room.players[playerId] = {
            id: playerId,
            nickname,
            score: 0,
            isBot: false,
            isHost: false,
            connected: true,
            joinedMidRound: false,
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
        onClientSubmit: vi.fn(),
        onClientLeave: (playerId) => {
          delete room.players[playerId];
        },
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch,
        relayPollIntervalMs: 100,
      },
    );

    const postRaw = async (body: Record<string, unknown>, clientIp?: string) => {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (clientIp) {
        headers["x-forwarded-for"] = clientIp;
      }
      const res = await relayFetch("/api/room", {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    };

    host.start("CAP99");
    await flushAsync();
    expect(host.status).toBe("ready");

    // Send 60 distinct synthetic JOIN requests from distinct IPs via relay
    const senderTokens = new Map<string, string>();
    let rejectedByRelay429 = 0;

    for (let i = 1; i <= 60; i += 1) {
      const senderId = `probe_s_${i}`;
      const res = await postRaw(
        {
          action: "client_send",
          code: "CAP99",
          senderId,
          payload: { type: "JOIN", playerId: `probe_p_${i}`, nickname: `Probe ${i}` },
        },
        `198.51.100.${i}`,
      );
      if (res.status === 429) {
        rejectedByRelay429 += 1;
      } else {
        expect(res.status).toBe(200);
        senderTokens.set(senderId, res.data["clientToken"] as string);
      }
    }

    expect(senderTokens.size).toBe(MAX_SENDERS_PER_ROOM);
    expect(rejectedByRelay429).toBe(60 - MAX_SENDERS_PER_ROOM);

    // Let host poll and process all queued JOINs
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync(60);

    // Room players must be strictly capped at MAX_PLAYERS_PER_ROOM
    expect(Object.keys(room.players)).toHaveLength(MAX_PLAYERS_PER_ROOM);

    // Verify player 1 received JOIN_ACK accepted: true (with reconnectToken)
    const firstPoll = await postRaw({
      action: "client_poll",
      code: "CAP99",
      senderId: "probe_s_1",
      clientToken: senderTokens.get("probe_s_1"),
      afterSeq: 0,
    });
    const firstAck = (firstPoll.data["messages"] as Array<{ payload: HostToClientMessage }>)[0]
      ?.payload as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
    expect(firstAck.accepted).toBe(true);
    expect(typeof firstAck.reconnectToken).toBe("string");

    // Verify player MAX_PLAYERS_PER_ROOM + 1 received JOIN_ACK accepted: false
    const excessSender = `probe_s_${MAX_PLAYERS_PER_ROOM + 1}`;
    const excessPoll = await postRaw({
      action: "client_poll",
      code: "CAP99",
      senderId: excessSender,
      clientToken: senderTokens.get(excessSender),
      afterSeq: 0,
    });
    const excessAck = (excessPoll.data["messages"] as Array<{ payload: HostToClientMessage }>)[0]
      ?.payload as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
    expect(excessAck).toMatchObject({
      type: "JOIN_ACK",
      playerId: `probe_p_${MAX_PLAYERS_PER_ROOM + 1}`,
      accepted: false,
    });

    // Returning player (probe_p_1) can still REJOIN the full room with their reconnectToken
    room.players["probe_p_1"]!.connected = false;
    const rejoinSend = await postRaw({
      action: "client_send",
      code: "CAP99",
      senderId: "probe_s_1",
      clientToken: senderTokens.get("probe_s_1"),
      payload: {
        type: "REJOIN",
        playerId: "probe_p_1",
        nickname: "Probe 1",
        reconnectToken: firstAck.reconnectToken,
      },
    });
    expect(rejoinSend.status).toBe(200);
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync(40);
    expect(room.players["probe_p_1"]!.connected).toBe(true);

    // Kicking a player frees both their seat and relay sender slot so a new player can join
    delete room.players["probe_p_2"];
    host.kickPeer("probe_p_2", "removed");
    await flushAsync(40);

    const newJoinSend = await postRaw(
      {
        action: "client_send",
        code: "CAP99",
        senderId: "probe_s_replacement",
        payload: { type: "JOIN", playerId: "probe_p_replacement", nickname: "Replacement" },
      },
      "198.51.100.200",
    );
    expect(newJoinSend.status).toBe(200);
    const replacementToken = newJoinSend.data["clientToken"] as string;
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync(40);

    const replacementPoll = await postRaw({
      action: "client_poll",
      code: "CAP99",
      senderId: "probe_s_replacement",
      clientToken: replacementToken,
      afterSeq: 0,
    });
    const replacementAck = (
      replacementPoll.data["messages"] as Array<{ payload: HostToClientMessage }>
    )[0]?.payload as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
    expect(replacementAck).toMatchObject({
      type: "JOIN_ACK",
      playerId: "probe_p_replacement",
      accepted: true,
    });
    expect(room.players["probe_p_replacement"]).toBeDefined();

    host.dispose();
  });

  it("rejects oversized client_send bodies with 413 and non-protocol payloads with 400", async () => {
    const postRaw = async (
      body: Record<string, unknown>,
      extraHeaders?: Record<string, string>,
    ) => {
      const req = new Request("https://namesis.netlify.app/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...extraHeaders },
        body: JSON.stringify(body),
      });
      const res = await handler(req);
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    };

    expect(
      (await postRaw({ action: "host_open", code: "LIM01", hostToken: "host-tok-lim" })).status,
    ).toBe(200);

    // 1. Oversized non-protocol client_send (100 KB) -> 413 PAYLOAD_TOO_LARGE
    const oversizedRes = await postRaw({
      action: "client_send",
      code: "LIM01",
      senderId: "oversized-marker",
      payload: { junk: "A".repeat(100_000) },
    });
    expect(oversizedRes.status).toBe(413);
    expect(oversizedRes.data).toEqual({ ok: false, error: "PAYLOAD_TOO_LARGE" });

    // 2. Request exceeding global 256 KB ceiling is rejected before JSON.parse (even if not valid JSON)
    const hugeRawReq = new Request("https://namesis.netlify.app/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not-json-".repeat(35_000),
    });
    const hugeRawRes = await handler(hugeRawReq);
    expect(hugeRawRes.status).toBe(413);
    expect(await hugeRawRes.json()).toEqual({ ok: false, error: "PAYLOAD_TOO_LARGE" });

    // 3. Declared Content-Length exceeding ceiling is fast-rejected with 413
    const badHeaderRes = await postRaw(
      {
        action: "client_send",
        code: "LIM01",
        senderId: "hdr-sender",
        payload: { type: "LEAVE", playerId: "p1" },
      },
      { "Content-Length": String(300_000) },
    );
    expect(badHeaderRes.status).toBe(413);
    expect(badHeaderRes.data).toEqual({ ok: false, error: "PAYLOAD_TOO_LARGE" });

    // 4. Arbitrary non-protocol payload -> 400 INVALID_PAYLOAD (no clientToken minted, no inbox entry)
    const invalidPayloadRes = await postRaw({
      action: "client_send",
      code: "LIM01",
      senderId: "bad-schema-sender",
      payload: { junk: "not-a-protocol-message" },
    });
    expect(invalidPayloadRes.status).toBe(400);
    expect(invalidPayloadRes.data).toEqual({ ok: false, error: "INVALID_PAYLOAD" });
    expect(listMemoryStoreKeysForTests("room:LIM01:client:bad-schema-sender")).toEqual([]);
    expect(listMemoryStoreKeysForTests("room:LIM01:inbox:")).toEqual([]);

    // 5. Valid protocol message type bloated with > 1 KB extra fields -> 413 PAYLOAD_TOO_LARGE
    const bloatedValidTypeRes = await postRaw({
      action: "client_send",
      code: "LIM01",
      senderId: "bloated-sender",
      payload: { type: "PING", playerId: "p_bloat", ts: 123, extra: "X".repeat(2_000) },
    });
    expect(bloatedValidTypeRes.status).toBe(413);
    expect(bloatedValidTypeRes.data).toEqual({ ok: false, error: "PAYLOAD_TOO_LARGE" });
  });

  it("preserves legitimate unpolled SUBMIT_GUESS under 200-request single-sender and multi-sender floods", async () => {
    const relayFetch = makeRelayFetch();
    const post = async (body: Record<string, unknown>, clientIp?: string) => {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (clientIp) {
        headers["x-forwarded-for"] = clientIp;
      }
      const res = await relayFetch("/api/room", {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    };

    expect(
      (await post({ action: "host_open", code: "TEST4", hostToken: "host-tok-flood" })).status,
    ).toBe(200);

    // Legitimate player joins and sends SUBMIT_GUESS (remains unpolled in inbox)
    const legitJoin = await post({
      action: "client_send",
      code: "TEST4",
      senderId: "legit-player",
      payload: { type: "JOIN", playerId: "p_legit", nickname: "Legit" },
    });
    expect(legitJoin.status).toBe(200);
    const legitToken = legitJoin.data["clientToken"] as string;

    const legitRes = await post({
      action: "client_send",
      code: "TEST4",
      senderId: "legit-player",
      clientToken: legitToken,
      payload: { type: "SUBMIT_GUESS", playerId: "p_legit", round: 1, guess: "אחיתופל" },
    });
    expect(legitRes.status).toBe(200);
    const legitSeq = legitRes.data["seq"] as number;

    // 1. 200 junk non-protocol requests from "flood-marker" are all rejected (400)
    let junkAccepted = 0;
    for (let i = 0; i < 200; i += 1) {
      const res = await post({
        action: "client_send",
        code: "TEST4",
        senderId: "flood-marker",
        payload: { junk: `spam-${i}` },
      });
      if (res.status === 200) {
        junkAccepted += 1;
      } else {
        expect(res.status).toBe(400);
      }
    }
    expect(junkAccepted).toBe(0);

    // 2. Registered "flood-marker" sending 200 valid protocol PING requests is capped at 10 pending messages (JOIN + 9 PINGs = 10)
    const floodJoin = await post({
      action: "client_send",
      code: "TEST4",
      senderId: "flood-marker",
      payload: { type: "JOIN", playerId: "p_flood", nickname: "Flood" },
    });
    expect(floodJoin.status).toBe(200);
    const floodToken = floodJoin.data["clientToken"] as string;

    let validFloodAccepted = 1;
    let validFloodQuotaRejected = 0;
    for (let i = 0; i < 199; i += 1) {
      const res = await post({
        action: "client_send",
        code: "TEST4",
        senderId: "flood-marker",
        clientToken: floodToken,
        payload: { type: "PING", playerId: "p_flood", ts: i },
      });
      if (res.status === 200) {
        validFloodAccepted += 1;
      } else {
        expect(res.status).toBe(429);
        validFloodQuotaRejected += 1;
      }
    }
    expect(validFloodAccepted).toBe(10);
    expect(validFloodQuotaRejected).toBe(190);

    // 3. Multi-sender Sybil PING flood across 80 distinct unregistered senderIds is rejected with 403 FORBIDDEN / 429 RATE_LIMITED
    let sybilRejected = 0;
    for (let i = 0; i < 80; i += 1) {
      const res = await post(
        {
          action: "client_send",
          code: "TEST4",
          senderId: `sybil-${i}`,
          payload: { type: "PING", playerId: `p_syb_${i}`, ts: i },
        },
        "203.0.113.80",
      );
      expect([403, 429]).toContain(res.status);
      sybilRejected += 1;
    }
    expect(sybilRejected).toBe(80);

    // 4. host_poll still returns the legitimate player's unpolled SUBMIT_GUESS intact
    const pollRes = await post({
      action: "host_poll",
      code: "TEST4",
      hostToken: "host-tok-flood",
      afterSeq: 0,
    });
    expect(pollRes.status).toBe(200);
    const messages = pollRes.data["messages"] as Array<{
      seq: number;
      senderId: string;
      payload: { type: string; guess?: string };
    }>;
    const legitMsg = messages.find((m) => m.senderId === "legit-player" && m.seq === legitSeq);
    expect(legitMsg).toBeDefined();
    expect(legitMsg?.payload).toEqual({
      type: "SUBMIT_GUESS",
      playerId: "p_legit",
      round: 1,
      guess: "אחיתופל",
    });
  });

  it("rate-limits host_open per client IP and enforces host_broadcast size ceiling", async () => {
    const postFromIp = async (ip: string, body: Record<string, unknown>) => {
      const req = new Request("https://namesis.netlify.app/api/room", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      const res = await handler(req, { ip } as Context);
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    };

    // 10 host_open calls from IP A succeed; the 11th is rate-limited with 429
    for (let i = 0; i < 10; i += 1) {
      const res = await postFromIp("203.0.113.10", {
        action: "host_open",
        code: `IP10${i}`,
        hostToken: `tok-${i}`,
      });
      expect(res.status).toBe(200);
    }

    const throttled = await postFromIp("203.0.113.10", {
      action: "host_open",
      code: "IP10X",
      hostToken: "tok-overflow",
    });
    expect(throttled.status).toBe(429);
    expect(throttled.data).toEqual({ ok: false, error: "RATE_LIMITED" });

    // A different IP is unaffected
    const otherIp = await postFromIp("203.0.113.20", {
      action: "host_open",
      code: "IP20A",
      hostToken: "tok-other",
    });
    expect(otherIp.status).toBe(200);

    // After the 10-minute rate-limit window expires, IP A can open rooms again
    vi.advanceTimersByTime(10 * 60 * 1000 + 1);
    const recovered = await postFromIp("203.0.113.10", {
      action: "host_open",
      code: "IP10Z",
      hostToken: "tok-recovered",
    });
    expect(recovered.status).toBe(200);

    // host_broadcast > 16 KB and < 256 KB succeeds (200)
    const mediumBroadcast = await postFromIp("203.0.113.20", {
      action: "host_broadcast",
      code: "IP20A",
      hostToken: "tok-other",
      serverNow: Date.now(),
      baseRoom: {
        phase: "results",
        round: 5,
        version: 20,
        padding: "P".repeat(32_000),
      },
      playerCurrentSubmissions: {},
      senderToPlayerId: {},
    });
    expect(mediumBroadcast.status).toBe(200);

    // host_broadcast > 256 KB is rejected with 413 PAYLOAD_TOO_LARGE
    const hugeBroadcast = await postFromIp("203.0.113.20", {
      action: "host_broadcast",
      code: "IP20A",
      hostToken: "tok-other",
      serverNow: Date.now(),
      baseRoom: {
        phase: "results",
        round: 5,
        version: 21,
        padding: "P".repeat(270_000),
      },
      playerCurrentSubmissions: {},
      senderToPlayerId: {},
    });
    expect(hugeBroadcast.status).toBe(413);
    expect(hugeBroadcast.data).toEqual({ ok: false, error: "PAYLOAD_TOO_LARGE" });
  });
});

describe("Visibility-aware relay polling backoff", () => {
  function setDocumentVisibility(state: DocumentVisibilityState, dispatch = true): void {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: state,
    });
    if (dispatch) {
      document.dispatchEvent(new Event("visibilitychange"));
    }
  }

  function resetDocumentVisibility(): void {
    Reflect.deleteProperty(document, "visibilityState");
  }

  beforeEach(() => {
    vi.useFakeTimers();
    resetMemoryStoreForTests();
    resetDocumentVisibility();
  });

  afterEach(() => {
    resetDocumentVisibility();
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetMemoryStoreForTests();
  });

  it("throttles client_poll and host_poll to 4,000ms when hidden (80 -> 15 req/min per tab) without false client disconnects", async () => {
    const baseFetch = makeRelayFetch();
    let clientPollCount = 0;
    let hostPollCount = 0;

    const countingFetch: FetchLike = async (input, init) => {
      if (typeof init?.body === "string") {
        const parsed = JSON.parse(init.body) as { action?: string };
        if (parsed.action === "client_poll") clientPollCount += 1;
        if (parsed.action === "host_poll") hostPollCount += 1;
      }
      return baseFetch(input, init);
    };

    const room = makeRoom("VIS01");
    const onPeerDisconnected = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (playerId, nickname) => {
          room.players[playerId] = {
            id: playerId,
            nickname,
            score: 0,
            isBot: false,
            isHost: false,
            connected: true,
            joinedMidRound: false,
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
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected,
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS disabled");
        },
        broadcastChannelFactory: () => null,
        relayFetch: countingFetch,
        relayPollIntervalMs: DEFAULT_RELAY_POLL_INTERVAL_MS,
        relayHiddenPollIntervalMs: DEFAULT_RELAY_HIDDEN_POLL_INTERVAL_MS,
        relayClientTimeoutMs: DEFAULT_RELAY_CLIENT_TIMEOUT_MS,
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
        relayFetch: countingFetch,
        relayPollIntervalMs: DEFAULT_RELAY_POLL_INTERVAL_MS,
        relayHiddenPollIntervalMs: DEFAULT_RELAY_HIDDEN_POLL_INTERVAL_MS,
      },
    );

    host.start("VIS01");
    await flushAsync();
    client.connect("VIS01", "p_vis", "נראות");
    await flushAsync();

    // Let the initial visible join handshake complete
    await vi.advanceTimersByTimeAsync(DEFAULT_RELAY_POLL_INTERVAL_MS * 2);
    await flushAsync();
    expect(onJoinAck).toHaveBeenCalledWith(expect.objectContaining({ accepted: true }));

    // 1. Measure 60-second visible baseline (750ms cadence -> 80 polls/min per tab)
    clientPollCount = 0;
    hostPollCount = 0;
    await vi.advanceTimersByTimeAsync(60_000);
    await flushAsync();
    const visibleClientPolls = clientPollCount;
    const visibleHostPolls = hostPollCount;
    expect(visibleClientPolls).toBe(80);
    expect(visibleHostPolls).toBe(80);

    // 2. Switch to hidden and measure 60-second hidden window (4,000ms cadence -> 15 polls/min per tab)
    setDocumentVisibility("hidden");
    clientPollCount = 0;
    hostPollCount = 0;
    await vi.advanceTimersByTimeAsync(60_000);
    await flushAsync();
    const hiddenClientPolls = clientPollCount;
    const hiddenHostPolls = hostPollCount;

    expect(hiddenClientPolls).toBe(15);
    expect(hiddenHostPolls).toBe(15);
    expect((visibleClientPolls - hiddenClientPolls) / visibleClientPolls).toBeCloseTo(0.8125, 4);
    // 4,000ms exceeds PRESENCE_WRITE_THROTTLE_MS (3,000ms) and stays well under 12,000ms timeout
    expect(onPeerDisconnected).not.toHaveBeenCalled();

    client.dispose();
    host.dispose();
  });

  it("triggers an immediate catch-up poll on return to visible and deduplicates in-flight polls", async () => {
    const controller = createRelayPollController();
    let pollCalls = 0;
    let releaseInFlight: (() => void) | null = null;

    const pollFn = async () => {
      await controller.run(async () => {
        pollCalls += 1;
        await new Promise<void>((resolve) => {
          releaseInFlight = resolve;
        });
      });
    };

    setDocumentVisibility("hidden", false);
    controller.start(
      pollFn,
      DEFAULT_RELAY_POLL_INTERVAL_MS,
      false,
      DEFAULT_RELAY_HIDDEN_POLL_INTERVAL_MS,
    );

    // No poll at 750ms while hidden; first poll fires at 4,000ms
    await vi.advanceTimersByTimeAsync(DEFAULT_RELAY_POLL_INTERVAL_MS);
    expect(pollCalls).toBe(0);

    await vi.advanceTimersByTimeAsync(
      DEFAULT_RELAY_HIDDEN_POLL_INTERVAL_MS - DEFAULT_RELAY_POLL_INTERVAL_MS,
    );
    expect(pollCalls).toBe(1);
    expect(controller.isInFlight).toBe(true);

    // Transition to visible while a poll is already in flight -> deduplicated, no overlapping call
    setDocumentVisibility("visible");
    expect(pollCalls).toBe(1);

    // Finish the in-flight poll
    const finishFirst = releaseInFlight as (() => void) | null;
    if (finishFirst) finishFirst();
    releaseInFlight = null;
    await flushAsync();
    expect(controller.isInFlight).toBe(false);

    // Transition hidden -> visible when idle -> immediate catch-up poll fires synchronously
    setDocumentVisibility("hidden");
    expect(pollCalls).toBe(1);

    setDocumentVisibility("visible");
    expect(pollCalls).toBe(2);

    const finishSecond = releaseInFlight as (() => void) | null;
    if (finishSecond) finishSecond();
    releaseInFlight = null;
    await flushAsync();

    // Subsequent polls resume at the 750ms active cadence
    await vi.advanceTimersByTimeAsync(DEFAULT_RELAY_POLL_INTERVAL_MS);
    expect(pollCalls).toBe(3);

    const finishThird = releaseInFlight as (() => void) | null;
    if (finishThird) finishThird();
    controller.stop();
  });

  it("removes visibilitychange listeners on dispose and registers none when relayPollIntervalMs is 0", async () => {
    const addSpy = vi.spyOn(document, "addEventListener");
    const removeSpy = vi.spyOn(document, "removeEventListener");

    // 1. relayPollIntervalMs: 0 must not register any visibilitychange listener
    const controller = createRelayPollController();
    controller.start(async () => {}, 0, false, DEFAULT_RELAY_HIDDEN_POLL_INTERVAL_MS);
    expect(addSpy.mock.calls.filter(([type]) => type === "visibilitychange")).toHaveLength(0);
    controller.stop();

    // 2. Host + client transports attach and cleanly detach visibilitychange listeners on dispose()
    const relayFetch = makeRelayFetch();
    const room = makeRoom("VIS02");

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
        relayFetch,
        relayPollIntervalMs: DEFAULT_RELAY_POLL_INTERVAL_MS,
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
        relayFetch,
        relayPollIntervalMs: DEFAULT_RELAY_POLL_INTERVAL_MS,
      },
    );

    host.start("VIS02");
    await flushAsync();
    client.connect("VIS02", "p_clean", "ניקוי");
    await flushAsync();

    const addedBeforeDispose = addSpy.mock.calls.filter(([type]) => type === "visibilitychange");
    expect(addedBeforeDispose.length).toBeGreaterThanOrEqual(2);

    client.dispose();
    host.dispose();

    const removedAfterDispose = removeSpy.mock.calls.filter(
      ([type]) => type === "visibilitychange",
    );
    expect(removedAfterDispose).toHaveLength(addedBeforeDispose.length);
  });

  it("HostTransport.reconnect() recovers after 5 consecutive relay errors, preserves roomCode/token, resets retry counters, and republishes latest room snapshot", async () => {
    const baseFetch = makeRelayFetch();
    let failPolls = false;
    let broadcastCalls = 0;
    let lastBroadcastToken = "";
    let lastBroadcastCode = "";

    const controlledFetch: FetchLike = async (input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        action?: string;
        code?: string;
        hostToken?: string;
      };
      if (body.action === "host_poll" && failPolls) {
        return new Response(JSON.stringify({ ok: false, error: "UPSTREAM_503" }), {
          status: 503,
        });
      }
      if (body.action === "host_broadcast") {
        broadcastCalls += 1;
        lastBroadcastToken = body.hostToken ?? "";
        lastBroadcastCode = body.code ?? "";
      }
      return baseFetch(input, init);
    };

    const statuses: string[] = [];
    const host = createHostTransport(
      {
        onPeerStatusChange: (status) => statuses.push(status),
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
        relayPollIntervalMs: 200,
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
        relayFetch: baseFetch,
        relayPollIntervalMs: 200,
      },
    );

    host.start("REC01");
    await flushAsync();
    expect(host.status).toBe("ready");
    const originalToken = host.relayHostToken;
    expect(originalToken.length).toBeGreaterThan(0);

    // Connect a relay guest and broadcast the active room state
    client.connect("REC01", "p_alice", "אליס");
    await flushAsync();
    await vi.advanceTimersByTimeAsync(200);
    await flushAsync();

    const room = makeRoom("REC01");
    host.broadcast(room, sanitizeRoomForPeer);
    await flushAsync();
    const broadcastsBeforeDrop = broadcastCalls;
    expect(broadcastsBeforeDrop).toBeGreaterThanOrEqual(1);

    // Exhaust 5 consecutive relay poll errors -> offline
    failPolls = true;
    for (let i = 0; i < 5; i += 1) {
      await vi.advanceTimersByTimeAsync(200);
      await flushAsync();
    }
    expect(host.status).toBe("offline");

    // Manual reconnect while relay is still down -> returns to offline cleanly (not stuck in reconnecting)
    statuses.length = 0;
    host.reconnect();
    expect(statuses[0]).toBe("reconnecting");
    await flushAsync();
    expect(host.status).toBe("offline");

    // Network comes back -> manual reconnect restores ready, preserves roomCode & relayHostToken, and republishes latest room
    failPolls = false;
    statuses.length = 0;
    host.reconnect();
    expect(statuses[0]).toBe("reconnecting");
    await flushAsync();

    expect(host.status).toBe("ready");
    expect(statuses).toEqual(["reconnecting", "ready"]);
    expect(host.roomCode).toBe("REC01");
    expect(host.relayHostToken).toBe(originalToken);
    expect(broadcastCalls).toBeGreaterThan(broadcastsBeforeDrop);
    expect(lastBroadcastCode).toBe("REC01");
    expect(lastBroadcastToken).toBe(originalToken);

    // Confirm consecutive error counter was reset (a single 503 stays ready)
    failPolls = true;
    await vi.advanceTimersByTimeAsync(200);
    await flushAsync();
    expect(host.status).toBe("ready");

    client.dispose();
    host.dispose();
  });

  it("HostTransport.reconnect() re-opens an expired relay room after terminal 410 using the existing roomCode and relayHostToken", async () => {
    const baseFetch = makeRelayFetch();
    let force410 = false;
    let hostOpenCalls = 0;

    const controlledFetch: FetchLike = async (input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
      if (body.action === "host_open") {
        hostOpenCalls += 1;
      }
      if (body.action === "host_poll" && force410) {
        return new Response(JSON.stringify({ ok: false, error: "ROOM_CLOSED" }), {
          status: 410,
        });
      }
      return baseFetch(input, init);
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
        relayFetch: controlledFetch,
        relayPollIntervalMs: 200,
      },
    );

    host.start("REC44");
    await flushAsync();
    expect(host.status).toBe("ready");
    const originalToken = host.relayHostToken;
    expect(hostOpenCalls).toBe(1);

    // Terminal 410 stops relay polling and sets offline
    force410 = true;
    await vi.advanceTimersByTimeAsync(200);
    await flushAsync();
    expect(host.status).toBe("offline");

    // Clear store so host_poll returns 404 and reconnect falls back to host_open with same code & token
    resetMemoryStoreForTests();
    force410 = false;
    host.reconnect();
    await flushAsync(80);

    expect(host.status).toBe("ready");
    expect(host.roomCode).toBe("REC44");
    expect(host.relayHostToken).toBe(originalToken);
    expect(hostOpenCalls).toBe(2);

    host.dispose();
  });

  describe("RoomMeta.broadcastVersion fast-path skip in client_poll", () => {
    function createCountingBlobStore() {
      const data = new Map<string, { value: string; etag: string }>();
      let etagCounter = 0;
      const counts = {
        get: [] as string[],
        getWithMetadata: [] as string[],
        set: [] as string[],
        delete: [] as string[],
        list: [] as string[],
      };
      let onBeforeSet:
        | ((key: string, value: string, options?: BlobSetOptions) => Promise<void> | void)
        | null = null;

      const store: BlobStoreLike = {
        async get(key: string): Promise<string | null> {
          counts.get.push(key);
          return data.get(key)?.value ?? null;
        },
        async getWithMetadata(key: string): Promise<BlobGetWithMetadataResult | null> {
          counts.getWithMetadata.push(key);
          const entry = data.get(key);
          if (!entry) return null;
          return { data: entry.value, etag: entry.etag };
        },
        async set(key: string, value: string, options?: BlobSetOptions): Promise<BlobWriteResult> {
          counts.set.push(key);
          if (onBeforeSet) {
            await onBeforeSet(key, value, options);
          }
          const existing = data.get(key);
          if (options?.onlyIfNew && existing !== undefined) {
            return { modified: false };
          }
          if (options?.onlyIfMatch !== undefined) {
            if (!existing || existing.etag !== options.onlyIfMatch) {
              return { modified: false };
            }
          }
          etagCounter += 1;
          data.set(key, { value, etag: `"cnt-${etagCounter}"` });
          return { modified: true };
        },
        async delete(key: string): Promise<void> {
          counts.delete.push(key);
          data.delete(key);
        },
        async list(options?: { prefix?: string }): Promise<BlobListResult> {
          const prefix = options?.prefix ?? "";
          counts.list.push(prefix);
          const keys: string[] = [];
          for (const key of data.keys()) {
            if (!prefix || key.startsWith(prefix)) {
              keys.push(key);
            }
          }
          keys.sort();
          return { blobs: keys.map((key) => ({ key })) };
        },
      };

      const resetCounts = () => {
        counts.get.length = 0;
        counts.getWithMetadata.length = 0;
        counts.set.length = 0;
        counts.delete.length = 0;
        counts.list.length = 0;
      };

      const totalOps = () =>
        counts.get.length +
        counts.getWithMetadata.length +
        counts.set.length +
        counts.delete.length +
        counts.list.length;

      return {
        store,
        data,
        counts,
        resetCounts,
        totalOps,
        setBeforeSetHook(
          hook:
            | ((key: string, value: string, options?: BlobSetOptions) => Promise<void> | void)
            | null,
        ) {
          onBeforeSet = hook;
        },
      };
    }

    async function postRelay(body: Record<string, unknown>) {
      const res = await makeRelayFetch()("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    }

    it("skips broadcast blob read on unchanged client_poll (0 broadcast gets, 3 total Blobs calls) while reading on initial/changed polls and delivering outbox messages", async () => {
      const counting = createCountingBlobStore();
      setStoreForTests(counting.store);

      await postRelay({ action: "host_open", code: "SKP01", hostToken: "host-tok" });
      const join = await postRelay({
        action: "client_send",
        code: "SKP01",
        senderId: "s_alice",
        payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
      });
      const aliceToken = join.data["clientToken"] as string;

      const room = makeRoom("SKP01");
      room.version = 5;
      const bcastRes = await postRelay({
        action: "host_broadcast",
        code: "SKP01",
        hostToken: "host-tok",
        serverNow: 100_000,
        baseRoom: sanitizeRoomForPeer(room, null),
        playerCurrentSubmissions: room.submissions[1],
        senderToPlayerId: { s_alice: "p_alice" },
      });
      expect(bcastRes.status).toBe(200);

      // Verify broadcastVersion is persisted in RoomMeta
      const rawMeta = counting.data.get("room:SKP01:meta")?.value;
      expect(rawMeta).toBeDefined();
      expect((JSON.parse(rawMeta!) as { broadcastVersion?: number }).broadcastVersion).toBe(5);

      // 1. Initial poll with omitted sinceVersion -> reads broadcastKey and returns roomSync
      counting.resetCounts();
      const initialPoll = await postRelay({
        action: "client_poll",
        code: "SKP01",
        senderId: "s_alice",
        clientToken: aliceToken,
        afterSeq: 0,
      });
      expect(initialPoll.status).toBe(200);
      expect(initialPoll.data["roomSync"]).not.toBeNull();
      expect(counting.counts.get).toContain("room:SKP01:broadcast");

      // 2. Initial poll with sinceVersion: 0 -> reads broadcastKey and returns roomSync
      counting.resetCounts();
      const zeroPoll = await postRelay({
        action: "client_poll",
        code: "SKP01",
        senderId: "s_alice",
        clientToken: aliceToken,
        afterSeq: 0,
        sinceVersion: 0,
      });
      expect(zeroPoll.status).toBe(200);
      expect(zeroPoll.data["roomSync"]).not.toBeNull();
      expect(counting.counts.get).toContain("room:SKP01:broadcast");

      // 3. Steady-state unchanged poll (sinceVersion === 5, presence throttled) -> 0 broadcast reads, 3 total Blobs ops
      counting.resetCounts();
      const unchangedPoll = await postRelay({
        action: "client_poll",
        code: "SKP01",
        senderId: "s_alice",
        clientToken: aliceToken,
        afterSeq: 0,
        sinceVersion: 5,
      });
      expect(unchangedPoll.status).toBe(200);
      expect(unchangedPoll.data["roomSync"]).toBeNull();
      expect(unchangedPoll.data["messages"]).toEqual([]);
      expect(counting.counts.get.filter((k) => k === "room:SKP01:broadcast")).toHaveLength(0);
      expect(counting.counts.getWithMetadata.filter((k) => !k.includes(":ratelimit:"))).toEqual([
        "room:SKP01:meta",
      ]);
      expect(counting.counts.get.filter((k) => !k.startsWith("ratelimit:"))).toEqual([
        "room:SKP01:client:s_alice",
      ]);
      expect(counting.counts.list).toEqual(["room:SKP01:outbox:s_alice:"]);
      expect(counting.counts.set.filter((k) => !k.includes(":ratelimit:"))).toHaveLength(0);
      expect(counting.counts.delete).toHaveLength(0);
      expect(counting.totalOps()).toBe(6);

      // 4. Unread outbox messages are still delivered during skipped-broadcast polls with 0 broadcast reads
      await postRelay({
        action: "host_send",
        code: "SKP01",
        hostToken: "host-tok",
        targetSenderId: "s_alice",
        payload: { type: "PONG", ts: 10, serverNow: 20 },
      });
      counting.resetCounts();
      const outboxPoll = await postRelay({
        action: "client_poll",
        code: "SKP01",
        senderId: "s_alice",
        clientToken: aliceToken,
        afterSeq: 0,
        sinceVersion: 5,
      });
      expect(outboxPoll.status).toBe(200);
      expect(outboxPoll.data["roomSync"]).toBeNull();
      expect(outboxPoll.data["messages"]).toHaveLength(1);
      expect(counting.counts.get.filter((k) => k === "room:SKP01:broadcast")).toHaveLength(0);

      // 5. Changed poll after host broadcasts version 6 -> reads broadcastKey and returns updated roomSync
      const roomV6 = makeRoom("SKP01");
      roomV6.version = 6;
      await postRelay({
        action: "host_broadcast",
        code: "SKP01",
        hostToken: "host-tok",
        serverNow: 101_000,
        baseRoom: sanitizeRoomForPeer(roomV6, null),
        playerCurrentSubmissions: roomV6.submissions[1],
        senderToPlayerId: { s_alice: "p_alice" },
      });
      counting.resetCounts();
      const changedPoll = await postRelay({
        action: "client_poll",
        code: "SKP01",
        senderId: "s_alice",
        clientToken: aliceToken,
        afterSeq: 0,
        sinceVersion: 5,
      });
      expect(changedPoll.status).toBe(200);
      expect(changedPoll.data["roomSync"]).not.toBeNull();
      expect((changedPoll.data["roomSync"] as { room: { version: number } }).room.version).toBe(6);
      expect(counting.counts.get.filter((k) => k === "room:SKP01:broadcast")).toHaveLength(1);
    });

    it("falls back safely for pre-existing rooms without meta.broadcastVersion and legacy perSenderRooms broadcasts", async () => {
      const counting = createCountingBlobStore();
      setStoreForTests(counting.store);

      await postRelay({ action: "host_open", code: "LEG01", hostToken: "host-tok" });
      const join = await postRelay({
        action: "client_send",
        code: "LEG01",
        senderId: "s_alice",
        payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
      });
      const aliceToken = join.data["clientToken"] as string;

      const room = makeRoom("LEG01");
      room.version = 3;
      await postRelay({
        action: "host_broadcast",
        code: "LEG01",
        hostToken: "host-tok",
        serverNow: 200_000,
        baseRoom: sanitizeRoomForPeer(room, null),
        playerCurrentSubmissions: room.submissions[1],
        senderToPlayerId: { s_alice: "p_alice" },
      });

      // Strip broadcastVersion from stored meta to simulate a pre-existing room
      const existingMetaEntry = counting.data.get("room:LEG01:meta")!;
      const strippedMeta = JSON.parse(existingMetaEntry.value) as Record<string, unknown>;
      delete strippedMeta["broadcastVersion"];
      counting.data.set("room:LEG01:meta", {
        value: JSON.stringify(strippedMeta),
        etag: existingMetaEntry.etag,
      });

      // Poll with sinceVersion === 3 falls back to reading broadcastKey, then post-parse guard returns null
      counting.resetCounts();
      const preExistingPoll = await postRelay({
        action: "client_poll",
        code: "LEG01",
        senderId: "s_alice",
        clientToken: aliceToken,
        afterSeq: 0,
        sinceVersion: 3,
      });
      expect(preExistingPoll.status).toBe(200);
      expect(preExistingPoll.data["roomSync"]).toBeNull();
      expect(counting.counts.get.filter((k) => k === "room:LEG01:broadcast")).toHaveLength(1);

      // Legacy perSenderRooms broadcast omits broadcastVersion and sets hasLegacySnapshots: true
      const roomV4 = makeRoom("LEG01");
      roomV4.version = 4;
      await postRelay({
        action: "host_broadcast",
        code: "LEG01",
        hostToken: "host-tok",
        serverNow: 201_000,
        perSenderRooms: {
          s_alice: sanitizeRoomForPeer(roomV4, "p_alice"),
        },
      });

      const legacyMeta = JSON.parse(counting.data.get("room:LEG01:meta")!.value) as {
        hasLegacySnapshots?: boolean;
        broadcastVersion?: number;
      };
      expect(legacyMeta.hasLegacySnapshots).toBe(true);
      expect(legacyMeta.broadcastVersion).toBeUndefined();

      // Legacy client_poll still delivers snapshot
      const legacyPoll = await postRelay({
        action: "client_poll",
        code: "LEG01",
        senderId: "s_alice",
        clientToken: aliceToken,
        afterSeq: 0,
        sinceVersion: 3,
      });
      expect(legacyPoll.status).toBe(200);
      expect((legacyPoll.data["roomSync"] as { room: { version: number } }).room.version).toBe(4);

      // Transitioning back to modern baseRoom broadcast sets broadcastVersion, clears hasLegacySnapshots, and deletes legacy snapshots
      const roomV5 = makeRoom("LEG01");
      roomV5.version = 5;
      await postRelay({
        action: "host_broadcast",
        code: "LEG01",
        hostToken: "host-tok",
        serverNow: 202_000,
        baseRoom: sanitizeRoomForPeer(roomV5, null),
        playerCurrentSubmissions: roomV5.submissions[1],
        senderToPlayerId: { s_alice: "p_alice" },
      });

      const migratedMeta = JSON.parse(counting.data.get("room:LEG01:meta")!.value) as {
        hasLegacySnapshots?: boolean;
        broadcastVersion?: number;
      };
      expect(migratedMeta.hasLegacySnapshots).toBeUndefined();
      expect(migratedMeta.broadcastVersion).toBe(5);
      expect(counting.data.has("room:LEG01:snap:s_alice")).toBe(false);
    });

    it("retries metaKey CAS when host_poll concurrently refreshes updatedAt during host_broadcast", async () => {
      const counting = createCountingBlobStore();
      setStoreForTests(counting.store);

      await postRelay({ action: "host_open", code: "CAS01", hostToken: "host-tok" });
      await postRelay({
        action: "client_send",
        code: "CAS01",
        senderId: "s_alice",
        payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
      });

      const initialMeta = JSON.parse(counting.data.get("room:CAS01:meta")!.value) as {
        updatedAt: number;
      };

      // Advance past META_TTL_REFRESH_MS (60s) so host_poll refreshes meta.updatedAt
      vi.advanceTimersByTime(65_000);
      const refreshedNow = Date.now();

      // Inject a concurrent host_poll right before host_broadcast's first metaKey CAS write
      let injected = false;
      counting.setBeforeSetHook(async (key, _value, options) => {
        if (!injected && key === "room:CAS01:meta" && options?.onlyIfMatch !== undefined) {
          injected = true;
          const pollRes = await postRelay({
            action: "host_poll",
            code: "CAS01",
            hostToken: "host-tok",
            afterSeq: 0,
          });
          expect(pollRes.status).toBe(200);
        }
      });

      const room = makeRoom("CAS01");
      room.version = 9;
      const bcastRes = await postRelay({
        action: "host_broadcast",
        code: "CAS01",
        hostToken: "host-tok",
        serverNow: refreshedNow,
        baseRoom: sanitizeRoomForPeer(room, null),
        playerCurrentSubmissions: room.submissions[1],
        senderToPlayerId: { s_alice: "p_alice" },
      });
      counting.setBeforeSetHook(null);

      expect(injected).toBe(true);
      expect(bcastRes.status).toBe(200);
      expect(bcastRes.data).toEqual({ ok: true });

      const finalMeta = JSON.parse(counting.data.get("room:CAS01:meta")!.value) as {
        updatedAt: number;
        broadcastVersion?: number;
      };
      expect(finalMeta.broadcastVersion).toBe(9);
      expect(finalMeta.updatedAt).toBeGreaterThan(initialMeta.updatedAt);
    });

    it("enforces broadcastVersion monotonicity on out-of-order and same-version broadcasts and resets on host_close recreation", async () => {
      const counting = createCountingBlobStore();
      setStoreForTests(counting.store);

      await postRelay({ action: "host_open", code: "MON01", hostToken: "host-tok" });
      const join = await postRelay({
        action: "client_send",
        code: "MON01",
        senderId: "s_alice",
        payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
      });
      const aliceToken = join.data["clientToken"] as string;

      // Broadcast version 10
      const roomV10 = makeRoom("MON01");
      roomV10.version = 10;
      await postRelay({
        action: "host_broadcast",
        code: "MON01",
        hostToken: "host-tok",
        serverNow: 300_000,
        baseRoom: sanitizeRoomForPeer(roomV10, null),
        playerCurrentSubmissions: roomV10.submissions[1],
        senderToPlayerId: { s_alice: "p_alice" },
      });
      expect(
        (JSON.parse(counting.data.get("room:MON01:meta")!.value) as { broadcastVersion?: number })
          .broadcastVersion,
      ).toBe(10);

      // Out-of-order broadcast version 7 -> ignored, no meta write, broadcastVersion stays 10
      counting.resetCounts();
      const roomV7 = makeRoom("MON01");
      roomV7.version = 7;
      const staleRes = await postRelay({
        action: "host_broadcast",
        code: "MON01",
        hostToken: "host-tok",
        serverNow: 300_500,
        baseRoom: sanitizeRoomForPeer(roomV7, null),
        playerCurrentSubmissions: roomV7.submissions[1],
        senderToPlayerId: { s_alice: "p_alice" },
      });
      expect(staleRes.status).toBe(200);
      expect(staleRes.data).toEqual({ ok: true, ignored: true });
      expect(counting.counts.set.filter((k) => k === "room:MON01:meta")).toHaveLength(0);
      expect(
        (JSON.parse(counting.data.get("room:MON01:meta")!.value) as { broadcastVersion?: number })
          .broadcastVersion,
      ).toBe(10);

      // Same-version rebroadcast (version 10) -> writes broadcastKey but skips metaKey write
      counting.resetCounts();
      const sameRes = await postRelay({
        action: "host_broadcast",
        code: "MON01",
        hostToken: "host-tok",
        serverNow: 301_000,
        baseRoom: sanitizeRoomForPeer(roomV10, null),
        playerCurrentSubmissions: roomV10.submissions[1],
        senderToPlayerId: { s_alice: "p_alice" },
      });
      expect(sameRes.status).toBe(200);
      expect(sameRes.data).toEqual({ ok: true });
      expect(counting.counts.set.filter((k) => k === "room:MON01:broadcast")).toHaveLength(1);
      expect(counting.counts.set.filter((k) => k === "room:MON01:meta")).toHaveLength(0);

      // Close and recreate room -> broadcastVersion starts undefined and client_poll does not falsely skip
      await postRelay({ action: "host_close", code: "MON01", hostToken: "host-tok" });
      await postRelay({ action: "host_open", code: "MON01", hostToken: "host-tok-2" });
      expect(
        (JSON.parse(counting.data.get("room:MON01:meta")!.value) as { broadcastVersion?: number })
          .broadcastVersion,
      ).toBeUndefined();

      const rejoin = await postRelay({
        action: "client_send",
        code: "MON01",
        senderId: "s_alice_2",
        payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
      });
      const aliceToken2 = rejoin.data["clientToken"] as string;
      expect(aliceToken2).not.toBe(aliceToken);

      // Before any broadcast in the recreated room, poll does not crash and reads broadcastKey (no fast-path skip)
      counting.resetCounts();
      const preBroadcastPoll = await postRelay({
        action: "client_poll",
        code: "MON01",
        senderId: "s_alice_2",
        clientToken: aliceToken2,
        afterSeq: 0,
        sinceVersion: 10,
      });
      expect(preBroadcastPoll.status).toBe(200);
      expect(preBroadcastPoll.data["roomSync"]).toBeNull();
      expect(counting.counts.get.filter((k) => k === "room:MON01:broadcast")).toHaveLength(1);

      // After broadcasting version 1 in the recreated room, sinceVersion: 0 fetches v1 and sinceVersion: 1 skips read
      const roomV1 = makeRoom("MON01");
      roomV1.version = 1;
      await postRelay({
        action: "host_broadcast",
        code: "MON01",
        hostToken: "host-tok-2",
        serverNow: 302_000,
        baseRoom: sanitizeRoomForPeer(roomV1, null),
        playerCurrentSubmissions: roomV1.submissions[1],
        senderToPlayerId: { s_alice_2: "p_alice" },
      });

      const v1Poll = await postRelay({
        action: "client_poll",
        code: "MON01",
        senderId: "s_alice_2",
        clientToken: aliceToken2,
        afterSeq: 0,
        sinceVersion: 0,
      });
      expect((v1Poll.data["roomSync"] as { room: { version: number } }).room.version).toBe(1);

      counting.resetCounts();
      const v1IdlePoll = await postRelay({
        action: "client_poll",
        code: "MON01",
        senderId: "s_alice_2",
        clientToken: aliceToken2,
        afterSeq: 0,
        sinceVersion: 1,
      });
      expect(v1IdlePoll.status).toBe(200);
      expect(v1IdlePoll.data["roomSync"]).toBeNull();
      expect(counting.counts.get.filter((k) => k === "room:MON01:broadcast")).toHaveLength(0);
    });
  });
});

describe("batched room-wide slot reclamation RTT and edge cases", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetMemoryStoreForTests();
  });

  function createInstrumentedBlobStore() {
    const data = new Map<string, { value: string; etag: string }>();
    let etagCounter = 0;

    let waveScheduled = false;
    let totalDepth = 0;
    let reclaimDepth = 0;
    let inReclaim = false;
    let reclaimRoomPrefix = "";
    const counts = {
      get: 0,
      getWithMetadata: 0,
      set: 0,
      delete: 0,
      list: 0,
    };

    const resetMetrics = (roomCode = "") => {
      waveScheduled = false;
      totalDepth = 0;
      reclaimDepth = 0;
      inReclaim = false;
      reclaimRoomPrefix = roomCode ? `room:${roomCode}:` : "";
      counts.get = 0;
      counts.getWithMetadata = 0;
      counts.set = 0;
      counts.delete = 0;
      counts.list = 0;
    };

    const trackOp = (op: keyof typeof counts, keyOrPrefix = ""): Promise<void> => {
      counts[op] += 1;
      if (
        reclaimRoomPrefix &&
        op === "list" &&
        (keyOrPrefix.startsWith(`${reclaimRoomPrefix}presence:`) ||
          keyOrPrefix.startsWith(`${reclaimRoomPrefix}outbox:`))
      ) {
        inReclaim = true;
      } else if (inReclaim && op === "set") {
        inReclaim = false;
      }

      if (!waveScheduled) {
        waveScheduled = true;
        totalDepth += 1;
        if (inReclaim) {
          reclaimDepth += 1;
        }
        queueMicrotask(() => {
          waveScheduled = false;
        });
      }

      return new Promise<void>((resolve) => {
        queueMicrotask(resolve);
      });
    };

    const store: BlobStoreLike = {
      async get(key: string): Promise<string | null> {
        await trackOp("get", key);
        return data.get(key)?.value ?? null;
      },
      async getWithMetadata(key: string): Promise<BlobGetWithMetadataResult | null> {
        await trackOp("getWithMetadata", key);
        const entry = data.get(key);
        if (!entry) return null;
        return { data: entry.value, etag: entry.etag };
      },
      async set(key: string, value: string, options?: BlobSetOptions): Promise<BlobWriteResult> {
        await trackOp("set", key);
        const existing = data.get(key);
        if (options?.onlyIfNew && existing !== undefined) {
          return { modified: false };
        }
        if (options?.onlyIfMatch !== undefined && existing?.etag !== options.onlyIfMatch) {
          return { modified: false };
        }
        etagCounter += 1;
        data.set(key, { value, etag: `"inst-${etagCounter}"` });
        return { modified: true };
      },
      async delete(key: string): Promise<void> {
        await trackOp("delete", key);
        data.delete(key);
      },
      async list(options?: { prefix?: string }): Promise<BlobListResult> {
        const prefix = options?.prefix ?? "";
        await trackOp("list", prefix);
        const keys: string[] = [];
        for (const key of data.keys()) {
          if (!prefix || key.startsWith(prefix)) {
            keys.push(key);
          }
        }
        keys.sort();
        return { blobs: keys.map((key) => ({ key })) };
      },
    };

    const seedRaw = (key: string, value: string) => {
      etagCounter += 1;
      data.set(key, { value, etag: `"seed-${etagCounter}"` });
    };

    const listKeys = (prefix = "") => {
      const keys: string[] = [];
      for (const key of data.keys()) {
        if (!prefix || key.startsWith(prefix)) {
          keys.push(key);
        }
      }
      keys.sort();
      return keys;
    };

    return {
      store,
      data,
      seedRaw,
      listKeys,
      resetMetrics,
      getMetrics: () => ({
        counts: { ...counts },
        totalDepth,
        reclaimDepth,
      }),
    };
  }

  async function postJson(body: Record<string, unknown>, clientIp = "203.0.113.99") {
    const req = new Request("https://namesis.netlify.app/api/room", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const res = await handler(req, { ip: clientIp } as Context);
    return { status: res.status, data: (await res.json()) as Record<string, unknown> };
  }

  function seedRoomWithSenders(
    inst: ReturnType<typeof createInstrumentedBlobStore>,
    code: string,
    now: number,
    senderConfigs: Array<{
      senderId: string;
      createdAt?: number;
      presence?:
        | { keySuffix: string; raw: string }
        | { lastSeen: number; lastPolledAt?: number }
        | null;
      outbox?: Array<{ id: string; seq: number; payload: unknown }>;
    }>,
  ) {
    inst.seedRaw(
      `room:${code}:meta`,
      JSON.stringify({ hostToken: "host-tok-reclaim", createdAt: now, updatedAt: now }),
    );
    for (const cfg of senderConfigs) {
      const createdAt = cfg.createdAt ?? now;
      inst.seedRaw(
        `room:${code}:client:${encodeURIComponent(cfg.senderId)}`,
        JSON.stringify({
          token: `tok-${cfg.senderId}`,
          createdAt,
          lastPresenceAt: createdAt,
        }),
      );
      if (cfg.presence && "keySuffix" in cfg.presence) {
        inst.seedRaw(
          `room:${code}:presence:${encodeURIComponent(cfg.senderId)}:${cfg.presence.keySuffix}`,
          cfg.presence.raw,
        );
      } else if (cfg.presence) {
        inst.seedRaw(
          `room:${code}:presence:${encodeURIComponent(cfg.senderId)}:${cfg.presence.lastSeen}`,
          JSON.stringify({
            senderId: cfg.senderId,
            lastSeen: cfg.presence.lastSeen,
            ...(cfg.presence.lastPolledAt !== undefined
              ? { lastPolledAt: cfg.presence.lastPolledAt }
              : {}),
          }),
        );
      }
      for (const msg of cfg.outbox ?? []) {
        inst.seedRaw(
          `room:${code}:outbox:${encodeURIComponent(cfg.senderId)}:${msg.id}`,
          JSON.stringify({
            id: msg.id,
            seq: msg.seq,
            payload: msg.payload,
            createdAt: now,
          }),
        );
      }
    }
  }

  it("bounds RTT depth when all 40 senders stay active (returns 429 ROOM_FULL with depth <= 9)", async () => {
    const inst = createInstrumentedBlobStore();
    setStoreForTests(inst.store);
    const now = Date.now();
    const code = "RCL01";

    seedRoomWithSenders(
      inst,
      code,
      now,
      Array.from({ length: MAX_SENDERS_PER_ROOM }, (_, idx) => ({
        senderId: `active_${idx}`,
        createdAt: now - 5_000,
        presence: { lastSeen: now - 1_000 - idx * 10, lastPolledAt: now - 1_000 },
      })),
    );

    inst.resetMetrics(code);
    const res = await postJson({
      action: "client_send",
      code,
      senderId: "newcomer_1",
      payload: { type: "JOIN", playerId: "p_new_1", nickname: "Newcomer" },
    });

    const metrics = inst.getMetrics();
    expect(res.status).toBe(429);
    expect(res.data).toMatchObject({ ok: false, error: "ROOM_FULL" });
    expect(metrics.reclaimDepth).toBeLessThanOrEqual(9);
    expect(metrics.counts.list).toBe(3); // 1 client list + 1 room presence list + 1 room outbox list
    expect(metrics.counts.delete).toBe(0);
  });

  it("exits early with depth <= 4 when 39 senders are active and 1 sender is stale", async () => {
    const inst = createInstrumentedBlobStore();
    setStoreForTests(inst.store);
    const now = Date.now();
    const code = "RCL02";

    seedRoomWithSenders(
      inst,
      code,
      now,
      Array.from({ length: MAX_SENDERS_PER_ROOM }, (_, idx) =>
        idx === 35
          ? {
              senderId: `stale_${idx}`,
              createdAt: now - STALE_SENDER_IDLE_TTL_MS - 10_000,
              presence: {
                lastSeen: now - STALE_SENDER_IDLE_TTL_MS - 1_000,
                lastPolledAt: now - STALE_SENDER_IDLE_TTL_MS - 1_000,
              },
            }
          : {
              senderId: `active_${idx}`,
              createdAt: now - 5_000,
              presence: { lastSeen: now - 1_000 - idx * 10, lastPolledAt: now - 1_000 },
            },
      ),
    );

    inst.resetMetrics(code);
    const res = await postJson({
      action: "client_send",
      code,
      senderId: "newcomer_2",
      payload: { type: "JOIN", playerId: "p_new_2", nickname: "Newcomer 2" },
    });

    const metrics = inst.getMetrics();
    expect(res.status).toBe(200);
    expect(res.data).toMatchObject({ ok: true });
    expect(metrics.reclaimDepth).toBe(3);
    expect(metrics.reclaimDepth).toBeLessThanOrEqual(4);
    expect(metrics.counts.list).toBe(3);
    expect(inst.data.has(`room:${code}:client:stale_35`)).toBe(false);
    expect(inst.data.has(`room:${code}:client:newcomer_2`)).toBe(true);
  });

  it("exits early with depth <= 4 when 39 senders are active and 1 sender was kicked", async () => {
    const inst = createInstrumentedBlobStore();
    setStoreForTests(inst.store);
    const now = Date.now();
    const code = "RCL03";

    seedRoomWithSenders(
      inst,
      code,
      now,
      Array.from({ length: MAX_SENDERS_PER_ROOM }, (_, idx) =>
        idx === 38
          ? {
              senderId: `kicked_${idx}`,
              createdAt: now - 2_000,
              presence: { lastSeen: now - 500, lastPolledAt: now - 500 },
              outbox: [
                {
                  id: "000001_kick",
                  seq: 1,
                  payload: { type: "KICKED", reason: "removed by host" },
                },
              ],
            }
          : {
              senderId: `active_${idx}`,
              createdAt: now - 5_000,
              presence: { lastSeen: now - 1_000 - idx * 10, lastPolledAt: now - 1_000 },
            },
      ),
    );

    inst.resetMetrics(code);
    const res = await postJson({
      action: "client_send",
      code,
      senderId: "newcomer_3",
      payload: { type: "JOIN", playerId: "p_new_3", nickname: "Newcomer 3" },
    });

    const metrics = inst.getMetrics();
    expect(res.status).toBe(200);
    expect(res.data).toMatchObject({ ok: true });
    expect(metrics.reclaimDepth).toBe(4);
    expect(metrics.reclaimDepth).toBeLessThanOrEqual(4);
    expect(metrics.counts.list).toBe(3);
    expect(inst.data.has(`room:${code}:client:kicked_38`)).toBe(false);
    expect(inst.data.has(`room:${code}:outbox:kicked_38:000001_kick`)).toBe(false);
    expect(inst.data.has(`room:${code}:client:newcomer_3`)).toBe(true);
  });

  it("reclaims a bounded batch and exits early with depth <= 4 when all 40 senders are stale", async () => {
    const inst = createInstrumentedBlobStore();
    setStoreForTests(inst.store);
    const now = Date.now();
    const code = "RCL04";

    seedRoomWithSenders(
      inst,
      code,
      now,
      Array.from({ length: MAX_SENDERS_PER_ROOM }, (_, idx) => ({
        senderId: `stale_${idx}`,
        createdAt: now - STALE_SENDER_IDLE_TTL_MS - 10_000,
        presence: {
          lastSeen: now - STALE_SENDER_IDLE_TTL_MS - 1_000 - idx * 100,
          lastPolledAt: now - STALE_SENDER_IDLE_TTL_MS - 1_000 - idx * 100,
        },
      })),
    );

    inst.resetMetrics(code);
    const res = await postJson({
      action: "client_send",
      code,
      senderId: "newcomer_4",
      payload: { type: "JOIN", playerId: "p_new_4", nickname: "Newcomer 4" },
    });

    const metrics = inst.getMetrics();
    expect(res.status).toBe(200);
    expect(res.data).toMatchObject({ ok: true });
    expect(metrics.reclaimDepth).toBe(3);
    expect(metrics.reclaimDepth).toBeLessThanOrEqual(4);
    expect(metrics.counts.list).toBe(3);
    // Bounded reclamation: only 1 batch (10 stale senders) removed before early exit + 1 newcomer added = 31 client keys
    const remainingClientKeys = inst.listKeys(`room:${code}:client:`);
    expect(remainingClientKeys.length).toBe(MAX_SENDERS_PER_ROOM - 10 + 1);
  });

  it("preserves corrupt presence key handling and deletes corrupt keys on reclamation", async () => {
    const inst = createInstrumentedBlobStore();
    setStoreForTests(inst.store);
    const now = Date.now();
    const code = "RCL05";

    const senders = Array.from({ length: MAX_SENDERS_PER_ROOM - 1 }, (_, idx) => ({
      senderId: `active_${idx}`,
      createdAt: now - 5_000,
      presence: { lastSeen: now - 1_000, lastPolledAt: now - 1_000 },
    }));

    // Sender with corrupt unparseable presence key but createdAt INSIDE UNPOLLED_SENDER_GRACE_MS -> preserved
    seedRoomWithSenders(inst, code, now, [
      ...senders,
      {
        senderId: "corrupt_sender",
        createdAt: now - 2_000,
        presence: { keySuffix: "not-a-timestamp", raw: "{broken-json" },
      },
    ]);

    const blocked = await postJson(
      {
        action: "client_send",
        code,
        senderId: "newcomer_5a",
        payload: { type: "JOIN", playerId: "p_new_5a", nickname: "Newcomer 5A" },
      },
      "203.0.113.95",
    );
    expect(blocked.status).toBe(429);
    expect(inst.data.has(`room:${code}:client:corrupt_sender`)).toBe(true);
    expect(inst.data.has(`room:${code}:presence:corrupt_sender:not-a-timestamp`)).toBe(true);

    // Update corrupt sender's createdAt past UNPOLLED_SENDER_GRACE_MS -> reclaimed and corrupt presence key deleted
    inst.seedRaw(
      `room:${code}:client:corrupt_sender`,
      JSON.stringify({
        token: "tok-corrupt_sender",
        createdAt: now - UNPOLLED_SENDER_GRACE_MS - 1_000,
        lastPresenceAt: now - UNPOLLED_SENDER_GRACE_MS - 1_000,
      }),
    );

    const res = await postJson(
      {
        action: "client_send",
        code,
        senderId: "newcomer_5b",
        payload: { type: "JOIN", playerId: "p_new_5b", nickname: "Newcomer 5B" },
      },
      "203.0.113.96",
    );

    expect(res.status).toBe(200);
    expect(inst.data.has(`room:${code}:client:corrupt_sender`)).toBe(false);
    expect(inst.data.has(`room:${code}:presence:corrupt_sender:not-a-timestamp`)).toBe(false);
  });

  it("enforces UNPOLLED_SENDER_GRACE_MS for unpolled senders inside vs past grace window", async () => {
    const inst = createInstrumentedBlobStore();
    setStoreForTests(inst.store);
    const now = Date.now();
    const code = "RCL06";

    const activeSenders = Array.from({ length: MAX_SENDERS_PER_ROOM - 1 }, (_, idx) => ({
      senderId: `active_${idx}`,
      createdAt: now - 5_000,
      presence: { lastSeen: now - 1_000, lastPolledAt: now - 1_000 },
    }));

    // Unpolled sender still INSIDE UNPOLLED_SENDER_GRACE_MS -> must NOT be reclaimed
    seedRoomWithSenders(inst, code, now, [
      ...activeSenders,
      {
        senderId: "unpolled_fresh",
        createdAt: now - 5_000,
        presence: { lastSeen: now - 5_000 }, // lastPolledAt undefined
      },
    ]);

    const blocked = await postJson(
      {
        action: "client_send",
        code,
        senderId: "newcomer_6a",
        payload: { type: "JOIN", playerId: "p_new_6a", nickname: "Newcomer 6A" },
      },
      "203.0.113.101",
    );
    expect(blocked.status).toBe(429);
    expect(inst.data.has(`room:${code}:client:unpolled_fresh`)).toBe(true);

    // Advance time past UNPOLLED_SENDER_GRACE_MS (while keeping active senders fresh)
    vi.advanceTimersByTime(UNPOLLED_SENDER_GRACE_MS);
    const laterNow = Date.now();
    for (const s of activeSenders) {
      inst.seedRaw(
        `room:${code}:presence:${s.senderId}:${laterNow - 1_000}`,
        JSON.stringify({
          senderId: s.senderId,
          lastSeen: laterNow - 1_000,
          lastPolledAt: laterNow - 1_000,
        }),
      );
    }

    const admitted = await postJson(
      {
        action: "client_send",
        code,
        senderId: "newcomer_6b",
        payload: { type: "JOIN", playerId: "p_new_6b", nickname: "Newcomer 6B" },
      },
      "203.0.113.102",
    );
    expect(admitted.status).toBe(200);
    expect(inst.data.has(`room:${code}:client:unpolled_fresh`)).toBe(false);
  });

  it("reclaims UNAUTHORIZED outbox senders only when they lack an accepted JOIN_ACK", async () => {
    const inst = createInstrumentedBlobStore();
    setStoreForTests(inst.store);
    const now = Date.now();
    const code = "RCL07";

    const activeSenders = Array.from({ length: MAX_SENDERS_PER_ROOM - 1 }, (_, idx) => ({
      senderId: `active_${idx}`,
      createdAt: now - 5_000,
      presence: { lastSeen: now - 1_000, lastPolledAt: now - 1_000 },
    }));

    // Sender with UNAUTHORIZED AND accepted JOIN_ACK -> must NOT be reclaimed
    seedRoomWithSenders(inst, code, now, [
      ...activeSenders,
      {
        senderId: "unauth_with_ack",
        createdAt: now - 2_000,
        presence: { lastSeen: now - 1_000, lastPolledAt: now - 1_000 },
        outbox: [
          { id: "000001_err", seq: 1, payload: { type: "ERROR", code: "UNAUTHORIZED" } },
          {
            id: "000002_ack",
            seq: 2,
            payload: { type: "JOIN_ACK", playerId: "p_u", accepted: true },
          },
        ],
      },
    ]);

    const blocked = await postJson(
      {
        action: "client_send",
        code,
        senderId: "newcomer_7a",
        payload: { type: "JOIN", playerId: "p_new_7a", nickname: "Newcomer 7A" },
      },
      "203.0.113.103",
    );
    expect(blocked.status).toBe(429);
    expect(inst.data.has(`room:${code}:client:unauth_with_ack`)).toBe(true);

    // Remove JOIN_ACK so only UNAUTHORIZED remains -> MUST be reclaimed
    inst.data.delete(`room:${code}:outbox:unauth_with_ack:000002_ack`);
    const admitted = await postJson(
      {
        action: "client_send",
        code,
        senderId: "newcomer_7b",
        payload: { type: "JOIN", playerId: "p_new_7b", nickname: "Newcomer 7B" },
      },
      "203.0.113.104",
    );
    expect(admitted.status).toBe(200);
    expect(inst.data.has(`room:${code}:client:unauth_with_ack`)).toBe(false);
  });
});

describe("HostTransport per-sender relay send queues", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetMemoryStoreForTests();
  });

  function createDeferred<T = void>(): {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (reason?: unknown) => void;
  } {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function okJsonResponse(body: Record<string, unknown> = { ok: true }): Response {
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  it("does not let a stalled host_send for sender A block JOIN_ACK or PONG for sender B", async () => {
    const senderADeferred = createDeferred<Response>();
    const completedForB: HostToClientMessage[] = [];
    let pollCount = 0;

    const customFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        action: string;
        targetSenderId?: string;
        payload?: HostToClientMessage;
      };
      if (body.action === "host_open") {
        return okJsonResponse({ ok: true });
      }
      if (body.action === "host_poll") {
        pollCount += 1;
        if (pollCount === 1) {
          return okJsonResponse({
            ok: true,
            messages: [
              {
                id: "m1",
                seq: 1,
                senderId: "sender_a",
                payload: { type: "JOIN", playerId: "p_a", nickname: "אליס" },
              },
              {
                id: "m2",
                seq: 2,
                senderId: "sender_b",
                payload: { type: "JOIN", playerId: "p_b", nickname: "בוב" },
              },
              {
                id: "m3",
                seq: 3,
                senderId: "sender_b",
                payload: { type: "PING", playerId: "p_b", ts: 42 },
              },
            ],
            presence: {},
          });
        }
        return okJsonResponse({ ok: true, messages: [], presence: {} });
      }
      if (body.action === "host_send") {
        if (body.targetSenderId === "sender_a") {
          return senderADeferred.promise;
        }
        if (body.targetSenderId === "sender_b" && body.payload) {
          completedForB.push(body.payload);
          return okJsonResponse({ ok: true });
        }
      }
      return okJsonResponse({ ok: true });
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
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: customFetch,
        relayPollIntervalMs: 0,
      },
    );

    host.start("HOL01");
    await flushAsync(60);

    // Sender B receives both JOIN_ACK and PONG even while sender A's host_send is still stalled
    expect(completedForB.map((m) => m.type)).toEqual(["JOIN_ACK", "PONG"]);
    expect(host.relayPendingSendQueueCount).toBe(1);

    // Once sender A settles, no queue entries remain
    senderADeferred.resolve(okJsonResponse({ ok: true }));
    await flushAsync();
    expect(host.relayPendingSendQueueCount).toBe(0);

    host.dispose();
  });

  it("preserves strict per-sender FIFO order for multiple replies to the same sender", async () => {
    const startedOrder: string[] = [];
    const inFlightDeferreds: Array<ReturnType<typeof createDeferred<Response>>> = [];
    let senderAInFlight = 0;
    let senderAPeakInFlight = 0;
    let pollCount = 0;

    const customFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        action: string;
        targetSenderId?: string;
        payload?: HostToClientMessage;
      };
      if (body.action === "host_open") {
        return okJsonResponse({ ok: true });
      }
      if (body.action === "host_poll") {
        pollCount += 1;
        if (pollCount === 1) {
          return okJsonResponse({
            ok: true,
            messages: [
              {
                id: "f1",
                seq: 1,
                senderId: "sender_fifo",
                payload: { type: "JOIN", playerId: "p_fifo", nickname: "פיפו" },
              },
              {
                id: "f2",
                seq: 2,
                senderId: "sender_fifo",
                payload: { type: "PING", playerId: "p_fifo", ts: 101 },
              },
              {
                id: "f3",
                seq: 3,
                senderId: "sender_fifo",
                payload: { type: "PING", playerId: "p_fifo", ts: 102 },
              },
              {
                id: "f4",
                seq: 4,
                senderId: "sender_fifo",
                payload: { type: "PING", playerId: "p_fifo", ts: 103 },
              },
            ],
            presence: {},
          });
        }
        return okJsonResponse({ ok: true, messages: [], presence: {} });
      }
      if (body.action === "host_send" && body.targetSenderId === "sender_fifo" && body.payload) {
        senderAInFlight += 1;
        senderAPeakInFlight = Math.max(senderAPeakInFlight, senderAInFlight);
        const label = body.payload.type === "PONG" ? `PONG:${body.payload.ts}` : body.payload.type;
        startedOrder.push(label);
        const d = createDeferred<Response>();
        inFlightDeferreds.push(d);
        try {
          return await d.promise;
        } finally {
          senderAInFlight -= 1;
        }
      }
      return okJsonResponse({ ok: true });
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
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: customFetch,
        relayPollIntervalMs: 0,
      },
    );

    host.start("FIFO1");
    await flushAsync();

    // Only the first message (JOIN_ACK) should have started
    expect(startedOrder).toEqual(["JOIN_ACK"]);
    expect(inFlightDeferreds).toHaveLength(1);

    // Resolve each in turn and verify strict FIFO progression with zero overlap
    for (let i = 0; i < 4; i += 1) {
      inFlightDeferreds[i]!.resolve(okJsonResponse({ ok: true }));
      await flushAsync();
    }

    expect(startedOrder).toEqual(["JOIN_ACK", "PONG:101", "PONG:102", "PONG:103"]);
    expect(senderAPeakInFlight).toBe(1);
    expect(host.relayPendingSendQueueCount).toBe(0);

    host.dispose();
  });

  it("caps peak in-flight host_send concurrency at 6 by default, clamps relayMaxConcurrentSends >= 1, and releases slots on error", async () => {
    const runBurst = async (
      relayMaxConcurrentSends?: number,
      failSenders = new Set<string>(),
    ): Promise<{ peakInFlight: number; completedSenders: string[] }> => {
      let inFlight = 0;
      let peakInFlight = 0;
      const completedSenders: string[] = [];
      let pollCount = 0;

      const customFetch: FetchLike = async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          action: string;
          targetSenderId?: string;
        };
        if (body.action === "host_open") {
          return okJsonResponse({ ok: true });
        }
        if (body.action === "host_poll") {
          pollCount += 1;
          if (pollCount === 1) {
            return okJsonResponse({
              ok: true,
              messages: Array.from({ length: 14 }, (_, idx) => ({
                id: `b_${idx}`,
                seq: idx + 1,
                senderId: `sender_${idx}`,
                payload: { type: "JOIN", playerId: `p_${idx}`, nickname: `שחקן_${idx}` },
              })),
              presence: {},
            });
          }
          return okJsonResponse({ ok: true, messages: [], presence: {} });
        }
        if (body.action === "host_send" && body.targetSenderId) {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          try {
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 50);
            });
            if (failSenders.has(body.targetSenderId)) {
              throw new Error("Transient relay failure");
            }
            completedSenders.push(body.targetSenderId);
            return okJsonResponse({ ok: true });
          } finally {
            inFlight -= 1;
          }
        }
        return okJsonResponse({ ok: true });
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
            throw new Error("PeerJS blocked");
          },
          broadcastChannelFactory: () => null,
          relayFetch: customFetch,
          relayPollIntervalMs: 0,
          relayMaxConcurrentSends,
        },
      );

      host.start("CAP01");
      await flushAsync();
      await vi.advanceTimersByTimeAsync(1_000);
      await flushAsync();
      expect(host.relayPendingSendQueueCount).toBe(0);
      host.dispose();
      return { peakInFlight, completedSenders };
    };

    // Default cap = 6, even when 3 requests throw transient errors
    const defaultResult = await runBurst(undefined, new Set(["sender_0", "sender_2", "sender_5"]));
    expect(defaultResult.peakInFlight).toBe(6);
    expect(defaultResult.completedSenders).toHaveLength(11);

    // Values < 1 clamp to 1
    const clampedResult = await runBurst(0);
    expect(clampedResult.peakInFlight).toBe(1);
    expect(clampedResult.completedSenders).toHaveLength(14);
  });

  it("cleans up queue entries after kickPeer and cancels pending semaphore waiters on dispose", async () => {
    const deferredsBySender = new Map<string, ReturnType<typeof createDeferred<Response>>>();
    const sentPayloads: Array<{ targetSenderId: string; type: string }> = [];
    let pollCount = 0;

    const customFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        action: string;
        targetSenderId?: string;
        payload?: HostToClientMessage;
      };
      if (body.action === "host_open") {
        return okJsonResponse({ ok: true });
      }
      if (body.action === "host_poll") {
        pollCount += 1;
        if (pollCount === 1) {
          return okJsonResponse({
            ok: true,
            messages: [
              {
                id: "k1",
                seq: 1,
                senderId: "sender_kick",
                payload: { type: "JOIN", playerId: "p_kick", nickname: "בועט" },
              },
            ],
            presence: {},
          });
        }
        return okJsonResponse({ ok: true, messages: [], presence: {} });
      }
      if (body.action === "host_send" && body.targetSenderId && body.payload) {
        sentPayloads.push({ targetSenderId: body.targetSenderId, type: body.payload.type });
        const d = deferredsBySender.get(body.targetSenderId);
        if (d) {
          return d.promise;
        }
        return okJsonResponse({ ok: true });
      }
      return okJsonResponse({ ok: true });
    };

    const host1 = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: customFetch,
        relayPollIntervalMs: 0,
      },
    );

    host1.start("KCK01");
    await flushAsync();
    expect(host1.relayPendingSendQueueCount).toBe(0);

    // Kick peer -> KICKED is sent and queue entry is removed once settled
    const kickDeferred = createDeferred<Response>();
    deferredsBySender.set("sender_kick", kickDeferred);
    host1.kickPeer("p_kick", "הוסרת");
    await flushAsync();
    expect(host1.relayPendingSendQueueCount).toBe(1);
    expect(sentPayloads).toContainEqual({ targetSenderId: "sender_kick", type: "KICKED" });

    kickDeferred.resolve(okJsonResponse({ ok: true }));
    await flushAsync();
    expect(host1.relayPendingSendQueueCount).toBe(0);
    host1.dispose();

    // Now test dispose() cancelling queued sends waiting behind the semaphore
    const inFlightDeferreds: Array<ReturnType<typeof createDeferred<Response>>> = [];
    const dispatchedSenders: string[] = [];
    let pollCount2 = 0;

    const disposeFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        action: string;
        targetSenderId?: string;
      };
      if (body.action === "host_open") {
        return okJsonResponse({ ok: true });
      }
      if (body.action === "host_poll") {
        pollCount2 += 1;
        if (pollCount2 === 1) {
          return okJsonResponse({
            ok: true,
            messages: Array.from({ length: 12 }, (_, idx) => ({
              id: `d_${idx}`,
              seq: idx + 1,
              senderId: `disp_sender_${idx}`,
              payload: { type: "JOIN", playerId: `p_disp_${idx}`, nickname: `שחקן_${idx}` },
            })),
            presence: {},
          });
        }
        return okJsonResponse({ ok: true, messages: [], presence: {} });
      }
      if (body.action === "host_send" && body.targetSenderId) {
        dispatchedSenders.push(body.targetSenderId);
        const d = createDeferred<Response>();
        inFlightDeferreds.push(d);
        return d.promise;
      }
      return okJsonResponse({ ok: true });
    };

    const host2 = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: disposeFetch,
        relayPollIntervalMs: 0,
      },
    );

    host2.start("DSP01");
    await flushAsync();

    // First 6 are in-flight, remaining 6 are queued behind the semaphore
    expect(dispatchedSenders).toHaveLength(6);
    expect(host2.relayPendingSendQueueCount).toBe(12);

    // Dispose clears queue immediately and wakes pending waiters so they exit without sending
    host2.dispose();
    expect(host2.relayPendingSendQueueCount).toBe(0);

    for (const d of inFlightDeferreds) {
      d.resolve(okJsonResponse({ ok: true }));
    }
    await flushAsync();

    // None of the 6 queued sends should have executed postRelayJson
    expect(dispatchedSenders).toHaveLength(6);
    expect(host2.relayPendingSendQueueCount).toBe(0);
  });

  it("reduces 20-player join burst dispatch latency at 150 ms RTT from ~3,000 ms (serialized) to ~600 ms (6 concurrent)", async () => {
    const PLAYER_COUNT = 20;
    const MOCK_RTT_MS = 150;

    const measureJoinBurst = async (
      relayMaxConcurrentSends?: number,
    ): Promise<{ elapsedMs: number; peakInFlight: number; completed: number }> => {
      let inFlight = 0;
      let peakInFlight = 0;
      let completed = 0;
      let burstStartTime = 0;
      let burstEndTime = 0;
      let pollCount = 0;

      const customFetch: FetchLike = async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          action: string;
          targetSenderId?: string;
        };
        if (body.action === "host_open") {
          return okJsonResponse({ ok: true });
        }
        if (body.action === "host_poll") {
          pollCount += 1;
          if (pollCount === 1) {
            burstStartTime = Date.now();
            return okJsonResponse({
              ok: true,
              messages: Array.from({ length: PLAYER_COUNT }, (_, idx) => ({
                id: `j_${idx}`,
                seq: idx + 1,
                senderId: `burst_sender_${idx}`,
                payload: {
                  type: "JOIN",
                  playerId: `p_burst_${idx}`,
                  nickname: `שחקן_${idx}`,
                },
              })),
              presence: {},
            });
          }
          return okJsonResponse({ ok: true, messages: [], presence: {} });
        }
        if (body.action === "host_send") {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          try {
            await new Promise<void>((resolve) => {
              setTimeout(resolve, MOCK_RTT_MS);
            });
            completed += 1;
            burstEndTime = Date.now();
            return okJsonResponse({ ok: true });
          } finally {
            inFlight -= 1;
          }
        }
        return okJsonResponse({ ok: true });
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
            throw new Error("PeerJS blocked");
          },
          broadcastChannelFactory: () => null,
          relayFetch: customFetch,
          relayPollIntervalMs: 0,
          relayMaxConcurrentSends,
        },
      );

      host.start("BST20");
      await flushAsync();
      await vi.advanceTimersByTimeAsync(PLAYER_COUNT * MOCK_RTT_MS + 500);
      await flushAsync();
      expect(host.relayPendingSendQueueCount).toBe(0);
      host.dispose();

      return {
        elapsedMs: burstEndTime - burstStartTime,
        peakInFlight,
        completed,
      };
    };

    const serialized = await measureJoinBurst(1);
    const concurrent = await measureJoinBurst();

    expect(serialized.completed).toBe(PLAYER_COUNT);
    expect(serialized.peakInFlight).toBe(1);
    expect(serialized.elapsedMs).toBe(PLAYER_COUNT * MOCK_RTT_MS); // 3,000 ms

    expect(concurrent.completed).toBe(PLAYER_COUNT);
    expect(concurrent.peakInFlight).toBe(6);
    expect(concurrent.elapsedMs).toBe(Math.ceil(PLAYER_COUNT / 6) * MOCK_RTT_MS); // 600 ms
  });
});

describe("Host poll/sweep batch broadcast coalescing", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetMemoryStoreForTests();
    clearPresenceCacheForTests();
  });

  afterEach(() => {
    setStoreForTests(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetMemoryStoreForTests();
    clearPresenceCacheForTests();
  });

  function createCountingBlobStore() {
    const data = new Map<string, { value: string; etag: string }>();
    let etagCounter = 0;
    const ops = {
      get: 0,
      getWithMetadata: 0,
      set: 0,
      delete: 0,
      list: 0,
    };

    const resetCounts = () => {
      ops.get = 0;
      ops.getWithMetadata = 0;
      ops.set = 0;
      ops.delete = 0;
      ops.list = 0;
    };

    const store: BlobStoreLike = {
      async get(key: string): Promise<string | null> {
        ops.get += 1;
        return data.get(key)?.value ?? null;
      },
      async getWithMetadata(key: string): Promise<BlobGetWithMetadataResult | null> {
        ops.getWithMetadata += 1;
        const entry = data.get(key);
        if (!entry) return null;
        return { data: entry.value, etag: entry.etag };
      },
      async set(key: string, value: string, options?: BlobSetOptions): Promise<BlobWriteResult> {
        ops.set += 1;
        const existing = data.get(key);
        if (options?.onlyIfNew && existing !== undefined) {
          return { modified: false };
        }
        if (options?.onlyIfMatch !== undefined && existing?.etag !== options.onlyIfMatch) {
          return { modified: false };
        }
        etagCounter += 1;
        data.set(key, { value, etag: `"cnt-${etagCounter}"` });
        return { modified: true };
      },
      async delete(key: string): Promise<void> {
        ops.delete += 1;
        data.delete(key);
      },
      async list(options?: { prefix?: string }): Promise<BlobListResult> {
        ops.list += 1;
        const prefix = options?.prefix ?? "";
        const keys: string[] = [];
        for (const key of data.keys()) {
          if (!prefix || key.startsWith(prefix)) {
            keys.push(key);
          }
        }
        keys.sort();
        return { blobs: keys.map((key) => ({ key })) };
      },
    };

    return {
      store,
      resetCounts,
      getCounts: () => ({
        ...ops,
        reads: ops.get + ops.getWithMetadata,
        writes: ops.set + ops.delete,
        total: ops.get + ops.getWithMetadata + ops.set + ops.delete + ops.list,
      }),
    };
  }

  it.each([1, 2, 5, 10])(
    "coalesces a host_poll batch of K=%i SUBMIT_GUESS messages into 1 host_broadcast and 4 Blobs ops",
    async (k) => {
      const counting = createCountingBlobStore();
      setStoreForTests(counting.store);
      const baseFetch = makeRelayFetch();

      let trackingBroadcasts = false;
      let broadcastCalls = 0;
      let lastBroadcastVersion = 0;
      let broadcastBlobReads = 0;
      let broadcastBlobWrites = 0;
      let broadcastBlobTotal = 0;

      const instrumentedFetch: FetchLike = async (input, init) => {
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : null;
        if (trackingBroadcasts && body?.["action"] === "host_broadcast") {
          broadcastCalls += 1;
          const baseRoom = body["baseRoom"] as { version?: number } | undefined;
          if (typeof baseRoom?.version === "number") {
            lastBroadcastVersion = baseRoom.version;
          }
          counting.resetCounts();
          const res = await baseFetch(input, init);
          const counts = counting.getCounts();
          broadcastBlobReads += counts.reads;
          broadcastBlobWrites += counts.writes;
          broadcastBlobTotal += counts.total;
          return res;
        }
        return baseFetch(input, init);
      };

      const code = `BCH${String(k).padStart(2, "0")}`;
      const room = makeRoom(code);
      room.phase = "input";
      room.round = 1;
      room.players = {};
      room.submissions = { 1: {} };
      room.submittedPlayerIds = [];
      room.version = 1;

      const onBatchStart = vi.fn();
      const onBatchEnd = vi.fn();

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onBatchStart,
          onBatchEnd,
          onClientJoin: (playerId, nickname) => {
            room.players[playerId] = {
              id: playerId,
              nickname,
              score: 0,
              isBot: false,
              isHost: false,
              connected: true,
              joinedMidRound: false,
              streak: 0,
              validRounds: 0,
              firstPlaceCount: 0,
              bestRarityCount: null,
            };
            room.version += 1;
            host.broadcast(room, sanitizeRoomForPeer);
            return {
              accepted: true,
              assignedNickname: nickname,
              room: sanitizeRoomForPeer(room, playerId),
            };
          },
          onClientSubmit: (playerId, round, guess) => {
            const roundSubs = room.submissions[round] ?? {};
            roundSubs[playerId] = {
              playerId,
              rawName: guess,
              normalizedName: guess,
              submittedAt: Date.now(),
            };
            room.submissions[round] = roundSubs;
            if (!room.submittedPlayerIds.includes(playerId)) {
              room.submittedPlayerIds = [...room.submittedPlayerIds, playerId];
            }
            room.version += 1;
            host.broadcast(room, sanitizeRoomForPeer);
          },
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: () => {
            throw new Error("PeerJS blocked");
          },
          broadcastChannelFactory: () => null,
          relayFetch: instrumentedFetch,
          relayPollIntervalMs: 200,
        },
      );

      host.start(code);
      await flushAsync();

      // Join K players first
      const clientTokens: string[] = [];
      for (let i = 1; i <= k; i += 1) {
        const res = await baseFetch("/api/room", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "client_send",
            code,
            senderId: `sender_${i}`,
            payload: { type: "JOIN", playerId: `p_${i}`, nickname: `שחקן${i}` },
          }),
        });
        const data = (await res.json()) as { clientToken: string };
        clientTokens.push(data.clientToken);
      }

      await vi.advanceTimersByTimeAsync(250);
      await flushAsync();

      const versionBeforeGuesses = room.version;
      trackingBroadcasts = true;
      onBatchStart.mockClear();
      onBatchEnd.mockClear();

      // Queue K SUBMIT_GUESS messages before the next host_poll tick
      for (let i = 1; i <= k; i += 1) {
        await baseFetch("/api/room", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "client_send",
            code,
            senderId: `sender_${i}`,
            clientToken: clientTokens[i - 1],
            payload: { type: "SUBMIT_GUESS", playerId: `p_${i}`, round: 1, guess: `שם${i}` },
          }),
        });
      }

      // Trigger one host_poll batch carrying all K messages
      await vi.advanceTimersByTimeAsync(250);
      await flushAsync();

      expect(broadcastCalls).toBe(1);
      expect(lastBroadcastVersion).toBe(versionBeforeGuesses + k);
      expect(room.submittedPlayerIds).toHaveLength(k);
      expect(broadcastBlobReads).toBe(3);
      expect(broadcastBlobWrites).toBe(2);
      expect(broadcastBlobTotal).toBe(5);
      expect(onBatchStart).toHaveBeenCalledTimes(1);
      expect(onBatchEnd).toHaveBeenCalledTimes(1);

      // Verify a relay client receives the final room version with all K submissions recorded
      const clientPollRes = await baseFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "client_poll",
          code,
          senderId: "sender_1",
          clientToken: clientTokens[0],
          afterSeq: 0,
        }),
      });
      const clientPollData = (await clientPollRes.json()) as {
        roomSync: { room: { version: number; submittedPlayerIds: string[] } } | null;
      };
      expect(clientPollData.roomSync?.room.version).toBe(versionBeforeGuesses + k);
      expect(clientPollData.roomSync?.room.submittedPlayerIds).toHaveLength(k);

      host.dispose();
    },
  );

  it("coalesces simultaneous JOINs in one host_poll batch: K JOIN_ACKs, complete senderToPlayerId, 1 host_broadcast", async () => {
    const baseFetch = makeRelayFetch();
    const joinAckTargets: string[] = [];
    const broadcastPayloads: Array<{
      version: number;
      senderToPlayerId: Record<string, string>;
      playerIds: string[];
    }> = [];

    const spyFetch: FetchLike = async (input, init) => {
      if (typeof init?.body === "string") {
        const body = JSON.parse(init.body) as Record<string, unknown>;
        if (body["action"] === "host_send") {
          const payload = body["payload"] as { type?: string } | undefined;
          if (payload?.type === "JOIN_ACK" && typeof body["targetSenderId"] === "string") {
            joinAckTargets.push(body["targetSenderId"]);
          }
        } else if (body["action"] === "host_broadcast") {
          const baseRoom = body["baseRoom"] as {
            version: number;
            players: Record<string, unknown>;
          };
          broadcastPayloads.push({
            version: baseRoom.version,
            senderToPlayerId: body["senderToPlayerId"] as Record<string, string>,
            playerIds: Object.keys(baseRoom.players),
          });
        }
      }
      return baseFetch(input, init);
    };

    const code = "JOIN4";
    const room = makeRoom(code);
    room.phase = "lobby";
    room.players = {};
    room.version = 1;

    const onBatchStart = vi.fn();
    const onBatchEnd = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onBatchStart,
        onBatchEnd,
        onClientJoin: (playerId, nickname) => {
          room.players[playerId] = {
            id: playerId,
            nickname,
            score: 0,
            isBot: false,
            isHost: false,
            connected: true,
            joinedMidRound: false,
            streak: 0,
            validRounds: 0,
            firstPlaceCount: 0,
            bestRarityCount: null,
          };
          room.version += 1;
          host.broadcast(room, sanitizeRoomForPeer);
          return {
            accepted: true,
            assignedNickname: nickname,
            room: sanitizeRoomForPeer(room, playerId),
          };
        },
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: spyFetch,
        relayPollIntervalMs: 200,
      },
    );

    host.start(code);
    await flushAsync();
    onBatchStart.mockClear();
    onBatchEnd.mockClear();

    for (let i = 1; i <= 4; i += 1) {
      await baseFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "client_send",
          code,
          senderId: `sender_j${i}`,
          payload: { type: "JOIN", playerId: `p_j${i}`, nickname: `מצטרף${i}` },
        }),
      });
    }

    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    expect(joinAckTargets).toHaveLength(4);
    expect(new Set(joinAckTargets)).toEqual(
      new Set(["sender_j1", "sender_j2", "sender_j3", "sender_j4"]),
    );
    expect(broadcastPayloads).toHaveLength(1);
    expect(broadcastPayloads[0]?.version).toBe(5);
    expect(broadcastPayloads[0]?.senderToPlayerId).toEqual({
      sender_j1: "p_j1",
      sender_j2: "p_j2",
      sender_j3: "p_j3",
      sender_j4: "p_j4",
    });
    expect(broadcastPayloads[0]?.playerIds).toHaveLength(4);
    expect(onBatchStart).toHaveBeenCalledTimes(1);
    expect(onBatchEnd).toHaveBeenCalledTimes(1);

    host.dispose();
  });

  it("coalesces PeerJS and BroadcastChannel SYNC_ROOM fan-out to 1 per peer per relay batch", async () => {
    const baseFetch = makeRelayFetch();
    let broadcastCalls = 0;
    const spyFetch: FetchLike = async (input, init) => {
      if (typeof init?.body === "string") {
        const body = JSON.parse(init.body) as Record<string, unknown>;
        if (body["action"] === "host_broadcast") {
          broadcastCalls += 1;
        }
      }
      return baseFetch(input, init);
    };

    // Minimal PeerJS mock
    const peerListeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const mockPeer = {
      destroyed: false,
      on(event: string, cb: (...args: unknown[]) => void) {
        const list = peerListeners.get(event) ?? [];
        list.push(cb);
        peerListeners.set(event, list);
      },
      destroy: vi.fn(),
    } as unknown as PeerLike;
    const connListeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const peerSent: HostToClientMessage[] = [];
    const mockConn = {
      open: true,
      on(event: string, cb: (...args: unknown[]) => void) {
        const list = connListeners.get(event) ?? [];
        list.push(cb);
        connListeners.set(event, list);
      },
      send(data: unknown) {
        peerSent.push(data as HostToClientMessage);
      },
      close: vi.fn(),
    };

    // Minimal BroadcastChannel mock
    const bcPosted: Array<{ direction: string; targetId?: string; payload?: HostToClientMessage }> =
      [];
    let bcOnMessage: ((ev: { data: unknown }) => void) | null = null;
    const mockBc = {
      name: BROADCAST_CHANNEL_NAME,
      get onmessage() {
        return bcOnMessage;
      },
      set onmessage(fn: ((ev: { data: unknown }) => void) | null) {
        bcOnMessage = fn;
      },
      postMessage(data: unknown) {
        bcPosted.push(
          data as { direction: string; targetId?: string; payload?: HostToClientMessage },
        );
      },
      close: vi.fn(),
    };

    const code = "MIX01";
    const room = makeRoom(code);
    room.phase = "input";
    room.round = 1;
    room.players = {};
    room.submissions = { 1: {} };
    room.submittedPlayerIds = [];
    room.version = 1;

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (playerId, nickname) => {
          room.players[playerId] = {
            id: playerId,
            nickname,
            score: 0,
            isBot: false,
            isHost: false,
            connected: true,
            joinedMidRound: false,
            streak: 0,
            validRounds: 0,
            firstPlaceCount: 0,
            bestRarityCount: null,
          };
          room.version += 1;
          host.broadcast(room, sanitizeRoomForPeer);
          return {
            accepted: true,
            assignedNickname: nickname,
            room: sanitizeRoomForPeer(room, playerId),
          };
        },
        onClientSubmit: (playerId, round, guess) => {
          const roundSubs = room.submissions[round] ?? {};
          roundSubs[playerId] = {
            playerId,
            rawName: guess,
            normalizedName: guess,
            submittedAt: Date.now(),
          };
          room.submissions[round] = roundSubs;
          room.submittedPlayerIds = [...room.submittedPlayerIds, playerId];
          room.version += 1;
          host.broadcast(room, sanitizeRoomForPeer);
        },
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => mockPeer,
        eagerPeerFallback: true,
        broadcastChannelFactory: () => mockBc,
        relayFetch: spyFetch,
        relayPollIntervalMs: 200,
      },
    );

    host.start(code);
    await flushAsync();

    // Connect 1 PeerJS player
    for (const cb of peerListeners.get("open") ?? []) cb();
    for (const cb of peerListeners.get("connection") ?? []) cb(mockConn);
    for (const cb of connListeners.get("data") ?? []) {
      cb({ type: "JOIN", playerId: "p_peer", nickname: "פיר" });
    }

    // Connect 1 BroadcastChannel local-tab player
    mockBc.onmessage?.({
      data: {
        channel: BROADCAST_CHANNEL_NAME,
        roomCode: code,
        direction: "c2h",
        senderId: "local_tab_1",
        payload: { type: "JOIN", playerId: "p_local", nickname: "טאב" },
      },
    });

    // Connect 3 Relay players
    const tokens: string[] = [];
    for (let i = 1; i <= 3; i += 1) {
      const res = await baseFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "client_send",
          code,
          senderId: `relay_s${i}`,
          payload: { type: "JOIN", playerId: `p_r${i}`, nickname: `ריליי${i}` },
        }),
      });
      tokens.push(((await res.json()) as { clientToken: string }).clientToken);
    }

    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    // Clear counters before the 3-guess relay batch
    peerSent.length = 0;
    bcPosted.length = 0;
    broadcastCalls = 0;
    const versionBefore = room.version;

    for (let i = 1; i <= 3; i += 1) {
      await baseFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "client_send",
          code,
          senderId: `relay_s${i}`,
          clientToken: tokens[i - 1],
          payload: { type: "SUBMIT_GUESS", playerId: `p_r${i}`, round: 1, guess: `ניחוש${i}` },
        }),
      });
    }

    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    const peerSyncs = peerSent.filter((m) => m.type === "SYNC_ROOM");
    const bcSyncs = bcPosted.filter(
      (e) =>
        e.direction === "h2c" && e.targetId === "local_tab_1" && e.payload?.type === "SYNC_ROOM",
    );

    expect(peerSyncs).toHaveLength(1);
    expect(peerSyncs[0]?.type === "SYNC_ROOM" && peerSyncs[0].room.version).toBe(versionBefore + 3);
    expect(bcSyncs).toHaveLength(1);
    expect(bcSyncs[0]?.payload?.type === "SYNC_ROOM" && bcSyncs[0].payload.room.version).toBe(
      versionBefore + 3,
    );
    expect(broadcastCalls).toBe(1);

    host.dispose();
  });

  it("coalesces multi-player sweepExpiredRelaySenders disconnects and recovers cleanly if a batch callback throws", async () => {
    const baseFetch = makeRelayFetch();
    let broadcastCalls = 0;
    const spyFetch: FetchLike = async (input, init) => {
      if (typeof init?.body === "string") {
        const body = JSON.parse(init.body) as Record<string, unknown>;
        if (body["action"] === "host_broadcast") {
          broadcastCalls += 1;
        }
      }
      return baseFetch(input, init);
    };

    const code = "SWP01";
    const room = makeRoom(code);
    room.phase = "lobby";
    room.players = {};
    room.version = 1;

    const disconnectedIds: string[] = [];
    let shouldThrowOnSubmit = false;
    const onBatchStart = vi.fn();
    const onBatchEnd = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onBatchStart,
        onBatchEnd,
        onClientJoin: (playerId, nickname) => {
          room.players[playerId] = {
            id: playerId,
            nickname,
            score: 0,
            isBot: false,
            isHost: false,
            connected: true,
            joinedMidRound: false,
            streak: 0,
            validRounds: 0,
            firstPlaceCount: 0,
            bestRarityCount: null,
          };
          room.version += 1;
          host.broadcast(room, sanitizeRoomForPeer);
          return {
            accepted: true,
            assignedNickname: nickname,
            room: sanitizeRoomForPeer(room, playerId),
          };
        },
        onClientSubmit: () => {
          if (shouldThrowOnSubmit) {
            throw new Error("simulated callback failure");
          }
          room.version += 1;
          host.broadcast(room, sanitizeRoomForPeer);
        },
        onClientLeave: vi.fn(),
        onPeerDisconnected: (playerId) => {
          disconnectedIds.push(playerId);
          if (room.players[playerId]) {
            room.players[playerId].connected = false;
          }
          room.version += 1;
          host.broadcast(room, sanitizeRoomForPeer);
        },
      },
      {
        peerFactory: () => {
          throw new Error("PeerJS blocked");
        },
        broadcastChannelFactory: () => null,
        relayFetch: spyFetch,
        relayPollIntervalMs: 200,
        relayClientTimeoutMs: 1_000,
        relayLivenessSweepIntervalMs: 250,
      },
    );

    host.start(code);
    await flushAsync();

    // Join 3 relay players
    const tokens: string[] = [];
    for (let i = 1; i <= 3; i += 1) {
      const res = await baseFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "client_send",
          code,
          senderId: `swp_s${i}`,
          payload: { type: "JOIN", playerId: `p_swp_${i}`, nickname: `שחקן${i}` },
        }),
      });
      tokens.push(((await res.json()) as { clientToken: string }).clientToken);
    }

    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    // Keep player 3 alive with a poll/ping while players 1 and 2 expire together
    await vi.advanceTimersByTimeAsync(600);
    await baseFetch("/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "client_send",
        code,
        senderId: "swp_s3",
        clientToken: tokens[2],
        payload: { type: "PING", playerId: "p_swp_3", ts: Date.now() },
      }),
    });
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    broadcastCalls = 0;
    onBatchStart.mockClear();
    onBatchEnd.mockClear();

    // Advance past timeout for players 1 & 2 (player 3 still fresh)
    await vi.advanceTimersByTimeAsync(300);
    await flushAsync();

    expect(new Set(disconnectedIds)).toEqual(new Set(["p_swp_1", "p_swp_2"]));
    expect(broadcastCalls).toBe(1);
    expect(onBatchStart).toHaveBeenCalledTimes(1);
    expect(onBatchEnd).toHaveBeenCalledTimes(1);

    // Now verify exception safety: a throwing callback does not leave batch suppression stuck
    shouldThrowOnSubmit = true;
    await baseFetch("/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "client_send",
        code,
        senderId: "swp_s3",
        clientToken: tokens[2],
        payload: { type: "SUBMIT_GUESS", playerId: "p_swp_3", round: 1, guess: "אדם" },
      }),
    });
    await vi.advanceTimersByTimeAsync(250);
    await flushAsync();

    // Subsequent direct host.broadcast must still dispatch immediately
    broadcastCalls = 0;
    room.version += 1;
    host.broadcast(room, sanitizeRoomForPeer);
    await flushAsync();
    expect(broadcastCalls).toBe(1);

    host.dispose();
  });
});

describe("Host relay-first startup with lazy PeerJS fallback", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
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

  describe("Transport diagnostic bus & relay telemetry", () => {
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
        vi.advanceTimersByTime(35);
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
        vi.advanceTimersByTime(20);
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
      const pollFailFetch: FetchLike = async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
        vi.advanceTimersByTime(15);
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
        vi.advanceTimersByTime(42);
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

  describe("Join handshake polling optimization & 40ms-RTT latency regression benchmark", () => {
    it("polls an empty host lobby at 500ms during the lobby grace window and steps down to 3,000ms after grace expiry or leaving lobby", async () => {
      const hostPollTimestamps: number[] = [];
      const baseFetch = makeRelayFetch();
      const spyingFetch: FetchLike = async (input, init) => {
        if (typeof init?.body === "string") {
          const parsed = JSON.parse(init.body) as { action?: string };
          if (parsed.action === "host_poll") {
            hostPollTimestamps.push(Date.now());
          }
        }
        return baseFetch(input, init);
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
          relayFetch: spyingFetch,
          // Production defaults: 500ms lobby, 120s grace, 3,000ms idle, 750ms active
        },
      );

      host.start("LBY01");
      await flushAsync();
      expect(host.status).toBe("ready");

      // 1. Newly opened empty room (latestRoom === null) polls at 500ms -> 6 polls in 3,000ms
      hostPollTimestamps.length = 0;
      await vi.advanceTimersByTimeAsync(3_000);
      await flushAsync();
      expect(hostPollTimestamps).toHaveLength(6);

      // 2. Broadcasting phase="lobby" keeps fast 500ms polling without resetting grace window
      const lobbyRoom = makeRoom("LBY01");
      lobbyRoom.phase = "lobby";
      lobbyRoom.players = {};
      host.broadcast(lobbyRoom, sanitizeRoomForPeer);
      await flushAsync();

      hostPollTimestamps.length = 0;
      await vi.advanceTimersByTimeAsync(2_000);
      await flushAsync();
      expect(hostPollTimestamps).toHaveLength(4);

      // 3. Advance past the remaining 120,000ms lobby grace window -> steps down to 3,000ms idle
      await vi.advanceTimersByTimeAsync(DEFAULT_RELAY_LOBBY_GRACE_MS - 5_000);
      await flushAsync();
      hostPollTimestamps.length = 0;
      await vi.advanceTimersByTimeAsync(6_000);
      await flushAsync();
      expect(hostPollTimestamps).toHaveLength(2);

      host.dispose();

      // 4. Separate room: leaving "lobby" (e.g. phase="input") immediately steps down to 3,000ms
      const host2 = createHostTransport(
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
          relayFetch: spyingFetch,
        },
      );

      host2.start("LBY02");
      await flushAsync();
      const inputRoom = makeRoom("LBY02");
      inputRoom.phase = "input";
      inputRoom.players = {};
      host2.broadcast(inputRoom, sanitizeRoomForPeer);
      await flushAsync();

      hostPollTimestamps.length = 0;
      await vi.advanceTimersByTimeAsync(6_000);
      await flushAsync();
      expect(hostPollTimestamps).toHaveLength(2);

      host2.dispose();
    });

    it("polls clientTransport at 200ms with immediate=false before JOIN_ACK, switches to 750ms after JOIN_ACK, and stays below server client_poll rate limit", async () => {
      const clientPollTimes: number[] = [];
      const baseFetch = makeRelayFetch();
      const spyingFetch: FetchLike = async (input, init) => {
        if (typeof init?.body === "string") {
          const parsed = JSON.parse(init.body) as { action?: string };
          if (parsed.action === "client_poll") {
            clientPollTimes.push(Date.now());
          }
        }
        return baseFetch(input, init);
      };

      // Open room directly via relay API (no host_poll yet) so we control exact JOIN_ACK delivery
      const hostToken = "host_ctrl_token";
      const openRes = await baseFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "host_open", code: "HSK01", hostToken }),
      });
      expect(openRes.ok).toBe(true);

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
          relayFetch: spyingFetch,
          // Production defaults: 200ms handshake, 750ms steady-state
        },
      );

      const t0 = Date.now();
      client.connect("HSK01", "p_alice", "אליס");
      await flushAsync();

      // Zero wasted t=0 client_poll right after client_send completes
      expect(clientPollTimes).toHaveLength(0);

      // Advance 600ms -> 3 handshake polls at t0+200, t0+400, t0+600
      await vi.advanceTimersByTimeAsync(600);
      await flushAsync();
      expect(clientPollTimes).toEqual([t0 + 200, t0 + 400, t0 + 600]);
      expect(onJoinAck).not.toHaveBeenCalled();

      // Deliver JOIN_ACK via host_poll + host_send
      const hostPollRes = await baseFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "host_poll", code: "HSK01", hostToken, afterSeq: 0 }),
      });
      const hostPollData = (await hostPollRes.json()) as {
        messages: Array<{ senderId: string }>;
      };
      const aliceSenderId = hostPollData.messages[0]?.senderId;
      expect(aliceSenderId).toBeTruthy();

      const lobbyRoom = makeRoom("HSK01");
      lobbyRoom.phase = "lobby";
      await baseFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "host_send",
          code: "HSK01",
          hostToken,
          targetSenderId: aliceSenderId,
          payload: {
            type: "JOIN_ACK",
            playerId: "p_alice",
            accepted: true,
            role: "player",
            assignedNickname: "אליס",
            room: sanitizeRoomForPeer(lobbyRoom, "p_alice"),
          },
        }),
      });

      // Next 200ms handshake tick (t0+800) picks up JOIN_ACK and switches to 750ms steady-state
      await vi.advanceTimersByTimeAsync(200);
      await flushAsync();
      expect(onJoinAck).toHaveBeenCalledTimes(1);
      expect(client.status).toBe("ready");

      // Advance 3,000ms after JOIN_ACK -> exactly 4 steady-state polls at 750ms intervals
      clientPollTimes.length = 0;
      await vi.advanceTimersByTimeAsync(3_000);
      await flushAsync();
      expect(clientPollTimes).toHaveLength(4);
      const [firstSteadyPoll, secondSteadyPoll] = clientPollTimes;
      expect(firstSteadyPoll).toBe(t0 + 800 + DEFAULT_RELAY_POLL_INTERVAL_MS);
      expect(secondSteadyPoll).toBe(t0 + 800 + DEFAULT_RELAY_POLL_INTERVAL_MS * 2);

      client.dispose();

      // Verify rate-limit compliance if a host never replies for 10,000ms (< 30 MAX_CLIENT_POLL_PER_WINDOW)
      clientPollTimes.length = 0;
      const stalledClient = createClientTransport(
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
        },
      );

      stalledClient.connect("HSK01", "p_stalled", "ממתין");
      await flushAsync();
      await vi.advanceTimersByTimeAsync(10_000);
      await flushAsync();
      // 3,000ms / 200ms (15) + 7,000ms / 750ms (9) = 24 polls, strictly below 30/10s server limit
      expect(clientPollTimes.length).toBeLessThan(30);
      expect(clientPollTimes.length).toBeLessThanOrEqual(
        Math.floor(
          DEFAULT_RELAY_HANDSHAKE_FAST_WINDOW_MS / DEFAULT_RELAY_HANDSHAKE_POLL_INTERVAL_MS,
        ) +
          Math.floor(
            (10_000 - DEFAULT_RELAY_HANDSHAKE_FAST_WINDOW_MS) / DEFAULT_RELAY_POLL_INTERVAL_MS,
          ),
      );
      stalledClient.dispose();
    });

    it("preserves BroadcastChannel local-tab precedence within 30ms with zero /api/room HTTP requests", async () => {
      const listeners = new Set<BroadcastChannelLike>();
      const makeLocalChannel = (name: string): BroadcastChannelLike => {
        const ch: BroadcastChannelLike = {
          name,
          onmessage: null,
          postMessage(data: unknown) {
            for (const peer of listeners) {
              if (peer !== ch) {
                peer.onmessage?.({ data });
              }
            }
          },
          close() {
            listeners.delete(ch);
            ch.onmessage = null;
          },
        };
        listeners.add(ch);
        return ch;
      };

      const relayRequests: string[] = [];
      const baseFetch = makeRelayFetch();
      const spyingFetch: FetchLike = async (input, init) => {
        if (typeof init?.body === "string") {
          const parsed = JSON.parse(init.body) as { action?: string };
          if (parsed.action) relayRequests.push(parsed.action);
        }
        return baseFetch(input, init);
      };

      const lobbyRoom = makeRoom("LOC01");
      lobbyRoom.phase = "lobby";

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (playerId, nickname) => ({
            accepted: true,
            assignedNickname: nickname,
            room: sanitizeRoomForPeer(lobbyRoom, playerId),
          }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: () => {
            throw new Error("PeerJS disabled");
          },
          broadcastChannelFactory: makeLocalChannel,
          relayFetch: spyingFetch,
        },
      );

      host.start("LOC01");
      await flushAsync();
      relayRequests.length = 0;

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
          broadcastChannelFactory: makeLocalChannel,
          relayFetch: spyingFetch,
        },
      );

      client.connect("LOC01", "p_local", "מקומי");
      await flushAsync();
      await vi.advanceTimersByTimeAsync(DEFAULT_LOCAL_PROBE_TIMEOUT_MS);
      await flushAsync();

      expect(onJoinAck).toHaveBeenCalledWith(expect.objectContaining({ accepted: true }));
      expect(client.isLocalTab).toBe(true);
      expect(client.status).toBe("ready");
      expect(relayRequests.filter((a) => a === "client_send" || a === "client_poll")).toHaveLength(
        0,
      );

      client.dispose();
      host.dispose();
    });

    it("guards against regressions in default handshake constants and proves 40ms-RTT before-and-after latency reduction", async () => {
      // Explicit regression assertions on production default constants
      expect(DEFAULT_LOCAL_PROBE_TIMEOUT_MS).toBe(30);
      expect(DEFAULT_RELAY_LOBBY_POLL_INTERVAL_MS).toBe(500);
      expect(DEFAULT_RELAY_LOBBY_GRACE_MS).toBe(120_000);
      expect(DEFAULT_RELAY_HANDSHAKE_POLL_INTERVAL_MS).toBe(200);
      expect(DEFAULT_RELAY_POLL_INTERVAL_MS).toBe(750);
      expect(DEFAULT_RELAY_IDLE_POLL_INTERVAL_MS).toBe(3000);
      expect(DEFAULT_RELAY_HIDDEN_POLL_INTERVAL_MS).toBe(4_000);

      const RTT_MS = 40;
      const HALF_RTT_MS = RTT_MS / 2;
      const STEP_MS = 10;

      const makeRttSpyFetch = (
        baseFetch: FetchLike,
        counts: Record<string, number>,
        actionTimes: Array<{ action: string; at: number }>,
      ): FetchLike => {
        return async (input, init) => {
          let action = "unknown";
          if (typeof init?.body === "string") {
            const parsed = JSON.parse(init.body) as { action?: string };
            if (parsed.action) action = parsed.action;
          }
          counts[action] = (counts[action] ?? 0) + 1;
          actionTimes.push({ action, at: Date.now() });
          await new Promise<void>((resolve) => {
            setTimeout(resolve, HALF_RTT_MS);
          });
          const res = await baseFetch(input, init);
          await new Promise<void>((resolve) => {
            setTimeout(resolve, HALF_RTT_MS);
          });
          return res;
        };
      };

      const makeNoHostChannel = (name: string): BroadcastChannelLike => ({
        name,
        onmessage: null,
        postMessage() {
          // No local host on remote device -> probe times out after localProbeTimeoutMs
        },
        close() {
          this.onmessage = null;
        },
      });

      const runJoinTrial = async (opts: {
        roomCode: string;
        phaseOffsetMs: number;
        withExistingPlayer: boolean;
        legacyTimings: boolean;
      }): Promise<{
        latencyMs: number;
        clientPolls: number;
        wastedT0ClientPoll: boolean;
        totalHttpRequests: number;
      }> => {
        resetMemoryStoreForTests();
        clearPresenceCacheForTests();
        const baseFetch = makeRelayFetch();
        const counts: Record<string, number> = {};
        const actionTimes: Array<{ action: string; at: number }> = [];
        const rttFetch = makeRttSpyFetch(baseFetch, counts, actionTimes);

        const lobbyRoom = makeRoom(opts.roomCode);
        lobbyRoom.phase = "lobby";

        const host = createHostTransport(
          {
            onPeerStatusChange: vi.fn(),
            onClientJoin: (playerId, nickname) => ({
              accepted: true,
              assignedNickname: nickname,
              room: sanitizeRoomForPeer(lobbyRoom, playerId),
            }),
            onClientSubmit: vi.fn(),
            onClientLeave: vi.fn(),
            onPeerDisconnected: vi.fn(),
          },
          opts.legacyTimings
            ? {
                peerFactory: () => {
                  throw new Error("PeerJS disabled");
                },
                broadcastChannelFactory: () => null,
                relayFetch: rttFetch,
                relayLobbyGraceMs: 0,
              }
            : {
                peerFactory: () => {
                  throw new Error("PeerJS disabled");
                },
                broadcastChannelFactory: () => null,
                relayFetch: rttFetch,
              },
        );

        host.start(opts.roomCode);
        while (host.status !== "ready") {
          await vi.advanceTimersByTimeAsync(STEP_MS);
          await flushAsync();
        }
        host.broadcast(lobbyRoom, sanitizeRoomForPeer);
        await flushAsync();

        let existingClient: ReturnType<typeof createClientTransport> | null = null;
        if (opts.withExistingPlayer) {
          let firstJoined = false;
          existingClient = createClientTransport(
            {
              onStatusChange: vi.fn(),
              onRoomSync: vi.fn(),
              onJoinAck: () => {
                firstJoined = true;
              },
              onKicked: vi.fn(),
              onError: vi.fn(),
              onHostDisconnected: vi.fn(),
            },
            {
              peerFactory: () => {
                throw new Error("PeerJS disabled");
              },
              broadcastChannelFactory: () => null,
              relayFetch: rttFetch,
            },
          );
          existingClient.connect(opts.roomCode, "p_existing", "ראשון");
          while (!firstJoined) {
            await vi.advanceTimersByTimeAsync(STEP_MS);
            await flushAsync();
          }
        }

        // Advance to the requested phase offset within the host's poll cycle
        if (opts.phaseOffsetMs > 0) {
          await vi.advanceTimersByTimeAsync(opts.phaseOffsetMs);
          await flushAsync();
        }

        for (const key of Object.keys(counts)) {
          delete counts[key];
        }
        actionTimes.length = 0;

        let joinedAt: number | null = null;
        const joinStartedAt = Date.now();
        const client = createClientTransport(
          {
            onStatusChange: vi.fn(),
            onRoomSync: vi.fn(),
            onJoinAck: () => {
              joinedAt = Date.now();
            },
            onKicked: vi.fn(),
            onError: vi.fn(),
            onHostDisconnected: vi.fn(),
          },
          opts.legacyTimings
            ? {
                peerFactory: () => {
                  throw new Error("PeerJS disabled");
                },
                broadcastChannelFactory: makeNoHostChannel,
                relayFetch: rttFetch,
                localProbeTimeoutMs: 120,
                relayHandshakePollIntervalMs: DEFAULT_RELAY_POLL_INTERVAL_MS,
              }
            : {
                peerFactory: () => {
                  throw new Error("PeerJS disabled");
                },
                broadcastChannelFactory: makeNoHostChannel,
                relayFetch: rttFetch,
              },
        );

        client.connect(opts.roomCode, "p_target", "שחקן");
        let elapsed = 0;
        while (joinedAt === null && elapsed < 10_000) {
          await vi.advanceTimersByTimeAsync(STEP_MS);
          await flushAsync();
          elapsed += STEP_MS;
        }
        expect(joinedAt).not.toBeNull();

        const clientSendTime = actionTimes.find((e) => e.action === "client_send")?.at ?? -1;
        const firstClientPollTime =
          actionTimes.find((e) => e.action === "client_poll" && e.at >= clientSendTime)?.at ?? -1;
        const wastedT0ClientPoll =
          clientSendTime >= 0 &&
          firstClientPollTime >= 0 &&
          firstClientPollTime - (clientSendTime + RTT_MS) < 50;

        const latencyMs = (joinedAt ?? joinStartedAt) - joinStartedAt;
        const clientPolls = counts["client_poll"] ?? 0;
        const totalHttpRequests = Object.values(counts).reduce((sum, n) => sum + n, 0);

        client.dispose();
        existingClient?.dispose();
        host.dispose();

        return { latencyMs, clientPolls, wastedT0ClientPoll, totalHttpRequests };
      };

      const sampleCount = 10;
      const summarize = (latencies: number[]) => ({
        avg: latencies.reduce((a, b) => a + b, 0) / latencies.length,
        max: Math.max(...latencies),
      });

      // Measure BEFORE (legacy timings: 120ms probe, 3,000ms empty-lobby poll, 750ms handshake poll)
      const beforeFirstLatencies: number[] = [];
      for (let i = 0; i < sampleCount; i += 1) {
        const res = await runJoinTrial({
          roomCode: `BF10${i}`,
          phaseOffsetMs: Math.floor((i * DEFAULT_RELAY_IDLE_POLL_INTERVAL_MS) / sampleCount),
          withExistingPlayer: false,
          legacyTimings: true,
        });
        beforeFirstLatencies.push(res.latencyMs);
      }

      // Measure BEFORE for subsequent-player remote join (legacy timings: 120ms probe, 750ms host poll, 750ms client poll)
      const beforeSubsequentLatencies: number[] = [];
      for (let i = 0; i < sampleCount; i += 1) {
        const res = await runJoinTrial({
          roomCode: `BF20${i}`,
          phaseOffsetMs: Math.floor((i * DEFAULT_RELAY_POLL_INTERVAL_MS) / sampleCount),
          withExistingPlayer: true,
          legacyTimings: true,
        });
        beforeSubsequentLatencies.push(res.latencyMs);
      }

      // Measure AFTER (production defaults: 30ms probe, 500ms lobby poll, 200ms immediate=false poll)
      const afterFirstLatencies: number[] = [];
      const afterFirstClientPolls: number[] = [];
      for (let i = 0; i < sampleCount; i += 1) {
        const res = await runJoinTrial({
          roomCode: `AF10${i}`,
          phaseOffsetMs: Math.floor((i * DEFAULT_RELAY_LOBBY_POLL_INTERVAL_MS) / sampleCount),
          withExistingPlayer: false,
          legacyTimings: false,
        });
        afterFirstLatencies.push(res.latencyMs);
        afterFirstClientPolls.push(res.clientPolls);
        expect(res.wastedT0ClientPoll).toBe(false);
        expect(res.totalHttpRequests).toBeGreaterThanOrEqual(4);
      }

      // Measure AFTER for subsequent-player remote join
      const afterSubsequentLatencies: number[] = [];
      const afterSubsequentClientPolls: number[] = [];
      for (let i = 0; i < sampleCount; i += 1) {
        const res = await runJoinTrial({
          roomCode: `AF20${i}`,
          phaseOffsetMs: Math.floor((i * DEFAULT_RELAY_LOBBY_POLL_INTERVAL_MS) / sampleCount),
          withExistingPlayer: true,
          legacyTimings: false,
        });
        afterSubsequentLatencies.push(res.latencyMs);
        afterSubsequentClientPolls.push(res.clientPolls);
        expect(res.wastedT0ClientPoll).toBe(false);
      }

      const beforeFirst = summarize(beforeFirstLatencies);
      const beforeSubsequent = summarize(beforeSubsequentLatencies);
      const afterFirst = summarize(afterFirstLatencies);
      const afterSubsequent = summarize(afterSubsequentLatencies);

      // Before baseline confirms the ~2.1s first-player and ~1.0s subsequent-player waterfalls
      expect(beforeFirst.avg).toBeGreaterThan(1_800);
      expect(beforeFirst.max).toBeGreaterThan(3_000);
      expect(beforeSubsequent.avg).toBeGreaterThan(850);

      // After optimization meets every target metric
      expect(afterFirst.avg).toBeLessThan(650);
      expect(afterFirst.max).toBeLessThan(1_000);
      expect(afterSubsequent.avg).toBeLessThan(600);
      expect(afterSubsequent.max).toBeLessThan(950);
      expect(afterFirst.avg).toBeLessThan(beforeFirst.avg / 3);
      expect(afterSubsequent.avg).toBeLessThan(beforeSubsequent.avg);
      expect(Math.max(...afterFirstClientPolls)).toBeLessThanOrEqual(5);
      expect(Math.max(...afterSubsequentClientPolls)).toBeLessThanOrEqual(5);
    });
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

      expect(await host.transferHost?.("p_alice")).toBe(false);
      expect(hostEvents).toContainEqual(
        expect.objectContaining({
          kind: "host_failover",
          action: "host_transfer",
          ok: false,
          httpStatus: 503,
        }),
      );

      transferMode = "null";
      expect(await host.transferHost?.("p_alice")).toBe(false);
      expect(hostEvents).toContainEqual(
        expect.objectContaining({
          kind: "host_failover",
          action: "host_transfer",
          ok: false,
          errorCode: "NETWORK_ERROR",
        }),
      );

      transferMode = "bad_json";
      expect(await host.transferHost?.("p_alice")).toBe(false);
      expect(hostEvents).toContainEqual(
        expect.objectContaining({
          kind: "host_failover",
          action: "host_transfer",
          ok: false,
          errorCode: "INVALID_JSON",
        }),
      );

      transferMode = "ok";
      expect(await host.transferHost?.("p_alice")).toBe(true);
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

  describe("Container restart recovery: host auto-rehydration, client grace retries, and terminal 410 ROOM_CLOSED", () => {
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
          return new Response(
            JSON.stringify({ ok: false, error: "HOST_SUPERSEDED", hostEpoch: 2 }),
            { status: 403 },
          );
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
              controller.enqueue(
                encoder.encode('event: room_closed\ndata: {"reason":"closed"}\n\n'),
              );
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

  describe("Normalized relay errorCode parsing and bridged transport diagnostics", () => {
    afterEach(() => {
      __resetDiagnosticsForTests();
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
      expect(transfer1).toBe(false);
      hostActionModes["host_transfer"] = "non_json";
      const transfer2 = await host.transferHost?.("p_h1");
      expect(transfer2).toBe(false);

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
      expect(transferred).toBe(false);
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
});
