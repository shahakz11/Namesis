import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetI18nForTests, setLocale } from "@/i18n";
import {
  __resetTelemetryBridgeForTests,
  attachDiagnosticsModule,
  attachErrorReporterModule,
  reportDiagnostic as reportBootDiagnostic,
} from "@/telemetry/bootBridge";
import {
  __resetDiagnosticsForTests,
  type DiagnosticRecord,
  initDiagnosticTelemetry,
  registerDiagnosticSink,
  reportDiagnostic,
} from "@/telemetry/diagnostics";
import { reportClientError as reportClientErrorDirect } from "@/telemetry/errorReporter";
import { initAppBootstrap } from "./main";

vi.mock("@/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/i18n")>();
  return {
    ...actual,
    setLocale: vi.fn(actual.setLocale),
  };
});

import {
  setupMainBootHarness,
  teardownMainBootHarness,
} from "../tests/helpers/mainBootTestHelpers";

describe("src/main.ts telemetry beacons & early diagnostic flushing", () => {
  let root: HTMLDivElement;
  let cleanup: (() => void) | null = null;

  beforeEach(() => {
    ({ root } = setupMainBootHarness());
  });

  afterEach(() => {
    teardownMainBootHarness(cleanup);
    cleanup = null;
  });

  it("sends scrubbed telemetry beacons for mount(), error, unhandledrejection, and vite:preloadError, and zero beacons for benign errors", async () => {
    const readBlob = (blob: Blob): Promise<string> =>
      new Promise((resolveBlob, rejectBlob) => {
        const reader = new FileReader();
        reader.onload = () => resolveBlob(String(reader.result ?? ""));
        reader.onerror = () => rejectBlob(reader.error ?? new Error("FileReader failed"));
        reader.readAsText(blob);
      });

    const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
    const beaconCalls: Array<{ url: string; blob: Blob }> = [];
    const beaconSpy = vi.fn((url: string, data: BodyInit | null | undefined) => {
      if (data instanceof Blob) {
        beaconCalls.push({ url, blob: data });
      }
      return true;
    });
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: beaconSpy,
    });

    try {
      window.localStorage.setItem("namesis_solo_nickname_v1", "SecretPlayer");
      window.history.replaceState({}, "", "/?room=ABCDE#join");

      // 1. mount() throw -> mount_error
      cleanup = initAppBootstrap({
        mount: () => {
          throw new Error(
            "Mount boom for SecretPlayer at https://namesis.app/?room=ABCDE with hostToken=htok_123",
          );
        },
        reload: vi.fn(),
      });
      cleanup();
      cleanup = null;

      // 2. Healthy mount -> error, unhandledrejection, vite:preloadError, and benign errors
      const reloadSpy = vi.fn();
      cleanup = initAppBootstrap({
        mount: () => () => {},
        reload: reloadSpy,
      });

      // Benign errors must produce zero telemetry beacons
      const countBeforeBenign = beaconCalls.length;
      window.dispatchEvent(
        new ErrorEvent("error", {
          message: "ResizeObserver loop limit exceeded",
        }),
      );
      window.dispatchEvent(
        new ErrorEvent("error", {
          message: "Extension noise",
          filename: "chrome-extension://xyz/content.js",
        }),
      );
      const abortEvent = new Event("unhandledrejection") as PromiseRejectionEvent;
      Object.defineProperty(abortEvent, "reason", {
        value: Object.assign(new Error("aborted"), { name: "AbortError" }),
      });
      window.dispatchEvent(abortEvent);
      expect(beaconCalls.length).toBe(countBeforeBenign);

      // Real error
      window.dispatchEvent(
        new ErrorEvent("error", {
          message: "Runtime fail clientToken=ctok_abc",
          error: new TypeError("Runtime fail clientToken=ctok_abc"),
        }),
      );

      // Real unhandledrejection
      const rejectionEvent = new Event("unhandledrejection") as PromiseRejectionEvent;
      Object.defineProperty(rejectionEvent, "reason", {
        value: new Error("Async fail reconnectToken=rtok_xyz"),
      });
      window.dispatchEvent(rejectionEvent);

      // vite:preloadError -> beacon sent before reload
      const preloadEvent = new Event("vite:preloadError", { cancelable: true }) as Event & {
        payload?: unknown;
      };
      preloadEvent.payload = new Error("Failed to fetch dynamically imported module");
      window.dispatchEvent(preloadEvent);
      expect(reloadSpy).toHaveBeenCalledTimes(1);

      expect(beaconCalls).toHaveLength(4);
      const payloads = await Promise.all(
        beaconCalls.map(async (call) => {
          expect(call.url).toBe("/api/telemetry");
          return JSON.parse(await readBlob(call.blob)) as Record<string, unknown>;
        }),
      );

      expect(payloads.map((p) => p["kind"])).toEqual([
        "mount_error",
        "error",
        "unhandledrejection",
        "preload_error",
      ]);
      for (const payload of payloads) {
        expect(typeof payload["name"]).toBe("string");
        expect(typeof payload["message"]).toBe("string");
        expect(typeof payload["release"]).toBe("string");
        expect(typeof payload["stack"]).toBe("string");
        expect(payload["path"]).toBe("/");
        const serialized = JSON.stringify(payload);
        expect(serialized).not.toContain("ABCDE");
        expect(serialized).not.toContain("SecretPlayer");
        expect(serialized).not.toContain("htok_123");
        expect(serialized).not.toContain("ctok_abc");
        expect(serialized).not.toContain("rtok_xyz");
      }
      expect(payloads[0]?.["phase"]).toBe("boot");
    } finally {
      window.history.replaceState({}, "", "/");
      if (originalSendBeacon) {
        Object.defineProperty(navigator, "sendBeacon", originalSendBeacon);
      } else {
        delete (navigator as { sendBeacon?: unknown }).sendBeacon;
      }
    }
  });

  it("delivers a scrubbed preload_error beacon synchronously before reload when errorReporter is not hydrated yet", async () => {
    const readBlob = (blob: Blob): Promise<string> =>
      new Promise((resolveBlob, rejectBlob) => {
        const reader = new FileReader();
        reader.onload = () => resolveBlob(String(reader.result ?? ""));
        reader.onerror = () => rejectBlob(reader.error ?? new Error("FileReader failed"));
        reader.readAsText(blob);
      });

    const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
    const callOrder: string[] = [];
    const beaconCalls: Array<{ url: string; blob: Blob }> = [];
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: vi.fn((url: string, data: BodyInit | null | undefined) => {
        callOrder.push("beacon");
        if (data instanceof Blob) {
          beaconCalls.push({ url, blob: data });
        }
        return true;
      }),
    });

    try {
      __resetTelemetryBridgeForTests();
      window.history.replaceState({}, "", "/?room=ROOM1#frag");

      const reloadSpy = vi.fn(() => {
        callOrder.push("reload");
      });
      cleanup = initAppBootstrap({
        mount: vi.fn(() => () => {}),
        reload: reloadSpy,
      });

      const preloadEvent = new Event("vite:preloadError", { cancelable: true }) as Event & {
        payload?: unknown;
      };
      preloadEvent.payload = new Error(
        "Failed to fetch https://namesis.app/assets/stale.js?room=ROOM1 hostToken=htok_preload_1",
      );
      window.dispatchEvent(preloadEvent);

      expect(callOrder).toEqual(["beacon", "reload"]);
      expect(beaconCalls).toHaveLength(1);

      const raw = await readBlob(beaconCalls[0]!.blob);
      const payload = JSON.parse(raw) as Record<string, unknown>;
      expect(payload["kind"]).toBe("preload_error");
      expect(payload["path"]).toBe("/");
      expect(raw).not.toContain("ROOM1");
      expect(raw).not.toContain("htok_preload_1");
      expect(raw).not.toContain("#frag");
    } finally {
      window.history.replaceState({}, "", "/");
      __resetTelemetryBridgeForTests();
      attachDiagnosticsModule({
        reportDiagnostic,
        initDiagnosticTelemetry,
      });
      attachErrorReporterModule(reportClientErrorDirect);
      if (originalSendBeacon) {
        Object.defineProperty(navigator, "sendBeacon", originalSendBeacon);
      } else {
        delete (navigator as { sendBeacon?: unknown }).sendBeacon;
      }
    }
  });

  it("delivers scrubbed mount_error and pre-mount phase:boot beacons synchronously before recovery reload when errorReporter is not hydrated yet", async () => {
    const readBlob = (blob: Blob): Promise<string> =>
      new Promise((resolveBlob, rejectBlob) => {
        const reader = new FileReader();
        reader.onload = () => resolveBlob(String(reader.result ?? ""));
        reader.onerror = () => rejectBlob(reader.error ?? new Error("FileReader failed"));
        reader.readAsText(blob);
      });

    const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
    const readyStateDescriptor = Object.getOwnPropertyDescriptor(document, "readyState");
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
      __resetTelemetryBridgeForTests();
      window.localStorage.setItem("namesis_solo_nickname_v1", "BootSecretNick");
      window.localStorage.setItem(
        "namesis_player_session_v1",
        JSON.stringify({
          playerId: "p1",
          roomCode: "BOOT9",
          nickname: "BootPlayerNick",
          reconnectToken: "rtok_boot_secret_123",
        }),
      );
      window.localStorage.setItem(
        "namesis_host_session_v1",
        JSON.stringify({
          roomCode: "HOST8",
          hostNickname: "BootHostNick",
          relayHostToken: "htok_boot_secret_456",
          playerReconnectTokens: { p2: "rtok_peer_boot_789" },
        }),
      );

      // 1. mount() throws before errorReporter is hydrated -> beacon dispatched synchronously before reload click
      const reloadSpy = vi.fn();
      cleanup = initAppBootstrap({
        mount: vi.fn(() => {
          throw new Error(
            "Mount crashed for BootSecretNick BootPlayerNick in BOOT9 rtok_boot_secret_123 htok_boot_secret_456 rtok_peer_boot_789",
          );
        }),
        reload: reloadSpy,
      });

      expect(beaconCalls).toHaveLength(1);
      expect(document.getElementById("namesis-recovery-reload-btn")).not.toBeNull();
      document.getElementById("namesis-recovery-reload-btn")?.click();
      expect(reloadSpy).toHaveBeenCalledTimes(1);

      const mountRaw = await readBlob(beaconCalls[0]!.blob);
      const mountPayload = JSON.parse(mountRaw) as Record<string, unknown>;
      expect(mountPayload["kind"]).toBe("mount_error");
      expect(mountPayload["phase"]).toBe("boot");
      for (const secret of [
        "BootSecretNick",
        "BootPlayerNick",
        "BOOT9",
        "rtok_boot_secret_123",
        "htok_boot_secret_456",
        "rtok_peer_boot_789",
      ]) {
        expect(mountRaw).not.toContain(secret);
      }

      // 2. Pre-mount unhandledrejection before errorReporter is hydrated -> beacon dispatched synchronously before reload click
      cleanup();
      cleanup = null;
      root.innerHTML = '<div id="namesis-boot-shell">טוען את המשחק...</div>';
      Object.defineProperty(document, "readyState", {
        configurable: true,
        get: () => "loading",
      });

      const preMountReloadSpy = vi.fn();
      cleanup = initAppBootstrap({
        mount: vi.fn(() => () => {}),
        reload: preMountReloadSpy,
      });

      const rejectionEvent = new Event("unhandledrejection") as PromiseRejectionEvent;
      Object.defineProperty(rejectionEvent, "reason", {
        value: new Error("Pre-mount crash for BootHostNick in HOST8 htok_boot_secret_456"),
      });
      window.dispatchEvent(rejectionEvent);

      expect(beaconCalls).toHaveLength(2);
      expect(document.getElementById("namesis-recovery-reload-btn")).not.toBeNull();
      document.getElementById("namesis-recovery-reload-btn")?.click();
      expect(preMountReloadSpy).toHaveBeenCalledTimes(1);

      const rejectionRaw = await readBlob(beaconCalls[1]!.blob);
      const rejectionPayload = JSON.parse(rejectionRaw) as Record<string, unknown>;
      expect(rejectionPayload["kind"]).toBe("unhandledrejection");
      expect(rejectionPayload["phase"]).toBe("boot");
      expect(rejectionRaw).not.toContain("BootHostNick");
      expect(rejectionRaw).not.toContain("HOST8");
      expect(rejectionRaw).not.toContain("htok_boot_secret_456");

      // Attaching errorReporter afterwards must not replay duplicates
      attachErrorReporterModule(reportClientErrorDirect);
      expect(beaconCalls).toHaveLength(2);
    } finally {
      if (readyStateDescriptor) {
        Object.defineProperty(document, "readyState", readyStateDescriptor);
      } else {
        Object.defineProperty(document, "readyState", {
          configurable: true,
          get: () => "complete",
        });
      }
      __resetTelemetryBridgeForTests();
      attachDiagnosticsModule({
        reportDiagnostic,
        initDiagnosticTelemetry,
      });
      attachErrorReporterModule(reportClientErrorDirect);
      if (originalSendBeacon) {
        Object.defineProperty(navigator, "sendBeacon", originalSendBeacon);
      } else {
        delete (navigator as { sendBeacon?: unknown }).sendBeacon;
      }
    }
  });

  it("flushes buffered early diagnostics when mount(root) throws without delaying the startup recovery card", async () => {
    const records: DiagnosticRecord[] = [];
    let unsubscribe: (() => void) | null = null;

    try {
      __resetTelemetryBridgeForTests();
      __resetDiagnosticsForTests();
      resetI18nForTests();
      unsubscribe = registerDiagnosticSink((record) => {
        records.push(record);
      });

      window.localStorage.setItem("namesis_ui_lang_v1", "en");
      vi.mocked(setLocale).mockRejectedValueOnce(new TypeError("Failed to fetch en chunk"));

      const throwingMount = vi.fn(() => {
        throw new Error("Mount crashed after locale failure");
      });

      cleanup = initAppBootstrap({
        mount: throwingMount,
        reload: vi.fn(),
        registerServiceWorker: async () => null,
      });

      // Wait for locale rejection -> mountAppNow() catch -> recovery card rendered immediately
      await vi.waitFor(() => {
        expect(document.getElementById("namesis-startup-recovery")).not.toBeNull();
      });

      // Buffered i18n.locale_load diagnostic must be flushed asynchronously via loadDiagnosticsModule()
      await vi.waitFor(() => {
        expect(records).toContainEqual(
          expect.objectContaining({
            scope: "i18n.locale_load",
            metadata: expect.objectContaining({
              failureStage: "boot_locale_load",
              errorKind: "network",
            }),
          }),
        );
      });
    } finally {
      unsubscribe?.();
      resetI18nForTests();
      __resetDiagnosticsForTests();
      __resetTelemetryBridgeForTests();
      attachDiagnosticsModule({
        reportDiagnostic,
        initDiagnosticTelemetry,
      });
      attachErrorReporterModule(reportClientErrorDirect);
    }
  });

  it("flushes buffered early diagnostics when a pre-mount unhandledrejection triggers handleFailure", async () => {
    const records: DiagnosticRecord[] = [];
    let unsubscribe: (() => void) | null = null;
    const readyStateDescriptor = Object.getOwnPropertyDescriptor(document, "readyState");
    Object.defineProperty(document, "readyState", {
      configurable: true,
      get: () => "loading",
    });

    try {
      __resetTelemetryBridgeForTests();
      __resetDiagnosticsForTests();
      unsubscribe = registerDiagnosticSink((record) => {
        records.push(record);
      });

      cleanup = initAppBootstrap({
        mount: vi.fn(() => () => {}),
        reload: vi.fn(),
      });

      // Buffer an early diagnostic before mount completes
      reportBootDiagnostic("boot.pre_mount_storage", new Error("Storage unavailable"), {
        failureStage: "boot_storage",
      });
      expect(records).toHaveLength(0);

      const rejectionEvent = new Event("unhandledrejection") as PromiseRejectionEvent;
      Object.defineProperty(rejectionEvent, "reason", {
        value: new Error("Pre-mount rejection"),
      });
      window.dispatchEvent(rejectionEvent);

      // Recovery card renders synchronously
      expect(document.getElementById("namesis-startup-recovery")).not.toBeNull();

      // Buffered diagnostic flushes asynchronously via loadDiagnosticsModule()
      await vi.waitFor(() => {
        expect(records).toContainEqual(
          expect.objectContaining({
            scope: "boot.pre_mount_storage",
            metadata: expect.objectContaining({
              failureStage: "boot_storage",
            }),
          }),
        );
      });
    } finally {
      unsubscribe?.();
      __resetDiagnosticsForTests();
      __resetTelemetryBridgeForTests();
      attachDiagnosticsModule({
        reportDiagnostic,
        initDiagnosticTelemetry,
      });
      attachErrorReporterModule(reportClientErrorDirect);
      if (readyStateDescriptor) {
        Object.defineProperty(document, "readyState", readyStateDescriptor);
      } else {
        Object.defineProperty(document, "readyState", {
          configurable: true,
          get: () => "complete",
        });
      }
    }
  });
});
