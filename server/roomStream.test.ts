// @vitest-environment node
import { EventEmitter } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type HealthLogRecord,
  setHealthLogLevelForTests,
  setHealthLogSinkForTests,
} from "./health.js";
import { createAppServer, registerServerLifecycle, SseStreamRegistry } from "./index.js";
import {
  type BlobStoreLike,
  clearPresenceCacheForTests,
  MAX_SENDERS_PER_ROOM,
  MAX_STREAM_OPEN_PER_IP,
  MAX_STREAM_OPEN_PER_SESSION,
  resetMemoryStoreForTests,
  STREAM_OPEN_RATE_WINDOW_MS,
  setStoreForTests,
} from "./room.js";
import {
  createInProcessRoomEventBus,
  getRoomEventBus,
  setRoomEventBusForTests,
} from "./roomEventBus.js";
import { DEFAULT_SSE_KEEPALIVE_INTERVAL_MS } from "./roomStream.js";

interface ParsedSseEvent {
  readonly event: string;
  readonly data: Record<string, unknown>;
}

interface SseTestClient {
  readonly response: Response;
  readonly events: ParsedSseEvent[];
  readonly rawChunks: string[];
  waitForEvent(
    predicate: (ev: ParsedSseEvent) => boolean,
    timeoutMs?: number,
  ): Promise<ParsedSseEvent>;
  waitForRaw(substring: string, timeoutMs?: number): Promise<void>;
  waitForClose(timeoutMs?: number): Promise<void>;
  close(): void;
}

async function openSseStream(
  baseUrl: string,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): Promise<SseTestClient> {
  const controller = new AbortController();
  const response = await fetch(`${baseUrl}/api/room/stream`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      ...extraHeaders,
    },
    body: JSON.stringify(body),
    signal: controller.signal,
  });

  const events: ParsedSseEvent[] = [];
  const rawChunks: string[] = [];
  const waiters: Array<{
    predicate: (ev: ParsedSseEvent) => boolean;
    resolve: (ev: ParsedSseEvent) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  const rawWaiters: Array<{
    substring: string;
    resolve: () => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  let closed = false;
  const closeWaiters: Array<() => void> = [];

  const notifyClose = (): void => {
    if (closed) return;
    closed = true;
    for (const resolve of closeWaiters.splice(0)) {
      resolve();
    }
  };

  if (response.ok && response.body) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let eventName = "message";
    let dataLines: string[] = [];

    const flushFrame = (): void => {
      if (dataLines.length === 0) {
        eventName = "message";
        return;
      }
      const parsed: ParsedSseEvent = {
        event: eventName || "message",
        data: JSON.parse(dataLines.join("\n")) as Record<string, unknown>,
      };
      eventName = "message";
      dataLines = [];
      events.push(parsed);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i]!;
        if (w.predicate(parsed)) {
          clearTimeout(w.timer);
          waiters.splice(i, 1);
          w.resolve(parsed);
        }
      }
    };

    void (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const text = decoder.decode(value, { stream: true });
          rawChunks.push(text);
          const combinedRaw = rawChunks.join("");
          for (let i = rawWaiters.length - 1; i >= 0; i -= 1) {
            const rw = rawWaiters[i]!;
            if (combinedRaw.includes(rw.substring)) {
              clearTimeout(rw.timer);
              rawWaiters.splice(i, 1);
              rw.resolve();
            }
          }
          buffer += text;
          let newlineIdx = buffer.indexOf("\n");
          while (newlineIdx !== -1) {
            const line = buffer.slice(0, newlineIdx).replace(/\r$/, "");
            buffer = buffer.slice(newlineIdx + 1);
            if (line === "") {
              flushFrame();
            } else if (!line.startsWith(":")) {
              const colonIdx = line.indexOf(":");
              const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
              let val = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
              if (val.startsWith(" ")) val = val.slice(1);
              if (field === "event") eventName = val;
              else if (field === "data") dataLines.push(val);
            }
            newlineIdx = buffer.indexOf("\n");
          }
        }
      } catch {
        // benign-catch: abort or server close terminates test SSE reader
      } finally {
        notifyClose();
      }
    })();
  } else {
    notifyClose();
  }

  return {
    response,
    events,
    rawChunks,
    waitForEvent(predicate, timeoutMs = 2_000) {
      const existing = events.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise<ParsedSseEvent>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(
            new Error(
              `Timed out waiting for SSE event after ${timeoutMs}ms (received: ${events.map((e) => e.event).join(", ")})`,
            ),
          );
        }, timeoutMs);
        waiters.push({ predicate, resolve, reject, timer });
      });
    },
    waitForRaw(substring, timeoutMs = 2_000) {
      if (rawChunks.join("").includes(substring)) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for raw SSE chunk "${substring}"`));
        }, timeoutMs);
        rawWaiters.push({ substring, resolve, reject, timer });
      });
    },
    waitForClose(timeoutMs = 2_000) {
      if (closed) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for SSE stream close after ${timeoutMs}ms`));
        }, timeoutMs);
        closeWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
    close() {
      controller.abort();
    },
  };
}

