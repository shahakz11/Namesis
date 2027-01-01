// @vitest-environment node
import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { post } from "../../tests/helpers/serverRoomTestHarness";
import {
  hashRelayIdentifier,
  logRelayDiagnostic,
  mapRelayRequestLogLevel,
  type RelayLogRecord,
  setRelayLogLevelForTests,
  setRelayLogSinkForTests,
} from "../relayLogger";
import handler, {
  type BlobGetWithMetadataResult,
  type BlobListResult,
  type BlobSetOptions,
  type BlobStoreLike,
  type BlobWriteResult,
  CLOSED_ROOM_TOMBSTONE_TTL_MS,
  DIAGNOSTIC_WARN_COOLDOWN_MS,
  getRelayOperationalCounters,
  HOST_FAILOVER_GRACE_MS,
  HOST_SEND_RATE_WINDOW_MS,
  listMemoryStoreKeysForTests,
  MAX_CLIENT_POLL_PER_WINDOW,
  MAX_OUTBOX_PER_ROOM,
  MAX_OUTBOX_PER_SENDER,
  resetMemoryStoreForTests,
  setMaxMemoryRoomsForTests,
  setStoreForTests,
} from "../room";

describe("server/room structured relay logging & observability", () => {
  let capturedLines: string[] = [];
  let capturedRecords: RelayLogRecord[] = [];

  beforeEach(() => {
    resetMemoryStoreForTests();
    capturedLines = [];
    capturedRecords = [];
    setRelayLogLevelForTests(null);
    setRelayLogSinkForTests((line, record) => {
      capturedLines.push(line);
      capturedRecords.push(record);
    });
  });

  afterEach(() => {
    setRelayLogSinkForTests(null);
    setRelayLogLevelForTests(null);
    resetMemoryStoreForTests();
  });

  it("emits single-line JSON relay.request summaries for all 7 actions, matches X-Request-Id, and redacts all PII/secrets", async () => {
    setRelayLogLevelForTests("debug");
    const rawCode = "SEC99";
    const rawIp = "198.51.100.77";
    const rawHostToken = "super-secret-host-token-987654";
    const rawReconnectToken = "super-secret-reconnect-token-123456";
    const rawNickname = "SecretNicknamePlayer";

    const openRes = await post(
      { action: "host_open", code: rawCode, hostToken: rawHostToken },
      rawIp,
    );
    expect(openRes.status).toBe(200);

    const joinRes = await post(
      {
        action: "client_send",
        code: rawCode,
        senderId: "sender-privacy-1",
        payload: {
          type: "JOIN",
          playerId: "player-1",
          nickname: rawNickname,
        },
      },
      rawIp,
    );
    expect(joinRes.status).toBe(200);
    const rawClientToken = String(joinRes.data["clientToken"]);

    const rejoinRes = await post(
      {
        action: "client_send",
        code: rawCode,
        senderId: "sender-privacy-2",
        payload: {
          type: "REJOIN",
          playerId: "player-1",
          reconnectToken: rawReconnectToken,
        },
      },
      rawIp,
    );
    expect(rejoinRes.status).toBe(200);

    const hostPollRes = await post(
      { action: "host_poll", code: rawCode, hostToken: rawHostToken, afterSeq: 0 },
      rawIp,
    );
    expect(hostPollRes.status).toBe(200);

    const hostSendRes = await post(
      {
        action: "host_send",
        code: rawCode,
        hostToken: rawHostToken,
        targetSenderId: "sender-privacy-1",
        payload: { type: "WELCOME", playerId: "player-1", nickname: rawNickname },
      },
      rawIp,
    );
    expect(hostSendRes.status).toBe(200);

    const hostBroadcastRes = await post(
      {
        action: "host_broadcast",
        code: rawCode,
        hostToken: rawHostToken,
        baseRoom: { version: 1, players: [{ id: "player-1", nickname: rawNickname }] },
        senderToPlayer: { "sender-privacy-1": "player-1" },
      },
      rawIp,
    );
    expect(hostBroadcastRes.status).toBe(200);

    const clientPollRes = await post(
      {
        action: "client_poll",
        code: rawCode,
        senderId: "sender-privacy-1",
        clientToken: rawClientToken,
        afterSeq: 0,
      },
      rawIp,
    );
    expect(clientPollRes.status).toBe(200);

    const hostCloseRes = await post(
      { action: "host_close", code: rawCode, hostToken: rawHostToken },
      rawIp,
    );
    expect(hostCloseRes.status).toBe(200);

    const responses = [
      { action: "host_open", res: openRes },
      { action: "client_send", res: joinRes },
      { action: "client_send", res: rejoinRes },
      { action: "host_poll", res: hostPollRes },
      { action: "host_send", res: hostSendRes },
      { action: "host_broadcast", res: hostBroadcastRes },
      { action: "client_poll", res: clientPollRes },
      { action: "host_close", res: hostCloseRes },
    ];

    expect(capturedLines).toHaveLength(responses.length);
    for (let i = 0; i < responses.length; i += 1) {
      const line = capturedLines[i];
      const expected = responses[i];
      expect(line).toBeDefined();
      expect(expected).toBeDefined();
      if (!line || !expected) continue;

      // Single-line valid JSON
      expect(line).not.toContain("\n");
      const parsed = JSON.parse(line) as Record<string, unknown>;
      const isPoll = expected.action === "host_poll" || expected.action === "client_poll";
      expect(parsed["event"]).toBe("relay.request");
      expect(parsed["level"]).toBe(isPoll ? "debug" : "info");
      expect(parsed["severity"]).toBe(isPoll ? "DEBUG" : "INFO");
      expect(parsed["action"]).toBe(expected.action);
      expect(parsed["status"]).toBe(200);
      expect(parsed["ok"]).toBe(true);
      expect(parsed["errorCode"]).toBeNull();
      expect(typeof parsed["timestamp"]).toBe("string");
      expect(typeof parsed["durationMs"]).toBe("number");
      expect((parsed["durationMs"] as number) >= 0).toBe(true);
      expect(parsed["casRetries"]).toBe(0);
      expect(parsed["storeMode"]).toBe("memory");
      expect(parsed["roomHash"]).toMatch(/^[0-9a-f]{12}$/);
      expect(parsed["ipHash"]).toMatch(/^[0-9a-f]{12}$/);

      // X-Request-Id header matches logged requestId
      const headerReqId = expected.res.headers.get("X-Request-Id");
      expect(typeof headerReqId).toBe("string");
      expect(headerReqId).toBe(parsed["requestId"]);
    }

    // Zero raw PII or secrets in any serialized log line
    const allLogs = capturedLines.join("\n");
    for (const sensitive of [
      rawCode,
      rawIp,
      rawHostToken,
      rawClientToken,
      rawReconnectToken,
      rawNickname,
    ]) {
      expect(allLogs).not.toContain(sensitive);
    }
  });

  it("maps 2xx client_poll and host_poll to debug while preserving info/warn/error for lifecycle actions and non-2xx polls", () => {
    expect(mapRelayRequestLogLevel(200, "client_poll")).toBe("debug");
    expect(mapRelayRequestLogLevel(200, "host_poll")).toBe("debug");
    expect(mapRelayRequestLogLevel(204, "client_poll")).toBe("debug");

    expect(mapRelayRequestLogLevel(400, "client_poll")).toBe("info");
    expect(mapRelayRequestLogLevel(403, "host_poll")).toBe("warn");
    expect(mapRelayRequestLogLevel(409, "client_poll")).toBe("warn");
    expect(mapRelayRequestLogLevel(413, "host_poll")).toBe("warn");
    expect(mapRelayRequestLogLevel(429, "client_poll")).toBe("warn");
    expect(mapRelayRequestLogLevel(500, "client_poll")).toBe("error");
    expect(mapRelayRequestLogLevel(503, "host_poll")).toBe("error");

    for (const lifecycleAction of [
      "host_open",
      "client_send",
      "host_send",
      "host_broadcast",
      "host_broadcast_reaction",
      "host_transfer",
      "host_leave",
      "host_close",
      null,
    ]) {
      expect(mapRelayRequestLogLevel(200, lifecycleAction)).toBe("info");
    }
  });

  it("suppresses 200 OK poll logs and skips SHA-256 hashing at default info level while keeping 4xx/5xx polls and lifecycle actions logged", async () => {
    setRelayLogLevelForTests("info");
    const code = "DBG01";
    const hostToken = "host-dbg-token-1";
    const ip = "198.51.100.88";

    const openRes = await post({ action: "host_open", code, hostToken }, ip);
    expect(openRes.status).toBe(200);

    const joinRes = await post(
      {
        action: "client_send",
        code,
        senderId: "dbg-sender-1",
        payload: { type: "JOIN", playerId: "p1", nickname: "Noa" },
      },
      ip,
    );
    expect(joinRes.status).toBe(200);
    const clientToken = String(joinRes.data["clientToken"]);

    const reactionRes = await post(
      {
        action: "host_broadcast_reaction",
        code,
        hostToken,
        reactions: [
          {
            type: "REACTION_BURST",
            playerId: "p1",
            nickname: "Noa",
            avatarEmoji: "🦊",
            avatarColor: "orange",
            emoji: "🔥",
            sentAt: 1001,
          },
        ],
      },
      ip,
    );
    expect(reactionRes.status).toBe(200);

    expect(
      capturedRecords
        .filter((r) => r.event === "relay.request")
        .map((r) => ({ action: r.action, level: r.level, status: r.status })),
    ).toEqual([
      { action: "host_open", level: "info", status: 200 },
      { action: "client_send", level: "info", status: 200 },
      { action: "host_broadcast_reaction", level: "info", status: 200 },
    ]);

    // Routine 200 OK host_poll and client_poll emit no logs and skip SHA-256 hashing
    capturedRecords = [];
    capturedLines = [];
    const createHashSpy = vi.spyOn(crypto, "createHash");
    try {
      const hostPollRes = await post({ action: "host_poll", code, hostToken, afterSeq: 0 }, ip);
      expect(hostPollRes.status).toBe(200);

      const clientPollRes = await post(
        { action: "client_poll", code, senderId: "dbg-sender-1", clientToken, afterSeq: 0 },
        ip,
      );
      expect(clientPollRes.status).toBe(200);

      expect(capturedRecords).toHaveLength(0);
      expect(capturedLines).toHaveLength(0);
      expect(createHashSpy).not.toHaveBeenCalled();
    } finally {
      createHashSpy.mockRestore();
    }

    // 400 and 403 polls still log at info / warn
    const badClientPoll = await post({ action: "client_poll", code }, ip);
    expect(badClientPoll.status).toBe(400);

    const forbiddenHostPoll = await post(
      { action: "host_poll", code, hostToken: "wrong-token" },
      ip,
    );
    expect(forbiddenHostPoll.status).toBe(403);

    expect(
      capturedRecords
        .filter((r) => r.event === "relay.request")
        .map((r) => ({ action: r.action, level: r.level, status: r.status })),
    ).toEqual([
      { action: "client_poll", level: "info", status: 400 },
      { action: "host_poll", level: "warn", status: 403 },
    ]);

    // Unhandled 500 on client_poll still logs at error via levelOverride
    capturedRecords = [];
    setStoreForTests({
      get: async () => {
        throw new Error("forced poll fault");
      },
      getWithMetadata: async () => {
        throw new Error("forced poll fault");
      },
      set: async () => ({ modified: true }),
      delete: async () => {},
      list: async () => ({ blobs: [] }),
    });
    await expect(
      post({ action: "client_poll", code, senderId: "dbg-sender-1", clientToken }, ip),
    ).rejects.toThrow("forced poll fault");

    const errorRequestLog = capturedRecords.find((r) => r.event === "relay.request");
    expect(errorRequestLog).toMatchObject({
      event: "relay.request",
      level: "error",
      severity: "ERROR",
      action: "client_poll",
      status: 500,
      errorCode: "INTERNAL_ERROR",
    });
  });

  it("propagates valid inbound X-Request-Id or context.requestId and replaces unsafe values", async () => {
    const reqWithHeader = new Request("https://namesis.example/api/room", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-request-id": "req-trace-abc_123.45",
      },
      body: JSON.stringify({ action: "host_open", code: "REQ1", hostToken: "tok-1" }),
    });
    const res1 = await handler(reqWithHeader);
    expect(res1.status).toBe(200);
    expect(res1.headers.get("X-Request-Id")).toBe("req-trace-abc_123.45");
    expect(capturedRecords[0]?.requestId).toBe("req-trace-abc_123.45");

    const reqWithContext = new Request("https://namesis.example/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "host_open", code: "REQ2", hostToken: "tok-2" }),
    });
    const res2 = await handler(reqWithContext, { requestId: "ctx-id-999" });
    expect(res2.status).toBe(200);
    expect(res2.headers.get("X-Request-Id")).toBe("ctx-id-999");
    expect(capturedRecords[1]?.requestId).toBe("ctx-id-999");

    const reqWithUnsafe = new Request("https://namesis.example/api/room", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-request-id": "bad id with spaces;drop",
      },
      body: JSON.stringify({ action: "host_open", code: "REQ3", hostToken: "tok-3" }),
    });
    const res3 = await handler(reqWithUnsafe);
    expect(res3.status).toBe(200);
    const safeId = res3.headers.get("X-Request-Id");
    expect(safeId).toBeTruthy();
    expect(safeId).not.toContain(" ");
    expect(capturedRecords[2]?.requestId).toBe(safeId);
  });

  it("logs warn/error severities, errorCode, and casRetries for 403, 409, 413, 429, and 503 outcomes", async () => {
    const code = "ERR1";
    const hostToken = "host-err-token";
    await post({ action: "host_open", code, hostToken }, "203.0.113.10");

    // 403 FORBIDDEN
    capturedRecords = [];
    const forbiddenRes = await post(
      { action: "host_poll", code, hostToken: "wrong-token" },
      "203.0.113.10",
    );
    expect(forbiddenRes.status).toBe(403);
    expect(capturedRecords[0]).toMatchObject({
      event: "relay.request",
      level: "warn",
      action: "host_poll",
      status: 403,
      ok: false,
      errorCode: "FORBIDDEN",
    });

    // 413 PAYLOAD_TOO_LARGE
    capturedRecords = [];
    const oversizedRes = await post(
      {
        action: "host_send",
        code,
        hostToken,
        targetSenderId: "s1",
        payload: { blob: "x".repeat(20_000) },
      },
      "203.0.113.10",
    );
    expect(oversizedRes.status).toBe(413);
    expect(capturedRecords[0]).toMatchObject({
      event: "relay.request",
      level: "warn",
      action: "host_send",
      status: 413,
      ok: false,
      errorCode: "PAYLOAD_TOO_LARGE",
    });

    // 429 RATE_LIMITED (client_poll exceeds MAX_CLIENT_POLL_PER_WINDOW)
    const joinRes = await post(
      {
        action: "client_send",
        code,
        senderId: "rl-sender",
        payload: { type: "JOIN", playerId: "p1", nickname: "P1" },
      },
      "203.0.113.10",
    );
    const clientToken = String(joinRes.data["clientToken"]);
    for (let i = 0; i < MAX_CLIENT_POLL_PER_WINDOW; i += 1) {
      await post(
        { action: "client_poll", code, senderId: "rl-sender", clientToken },
        "203.0.113.10",
      );
    }
    capturedRecords = [];
    const rateLimitedRes = await post(
      { action: "client_poll", code, senderId: "rl-sender", clientToken },
      "203.0.113.10",
    );
    expect(rateLimitedRes.status).toBe(429);
    expect(capturedRecords[0]).toMatchObject({
      event: "relay.request",
      level: "warn",
      action: "client_poll",
      status: 429,
      ok: false,
      errorCode: "RATE_LIMITED",
    });

    // 503 CAPACITY_EXCEEDED
    setMaxMemoryRoomsForTests(1);
    capturedRecords = [];
    const capRes = await post(
      { action: "host_open", code: "ERR2", hostToken: "host-err-token-2" },
      "203.0.113.11",
    );
    expect(capRes.status).toBe(503);
    expect(capturedRecords[0]).toMatchObject({
      event: "relay.request",
      level: "error",
      action: "host_open",
      status: 503,
      ok: false,
      errorCode: "CAPACITY_EXCEEDED",
    });

    // 409 WRITE_CONFLICT with casRetries > 0
    const conflictingStore: BlobStoreLike = {
      async get(): Promise<string | null> {
        return null;
      },
      async getWithMetadata(): Promise<BlobGetWithMetadataResult | null> {
        return {
          data: JSON.stringify({
            hostToken,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          }),
          etag: '"stale-etag"',
        };
      },
      async set(): Promise<BlobWriteResult> {
        return { modified: false };
      },
      async delete(): Promise<void> {},
      async list(): Promise<BlobListResult> {
        return { blobs: [] };
      },
    };
    setStoreForTests(conflictingStore);
    capturedRecords = [];
    const conflictRes = await post(
      { action: "host_open", code: "CONF1", hostToken },
      "203.0.113.12",
    );
    expect(conflictRes.status).toBe(409);
    expect(capturedRecords[0]).toMatchObject({
      event: "relay.request",
      level: "warn",
      action: "host_open",
      status: 409,
      ok: false,
      errorCode: "WRITE_CONFLICT",
      storeMode: "test_override",
      casRetries: 4,
    });
  });

  it("sanitizes multiline, overlong, and secret-bearing error messages in relay.diagnostic logs", () => {
    const err = new Error(
      `Store failure with hostToken=htok_secret_123\nmultiline detail ${"x".repeat(250)}`,
    );
    err.name = "RelayStorageError";

    logRelayDiagnostic("server.room.test_sanitize", err, {
      failureStage: "storage_check",
      errorKind: "storage",
    });

    expect(capturedRecords).toHaveLength(1);
    const diagLog = capturedRecords[0];
    expect(diagLog).toMatchObject({
      event: "relay.diagnostic",
      level: "warn",
      scope: "server.room.test_sanitize",
      errorName: "RelayStorageError",
    });
    if (diagLog && diagLog.event === "relay.diagnostic") {
      expect(diagLog.errorMessage).not.toContain("\n");
      expect(diagLog.errorMessage).not.toContain("htok_secret_123");
      expect(diagLog.errorMessage).toContain("hostToken=[redacted]");
      expect(diagLog.errorMessage.length).toBeLessThanOrEqual(200);
      expect(diagLog.errorMessage.endsWith("...")).toBe(true);
    }
  });

  it("never aborts a relay response when the log sink throws and respects log level filtering", async () => {
    setRelayLogSinkForTests(() => {
      throw new Error("sink failure");
    });
    const res = await post(
      { action: "host_open", code: "SAFE1", hostToken: "safe-token" },
      "203.0.113.66",
    );
    expect(res.status).toBe(200);
    expect(res.data).toEqual({ ok: true });

    // Filtering at warn suppresses info logs but emits warn logs
    capturedRecords = [];
    setRelayLogLevelForTests("warn");
    setRelayLogSinkForTests((line, record) => {
      capturedLines.push(line);
      capturedRecords.push(record);
    });
    const okPoll = await post(
      { action: "host_poll", code: "SAFE1", hostToken: "safe-token" },
      "203.0.113.66",
    );
    expect(okPoll.status).toBe(200);
    expect(capturedRecords).toHaveLength(0);

    const badPoll = await post(
      { action: "host_poll", code: "SAFE1", hostToken: "wrong-token" },
      "203.0.113.66",
    );
    expect(badPoll.status).toBe(403);
    expect(capturedRecords).toHaveLength(1);
    expect(capturedRecords[0]).toMatchObject({
      event: "relay.request",
      level: "warn",
      severity: "WARNING",
      errorCode: "FORBIDDEN",
    });
  });

  it("emits a sanitized relay.diagnostic ERROR record before rethrowing unexpected exceptions and routes all relay logs to stdout", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    setRelayLogSinkForTests(null);
    setRelayLogLevelForTests("info");

    const boom = new Error(
      'Backend crash at https://namesis.app/join?room=SEC99&hostToken=htok_secret nickname="DanaSecret" clientToken=ctok_secret',
    );
    setStoreForTests({
      get: async () => {
        throw boom;
      },
      getWithMetadata: async () => {
        throw boom;
      },
      set: async () => ({ etag: "mock", modified: true }),
      delete: async () => {},
      list: async () => ({ blobs: [] }),
    });

    await expect(
      handler(
        new Request("https://namesis.test/api/room", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-request-id": "req-room-boom-500",
          },
          body: JSON.stringify({
            action: "host_poll",
            code: "SEC99",
            hostToken: "htok_secret",
          }),
        }),
        { ip: "203.0.113.77" },
      ),
    ).rejects.toThrow("Backend crash");

    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledTimes(2);

    const diagnosticLine = String(logSpy.mock.calls[0]?.[0]);
    const requestLine = String(logSpy.mock.calls[1]?.[0]);

    const diagnosticRecord = JSON.parse(diagnosticLine) as RelayLogRecord;
    expect(diagnosticRecord).toMatchObject({
      event: "relay.diagnostic",
      level: "error",
      severity: "ERROR",
      requestId: "req-room-boom-500",
      scope: "server.room.unhandled",
      errorName: "Error",
      metadata: {
        action: "host_poll",
        errorCode: "INTERNAL_ERROR",
        httpStatus: 500,
      },
    });
    expect(diagnosticRecord.message).toContain("relay.diagnostic server.room.unhandled Error");
    expect(diagnosticLine).not.toContain("SEC99");
    expect(diagnosticLine).not.toContain("htok_secret");
    expect(diagnosticLine).not.toContain("ctok_secret");
    expect(diagnosticLine).not.toContain("DanaSecret");
    expect(diagnosticLine).not.toContain("?room=");

    const requestRecord = JSON.parse(requestLine) as RelayLogRecord;
    expect(requestRecord).toMatchObject({
      event: "relay.request",
      level: "error",
      severity: "ERROR",
      requestId: "req-room-boom-500",
      action: "host_poll",
      status: 500,
      ok: false,
      errorCode: "INTERNAL_ERROR",
    });
    expect(requestRecord.message).toBe("relay.request host_poll 500 INTERNAL_ERROR");
  });
});

