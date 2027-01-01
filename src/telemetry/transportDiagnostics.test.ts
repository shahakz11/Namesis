import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClientTransport } from "@/network/clientTransport";
import { createHostTransport } from "@/network/hostTransport";
import type {
  DataConnectionLike,
  PeerErrorLike,
  PeerLike,
  TransportDiagnosticEvent,
} from "@/network/protocol";
import {
  __resetDiagnosticsForTests,
  ALLOWED_DIAGNOSTIC_METADATA_KEYS,
  createDiagnosticTelemetrySink,
  type DiagnosticRecord,
  registerDiagnosticSink,
} from "@/telemetry/diagnostics";
import {
  __getRumQueueSnapshotForTests,
  __resetRumForTests,
  initRumTelemetry,
  MAX_RUM_QUEUE_SIZE,
} from "@/telemetry/rum";
import { setRumScreenPhase } from "@/telemetry/rumState";
import { createTransportDiagnosticBridge } from "@/telemetry/transportDiagnostics";
import {
  type AppClientTransportContext,
  type AppHostTransportContext,
  createAppClientTransportWithBridge,
  createAppHostTransportWithBridge,
} from "@/ui/hostTransportBridge";

const ALLOWED_KEY_SET = new Set<string>(ALLOWED_DIAGNOSTIC_METADATA_KEYS);

