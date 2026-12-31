import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_RUM_CLS_VALUE,
  MAX_RUM_DURATION_MS,
  MAX_RUM_TRANSPORT_RTT_COUNT,
  MAX_RUM_TS_MS,
  MAX_RUM_VITAL_MS,
} from "../../shared/rum.js";
import { MAX_TELEMETRY_TS_MS } from "../../shared/telemetry.js";
import {
  __getRumQueueSnapshotForTests,
  __resetRumForTests,
  DEFAULT_RUM_ENDPOINT,
  DEFAULT_RUM_SAMPLE_RATE,
  flushRumQueue,
  getRumScreenPhase,
  initRumTelemetry,
  MAX_RUM_QUEUE_SIZE,
  parseRumSampleRate,
  type RumBatchPayload,
  resolveRumEndpoint,
  sanitizeRumEvent,
  sanitizeRumPayload,
  type WebVitalsMetricLike,
  type WebVitalsModuleLike,
} from "./rum";
import {
  formatRumScreenPhase,
  recordChunkLoad,
  recordShardFetch,
  setRumScreenPhase,
} from "./rumState";
import { nowRelativeMs } from "./transport";

async function readBeaconBody(blobOrData: BodyInit | null | undefined): Promise<string> {
  if (typeof blobOrData === "string") {
    return blobOrData;
  }
  if (blobOrData instanceof Blob) {
    if (typeof blobOrData.text === "function") {
      return blobOrData.text();
    }
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ""));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(blobOrData);
    });
  }
  return "";
}