describe("relay operational diagnostics, counters, and handoff telemetry", () => {
  let capturedLines: string[] = [];
  let capturedRecords: RelayLogRecord[] = [];

  beforeEach(() => {
    resetMemoryStoreForTests();
    capturedLines = [];
    capturedRecords = [];
    setRelayLogLevelForTests("info");
    setRelayLogSinkForTests((line, record) => {
      capturedLines.push(line);
      capturedRecords.push(record);
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    setRelayLogSinkForTests(null);
    setRelayLogLevelForTests(null);
    resetMemoryStoreForTests();
  });

  async function setupFailoverRoom(
    code: string,
    hostToken: string,
    guests: Array<{ senderId: string; playerId: string; nickname: string }>,
  ): Promise<Record<string, { senderId: string; playerId: string; clientToken: string }>> {
    expect((await post({ action: "host_open", code, hostToken }, "198.51.100.1")).status).toBe(200);

    const players: Record<string, Record<string, unknown>> = {
      [`host_${code}`]: {
        id: `host_${code}`,
        nickname: "Host",
        isHost: true,
        isBot: false,
        connected: true,
        score: 0,
        streak: 0,
      },
    };
    const senderToPlayerId: Record<string, string> = {};
    const byPlayer: Record<string, { senderId: string; playerId: string; clientToken: string }> =
      {};

    for (const guest of guests) {
      const joinRes = await post(
        {
          action: "client_send",
          code,
          senderId: guest.senderId,
          payload: { type: "JOIN", playerId: guest.playerId, nickname: guest.nickname },
        },
        "198.51.100.2",
      );
      expect(joinRes.status).toBe(200);
      const clientToken = String(joinRes.data["clientToken"]);
      byPlayer[guest.playerId] = {
        senderId: guest.senderId,
        playerId: guest.playerId,
        clientToken,
      };
      senderToPlayerId[guest.senderId] = guest.playerId;
      players[guest.playerId] = {
        id: guest.playerId,
        nickname: guest.nickname,
        isHost: false,
        isBot: false,
        connected: true,
        score: 0,
        streak: 0,
      };
    }

    const bcastRes = await post(
      {
        action: "host_broadcast",
        code,
        hostToken,
        baseRoom: {
          code,
          phase: "lobby",
          round: 1,
          version: 1,
          players,
          spectators: {},
          submissions: {},
          submittedPlayerIds: [],
          settings: { hostPlays: true, country: "IL", roundsCount: 5, roundDurationSec: 45 },
        },
        playerCurrentSubmissions: {},
        senderToPlayerId,
        serverNow: Date.now(),
      },
      "198.51.100.1",
    );
    expect(bcastRes.status).toBe(200);

    for (const guest of guests) {
      const g = byPlayer[guest.playerId]!;
      const pollRes = await post(
        {
          action: "client_poll",
          code,
          senderId: g.senderId,
          clientToken: g.clientToken,
        },
        "198.51.100.2",
      );
      expect(pollRes.status).toBe(200);
    }

    return byPlayer;
  }

  it("records hostEpoch and close-vs-handoff outcome on relay.request for host_transfer, host_leave, and host_close", async () => {
    const code = "HND01";
    const hostToken = "htok_handoff_secret_1";
    const guests = await setupFailoverRoom(code, hostToken, [
      { senderId: "sender_a", playerId: "p_a", nickname: "Alice" },
      { senderId: "sender_b", playerId: "p_b", nickname: "Bob" },
    ]);

    // 1. host_transfer -> handoff, hostEpoch=2
    capturedRecords = [];
    capturedLines = [];
    const transferRes = await post(
      { action: "host_transfer", code, hostToken, targetPlayerId: "p_a" },
      "198.51.100.1",
    );
    expect(transferRes.status).toBe(200);
    expect(transferRes.data["hostEpoch"]).toBe(2);
    expect(capturedRecords[0]).toMatchObject({
      event: "relay.request",
      action: "host_transfer",
      status: 200,
      ok: true,
      roomHash: hashRelayIdentifier("room", code),
      hostEpoch: 2,
      handoffOutcome: "handoff",
    });
    expect(capturedLines[0]).not.toContain(code);
    expect(capturedLines[0]).not.toContain(hostToken);

    // Alice claims promotion to become new host
    const claimRes = await post(
      {
        action: "client_poll",
        code,
        senderId: guests["p_a"]!.senderId,
        clientToken: guests["p_a"]!.clientToken,
      },
      "198.51.100.2",
    );
    expect(claimRes.status).toBe(200);
    const aliceHostToken = String(
      (claimRes.data["hostPromotion"] as Record<string, unknown>)["hostToken"],
    );

    // 2. host_leave with eligible guest Bob -> handoff, hostEpoch=3
    capturedRecords = [];
    const leaveHandoffRes = await post(
      { action: "host_leave", code, hostToken: aliceHostToken },
      "198.51.100.2",
    );
    expect(leaveHandoffRes.status).toBe(200);
    expect(leaveHandoffRes.data["closed"]).toBe(false);
    expect(leaveHandoffRes.data["hostEpoch"]).toBe(3);
    expect(capturedRecords[0]).toMatchObject({
      event: "relay.request",
      action: "host_leave",
      status: 200,
      ok: true,
      hostEpoch: 3,
      handoffOutcome: "handoff",
    });

    // 3. host_close on room with no eligible guests -> closed, hostEpoch=1
    const closeCode = "CLS01";
    const closeHostToken = "htok_close_secret_1";
    expect(
      (
        await post(
          { action: "host_open", code: closeCode, hostToken: closeHostToken },
          "198.51.100.3",
        )
      ).status,
    ).toBe(200);
    capturedRecords = [];
    const closeRes = await post(
      { action: "host_close", code: closeCode, hostToken: closeHostToken },
      "198.51.100.3",
    );
    expect(closeRes.status).toBe(200);
    expect(closeRes.data["closed"]).toBe(true);
    expect(capturedRecords[0]).toMatchObject({
      event: "relay.request",
      action: "host_close",
      status: 200,
      ok: true,
      hostEpoch: 1,
      handoffOutcome: "closed",
    });

    // 4. host_leave on empty room -> closed, hostEpoch=1
    const leaveEmptyCode = "LVE01";
    const leaveEmptyToken = "htok_leave_empty_1";
    expect(
      (
        await post(
          { action: "host_open", code: leaveEmptyCode, hostToken: leaveEmptyToken },
          "198.51.100.4",
        )
      ).status,
    ).toBe(200);
    capturedRecords = [];
    const leaveEmptyRes = await post(
      { action: "host_leave", code: leaveEmptyCode, hostToken: leaveEmptyToken },
      "198.51.100.4",
    );
    expect(leaveEmptyRes.status).toBe(200);
    expect(leaveEmptyRes.data["closed"]).toBe(true);
    expect(capturedRecords[0]).toMatchObject({
      event: "relay.request",
      action: "host_leave",
      status: 200,
      ok: true,
      hostEpoch: 1,
      handoffOutcome: "closed",
    });
  });

  it("emits relay.diagnostic events in client_poll for pending promotion claims and automatic host failover rotations", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T12:00:00.000Z"));

    // Pending promotion claim
    const claimCode = "CLM01";
    const claimHostToken = "htok_claim_secret";
    const claimGuests = await setupFailoverRoom(claimCode, claimHostToken, [
      { senderId: "sender_claim", playerId: "p_claim", nickname: "Claimer" },
    ]);
    expect(
      (
        await post(
          {
            action: "host_transfer",
            code: claimCode,
            hostToken: claimHostToken,
            targetPlayerId: "p_claim",
          },
          "198.51.100.1",
        )
      ).status,
    ).toBe(200);

    capturedRecords = [];
    capturedLines = [];
    const claimPoll = await post(
      {
        action: "client_poll",
        code: claimCode,
        senderId: claimGuests["p_claim"]!.senderId,
        clientToken: claimGuests["p_claim"]!.clientToken,
      },
      "198.51.100.2",
    );
    expect(claimPoll.status).toBe(200);
    expect(claimPoll.data["hostPromotion"]).toBeTruthy();
    const claimDiag = capturedRecords.find(
      (r) => r.event === "relay.diagnostic" && r.scope === "server.room.host_failover",
    );
    expect(claimDiag).toMatchObject({
      event: "relay.diagnostic",
      level: "info",
      scope: "server.room.host_failover",
      metadata: {
        action: "client_poll",
        roomHash: hashRelayIdentifier("room", claimCode),
        hostEpoch: 2,
        reason: "pending_promotion_claimed",
        casRetries: 0,
      },
    });
    expect(capturedLines.join("\n")).not.toContain(claimCode);
    expect(capturedLines.join("\n")).not.toContain(claimHostToken);

    // Automatic host failover rotation after HOST_FAILOVER_GRACE_MS
    const autoCode = "AUT01";
    const autoHostToken = "htok_auto_secret";
    const autoGuests = await setupFailoverRoom(autoCode, autoHostToken, [
      { senderId: "sender_auto1", playerId: "p_auto1", nickname: "First" },
    ]);
    vi.advanceTimersByTime(HOST_FAILOVER_GRACE_MS + 100);

    capturedRecords = [];
    const autoPoll = await post(
      {
        action: "client_poll",
        code: autoCode,
        senderId: autoGuests["p_auto1"]!.senderId,
        clientToken: autoGuests["p_auto1"]!.clientToken,
      },
      "198.51.100.2",
    );
    expect(autoPoll.status).toBe(200);
    expect(autoPoll.data["hostPromotion"]).toBeTruthy();
    const autoDiag = capturedRecords.find(
      (r) => r.event === "relay.diagnostic" && r.scope === "server.room.host_failover",
    );
    expect(autoDiag).toMatchObject({
      event: "relay.diagnostic",
      level: "info",
      scope: "server.room.host_failover",
      metadata: {
        action: "client_poll",
        roomHash: hashRelayIdentifier("room", autoCode),
        hostEpoch: 2,
        reason: "auto_failover_self_promoted",
        casRetries: 0,
      },
    });
  });

  it("emits warn relay.diagnostic events when client_poll promotion claim or auto-failover exhausts CAS retries", async () => {
    const now = Date.now();
    const makeCasFailingStore = (
      code: string,
      meta: Record<string, unknown>,
      senderId: string,
      clientToken: string,
      playerId: string,
    ): BlobStoreLike => {
      const entries = new Map<string, string>();
      entries.set(`room:${code}:meta`, JSON.stringify(meta));
      entries.set(
        `room:${code}:client:${senderId}`,
        JSON.stringify({ token: clientToken, createdAt: now, lastPolledAt: now }),
      );
      entries.set(
        `room:${code}:broadcast`,
        JSON.stringify({
          baseRoom: {
            room: {
              code,
              phase: "lobby",
              round: 1,
              version: 1,
              players: {
                [playerId]: {
                  id: playerId,
                  nickname: "Guest",
                  isHost: false,
                  isBot: false,
                  connected: true,
                  score: 0,
                  streak: 0,
                },
              },
              spectators: {},
              submissions: {},
              submittedPlayerIds: [],
              settings: { hostPlays: true, country: "IL", roundsCount: 5, roundDurationSec: 45 },
            },
            serverNow: now,
          },
          playerSubmissions: {},
          senderToPlayer: { [senderId]: playerId },
        }),
      );
      return {
        async get(key: string): Promise<string | null> {
          return entries.get(key) ?? null;
        },
        async getWithMetadata(key: string): Promise<BlobGetWithMetadataResult | null> {
          const data = entries.get(key);
          return data !== undefined ? { data, etag: '"etag-1"' } : null;
        },
        async set(key: string, value: string, options?: BlobSetOptions): Promise<BlobWriteResult> {
          if (key === `room:${code}:meta` && options?.onlyIfMatch !== undefined) {
            return { modified: false };
          }
          entries.set(key, value);
          return { modified: true };
        },
        async delete(key: string): Promise<void> {
          entries.delete(key);
        },
        async list(options?: { prefix?: string }): Promise<BlobListResult> {
          const prefix = options?.prefix ?? "";
          return {
            blobs: [...entries.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })),
          };
        },
      };
    };

    // 1. Pending promotion claim CAS exhaustion
    const claimCode = "CAS01";
    setStoreForTests(
      makeCasFailingStore(
        claimCode,
        {
          hostToken: "htok-cas-1",
          hostEpoch: 2,
          createdAt: now,
          updatedAt: now,
          hostLastSeen: now,
          pendingPromotion: {
            targetSenderId: "sender_cas1",
            targetPlayerId: "p_cas1",
            hostToken: "htok-cas-2",
            hostEpoch: 2,
            createdAt: now,
          },
        },
        "sender_cas1",
        "ctok-cas1",
        "p_cas1",
      ),
    );
    capturedRecords = [];
    const claimCasRes = await post(
      {
        action: "client_poll",
        code: claimCode,
        senderId: "sender_cas1",
        clientToken: "ctok-cas1",
      },
      "198.51.100.5",
    );
    expect(claimCasRes.status).toBe(200);
    expect(claimCasRes.data["hostPromotion"]).toBeUndefined();
    const claimCasDiag = capturedRecords.find(
      (r) => r.event === "relay.diagnostic" && r.scope === "server.room.host_failover",
    );
    expect(claimCasDiag).toMatchObject({
      event: "relay.diagnostic",
      level: "warn",
      scope: "server.room.host_failover",
      metadata: {
        action: "client_poll",
        roomHash: hashRelayIdentifier("room", claimCode),
        failureStage: "pending_promotion_claim",
        reason: "cas_exhausted",
        casRetries: 4,
      },
    });

    // 2. Automatic host failover CAS exhaustion
    const autoCode = "CAS02";
    setStoreForTests(
      makeCasFailingStore(
        autoCode,
        {
          hostToken: "htok-cas-auto",
          hostEpoch: 1,
          createdAt: now - HOST_FAILOVER_GRACE_MS - 5_000,
          updatedAt: now - HOST_FAILOVER_GRACE_MS - 5_000,
          hostLastSeen: now - HOST_FAILOVER_GRACE_MS - 5_000,
        },
        "sender_cas2",
        "ctok-cas2",
        "p_cas2",
      ),
    );
    capturedRecords = [];
    const autoCasRes = await post(
      {
        action: "client_poll",
        code: autoCode,
        senderId: "sender_cas2",
        clientToken: "ctok-cas2",
      },
      "198.51.100.6",
    );
    expect(autoCasRes.status).toBe(200);
    expect(autoCasRes.data["hostPromotion"]).toBeUndefined();
    const autoCasDiag = capturedRecords.find(
      (r) => r.event === "relay.diagnostic" && r.scope === "server.room.host_failover",
    );
    expect(autoCasDiag).toMatchObject({
      event: "relay.diagnostic",
      level: "warn",
      scope: "server.room.host_failover",
      metadata: {
        action: "client_poll",
        roomHash: hashRelayIdentifier("room", autoCode),
        failureStage: "auto_host_failover",
        reason: "cas_exhausted",
        casRetries: 4,
      },
    });
  });

  it("increments separate per-sender and per-room outbox drop counters and emits throttled warn diagnostics", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T12:00:00.000Z"));
    setRelayLogLevelForTests("warn");

    const code = "OBX01";
    const hostToken = "htok_obx_1";
    expect((await post({ action: "host_open", code, hostToken }, "198.51.100.20")).status).toBe(
      200,
    );

    // Register 9 senders so we can trigger both per-sender (50) and per-room (400) drops
    for (let s = 0; s < 9; s += 1) {
      const joinRes = await post(
        {
          action: "client_send",
          code,
          senderId: `sender_${s}`,
          payload: { type: "JOIN", playerId: `p_${s}`, nickname: `P${s}` },
        },
        `198.51.100.${30 + s}`,
      );
      expect(joinRes.status).toBe(200);
    }

    expect(getRelayOperationalCounters()).toEqual({
      outboxSenderDrops: 0,
      outboxRoomDrops: 0,
      memoryRateLimitKeyEvictions: 0,
      rateLimitBucketEvictions: 0,
    });

    // Send 52 messages to sender_0 -> 2 per-sender drops, 1 throttled warn log
    for (let i = 0; i < MAX_OUTBOX_PER_SENDER + 2; i += 1) {
      const res = await post(
        {
          action: "host_send",
          code,
          hostToken,
          targetSenderId: "sender_0",
          payload: { type: "PONG", i },
        },
        "198.51.100.20",
      );
      expect(res.status).toBe(200);
    }

    expect(getRelayOperationalCounters().outboxSenderDrops).toBe(2);
    expect(getRelayOperationalCounters().outboxRoomDrops).toBe(0);
    const senderDropWarns = capturedRecords.filter(
      (r) =>
        r.event === "relay.diagnostic" &&
        r.scope === "server.room.outbox_drop" &&
        r.metadata.subsystem === "outbox_per_sender",
    );
    expect(senderDropWarns).toHaveLength(1);
    expect(senderDropWarns[0]).toMatchObject({
      level: "warn",
      metadata: {
        subsystem: "outbox_per_sender",
        roomHash: hashRelayIdentifier("room", code),
        droppedCount: 1,
        totalCount: 1,
        limit: MAX_OUTBOX_PER_SENDER,
      },
    });

    // Advance past cooldown -> another per-sender drop emits a second warning
    vi.advanceTimersByTime(DIAGNOSTIC_WARN_COOLDOWN_MS + 100);
    expect(
      (
        await post(
          {
            action: "host_send",
            code,
            hostToken,
            targetSenderId: "sender_0",
            payload: { type: "PONG", afterCooldown: true },
          },
          "198.51.100.20",
        )
      ).status,
    ).toBe(200);
    expect(getRelayOperationalCounters().outboxSenderDrops).toBe(3);
    expect(
      capturedRecords.filter(
        (r) =>
          r.event === "relay.diagnostic" &&
          r.scope === "server.room.outbox_drop" &&
          r.metadata.subsystem === "outbox_per_sender",
      ),
    ).toHaveLength(2);

    // Fill senders 1..7 with 50 each (= 400 total in room), then send 2 to sender_8 -> 2 per-room drops
    for (let s = 1; s <= 7; s += 1) {
      vi.advanceTimersByTime(HOST_SEND_RATE_WINDOW_MS + 100);
      for (let i = 0; i < MAX_OUTBOX_PER_SENDER; i += 1) {
        const res = await post(
          {
            action: "host_send",
            code,
            hostToken,
            targetSenderId: `sender_${s}`,
            payload: { type: "PONG", s, i },
          },
          "198.51.100.20",
        );
        expect(res.status).toBe(200);
      }
    }
    vi.advanceTimersByTime(HOST_SEND_RATE_WINDOW_MS + 100);
    for (let i = 0; i < 2; i += 1) {
      const res = await post(
        {
          action: "host_send",
          code,
          hostToken,
          targetSenderId: "sender_8",
          payload: { type: "PONG", overflow: i },
        },
        "198.51.100.20",
      );
      expect(res.status).toBe(200);
    }

    expect(getRelayOperationalCounters().outboxRoomDrops).toBe(2);
    const roomDropWarns = capturedRecords.filter(
      (r) =>
        r.event === "relay.diagnostic" &&
        r.scope === "server.room.outbox_drop" &&
        r.metadata.subsystem === "outbox_per_room",
    );
    expect(roomDropWarns).toHaveLength(1);
    expect(roomDropWarns[0]).toMatchObject({
      level: "warn",
      metadata: {
        subsystem: "outbox_per_room",
        roomHash: hashRelayIdentifier("room", code),
        droppedCount: 1,
        totalCount: 1,
        limit: MAX_OUTBOX_PER_ROOM,
      },
    });

    // resetMemoryStoreForTests clears counters and cooldowns
    resetMemoryStoreForTests();
    expect(getRelayOperationalCounters()).toEqual({
      outboxSenderDrops: 0,
      outboxRoomDrops: 0,
      memoryRateLimitKeyEvictions: 0,
      rateLimitBucketEvictions: 0,
    });
  });

  it("increments rate-limiter eviction counters and emits throttled warn diagnostics on 10% batch evictions", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T12:00:00.000Z"));
    setRelayLogLevelForTests("warn");

    // 1. Trigger MAX_MEMORY_RATE_LIMIT_KEYS (2000) 10% batch eviction via host_open from 2001 unique IPs
    setMaxMemoryRoomsForTests(1);
    expect(
      (await post({ action: "host_open", code: "RLK00", hostToken: "htok-0" }, "10.0.0.0")).status,
    ).toBe(200);
    for (let i = 1; i <= 2000; i += 1) {
      const ip = `10.${Math.floor(i / 65536)}.${Math.floor((i % 65536) / 256)}.${i % 256}`;
      const res = await post({ action: "host_open", code: `RLK${i}`, hostToken: `htok-${i}` }, ip);
      expect(res.status).toBe(503);
    }

    expect(getRelayOperationalCounters().memoryRateLimitKeyEvictions).toBe(200);
    const memoryEvictWarns = capturedRecords.filter(
      (r) =>
        r.event === "relay.diagnostic" &&
        r.scope === "server.room.rate_limit_eviction" &&
        r.metadata.subsystem === "room_memory_rate_limit",
    );
    expect(memoryEvictWarns).toHaveLength(1);
    expect(memoryEvictWarns[0]).toMatchObject({
      level: "warn",
      metadata: {
        subsystem: "room_memory_rate_limit",
        evictedCount: 200,
        totalCount: 200,
        limit: 2000,
      },
    });

    // 2. Trigger MAX_RATE_LIMIT_BUCKETS (1000) 10% batch eviction via ip_lookup_failure_rate_limit
    for (let i = 0; i < 1001; i += 1) {
      const ip = `192.0.${Math.floor(i / 256)}.${i % 256}`;
      const res = await post({ action: "host_open", code: "RLK00", hostToken: "wrong-token" }, ip);
      expect(res.status).toBe(409);
    }

    expect(getRelayOperationalCounters().rateLimitBucketEvictions).toBe(100);
    const bucketEvictWarns = capturedRecords.filter(
      (r) =>
        r.event === "relay.diagnostic" &&
        r.scope === "server.room.rate_limit_eviction" &&
        r.metadata.subsystem === "ip_lookup_failure_rate_limit",
    );
    expect(bucketEvictWarns).toHaveLength(1);
    expect(bucketEvictWarns[0]).toMatchObject({
      level: "warn",
      metadata: {
        subsystem: "ip_lookup_failure_rate_limit",
        evictedCount: 100,
        totalCount: 100,
        limit: 1000,
      },
    });
  });
});

