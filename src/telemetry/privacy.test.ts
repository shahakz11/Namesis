import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadTelemetryOptOutPreference,
  saveTelemetryOptOutPreference,
} from "@/network/storage/preferences";
import { TELEMETRY_OPT_OUT_STORAGE_KEY } from "@/network/storageKeys";
import {
  __resetTelemetryBridgeForTests,
  __setErrorReporterImporterForTests,
  reportClientError as reportClientErrorViaBridge,
} from "./bootBridge";
import {
  __resetDiagnosticsForTests,
  createDiagnosticTelemetrySink,
  flushBufferedDiagnosticWarnings,
  initDiagnosticTelemetry,
  registerDiagnosticSink,
  reportDiagnostic,
} from "./diagnostics";
import { __resetErrorReporterForTests, reportClientError } from "./errorReporter";
import {
  clearTelemetryBuffers,
  isBrowserPrivacySignalEnabled,
  isTelemetryAllowed,
  isTelemetryOptedOut,
} from "./privacy";
import {
  __getRumQueueSnapshotForTests,
  __resetRumForTests,
  flushRumQueue,
  initRumTelemetry,
} from "./rum";
import { recordChunkLoad } from "./rumState";
import { sendTelemetryPayload } from "./transport";

describe("Client telemetry privacy (DNT, GPC, and opt-out)", () => {
  const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
  const originalDoNotTrack = Object.getOwnPropertyDescriptor(navigator, "doNotTrack");
  const originalMsDoNotTrack = Object.getOwnPropertyDescriptor(navigator, "msDoNotTrack");
  const originalGpc = Object.getOwnPropertyDescriptor(navigator, "globalPrivacyControl");
  const originalWindowDnt = Object.getOwnPropertyDescriptor(window, "doNotTrack");
  const originalFetch = globalThis.fetch;

  let sendBeaconMock: ReturnType<typeof vi.fn>;
  let fetchMock: ReturnType<typeof vi.fn>;

  function restoreProp(
    target: object,
    key: string,
    descriptor: PropertyDescriptor | undefined,
  ): void {
    if (descriptor) {
      Object.defineProperty(target, key, descriptor);
    } else {
      delete (target as Record<string, unknown>)[key];
    }
  }

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    __resetRumForTests();
    __resetDiagnosticsForTests();
    __resetErrorReporterForTests();
    __resetTelemetryBridgeForTests();

    Object.defineProperty(navigator, "doNotTrack", { configurable: true, value: null });
    Object.defineProperty(navigator, "msDoNotTrack", { configurable: true, value: undefined });
    Object.defineProperty(navigator, "globalPrivacyControl", {
      configurable: true,
      value: undefined,
    });
    Object.defineProperty(window, "doNotTrack", { configurable: true, value: undefined });

    sendBeaconMock = vi.fn(() => true);
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: sendBeaconMock,
    });

    fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    __resetRumForTests();
    __resetDiagnosticsForTests();
    __resetErrorReporterForTests();
    __resetTelemetryBridgeForTests();

    restoreProp(navigator, "sendBeacon", originalSendBeacon);
    restoreProp(navigator, "doNotTrack", originalDoNotTrack);
    restoreProp(navigator, "msDoNotTrack", originalMsDoNotTrack);
    restoreProp(navigator, "globalPrivacyControl", originalGpc);
    restoreProp(window, "doNotTrack", originalWindowDnt);
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("returns allowed by default and blocks when DNT, msDoNotTrack, window.doNotTrack, GPC, or opt-out is set", () => {
    expect(TELEMETRY_OPT_OUT_STORAGE_KEY).toBe("namesis_telemetry_opt_out_v1");
    expect(isBrowserPrivacySignalEnabled()).toBe(false);
    expect(isTelemetryOptedOut()).toBe(false);
    expect(isTelemetryAllowed()).toBe(true);

    // navigator.doNotTrack === "1"
    Object.defineProperty(navigator, "doNotTrack", { configurable: true, value: "1" });
    expect(isBrowserPrivacySignalEnabled()).toBe(true);
    expect(isTelemetryAllowed()).toBe(false);
    Object.defineProperty(navigator, "doNotTrack", { configurable: true, value: "0" });
    expect(isBrowserPrivacySignalEnabled()).toBe(false);
    expect(isTelemetryAllowed()).toBe(true);

    // window.doNotTrack === "1"
    Object.defineProperty(window, "doNotTrack", { configurable: true, value: "1" });
    expect(isBrowserPrivacySignalEnabled()).toBe(true);
    expect(isTelemetryAllowed()).toBe(false);
    Object.defineProperty(window, "doNotTrack", { configurable: true, value: undefined });

    // navigator.msDoNotTrack === "1"
    Object.defineProperty(navigator, "msDoNotTrack", { configurable: true, value: "1" });
    expect(isBrowserPrivacySignalEnabled()).toBe(true);
    expect(isTelemetryAllowed()).toBe(false);
    Object.defineProperty(navigator, "msDoNotTrack", { configurable: true, value: undefined });

    // navigator.globalPrivacyControl === true
    Object.defineProperty(navigator, "globalPrivacyControl", { configurable: true, value: true });
    expect(isBrowserPrivacySignalEnabled()).toBe(true);
    expect(isTelemetryAllowed()).toBe(false);
    Object.defineProperty(navigator, "globalPrivacyControl", { configurable: true, value: false });
    expect(isBrowserPrivacySignalEnabled()).toBe(false);
    expect(isTelemetryAllowed()).toBe(true);

    // localStorage opt-out ("true" and "1")
    localStorage.setItem(TELEMETRY_OPT_OUT_STORAGE_KEY, "true");
    expect(isTelemetryOptedOut()).toBe(true);
    expect(isTelemetryAllowed()).toBe(false);

    localStorage.setItem(TELEMETRY_OPT_OUT_STORAGE_KEY, "1");
    expect(isTelemetryOptedOut()).toBe(true);
    expect(isTelemetryAllowed()).toBe(false);

    localStorage.setItem(TELEMETRY_OPT_OUT_STORAGE_KEY, "false");
    expect(isTelemetryOptedOut()).toBe(false);
    expect(isTelemetryAllowed()).toBe(true);
  });

  it("persists and loads telemetry opt-out preference safely via preferences helpers", () => {
    expect(loadTelemetryOptOutPreference()).toBe(false);
    expect(saveTelemetryOptOutPreference(true)).toBe(true);
    expect(localStorage.getItem(TELEMETRY_OPT_OUT_STORAGE_KEY)).toBe("true");
    expect(loadTelemetryOptOutPreference()).toBe(true);
    expect(isTelemetryOptedOut()).toBe(true);

    expect(saveTelemetryOptOutPreference(false)).toBe(true);
    expect(localStorage.getItem(TELEMETRY_OPT_OUT_STORAGE_KEY)).toBe("false");
    expect(loadTelemetryOptOutPreference()).toBe(false);
    expect(isTelemetryOptedOut()).toBe(false);
  });

  it("never throws when navigator or localStorage getters throw in restricted environments", () => {
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect(isTelemetryOptedOut()).toBe(false);
    expect(isTelemetryAllowed()).toBe(true);
    getItemSpy.mockRestore();

    Object.defineProperty(navigator, "doNotTrack", {
      configurable: true,
      get() {
        throw new Error("restricted");
      },
    });
    expect(() => isBrowserPrivacySignalEnabled()).not.toThrow();
    expect(isBrowserPrivacySignalEnabled()).toBe(false);
  });

  it.each([
    {
      label: "localStorage opt-out",
      activate: () => localStorage.setItem(TELEMETRY_OPT_OUT_STORAGE_KEY, "true"),
    },
    {
      label: "navigator.doNotTrack",
      activate: () =>
        Object.defineProperty(navigator, "doNotTrack", { configurable: true, value: "1" }),
    },
    {
      label: "navigator.globalPrivacyControl",
      activate: () =>
        Object.defineProperty(navigator, "globalPrivacyControl", {
          configurable: true,
          value: true,
        }),
    },
  ])("transmits 0 beacons across all client emitters when $label is active", ({ activate }) => {
    activate();

    // 1. sendTelemetryPayload
    expect(sendTelemetryPayload("/api/telemetry", { v: 1 })).toBe(false);

    // 2. initRumTelemetry + flushRumQueue
    const loadWebVitals = vi.fn(() => Promise.resolve({} as never));
    const disposeRum = initRumTelemetry({
      allowInTest: true,
      endpoint: "/api/rum",
      sampleRate: 1,
      loadWebVitals,
    });
    recordChunkLoad("privacy", 25, "ok");
    flushRumQueue();
    expect(loadWebVitals).not.toHaveBeenCalled();
    disposeRum();

    // 3. initDiagnosticTelemetry & createDiagnosticTelemetrySink
    const disposeDiag = initDiagnosticTelemetry({
      allowInTest: true,
      warnSampleRate: 1,
      errorSampleRate: 1,
    });
    reportDiagnostic("privacy.test", new Error("boom"), { level: "error" });
    disposeDiag();

    const directSink = createDiagnosticTelemetrySink({
      warnSampleRate: 1,
      errorSampleRate: 1,
    });
    const unregisterDirect = registerDiagnosticSink(directSink);
    reportDiagnostic("privacy.direct", new Error("boom2"), { level: "error" });
    flushBufferedDiagnosticWarnings();
    unregisterDirect();

    // 4. reportClientError
    expect(
      reportClientError({
        kind: "error",
        error: new Error("fatal"),
      }),
    ).toBe(false);

    // 5. sendInlineClientErrorBeacon via bootBridge (mount_error sends inline synchronously)
    __setErrorReporterImporterForTests(() => Promise.reject(new Error("chunk failed")));
    reportClientErrorViaBridge({
      kind: "mount_error",
      error: new Error("mount crash"),
      phase: "boot",
    });

    expect(sendBeaconMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("immediately drops queued RUM and diagnostic buffers when opted out at runtime", () => {
    const disposeRum = initRumTelemetry({
      allowInTest: true,
      endpoint: "/api/rum",
      sampleRate: 1,
      scheduleIdle: () => () => {},
    });
    recordChunkLoad("home", 42, "ok");
    expect(__getRumQueueSnapshotForTests()).toHaveLength(1);

    const disposeDiag = initDiagnosticTelemetry({
      allowInTest: true,
      warnSampleRate: 0,
      errorSampleRate: 1,
      warnBreadcrumbBufferSize: 5,
    });
    // Unsampled warning is buffered in memory waiting for a terminal error
    reportDiagnostic("net.retry", new Error("transient"), { level: "warn" });
    expect(sendBeaconMock).not.toHaveBeenCalled();

    // User toggles telemetry off at runtime
    saveTelemetryOptOutPreference(true);
    clearTelemetryBuffers();

    // RUM queue is emptied immediately and flushing sends nothing
    expect(__getRumQueueSnapshotForTests()).toHaveLength(0);
    flushRumQueue();

    // Flushing diagnostic warnings or reporting an error sends nothing
    flushBufferedDiagnosticWarnings();
    reportDiagnostic("net.fatal", new Error("terminal"), { level: "error" });

    expect(sendBeaconMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();

    // Even if user re-enables telemetry later, previously dropped breadcrumbs are gone
    saveTelemetryOptOutPreference(false);
    flushBufferedDiagnosticWarnings();
    flushRumQueue();
    expect(sendBeaconMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();

    disposeDiag();
    disposeRum();
  });
});