describe("src/telemetry/rum client collector", () => {
  beforeEach(() => {
    __resetRumForTests();
  });

  afterEach(() => {
    __resetRumForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("stays disabled by default in Vitest and stays no-op when endpoint is unset", () => {
    const loadWebVitals = vi.fn();
    const disposeDefault = initRumTelemetry({ endpoint: "/api/rum", sampleRate: 1, loadWebVitals });
    recordChunkLoad("lobby", 42, "ok");
    expect(__getRumQueueSnapshotForTests()).toHaveLength(0);
    expect(loadWebVitals).not.toHaveBeenCalled();
    disposeDefault();

    const disposeNoEndpoint = initRumTelemetry({
      allowInTest: true,
      endpoint: "",
      sampleRate: 1,
      loadWebVitals,
    });
    recordChunkLoad("lobby", 42, "ok");
    expect(__getRumQueueSnapshotForTests()).toHaveLength(0);
    expect(loadWebVitals).not.toHaveBeenCalled();
    disposeNoEndpoint();
  });

  it("parses sample rates and resolves privacy-safe endpoints (stripping query strings)", () => {
    expect(parseRumSampleRate(undefined)).toBe(DEFAULT_RUM_SAMPLE_RATE);
    expect(parseRumSampleRate("")).toBe(DEFAULT_RUM_SAMPLE_RATE);
    expect(parseRumSampleRate("not-a-number")).toBe(DEFAULT_RUM_SAMPLE_RATE);
    expect(parseRumSampleRate("-0.5")).toBe(0);
    expect(parseRumSampleRate("2.5")).toBe(1);
    expect(parseRumSampleRate("0.25")).toBe(0.25);

    expect(resolveRumEndpoint(undefined)).toBeNull();
    expect(resolveRumEndpoint("   ")).toBeNull();
    expect(resolveRumEndpoint("//evil.example/rum")).toBeNull();
    expect(resolveRumEndpoint("javascript:alert(1)")).toBeNull();
    expect(resolveRumEndpoint("/api/rum?room=SECRET&nick=Dana#frag")).toBe("/api/rum");
    expect(resolveRumEndpoint("https://namesis.app/api/rum?room=ABCD")).toBe(
      "https://namesis.app/api/rum",
    );
  });

  it("respects per-session sampling rate", () => {
    const loadWebVitals = vi.fn();

    // Unsampled (rng >= sampleRate)
    const disposeUnsampled = initRumTelemetry({
      allowInTest: true,
      endpoint: "/api/rum",
      sampleRate: 0.1,
      rng: () => 0.25,
      scheduleIdle: (cb) => {
        cb();
        return () => {};
      },
      loadWebVitals,
    });
    recordChunkLoad("lobby", 20, "ok");
    expect(__getRumQueueSnapshotForTests()).toHaveLength(0);
    expect(loadWebVitals).not.toHaveBeenCalled();
    disposeUnsampled();

    // Sampled (rng < sampleRate)
    const disposeSampled = initRumTelemetry({
      allowInTest: true,
      endpoint: "/api/rum",
      sampleRate: 0.1,
      rng: () => 0.05,
      scheduleIdle: (cb) => {
        cb();
        return () => {};
      },
      loadWebVitals: async () => ({
        onLCP: vi.fn(),
        onINP: vi.fn(),
        onCLS: vi.fn(),
        onFCP: vi.fn(),
        onTTFB: vi.fn(),
      }),
    });
    recordChunkLoad("lobby", 20, "ok");
    expect(__getRumQueueSnapshotForTests()).toHaveLength(1);
    disposeSampled();
  });

  it("dynamically subscribes to all 5 Core Web Vitals and tags events with coarse screen phase", async () => {
    const callbacks: Record<string, (metric: WebVitalsMetricLike) => void> = {};
    const mockVitalsModule: WebVitalsModuleLike = {
      onLCP: vi.fn((cb) => {
        callbacks["LCP"] = cb;
      }),
      onINP: vi.fn((cb) => {
        callbacks["INP"] = cb;
      }),
      onCLS: vi.fn((cb) => {
        callbacks["CLS"] = cb;
      }),
      onFCP: vi.fn((cb) => {
        callbacks["FCP"] = cb;
      }),
      onTTFB: vi.fn((cb) => {
        callbacks["TTFB"] = cb;
      }),
    };

    const dispose = initRumTelemetry({
      allowInTest: true,
      endpoint: "/api/rum",
      sampleRate: 1,
      sessionId: "sess_test_123456",
      scheduleIdle: (cb) => {
        cb();
        return () => {};
      },
      loadWebVitals: async () => mockVitalsModule,
    });

    await vi.waitFor(() => {
      expect(mockVitalsModule.onLCP).toHaveBeenCalledTimes(1);
      expect(mockVitalsModule.onINP).toHaveBeenCalledTimes(1);
      expect(mockVitalsModule.onCLS).toHaveBeenCalledTimes(1);
      expect(mockVitalsModule.onFCP).toHaveBeenCalledTimes(1);
      expect(mockVitalsModule.onTTFB).toHaveBeenCalledTimes(1);
    });

    expect(getRumScreenPhase()).toBe("home");
    callbacks["LCP"]?.({
      name: "LCP",
      value: 1420.567,
      rating: "good",
      delta: 1420.567,
      navigationType: "navigate",
    });

    setRumScreenPhase("room", "results");
    expect(getRumScreenPhase()).toBe("room:results");
    expect(formatRumScreenPhase("home", "lobby")).toBe("home");

    callbacks["CLS"]?.({
      name: "CLS",
      value: 0.04128,
      rating: "good",
      delta: 0.04128,
    });
    recordChunkLoad("results", 88.456, "ok");
    recordShardFetch("IL", 34.123, "ok", 200);

    const queue = __getRumQueueSnapshotForTests();
    expect(queue).toHaveLength(4);
    expect(queue[0]).toMatchObject({
      kind: "vital",
      name: "LCP",
      value: 1420.57,
      rating: "good",
      delta: 1420.57,
      navigationType: "navigate",
      phase: "home",
    });
    expect(queue[1]).toMatchObject({
      kind: "vital",
      name: "CLS",
      value: 0.0413,
      rating: "good",
      phase: "room:results",
    });
    expect(queue[2]).toMatchObject({
      kind: "chunk",
      chunk: "results",
      durationMs: 88.46,
      outcome: "ok",
      phase: "room:results",
    });
    expect(queue[3]).toMatchObject({
      kind: "shard",
      country: "IL",
      durationMs: 34.12,
      outcome: "ok",
      httpStatus: 200,
      phase: "room:results",
    });

    dispose();
  });

  it("strips disallowed PII fields during sanitization before sending", () => {
    const cleanedVital = sanitizeRumEvent({
      kind: "vital",
      name: "INP",
      value: 120,
      rating: "good",
      phase: "room:input",
      ts: 500,
      nickname: "Dana",
      roomCode: "ABC12",
      url: "https://namesis.app/?room=ABC12",
      userAgent: "Mozilla/5.0",
      entries: [{ name: "https://namesis.app/?room=ABC12" }],
    });
    expect(cleanedVital).toEqual({
      kind: "vital",
      name: "INP",
      value: 120,
      rating: "good",
      phase: "room:input",
      ts: 500,
    });

    const payload = sanitizeRumPayload({
      sessionId: "sess_clean_9999",
      deviceClass: "mobile",
      connectionType: "4g",
      events: [
        {
          kind: "shard",
          country: "US",
          durationMs: 55,
          outcome: "ok",
          httpStatus: 200,
          phase: "room:results",
          ts: 1200,
          rawName: "Mary",
          nickname: "SecretPlayer",
          roomCode: "XYZZY",
        },
      ],
    });
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain("Mary");
    expect(serialized).not.toContain("SecretPlayer");
    expect(serialized).not.toContain("XYZZY");
    expect(serialized).not.toContain("userAgent");
  });

  it("flushes batched payloads via navigator.sendBeacon on visibilitychange (hidden) and pagehide", async () => {
    const sendBeaconMock = vi.fn((_url: string, _data?: BodyInit | null) => true);
    Object.defineProperty(navigator, "sendBeacon", {
      value: sendBeaconMock,
      configurable: true,
      writable: true,
    });
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const dispose = initRumTelemetry({
      allowInTest: true,
      endpoint: "/api/rum",
      sampleRate: 1,
      sessionId: "sess_beacon_1234",
      scheduleIdle: () => () => {},
    });

    setRumScreenPhase("room", "lobby");
    recordChunkLoad("lobby", 51.2, "ok");

    Object.defineProperty(document, "visibilityState", {
      value: "hidden",
      configurable: true,
    });
    document.dispatchEvent(new Event("visibilitychange"));

    expect(sendBeaconMock).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(sendBeaconMock.mock.calls[0]?.[0]).toBe("/api/rum");

    const parsed = JSON.parse(
      await readBeaconBody(sendBeaconMock.mock.calls[0]?.[1]),
    ) as RumBatchPayload;
    expect(parsed.v).toBe(1);
    expect(parsed.sessionId).toBe("sess_beacon_1234");
    expect(parsed.events).toHaveLength(1);
    expect(parsed.events[0]).toMatchObject({
      kind: "chunk",
      chunk: "lobby",
      durationMs: 51.2,
      outcome: "ok",
      phase: "room:lobby",
    });

    // Queue is now empty, so a subsequent pagehide does not send an empty beacon
    window.dispatchEvent(new Event("pagehide"));
    expect(sendBeaconMock).toHaveBeenCalledTimes(1);

    // Enqueue another event and flush on pagehide
    recordShardFetch("US", 25, "http_error", 503);
    window.dispatchEvent(new Event("pagehide"));
    expect(sendBeaconMock).toHaveBeenCalledTimes(2);

    dispose();
  });

  it("falls back to fetch with keepalive: true when sendBeacon is unavailable or returns false", () => {
    Object.defineProperty(navigator, "sendBeacon", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 202 })));
    vi.stubGlobal("fetch", fetchMock);

    const dispose = initRumTelemetry({
      allowInTest: true,
      endpoint: "/api/rum",
      sampleRate: 1,
      sessionId: "sess_fetch_1234",
      scheduleIdle: () => () => {},
    });

    recordChunkLoad("modals", 14.5, "ok");
    flushRumQueue();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/rum",
      expect.objectContaining({
        method: "POST",
        keepalive: true,
        credentials: "omit",
        headers: { "Content-Type": "application/json" },
      }),
    );

    // Also verify fallback when sendBeacon returns false
    Object.defineProperty(navigator, "sendBeacon", {
      value: vi.fn(() => false),
      configurable: true,
      writable: true,
    });
    recordChunkLoad("audio", 12, "error");
    flushRumQueue();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    dispose();
  });

  it("silently swallows dynamic import and transport failures without throwing", async () => {
    Object.defineProperty(navigator, "sendBeacon", {
      value: vi.fn(() => {
        throw new Error("sendBeacon blocked");
      }),
      configurable: true,
      writable: true,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("Offline"))),
    );

    const dispose = initRumTelemetry({
      allowInTest: true,
      endpoint: "/api/rum",
      sampleRate: 1,
      scheduleIdle: (cb) => {
        cb();
        return () => {};
      },
      loadWebVitals: () => Promise.reject(new Error("Chunk failed")),
    });

    await Promise.resolve();
    expect(() => {
      recordChunkLoad("podium", 30, "ok");
      flushRumQueue();
    }).not.toThrow();

    dispose();
  });

  it("defaults to /api/rum in production builds when VITE_RUM_ENDPOINT and options.endpoint are unset", async () => {
    expect(DEFAULT_RUM_ENDPOINT).toBe("/api/rum");
    vi.stubEnv("PROD", true);
    vi.stubEnv("VITE_RUM_ENDPOINT", undefined);

    const sendBeaconMock = vi.fn((_url: string, _data?: BodyInit | null) => true);
    Object.defineProperty(navigator, "sendBeacon", {
      value: sendBeaconMock,
      configurable: true,
      writable: true,
    });
    const mockVitalsModule: WebVitalsModuleLike = {
      onLCP: vi.fn(),
      onINP: vi.fn(),
      onCLS: vi.fn(),
      onFCP: vi.fn(),
      onTTFB: vi.fn(),
    };
    const loadWebVitals = vi.fn(async () => mockVitalsModule);

    // Still disabled in Vitest without allowInTest even when PROD === true
    const disposeInVitest = initRumTelemetry({
      sampleRate: 1,
      scheduleIdle: (cb) => {
        cb();
        return () => {};
      },
      loadWebVitals,
    });
    recordChunkLoad("lobby", 15, "ok");
    expect(__getRumQueueSnapshotForTests()).toHaveLength(0);
    expect(loadWebVitals).not.toHaveBeenCalled();
    disposeInVitest();

    // Active in production when allowed in test
    const dispose = initRumTelemetry({
      allowInTest: true,
      sampleRate: 1,
      sessionId: "sess_prod_default1",
      scheduleIdle: (cb) => {
        cb();
        return () => {};
      },
      loadWebVitals,
    });

    await vi.waitFor(() => {
      expect(loadWebVitals).toHaveBeenCalledTimes(1);
      expect(mockVitalsModule.onLCP).toHaveBeenCalledTimes(1);
    });

    recordChunkLoad("lobby", 32, "ok");
    recordShardFetch("IL", 18, "ok", 200);
    expect(__getRumQueueSnapshotForTests()).toHaveLength(2);

    flushRumQueue();
    expect(sendBeaconMock).toHaveBeenCalledTimes(1);
    expect(sendBeaconMock.mock.calls[0]?.[0]).toBe(DEFAULT_RUM_ENDPOINT);

    dispose();
  });

  it("preserves explicit opt-out in production builds via empty string, 'off', or options.endpoint: null", () => {
    vi.stubEnv("PROD", true);

    const sendBeaconMock = vi.fn((_url: string, _data?: BodyInit | null) => true);
    Object.defineProperty(navigator, "sendBeacon", {
      value: sendBeaconMock,
      configurable: true,
      writable: true,
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const loadWebVitals = vi.fn();

    // VITE_RUM_ENDPOINT="" disables RUM in production
    vi.stubEnv("VITE_RUM_ENDPOINT", "");
    const disposeEmpty = initRumTelemetry({
      allowInTest: true,
      sampleRate: 1,
      scheduleIdle: (cb) => {
        cb();
        return () => {};
      },
      loadWebVitals,
    });
    recordChunkLoad("lobby", 20, "ok");
    flushRumQueue();
    expect(__getRumQueueSnapshotForTests()).toHaveLength(0);
    expect(loadWebVitals).not.toHaveBeenCalled();
    expect(sendBeaconMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    disposeEmpty();

    // VITE_RUM_ENDPOINT="off" disables RUM in production
    vi.stubEnv("VITE_RUM_ENDPOINT", "off");
    const disposeOff = initRumTelemetry({
      allowInTest: true,
      sampleRate: 1,
      scheduleIdle: (cb) => {
        cb();
        return () => {};
      },
      loadWebVitals,
    });
    recordShardFetch("US", 25, "ok", 200);
    flushRumQueue();
    expect(__getRumQueueSnapshotForTests()).toHaveLength(0);
    expect(loadWebVitals).not.toHaveBeenCalled();
    expect(sendBeaconMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    disposeOff();

    // options.endpoint: null disables RUM even when VITE_RUM_ENDPOINT is set or unset
    vi.stubEnv("VITE_RUM_ENDPOINT", undefined);
    const disposeNull = initRumTelemetry({
      allowInTest: true,
      endpoint: null,
      sampleRate: 1,
      scheduleIdle: (cb) => {
        cb();
        return () => {};
      },
      loadWebVitals,
    });
    recordChunkLoad("results", 10, "ok");
    flushRumQueue();
    expect(__getRumQueueSnapshotForTests()).toHaveLength(0);
    expect(loadWebVitals).not.toHaveBeenCalled();
    expect(sendBeaconMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    disposeNull();
  });

  it("allows custom endpoint overrides via VITE_RUM_ENDPOINT or options.endpoint in production", () => {
    vi.stubEnv("PROD", true);
    vi.stubEnv("VITE_RUM_ENDPOINT", "https://rum.example.com/ingest?token=secret");

    const sendBeaconMock = vi.fn((_url: string, _data?: BodyInit | null) => true);
    Object.defineProperty(navigator, "sendBeacon", {
      value: sendBeaconMock,
      configurable: true,
      writable: true,
    });

    const disposeEnvOverride = initRumTelemetry({
      allowInTest: true,
      sampleRate: 1,
      sessionId: "sess_custom_env_1",
      scheduleIdle: () => () => {},
    });
    recordChunkLoad("modals", 15, "ok");
    flushRumQueue();
    expect(sendBeaconMock).toHaveBeenCalledTimes(1);
    expect(sendBeaconMock.mock.calls[0]?.[0]).toBe("https://rum.example.com/ingest");
    disposeEnvOverride();

    const disposeOptionOverride = initRumTelemetry({
      allowInTest: true,
      endpoint: "/custom/rum",
      sampleRate: 1,
      sessionId: "sess_custom_opt_1",
      scheduleIdle: () => () => {},
    });
    recordChunkLoad("audio", 12, "ok");
    flushRumQueue();
    expect(sendBeaconMock).toHaveBeenCalledTimes(2);
    expect(sendBeaconMock.mock.calls[1]?.[0]).toBe("/custom/rum");
    disposeOptionOverride();
  });

  it("stays a silent no-op in non-production runs when no endpoint is supplied", () => {
    vi.stubEnv("PROD", false);
    vi.stubEnv("VITE_RUM_ENDPOINT", undefined);

    const sendBeaconMock = vi.fn((_url: string, _data?: BodyInit | null) => true);
    Object.defineProperty(navigator, "sendBeacon", {
      value: sendBeaconMock,
      configurable: true,
      writable: true,
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const loadWebVitals = vi.fn();

    const dispose = initRumTelemetry({
      allowInTest: true,
      sampleRate: 1,
      scheduleIdle: (cb) => {
        cb();
        return () => {};
      },
      loadWebVitals,
    });
    recordChunkLoad("lobby", 20, "ok");
    recordShardFetch("IL", 15, "ok", 200);
    flushRumQueue();

    expect(__getRumQueueSnapshotForTests()).toHaveLength(0);
    expect(loadWebVitals).not.toHaveBeenCalled();
    expect(sendBeaconMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();

    dispose();
  });

  it("sanitizes transport_rtt summary events and strips disallowed fields", () => {
    const valid = sanitizeRumEvent({
      kind: "transport_rtt",
      role: "client",
      mode: "peer",
      metric: "heartbeat",
      count: 5,
      minMs: 10.123,
      maxMs: 99.987,
      avgMs: 42.555,
      p95Ms: 95.111,
      phase: "room:input",
      ts: 1234,
      roomCode: "ABCDE",
      nickname: "Dana",
    });

    expect(valid).toEqual({
      kind: "transport_rtt",
      role: "client",
      mode: "peer",
      metric: "heartbeat",
      count: 5,
      minMs: 10.12,
      maxMs: 99.99,
      avgMs: 42.56,
      p95Ms: 95.11,
      phase: "room:input",
      ts: 1234,
    });

    expect(
      sanitizeRumEvent({
        kind: "transport_rtt",
        role: "client",
        mode: "peer",
        metric: "heartbeat",
        count: 0,
        minMs: 10,
        maxMs: 20,
        avgMs: 15,
        p95Ms: 20,
        phase: "home",
      }),
    ).toBeNull();

    expect(
      sanitizeRumEvent({
        kind: "transport_rtt",
        role: "client",
        mode: "peer",
        metric: "heartbeat",
        count: 2,
        minMs: 50,
        maxMs: 10,
        avgMs: 30,
        p95Ms: 50,
        phase: "home",
      }),
    ).toBeNull();
  });

  it("flushes final LCP, INP, and CLS metrics on mobile visibilitychange to hidden with zero stranded vitals", async () => {
    const sendBeaconMock = vi.fn((_url: string, _data?: BodyInit | null) => true);
    Object.defineProperty(navigator, "sendBeacon", {
      value: sendBeaconMock,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      configurable: true,
    });

    const vitalsListeners: Array<() => void> = [];
    const registerHiddenMetric = (
      cb: (metric: WebVitalsMetricLike) => void,
      metric: WebVitalsMetricLike,
    ) => {
      const listener = () => {
        if (document.visibilityState === "hidden") {
          cb(metric);
        }
      };
      document.addEventListener("visibilitychange", listener);
      vitalsListeners.push(() => {
        document.removeEventListener("visibilitychange", listener);
      });
    };

    let lateClsCallback: ((metric: WebVitalsMetricLike) => void) | undefined;
    const mockVitalsModule: WebVitalsModuleLike = {
      onLCP: vi.fn((cb) => {
        registerHiddenMetric(cb, {
          name: "LCP",
          value: 2100.4,
          rating: "good",
          delta: 2100.4,
          navigationType: "navigate",
        });
      }),
      onINP: vi.fn((cb) => {
        registerHiddenMetric(cb, {
          name: "INP",
          value: 145.2,
          rating: "good",
          delta: 145.2,
        });
      }),
      onCLS: vi.fn((cb) => {
        lateClsCallback = cb;
        registerHiddenMetric(cb, {
          name: "CLS",
          value: 0.032,
          rating: "good",
          delta: 0.032,
        });
      }),
      onFCP: vi.fn(),
      onTTFB: vi.fn(),
    };

    let runIdle: (() => void) | undefined;
    const dispose = initRumTelemetry({
      allowInTest: true,
      endpoint: "/api/rum",
      sampleRate: 1,
      sessionId: "sess_mobile_vis1",
      scheduleIdle: (cb) => {
        runIdle = cb;
        return () => {};
      },
      loadWebVitals: async () => mockVitalsModule,
    });

    try {
      // Simulate deferred idle loading of web-vitals after initRumTelemetry registered visibilitychange
      runIdle?.();
      await vi.waitFor(() => {
        expect(mockVitalsModule.onLCP).toHaveBeenCalledTimes(1);
        expect(mockVitalsModule.onINP).toHaveBeenCalledTimes(1);
        expect(mockVitalsModule.onCLS).toHaveBeenCalledTimes(1);
      });

      // Transition to hidden (mobile backgrounding)
      Object.defineProperty(document, "visibilityState", {
        value: "hidden",
        configurable: true,
      });
      document.dispatchEvent(new Event("visibilitychange"));

      expect(__getRumQueueSnapshotForTests()).toHaveLength(0);
      expect(sendBeaconMock).toHaveBeenCalled();

      const flushedNames: string[] = [];
      for (const call of sendBeaconMock.mock.calls) {
        const body = JSON.parse(await readBeaconBody(call[1])) as RumBatchPayload;
        for (const ev of body.events) {
          if (ev.kind === "vital") {
            flushedNames.push(ev.name);
          }
        }
      }
      expect(flushedNames).toEqual(expect.arrayContaining(["LCP", "INP", "CLS"]));

      // Even if a vital fires asynchronously after visibilityState is already hidden, recordVital flushes immediately
      const callsBeforeLate = sendBeaconMock.mock.calls.length;
      lateClsCallback?.({
        name: "CLS",
        value: 0.055,
        rating: "good",
        delta: 0.023,
      });
      expect(__getRumQueueSnapshotForTests()).toHaveLength(0);
      expect(sendBeaconMock.mock.calls.length).toBe(callsBeforeLate + 1);
    } finally {
      for (const remove of vitalsListeners) {
        remove();
      }
      dispose();
    }
  });

  it("populates sanitized release from __NAMESIS_RELEASE__ in sanitizeRumPayload and flushRumQueue", async () => {
    vi.stubGlobal("__NAMESIS_RELEASE__", "sha-2026.12.30_ab12cd");

    const sanitized = sanitizeRumPayload({
      sessionId: "sess_release_1234",
      deviceClass: "mobile",
      connectionType: "4g",
      events: [
        {
          kind: "chunk",
          chunk: "lobby",
          durationMs: 22,
          outcome: "ok",
          phase: "home",
          ts: 100,
        },
      ],
    });
    expect(sanitized?.release).toBe("sha-2026.12.30_ab12cd");

    // Invalid or reserved release strings fall back to "dev"
    const invalidRelease = sanitizeRumPayload({
      sessionId: "sess_release_1234",
      release: "bad/release?query=1",
      deviceClass: "desktop",
      connectionType: "unknown",
      events: [
        {
          kind: "chunk",
          chunk: "lobby",
          durationMs: 22,
          outcome: "ok",
          phase: "home",
          ts: 100,
        },
      ],
    });
    expect(invalidRelease?.release).toBe("dev");

    const reservedRelease = sanitizeRumPayload({
      sessionId: "sess_release_1234",
      release: "__proto__",
      deviceClass: "desktop",
      connectionType: "unknown",
      events: [
        {
          kind: "chunk",
          chunk: "lobby",
          durationMs: 22,
          outcome: "ok",
          phase: "home",
          ts: 100,
        },
      ],
    });
    expect(reservedRelease?.release).toBe("dev");

    const sendBeaconMock = vi.fn((_url: string, _data?: BodyInit | null) => true);
    Object.defineProperty(navigator, "sendBeacon", {
      value: sendBeaconMock,
      configurable: true,
      writable: true,
    });

    const dispose = initRumTelemetry({
      allowInTest: true,
      endpoint: "/api/rum",
      sampleRate: 1,
      sessionId: "sess_release_flush1",
      scheduleIdle: () => () => {},
    });

    recordChunkLoad("results", 35, "ok");
    flushRumQueue();

    expect(sendBeaconMock).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(
      await readBeaconBody(sendBeaconMock.mock.calls[0]?.[1]),
    ) as RumBatchPayload;
    expect(parsed.release).toBe("sha-2026.12.30_ab12cd");

    dispose();
  });

  it("clamps relative timestamps exceeding 24 hours in sanitizeRumEvent", () => {
    const clamped = sanitizeRumEvent({
      kind: "chunk",
      chunk: "lobby",
      durationMs: 40,
      outcome: "ok",
      phase: "home",
      ts: 86_400_000 * 3 + 500,
    });
    expect(clamped?.ts).toBe(MAX_RUM_TS_MS);
  });

  it("clamps oversized vital, chunk, shard, and transport_rtt metrics to shared bounds and rejects reserved chunk names", () => {
    const oversizedLcp = sanitizeRumEvent({
      kind: "vital",
      name: "LCP",
      value: MAX_RUM_VITAL_MS + 50_000,
      delta: MAX_RUM_VITAL_MS + 25_000,
      rating: "poor",
      phase: "home",
      ts: 1000,
    });
    expect(oversizedLcp).toMatchObject({
      kind: "vital",
      name: "LCP",
      value: MAX_RUM_VITAL_MS,
      delta: MAX_RUM_VITAL_MS,
    });

    const oversizedCls = sanitizeRumEvent({
      kind: "vital",
      name: "CLS",
      value: MAX_RUM_CLS_VALUE + 42.1234,
      delta: MAX_RUM_CLS_VALUE + 10.5,
      rating: "poor",
      phase: "home",
      ts: 1000,
    });
    expect(oversizedCls).toMatchObject({
      kind: "vital",
      name: "CLS",
      value: MAX_RUM_CLS_VALUE,
      delta: MAX_RUM_CLS_VALUE,
    });

    const oversizedChunk = sanitizeRumEvent({
      kind: "chunk",
      chunk: "results",
      durationMs: MAX_RUM_DURATION_MS + 99_999,
      outcome: "ok",
      phase: "room:results",
      ts: 1000,
    });
    expect(oversizedChunk).toMatchObject({
      kind: "chunk",
      chunk: "results",
      durationMs: MAX_RUM_DURATION_MS,
    });

    for (const reserved of ["__proto__", "constructor", "prototype"]) {
      expect(
        sanitizeRumEvent({
          kind: "chunk",
          chunk: reserved,
          durationMs: 25,
          outcome: "ok",
          phase: "home",
          ts: 1000,
        }),
      ).toBeNull();
    }

    const oversizedShard = sanitizeRumEvent({
      kind: "shard",
      country: "IL",
      durationMs: MAX_RUM_DURATION_MS + 12_345,
      outcome: "ok",
      httpStatus: 200,
      phase: "room:results",
      ts: 1000,
    });
    expect(oversizedShard).toMatchObject({
      kind: "shard",
      country: "IL",
      durationMs: MAX_RUM_DURATION_MS,
    });

    const oversizedRtt = sanitizeRumEvent({
      kind: "transport_rtt",
      role: "host",
      mode: "relay",
      metric: "relay",
      count: 10,
      minMs: MAX_RUM_DURATION_MS + 1_000,
      maxMs: MAX_RUM_DURATION_MS + 50_000,
      avgMs: MAX_RUM_DURATION_MS + 20_000,
      p95Ms: MAX_RUM_DURATION_MS + 40_000,
      phase: "room:input",
      ts: 1000,
    });
    expect(oversizedRtt).toMatchObject({
      kind: "transport_rtt",
      minMs: MAX_RUM_DURATION_MS,
      maxMs: MAX_RUM_DURATION_MS,
      avgMs: MAX_RUM_DURATION_MS,
      p95Ms: MAX_RUM_DURATION_MS,
    });

    // Count above shared upper bound is still rejected
    expect(
      sanitizeRumEvent({
        kind: "transport_rtt",
        role: "client",
        mode: "peer",
        metric: "heartbeat",
        count: MAX_RUM_TRANSPORT_RTT_COUNT + 1,
        minMs: 10,
        maxMs: 20,
        avgMs: 15,
        p95Ms: 20,
        phase: "home",
      }),
    ).toBeNull();
  });

  it("clamps nowRelativeMs to MAX_TELEMETRY_TS_MS while keeping RUM ts clamped to 24h MAX_RUM_TS_MS", () => {
    vi.spyOn(performance, "now").mockReturnValue(MAX_TELEMETRY_TS_MS + 123_456);
    expect(nowRelativeMs()).toBe(MAX_TELEMETRY_TS_MS);

    const rumEvent = sanitizeRumEvent({
      kind: "chunk",
      chunk: "lobby",
      durationMs: 15,
      outcome: "ok",
      phase: "home",
    });
    expect(rumEvent?.ts).toBe(MAX_RUM_TS_MS);
  });

  it("defers web-vitals loading while offline and loads once with all 5 listeners on online recovery", async () => {
    const originalOnLine = Object.getOwnPropertyDescriptor(navigator, "onLine");
    let online = false;
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      get: () => online,
    });

    const mockVitalsModule: WebVitalsModuleLike = {
      onLCP: vi.fn(),
      onINP: vi.fn(),
      onCLS: vi.fn(),
      onFCP: vi.fn(),
      onTTFB: vi.fn(),
    };
    const loadWebVitals = vi.fn(async () => mockVitalsModule);

    let dispose: (() => void) | null = null;
    try {
      dispose = initRumTelemetry({
        allowInTest: true,
        endpoint: "/api/rum",
        sampleRate: 1,
        sessionId: "sess_offline_boot1",
        scheduleIdle: (cb) => {
          cb();
          return () => {};
        },
        loadWebVitals,
      });

      // Must not attempt to import web-vitals while offline
      await Promise.resolve();
      expect(loadWebVitals).not.toHaveBeenCalled();

      // Transition to online -> loads web-vitals once and attaches all 5 listeners
      online = true;
      window.dispatchEvent(new Event("online"));

      await vi.waitFor(() => {
        expect(loadWebVitals).toHaveBeenCalledTimes(1);
        expect(mockVitalsModule.onLCP).toHaveBeenCalledTimes(1);
        expect(mockVitalsModule.onINP).toHaveBeenCalledTimes(1);
        expect(mockVitalsModule.onCLS).toHaveBeenCalledTimes(1);
        expect(mockVitalsModule.onFCP).toHaveBeenCalledTimes(1);
        expect(mockVitalsModule.onTTFB).toHaveBeenCalledTimes(1);
      });

      // Subsequent online events must not reload web-vitals
      window.dispatchEvent(new Event("online"));
      await Promise.resolve();
      expect(loadWebVitals).toHaveBeenCalledTimes(1);
    } finally {
      dispose?.();
      if (originalOnLine) {
        Object.defineProperty(navigator, "onLine", originalOnLine);
      } else {
        delete (navigator as { onLine?: unknown }).onLine;
      }
    }
  });

  it("cleans up deferred online listener in dispose() and defers when going offline before idle runs", async () => {
    const originalOnLine = Object.getOwnPropertyDescriptor(navigator, "onLine");
    let online = false;
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      get: () => online,
    });

    const loadWebVitals = vi.fn(async () => ({
      onLCP: vi.fn(),
      onINP: vi.fn(),
      onCLS: vi.fn(),
      onFCP: vi.fn(),
      onTTFB: vi.fn(),
    }));

    try {
      const disposeOffline = initRumTelemetry({
        allowInTest: true,
        endpoint: "/api/rum",
        sampleRate: 1,
        sessionId: "sess_offline_disp1",
        scheduleIdle: (cb) => {
          cb();
          return () => {};
        },
        loadWebVitals,
      });

      // Dispose before going online -> listener must be removed
      disposeOffline();
      online = true;
      window.dispatchEvent(new Event("online"));
      await Promise.resolve();
      expect(loadWebVitals).not.toHaveBeenCalled();

      // Start online, go offline before idle callback runs -> defers until next online event
      let runIdle: (() => void) | undefined;
      const disposeDelayed = initRumTelemetry({
        allowInTest: true,
        endpoint: "/api/rum",
        sampleRate: 1,
        sessionId: "sess_offline_race1",
        scheduleIdle: (cb) => {
          runIdle = cb;
          return () => {};
        },
        loadWebVitals,
      });

      online = false;
      runIdle?.();
      await Promise.resolve();
      expect(loadWebVitals).not.toHaveBeenCalled();

      online = true;
      window.dispatchEvent(new Event("online"));
      runIdle?.();
      await vi.waitFor(() => {
        expect(loadWebVitals).toHaveBeenCalledTimes(1);
      });
      disposeDelayed();
    } finally {
      if (originalOnLine) {
        Object.defineProperty(navigator, "onLine", originalOnLine);
      } else {
        delete (navigator as { onLine?: unknown }).onLine;
      }
    }
  });

  it("retains offline RUM events across auto-flush, visibilitychange, and pagehide up to MAX_RUM_QUEUE_SIZE and flushes on reconnect", async () => {
    const originalOnLine = Object.getOwnPropertyDescriptor(navigator, "onLine");
    const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
    let online = false;
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      get: () => online,
    });
    const sendBeaconMock = vi.fn((_url: string, _data?: BodyInit | null) => true);
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      writable: true,
      value: sendBeaconMock,
    });
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const dispose = initRumTelemetry({
      allowInTest: true,
      endpoint: "/api/rum",
      sampleRate: 1,
      sessionId: "sess_offline_rum1",
      scheduleIdle: () => () => {},
    });

    try {
      // Exceed both AUTO_FLUSH_BATCH_SIZE (25) and MAX_RUM_QUEUE_SIZE (50) while offline
      for (let i = 1; i <= MAX_RUM_QUEUE_SIZE + 10; i += 1) {
        recordChunkLoad(`chunk_${i}`, i, "ok");
      }

      // Trigger visibilitychange (hidden), pagehide, and explicit flushRumQueue while offline
      Object.defineProperty(document, "visibilityState", {
        value: "hidden",
        configurable: true,
      });
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("pagehide"));
      flushRumQueue();

      expect(sendBeaconMock).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();

      // Queue stays bounded to MAX_RUM_QUEUE_SIZE, dropping the oldest 10 events
      const retained = __getRumQueueSnapshotForTests();
      expect(retained).toHaveLength(MAX_RUM_QUEUE_SIZE);
      expect(retained[0]).toMatchObject({ kind: "chunk", chunk: "chunk_11" });
      expect(retained[MAX_RUM_QUEUE_SIZE - 1]).toMatchObject({
        kind: "chunk",
        chunk: `chunk_${MAX_RUM_QUEUE_SIZE + 10}`,
      });

      // Reconnecting flushes the retained batch once
      online = true;
      window.dispatchEvent(new Event("online"));

      expect(sendBeaconMock).toHaveBeenCalledTimes(1);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(__getRumQueueSnapshotForTests()).toHaveLength(0);

      const parsed = JSON.parse(
        await readBeaconBody(sendBeaconMock.mock.calls[0]?.[1]),
      ) as RumBatchPayload;
      expect(parsed.events).toHaveLength(MAX_RUM_QUEUE_SIZE);
      expect(parsed.events[0]).toMatchObject({ kind: "chunk", chunk: "chunk_11" });
      expect(parsed.events[MAX_RUM_QUEUE_SIZE - 1]).toMatchObject({
        kind: "chunk",
        chunk: `chunk_${MAX_RUM_QUEUE_SIZE + 10}`,
      });
    } finally {
      dispose();
      if (originalOnLine) {
        Object.defineProperty(navigator, "onLine", originalOnLine);
      } else {
        delete (navigator as { onLine?: unknown }).onLine;
      }
      if (originalSendBeacon) {
        Object.defineProperty(navigator, "sendBeacon", originalSendBeacon);
      } else {
        delete (navigator as { sendBeacon?: unknown }).sendBeacon;
      }
    }
  });

  it("flushes RUM events queued during mid-session offline outages on reconnect and removes online listener on dispose", async () => {
    const originalOnLine = Object.getOwnPropertyDescriptor(navigator, "onLine");
    const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
    let online = true;
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      get: () => online,
    });
    const sendBeaconMock = vi.fn((_url: string, _data?: BodyInit | null) => true);
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      writable: true,
      value: sendBeaconMock,
    });

    const loadWebVitals = vi.fn(async () => ({
      onLCP: vi.fn(),
      onINP: vi.fn(),
      onCLS: vi.fn(),
      onFCP: vi.fn(),
      onTTFB: vi.fn(),
    }));

    const dispose = initRumTelemetry({
      allowInTest: true,
      endpoint: "/api/rum",
      sampleRate: 1,
      sessionId: "sess_mid_offline1",
      scheduleIdle: (cb) => {
        cb();
        return () => {};
      },
      loadWebVitals,
    });

    try {
      await vi.waitFor(() => {
        expect(loadWebVitals).toHaveBeenCalledTimes(1);
      });

      // Go offline mid-session after web-vitals already loaded
      online = false;
      recordChunkLoad("mid_offline_1", 12, "ok");
      flushRumQueue();
      expect(sendBeaconMock).not.toHaveBeenCalled();
      expect(__getRumQueueSnapshotForTests()).toHaveLength(1);

      // First reconnect flushes queued event without reloading web-vitals
      online = true;
      window.dispatchEvent(new Event("online"));
      expect(sendBeaconMock).toHaveBeenCalledTimes(1);
      expect(__getRumQueueSnapshotForTests()).toHaveLength(0);
      expect(loadWebVitals).toHaveBeenCalledTimes(1);

      // Second offline/online cycle also flushes on reconnect
      online = false;
      recordChunkLoad("mid_offline_2", 18, "ok");
      window.dispatchEvent(new Event("pagehide"));
      expect(sendBeaconMock).toHaveBeenCalledTimes(1);
      expect(__getRumQueueSnapshotForTests()).toHaveLength(1);

      online = true;
      window.dispatchEvent(new Event("online"));
      expect(sendBeaconMock).toHaveBeenCalledTimes(2);
      expect(__getRumQueueSnapshotForTests()).toHaveLength(0);

      // After dispose, online listener is removed and does not flush
      online = false;
      recordChunkLoad("before_dispose", 10, "ok");
      dispose();
      online = true;
      window.dispatchEvent(new Event("online"));
      expect(sendBeaconMock).toHaveBeenCalledTimes(2);
    } finally {
      dispose();
      if (originalOnLine) {
        Object.defineProperty(navigator, "onLine", originalOnLine);
      } else {
        delete (navigator as { onLine?: unknown }).onLine;
      }
      if (originalSendBeacon) {
        Object.defineProperty(navigator, "sendBeacon", originalSendBeacon);
      } else {
        delete (navigator as { sendBeacon?: unknown }).sendBeacon;
      }
    }
  });

  it("handles sendTelemetryPayload returning false in flushRumQueue without throwing", () => {
    const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      writable: true,
      value: undefined,
    });
    vi.stubGlobal("fetch", undefined);

    const dispose = initRumTelemetry({
      allowInTest: true,
      endpoint: "/api/rum",
      sampleRate: 1,
      sessionId: "sess_no_transport",
      scheduleIdle: () => () => {},
    });

    try {
      recordChunkLoad("results", 20, "ok");
      expect(() => flushRumQueue()).not.toThrow();
      expect(__getRumQueueSnapshotForTests()).toHaveLength(0);
    } finally {
      dispose();
      if (originalSendBeacon) {
        Object.defineProperty(navigator, "sendBeacon", originalSendBeacon);
      } else {
        delete (navigator as { sendBeacon?: unknown }).sendBeacon;
      }
    }
  });

  it("accepts relay_poll, relay_write, relay_error, and legacy relay transport_rtt metrics while dropping unknown metrics", () => {
    const sanitized = sanitizeRumPayload({
      sessionId: "sess_rtt_split_1",
      deviceClass: "desktop",
      connectionType: "4g",
      events: [
        {
          kind: "transport_rtt",
          role: "client",
          mode: "relay",
          metric: "relay_poll",
          count: 5,
          minMs: 20,
          maxMs: 80,
          avgMs: 45,
          p95Ms: 75,
          phase: "room:input",
          ts: 100,
        },
        {
          kind: "transport_rtt",
          role: "host",
          mode: "relay",
          metric: "relay_write",
          count: 3,
          minMs: 50,
          maxMs: 140,
          avgMs: 90,
          p95Ms: 140,
          phase: "room:input",
          ts: 110,
        },
        {
          kind: "transport_rtt",
          role: "client",
          mode: "relay",
          metric: "relay_error",
          count: 2,
          minMs: 10,
          maxMs: 25,
          avgMs: 17.5,
          p95Ms: 25,
          phase: "room:input",
          ts: 120,
        },
        {
          kind: "transport_rtt",
          role: "host",
          mode: "relay",
          metric: "relay",
          count: 1,
          minMs: 30,
          maxMs: 30,
          avgMs: 30,
          p95Ms: 30,
          phase: "room:input",
          ts: 130,
        },
        {
          kind: "transport_rtt",
          role: "client",
          mode: "relay",
          metric: "relay_unknown",
          count: 1,
          minMs: 10,
          maxMs: 10,
          avgMs: 10,
          p95Ms: 10,
          phase: "room:input",
          ts: 140,
        },
      ],
    });

    expect(sanitized?.events.map((e) => (e.kind === "transport_rtt" ? e.metric : ""))).toEqual([
      "relay_poll",
      "relay_write",
      "relay_error",
      "relay",
    ]);
  });
});