describe("closed-room tombstones and HTTP 410 ROOM_CLOSED", () => {
  beforeEach(() => {
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetMemoryStoreForTests();
  });

  it("returns HTTP 410 ROOM_CLOSED on client_poll, client_send, and host_poll after host_close until tombstone TTL expires, then 404 ROOM_NOT_FOUND", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T12:00:00Z"));

    const code = "TMB01";
    const hostToken = "host-token-tmb01";
    expect((await post({ action: "host_open", code, hostToken }, "203.0.113.10")).status).toBe(200);

    const joinRes = await post(
      {
        action: "client_send",
        code,
        senderId: "sender_guest",
        payload: { type: "JOIN", playerId: "p_guest", nickname: "Guest" },
      },
      "203.0.113.11",
    );
    expect(joinRes.status).toBe(200);
    const clientToken = String(joinRes.data["clientToken"] ?? "");
    expect(clientToken.length).toBeGreaterThan(0);

    // Host closes room with no eligible polled takeover guest -> writes closed tombstone
    const closeRes = await post({ action: "host_close", code, hostToken }, "203.0.113.10");
    expect(closeRes.status).toBe(200);
    expect(closeRes.data).toEqual({ ok: true, closed: true });
    expect(listMemoryStoreKeysForTests(`room:${code}:`)).toEqual([]);
    expect(listMemoryStoreKeysForTests("closed:")).toContain(`closed:${code}`);

    // Subsequent client_poll, client_send, and host_poll receive HTTP 410 ROOM_CLOSED
    const pollAfterClose = await post(
      { action: "client_poll", code, senderId: "sender_guest", clientToken },
      "203.0.113.11",
    );
    expect(pollAfterClose.status).toBe(410);
    expect(pollAfterClose.data).toEqual({ ok: false, error: "ROOM_CLOSED" });

    const sendAfterClose = await post(
      {
        action: "client_send",
        code,
        senderId: "sender_guest",
        clientToken,
        payload: { type: "SUBMIT_GUESS", playerId: "p_guest", round: 1, guess: "נועה" },
      },
      "203.0.113.11",
    );
    expect(sendAfterClose.status).toBe(410);
    expect(sendAfterClose.data).toEqual({ ok: false, error: "ROOM_CLOSED" });

    const hostPollAfterClose = await post(
      { action: "host_poll", code, hostToken, afterSeq: 0 },
      "203.0.113.10",
    );
    expect(hostPollAfterClose.status).toBe(410);
    expect(hostPollAfterClose.data).toEqual({ ok: false, error: "ROOM_CLOSED" });

    // Just before TTL expiry: still 410 ROOM_CLOSED
    vi.advanceTimersByTime(CLOSED_ROOM_TOMBSTONE_TTL_MS - 1_000);
    const stillClosed = await post(
      { action: "client_poll", code, senderId: "sender_guest", clientToken },
      "203.0.113.11",
    );
    expect(stillClosed.status).toBe(410);
    expect(stillClosed.data).toEqual({ ok: false, error: "ROOM_CLOSED" });

    // After TTL expires: tombstone is cleared and endpoints return 404 ROOM_NOT_FOUND
    vi.advanceTimersByTime(1_000);
    const afterExpiryClientPoll = await post(
      { action: "client_poll", code, senderId: "sender_guest", clientToken },
      "203.0.113.11",
    );
    expect(afterExpiryClientPoll.status).toBe(404);
    expect(afterExpiryClientPoll.data).toEqual({ ok: false, error: "ROOM_NOT_FOUND" });
    expect(listMemoryStoreKeysForTests("closed:")).not.toContain(`closed:${code}`);

    const afterExpiryHostPoll = await post(
      { action: "host_poll", code, hostToken, afterSeq: 0 },
      "203.0.113.10",
    );
    expect(afterExpiryHostPoll.status).toBe(404);
    expect(afterExpiryHostPoll.data).toEqual({ ok: false, error: "ROOM_NOT_FOUND" });
  });

  it("writes a tombstone on host_leave with no eligible guests and clears it when the room code opens again", async () => {
    const code = "TMB02";
    const hostToken = "host-token-tmb02";
    expect((await post({ action: "host_open", code, hostToken }, "203.0.113.20")).status).toBe(200);

    const leaveRes = await post({ action: "host_leave", code, hostToken }, "203.0.113.20");
    expect(leaveRes.status).toBe(200);
    expect(leaveRes.data).toEqual({ ok: true, closed: true });
    expect(listMemoryStoreKeysForTests("closed:")).toContain(`closed:${code}`);

    const pollClosed = await post(
      { action: "host_poll", code, hostToken, afterSeq: 0 },
      "203.0.113.20",
    );
    expect(pollClosed.status).toBe(410);
    expect(pollClosed.data).toEqual({ ok: false, error: "ROOM_CLOSED" });

    // Re-opening the same code clears the tombstone
    const reopenRes = await post(
      { action: "host_open", code, hostToken: "host-token-tmb02-new" },
      "203.0.113.21",
    );
    expect(reopenRes.status).toBe(200);
    expect(listMemoryStoreKeysForTests("closed:")).not.toContain(`closed:${code}`);

    const pollActive = await post(
      { action: "host_poll", code, hostToken: "host-token-tmb02-new", afterSeq: 0 },
      "203.0.113.21",
    );
    expect(pollActive.status).toBe(200);
  });

  it("returns 404 ROOM_NOT_FOUND (not 410) when memory store is cleared to simulate a container restart", async () => {
    const code = "RST01";
    const hostToken = "host-token-rst01";
    expect((await post({ action: "host_open", code, hostToken }, "203.0.113.30")).status).toBe(200);

    const joinRes = await post(
      {
        action: "client_send",
        code,
        senderId: "sender_rst",
        payload: { type: "JOIN", playerId: "p_rst", nickname: "RestartGuest" },
      },
      "203.0.113.31",
    );
    expect(joinRes.status).toBe(200);
    const clientToken = String(joinRes.data["clientToken"] ?? "");

    // Simulate relay container restart (clears memoryStoreMap without writing any tombstone)
    resetMemoryStoreForTests();

    const hostPoll = await post(
      { action: "host_poll", code, hostToken, afterSeq: 0 },
      "203.0.113.30",
    );
    expect(hostPoll.status).toBe(404);
    expect(hostPoll.data).toEqual({ ok: false, error: "ROOM_NOT_FOUND" });

    const clientPoll = await post(
      { action: "client_poll", code, senderId: "sender_rst", clientToken },
      "203.0.113.31",
    );
    expect(clientPoll.status).toBe(404);
    expect(clientPoll.data).toEqual({ ok: false, error: "ROOM_NOT_FOUND" });
  });
});
