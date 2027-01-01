import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as namesMeta from "@/data/namesMeta";
import * as databaseMod from "@/engine/database";
import * as scoringMod from "@/engine/scoring";
import { postRelayJson, postRelayJsonWithTiming } from "@/network/protocol";
import { loadDailyChallengeState } from "@/network/storage/dailyHistory";
import { parseSoloCareerStats } from "@/network/storage/soloStats";
import { getDailyChallengeStorageKey } from "@/network/storageKeys";
import {
  __resetDiagnosticsForTests,
  classifyErrorKind,
  createDiagnosticTelemetrySink,
  type DiagnosticRecord,
  flushBufferedDiagnosticWarnings,
  initDiagnosticTelemetry,
  MAX_DIAGNOSTIC_TELEMETRY_EVENTS_PER_SESSION,
  normalizeDiagnosticError,
  parseDiagnosticSampleRate,
  registerDiagnosticSink,
  reportDiagnostic,
} from "@/telemetry/diagnostics";
import {
  __resetErrorReporterForTests,
  reportClientError,
  TELEMETRY_ENDPOINT,
} from "@/telemetry/errorReporter";
import { __resetRumForTests } from "@/telemetry/rum";
import { getTelemetrySessionId, setRumScreenPhase } from "@/telemetry/rumState";
import { mountNamesisApp } from "@/ui/app";
import {
  logRelayDiagnostic,
  type RelayLogRecord,
  setRelayLogLevelForTests,
  setRelayLogSinkForTests,
} from "../../server/relayLogger";
import roomHandler, { resetMemoryStoreForTests } from "../../server/room";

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

  it("returns errorKind and requestId from postRelayJsonWithTiming on abort and network failures without emitting network.relay_post", async () => {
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
    expect(abortResult.errorKind).toBe("abort");
    expect(abortResult.requestId).toMatch(/^req_/);

    const networkFetch = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    const networkResult = await postRelayJsonWithTiming(networkFetch, "/api/room", {
      action: "client_poll",
      clientToken: "ctok_secret_xyz",
    });
    expect(networkResult.response).toBeNull();
    expect(networkResult.errorKind).toBe("network");
    expect(networkResult.requestId).toMatch(/^req_/);

    const fireAndForgetResponse = await postRelayJson(abortFetch, "/api/room", {
      action: "host_close",
      hostToken: "htok_secret_abc",
    });
    expect(fireAndForgetResponse).toBeNull();

    // Callers emit a single typed transport diagnostic; helper itself stays silent
    expect(captured).toHaveLength(0);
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
    vi.spyOn(databaseMod, "loadNameDatabaseForCountry").mockRejectedValueOnce(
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
    vi.spyOn(databaseMod, "loadNameDatabaseForCountry").mockResolvedValue(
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

  it("emits structured JSON diagnostics from server/relayLogger.ts and server/room.ts with secret redaction and malformed JSON", async () => {
    const serverLogs: RelayLogRecord[] = [];
    setRelayLogLevelForTests("debug");
    setRelayLogSinkForTests((_line, record) => {
      serverLogs.push(record);
    });

    // 1. Server diagnostic logging redacts sensitive tokens, collapses newlines, and truncates overlong errors
    logRelayDiagnostic(
      "server.room.test_diagnostic",
      new Error(`Relay failure with hostToken=htok_secret_999\nline2 ${"x".repeat(250)}`),
      { failureStage: "diagnostic_check" },
    );

    const diagLog = serverLogs.find(
      (r) => r.event === "relay.diagnostic" && r.scope === "server.room.test_diagnostic",
    );
    expect(diagLog).toBeDefined();
    expect(JSON.stringify(diagLog)).not.toContain("htok_secret_999");
    if (diagLog && diagLog.event === "relay.diagnostic") {
      expect(diagLog.errorMessage).toContain("hostToken=[redacted]");
      expect(diagLog.errorMessage).not.toContain("\n");
      expect(diagLog.errorMessage.length).toBeLessThanOrEqual(200);
      expect(diagLog.errorMessage.endsWith("...")).toBe(true);
    }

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

  it("emits accurate failureStage labels from parseSoloCareerStats and loadDailyChallengeState on malformed JSON", () => {
    const captured: DiagnosticRecord[] = [];
    const unsubscribe = registerDiagnosticSink((record) => {
      captured.push(record);
    });

    try {
      expect(parseSoloCareerStats("{malformed-solo-json")).toBeNull();

      window.localStorage.setItem(getDailyChallengeStorageKey("IL"), "{malformed-daily-json");
      const fallbackDaily = loadDailyChallengeState(1_700_000_000_000, "IL");
      expect(fallbackDaily.history).toEqual({});

      expect(captured).toHaveLength(2);
      expect(captured[0]).toMatchObject({
        scope: "network.storage",
        level: "debug",
        metadata: {
          failureStage: "parse_solo_career_stats",
          errorKind: "syntax",
        },
      });
      expect(captured[1]).toMatchObject({
        scope: "network.storage",
        level: "debug",
        metadata: {
          failureStage: "parse_daily_challenge",
          errorKind: "syntax",
        },
      });
    } finally {
      unsubscribe();
    }
  });
});

async function readBeaconBody(data: BodyInit | null | undefined): Promise<string> {
  if (typeof data === "string") return data;
  if (data instanceof Blob) {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ""));
      reader.onerror = () => reject(reader.error ?? new Error("FileReader failed"));
      reader.readAsText(data);
    });
  }
  return String(data ?? "");
}

