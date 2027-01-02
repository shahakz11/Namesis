import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  openSseStream,
  postRoom,
  type SseTestClient,
  startServer,
  stopServer,
} from "../tests/helpers/roomStreamTestHarness";
import {
  type HealthLogRecord,
  setHealthLogLevelForTests,
  setHealthLogSinkForTests,
} from "./health.js";
import { SseStreamRegistry } from "./index.js";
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
  type RoomEvent,
  type RoomEventBus,
  setRoomEventBusForTests,
} from "./roomEventBus.js";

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

  it("executes at most 3 sequential store waves on client and host SSE connects without unread messages and at most 4 waves with unread messages", async () => {
    let fakeNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

    const kv = new Map<string, { value: string; etag: string }>();
    let etagSeq = 0;
    let recording = false;
    let activeWaveOpen = false;
    let waves: string[][] = [];

    const startRecording = (): void => {
      recording = true;
      activeWaveOpen = false;
      waves = [];
    };
    const stopRecording = (): string[][] => {
      recording = false;
      activeWaveOpen = false;
      return waves;
    };

    const trackWave = async <T>(op: string, fn: () => T): Promise<T> => {
      if (recording) {
        if (!activeWaveOpen) {
          activeWaveOpen = true;
          waves.push([]);
          queueMicrotask(() => {
            activeWaveOpen = false;
          });
        }
        waves[waves.length - 1]?.push(op);
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      return fn();
    };

    const instrumentedStore: BlobStoreLike = {
      get: (key) => trackWave(`get:${key}`, () => kv.get(key)?.value ?? null),
      getWithMetadata: (key) =>
        trackWave(`getMeta:${key}`, () => {
          const entry = kv.get(key);
          return entry ? { data: entry.value, etag: entry.etag } : null;
        }),
      set: (key, value, options) =>
        trackWave(`set:${key}`, () => {
          const existing = kv.get(key);
          if (options?.onlyIfNew && existing) return { modified: false };
          if (options?.onlyIfMatch !== undefined && existing?.etag !== options.onlyIfMatch) {
            return { modified: false };
          }
          etagSeq += 1;
          kv.set(key, { value, etag: `e-${etagSeq}` });
          return { modified: true };
        }),
      mget: (keys) =>
        trackWave(`mget:${keys.length}`, () => keys.map((key) => kv.get(key)?.value ?? null)),
      delete: (key) =>
        trackWave(`del:${key}`, () => {
          kv.delete(key);
        }),
      mdel: (keys) =>
        trackWave(`mdel:${keys.length}`, () => {
          for (const key of keys) kv.delete(key);
        }),
      list: (options) =>
        trackWave(`list:${options?.prefix ?? ""}`, () => {
          const prefix = options?.prefix ?? "";
          const blobs = [...kv.keys()]
            .filter((k) => k.startsWith(prefix))
            .sort()
            .map((key) => ({ key }));
          return { blobs };
        }),
      incrBy: (key, delta) =>
        trackWave(`incrBy:${key}`, () => {
          const existing = kv.get(key);
          const cur = existing ? Number(existing.value) || 0 : 0;
          const next = cur + delta;
          etagSeq += 1;
          kv.set(key, { value: String(next), etag: `e-${etagSeq}` });
          return next;
        }),
    };

    try {
      setStoreForTests(instrumentedStore);
      const { server, baseUrl } = await startServer();
      activeServers.push(server);

      const hostToken = "host_wave_tok_12345";
      expect(
        (await postRoom(baseUrl, { action: "host_open", code: "WAVE1", hostToken })).status,
      ).toBe(200);

      const joinRes = await postRoom(baseUrl, {
        action: "client_send",
        code: "WAVE1",
        senderId: "s_wave_1",
        payload: { type: "JOIN", playerId: "p_wave_1", nickname: "Wave" },
      });
      expect(joinRes.status).toBe(200);
      const clientToken = String(joinRes.data["clientToken"]);

      expect(
        (
          await postRoom(baseUrl, {
            action: "host_broadcast",
            code: "WAVE1",
            hostToken,
            serverNow: fakeNow,
            baseRoom: { code: "WAVE1", phase: "lobby", round: 0, version: 2, updatedAt: fakeNow },
            playerCurrentSubmissions: {},
            senderToPlayerId: { s_wave_1: "p_wave_1" },
          })
        ).status,
      ).toBe(200);

      // 1. Host SSE connect WITH unread inbox item (JOIN) + stale hostLastSeen touch -> <= 4 waves
      fakeNow += 5_000;
      startRecording();
      const hostWithUnread = await openSseStream(baseUrl, {
        role: "host",
        code: "WAVE1",
        hostToken,
        afterSeq: 0,
      });
      activeStreams.push(hostWithUnread);
      expect(hostWithUnread.response.status).toBe(200);
      const inboxEv = await hostWithUnread.waitForEvent((e) => e.event === "inbox");
      const hostUnreadWaves = stopRecording();
      expect(hostUnreadWaves.length).toBeLessThanOrEqual(4);
      const inboxMsgs = inboxEv.data["messages"] as Array<{ id: string }>;
      expect(inboxMsgs.length).toBe(1);
      hostWithUnread.close();

      // Ack the inbox item so inbox is now empty
      expect(
        (
          await postRoom(baseUrl, {
            action: "host_poll",
            code: "WAVE1",
            hostToken,
            afterSeq: 0,
            ackIds: inboxMsgs.map((m) => m.id),
          })
        ).status,
      ).toBe(200);

      // 2. Host SSE connect WITHOUT unread inbox items + stale hostLastSeen touch -> <= 3 waves
      fakeNow += 5_000;
      startRecording();
      const hostNoUnread = await openSseStream(baseUrl, {
        role: "host",
        code: "WAVE1",
        hostToken,
        afterSeq: 0,
      });
      activeStreams.push(hostNoUnread);
      expect(hostNoUnread.response.status).toBe(200);
      await hostNoUnread.waitForEvent((e) => e.event === "connected");
      const hostEmptyWaves = stopRecording();
      expect(hostEmptyWaves.length).toBeLessThanOrEqual(3);
      hostNoUnread.close();

      // 3. Client SSE connect WITHOUT unread outbox items + presence write + broadcast read -> <= 3 waves
      fakeNow += 5_000;
      startRecording();
      const clientNoUnread = await openSseStream(baseUrl, {
        role: "client",
        code: "WAVE1",
        senderId: "s_wave_1",
        clientToken,
        afterSeq: 0,
        sinceVersion: 1,
        afterReactionSeq: 0,
      });
      activeStreams.push(clientNoUnread);
      expect(clientNoUnread.response.status).toBe(200);
      const syncEv = await clientNoUnread.waitForEvent((e) => e.event === "room_sync");
      const clientEmptyWaves = stopRecording();
      expect((syncEv.data["roomSync"] as { room: { version: number } }).room.version).toBe(2);
      expect(clientEmptyWaves.length).toBeLessThanOrEqual(3);
      clientNoUnread.close();

      // Enqueue an unread outbox message for the client
      expect(
        (
          await postRoom(baseUrl, {
            action: "host_send",
            code: "WAVE1",
            hostToken,
            targetSenderId: "s_wave_1",
            payload: { type: "PING", ts: fakeNow },
          })
        ).status,
      ).toBe(200);

      // 4. Client SSE connect WITH unread outbox item + presence write -> <= 4 waves
      fakeNow += 5_000;
      startRecording();
      const clientWithUnread = await openSseStream(baseUrl, {
        role: "client",
        code: "WAVE1",
        senderId: "s_wave_1",
        clientToken,
        afterSeq: 0,
        sinceVersion: 2,
        afterReactionSeq: 0,
      });
      activeStreams.push(clientWithUnread);
      expect(clientWithUnread.response.status).toBe(200);
      const outboxEv = await clientWithUnread.waitForEvent((e) => e.event === "outbox");
      const clientUnreadWaves = stopRecording();
      expect((outboxEv.data["messages"] as unknown[]).length).toBe(1);
      expect(clientUnreadWaves.length).toBeLessThanOrEqual(4);
      clientWithUnread.close();
    } finally {
      setStoreForTests(null);
      nowSpy.mockRestore();
    }
  });

  it("delivers broadcast, reaction burst, and host handoff committed between Wave 1 auth and Pub/Sub readiness via catch-up", async () => {
    const baseBus = createInProcessRoomEventBus();
    let injectBetweenAuthAndSubReady: (() => Promise<void>) | null = null;
    const racingBus: RoomEventBus = {
      subscribe(roomCode, listener) {
        return baseBus.subscribe(roomCode, listener);
      },
      publish(roomCode, event) {
        // Suppress live publish during the simulated pre-SUBSCRIBE-ack window so delivery
        // must come purely from Wave 3/4 catch-up after parallel meta re-check.
        if (injectBetweenAuthAndSubReady) return;
        baseBus.publish(roomCode, event);
      },
      async waitForSubscription() {
        const hook = injectBetweenAuthAndSubReady;
        if (hook) {
          await hook();
          injectBetweenAuthAndSubReady = null;
        }
      },
      async close() {
        await baseBus.close?.();
      },
    };
    setRoomEventBusForTests(racingBus);

    const { server, baseUrl } = await startServer({ roomStreamOptions: { eventBus: racingBus } });
    activeServers.push(server);

    const hostToken = "host_race_tok_12345";
    expect(
      (await postRoom(baseUrl, { action: "host_open", code: "RACE1", hostToken })).status,
    ).toBe(200);

    const aliceJoin = await postRoom(baseUrl, {
      action: "client_send",
      code: "RACE1",
      senderId: "s_race_alice",
      payload: { type: "JOIN", playerId: "p_alice", nickname: "Alice" },
    });
    const bobJoin = await postRoom(baseUrl, {
      action: "client_send",
      code: "RACE1",
      senderId: "s_race_bob",
      payload: { type: "JOIN", playerId: "p_bob", nickname: "Bob" },
    });
    const aliceToken = String(aliceJoin.data["clientToken"]);

    // Initial broadcast v2 and reaction seq 1 (matches Alice's cursors at Wave 1 auth)
    expect(
      (
        await postRoom(baseUrl, {
          action: "host_broadcast",
          code: "RACE1",
          hostToken,
          serverNow: Date.now(),
          baseRoom: {
            code: "RACE1",
            phase: "lobby",
            round: 0,
            version: 2,
            updatedAt: Date.now(),
            players: {
              p_alice: { id: "p_alice", nickname: "Alice", isHost: false },
              p_bob: { id: "p_bob", nickname: "Bob", isHost: false },
            },
          },
          playerCurrentSubmissions: {},
          senderToPlayerId: { s_race_alice: "p_alice", s_race_bob: "p_bob" },
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await postRoom(baseUrl, {
          action: "host_broadcast_reaction",
          code: "RACE1",
          hostToken,
          reactions: [
            {
              type: "REACTION_BURST",
              playerId: "p_bob",
              nickname: "Bob",
              avatarEmoji: "🦊",
              avatarColor: "indigo",
              emoji: "🔥",
              sentAt: Date.now(),
            },
          ],
        })
      ).status,
    ).toBe(200);

    // Ensure Bob is polled so he is eligible for host_transfer
    expect(
      (
        await postRoom(baseUrl, {
          action: "client_poll",
          code: "RACE1",
          senderId: "s_race_bob",
          clientToken: String(bobJoin.data["clientToken"]),
          afterSeq: 0,
        })
      ).status,
    ).toBe(200);

    // Inject broadcast v3, reaction seq 2, and host_transfer to Bob right before Pub/Sub readiness
    injectBetweenAuthAndSubReady = async () => {
      expect(
        (
          await postRoom(baseUrl, {
            action: "host_broadcast",
            code: "RACE1",
            hostToken,
            serverNow: Date.now(),
            baseRoom: {
              code: "RACE1",
              phase: "lobby",
              round: 0,
              version: 3,
              updatedAt: Date.now(),
              players: {
                p_alice: { id: "p_alice", nickname: "Alice", isHost: false },
                p_bob: { id: "p_bob", nickname: "Bob", isHost: false },
              },
            },
            playerCurrentSubmissions: {},
            senderToPlayerId: { s_race_alice: "p_alice", s_race_bob: "p_bob" },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await postRoom(baseUrl, {
            action: "host_broadcast_reaction",
            code: "RACE1",
            hostToken,
            reactions: [
              {
                type: "REACTION_BURST",
                playerId: "p_bob",
                nickname: "Bob",
                avatarEmoji: "🦊",
                avatarColor: "indigo",
                emoji: "🔥",
                sentAt: Date.now(),
              },
            ],
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await postRoom(baseUrl, {
            action: "host_transfer",
            code: "RACE1",
            hostToken,
            targetPlayerId: "p_bob",
          })
        ).status,
      ).toBe(200);
    };

    const aliceStream = await openSseStream(baseUrl, {
      role: "client",
      code: "RACE1",
      senderId: "s_race_alice",
      clientToken: aliceToken,
      afterSeq: 0,
      sinceVersion: 2,
      afterReactionSeq: 1,
    });
    activeStreams.push(aliceStream);
    expect(aliceStream.response.status).toBe(200);

    const migratingEv = await aliceStream.waitForEvent((e) => e.event === "host_migrating");
    expect(migratingEv.data["hostMigrating"]).toBe(true);

    const syncEv = await aliceStream.waitForEvent((e) => e.event === "room_sync");
    expect((syncEv.data["roomSync"] as { room: { version: number } }).room.version).toBe(3);

    const reactionsEv = await aliceStream.waitForEvent((e) => e.event === "reactions");
    expect(reactionsEv.data["reactionSeq"]).toBe(2);
    expect((reactionsEv.data["reactions"] as unknown[]).length).toBe(1);
  });

  it("unsubscribes cleanly and does not publish presence or supersede when stream open rate limit returns 429", async () => {
    let fakeNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    const baseBus = createInProcessRoomEventBus();
    let activeSubs = 0;
    const publishedEvents: RoomEvent[] = [];
    const spyBus: RoomEventBus = {
      subscribe(roomCode, listener) {
        activeSubs += 1;
        const unsub = baseBus.subscribe(roomCode, listener);
        let called = false;
        return () => {
          if (called) return;
          called = true;
          activeSubs -= 1;
          unsub();
        };
      },
      publish(roomCode, event) {
        publishedEvents.push(event);
        baseBus.publish(roomCode, event);
      },
      async close() {
        await baseBus.close?.();
      },
    };
    setRoomEventBusForTests(spyBus);

    try {
      const { server, baseUrl } = await startServer({ roomStreamOptions: { eventBus: spyBus } });
      activeServers.push(server);

      const hostToken = "host_unsub_429_tok";
      await postRoom(baseUrl, { action: "host_open", code: "RL429", hostToken });
      const joinRes = await postRoom(baseUrl, {
        action: "client_send",
        code: "RL429",
        senderId: "s_429_1",
        payload: { type: "JOIN", playerId: "p_429_1", nickname: "Limit" },
      });
      const clientToken = String(joinRes.data["clientToken"]);

      let lastStream: SseTestClient | null = null;
      for (let i = 0; i < MAX_STREAM_OPEN_PER_SESSION; i += 1) {
        const s = await openSseStream(baseUrl, {
          role: "client",
          code: "RL429",
          senderId: "s_429_1",
          clientToken,
          afterSeq: 0,
        });
        expect(s.response.status).toBe(200);
        await s.waitForEvent((e) => e.event === "connected");
        if (lastStream) {
          await lastStream.waitForClose();
        }
        lastStream = s;
        activeStreams.push(s);
      }

      // Advance clock so presence write WOULD fire if not rate-limited
      fakeNow += 5_000;
      const subsBefore = activeSubs;
      publishedEvents.length = 0;

      const rejected = await fetch(`${baseUrl}/api/room/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify({
          role: "client",
          code: "RL429",
          senderId: "s_429_1",
          clientToken,
          afterSeq: 0,
        }),
      });
      expect(rejected.status).toBe(429);
      expect(Number(rejected.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
      expect(activeSubs).toBe(subsBefore);
      expect(
        publishedEvents.filter((e) => e.type === "presence" || e.type === "stream_superseded"),
      ).toEqual([]);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
