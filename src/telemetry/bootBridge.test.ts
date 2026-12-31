import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __getBootTelemetryQueueLengthForTests,
  __resetTelemetryBridgeForTests,
  __setErrorReporterImporterForTests,
  attachDiagnosticsModule,
  attachErrorReporterModule,
  initDiagnosticTelemetryDeferred,
  loadDiagnosticsModule,
  loadErrorReporterModule,
  MAX_BOOT_TELEMETRY_QUEUE_SIZE,
  MAX_FALLBACK_BEACONS_PER_SESSION,
  recordChunkLoad,
  reportClientError,
  reportDiagnostic,
  setRumScreenPhase,
} from "@/telemetry/bootBridge";
import {
  __resetDiagnosticsForTests,
  type DiagnosticRecord,
  initDiagnosticTelemetry,
  registerDiagnosticSink,
  reportDiagnostic as reportDiagnosticDirect,
} from "@/telemetry/diagnostics";
import {
  __resetErrorReporterForTests,
  reportClientError as reportClientErrorDirect,
} from "@/telemetry/errorReporter";
import {
  __getRumQueueSnapshotForTests,
  __resetRumForTests,
  getRumScreenPhase,
  initRumTelemetry,
} from "@/telemetry/rum";
import { validateTelemetryPayload } from "../../server/telemetry";

function readBlob(blob: Blob): Promise<string> {
  return new Promise((resolveBlob, rejectBlob) => {
    const reader = new FileReader();
    reader.onload = () => resolveBlob(String(reader.result ?? ""));
    reader.onerror = () => rejectBlob(reader.error ?? new Error("FileReader failed"));
    reader.readAsText(blob);
  });
}