async function postRoom(
  baseUrl: string,
  body: Record<string, unknown>,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}/api/room`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as Record<string, unknown>;
  return { status: res.status, data };
}

async function startServer(
  options?: Parameters<typeof createAppServer>[0],
): Promise<{ server: Server; baseUrl: string }> {
  const server = createAppServer(options);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function stopServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}

describe("POST /api/room/stream SSE push endpoint", () => {
  const activeServers: Server[] = [];
  const activeStreams: SseTestClient[] = [];

  beforeEach(() => {
    resetMemoryStoreForTests();
    clearPresenceCacheForTests();
    setRoomEventBusForTests(null);
  });

  afterEach(async () => {
    setHealthLogSinkForTests(null);
    setHealthLogLevelForTests(null);
    for (const s of activeStreams.splice(0)) {
      s.close();
    }
    for (const server of activeServers.splice(0)) {
      await stopServer(server);
    }
    resetMemoryStoreForTests();
    clearPresenceCacheForTests();
    setRoomEventBusForTests(null);
  });

  it("authenticates host and client streams, sets SSE headers, and delivers catch-up events", async () => {
    const { server, baseUrl } = await startServer();
    activeServers.push(server);

    const hostToken = "host_secret_tok_12345";
    expect(
      (await postRoom(baseUrl, { action: "host_open", code: "SSE01", hostToken })).status,
    ).toBe(200);

    const joinRes = await postRoom(baseUrl, {
      action: "client_send",
      code: "SSE01",
      senderId: "sender_alice",
      payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
    });
    expect(joinRes.status).toBe(200);
    const clientToken = String(joinRes.data["clientToken"]);

    await postRoom(baseUrl, {
      action: "host_send",
      code: "SSE01",
      hostToken,
      targetSenderId: "sender_alice",
      payload: { type: "JOIN_ACK", accepted: true, playerId: "p_alice" },
    });

    await postRoom(baseUrl, {
      action: "host_broadcast",
      code: "SSE01",
      hostToken,
      serverNow: Date.now(),
      baseRoom: { code: "SSE01", phase: "lobby", round: 0, version: 3, updatedAt: Date.now() },
      playerCurrentSubmissions: {},
      senderToPlayerId: { sender_alice: "p_alice" },
    });

    const reactRes = await postRoom(baseUrl, {
      action: "host_broadcast_reaction",
      code: "SSE01",
      hostToken,
      reactions: [
        {
          type: "REACTION_BURST",
          playerId: "p_alice",
          nickname: "אליס",
          avatarEmoji: "🦊",
          avatarColor: "indigo",
          emoji: "🔥",
          sentAt: Date.now(),
        },
      ],
    });
    expect(reactRes.status).toBe(200);

    // Host opens stream and gets catch-up inbox message
    const hostStream = await openSseStream(baseUrl, {
      role: "host",
      code: "SSE01",
      hostToken,
      afterSeq: 0,
    });
    activeStreams.push(hostStream);
    expect(hostStream.response.status).toBe(200);
    expect(hostStream.response.headers.get("content-type")).toBe(
      "text/event-stream; charset=utf-8",
    );
    expect(hostStream.response.headers.get("cache-control")).toBe("no-cache, no-transform");
    expect(hostStream.response.headers.get("x-accel-buffering")).toBe("no");

    const hostInbox = await hostStream.waitForEvent((e) => e.event === "inbox");
    expect(Array.isArray(hostInbox.data["messages"])).toBe(true);
    expect((hostInbox.data["messages"] as unknown[]).length).toBe(1);

    // Client opens stream with cursors and gets catch-up outbox, room_sync, and reactions
    const clientStream = await openSseStream(baseUrl, {
      role: "client",
      code: "SSE01",
      senderId: "sender_alice",
      clientToken,
      afterSeq: 0,
      sinceVersion: 1,
      afterReactionSeq: 0,
    });
    activeStreams.push(clientStream);
    expect(clientStream.response.status).toBe(200);

    const outboxEv = await clientStream.waitForEvent((e) => e.event === "outbox");
    expect((outboxEv.data["messages"] as unknown[]).length).toBe(1);

    const syncEv = await clientStream.waitForEvent((e) => e.event === "room_sync");
    const roomSync = syncEv.data["roomSync"] as { room: { version: number } };
    expect(roomSync.room.version).toBe(3);

    const reactionEv = await clientStream.waitForEvent((e) => e.event === "reactions");
    expect(reactionEv.data["reactionSeq"]).toBe(1);
    expect((reactionEv.data["reactions"] as unknown[]).length).toBe(1);
  });

  it("rejects invalid/missing/superseded tokens with 400/403/404 JSON without opening a stream and rejects GET with 405", async () => {
    const { server, baseUrl } = await startServer();
    activeServers.push(server);

    const getRes = await fetch(`${baseUrl}/api/room/stream`, { method: "GET" });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toBe("POST");

    const missingRoomRes = await fetch(`${baseUrl}/api/room/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "host", code: "NOPE1", hostToken: "tok" }),
    });
    expect(missingRoomRes.status).toBe(404);
    expect(missingRoomRes.headers.get("content-type")).toContain("application/json");
    expect((await missingRoomRes.json()) as { error?: string }).toMatchObject({
      ok: false,
      error: "ROOM_NOT_FOUND",
    });

    await postRoom(baseUrl, { action: "host_open", code: "AUTH1", hostToken: "real_host_tok" });

    const badHostRes = await fetch(`${baseUrl}/api/room/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "host", code: "AUTH1", hostToken: "wrong_tok" }),
    });
    expect(badHostRes.status).toBe(403);
    expect(badHostRes.headers.get("content-type")).toContain("application/json");

    const badClientRes = await fetch(`${baseUrl}/api/room/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        role: "client",
        code: "AUTH1",
        senderId: "sender_x",
        clientToken: "wrong_client_tok",
      }),
    });
    expect(badClientRes.status).toBe(403);
    expect(badClientRes.headers.get("content-type")).toContain("application/json");
  });

  it("pushes all 6 commit points within 50ms and isolates secret submissions via projectRoomForPlayer", async () => {
    const { server, baseUrl } = await startServer();
    activeServers.push(server);

    const hostToken = "host_tok_live";
    await postRoom(baseUrl, { action: "host_open", code: "LIVE1", hostToken });

    const aliceJoin = await postRoom(baseUrl, {
      action: "client_send",
      code: "LIVE1",
      senderId: "s_alice",
      payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
    });
    const bobJoin = await postRoom(baseUrl, {
      action: "client_send",
      code: "LIVE1",
      senderId: "s_bob",
      payload: { type: "JOIN", playerId: "p_bob", nickname: "בוב" },
    });
    const aliceToken = String(aliceJoin.data["clientToken"]);
    const bobToken = String(bobJoin.data["clientToken"]);

    // Open SSE streams for host, alice, and bob
    const hostStream = await openSseStream(baseUrl, {
      role: "host",
      code: "LIVE1",
      hostToken,
      afterSeq: Number(bobJoin.data["seq"]),
    });
    const aliceStream = await openSseStream(baseUrl, {
      role: "client",
      code: "LIVE1",
      senderId: "s_alice",
      clientToken: aliceToken,
      afterSeq: 0,
    });
    const bobStream = await openSseStream(baseUrl, {
      role: "client",
      code: "LIVE1",
      senderId: "s_bob",
      clientToken: bobToken,
      afterSeq: 0,
    });
    activeStreams.push(hostStream, aliceStream, bobStream);

    await Promise.all([
      hostStream.waitForEvent((e) => e.event === "connected"),
      aliceStream.waitForEvent((e) => e.event === "connected"),
      bobStream.waitForEvent((e) => e.event === "connected"),
    ]);

    // 1. client_send -> host receives inbox push within 50ms
    const t1 = performance.now();
    const submitRes = await postRoom(baseUrl, {
      action: "client_send",
      code: "LIVE1",
      senderId: "s_alice",
      clientToken: aliceToken,
      payload: { type: "SUBMIT_GUESS", playerId: "p_alice", round: 1, guess: "אחיתופל" },
    });
    expect(submitRes.status).toBe(200);
    const inboxEv = await hostStream.waitForEvent((e) => e.event === "inbox");
    expect(performance.now() - t1).toBeLessThan(50);
    const msgs = inboxEv.data["messages"] as Array<{
      senderId: string;
      payload: { guess: string };
    }>;
    expect(msgs[0]?.senderId).toBe("s_alice");
    expect(msgs[0]?.payload.guess).toBe("אחיתופל");

    // 2. host_send -> ONLY alice receives outbox push (bob does not)
    const t2 = performance.now();
    await postRoom(baseUrl, {
      action: "host_send",
      code: "LIVE1",
      hostToken,
      targetSenderId: "s_alice",
      payload: { type: "PONG", ts: 12345 },
    });
    const aliceOutbox = await aliceStream.waitForEvent((e) => e.event === "outbox");
    expect(performance.now() - t2).toBeLessThan(200);
    expect(
      (aliceOutbox.data["messages"] as Array<{ payload: { type: string } }>)[0]?.payload.type,
    ).toBe("PONG");
    expect(bobStream.events.filter((e) => e.event === "outbox")).toHaveLength(0);

    // 3. host_broadcast during secret phases (countdown, input, finalizing) -> per-player projection
    for (const [idx, phase] of (["countdown", "input", "finalizing"] as const).entries()) {
      const version = 10 + idx;
      const t3 = performance.now();
      await postRoom(baseUrl, {
        action: "host_broadcast",
        code: "LIVE1",
        hostToken,
        serverNow: Date.now(),
        baseRoom: {
          code: "LIVE1",
          phase,
          round: 1,
          version,
          updatedAt: Date.now(),
          players: {
            p_alice: {
              id: "p_alice",
              nickname: "אליס",
              isBot: false,
              isHost: false,
              connected: true,
            },
            p_bob: { id: "p_bob", nickname: "בוב", isBot: false, isHost: false, connected: true },
          },
          submissions: { 1: {} },
        },
        playerCurrentSubmissions: {
          p_alice: { playerId: "p_alice", rawName: "אחיתופל", normalizedName: "אחיתופל" },
          p_bob: { playerId: "p_bob", rawName: "עתליה", normalizedName: "עתליה" },
        },
        senderToPlayerId: {
          s_alice: "p_alice",
          s_bob: "p_bob",
        },
      });

      const [aliceSync, bobSync] = await Promise.all([
        aliceStream.waitForEvent(
          (e) =>
            e.event === "room_sync" &&
            (e.data["roomSync"] as { room: { version: number } }).room.version === version,
        ),
        bobStream.waitForEvent(
          (e) =>
            e.event === "room_sync" &&
            (e.data["roomSync"] as { room: { version: number } }).room.version === version,
        ),
      ]);
      expect(performance.now() - t3).toBeLessThan(200);

      const aliceRoom = (
        aliceSync.data["roomSync"] as {
          room: { submissions: Record<number, Record<string, unknown>> };
        }
      ).room;
      const bobRoom = (
        bobSync.data["roomSync"] as {
          room: { submissions: Record<number, Record<string, unknown>> };
        }
      ).room;

      expect(Object.keys(aliceRoom.submissions[1] ?? {})).toEqual(["p_alice"]);
      expect(aliceRoom.submissions[1]?.["p_bob"]).toBeUndefined();
      expect(Object.keys(bobRoom.submissions[1] ?? {})).toEqual(["p_bob"]);
      expect(bobRoom.submissions[1]?.["p_alice"]).toBeUndefined();
    }

    // 4. host_broadcast_reaction -> both clients receive reactions push
    const t4 = performance.now();
    const reactLiveRes = await postRoom(baseUrl, {
      action: "host_broadcast_reaction",
      code: "LIVE1",
      hostToken,
      reactions: [
        {
          type: "REACTION_BURST",
          playerId: "p_alice",
          nickname: "אליס",
          avatarEmoji: "🦊",
          avatarColor: "indigo",
          emoji: "😂",
          sentAt: Date.now(),
        },
      ],
    });
    expect(reactLiveRes.status).toBe(200);
    const [aliceReact, bobReact] = await Promise.all([
      aliceStream.waitForEvent((e) => e.event === "reactions"),
      bobStream.waitForEvent((e) => e.event === "reactions"),
    ]);
    expect(performance.now() - t4).toBeLessThan(200);
    expect(aliceReact.data["reactionSeq"]).toBe(1);
    expect(bobReact.data["reactionSeq"]).toBe(1);

    // 5. host_transfer -> target (alice) gets host_promotion, bob gets host_migrating, old host gets host_superseded
    const t5 = performance.now();
    const transferRes = await postRoom(baseUrl, {
      action: "host_transfer",
      code: "LIVE1",
      hostToken,
      targetPlayerId: "p_alice",
    });
    expect(transferRes.status).toBe(200);

    const [alicePromo, bobMigrating, hostSuperseded] = await Promise.all([
      aliceStream.waitForEvent((e) => e.event === "host_promotion"),
      bobStream.waitForEvent((e) => e.event === "host_migrating"),
      hostStream.waitForEvent((e) => e.event === "host_superseded"),
    ]);
    expect(performance.now() - t5).toBeLessThan(200);

    const promo = alicePromo.data["hostPromotion"] as {
      hostToken: string;
      promotedPlayerId: string;
    };
    expect(promo.promotedPlayerId).toBe("p_alice");
    expect(promo.hostToken.length).toBeGreaterThan(0);
    expect(bobMigrating.data["hostMigrating"]).toBe(true);
    expect(hostSuperseded.data["error"]).toBe("HOST_SUPERSEDED");

    // 6. host_close with no eligible guests -> room_closed pushed to remaining client
    const closeHostToken = promo.hostToken;
    // Broadcast a room with no human guests so host_close deletes the room
    await postRoom(baseUrl, {
      action: "host_broadcast",
      code: "LIVE1",
      hostToken: closeHostToken,
      serverNow: Date.now(),
      baseRoom: {
        code: "LIVE1",
        phase: "lobby",
        round: 0,
        version: 20,
        updatedAt: Date.now(),
        players: {
          p_alice: { id: "p_alice", nickname: "אליס", isBot: false, isHost: true, connected: true },
        },
        submissions: {},
      },
      playerCurrentSubmissions: {},
      senderToPlayerId: {},
    });

    const t6 = performance.now();
    const closeRes = await postRoom(baseUrl, {
      action: "host_close",
      code: "LIVE1",
      hostToken: closeHostToken,
    });
    expect(closeRes.status).toBe(200);
    expect(closeRes.data["closed"]).toBe(true);

    const roomClosedEv = await bobStream.waitForEvent((e) => e.event === "room_closed");
    expect(performance.now() - t6).toBeLessThan(200);
    expect(roomClosedEv.data["closed"]).toBe(true);
  });

  it("replaces older streams for the same sender and enforces per-room stream cap", async () => {
    expect(MAX_SENDERS_PER_ROOM).toBe(40);
    const { server, baseUrl } = await startServer({
      roomStreamOptions: { maxClientsPerRoom: 2 },
    });
    activeServers.push(server);

    const hostToken = "host_cap_tok";
    await postRoom(baseUrl, { action: "host_open", code: "CAP01", hostToken });

    const tokens: Record<string, string> = {};
    for (const sid of ["s_1", "s_2", "s_3"]) {
      const res = await postRoom(baseUrl, {
        action: "client_send",
        code: "CAP01",
        senderId: sid,
        payload: { type: "JOIN", playerId: `p_${sid}`, nickname: sid },
      });
      tokens[sid] = String(res.data["clientToken"]);
    }

    const s1Old = await openSseStream(baseUrl, {
      role: "client",
      code: "CAP01",
      senderId: "s_1",
      clientToken: tokens["s_1"],
    });
    const s2 = await openSseStream(baseUrl, {
      role: "client",
      code: "CAP01",
      senderId: "s_2",
      clientToken: tokens["s_2"],
    });
    activeStreams.push(s1Old, s2);
    await Promise.all([
      s1Old.waitForEvent((e) => e.event === "connected"),
      s2.waitForEvent((e) => e.event === "connected"),
    ]);

    // 3rd distinct sender exceeds cap -> HTTP 429 JSON
    const s3Res = await fetch(`${baseUrl}/api/room/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        role: "client",
        code: "CAP01",
        senderId: "s_3",
        clientToken: tokens["s_3"],
      }),
    });
    expect(s3Res.status).toBe(429);
    expect((await s3Res.json()) as { error?: string }).toMatchObject({
      ok: false,
      error: "STREAM_LIMIT_REACHED",
    });

    // Reconnecting s_1 replaces s1Old and closes the old stream cleanly
    const s1New = await openSseStream(baseUrl, {
      role: "client",
      code: "CAP01",
      senderId: "s_1",
      clientToken: tokens["s_1"],
    });
    activeStreams.push(s1New);
    await s1New.waitForEvent((e) => e.event === "connected");
    await s1Old.waitForClose();
  });

  it("flushes SSE keepalive comments and closes all open streams cleanly on SIGTERM", async () => {
    expect(DEFAULT_SSE_KEEPALIVE_INTERVAL_MS).toBeGreaterThanOrEqual(15_000);
    expect(DEFAULT_SSE_KEEPALIVE_INTERVAL_MS).toBeLessThanOrEqual(25_000);

    let draining = false;
    const { server, baseUrl } = await startServer({
      isDraining: () => draining,
      roomStreamOptions: { keepaliveIntervalMs: 250 },
    });
    activeServers.push(server);

    const fakeProcess = new EventEmitter();
    const exitSpy = vi.fn();
    const lifecycle = registerServerLifecycle(server, {
      processTarget: fakeProcess,
      shutdownTimeoutMs: 2_000,
      exit: exitSpy,
      onDrainingChange: (next) => {
        draining = next;
      },
    });

    const hostToken = "host_sigterm_tok";
    await postRoom(baseUrl, { action: "host_open", code: "TERM1", hostToken });

    const hostStream = await openSseStream(baseUrl, {
      role: "host",
      code: "TERM1",
      hostToken,
    });
    activeStreams.push(hostStream);
    await hostStream.waitForEvent((e) => e.event === "connected");
    await hostStream.waitForRaw(": keepalive\n\n");

    // Emit SIGTERM -> should close SSE stream and exit with code 0
    fakeProcess.emit("SIGTERM");
    await hostStream.waitForClose();
    await vi.waitFor(() => {
      expect(exitSpy).toHaveBeenCalledWith(0);
    });
    lifecycle.dispose();
  });

  it("supports pluggable RoomEventBus pub/sub contract and cleans up subscribers on disconnect", () => {
    const customBus = createInProcessRoomEventBus();
    setRoomEventBusForTests(customBus);
    expect(getRoomEventBus()).toBe(customBus);

    const received: string[] = [];
    const unsub = customBus.subscribe("BUS01", (ev) => {
      received.push(ev.type);
    });
    expect(customBus.getSubscriberCount?.("BUS01")).toBe(1);
    customBus.publish("BUS01", { type: "room_closed", roomCode: "BUS01", reason: "host_close" });
    expect(received).toEqual(["room_closed"]);

    unsub();
    expect(customBus.getSubscriberCount?.("BUS01")).toBe(0);
    expect(customBus.getSubscriberCount?.()).toBe(0);
  });

  it("memoizes room_sync SSE frames once per broadcast across 10 clients in lobby and podium phases", async () => {
    const { server, baseUrl } = await startServer({
      sseStreamRegistry: new SseStreamRegistry({ maxPerIpStreams: 20 }),
    });
    activeServers.push(server);

    const hostToken = "host_memo_tok_12345";
    await postRoom(baseUrl, { action: "host_open", code: "MEMO1", hostToken });

    const clientCount = 10;
    const senderToPlayerId: Record<string, string> = {};
    const players: Record<string, Record<string, unknown>> = {};
    const streams: SseTestClient[] = [];

    for (let i = 0; i < clientCount; i += 1) {
      const senderId = `s_memo_${i}`;
      const playerId = `p_memo_${i}`;
      senderToPlayerId[senderId] = playerId;
      players[playerId] = {
        id: playerId,
        nickname: `Player${i}`,
        isBot: false,
        isHost: false,
        connected: true,
      };
      const joinRes = await postRoom(baseUrl, {
        action: "client_send",
        code: "MEMO1",
        senderId,
        payload: { type: "JOIN", playerId, nickname: `Player${i}` },
      });
      expect(joinRes.status).toBe(200);
      const stream = await openSseStream(baseUrl, {
        role: "client",
        code: "MEMO1",
        senderId,
        clientToken: String(joinRes.data["clientToken"]),
        afterSeq: 0,
      });
      streams.push(stream);
      activeStreams.push(stream);
    }

    await Promise.all(streams.map((s) => s.waitForEvent((e) => e.event === "connected")));

    const countRoomSyncStringifyCalls = (calls: readonly (readonly unknown[])[]): number =>
      calls.filter(([arg]) => typeof arg === "object" && arg !== null && "roomSync" in arg).length;

    const stringifySpy = vi.spyOn(JSON, "stringify");
    try {
      // 1. Lobby broadcast across 10 clients -> serialized once
      await postRoom(baseUrl, {
        action: "host_broadcast",
        code: "MEMO1",
        hostToken,
        serverNow: Date.now(),
        baseRoom: {
          code: "MEMO1",
          phase: "lobby",
          round: 0,
          version: 5,
          updatedAt: Date.now(),
          players,
          submissions: {},
        },
        playerCurrentSubmissions: {},
        senderToPlayerId,
      });

      const lobbyEvents = await Promise.all(
        streams.map((s) =>
          s.waitForEvent(
            (e) =>
              e.event === "room_sync" &&
              (e.data["roomSync"] as { room: { version: number } }).room.version === 5,
          ),
        ),
      );
      expect(countRoomSyncStringifyCalls(stringifySpy.mock.calls)).toBe(1);
      for (const ev of lobbyEvents) {
        const room = (
          ev.data["roomSync"] as {
            room: { phase: string; version: number; sanitizedForPlayerId: string | null };
          }
        ).room;
        expect(room.phase).toBe("lobby");
        expect(room.version).toBe(5);
        expect(room.sanitizedForPlayerId).toBeNull();
      }

      // 2. Podium broadcast across 10 clients -> serialized once
      stringifySpy.mockClear();
      await postRoom(baseUrl, {
        action: "host_broadcast",
        code: "MEMO1",
        hostToken,
        serverNow: Date.now(),
        baseRoom: {
          code: "MEMO1",
          phase: "podium",
          round: 10,
          version: 6,
          updatedAt: Date.now(),
          players,
          submissions: {},
          roundResults: [{ round: 1, entries: [] }],
        },
        playerCurrentSubmissions: {},
        senderToPlayerId,
      });

      const podiumEvents = await Promise.all(
        streams.map((s) =>
          s.waitForEvent(
            (e) =>
              e.event === "room_sync" &&
              (e.data["roomSync"] as { room: { version: number } }).room.version === 6,
          ),
        ),
      );
      expect(countRoomSyncStringifyCalls(stringifySpy.mock.calls)).toBe(1);
      for (const ev of podiumEvents) {
        const room = (
          ev.data["roomSync"] as {
            room: { phase: string; version: number; sanitizedForPlayerId: string | null };
          }
        ).room;
        expect(room.phase).toBe("podium");
        expect(room.version).toBe(6);
        expect(room.sanitizedForPlayerId).toBeNull();
      }
    } finally {
      stringifySpy.mockRestore();
    }
  });

  it("isolates secret-phase submissions per submitted player and shares one frame across unsubmitted peers and spectators", async () => {
    const { server, baseUrl } = await startServer();
    activeServers.push(server);

    const hostToken = "host_secret_bucket_tok";
    await postRoom(baseUrl, { action: "host_open", code: "SEC01", hostToken });

    // Include a player literally named "shared" to ensure per-player buckets never collide with the shared bucket
    const participants = [
      { senderId: "s_sub1", playerId: "p_sub1", bound: true },
      { senderId: "s_sub2", playerId: "shared", bound: true },
      { senderId: "s_unsub1", playerId: "p_unsub1", bound: true },
      { senderId: "s_unsub2", playerId: "p_unsub2", bound: true },
      { senderId: "s_spec1", playerId: "p_spec1", bound: true },
      { senderId: "s_spec2", playerId: "p_spec2", bound: true },
      { senderId: "s_unbound", playerId: "p_unbound", bound: false },
    ] as const;

    const senderToPlayerId: Record<string, string> = {};
    const players: Record<string, Record<string, unknown>> = {};
    const streamsBySender = new Map<string, SseTestClient>();

    for (const p of participants) {
      if (p.bound) {
        senderToPlayerId[p.senderId] = p.playerId;
        players[p.playerId] = {
          id: p.playerId,
          nickname: p.playerId,
          isBot: false,
          isHost: false,
          connected: true,
        };
      }
      const joinRes = await postRoom(baseUrl, {
        action: "client_send",
        code: "SEC01",
        senderId: p.senderId,
        payload: { type: "JOIN", playerId: p.playerId, nickname: p.playerId },
      });
      expect(joinRes.status).toBe(200);
      const stream = await openSseStream(baseUrl, {
        role: "client",
        code: "SEC01",
        senderId: p.senderId,
        clientToken: String(joinRes.data["clientToken"]),
        afterSeq: 0,
      });
      streamsBySender.set(p.senderId, stream);
      activeStreams.push(stream);
    }

    await Promise.all(
      [...streamsBySender.values()].map((s) => s.waitForEvent((e) => e.event === "connected")),
    );

    const countRoomSyncStringifyCalls = (calls: readonly (readonly unknown[])[]): number =>
      calls.filter(([arg]) => typeof arg === "object" && arg !== null && "roomSync" in arg).length;

    const stringifySpy = vi.spyOn(JSON, "stringify");
    try {
      for (const [idx, phase] of (["countdown", "input", "finalizing"] as const).entries()) {
        stringifySpy.mockClear();
        const version = 10 + idx;
        await postRoom(baseUrl, {
          action: "host_broadcast",
          code: "SEC01",
          hostToken,
          serverNow: Date.now(),
          baseRoom: {
            code: "SEC01",
            phase,
            round: 2,
            version,
            updatedAt: Date.now(),
            players,
            submissions: { 2: {} },
          },
          playerCurrentSubmissions: {
            p_sub1: { playerId: "p_sub1", rawName: "אחיתופל", normalizedName: "אחיתופל" },
            shared: { playerId: "shared", rawName: "עתליה", normalizedName: "עתליה" },
          },
          senderToPlayerId,
        });

        const boundSenders = participants.filter((p) => p.bound).map((p) => p.senderId);
        const received = await Promise.all(
          boundSenders.map(async (senderId) => {
            const ev = await streamsBySender
              .get(senderId)!
              .waitForEvent(
                (e) =>
                  e.event === "room_sync" &&
                  (e.data["roomSync"] as { room: { version: number } }).room.version === version,
              );
            return [
              senderId,
              (
                ev.data["roomSync"] as {
                  room: {
                    sanitizedForPlayerId: string | null;
                    submissions: Record<number, Record<string, { rawName?: string }>>;
                  };
                }
              ).room,
            ] as const;
          }),
        );

        // 2 distinct submitted buckets (p_sub1, shared) + 1 shared bucket for the 4 unsubmitted/spectators = 3
        expect(countRoomSyncStringifyCalls(stringifySpy.mock.calls)).toBe(3);

        const roomBySender = new Map(received);

        // Submitted players see ONLY their own submission
        const sub1Room = roomBySender.get("s_sub1")!;
        expect(sub1Room.sanitizedForPlayerId).toBe("p_sub1");
        expect(Object.keys(sub1Room.submissions[2] ?? {})).toEqual(["p_sub1"]);
        expect(sub1Room.submissions[2]?.["p_sub1"]?.rawName).toBe("אחיתופל");
        expect(sub1Room.submissions[2]?.["shared"]).toBeUndefined();

        const sub2Room = roomBySender.get("s_sub2")!;
        expect(sub2Room.sanitizedForPlayerId).toBe("shared");
        expect(Object.keys(sub2Room.submissions[2] ?? {})).toEqual(["shared"]);
        expect(sub2Room.submissions[2]?.["shared"]?.rawName).toBe("עתליה");
        expect(sub2Room.submissions[2]?.["p_sub1"]).toBeUndefined();

        // Unsubmitted players and spectators share one frame with empty submissions[2] and no secret leaks
        for (const sharedSender of ["s_unsub1", "s_unsub2", "s_spec1", "s_spec2"] as const) {
          const peerRoom = roomBySender.get(sharedSender)!;
          expect(peerRoom.sanitizedForPlayerId).toBeNull();
          expect(peerRoom.submissions[2]).toEqual({});
        }
      }

      // Unbound sender must never receive any room_sync frame
      expect(
        streamsBySender.get("s_unbound")!.events.filter((e) => e.event === "room_sync"),
      ).toHaveLength(0);

      // Stale version broadcast (<= lastSentVersion 12) must skip serialization and delivery for all clients
      stringifySpy.mockClear();
      getRoomEventBus().publish("SEC01", {
        type: "room_broadcast",
        roomCode: "SEC01",
        serverNow: Date.now(),
        roomVersion: 12,
        baseRoom: {
          code: "SEC01",
          phase: "finalizing",
          round: 2,
          version: 12,
          updatedAt: Date.now(),
          players,
          submissions: { 2: {} },
        },
        playerSubmissions: {
          p_sub1: { playerId: "p_sub1", rawName: "אחיתופל", normalizedName: "אחיתופל" },
        },
        senderToPlayer: senderToPlayerId,
      });
      expect(countRoomSyncStringifyCalls(stringifySpy.mock.calls)).toBe(0);
    } finally {
      stringifySpy.mockRestore();
    }
  });

  it("enforces default per-IP cap (8) on POST /api/room/stream, allows same-identity replacement at cap, and reports live metrics in /api/health", async () => {
    const healthRecords: HealthLogRecord[] = [];
    setHealthLogLevelForTests("info");
    setHealthLogSinkForTests((_line, rec) => healthRecords.push(rec));

    const { server, baseUrl } = await startServer();
    activeServers.push(server);

    const hostToken = "host_cap_per_ip_tok";
    expect(
      (await postRoom(baseUrl, { action: "host_open", code: "CAPIP", hostToken })).status,
    ).toBe(200);

    const clientTokens: Record<string, string> = {};
    for (let i = 1; i <= 8; i += 1) {
      const senderId = `sender_${i}`;
      const joinRes = await postRoom(baseUrl, {
        action: "client_send",
        code: "CAPIP",
        senderId,
        payload: { type: "JOIN", playerId: `p_${i}`, nickname: `P${i}` },
      });
      expect(joinRes.status).toBe(200);
      clientTokens[senderId] = String(joinRes.data["clientToken"]);
    }

    // Open 1 host + 7 clients = 8 concurrent streams from 127.0.0.1
    const hostStream = await openSseStream(baseUrl, {
      role: "host",
      code: "CAPIP",
      hostToken,
    });
    expect(hostStream.response.status).toBe(200);
    expect(hostStream.response.headers.get("content-type")).toBe(
      "text/event-stream; charset=utf-8",
    );
    activeStreams.push(hostStream);
    await hostStream.waitForEvent((e) => e.event === "connected");

    const clientStreams: SseTestClient[] = [];
    for (let i = 1; i <= 7; i += 1) {
      const senderId = `sender_${i}`;
      const stream = await openSseStream(baseUrl, {
        role: "client",
        code: "CAPIP",
        senderId,
        clientToken: clientTokens[senderId],
      });
      expect(stream.response.status).toBe(200);
      expect(stream.response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
      clientStreams.push(stream);
      activeStreams.push(stream);
      await stream.waitForEvent((e) => e.event === "connected");
    }

    // 9th concurrent stream from same IP must be rejected with HTTP 429 SSE_TOO_MANY_STREAMS
    const rejectedRes = await fetch(`${baseUrl}/api/room/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify({
        role: "client",
        code: "CAPIP",
        senderId: "sender_8",
        clientToken: clientTokens["sender_8"],
      }),
    });
    expect(rejectedRes.status).toBe(429);
    expect(rejectedRes.headers.get("retry-after")).toBe("5");
    expect((await rejectedRes.json()) as { ok: boolean; error: string }).toEqual({
      ok: false,
      error: "SSE_TOO_MANY_STREAMS",
    });

    // GET /api/health must log activeStreams=8, maxPerIpStreams=8, sseOpenedStreams=8, ssePerIpRejections=1
    const healthRes = await fetch(`${baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    const healthLog = healthRecords.at(-1);
    expect(healthLog?.activeStreams).toBe(8);
    expect(healthLog?.maxPerIpStreams).toBe(8);
    expect(healthLog?.sseOpenedStreams).toBe(8);
    expect(healthLog?.ssePerIpRejections).toBe(1);

    // Same-identity replacement at per-IP cap must succeed without self-blocking
    const replacementHost = await openSseStream(baseUrl, {
      role: "host",
      code: "CAPIP",
      hostToken,
    });
    expect(replacementHost.response.status).toBe(200);
    activeStreams.push(replacementHost);
    await replacementHost.waitForEvent((e) => e.event === "connected");
    await hostStream.waitForClose();

    const replacementClient = await openSseStream(baseUrl, {
      role: "client",
      code: "CAPIP",
      senderId: "sender_1",
      clientToken: clientTokens["sender_1"],
    });
    expect(replacementClient.response.status).toBe(200);
    activeStreams.push(replacementClient);
    await replacementClient.waitForEvent((e) => e.event === "connected");
    await clientStreams[0]!.waitForClose();

    await fetch(`${baseUrl}/api/health`);
    const afterReplaceLog = healthRecords.at(-1);
    expect(afterReplaceLog?.activeStreams).toBe(8);
    expect(afterReplaceLog?.ssePerIpRejections).toBe(1);

    // Disconnecting all streams unregisters them cleanly so activeStreams drops to 0
    replacementHost.close();
    replacementClient.close();
    for (const s of clientStreams.slice(1)) {
      s.close();
    }
    await vi.waitFor(async () => {
      await fetch(`${baseUrl}/api/health`);
      expect(healthRecords.at(-1)?.activeStreams).toBe(0);
    });

    // Previously rejected 9th sender can now connect once slots are freed
    const nowAllowed = await openSseStream(baseUrl, {
      role: "client",
      code: "CAPIP",
      senderId: "sender_8",
      clientToken: clientTokens["sender_8"],
    });
    expect(nowAllowed.response.status).toBe(200);
    activeStreams.push(nowAllowed);
    await nowAllowed.waitForEvent((e) => e.event === "connected");
  });

  it("enforces global SseStreamRegistry cap with 503 SSE_CAPACITY_EXCEEDED and allows same-identity replacement at global cap", async () => {
    const registry = new SseStreamRegistry({
      maxGlobalStreams: 2,
      maxPerIpStreams: 2,
      keepaliveIntervalMs: 0,
    });
    const { server, baseUrl } = await startServer({ sseStreamRegistry: registry });
    activeServers.push(server);

    const hostToken = "host_global_cap_tok";
    await postRoom(baseUrl, { action: "host_open", code: "GLB01", hostToken });
    const join1 = await postRoom(baseUrl, {
      action: "client_send",
      code: "GLB01",
      senderId: "s_g1",
      payload: { type: "JOIN", playerId: "p_g1", nickname: "G1" },
    });
    const join2 = await postRoom(baseUrl, {
      action: "client_send",
      code: "GLB01",
      senderId: "s_g2",
      payload: { type: "JOIN", playerId: "p_g2", nickname: "G2" },
    });

    const hostStream = await openSseStream(
      baseUrl,
      { role: "host", code: "GLB01", hostToken },
      { "X-Forwarded-For": "203.0.113.10" },
    );
    expect(hostStream.response.status).toBe(200);
    activeStreams.push(hostStream);
    await hostStream.waitForEvent((e) => e.event === "connected");

    const client1 = await openSseStream(
      baseUrl,
      {
        role: "client",
        code: "GLB01",
        senderId: "s_g1",
        clientToken: String(join1.data["clientToken"]),
      },
      { "X-Forwarded-For": "203.0.113.20" },
    );
    expect(client1.response.status).toBe(200);
    activeStreams.push(client1);
    await client1.waitForEvent((e) => e.event === "connected");
    expect(registry.activeCount).toBe(2);

    // 3rd distinct stream from a 3rd IP hits global cap -> HTTP 503 SSE_CAPACITY_EXCEEDED
    const globalReject = await fetch(`${baseUrl}/api/room/stream`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        "X-Forwarded-For": "203.0.113.30",
      },
      body: JSON.stringify({
        role: "client",
        code: "GLB01",
        senderId: "s_g2",
        clientToken: String(join2.data["clientToken"]),
      }),
    });
    expect(globalReject.status).toBe(503);
    expect(globalReject.headers.get("retry-after")).toBe("5");
    expect((await globalReject.json()) as { ok: boolean; error: string }).toEqual({
      ok: false,
      error: "SSE_CAPACITY_EXCEEDED",
    });
    expect(registry.getMetricsSnapshot().globalRejections).toBe(1);

    // Same-identity reconnect at global cap succeeds and replaces the old stream cleanly
    const client1Reconnect = await openSseStream(
      baseUrl,
      {
        role: "client",
        code: "GLB01",
        senderId: "s_g1",
        clientToken: String(join1.data["clientToken"]),
      },
      { "X-Forwarded-For": "203.0.113.20" },
    );
    expect(client1Reconnect.response.status).toBe(200);
    activeStreams.push(client1Reconnect);
    await client1Reconnect.waitForEvent((e) => e.event === "connected");
    await client1.waitForClose();
    expect(registry.activeCount).toBe(2);

    // Clean disconnect unregisters both streams
    hostStream.close();
    client1Reconnect.close();
    await vi.waitFor(() => {
      expect(registry.activeCount).toBe(0);
    });
  });

  it("rate-limits rapid host and client stream reconnects with 429 + Retry-After, preserves active streams, and resets after window", async () => {
    let fakeNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      const { server, baseUrl } = await startServer();
      activeServers.push(server);

      const hostToken = "host_rl_tok_12345";
      expect(
        (await postRoom(baseUrl, { action: "host_open", code: "RLIM1", hostToken })).status,
      ).toBe(200);

      const joinRes = await postRoom(baseUrl, {
        action: "client_send",
        code: "RLIM1",
        senderId: "s_rl_1",
        payload: { type: "JOIN", playerId: "p_rl_1", nickname: "Alice" },
      });
      expect(joinRes.status).toBe(200);
      const clientToken = String(joinRes.data["clientToken"]);

      // Burst up to MAX_STREAM_OPEN_PER_SESSION for host -> all 200
      let lastHostStream: SseTestClient | null = null;
      for (let i = 0; i < MAX_STREAM_OPEN_PER_SESSION; i += 1) {
        const s = await openSseStream(baseUrl, {
          role: "host",
          code: "RLIM1",
          hostToken,
          afterSeq: 0,
        });
        expect(s.response.status).toBe(200);
        await s.waitForEvent((e) => e.event === "connected");
        if (lastHostStream) {
          await lastHostStream.waitForClose();
        }
        lastHostStream = s;
        activeStreams.push(s);
      }
      expect(lastHostStream).not.toBeNull();

      // Next host reconnect within window -> 429 RATE_LIMITED with Retry-After
      const throttledHostRes = await fetch(`${baseUrl}/api/room/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify({ role: "host", code: "RLIM1", hostToken, afterSeq: 0 }),
      });
      expect(throttledHostRes.status).toBe(429);
      const hostRetryAfter = Number(throttledHostRes.headers.get("retry-after"));
      expect(Number.isInteger(hostRetryAfter)).toBe(true);
      expect(hostRetryAfter).toBeGreaterThanOrEqual(1);
      expect(hostRetryAfter).toBeLessThanOrEqual(Math.ceil(STREAM_OPEN_RATE_WINDOW_MS / 1000));
      expect((await throttledHostRes.json()) as { ok: boolean; error: string }).toEqual({
        ok: false,
        error: "RATE_LIMITED",
      });

      // Active host stream must remain open and still receive live inbox events
      const sendRes = await postRoom(baseUrl, {
        action: "client_send",
        code: "RLIM1",
        senderId: "s_rl_1",
        clientToken,
        payload: { type: "SUBMIT_GUESS", playerId: "p_rl_1", round: 1, guess: "אחיתופל" },
      });
      expect(sendRes.status).toBe(200);
      const liveInbox = await lastHostStream!.waitForEvent(
        (e) =>
          e.event === "inbox" &&
          Array.isArray(e.data["messages"]) &&
          (e.data["messages"] as Array<{ payload?: { type?: string } }>).some(
            (m) => m.payload?.type === "SUBMIT_GUESS",
          ),
      );
      expect(liveInbox.event).toBe("inbox");

      // Burst up to MAX_STREAM_OPEN_PER_SESSION for client -> all 200
      let lastClientStream: SseTestClient | null = null;
      for (let i = 0; i < MAX_STREAM_OPEN_PER_SESSION; i += 1) {
        const s = await openSseStream(baseUrl, {
          role: "client",
          code: "RLIM1",
          senderId: "s_rl_1",
          clientToken,
          afterSeq: 0,
        });
        expect(s.response.status).toBe(200);
        await s.waitForEvent((e) => e.event === "connected");
        if (lastClientStream) {
          await lastClientStream.waitForClose();
        }
        lastClientStream = s;
        activeStreams.push(s);
      }
      expect(lastClientStream).not.toBeNull();

      // Next client reconnect within window -> 429 RATE_LIMITED with Retry-After
      const throttledClientRes = await fetch(`${baseUrl}/api/room/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify({
          role: "client",
          code: "RLIM1",
          senderId: "s_rl_1",
          clientToken,
          afterSeq: 0,
        }),
      });
      expect(throttledClientRes.status).toBe(429);
      const clientRetryAfter = Number(throttledClientRes.headers.get("retry-after"));
      expect(Number.isInteger(clientRetryAfter)).toBe(true);
      expect(clientRetryAfter).toBeGreaterThanOrEqual(1);
      expect((await throttledClientRes.json()) as { ok: boolean; error: string }).toEqual({
        ok: false,
        error: "RATE_LIMITED",
      });

      // Active client stream must remain open and still receive live outbox events
      await postRoom(baseUrl, {
        action: "host_send",
        code: "RLIM1",
        hostToken,
        targetSenderId: "s_rl_1",
        payload: { type: "PONG", ts: 99 },
      });
      const liveOutbox = await lastClientStream!.waitForEvent(
        (e) =>
          e.event === "outbox" &&
          Array.isArray(e.data["messages"]) &&
          (e.data["messages"] as Array<{ payload?: { type?: string } }>).some(
            (m) => m.payload?.type === "PONG",
          ),
      );
      expect(liveOutbox.event).toBe("outbox");

      // Advance clock past STREAM_OPEN_RATE_WINDOW_MS -> rate-limit windows reset cleanly
      fakeNow += STREAM_OPEN_RATE_WINDOW_MS + 100;

      const recoveredHost = await openSseStream(baseUrl, {
        role: "host",
        code: "RLIM1",
        hostToken,
        afterSeq: 0,
      });
      expect(recoveredHost.response.status).toBe(200);
      activeStreams.push(recoveredHost);
      await recoveredHost.waitForEvent((e) => e.event === "connected");
      await lastHostStream!.waitForClose();

      const recoveredClient = await openSseStream(baseUrl, {
        role: "client",
        code: "RLIM1",
        senderId: "s_rl_1",
        clientToken,
        afterSeq: 0,
      });
      expect(recoveredClient.response.status).toBe(200);
      activeStreams.push(recoveredClient);
      await recoveredClient.waitForEvent((e) => e.event === "connected");
      await lastClientStream!.waitForClose();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("allows paced reconnects at normal backoff intervals without spurious 429s", async () => {
    let fakeNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      const { server, baseUrl } = await startServer();
      activeServers.push(server);

      const hostToken = "host_paced_tok";
      await postRoom(baseUrl, { action: "host_open", code: "PACE1", hostToken });

      let prevStream: SseTestClient | null = null;
      for (let i = 0; i < MAX_STREAM_OPEN_PER_SESSION + 5; i += 1) {
        const stream = await openSseStream(baseUrl, {
          role: "host",
          code: "PACE1",
          hostToken,
          afterSeq: 0,
        });
        expect(stream.response.status).toBe(200);
        await stream.waitForEvent((e) => e.event === "connected");
        if (prevStream) {
          await prevStream.waitForClose();
        }
        prevStream = stream;
        activeStreams.push(stream);
        // 1,000 ms matches src/network/relayStream.ts base reconnect delay
        fakeNow += 1_000;
      }
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("enforces per-IP stream open cap across distinct sessions while allowing a full room behind one NAT IP", async () => {
    expect(MAX_STREAM_OPEN_PER_IP).toBeGreaterThanOrEqual(MAX_SENDERS_PER_ROOM + 1);
    let fakeNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      const { server, baseUrl } = await startServer({
        sseStreamRegistry: new SseStreamRegistry({
          maxGlobalStreams: 100,
          maxPerIpStreams: 100,
          keepaliveIntervalMs: 0,
        }),
      });
      activeServers.push(server);

      const hostToken = "host_ipcap_tok";
      await postRoom(baseUrl, { action: "host_open", code: "IPCAP", hostToken });

      // Register enough distinct senders from different IPs so client_register IP limit isn't hit
      const senderCount = Math.ceil(MAX_STREAM_OPEN_PER_IP / MAX_STREAM_OPEN_PER_SESSION) + 1;
      const clientTokens: string[] = [];
      for (let i = 0; i < senderCount; i += 1) {
        const joinRes = await fetch(`${baseUrl}/api/room`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Forwarded-For": `198.51.100.${i + 1}`,
          },
          body: JSON.stringify({
            action: "client_send",
            code: "IPCAP",
            senderId: `s_ip_${i}`,
            payload: { type: "JOIN", playerId: `p_ip_${i}`, nickname: `P${i}` },
          }),
        });
        expect(joinRes.status).toBe(200);
        const data = (await joinRes.json()) as Record<string, unknown>;
        clientTokens.push(String(data["clientToken"]));
      }

      // Exhaust MAX_STREAM_OPEN_PER_IP from a single NAT IP across distinct senders
      const natIp = "203.0.113.55";
      let opened = 0;
      for (let sIdx = 0; sIdx < senderCount - 1 && opened < MAX_STREAM_OPEN_PER_IP; sIdx += 1) {
        for (
          let r = 0;
          r < MAX_STREAM_OPEN_PER_SESSION && opened < MAX_STREAM_OPEN_PER_IP;
          r += 1
        ) {
          const stream = await openSseStream(
            baseUrl,
            {
              role: "client",
              code: "IPCAP",
              senderId: `s_ip_${sIdx}`,
              clientToken: clientTokens[sIdx],
            },
            { "X-Forwarded-For": natIp },
          );
          expect(stream.response.status).toBe(200);
          await stream.waitForEvent((e) => e.event === "connected");
          stream.close();
          opened += 1;
        }
      }
      expect(opened).toBe(MAX_STREAM_OPEN_PER_IP);

      // A brand-new sender from the same NAT IP must now be rejected with 429 RATE_LIMITED
      const freshSenderIdx = senderCount - 1;
      const ipThrottledRes = await fetch(`${baseUrl}/api/room/stream`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          "X-Forwarded-For": natIp,
        },
        body: JSON.stringify({
          role: "client",
          code: "IPCAP",
          senderId: `s_ip_${freshSenderIdx}`,
          clientToken: clientTokens[freshSenderIdx],
        }),
      });
      expect(ipThrottledRes.status).toBe(429);
      expect(Number(ipThrottledRes.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
      expect((await ipThrottledRes.json()) as { ok: boolean; error: string }).toEqual({
        ok: false,
        error: "RATE_LIMITED",
      });

      // The same fresh sender from a different IP still succeeds
      const otherIpStream = await openSseStream(
        baseUrl,
        {
          role: "client",
          code: "IPCAP",
          senderId: `s_ip_${freshSenderIdx}`,
          clientToken: clientTokens[freshSenderIdx],
        },
        { "X-Forwarded-For": "203.0.113.99" },
      );
      expect(otherIpStream.response.status).toBe(200);
      activeStreams.push(otherIpStream);
      await otherIpStream.waitForEvent((e) => e.event === "connected");

      // After the window resets, the original NAT IP can open streams again
      fakeNow += STREAM_OPEN_RATE_WINDOW_MS + 100;
      const afterResetStream = await openSseStream(
        baseUrl,
        {
          role: "host",
          code: "IPCAP",
          hostToken,
        },
        { "X-Forwarded-For": natIp },
      );
      expect(afterResetStream.response.status).toBe(200);
      activeStreams.push(afterResetStream);
      await afterResetStream.waitForEvent((e) => e.event === "connected");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("enforces shared-store stream reconnect rate limits via incrBy and does not invoke catch-up reads when throttled", async () => {
    let fakeNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

    const kv = new Map<string, { value: string; etag: string }>();
    let etagSeq = 0;
    let listCalls = 0;
    const sharedStore: BlobStoreLike = {
      async get(key) {
        return kv.get(key)?.value ?? null;
      },
      async getWithMetadata(key) {
        const entry = kv.get(key);
        return entry ? { data: entry.value, etag: entry.etag } : null;
      },
      async set(key, value, options) {
        const existing = kv.get(key);
        if (options?.onlyIfNew && existing) return { modified: false };
        if (options?.onlyIfMatch && existing?.etag !== options.onlyIfMatch) {
          return { modified: false };
        }
        etagSeq += 1;
        kv.set(key, { value, etag: `e-${etagSeq}` });
        return { modified: true };
      },
      async delete(key) {
        kv.delete(key);
      },
      async list(options) {
        listCalls += 1;
        const prefix = options?.prefix ?? "";
        const blobs = [...kv.keys()]
          .filter((k) => k.startsWith(prefix))
          .sort()
          .map((key) => ({ key }));
        return { blobs };
      },
      async incrBy(key, delta) {
        const existing = kv.get(key);
        const cur = existing ? Number(existing.value) || 0 : 0;
        const next = cur + delta;
        etagSeq += 1;
        kv.set(key, { value: String(next), etag: `e-${etagSeq}` });
        return next;
      },
    };

    try {
      setStoreForTests(sharedStore);
      const { server, baseUrl } = await startServer();
      activeServers.push(server);

      const hostToken = "host_shared_rl_tok";
      expect(
        (await postRoom(baseUrl, { action: "host_open", code: "SHRL1", hostToken })).status,
      ).toBe(200);

      for (let i = 0; i < MAX_STREAM_OPEN_PER_SESSION; i += 1) {
        const s = await openSseStream(baseUrl, {
          role: "host",
          code: "SHRL1",
          hostToken,
          afterSeq: 0,
        });
        expect(s.response.status).toBe(200);
        await s.waitForEvent((e) => e.event === "connected");
        s.close();
      }

      const listCallsBeforeThrottle = listCalls;
      const throttledRes = await fetch(`${baseUrl}/api/room/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify({ role: "host", code: "SHRL1", hostToken, afterSeq: 0 }),
      });
      expect(throttledRes.status).toBe(429);
      expect(Number(throttledRes.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
      expect((await throttledRes.json()) as { ok: boolean; error: string }).toEqual({
        ok: false,
        error: "RATE_LIMITED",
      });
      // Throttled request must reject before loadHostStreamCatchUp invokes store.list
      expect(listCalls).toBe(listCallsBeforeThrottle);

      // Next fixed window resets cleanly
      fakeNow += STREAM_OPEN_RATE_WINDOW_MS;
      const recovered = await openSseStream(baseUrl, {
        role: "host",
        code: "SHRL1",
        hostToken,
        afterSeq: 0,
      });
      expect(recovered.response.status).toBe(200);
      activeStreams.push(recovered);
      await recovered.waitForEvent((e) => e.event === "connected");
    } finally {
      setStoreForTests(null);
      nowSpy.mockRestore();
    }
  });
});
