import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sanitizeRoomForPeer } from "@/engine/room";
import { type HostToClientMessage, MAX_PLAYERS_PER_ROOM } from "@/types";
import handler, {
  type BlobGetWithMetadataResult,
  type BlobListResult,
  type BlobSetOptions,
  type BlobStoreLike,
  type BlobWriteResult,
  type RoomRequestContext as Context,
  listMemoryStoreKeysForTests,
  MAX_SENDERS_PER_ROOM,
  resetMemoryStoreForTests,
  STALE_SENDER_IDLE_TTL_MS,
  setMaxMemoryRoomsForTests,
  setStoreForTests,
  UNPOLLED_SENDER_GRACE_MS,
} from "../../server/room";
import { flushAsync, makeRelayFetch, makeRoom } from "../../tests/helpers/relayTestHarness";
import { createHostTransport } from "./hostTransport";

describe("Netlify HTTPS Relay (/api/room) — rate limits, capacity & flood caps", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetMemoryStoreForTests();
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