describe("src/telemetry/bootBridge", () => {
  beforeEach(() => {
    __resetTelemetryBridgeForTests();
    __resetDiagnosticsForTests();
    __resetErrorReporterForTests();
    __resetRumForTests();
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    __resetDiagnosticsForTests();
    __resetErrorReporterForTests();
    __resetRumForTests();
    __resetTelemetryBridgeForTests();
    // Re-attach real handlers for any subsequent tests in the same worker
    attachDiagnosticsModule({
      reportDiagnostic: reportDiagnosticDirect,
      initDiagnosticTelemetry,
    });
    attachErrorReporterModule(reportClientErrorDirect);
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it("caps the in-memory boot queue at 20 entries and flushes buffered diagnostics in order with privacy scrubbing", async () => {
    window.localStorage.setItem("namesis_solo_nickname_v1", "SecretBootPlayer");
    const captured: DiagnosticRecord[] = [];
    const unsubscribe = registerDiagnosticSink((record) => {
      captured.push(record);
    });

    try {
      for (let i = 0; i < MAX_BOOT_TELEMETRY_QUEUE_SIZE + 5; i += 1) {
        reportDiagnostic(
          `boot.step_${i}`,
          new Error(`Failed for SecretBootPlayer token hostToken=htok_secret_${i}`),
          { failureStage: `stage_${i}` },
        );
      }

      expect(MAX_BOOT_TELEMETRY_QUEUE_SIZE).toBe(20);
      expect(__getBootTelemetryQueueLengthForTests()).toBe(20);
      expect(captured).toHaveLength(0);

      await loadDiagnosticsModule();

      expect(__getBootTelemetryQueueLengthForTests()).toBe(0);
      expect(captured).toHaveLength(20);
      expect(captured[0]?.scope).toBe("boot.step_0");
      expect(captured[19]?.scope).toBe("boot.step_19");
      for (const record of captured) {
        expect(record.message).not.toContain("SecretBootPlayer");
        expect(record.message).not.toContain("htok_secret_");
      }
    } finally {
      unsubscribe();
    }
  });

  it("registers deferred diagnostic telemetry sinks before flushing queued diagnostics and honors early dispose", async () => {
    const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
    const beaconCalls: Array<{ url: string; blob: Blob }> = [];
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: vi.fn((url: string, data: BodyInit | null | undefined) => {
        if (data instanceof Blob) {
          beaconCalls.push({ url, blob: data });
        }
        return true;
      }),
    });

    try {
      // 1. Disposed before hydration -> sink is never registered
      const disposeCanceled = initDiagnosticTelemetryDeferred({
        allowInTest: true,
        warnSampleRate: 1,
      });
      disposeCanceled();

      // 2. Active registration -> receives buffered boot diagnostic on hydration
      const disposeActive = initDiagnosticTelemetryDeferred({
        allowInTest: true,
        warnSampleRate: 1,
      });
      reportDiagnostic("boot.early_warn", new Error("Early boot warning"), {
        level: "warn",
        failureStage: "boot",
      });

      expect(beaconCalls).toHaveLength(0);
      await loadDiagnosticsModule();
      expect(beaconCalls).toHaveLength(1);

      const payload = JSON.parse(await readBlob(beaconCalls[0]!.blob)) as Record<string, unknown>;
      expect(payload["kind"]).toBe("diagnostic");
      expect(payload["scope"]).toBe("boot.early_warn");

      disposeActive();
      reportDiagnostic("boot.after_dispose", new Error("After dispose"), { level: "error" });
      expect(beaconCalls).toHaveLength(1);
    } finally {
      if (originalSendBeacon) {
        Object.defineProperty(navigator, "sendBeacon", originalSendBeacon);
      } else {
        delete (navigator as { sendBeacon?: unknown }).sendBeacon;
      }
    }
  });

  it("immediately loads errorReporter on non-boot early reportClientError and flushes scrubbed beacons without blocking", async () => {
    const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
    const beaconCalls: Array<{ url: string; blob: Blob }> = [];
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: vi.fn((url: string, data: BodyInit | null | undefined) => {
        if (data instanceof Blob) {
          beaconCalls.push({ url, blob: data });
        }
        return true;
      }),
    });

    try {
      window.localStorage.setItem("namesis_solo_nickname_v1", "BootCrashNick");
      const syncResult = reportClientError({
        kind: "error",
        error: new Error("Runtime failed for BootCrashNick reconnectToken=rtok_secret_99"),
        phase: "home",
      });

      // Non-blocking: non-boot errors are queued synchronously while dynamic import resolves
      expect(syncResult).toBe(false);

      await vi.waitFor(() => {
        expect(beaconCalls).toHaveLength(1);
      });

      const raw = await readBlob(beaconCalls[0]!.blob);
      const payload = JSON.parse(raw) as Record<string, unknown>;
      expect(payload["kind"]).toBe("error");
      expect(payload["phase"]).toBe("home");
      expect(raw).not.toContain("BootCrashNick");
      expect(raw).not.toContain("rtok_secret_99");
    } finally {
      if (originalSendBeacon) {
        Object.defineProperty(navigator, "sendBeacon", originalSendBeacon);
      } else {
        delete (navigator as { sendBeacon?: unknown }).sendBeacon;
      }
    }
  });

  it("buffers early setRumScreenPhase and recordChunkLoad calls and replays them in order when RUM initializes", () => {
    recordChunkLoad("en", 14.2, "ok");
    setRumScreenPhase("room", "lobby");
    recordChunkLoad("lobby", 28.7, "ok");
    setRumScreenPhase("room", "results");

    expect(__getBootTelemetryQueueLengthForTests()).toBe(4);
    expect(getRumScreenPhase()).toBe("room:results");

    const disposeRum = initRumTelemetry({
      allowInTest: true,
      endpoint: "/api/rum",
      sampleRate: 1,
      sessionId: "sess_boot_queue_123",
      scheduleIdle: () => () => {},
    });

    try {
      expect(__getBootTelemetryQueueLengthForTests()).toBe(0);
      expect(getRumScreenPhase()).toBe("room:results");

      const events = __getRumQueueSnapshotForTests();
      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({
        kind: "chunk",
        chunk: "en",
        outcome: "ok",
        phase: "home",
      });
      expect(events[1]).toMatchObject({
        kind: "chunk",
        chunk: "lobby",
        outcome: "ok",
        phase: "room:lobby",
      });
    } finally {
      disposeRum();
    }
  });

  it("sends scrubbed preload_error beacons synchronously via inline fallback when errorReporter is not loaded and avoids duplicates on attach", async () => {
    const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
    const beaconCalls: Array<{ url: string; blob: Blob }> = [];
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: vi.fn((url: string, data: BodyInit | null | undefined) => {
        if (data instanceof Blob) {
          beaconCalls.push({ url, blob: data });
        }
        return true;
      }),
    });

    try {
      window.history.replaceState({}, "", "/play?room=ABCDE#secret");

      const syncResult = reportClientError({
        kind: "preload_error",
        error: new Error(
          "Failed to fetch https://namesis.app/assets/chunk.js?room=ABCDE#frag hostToken=htok_secret_1",
        ),
        phase: "boot",
      });

      // Sent synchronously before any dynamic chunk import or reload
      expect(syncResult).toBe(true);
      expect(beaconCalls).toHaveLength(1);
      expect(__getBootTelemetryQueueLengthForTests()).toBe(0);

      // Attaching the full errorReporter later must not replay a duplicate beacon
      attachErrorReporterModule(reportClientErrorDirect);
      expect(beaconCalls).toHaveLength(1);

      expect(beaconCalls[0]?.url).toBe("/api/telemetry");
      const raw = await readBlob(beaconCalls[0]!.blob);
      const payload = JSON.parse(raw) as Record<string, unknown>;
      expect(validateTelemetryPayload(payload)).toMatchObject({ ok: true });
      expect(payload["v"]).toBe(1);
      expect(payload["kind"]).toBe("preload_error");
      expect(payload["phase"]).toBe("boot");
      expect(payload["path"]).toBe("/play");
      expect(typeof payload["release"]).toBe("string");
      expect(typeof payload["ts"]).toBe("number");
      expect(raw).not.toContain("ABCDE");
      expect(raw).not.toContain("?room=");
      expect(raw).not.toContain("#secret");
      expect(raw).not.toContain("#frag");
      expect(raw).not.toContain("htok_secret_1");
    } finally {
      window.history.replaceState({}, "", "/");
      if (originalSendBeacon) {
        Object.defineProperty(navigator, "sendBeacon", originalSendBeacon);
      } else {
        delete (navigator as { sendBeacon?: unknown }).sendBeacon;
      }
    }
  });

  it("drains queued non-boot client errors through the inline beacon fallback when errorReporter chunk import rejects", async () => {
    const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
    const beaconCalls: Array<{ url: string; blob: Blob }> = [];
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: vi.fn((url: string, data: BodyInit | null | undefined) => {
        if (data instanceof Blob) {
          beaconCalls.push({ url, blob: data });
        }
        return true;
      }),
    });

    try {
      window.localStorage.setItem("namesis_solo_nickname_v1", "QueuedPlayerNick");
      __setErrorReporterImporterForTests(() =>
        Promise.reject(new TypeError("Failed to fetch errorReporter chunk")),
      );

      const syncResult = reportClientError({
        kind: "error",
        error: new Error(
          "Lobby crash for QueuedPlayerNick clientToken=ctok_secret_42 at https://namesis.app/?room=ZZZZZ#hash",
        ),
        phase: "room:lobby",
      });
      expect(syncResult).toBe(false);
      expect(__getBootTelemetryQueueLengthForTests()).toBe(1);

      await loadErrorReporterModule();

      expect(__getBootTelemetryQueueLengthForTests()).toBe(0);
      expect(beaconCalls).toHaveLength(1);

      // Attaching the full reporter later must not emit duplicates for already-drained entries
      attachErrorReporterModule(reportClientErrorDirect);
      expect(beaconCalls).toHaveLength(1);

      const raw = await readBlob(beaconCalls[0]!.blob);
      const payload = JSON.parse(raw) as Record<string, unknown>;
      expect(validateTelemetryPayload(payload)).toMatchObject({ ok: true });
      expect(payload["kind"]).toBe("error");
      expect(payload["phase"]).toBe("room:lobby");
      expect(raw).not.toContain("QueuedPlayerNick");
      expect(raw).not.toContain("ctok_secret_42");
      expect(raw).not.toContain("ZZZZZ");
      expect(raw).not.toContain("#hash");
    } finally {
      if (originalSendBeacon) {
        Object.defineProperty(navigator, "sendBeacon", originalSendBeacon);
      } else {
        delete (navigator as { sendBeacon?: unknown }).sendBeacon;
      }
    }
  });

  it("deduplicates and caps inline fallback beacons per session and never throws on transport or hostile error failures", () => {
    const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
    const sendBeaconSpy = vi.fn(() => true);
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: sendBeaconSpy,
    });

    try {
      // Duplicate preload_error events are deduplicated
      expect(
        reportClientError({
          kind: "preload_error",
          message: "Chunk A failed",
          phase: "boot",
        }),
      ).toBe(true);
      expect(
        reportClientError({
          kind: "preload_error",
          message: "Chunk A failed",
          phase: "boot",
        }),
      ).toBe(false);
      expect(sendBeaconSpy).toHaveBeenCalledTimes(1);

      // Distinct events are capped at MAX_FALLBACK_BEACONS_PER_SESSION
      for (let i = 0; i < MAX_FALLBACK_BEACONS_PER_SESSION + 4; i += 1) {
        reportClientError({
          kind: "preload_error",
          message: `Distinct preload failure ${i}`,
          phase: "boot",
        });
      }
      expect(sendBeaconSpy).toHaveBeenCalledTimes(MAX_FALLBACK_BEACONS_PER_SESSION);

      // Transport and hostile error getters never throw
      __resetTelemetryBridgeForTests();
      sendBeaconSpy.mockImplementation(() => {
        throw new Error("sendBeacon exploded");
      });
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
        throw new Error("fetch exploded");
      });

      const hostileError = {};
      Object.defineProperty(hostileError, "name", {
        get() {
          throw new Error("hostile name getter");
        },
      });
      Object.defineProperty(hostileError, "message", {
        get() {
          throw new Error("hostile message getter");
        },
      });

      expect(() =>
        reportClientError({
          kind: "preload_error",
          error: hostileError,
          phase: "boot",
        }),
      ).not.toThrow();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (originalSendBeacon) {
        Object.defineProperty(navigator, "sendBeacon", originalSendBeacon);
      } else {
        delete (navigator as { sendBeacon?: unknown }).sendBeacon;
      }
    }
  });

  it("scrubs stored nicknames, room codes, and reconnect/host tokens on inline beacons across name, message, and stack", async () => {
    const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
    const beaconCalls: Array<{ url: string; blob: Blob }> = [];
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: vi.fn((url: string, data: BodyInit | null | undefined) => {
        if (data instanceof Blob) {
          beaconCalls.push({ url, blob: data });
        }
        return true;
      }),
    });

    try {
      window.localStorage.setItem("namesis_solo_nickname_v1", "SoloSecretNick");
      window.localStorage.setItem(
        "namesis_player_profile_v1",
        JSON.stringify({ version: 1, nickname: "ProfileSecretNick", avatar: null }),
      );
      window.localStorage.setItem(
        "namesis_player_session_v1",
        JSON.stringify({
          playerId: "p1",
          roomCode: "RM777",
          nickname: "LocalPlayerNick",
          reconnectToken: "rtok_local_secret_111",
        }),
      );
      window.sessionStorage.setItem(
        "namesis_player_session_v1",
        JSON.stringify({
          playerId: "p2",
          roomCode: "SS888",
          nickname: "SessionPlayerNick",
          reconnectToken: "rtok_session_secret_222",
        }),
      );
      window.localStorage.setItem(
        "namesis_host_session_v1",
        JSON.stringify({
          roomCode: "HS999",
          hostNickname: "HostSecretNick",
          relayHostToken: "htok_relay_secret_333",
          playerReconnectTokens: {
            p3: "rtok_peer_secret_444",
            p4: "rtok_peer_secret_555",
          },
        }),
      );

      const err = new Error(
        "Crash for SoloSecretNick ProfileSecretNick LocalPlayerNick SessionPlayerNick HostSecretNick in RM777 SS888 HS999 tokens rtok_local_secret_111 rtok_session_secret_222 htok_relay_secret_333 rtok_peer_secret_444 rtok_peer_secret_555 ExtraCallerSecret",
      );
      err.name = "Error (SoloSecretNick / RM777)";
      err.stack = [
        "Error: HostSecretNick htok_relay_secret_333",
        "    at join (https://namesis.app/assets/app.js:1:1) rtok_peer_secret_555 SS888",
      ].join("\n");

      const sent = reportClientError({
        kind: "mount_error",
        error: err,
        phase: "boot",
        extraSensitiveValues: ["ExtraCallerSecret"],
      });

      expect(sent).toBe(true);
      expect(beaconCalls).toHaveLength(1);
      expect(__getBootTelemetryQueueLengthForTests()).toBe(0);

      const raw = await readBlob(beaconCalls[0]!.blob);
      const payload = JSON.parse(raw) as Record<string, unknown>;
      expect(validateTelemetryPayload(payload)).toMatchObject({ ok: true });
      expect(payload["kind"]).toBe("mount_error");
      expect(payload["phase"]).toBe("boot");

      for (const secret of [
        "SoloSecretNick",
        "ProfileSecretNick",
        "LocalPlayerNick",
        "SessionPlayerNick",
        "HostSecretNick",
        "RM777",
        "SS888",
        "HS999",
        "rtok_local_secret_111",
        "rtok_session_secret_222",
        "htok_relay_secret_333",
        "rtok_peer_secret_444",
        "rtok_peer_secret_555",
        "ExtraCallerSecret",
      ]) {
        expect(raw).not.toContain(secret);
      }
    } finally {
      if (originalSendBeacon) {
        Object.defineProperty(navigator, "sendBeacon", originalSendBeacon);
      } else {
        delete (navigator as { sendBeacon?: unknown }).sendBeacon;
      }
    }
  });

  it("sends mount_error, boot_timeout, and phase:boot crashes inline synchronously and deduplicates after attachErrorReporterModule", async () => {
    const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
    const beaconCalls: Array<{ url: string; blob: Blob }> = [];
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: vi.fn((url: string, data: BodyInit | null | undefined) => {
        if (data instanceof Blob) {
          beaconCalls.push({ url, blob: data });
        }
        return true;
      }),
    });

    try {
      const mountInput = {
        kind: "mount_error" as const,
        error: new Error("Mount threw synchronously"),
        phase: "boot" as const,
      };
      const bootTimeoutInput = {
        kind: "boot_timeout" as const,
        phase: "boot" as const,
      };
      const preMountErrorInput = {
        kind: "error" as const,
        error: new TypeError("Pre-mount window error"),
        phase: "boot" as const,
      };
      const preMountRejectionInput = {
        kind: "unhandledrejection" as const,
        error: new Error("Pre-mount promise rejection"),
        phase: "boot" as const,
      };

      expect(reportClientError(mountInput)).toBe(true);
      expect(reportClientError(bootTimeoutInput)).toBe(true);
      expect(reportClientError(preMountErrorInput)).toBe(true);
      expect(reportClientError(preMountRejectionInput)).toBe(true);
      expect(__getBootTelemetryQueueLengthForTests()).toBe(0);
      expect(beaconCalls).toHaveLength(4);

      const payloads = await Promise.all(
        beaconCalls.map(async (c) => JSON.parse(await readBlob(c.blob)) as Record<string, unknown>),
      );
      expect(payloads.map((p) => p["kind"])).toEqual([
        "mount_error",
        "boot_timeout",
        "error",
        "unhandledrejection",
      ]);

      // Once errorReporter attaches, re-reporting any already-sent inline fingerprint must be skipped
      attachErrorReporterModule(reportClientErrorDirect);
      expect(reportClientError(mountInput)).toBe(false);
      expect(reportClientError(bootTimeoutInput)).toBe(false);
      expect(reportClientError(preMountErrorInput)).toBe(false);
      expect(reportClientError(preMountRejectionInput)).toBe(false);
      expect(reportClientErrorDirect(mountInput)).toBe(false);
      expect(beaconCalls).toHaveLength(4);

      // Distinct post-hydration errors still report normally
      expect(
        reportClientError({
          kind: "error",
          error: new Error("New post-hydration error"),
          phase: "home",
        }),
      ).toBe(true);
      expect(beaconCalls).toHaveLength(5);
    } finally {
      if (originalSendBeacon) {
        Object.defineProperty(navigator, "sendBeacon", originalSendBeacon);
      } else {
        delete (navigator as { sendBeacon?: unknown }).sendBeacon;
      }
    }
  });

  it("survives restricted and corrupted storage when sending inline boot error beacons", async () => {
    const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
    const beaconCalls: Array<{ url: string; blob: Blob }> = [];
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: vi.fn((url: string, data: BodyInit | null | undefined) => {
        if (data instanceof Blob) {
          beaconCalls.push({ url, blob: data });
        }
        return true;
      }),
    });

    try {
      // 1. Corrupted JSON in storage keys
      window.localStorage.setItem("namesis_player_profile_v1", "{not valid json");
      window.localStorage.setItem("namesis_player_session_v1", "[broken");
      window.sessionStorage.setItem("namesis_player_session_v1", "undefined");
      window.localStorage.setItem("namesis_host_session_v1", "{{corrupt}}");

      expect(
        reportClientError({
          kind: "mount_error",
          error: new Error("Mount crash with corrupted storage"),
          phase: "boot",
        }),
      ).toBe(true);
      expect(beaconCalls).toHaveLength(1);

      // 2. Blocked storage throwing SecurityError
      vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new DOMException("Storage disabled", "SecurityError");
      });

      expect(
        reportClientError({
          kind: "error",
          error: new Error("Pre-mount crash with restricted storage"),
          phase: "boot",
        }),
      ).toBe(true);
      expect(beaconCalls).toHaveLength(2);

      const raw = await readBlob(beaconCalls[1]!.blob);
      const payload = JSON.parse(raw) as Record<string, unknown>;
      expect(validateTelemetryPayload(payload)).toMatchObject({ ok: true });
      expect(payload["kind"]).toBe("error");
      expect(payload["phase"]).toBe("boot");
    } finally {
      if (originalSendBeacon) {
        Object.defineProperty(navigator, "sendBeacon", originalSendBeacon);
      } else {
        delete (navigator as { sendBeacon?: unknown }).sendBeacon;
      }
    }
  });
});