describe("diagnostic telemetry sink forwarding", () => {
  const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
  const originalOnLine = Object.getOwnPropertyDescriptor(navigator, "onLine");
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    __resetDiagnosticsForTests();
    __resetErrorReporterForTests();
    __resetRumForTests();
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
  });

  afterEach(() => {
    __resetDiagnosticsForTests();
    __resetErrorReporterForTests();
    __resetRumForTests();
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    vi.restoreAllMocks();
    if (originalSendBeacon) {
      Object.defineProperty(navigator, "sendBeacon", originalSendBeacon);
    } else {
      delete (navigator as { sendBeacon?: unknown }).sendBeacon;
    }
    if (originalOnLine) {
      Object.defineProperty(navigator, "onLine", originalOnLine);
    } else {
      delete (navigator as { onLine?: unknown }).onLine;
    }
    globalThis.fetch = originalFetch;
  });

  it("forwards warn and error records via sendBeacon while dropping debug records", async () => {
    const beacons: Array<{ url: string; data: BodyInit | null | undefined }> = [];
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: vi.fn((url: string, data: BodyInit | null | undefined) => {
        beacons.push({ url, data });
        return true;
      }),
    });

    setRumScreenPhase("room", "input");
    const unsubscribe = registerDiagnosticSink(
      createDiagnosticTelemetrySink({
        warnSampleRate: 1,
        release: "deadbeef1234",
      }),
    );

    try {
      reportDiagnostic("ui.debug_only", new Error("ignore me"), { level: "debug" });
      expect(beacons).toHaveLength(0);

      reportDiagnostic("network.relay_post", new TypeError("Failed to fetch"), {
        level: "warn",
        failureStage: "fetch",
        transportMode: "relay",
        httpStatus: 503,
      });
      reportDiagnostic("ui.round_scoring", new Error("Scoring failed"), {
        level: "error",
        failureStage: "scoring_failed",
        phase: "room:finalizing",
      });

      expect(beacons).toHaveLength(2);
      expect(beacons[0]?.url).toBe(TELEMETRY_ENDPOINT);
      expect(beacons[1]?.url).toBe(TELEMETRY_ENDPOINT);

      const warnPayload = JSON.parse(await readBeaconBody(beacons[0]?.data)) as Record<
        string,
        unknown
      >;
      expect(warnPayload).toMatchObject({
        v: 1,
        kind: "diagnostic",
        scope: "network.relay_post",
        level: "warn",
        name: "TypeError",
        message: "Failed to fetch",
        phase: "room:input",
        release: "deadbeef1234",
        path: "/",
        metadata: {
          failureStage: "fetch",
          transportMode: "relay",
          httpStatus: 503,
        },
      });

      const errorPayload = JSON.parse(await readBeaconBody(beacons[1]?.data)) as Record<
        string,
        unknown
      >;
      expect(errorPayload).toMatchObject({
        v: 1,
        kind: "diagnostic",
        scope: "ui.round_scoring",
        level: "error",
        name: "Error",
        message: "Scoring failed",
        phase: "room:finalizing",
        release: "deadbeef1234",
      });
    } finally {
      unsubscribe();
    }
  });

  it("falls back to keepalive fetch with credentials: omit when sendBeacon is unavailable or returns false", () => {
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: vi.fn(() => false),
    });
    const fetchSpy = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const unsubscribe = registerDiagnosticSink(
      createDiagnosticTelemetrySink({ warnSampleRate: 1 }),
    );
    try {
      reportDiagnostic("storage.save", new Error("QuotaExceeded"), {
        level: "warn",
        storageKind: "localStorage",
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledWith(
        TELEMETRY_ENDPOINT,
        expect.objectContaining({
          method: "POST",
          keepalive: true,
          credentials: "omit",
        }),
      );
    } finally {
      unsubscribe();
    }
  });

  it("applies deterministic per-session sampling for warn while flushing buffered warnings on error", async () => {
    const beacons: Array<{ url: string; data: BodyInit | null | undefined }> = [];
    const sendBeaconSpy = vi.fn((url: string, data: BodyInit | null | undefined) => {
      beacons.push({ url, data });
      return true;
    });
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: sendBeaconSpy,
    });

    // Roll 0.5 >= warnSampleRate 0.25 -> warns are buffered (not sent) unless an error fires
    const unsubDropped = registerDiagnosticSink(
      createDiagnosticTelemetrySink({
        warnSampleRate: 0.25,
        rng: () => 0.5,
      }),
    );
    try {
      reportDiagnostic("net.retry", new Error("Retry 1"), { level: "warn" });
      reportDiagnostic("net.retry", new Error("Retry 2"), { level: "warn" });
      expect(sendBeaconSpy).toHaveBeenCalledTimes(0);

      // When an error fires, buffered pre-failure warnings flush in order ahead of the error
      reportDiagnostic("ui.crash", new Error("Hard failure"), { level: "error" });
      expect(sendBeaconSpy).toHaveBeenCalledTimes(3);

      const payloads = await Promise.all(
        beacons.map(
          async (b) => JSON.parse(await readBeaconBody(b.data)) as Record<string, unknown>,
        ),
      );
      expect(payloads.map((p) => [p["level"], p["message"]])).toEqual([
        ["warn", "Retry 1"],
        ["warn", "Retry 2"],
        ["error", "Hard failure"],
      ]);
      expect(payloads[0]?.["sessionId"]).toBe(getTelemetrySessionId());
      expect(payloads[1]?.["sessionId"]).toBe(getTelemetrySessionId());
      expect(payloads[2]?.["sessionId"]).toBe(getTelemetrySessionId());
    } finally {
      unsubDropped();
    }

    sendBeaconSpy.mockClear();
    beacons.length = 0;

    // Roll 0.1 < warnSampleRate 0.25 -> warns sampled in immediately for entire session
    const unsubKept = registerDiagnosticSink(
      createDiagnosticTelemetrySink({
        warnSampleRate: 0.25,
        rng: () => 0.1,
      }),
    );
    try {
      reportDiagnostic("net.retry", new Error("Retry 1"), { level: "warn" });
      reportDiagnostic("net.retry", new Error("Retry 2"), { level: "warn" });
      expect(sendBeaconSpy).toHaveBeenCalledTimes(2);
    } finally {
      unsubKept();
    }

    expect(parseDiagnosticSampleRate("0.4", 0.25)).toBe(0.4);
    expect(parseDiagnosticSampleRate("-1", 0.25)).toBe(0);
    expect(parseDiagnosticSampleRate("2", 0.25)).toBe(1);
    expect(parseDiagnosticSampleRate("invalid", 0.25)).toBe(0.25);
    expect(parseDiagnosticSampleRate(undefined, 0.25)).toBe(0.25);
  });

  it("bounds unsampled warning breadcrumbs, reserves capacity for terminal errors, and stays within maxEvents", async () => {
    const beacons: Array<{ url: string; data: BodyInit | null | undefined }> = [];
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: vi.fn((url: string, data: BodyInit | null | undefined) => {
        beacons.push({ url, data });
        return true;
      }),
    });

    // maxEvents=3 with buffer capacity 4 -> buffer bounded to maxEvents-1 (2) so error always fits
    const unsubscribe = registerDiagnosticSink(
      createDiagnosticTelemetrySink({
        warnSampleRate: 0.25,
        rng: () => 0.9,
        maxEvents: 3,
        warnBreadcrumbBufferSize: 4,
      }),
    );
    try {
      for (let i = 1; i <= 5; i += 1) {
        reportDiagnostic("network.transport.client", new Error(`Poll warn ${i}`), {
          level: "warn",
          httpStatus: 503,
          roomIdHash: "r_1234567890abcdef",
        });
      }
      // No error yet -> 0 beacons sent
      expect(beacons).toHaveLength(0);

      // Terminal error flushes only the 2 most recent warnings + the error itself (3 total = maxEvents)
      reportDiagnostic("network.transport.client", new Error("Transport offline"), {
        level: "error",
        httpStatus: 503,
        roomIdHash: "r_1234567890abcdef",
        requestId: "req-terminal-01",
      });
      expect(beacons).toHaveLength(3);

      const payloads = await Promise.all(
        beacons.map(
          async (b) => JSON.parse(await readBeaconBody(b.data)) as Record<string, unknown>,
        ),
      );
      expect(payloads.map((p) => p["message"])).toEqual([
        "Poll warn 4",
        "Poll warn 5",
        "Transport offline",
      ]);
      expect((payloads[2]?.["metadata"] as Record<string, unknown>)?.["requestId"]).toBe(
        "req-terminal-01",
      );
    } finally {
      unsubscribe();
    }
  });

  it("does not suppress repeat diagnostics when httpStatus, errorCode, or roomIdHash differs and shares sessionId with errorReporter", async () => {
    const beacons: Array<{ url: string; data: BodyInit | null | undefined }> = [];
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: vi.fn((url: string, data: BodyInit | null | undefined) => {
        beacons.push({ url, data });
        return true;
      }),
    });

    const unsubscribe = registerDiagnosticSink(
      createDiagnosticTelemetrySink({ warnSampleRate: 1 }),
    );
    try {
      reportDiagnostic("network.transport.client", new Error("Relay poll failed"), {
        level: "warn",
        httpStatus: 502,
        errorCode: "BAD_GATEWAY",
        roomIdHash: "r_1111111111111111",
      });
      // Exact duplicate (only attempt differs) -> suppressed
      reportDiagnostic("network.transport.client", new Error("Relay poll failed"), {
        level: "warn",
        httpStatus: 502,
        errorCode: "BAD_GATEWAY",
        roomIdHash: "r_1111111111111111",
        attempt: 2,
      });
      // Different httpStatus -> emitted
      reportDiagnostic("network.transport.client", new Error("Relay poll failed"), {
        level: "warn",
        httpStatus: 504,
        errorCode: "BAD_GATEWAY",
        roomIdHash: "r_1111111111111111",
      });
      // Different errorCode -> emitted
      reportDiagnostic("network.transport.client", new Error("Relay poll failed"), {
        level: "warn",
        httpStatus: 504,
        errorCode: "GATEWAY_TIMEOUT",
        roomIdHash: "r_1111111111111111",
      });
      // Different roomIdHash -> emitted
      reportDiagnostic("network.transport.client", new Error("Relay poll failed"), {
        level: "warn",
        httpStatus: 504,
        errorCode: "GATEWAY_TIMEOUT",
        roomIdHash: "r_2222222222222222",
      });

      expect(beacons).toHaveLength(4);

      // Fatal error reporter uses the exact same ephemeral per-tab sessionId
      reportClientError({ kind: "error", error: new Error("Shared session fatal") });
      expect(beacons).toHaveLength(5);

      const diagPayload = JSON.parse(await readBeaconBody(beacons[0]?.data)) as Record<
        string,
        unknown
      >;
      const fatalPayload = JSON.parse(await readBeaconBody(beacons[4]?.data)) as Record<
        string,
        unknown
      >;
      expect(typeof diagPayload["sessionId"]).toBe("string");
      expect(diagPayload["sessionId"]).toBe(getTelemetrySessionId());
      expect(fatalPayload["sessionId"]).toBe(diagPayload["sessionId"]);
    } finally {
      unsubscribe();
    }
  });

  it("deduplicates identical diagnostics per session and isolates diagnostic cap from fatal reportClientError", () => {
    const sendBeaconSpy = vi.fn(() => true);
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: sendBeaconSpy,
    });

    const unsubscribe = registerDiagnosticSink(
      createDiagnosticTelemetrySink({ warnSampleRate: 1 }),
    );
    try {
      // Duplicate fingerprint (same scope, level, errorName, message, phase) sends only once
      for (let i = 0; i < 5; i += 1) {
        reportDiagnostic("net.poll", new Error("Transient timeout"), {
          level: "warn",
          attempt: i + 1,
        });
      }
      expect(sendBeaconSpy).toHaveBeenCalledTimes(1);

      // Fill up to dedicated per-session diagnostic cap (10 total)
      for (let i = 1; i < MAX_DIAGNOSTIC_TELEMETRY_EVENTS_PER_SESSION + 5; i += 1) {
        reportDiagnostic("net.poll", new Error(`Distinct failure #${i}`), {
          level: "warn",
        });
      }
      expect(sendBeaconSpy).toHaveBeenCalledTimes(MAX_DIAGNOSTIC_TELEMETRY_EVENTS_PER_SESSION);

      // Fatal error reporting uses its own separate quota and is NOT starved
      const sentFatal = reportClientError({
        kind: "error",
        error: new Error("Fatal crash after diagnostic flood"),
      });
      expect(sentFatal).toBe(true);
      expect(sendBeaconSpy).toHaveBeenCalledTimes(MAX_DIAGNOSTIC_TELEMETRY_EVENTS_PER_SESSION + 1);
    } finally {
      unsubscribe();
    }
  });

  it("skips automatic registration in Vitest by default unless allowInTest is true", () => {
    const sendBeaconSpy = vi.fn(() => true);
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: sendBeaconSpy,
    });

    const noopCleanup = initDiagnosticTelemetry({ warnSampleRate: 1 });
    reportDiagnostic("test.quiet", new Error("Should not send in Vitest by default"), {
      level: "error",
    });
    expect(sendBeaconSpy).toHaveBeenCalledTimes(0);
    noopCleanup();

    const activeCleanup = initDiagnosticTelemetry({ allowInTest: true, warnSampleRate: 1 });
    reportDiagnostic("test.active", new Error("Sends when allowInTest is true"), {
      level: "error",
    });
    expect(sendBeaconSpy).toHaveBeenCalledTimes(1);

    activeCleanup();
    reportDiagnostic("test.after_cleanup", new Error("Does not send after cleanup"), {
      level: "error",
    });
    expect(sendBeaconSpy).toHaveBeenCalledTimes(1);
  });

  it("buffers unsampled warnings while offline and preserves fingerprints and session cap until online delivery succeeds", async () => {
    let online = false;
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      get: () => online,
    });
    const beacons: Array<{ url: string; data: BodyInit | null | undefined }> = [];
    const sendBeaconSpy = vi.fn((url: string, data: BodyInit | null | undefined) => {
      beacons.push({ url, data });
      return true;
    });
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: sendBeaconSpy,
    });
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const unsubscribe = registerDiagnosticSink(
      createDiagnosticTelemetrySink({
        warnSampleRate: 0.25,
        rng: () => 0.9,
      }),
    );

    try {
      // Unsampled warnings buffer while offline
      reportDiagnostic("net.retry", new Error("Offline warn 1"), { level: "warn" });
      reportDiagnostic("net.retry", new Error("Offline warn 2"), { level: "warn" });
      // Offline terminal error must NOT flush buffered warnings or burn fingerprint/cap
      reportDiagnostic("net.fatal", new Error("Offline terminal error"), { level: "error" });

      expect(sendBeaconSpy).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();

      // Come back online -> same terminal error flushes buffered warnings ahead of itself
      online = true;
      reportDiagnostic("net.fatal", new Error("Offline terminal error"), { level: "error" });
      expect(sendBeaconSpy).toHaveBeenCalledTimes(3);

      const payloads = await Promise.all(
        beacons.map(
          async (b) => JSON.parse(await readBeaconBody(b.data)) as Record<string, unknown>,
        ),
      );
      expect(payloads.map((p) => [p["level"], p["message"]])).toEqual([
        ["warn", "Offline warn 1"],
        ["warn", "Offline warn 2"],
        ["error", "Offline terminal error"],
      ]);

      // Repeating the now-delivered terminal error is deduplicated
      reportDiagnostic("net.fatal", new Error("Offline terminal error"), { level: "error" });
      expect(sendBeaconSpy).toHaveBeenCalledTimes(3);
    } finally {
      unsubscribe();
    }
  });

  it("does not burn diagnostic fingerprints or session cap when offline or when transport returns false", () => {
    let online = false;
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      get: () => online,
    });
    const sendBeaconSpy = vi.fn(() => true);
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: sendBeaconSpy,
    });
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const unsubscribe = registerDiagnosticSink(
      createDiagnosticTelemetrySink({ warnSampleRate: 1 }),
    );

    try {
      // Exceed MAX_DIAGNOSTIC_TELEMETRY_EVENTS_PER_SESSION while offline
      for (let i = 0; i < MAX_DIAGNOSTIC_TELEMETRY_EVENTS_PER_SESSION + 3; i += 1) {
        reportDiagnostic("net.poll", new Error(`Offline diag ${i}`), { level: "warn" });
      }
      expect(sendBeaconSpy).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();

      // Go online with unavailable transport (sendTelemetryPayload returns false)
      online = true;
      Object.defineProperty(navigator, "sendBeacon", {
        configurable: true,
        value: undefined,
      });
      globalThis.fetch = undefined as unknown as typeof fetch;
      reportDiagnostic("net.poll", new Error("Offline diag 0"), { level: "warn" });

      // Restore transport -> full session cap and previously-offline fingerprints still deliver
      Object.defineProperty(navigator, "sendBeacon", {
        configurable: true,
        value: sendBeaconSpy,
      });
      for (let i = 0; i < MAX_DIAGNOSTIC_TELEMETRY_EVENTS_PER_SESSION; i += 1) {
        reportDiagnostic("net.poll", new Error(`Offline diag ${i}`), { level: "warn" });
      }
      expect(sendBeaconSpy).toHaveBeenCalledTimes(MAX_DIAGNOSTIC_TELEMETRY_EVENTS_PER_SESSION);

      // Additional event is now capped
      reportDiagnostic("net.poll", new Error("Over diagnostic cap"), { level: "warn" });
      expect(sendBeaconSpy).toHaveBeenCalledTimes(MAX_DIAGNOSTIC_TELEMETRY_EVENTS_PER_SESSION);
    } finally {
      unsubscribe();
    }
  });

  it("flushes buffered warning breadcrumbs with matching sessionId when reportClientError fires in an unsampled session", async () => {
    const beacons: Array<{ url: string; data: BodyInit | null | undefined }> = [];
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: vi.fn((url: string, data: BodyInit | null | undefined) => {
        beacons.push({ url, data });
        return true;
      }),
    });

    const unsubscribe = registerDiagnosticSink(
      createDiagnosticTelemetrySink({
        warnSampleRate: 0,
        warnBreadcrumbBufferSize: 5,
        maxEvents: 10,
      }),
    );

    try {
      for (let i = 1; i <= 7; i += 1) {
        reportDiagnostic("network.transport.client", new Error(`Unsampled warn ${i}`), {
          level: "warn",
          attempt: i,
        });
      }
      expect(beacons).toHaveLength(0);

      const sent = reportClientError({
        kind: "error",
        error: new TypeError("Unhandled fatal crash"),
      });
      expect(sent).toBe(true);
      // 5 most recent buffered warnings + 1 fatal client error = 6 payloads
      expect(beacons).toHaveLength(6);

      const payloads = await Promise.all(
        beacons.map(
          async (b) => JSON.parse(await readBeaconBody(b.data)) as Record<string, unknown>,
        ),
      );
      expect(payloads.slice(0, 5).map((p) => p["message"])).toEqual([
        "Unsampled warn 3",
        "Unsampled warn 4",
        "Unsampled warn 5",
        "Unsampled warn 6",
        "Unsampled warn 7",
      ]);
      expect(payloads[5]?.["kind"]).toBe("error");
      expect(payloads[5]?.["message"]).toBe("Unhandled fatal crash");

      const expectedSessionId = getTelemetrySessionId();
      for (const payload of payloads) {
        expect(payload["sessionId"]).toBe(expectedSessionId);
      }

      // Calling flushBufferedDiagnosticWarnings again does not re-send deduplicated warnings
      flushBufferedDiagnosticWarnings();
      expect(beacons).toHaveLength(6);
    } finally {
      unsubscribe();
    }
  });

  it("enforces maxEvents, deduplicates, preserves offline buffer, and never throws in flushBufferedDiagnosticWarnings", async () => {
    let online = false;
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      get: () => online,
    });
    const beacons: Array<{ url: string; data: BodyInit | null | undefined }> = [];
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: vi.fn((url: string, data: BodyInit | null | undefined) => {
        beacons.push({ url, data });
        return true;
      }),
    });

    const unsubscribe = registerDiagnosticSink(
      createDiagnosticTelemetrySink({
        warnSampleRate: 0,
        warnBreadcrumbBufferSize: 5,
        maxEvents: 3,
      }),
    );

    try {
      for (let i = 1; i <= 4; i += 1) {
        reportDiagnostic("net.retry", new Error(`Buffered warn ${i}`), { level: "warn" });
      }
      // Offline flush must be a no-op and preserve the buffer
      expect(() => flushBufferedDiagnosticWarnings()).not.toThrow();
      expect(beacons).toHaveLength(0);

      // Come online -> flushes up to maxBufferedWarnings (min(5, maxEvents - 1) = 2)
      online = true;
      expect(() => flushBufferedDiagnosticWarnings()).not.toThrow();
      expect(beacons).toHaveLength(2);

      const payloads = await Promise.all(
        beacons.map(
          async (b) => JSON.parse(await readBeaconBody(b.data)) as Record<string, unknown>,
        ),
      );
      expect(payloads.map((p) => p["message"])).toEqual(["Buffered warn 3", "Buffered warn 4"]);

      // Re-reporting an already flushed warning is deduplicated
      reportDiagnostic("net.retry", new Error("Buffered warn 4"), { level: "warn" });
      flushBufferedDiagnosticWarnings();
      expect(beacons).toHaveLength(2);

      // Remaining 1 slot in maxEvents (3) allows 1 more warning
      reportDiagnostic("net.retry", new Error("Buffered warn 5"), { level: "warn" });
      reportDiagnostic("net.retry", new Error("Buffered warn 6"), { level: "warn" });
      flushBufferedDiagnosticWarnings();
      expect(beacons).toHaveLength(3);
    } finally {
      unsubscribe();
    }

    // Unsubscribed sink no longer flushes on reportClientError
    __resetErrorReporterForTests();
    expect(reportClientError({ kind: "error", error: new Error("Post-unsub fatal") })).toBe(true);
    expect(beacons).toHaveLength(4);
  });
});