describe("src/telemetry/transportDiagnostics", () => {
  beforeEach(() => {
    __resetDiagnosticsForTests();
    __resetRumForTests();
  });

  afterEach(() => {
    __resetDiagnosticsForTests();
    __resetRumForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("forwards all 6 high-signal failure/fallback events to reportDiagnostic with stable scopes and strictly allowlisted metadata", () => {
    const records: DiagnosticRecord[] = [];
    registerDiagnosticSink((record) => records.push(record));

    let currentMs = 1_000;
    const bridge = createTransportDiagnosticBridge({
      now: () => currentMs,
      attachLifecycleListeners: false,
    });

    const events: TransportDiagnosticEvent[] = [
      {
        ts: 1001,
        role: "host",
        mode: "relay",
        hasRoomCode: true,
        roomIdHash: "r_1234567890abcdef",
        kind: "fallback_to_peer",
        reason: "relay_http_error",
        httpStatus: 503,
        rttMs: 142.4,
        requestId: "req-fb-001",
      },
      {
        ts: 1002,
        role: "host",
        mode: "relay",
        hasRoomCode: true,
        roomIdHash: "r_1234567890abcdef",
        kind: "relay_open_failed",
        httpStatus: 500,
        errorCode: "INTERNAL_ERROR",
        rttMs: 88,
        requestId: "req-open-002",
        terminalStatus: "offline",
      },
      {
        ts: 1003,
        role: "client",
        mode: "relay",
        hasRoomCode: true,
        roomIdHash: "r_abcdef1234567890",
        kind: "relay_poll_failed",
        httpStatus: 502,
        errorCode: "BAD_GATEWAY",
        rttMs: 210,
        requestId: "req-poll-003",
        consecutiveErrors: 2,
      },
      {
        ts: 1004,
        role: "client",
        mode: "peer",
        hasRoomCode: true,
        roomIdHash: "r_1111222233334444",
        kind: "peer_error",
        source: "connection",
        peerErrorType: "network",
        reconnectCount: 1,
      },
      {
        ts: 1005,
        role: "client",
        mode: "peer",
        hasRoomCode: true,
        roomIdHash: "r_5555666677778888",
        kind: "connect_timeout",
        timeoutMs: 8000,
        reconnectCount: 2,
      },
      {
        ts: 1006,
        role: "client",
        mode: "relay",
        hasRoomCode: true,
        roomIdHash: "r_9999aaaabbbbcccc",
        kind: "offline",
        reason: "relay_poll_failed",
        reconnectCount: 3,
        httpStatus: 504,
        errorCode: "GATEWAY_TIMEOUT",
        rttMs: 410,
        requestId: "req-off-006",
      },
    ];

    for (const event of events) {
      currentMs += 100;
      bridge.onDiagnostic(event);
    }

    expect(records).toHaveLength(6);

    expect(records[0]).toMatchObject({
      scope: "network.transport.host",
      level: "warn",
      errorName: "TransportFallback",
      metadata: {
        failureStage: "fallback_to_peer",
        transportMode: "relay",
        reason: "relay_http_error",
        httpStatus: 503,
        rttMs: 142.4,
        roomIdHash: "r_1234567890abcdef",
        requestId: "req-fb-001",
        recoverable: true,
      },
    });

    expect(records[1]).toMatchObject({
      scope: "network.transport.host",
      level: "error",
      errorName: "RelayOpenFailed",
      metadata: {
        failureStage: "relay_open_failed",
        transportMode: "relay",
        reason: "offline",
        httpStatus: 500,
        errorCode: "INTERNAL_ERROR",
        rttMs: 88,
        roomIdHash: "r_1234567890abcdef",
        requestId: "req-open-002",
        recoverable: false,
      },
    });

    expect(records[2]).toMatchObject({
      scope: "network.transport.client",
      level: "warn",
      errorName: "RelayPollFailed",
      metadata: {
        failureStage: "relay_poll_failed",
        transportMode: "relay",
        reason: "relay_poll_failed",
        httpStatus: 502,
        errorCode: "BAD_GATEWAY",
        rttMs: 210,
        attempt: 2,
        roomIdHash: "r_abcdef1234567890",
        requestId: "req-poll-003",
        recoverable: true,
      },
    });

    expect(records[3]).toMatchObject({
      scope: "network.transport.client",
      level: "warn",
      errorName: "PeerTransportError",
      metadata: {
        failureStage: "peer_error",
        transportMode: "peer",
        reason: "network",
        errorCode: "network",
        source: "connection",
        attempt: 1,
        roomIdHash: "r_1111222233334444",
        recoverable: true,
      },
    });

    expect(records[4]).toMatchObject({
      scope: "network.transport.client",
      level: "error",
      errorName: "TransportConnectTimeout",
      metadata: {
        failureStage: "connect_timeout",
        transportMode: "peer",
        reason: "connect_timeout",
        attempt: 2,
        roomIdHash: "r_5555666677778888",
        recoverable: true,
      },
    });

    expect(records[5]).toMatchObject({
      scope: "network.transport.client",
      level: "error",
      errorName: "TransportOffline",
      metadata: {
        failureStage: "offline",
        transportMode: "relay",
        reason: "relay_poll_failed",
        httpStatus: 504,
        errorCode: "GATEWAY_TIMEOUT",
        rttMs: 410,
        attempt: 3,
        roomIdHash: "r_9999aaaabbbbcccc",
        requestId: "req-off-006",
        recoverable: false,
      },
    });

    for (const record of records) {
      for (const key of Object.keys(record.metadata)) {
        expect(ALLOWED_KEY_SET.has(key)).toBe(true);
      }
      expect(record.metadata).not.toHaveProperty("roomCode");
      expect(record.metadata).not.toHaveProperty("nickname");
      expect(record.metadata).not.toHaveProperty("token");
    }

    bridge.dispose();
  });

  it("scrubs sensitive room codes, nicknames, and tokens if present in error fields", () => {
    const records: DiagnosticRecord[] = [];
    registerDiagnosticSink((record) => records.push(record));

    const bridge = createTransportDiagnosticBridge({
      attachLifecycleListeners: false,
    });

    bridge.onDiagnostic({
      ts: 1,
      role: "client",
      mode: "relay",
      hasRoomCode: true,
      roomIdHash: "r_deadbeef12345678",
      kind: "relay_open_failed",
      errorCode: "roomCode=ABCDE nickname=SecretPlayer hostToken=tok_12345",
      httpStatus: 500,
    });

    expect(records).toHaveLength(1);
    expect(records[0]?.metadata.roomIdHash).toBe("r_deadbeef12345678");
    const serialized = JSON.stringify(records[0]);
    expect(serialized).not.toContain("ABCDE");
    expect(serialized).not.toContain("SecretPlayer");
    expect(serialized).not.toContain("tok_12345");
    bridge.dispose();
  });

  it("includes roomIdHash in burstKey so distinct rooms do not throttle each other", () => {
    const records: DiagnosticRecord[] = [];
    registerDiagnosticSink((record) => records.push(record));

    let currentMs = 1_000;
    const bridge = createTransportDiagnosticBridge({
      throttleWindowMs: 10_000,
      now: () => currentMs,
      attachLifecycleListeners: false,
    });

    bridge.onDiagnostic({
      ts: currentMs,
      role: "host",
      mode: "relay",
      hasRoomCode: true,
      roomIdHash: "r_1111111111111111",
      kind: "relay_poll_failed",
      httpStatus: 503,
      errorCode: "UPSTREAM_503",
      consecutiveErrors: 1,
      requestId: "req-room-a",
    });

    currentMs += 100;
    bridge.onDiagnostic({
      ts: currentMs,
      role: "host",
      mode: "relay",
      hasRoomCode: true,
      roomIdHash: "r_2222222222222222",
      kind: "relay_poll_failed",
      httpStatus: 503,
      errorCode: "UPSTREAM_503",
      consecutiveErrors: 1,
      requestId: "req-room-b",
    });

    expect(records).toHaveLength(2);
    expect(records[0]?.metadata.roomIdHash).toBe("r_1111111111111111");
    expect(records[1]?.metadata.roomIdHash).toBe("r_2222222222222222");
    bridge.dispose();
  });

  it("throttles repetitive failure bursts while allowing distinct events and post-window retries", () => {
    const records: DiagnosticRecord[] = [];
    registerDiagnosticSink((record) => records.push(record));

    let currentMs = 10_000;
    const bridge = createTransportDiagnosticBridge({
      throttleWindowMs: 5_000,
      now: () => currentMs,
      attachLifecycleListeners: false,
    });

    // Consecutive relay_poll_failed ticks within 5s window should collapse to 1 report
    for (let i = 1; i <= 5; i += 1) {
      currentMs += 500;
      bridge.onDiagnostic({
        ts: currentMs,
        role: "host",
        mode: "relay",
        hasRoomCode: true,
        kind: "relay_poll_failed",
        httpStatus: 503,
        errorCode: "RELAY_HTTP_503",
        consecutiveErrors: i,
      });
    }
    expect(records).toHaveLength(1);
    expect(records[0]?.metadata.attempt).toBe(1);

    // Distinct terminal offline event emits immediately without being throttled
    currentMs += 500;
    bridge.onDiagnostic({
      ts: currentMs,
      role: "host",
      mode: "relay",
      hasRoomCode: true,
      kind: "offline",
      reason: "relay_poll_failed",
      httpStatus: 503,
    });
    expect(records).toHaveLength(2);
    expect(records[1]?.metadata.failureStage).toBe("offline");

    // Non-forwarded noisy retry events never call reportDiagnostic
    for (let i = 1; i <= 4; i += 1) {
      bridge.onDiagnostic({
        ts: currentMs + i,
        role: "client",
        mode: "peer",
        hasRoomCode: true,
        kind: "reconnect_attempt",
        attempt: i,
        maxAttempts: 4,
        delayMs: 300,
      });
    }
    expect(records).toHaveLength(2);

    // peer_unavailable_retry IS forwarded as a warn breadcrumb and throttled across bursts
    for (let i = 1; i <= 4; i += 1) {
      bridge.onDiagnostic({
        ts: currentMs + i,
        role: "client",
        mode: "peer",
        hasRoomCode: true,
        kind: "peer_unavailable_retry",
        attempt: i,
        maxAttempts: 4,
        delayMs: 300,
        peerErrorType: "peer-unavailable",
      });
    }
    expect(records).toHaveLength(3);
    expect(records[2]).toMatchObject({
      scope: "network.transport.client",
      level: "warn",
      errorName: "PeerUnavailableRetry",
      metadata: {
        failureStage: "peer_unavailable_retry",
        transportMode: "peer",
        reason: "peer-unavailable",
        errorCode: "peer-unavailable",
        attempt: 1,
        recoverable: true,
      },
    });

    // After throttle window passes, another relay_poll_failed is emitted again
    currentMs += 6_000;
    bridge.onDiagnostic({
      ts: currentMs,
      role: "host",
      mode: "relay",
      hasRoomCode: true,
      kind: "relay_poll_failed",
      httpStatus: 503,
      errorCode: "RELAY_HTTP_503",
      consecutiveErrors: 6,
    });
    expect(records).toHaveLength(4);
    bridge.dispose();
  });

  it("aggregates heartbeat_rtt and relay_rtt samples into bounded RUM summaries without per-sample reportDiagnostic calls", () => {
    const records: DiagnosticRecord[] = [];
    registerDiagnosticSink((record) => records.push(record));

    const sendBeacon = vi.fn(() => true);
    vi.stubGlobal("navigator", { sendBeacon });

    const disposeRum = initRumTelemetry({
      allowInTest: true,
      endpoint: "/api/rum",
      sampleRate: 1,
      scheduleIdle: () => () => {},
    });
    setRumScreenPhase("room", "input");

    const bridge = createTransportDiagnosticBridge({
      rttWindowSize: 5,
      attachLifecycleListeners: true,
    });

    // Emit 5 heartbeat RTT samples -> hits window size and flushes 1 compact RUM summary
    for (const rttMs of [10, 20, 30, 40, 100]) {
      bridge.onDiagnostic({
        ts: Date.now(),
        role: "client",
        mode: "peer",
        hasRoomCode: true,
        kind: "heartbeat_rtt",
        rttMs,
      });
    }

    expect(records).toHaveLength(0);
    const afterWindow = __getRumQueueSnapshotForTests();
    expect(afterWindow).toHaveLength(1);
    expect(afterWindow[0]).toMatchObject({
      kind: "transport_rtt",
      role: "client",
      mode: "peer",
      metric: "heartbeat",
      count: 5,
      minMs: 10,
      maxMs: 100,
      avgMs: 40,
      p95Ms: 100,
      phase: "room:input",
    });

    // Emit 3 relay RTT samples (below window size), then flush via dispose()
    for (const rttMs of [50, 75, 125]) {
      bridge.onDiagnostic({
        ts: Date.now(),
        role: "host",
        mode: "relay",
        hasRoomCode: true,
        kind: "relay_rtt",
        action: "host_poll",
        rttMs,
        ok: true,
        httpStatus: 200,
      });
    }
    expect(__getRumQueueSnapshotForTests()).toHaveLength(1);

    bridge.dispose();

    const afterDispose = __getRumQueueSnapshotForTests();
    expect(afterDispose).toHaveLength(2);
    expect(afterDispose[1]).toMatchObject({
      kind: "transport_rtt",
      role: "host",
      mode: "relay",
      metric: "relay_poll",
      count: 3,
      minMs: 50,
      maxMs: 125,
      avgMs: 83.33,
      p95Ms: 125,
      phase: "room:input",
    });

    expect(records).toHaveLength(0);
    disposeRum();
  });

  it("flushes RTT summaries on offline and visibilitychange while respecting MAX_RUM_QUEUE_SIZE and disabled-RUM no-op", () => {
    // 1. Disabled RUM (default Vitest behavior / unset endpoint) -> silent no-op
    const noOpBridge = createTransportDiagnosticBridge({
      rttWindowSize: 2,
      attachLifecycleListeners: false,
    });
    noOpBridge.onDiagnostic({
      ts: 1,
      role: "client",
      mode: "peer",
      hasRoomCode: true,
      kind: "heartbeat_rtt",
      rttMs: 25,
    });
    noOpBridge.onDiagnostic({
      ts: 2,
      role: "client",
      mode: "peer",
      hasRoomCode: true,
      kind: "heartbeat_rtt",
      rttMs: 35,
    });
    expect(__getRumQueueSnapshotForTests()).toHaveLength(0);
    noOpBridge.dispose();

    // 2. Active RUM -> flushes on offline and visibilitychange, never exceeds MAX_RUM_QUEUE_SIZE
    const sendBeacon = vi.fn(() => true);
    vi.stubGlobal("navigator", { sendBeacon });

    const disposeRum = initRumTelemetry({
      allowInTest: true,
      endpoint: "/api/rum",
      sampleRate: 1,
      scheduleIdle: () => () => {},
    });

    const bridge = createTransportDiagnosticBridge({
      rttWindowSize: 10,
      attachLifecycleListeners: true,
    });

    bridge.onDiagnostic({
      ts: 10,
      role: "client",
      mode: "relay",
      hasRoomCode: true,
      kind: "relay_rtt",
      action: "client_poll",
      rttMs: 60,
      ok: true,
      httpStatus: 200,
    });
    bridge.onDiagnostic({
      ts: 11,
      role: "client",
      mode: "relay",
      hasRoomCode: true,
      kind: "offline",
      reason: "connection_lost",
    });

    expect(__getRumQueueSnapshotForTests()).toHaveLength(1);
    expect(__getRumQueueSnapshotForTests()[0]).toMatchObject({
      kind: "transport_rtt",
      metric: "relay_poll",
      count: 1,
      avgMs: 60,
    });

    // Trigger visibilitychange hidden -> flushes pending RTT summary and beacons queue
    bridge.onDiagnostic({
      ts: 12,
      role: "client",
      mode: "peer",
      hasRoomCode: true,
      kind: "heartbeat_rtt",
      rttMs: 42,
    });
    Object.defineProperty(document, "visibilityState", {
      value: "hidden",
      configurable: true,
    });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(sendBeacon).toHaveBeenCalled();

    // Flooding many samples never exceeds MAX_RUM_QUEUE_SIZE
    for (let i = 0; i < MAX_RUM_QUEUE_SIZE * 4; i += 1) {
      bridge.onDiagnostic({
        ts: 100 + i,
        role: "client",
        mode: "peer",
        hasRoomCode: true,
        kind: "heartbeat_rtt",
        rttMs: 15 + (i % 20),
      });
    }
    expect(__getRumQueueSnapshotForTests().length).toBeLessThanOrEqual(MAX_RUM_QUEUE_SIZE);

    bridge.dispose();
    disposeRum();
  });

  it("never throws when diagnostic sinks or RUM recorders throw", () => {
    registerDiagnosticSink(() => {
      throw new Error("boom sink");
    });

    const bridge = createTransportDiagnosticBridge({
      rttWindowSize: 1,
      attachLifecycleListeners: false,
      recordRtt: () => {
        throw new Error("boom rum");
      },
      flushRum: () => {
        throw new Error("boom flush");
      },
    });

    expect(() =>
      bridge.onDiagnostic({
        ts: 1,
        role: "host",
        mode: "relay",
        hasRoomCode: true,
        kind: "fallback_to_peer",
        reason: "relay_network_error",
      }),
    ).not.toThrow();

    expect(() =>
      bridge.onDiagnostic({
        ts: 2,
        role: "host",
        mode: "relay",
        hasRoomCode: true,
        kind: "relay_rtt",
        action: "host_poll",
        rttMs: 30,
        ok: true,
      }),
    ).not.toThrow();

    expect(() => bridge.flush()).not.toThrow();
    expect(() => bridge.dispose()).not.toThrow();
  });

  it("wires onDiagnostic into host and client transport bridges while preserving getDiagnostics()", () => {
    const records: DiagnosticRecord[] = [];
    registerDiagnosticSink((record) => records.push(record));

    let capturedHostOnDiagnostic: ((event: TransportDiagnosticEvent) => void) | undefined;
    const fakeHostCreate = vi.fn(
      (
        callbacks: Parameters<typeof createHostTransport>[0],
        options?: Parameters<typeof createHostTransport>[1],
      ) => {
        capturedHostOnDiagnostic = options?.onDiagnostic;
        return createHostTransport(callbacks, {
          ...options,
          relayFetch: null,
        });
      },
    );

    const hostCtx = {
      isDisposed: () => false,
      getRoom: () => null,
      getRole: () => "host" as const,
      isSoloSession: () => false,
      getHostBatchDepth: () => 0,
      setHostBatchDepth: vi.fn(),
      consumeHostBatchFlags: () => ({
        shouldPersistImmediately: false,
        shouldScheduleStorage: false,
        shouldPatchView: false,
      }),
      persistHostSessionNow: vi.fn(),
      scheduleHostStorageSave: vi.fn(),
      applyActiveRoomViewPatch: vi.fn(),
      getPeerStatus: () => "idle" as const,
      setPeerStatus: vi.fn(),
      getHostHadConnectionDrop: () => false,
      setHostHadConnectionDrop: vi.fn(),
      isHostAlertStatus: () => false,
      showToast: vi.fn(),
      syncHeaderChrome: vi.fn(),
      syncHostStatusBanner: vi.fn(),
      patchLobbyView: vi.fn(),
      hostPlayerIdFor: (code: string) => `host_${code}`,
      setLocalPlayerId: vi.fn(),
      broadcastHostRoom: vi.fn(),
      patchActiveRoomView: vi.fn(),
      localizeJoinRejectCode: () => "rejected",
      isPlayerBlockedFromRoom: () => false,
      getDefaultSpectatorNickname: () => "Spectator",
      getActiveUiLocale: () => "en" as const,
      playCue: vi.fn(),
      recordHostSubmission: vi.fn(),
      dispatchHostReactionBurst: vi.fn(),
      syncHostAfterPlayerDeparture: vi.fn(),
    } satisfies AppHostTransportContext;

    const hostTransport = createAppHostTransportWithBridge(
      fakeHostCreate as unknown as typeof createHostTransport,
      hostCtx,
    );
    expect(typeof capturedHostOnDiagnostic).toBe("function");
    expect(typeof hostTransport.getDiagnostics).toBe("function");
    expect(hostTransport.getDiagnostics?.()).toEqual([]);

    capturedHostOnDiagnostic?.({
      ts: 1,
      role: "host",
      mode: "relay",
      hasRoomCode: true,
      kind: "fallback_to_peer",
      reason: "relay_unavailable",
    });
    expect(records).toHaveLength(1);
    expect(records[0]?.scope).toBe("network.transport.host");

    let capturedClientOnDiagnostic: ((event: TransportDiagnosticEvent) => void) | undefined;
    const fakeClientCreate = vi.fn(
      (
        callbacks: Parameters<typeof createClientTransport>[0],
        options?: Parameters<typeof createClientTransport>[1],
      ) => {
        capturedClientOnDiagnostic = options?.onDiagnostic;
        return createClientTransport(callbacks, {
          ...options,
          relayFetch: null,
        });
      },
    );

    const clientCtx = {
      code: "ABCDE",
      nickname: "Dana",
      isRejoin: false,
      allowFreshFallback: true,
      asSpectator: false,
      hasExplicitAvatar: false,
      activeAvatar: { emoji: "🦊", color: "indigo" },
      savedReconnectToken: undefined,
      isDisposed: () => false,
      getScreen: () => "home" as const,
      setScreen: vi.fn(),
      getRoom: () => null,
      getRole: () => "player" as const,
      setRole: vi.fn(),
      getPreferredAvatar: () => ({ emoji: "🦊", color: "indigo" }),
      getClientTransport: () => null,
      setPeerStatus: vi.fn(),
      setIsJoining: vi.fn(),
      setLocalPlayerId: vi.fn(),
      setReconnectOverlayVisible: vi.fn(),
      syncReconnectOverlay: vi.fn(),
      clearJoinTimeout: vi.fn(),
      clearSeatClaimTimeout: vi.fn(),
      patchLobbyView: vi.fn(),
      resetLobbyClaimPending: vi.fn(),
      clearHomeResumeSession: vi.fn(),
      clearHomeDeepLink: vi.fn(),
      isInvalidReconnectTokenReason: () => false,
      teardownTransports: vi.fn(),
      retryFreshJoin: vi.fn(),
      updateUrlRoomParam: vi.fn(),
      clearDeepLinkState: vi.fn(),
      setJoinRejectError: vi.fn(),
      setWireErrorOnHome: vi.fn(),
      syncHeaderChrome: vi.fn(),
      showToast: vi.fn(),
      applyIncomingRoomSync: vi.fn(),
      syncScreenView: vi.fn(),
      leaveToHome: vi.fn(),
      localizeKickReason: () => "kicked",
      isReactionPhase: () => false,
      pushReactionBurst: vi.fn(),
      localizeWireError: (_c, m) => m,
    } satisfies AppClientTransportContext;

    const clientTransport = createAppClientTransportWithBridge(
      fakeClientCreate as unknown as typeof createClientTransport,
      clientCtx,
    );
    expect(typeof capturedClientOnDiagnostic).toBe("function");
    expect(typeof clientTransport.getDiagnostics).toBe("function");
    expect(clientTransport.getDiagnostics?.()).toEqual([]);

    capturedClientOnDiagnostic?.({
      ts: 2,
      role: "client",
      mode: "peer",
      hasRoomCode: true,
      kind: "connect_timeout",
      timeoutMs: 8000,
      reconnectCount: 1,
    });
    expect(records).toHaveLength(2);
    expect(records[1]?.scope).toBe("network.transport.client");

    hostTransport.dispose();
    clientTransport.dispose();
  });

  it("maps relay_write_failed and host_failover events with allowlisted metadata and 10s burst throttling", () => {
    const records: DiagnosticRecord[] = [];
    registerDiagnosticSink((record) => records.push(record));

    let currentMs = 5_000;
    const bridge = createTransportDiagnosticBridge({
      now: () => currentMs,
      attachLifecycleListeners: false,
    });

    const writeFailedEvent: TransportDiagnosticEvent = {
      ts: 5001,
      role: "host",
      mode: "relay",
      hasRoomCode: true,
      roomIdHash: "r_1234567890abcdef",
      kind: "relay_write_failed",
      action: "host_broadcast",
      httpStatus: 502,
      errorCode: "BAD_GATEWAY",
      rttMs: 185.5,
      requestId: "req-rw-001",
    };

    bridge.onDiagnostic(writeFailedEvent);
    // Burst within 10s window is throttled
    currentMs += 2_000;
    bridge.onDiagnostic(writeFailedEvent);
    expect(records).toHaveLength(1);

    // After 10s window elapses, same event emits again
    currentMs += 10_000;
    bridge.onDiagnostic(writeFailedEvent);
    expect(records).toHaveLength(2);

    const failoverErrEvent: TransportDiagnosticEvent = {
      ts: 17_001,
      role: "host",
      mode: "relay",
      hasRoomCode: true,
      roomIdHash: "r_1234567890abcdef",
      kind: "host_failover",
      action: "host_transfer",
      ok: false,
      httpStatus: 503,
      errorCode: "SERVICE_UNAVAILABLE",
      rttMs: 92,
      requestId: "req-hf-001",
    };
    const failoverOkEvent: TransportDiagnosticEvent = {
      ts: 17_050,
      role: "client",
      mode: "relay",
      hasRoomCode: true,
      roomIdHash: "r_1234567890abcdef",
      kind: "host_failover",
      action: "host_promotion",
      ok: true,
      httpStatus: 200,
      rttMs: 44,
      requestId: "req-hf-002",
    };

    bridge.onDiagnostic(failoverErrEvent);
    bridge.onDiagnostic(failoverErrEvent); // throttled
    bridge.onDiagnostic(failoverOkEvent);

    expect(records).toHaveLength(4);
    expect(records[0]).toMatchObject({
      scope: "network.transport.host",
      level: "warn",
      errorName: "RelayWriteFailed",
      metadata: {
        failureStage: "relay_write_failed",
        transportMode: "relay",
        action: "host_broadcast",
        httpStatus: 502,
        errorCode: "BAD_GATEWAY",
        rttMs: 185.5,
        roomIdHash: "r_1234567890abcdef",
        requestId: "req-rw-001",
        recoverable: true,
      },
    });
    expect(records[2]).toMatchObject({
      scope: "network.transport.host",
      level: "error",
      errorName: "HostFailover",
      metadata: {
        failureStage: "host_failover",
        transportMode: "relay",
        action: "host_transfer",
        httpStatus: 503,
        errorCode: "SERVICE_UNAVAILABLE",
        rttMs: 92,
        roomIdHash: "r_1234567890abcdef",
        requestId: "req-hf-001",
        recoverable: false,
      },
    });
    expect(records[3]).toMatchObject({
      scope: "network.transport.client",
      level: "warn",
      errorName: "HostFailover",
      metadata: {
        failureStage: "host_failover",
        transportMode: "relay",
        action: "host_promotion",
        httpStatus: 200,
        rttMs: 44,
        roomIdHash: "r_1234567890abcdef",
        requestId: "req-hf-002",
        recoverable: true,
      },
    });

    for (const record of records) {
      for (const key of Object.keys(record.metadata)) {
        expect(ALLOWED_KEY_SET.has(key)).toBe(true);
      }
    }

    bridge.dispose();
  });

  it("flushes aggregated steady-state relay_rtt summaries to RUM after 20 samples and on pagehide", async () => {
    const sendBeacon = vi.fn(() => true);
    vi.stubGlobal("navigator", { sendBeacon });

    setRumScreenPhase("room", "input");
    const disposeRum = initRumTelemetry({
      allowInTest: true,
      endpoint: "/api/rum",
      sampleRate: 1,
      scheduleIdle: () => () => {},
    });

    const bridge = createTransportDiagnosticBridge({
      attachLifecycleListeners: true,
    });

    for (let i = 1; i <= 20; i += 1) {
      bridge.onDiagnostic({
        ts: 1000 + i,
        role: "client",
        mode: "relay",
        hasRoomCode: true,
        kind: "relay_rtt",
        action: "client_poll",
        rttMs: i * 10,
        ok: true,
        httpStatus: 200,
      });
    }

    const after20 = __getRumQueueSnapshotForTests().filter(
      (entry) => entry.kind === "transport_rtt",
    );
    expect(after20).toHaveLength(1);
    expect(after20[0]).toMatchObject({
      kind: "transport_rtt",
      role: "client",
      mode: "relay",
      metric: "relay_poll",
      count: 20,
      minMs: 10,
      maxMs: 200,
    });

    // Partial window flushes on pagehide via flushRum / sendBeacon
    bridge.onDiagnostic({
      ts: 2001,
      role: "host",
      mode: "relay",
      hasRoomCode: true,
      kind: "relay_rtt",
      action: "host_poll",
      rttMs: 55,
      ok: true,
      httpStatus: 200,
    });
    window.dispatchEvent(new Event("pagehide"));

    expect(sendBeacon).toHaveBeenCalled();
    const lastBeaconCall = sendBeacon.mock.calls[sendBeacon.mock.calls.length - 1] as
      | [string, unknown]
      | undefined;
    const rawBody = lastBeaconCall?.[1];
    const beaconPayload =
      typeof rawBody === "string"
        ? rawBody
        : rawBody instanceof Blob
          ? await rawBody.text()
          : String(rawBody);
    expect(beaconPayload).toContain("transport_rtt");
    expect(beaconPayload).toContain('"role":"host"');

    bridge.dispose();
    disposeRum();
  });

  it("maps terminal relay_poll_failed, terminal peer_error, and join_rejected to level: error / recoverable: false without throttling behind prior warns", () => {
    const records: DiagnosticRecord[] = [];
    registerDiagnosticSink((record) => records.push(record));

    let currentMs = 5_000;
    const bridge = createTransportDiagnosticBridge({
      throttleWindowMs: 10_000,
      now: () => currentMs,
      attachLifecycleListeners: false,
    });

    // Warn-level relay_poll_failed followed immediately by terminal error relay_poll_failed
    bridge.onDiagnostic({
      ts: currentMs,
      role: "host",
      mode: "relay",
      hasRoomCode: true,
      roomIdHash: "r_1234567890abcdef",
      kind: "relay_poll_failed",
      httpStatus: 403,
      errorCode: "FORBIDDEN",
      consecutiveErrors: 1,
    });
    currentMs += 100;
    bridge.onDiagnostic({
      ts: currentMs,
      role: "host",
      mode: "relay",
      hasRoomCode: true,
      roomIdHash: "r_1234567890abcdef",
      kind: "relay_poll_failed",
      httpStatus: 403,
      errorCode: "FORBIDDEN",
      consecutiveErrors: 2,
      terminalStatus: "error",
    });

    // Warn-level peer_error followed immediately by terminal peer_error
    currentMs += 100;
    bridge.onDiagnostic({
      ts: currentMs,
      role: "client",
      mode: "peer",
      hasRoomCode: true,
      roomIdHash: "r_1234567890abcdef",
      kind: "peer_error",
      source: "peer",
      peerErrorType: "peer-unavailable",
      reconnectCount: 0,
    });
    currentMs += 100;
    bridge.onDiagnostic({
      ts: currentMs,
      role: "client",
      mode: "peer",
      hasRoomCode: true,
      roomIdHash: "r_1234567890abcdef",
      kind: "peer_error",
      source: "peer",
      peerErrorType: "peer-unavailable",
      reconnectCount: 0,
      terminal: true,
    });

    // join_rejected with sensitive text in reason gets scrubbed
    currentMs += 100;
    bridge.onDiagnostic({
      ts: currentMs,
      role: "client",
      mode: "relay",
      hasRoomCode: true,
      roomIdHash: "r_1234567890abcdef",
      kind: "join_rejected",
      errorCode: "ROOM_FULL",
      reason: "roomCode=ABCDE nickname=SecretUser",
    });

    expect(records).toHaveLength(5);

    expect(records[0]).toMatchObject({
      level: "warn",
      errorName: "RelayPollFailed",
      metadata: {
        failureStage: "relay_poll_failed",
        reason: "relay_poll_failed",
        recoverable: true,
      },
    });
    expect(records[1]).toMatchObject({
      level: "error",
      errorName: "RelayPollFailed",
      metadata: {
        failureStage: "relay_poll_failed",
        reason: "error",
        httpStatus: 403,
        errorCode: "FORBIDDEN",
        recoverable: false,
      },
    });
    expect(records[2]).toMatchObject({
      level: "warn",
      errorName: "PeerTransportError",
      metadata: {
        failureStage: "peer_error",
        reason: "peer-unavailable",
        recoverable: true,
      },
    });
    expect(records[3]).toMatchObject({
      level: "error",
      errorName: "PeerTransportError",
      metadata: {
        failureStage: "peer_error",
        reason: "peer-unavailable",
        recoverable: false,
      },
    });
    expect(records[4]).toMatchObject({
      scope: "network.transport.client",
      level: "error",
      errorName: "JoinRejected",
      message: "Room join rejected (ROOM_FULL)",
      metadata: {
        failureStage: "join_rejected",
        transportMode: "relay",
        errorCode: "ROOM_FULL",
        roomIdHash: "r_1234567890abcdef",
        recoverable: false,
      },
    });
    const serializedReject = JSON.stringify(records[4]);
    expect(serializedReject).not.toContain("ABCDE");
    expect(serializedReject).not.toContain("SecretUser");

    for (const record of records) {
      for (const key of Object.keys(record.metadata)) {
        expect(ALLOWED_KEY_SET.has(key)).toBe(true);
      }
    }

    bridge.dispose();
  });

  it("emits level: error diagnostics on all five host and client terminal transport failure paths and flushes peer_unavailable_retry breadcrumbs", async () => {
    vi.useFakeTimers();
    try {
      const createHostCallbacks = () => ({
        onPeerStatusChange: vi.fn(),
        onClientJoin: vi.fn(() => ({ accepted: false })),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      });

      const createClientCallbacks = () => ({
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      });

      const connHolder: {
        current:
          | (DataConnectionLike & { emit: (event: string, ...args: unknown[]) => void })
          | null;
      } = { current: null };
      const getCurrentConn = () => connHolder.current;

      // Helper to create controllable mock PeerJS peers
      const createMockPeer = () => {
        const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
        const peer: PeerLike & { emit: (event: string, ...args: unknown[]) => void } = {
          id: "mock-peer",
          connect: () => {
            const connHandlers = new Map<string, Array<(...args: unknown[]) => void>>();
            const conn: DataConnectionLike & { emit: (event: string, ...args: unknown[]) => void } =
              {
                open: true,
                send: vi.fn(),
                close: vi.fn(),
                on(event, cb) {
                  const list = connHandlers.get(event) ?? [];
                  list.push(cb as (...args: unknown[]) => void);
                  connHandlers.set(event, list);
                  return conn;
                },
                emit(event, ...args) {
                  for (const cb of connHandlers.get(event) ?? []) {
                    cb(...args);
                  }
                },
              };
            connHolder.current = conn;
            return conn;
          },
          destroy: vi.fn(),
          on(event, cb) {
            const list = handlers.get(event) ?? [];
            list.push(cb as (...args: unknown[]) => void);
            handlers.set(event, list);
            return peer;
          },
          emit(event, ...args) {
            for (const cb of handlers.get(event) ?? []) {
              cb(...args);
            }
          },
        };
        return peer;
      };

      // 1) Host relay poll HTTP 403 when !peerReady
      {
        const records: DiagnosticRecord[] = [];
        const unsub = registerDiagnosticSink((r) => records.push(r));
        const bridge = createTransportDiagnosticBridge({ attachLifecycleListeners: false });
        let pollCount = 0;
        const host = createHostTransport(createHostCallbacks(), {
          onDiagnostic: bridge.onDiagnostic,
          broadcastChannelFactory: () => null,
          peerFactory: () => createMockPeer(),
          relayPollIntervalMs: 50,
          relayFetch: async (_url, init) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
            if (body.action === "host_open") {
              return new Response(
                JSON.stringify({ ok: true, code: "ABCDE", hostToken: "htok_123456" }),
                { status: 200, headers: { "Content-Type": "application/json" } },
              );
            }
            pollCount += 1;
            return new Response(JSON.stringify({ ok: false, error: "INVALID_HOST_TOKEN" }), {
              status: 403,
              headers: { "Content-Type": "application/json" },
            });
          },
        });
        host.start("ABCDE");
        await vi.advanceTimersByTimeAsync(100);
        expect(pollCount).toBeGreaterThanOrEqual(1);
        expect(
          records.some(
            (r) =>
              r.level === "error" &&
              r.metadata.failureStage === "relay_poll_failed" &&
              r.metadata.httpStatus === 403 &&
              r.metadata.recoverable === false,
          ),
        ).toBe(true);
        host.dispose();
        bridge.dispose();
        unsub();
      }

      // 2) Host unavailable-id exhaustion & 3) Host non-offline peer error
      {
        const records: DiagnosticRecord[] = [];
        const unsub = registerDiagnosticSink((r) => records.push(r));
        const bridge = createTransportDiagnosticBridge({
          attachLifecycleListeners: false,
          throttleWindowMs: 10_000,
        });
        const peers: Array<ReturnType<typeof createMockPeer>> = [];
        const host = createHostTransport(createHostCallbacks(), {
          onDiagnostic: bridge.onDiagnostic,
          broadcastChannelFactory: () => null,
          relayFetch: null,
          maxUnavailableIdRetries: 1,
          peerFactory: () => {
            const p = createMockPeer();
            peers.push(p);
            return p;
          },
        });
        host.start("ABCDE");
        await vi.advanceTimersByTimeAsync(0);
        // First unavailable-id rotates (warn)
        peers[0]?.emit("error", { type: "unavailable-id" } satisfies PeerErrorLike);
        await vi.advanceTimersByTimeAsync(0);
        // Second unavailable-id exhausts retries (terminal error)
        peers[1]?.emit("error", { type: "unavailable-id" } satisfies PeerErrorLike);
        expect(
          records.some(
            (r) =>
              r.scope === "network.transport.host" &&
              r.level === "error" &&
              r.metadata.failureStage === "peer_error" &&
              r.metadata.errorCode === "unavailable-id" &&
              r.metadata.recoverable === false,
          ),
        ).toBe(true);
        host.dispose();

        // Non-offline peer error without active relay
        records.length = 0;
        peers.length = 0;
        const host2 = createHostTransport(createHostCallbacks(), {
          onDiagnostic: bridge.onDiagnostic,
          broadcastChannelFactory: () => null,
          relayFetch: null,
          peerFactory: () => {
            const p = createMockPeer();
            peers.push(p);
            return p;
          },
        });
        host2.start("FGHIJ");
        await vi.advanceTimersByTimeAsync(0);
        peers[0]?.emit("error", { type: "invalid-id" } satisfies PeerErrorLike);
        expect(
          records.some(
            (r) =>
              r.scope === "network.transport.host" &&
              r.level === "error" &&
              r.metadata.failureStage === "peer_error" &&
              r.metadata.errorCode === "invalid-id" &&
              r.metadata.recoverable === false,
          ),
        ).toBe(true);
        host2.dispose();
        bridge.dispose();
        unsub();
      }

      // 4) Client rejected JOIN_ACK
      {
        const records: DiagnosticRecord[] = [];
        const unsub = registerDiagnosticSink((r) => records.push(r));
        const bridge = createTransportDiagnosticBridge({ attachLifecycleListeners: false });
        const mockPeer = createMockPeer();
        connHolder.current = null;
        const client = createClientTransport(createClientCallbacks(), {
          onDiagnostic: bridge.onDiagnostic,
          broadcastChannelFactory: () => null,
          relayFetch: null,
          localProbeTimeoutMs: 0,
          peerFactory: () => mockPeer,
        });
        client.connect("ABCDE", "p1", "Dana");
        await vi.advanceTimersByTimeAsync(10);
        mockPeer.emit("open", "client-peer-1");
        getCurrentConn()?.emit("data", {
          type: "JOIN_ACK",
          playerId: "p1",
          accepted: false,
          reasonCode: "ROOM_FULL",
          reason: "Sensitive raw text for Dana in ABCDE",
        });
        expect(
          records.some(
            (r) =>
              r.scope === "network.transport.client" &&
              r.level === "error" &&
              r.metadata.failureStage === "join_rejected" &&
              r.metadata.errorCode === "ROOM_FULL" &&
              r.metadata.recoverable === false,
          ),
        ).toBe(true);
        expect(JSON.stringify(records)).not.toContain("Sensitive raw text");
        client.dispose();
        bridge.dispose();
        unsub();
      }

      // 5) Client exhausted peer-unavailable retries flushes buffered peer_unavailable_retry warnings when warnSampleRate is 0
      {
        const beacons: Array<{ url: string; data: BodyInit | null | undefined }> = [];
        Object.defineProperty(navigator, "sendBeacon", {
          configurable: true,
          value: vi.fn((url: string, data: BodyInit | null | undefined) => {
            beacons.push({ url, data });
            return true;
          }),
        });
        const unsub = registerDiagnosticSink(
          createDiagnosticTelemetrySink({ warnSampleRate: 0, maxEvents: 10 }),
        );
        const bridge = createTransportDiagnosticBridge({
          attachLifecycleListeners: false,
          throttleWindowMs: 10_000,
        });
        const peers: Array<ReturnType<typeof createMockPeer>> = [];
        const client = createClientTransport(createClientCallbacks(), {
          onDiagnostic: bridge.onDiagnostic,
          broadcastChannelFactory: () => null,
          relayFetch: null,
          localProbeTimeoutMs: 0,
          maxPeerUnavailableRetries: 1,
          peerUnavailableRetryDelayMs: 50,
          peerFactory: () => {
            const p = createMockPeer();
            peers.push(p);
            return p;
          },
        });
        client.connect("ABCDE", "p1", "Dana");
        await vi.advanceTimersByTimeAsync(10);
        // Attempt 1 -> peer_error (warn) + peer_unavailable_retry (warn) buffered, 0 beacons sent
        peers[0]?.emit("error", { type: "peer-unavailable" } satisfies PeerErrorLike);
        expect(beacons).toHaveLength(0);

        // Retry fires and exhausts -> terminal peer_error (level: error) flushes buffered warnings
        await vi.advanceTimersByTimeAsync(60);
        peers[1]?.emit("error", { type: "peer-unavailable" } satisfies PeerErrorLike);

        expect(beacons.length).toBeGreaterThanOrEqual(2);
        const payloads = await Promise.all(
          beacons.map(async (b) => {
            const text =
              typeof b.data === "string"
                ? b.data
                : b.data instanceof Blob
                  ? await b.data.text()
                  : String(b.data ?? "");
            return JSON.parse(text) as Record<string, unknown>;
          }),
        );
        expect(
          payloads.some(
            (p) =>
              p["level"] === "warn" &&
              (p["metadata"] as Record<string, unknown>)?.["failureStage"] ===
                "peer_unavailable_retry",
          ),
        ).toBe(true);
        expect(
          payloads.some(
            (p) =>
              p["level"] === "error" &&
              (p["metadata"] as Record<string, unknown>)?.["failureStage"] === "peer_error" &&
              (p["metadata"] as Record<string, unknown>)?.["recoverable"] === false,
          ),
        ).toBe(true);

        client.dispose();
        bridge.dispose();
        unsub();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("maps transport_error with roomIdHash and burst throttling, and splits relay_rtt into relay_poll, relay_write, and relay_error buckets", () => {
    const records: DiagnosticRecord[] = [];
    registerDiagnosticSink((record) => records.push(record));

    const sendBeacon = vi.fn(() => true);
    vi.stubGlobal("navigator", { sendBeacon });

    const disposeRum = initRumTelemetry({
      allowInTest: true,
      endpoint: "/api/rum",
      sampleRate: 1,
      scheduleIdle: () => () => {},
    });
    setRumScreenPhase("room", "input");

    let currentMs = 1_000;
    const bridge = createTransportDiagnosticBridge({
      throttleWindowMs: 10_000,
      rttWindowSize: 10,
      now: () => currentMs,
      attachLifecycleListeners: false,
    });

    // 1. transport_error maps cleanly with roomIdHash and obeys 10s burst throttle
    const errEvent: TransportDiagnosticEvent = {
      ts: 1_000,
      role: "client",
      mode: "peer",
      hasRoomCode: true,
      roomIdHash: "r_0123456789abcdef",
      kind: "transport_error",
      failureStage: "peer_send",
      errorKind: "network",
    };
    bridge.onDiagnostic(errEvent);
    bridge.onDiagnostic({ ...errEvent, ts: 2_000 });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      scope: "network.transport.client",
      level: "warn",
      errorName: "TransportError",
      metadata: {
        failureStage: "peer_send",
        transportMode: "peer",
        errorKind: "network",
        roomIdHash: "r_0123456789abcdef",
        recoverable: true,
      },
    });

    currentMs += 10_001;
    bridge.onDiagnostic({ ...errEvent, ts: currentMs });
    expect(records).toHaveLength(2);

    // 2. relay_rtt splits into relay_poll, relay_write, and relay_error independently
    bridge.onDiagnostic({
      ts: 10,
      role: "client",
      mode: "relay",
      hasRoomCode: true,
      kind: "relay_rtt",
      action: "client_poll",
      rttMs: 40,
      ok: true,
      httpStatus: 200,
    });
    bridge.onDiagnostic({
      ts: 11,
      role: "client",
      mode: "relay",
      hasRoomCode: true,
      kind: "relay_rtt",
      action: "client_send",
      rttMs: 120,
      ok: true,
      httpStatus: 200,
    });
    bridge.onDiagnostic({
      ts: 12,
      role: "client",
      mode: "relay",
      hasRoomCode: true,
      kind: "relay_rtt",
      action: "client_poll",
      rttMs: 15,
      ok: false,
      httpStatus: 503,
    });
    bridge.onDiagnostic({
      ts: 13,
      role: "host",
      mode: "relay",
      hasRoomCode: true,
      kind: "relay_rtt",
      action: "host_transfer",
      rttMs: 210,
      ok: true,
      httpStatus: 200,
    });

    bridge.flush();

    const summaries = __getRumQueueSnapshotForTests().filter(
      (entry) => entry.kind === "transport_rtt",
    );
    expect(summaries).toHaveLength(4);
    expect(summaries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "client",
          mode: "relay",
          metric: "relay_poll",
          count: 1,
          avgMs: 40,
        }),
        expect.objectContaining({
          role: "client",
          mode: "relay",
          metric: "relay_write",
          count: 1,
          avgMs: 120,
        }),
        expect.objectContaining({
          role: "client",
          mode: "relay",
          metric: "relay_error",
          count: 1,
          avgMs: 15,
        }),
        expect.objectContaining({
          role: "host",
          mode: "relay",
          metric: "relay_write",
          count: 1,
          avgMs: 210,
        }),
      ]),
    );

    bridge.dispose();
    disposeRum();
  });

  it("forwards allowlisted WebRTC ICE snapshot, signaling_disconnected, and ice_candidate_pair metadata with burst throttling intact", () => {
    const records: DiagnosticRecord[] = [];
    registerDiagnosticSink((record) => records.push(record));

    let currentMs = 5_000;
    const bridge = createTransportDiagnosticBridge({
      now: () => currentMs,
      throttleWindowMs: 10_000,
      attachLifecycleListeners: false,
    });

    const events: TransportDiagnosticEvent[] = [
      {
        ts: 5001,
        role: "client",
        mode: "peer",
        hasRoomCode: true,
        roomIdHash: "r_1234567890abcdef",
        kind: "connect_timeout",
        timeoutMs: 15_000,
        reconnectCount: 0,
        iceConnectionState: "checking",
        iceGatheringState: "gathering",
        connectionState: "connecting",
        signalingState: "have-local-offer",
      },
      {
        ts: 5002,
        role: "client",
        mode: "peer",
        hasRoomCode: true,
        roomIdHash: "r_1234567890abcdef",
        kind: "peer_error",
        source: "connection",
        peerErrorType: "HEARTBEAT_TIMEOUT",
        reconnectCount: 1,
        iceConnectionState: "disconnected",
        iceGatheringState: "complete",
        connectionState: "disconnected",
        signalingState: "stable",
      },
      {
        ts: 5003,
        role: "client",
        mode: "peer",
        hasRoomCode: true,
        roomIdHash: "r_1234567890abcdef",
        kind: "offline",
        reason: "heartbeat_timeout",
        errorCode: "HEARTBEAT_TIMEOUT",
        reconnectCount: 3,
        iceConnectionState: "failed",
        iceGatheringState: "complete",
        connectionState: "failed",
        signalingState: "closed",
      },
      {
        ts: 5004,
        role: "client",
        mode: "peer",
        hasRoomCode: true,
        roomIdHash: "r_1234567890abcdef",
        kind: "signaling_disconnected",
        dataChannelOpen: true,
        peerDestroyed: false,
        reconnectCount: 0,
        iceConnectionState: "connected",
        iceGatheringState: "complete",
        connectionState: "connected",
        signalingState: "stable",
      },
      // Duplicate signaling_disconnected within throttleWindowMs should be throttled
      {
        ts: 5005,
        role: "client",
        mode: "peer",
        hasRoomCode: true,
        roomIdHash: "r_1234567890abcdef",
        kind: "signaling_disconnected",
        dataChannelOpen: true,
        peerDestroyed: false,
        reconnectCount: 0,
        iceConnectionState: "connected",
        signalingState: "stable",
      },
      {
        ts: 5006,
        role: "host",
        mode: "peer",
        hasRoomCode: true,
        roomIdHash: "r_1234567890abcdef",
        kind: "ice_candidate_pair",
        localCandidateType: "srflx",
        remoteCandidateType: "prflx",
        candidateProtocol: "udp",
        iceConnectionState: "connected",
        iceGatheringState: "complete",
        connectionState: "connected",
        signalingState: "stable",
      },
      // Duplicate ice_candidate_pair within throttleWindowMs should be throttled
      {
        ts: 5007,
        role: "host",
        mode: "peer",
        hasRoomCode: true,
        roomIdHash: "r_1234567890abcdef",
        kind: "ice_candidate_pair",
        localCandidateType: "srflx",
        remoteCandidateType: "prflx",
        candidateProtocol: "udp",
      },
    ];

    for (const event of events) {
      currentMs += 100;
      bridge.onDiagnostic(event);
    }

    expect(records).toHaveLength(5);

    expect(records[0]).toMatchObject({
      scope: "network.transport.client",
      level: "error",
      errorName: "TransportConnectTimeout",
      metadata: {
        failureStage: "connect_timeout",
        iceConnectionState: "checking",
        iceGatheringState: "gathering",
        connectionState: "connecting",
        signalingState: "have-local-offer",
      },
    });

    expect(records[1]).toMatchObject({
      scope: "network.transport.client",
      level: "warn",
      errorName: "PeerTransportError",
      metadata: {
        failureStage: "peer_error",
        errorCode: "HEARTBEAT_TIMEOUT",
        iceConnectionState: "disconnected",
        iceGatheringState: "complete",
        connectionState: "disconnected",
        signalingState: "stable",
      },
    });

    expect(records[2]).toMatchObject({
      scope: "network.transport.client",
      level: "error",
      errorName: "TransportOffline",
      metadata: {
        failureStage: "offline",
        reason: "heartbeat_timeout",
        iceConnectionState: "failed",
        iceGatheringState: "complete",
        connectionState: "failed",
        signalingState: "closed",
      },
    });

    expect(records[3]).toMatchObject({
      scope: "network.transport.client",
      level: "warn",
      errorName: "SignalingDisconnected",
      metadata: {
        failureStage: "signaling_disconnected",
        reason: "data_channel_open",
        source: "peer",
        recoverable: true,
        iceConnectionState: "connected",
        iceGatheringState: "complete",
        connectionState: "connected",
        signalingState: "stable",
      },
    });

    expect(records[4]).toMatchObject({
      scope: "network.transport.host",
      level: "warn",
      errorName: "IceCandidatePair",
      metadata: {
        failureStage: "ice_candidate_pair",
        source: "connection",
        recoverable: true,
        localCandidateType: "srflx",
        remoteCandidateType: "prflx",
        candidateProtocol: "udp",
        iceConnectionState: "connected",
        iceGatheringState: "complete",
        connectionState: "connected",
        signalingState: "stable",
      },
    });

    for (const record of records) {
      for (const key of Object.keys(record.metadata)) {
        expect(ALLOWED_KEY_SET.has(key)).toBe(true);
      }
    }

    // After throttle window elapses, signaling_disconnected emits again
    currentMs += 10_000;
    bridge.onDiagnostic({
      ts: currentMs,
      role: "client",
      mode: "peer",
      hasRoomCode: true,
      roomIdHash: "r_1234567890abcdef",
      kind: "signaling_disconnected",
      dataChannelOpen: true,
      peerDestroyed: false,
      reconnectCount: 0,
    });
    expect(records).toHaveLength(6);

    bridge.dispose();
  });
});
