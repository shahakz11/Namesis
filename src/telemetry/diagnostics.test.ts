import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as namesMeta from "@/data/namesMeta";
import * as databaseMod from "@/engine/database";
import * as scoringMod from "@/engine/scoring";
import { postRelayJson, postRelayJsonWithTiming } from "@/network/protocol";
import {
  __resetDiagnosticsForTests,
  classifyErrorKind,
  type DiagnosticRecord,
  normalizeDiagnosticError,
  registerDiagnosticSink,
  reportDiagnostic,
} from "@/telemetry/diagnostics";
import { mountNamesisApp } from "@/ui/app";
import {
  type RelayLogRecord,
  setRelayLogLevelForTests,
  setRelayLogSinkForTests,
} from "../../server/relayLogger";
import roomHandler, { resetMemoryStoreForTests, setStoreFactoryForTests } from "../../server/room";

vi.mock("canvas-confetti", () => ({
  default: {
    create: () => Object.assign(vi.fn(), { reset: vi.fn() }),
  },
}));

describe("src/telemetry/diagnostics", () => {
  beforeEach(() => {
    __resetDiagnosticsForTests();
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    resetMemoryStoreForTests();
    setRelayLogSinkForTests(null);
    setRelayLogLevelForTests(null);
  });

  afterEach(() => {
    __resetDiagnosticsForTests();
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    resetMemoryStoreForTests();
    setRelayLogSinkForTests(null);
    setRelayLogLevelForTests(null);
    vi.restoreAllMocks();
  });

  it("normalizes Error, object, string, and exotic values safely", () => {
    const errRecord = normalizeDiagnosticError(new TypeError("Failed to fetch"));
    expect(errRecord).toEqual({
      errorName: "TypeError",
      message: "Failed to fetch",
    });

    const strRecord = normalizeDiagnosticError("plain failure");
    expect(strRecord).toEqual({
      errorName: "Error",
      message: "plain failure",
    });

    const hostile = Object.defineProperty({}, "message", {
      get() {
        throw new Error("getter exploded");
      },
    });
    const hostileRecord = normalizeDiagnosticError(hostile);
    expect(hostileRecord.errorName).toBe("Error");
    expect(hostileRecord.message.length).toBeGreaterThan(0);
  });

  it("classifies common error kinds accurately", () => {
    const abortErr = new Error("The operation was aborted");
    abortErr.name = "AbortError";
    expect(classifyErrorKind(abortErr)).toBe("abort");

    const timeoutErr = new Error("Request timeout");
    timeoutErr.name = "TimeoutError";
    expect(classifyErrorKind(timeoutErr)).toBe("timeout");

    expect(classifyErrorKind(new TypeError("Failed to fetch"))).toBe("network");
    expect(classifyErrorKind(new SyntaxError("Unexpected token"))).toBe("syntax");

    const quotaErr = new Error("Storage quota exceeded");
    quotaErr.name = "QuotaExceededError";
    expect(classifyErrorKind(quotaErr)).toBe("quota");

    const secErr = new Error("Access denied");
    secErr.name = "SecurityError";
    expect(classifyErrorKind(secErr)).toBe("security");
  });

  it("scrubs sensitive values and drops non-allowlisted metadata keys", () => {
    window.localStorage.setItem(
      "namesis_player_session_v1",
      JSON.stringify({
        playerId: "p1",
        roomCode: "ABCDE",
        nickname: "DanaSecret",
        reconnectToken: "rtok_super_secret_987654321",
        savedAt: Date.now(),
      }),
    );

    const captured: DiagnosticRecord[] = [];
    const unsubscribe = registerDiagnosticSink((record) => {
      captured.push(record);
    });

    const err = new Error(
      'Relay failed at https://namesis.app/?room=ABCDE&hostToken=htok_123#lobby for nickname=DanaSecret clientToken="ctok_456" reconnectToken=rtok_super_secret_987654321',
    );

    // Intentionally pass disallowed PII keys via runtime cast to verify allowlist filtering
    const unsafeContext = {
      level: "error" as const,
      failureStage: "relay_fetch",
      country: "IL",
      httpStatus: 503,
      transportMode: "relay",
      errorKind: "network",
      nickname: "DanaSecret",
      roomCode: "ABCDE",
      hostToken: "htok_123",
      clientToken: "ctok_456",
      reconnectToken: "rtok_super_secret_987654321",
      payload: { secret: "raw-guess" },
    };

    const record = reportDiagnostic("network.relay_post", err, unsafeContext);
    unsubscribe();

    expect(record).not.toBeNull();
    expect(captured).toHaveLength(1);
    const emitted = captured[0];
    expect(emitted).toBeDefined();
    expect(emitted?.scope).toBe("network.relay_post");
    expect(emitted?.level).toBe("error");
    expect(emitted?.errorName).toBe("Error");
    expect(Date.parse(emitted?.timestamp ?? "")).not.toBeNaN();

    // Sensitive tokens, nicknames, and room codes must never leak
    const serialized = JSON.stringify(emitted);
    expect(serialized).not.toContain("ABCDE");
    expect(serialized).not.toContain("DanaSecret");
    expect(serialized).not.toContain("htok_123");
    expect(serialized).not.toContain("ctok_456");
    expect(serialized).not.toContain("rtok_super_secret_987654321");
    expect(serialized).not.toContain("raw-guess");

    // Allowlisted keys are retained, disallowed keys are dropped
    expect(emitted?.metadata).toEqual({
      failureStage: "relay_fetch",
      country: "IL",
      httpStatus: 503,
      transportMode: "relay",
      errorKind: "network",
    });
  });

  it("is strictly non-throwing and quiet even when a sink throws", () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const received: DiagnosticRecord[] = [];
    registerDiagnosticSink(() => {
      throw new Error("sink boom");
    });
    registerDiagnosticSink((record) => {
      received.push(record);
    });

    expect(() =>
      reportDiagnostic("ui.test", new Error("recoverable"), { failureStage: "render" }),
    ).not.toThrow();

    expect(received).toHaveLength(1);
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(consoleWarnSpy).not.toHaveBeenCalled();
    expect(consoleLogSpy).not.toHaveBeenCalled();
  });

  it("emits verified diagnostic records from postRelayJson / postRelayJsonWithTiming on abort and network failures", async () => {
    const captured: DiagnosticRecord[] = [];
    registerDiagnosticSink((record) => {
      captured.push(record);
    });

    const abortErr = new Error("Request aborted");
    abortErr.name = "AbortError";
    const abortFetch = vi.fn(async () => {
      throw abortErr;
    });

    const abortResult = await postRelayJsonWithTiming(abortFetch, "/api/room", {
      action: "host_poll",
      hostToken: "htok_secret_abc",
    });
    expect(abortResult.response).toBeNull();

    const networkFetch = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    const networkResponse = await postRelayJson(networkFetch, "/api/room", {
      action: "client_poll",
      clientToken: "ctok_secret_xyz",
    });
    expect(networkResponse).toBeNull();

    expect(captured).toHaveLength(2);
    expect(captured[0]).toMatchObject({
      scope: "network.relay_post",
      errorName: "AbortError",
      metadata: {
        failureStage: "fetch",
        transportMode: "relay",
        errorKind: "abort",
      },
    });
    expect(captured[1]).toMatchObject({
      scope: "network.relay_post",
      errorName: "TypeError",
      metadata: {
        failureStage: "fetch",
        transportMode: "relay",
        errorKind: "network",
      },
    });
  });

  it("emits verified diagnostic records from remote data.gov.il lookup failure in src/engine/database.ts", async () => {
    const captured: DiagnosticRecord[] = [];
    registerDiagnosticSink((record) => {
      captured.push(record);
    });

    const db = databaseMod.createNameDatabase({ דוד: 94200 });
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(
      new TypeError("Failed to fetch data.gov.il"),
    );

    const result = await db.lookupWithFallback("שםנדירמאוד", {
      timeoutMs: 1000,
    });

    expect(result.found).toBe(false);
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      scope: "engine.database.remote_lookup",
      errorName: "TypeError",
      metadata: {
        failureStage: "remote_lookup",
        country: "IL",
        errorKind: "network",
        source: "data_gov_il",
      },
    });
  });

  it("emits verified diagnostic records from src/ui/app.ts on DB preload failure", async () => {
    const captured: DiagnosticRecord[] = [];
    registerDiagnosticSink((record) => {
      captured.push(record);
    });

    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    namesMeta.__resetLoadedNamesDbForTests("IL");
    vi.spyOn(databaseMod, "loadDefaultNameDatabase").mockRejectedValueOnce(
      new Error("Simulated names DB chunk failure"),
    );

    const root = document.createElement("div");
    document.body.appendChild(root);

    const dispose = mountNamesisApp(root, { locale: "en" });

    try {
      const quickPlayBtn = root.querySelector<HTMLButtonElement>("#btn-solo-quick-play");
      expect(quickPlayBtn).not.toBeNull();
      quickPlayBtn?.click();

      // Wait for async DB preload rejection to flush
      await new Promise((resolve) => setTimeout(resolve, 40));

      const preloadDiag = captured.find((r) => r.scope === "ui.db_preload");
      expect(preloadDiag).toBeDefined();
      expect(preloadDiag?.metadata).toMatchObject({
        failureStage: "session_start",
        country: "IL",
      });
    } finally {
      dispose();
      root.remove();
    }
  });

  it("emits verified diagnostic records from src/ui/app.ts on round scoring failure while preserving recovery UI", async () => {
    vi.useFakeTimers();
    const captured: DiagnosticRecord[] = [];
    registerDiagnosticSink((record) => {
      captured.push(record);
    });

    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    namesMeta.__resetLoadedNamesDbForTests("IL");
    vi.spyOn(databaseMod, "loadDefaultNameDatabase").mockResolvedValue(
      databaseMod.createNameDatabase({ דוד: 94200 }),
    );
    vi.spyOn(scoringMod, "scoreRound").mockRejectedValueOnce(
      new Error("Simulated scoring engine crash"),
    );

    const root = document.createElement("div");
    document.body.appendChild(root);

    const dispose = mountNamesisApp(root, { locale: "en" });

    try {
      const quickPlayBtn = root.querySelector<HTMLButtonElement>("#btn-solo-quick-play");
      expect(quickPlayBtn).not.toBeNull();
      quickPlayBtn?.click();
      await vi.advanceTimersByTimeAsync(50);

      const startBtn = root.querySelector<HTMLButtonElement>("#btn-start-game");
      expect(startBtn).not.toBeNull();
      startBtn?.click();

      // Advance past 3s countdown + 45s input round so host finalizes and invokes scoreRound
      await vi.advanceTimersByTimeAsync(60_000);

      const scoringDiag = captured.find((r) => r.scope === "ui.round_scoring");
      expect(scoringDiag).toBeDefined();
      expect(scoringDiag?.level).toBe("error");
      expect(scoringDiag?.metadata).toMatchObject({
        failureStage: "scoring_failed",
        country: "IL",
        phase: "room:finalizing",
      });
    } finally {
      dispose();
      root.remove();
      vi.useRealTimers();
    }
  });

  it("emits structured JSON diagnostics from server/room.ts on store fallback and malformed JSON", async () => {
    const serverLogs: RelayLogRecord[] = [];
    setRelayLogLevelForTests("debug");
    setRelayLogSinkForTests((_line, record) => {
      serverLogs.push(record);
    });

    // 1. Store factory failure falls back cleanly to memoryStore and emits relay.store_fallback
    setStoreFactoryForTests(() => {
      throw new Error("Blobs unavailable with hostToken=htok_secret_999");
    });

    const openReq = new Request("https://namesis.app/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "host_open",
        code: "DIAG1",
        hostToken: "host-token-1234567890",
      }),
    });
    const openRes = await roomHandler(openReq);
    expect(openRes.status).toBe(200);

    const fallbackLog = serverLogs.find((r) => r.event === "relay.store_fallback");
    expect(fallbackLog).toBeDefined();
    expect(JSON.stringify(fallbackLog)).not.toContain("htok_secret_999");

    // 2. Malformed JSON request emits relay.diagnostic and preserves 400 INVALID_JSON contract
    const badReq = new Request("https://namesis.app/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not-valid-json",
    });
    const badRes = await roomHandler(badReq);
    expect(badRes.status).toBe(400);
    const badData = (await badRes.json()) as { ok: boolean; error: string };
    expect(badData).toEqual({ ok: false, error: "INVALID_JSON" });

    const parseDiag = serverLogs.find(
      (r) => r.event === "relay.diagnostic" && r.scope === "server.room.parse_json",
    );
    expect(parseDiag).toBeDefined();
    expect(parseDiag && parseDiag.event === "relay.diagnostic" ? parseDiag.metadata : null).toEqual(
      {
        failureStage: "parse_json",
        errorKind: "syntax",
        errorCode: "INVALID_JSON",
      },
    );
  });
});
