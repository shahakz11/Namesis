import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_TELEMETRY_TS_MS } from "../../shared/telemetry.js";
import { isBrowserOffline, nowRelativeMs, sendTelemetryPayload } from "./transport";

async function readBeaconBlob(data: BodyInit | null | undefined): Promise<string> {
  if (typeof data === "string") return data;
  if (data instanceof Blob) {
    if (typeof data.text === "function") {
      return data.text();
    }
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ""));
      reader.onerror = () => reject(reader.error ?? new Error("FileReader failed"));
      reader.readAsText(data);
    });
  }
  return String(data ?? "");
}

describe("src/telemetry/transport", () => {
  const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
  const originalOnLine = Object.getOwnPropertyDescriptor(navigator, "onLine");
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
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

  describe("nowRelativeMs", () => {
    it("returns rounded positive performance.now() timing", () => {
      vi.spyOn(performance, "now").mockReturnValue(1234.6);
      expect(nowRelativeMs()).toBe(1235);
    });

    it("clamps negative performance.now() values to 0", () => {
      vi.spyOn(performance, "now").mockReturnValue(-42.5);
      expect(nowRelativeMs()).toBe(0);
    });

    it("clamps performance.now() values above MAX_TELEMETRY_TS_MS to MAX_TELEMETRY_TS_MS", () => {
      vi.spyOn(performance, "now").mockReturnValue(MAX_TELEMETRY_TS_MS + 90_000);
      expect(nowRelativeMs()).toBe(MAX_TELEMETRY_TS_MS);
    });

    it("returns 0 when performance.now() returns a non-finite value", () => {
      vi.spyOn(performance, "now").mockReturnValue(Number.NaN);
      expect(nowRelativeMs()).toBe(0);
      vi.spyOn(performance, "now").mockReturnValue(Number.POSITIVE_INFINITY);
      expect(nowRelativeMs()).toBe(0);
    });

    it("returns 0 when performance is missing", () => {
      vi.stubGlobal("performance", undefined);
      expect(nowRelativeMs()).toBe(0);
    });

    it("returns 0 without throwing when performance.now() throws", () => {
      vi.spyOn(performance, "now").mockImplementation(() => {
        throw new Error("Restricted performance API");
      });
      expect(() => nowRelativeMs()).not.toThrow();
      expect(nowRelativeMs()).toBe(0);
    });
  });

  describe("isBrowserOffline", () => {
    it("returns true only when navigator.onLine is explicitly false", () => {
      Object.defineProperty(navigator, "onLine", {
        configurable: true,
        value: false,
      });
      expect(isBrowserOffline()).toBe(true);

      Object.defineProperty(navigator, "onLine", {
        configurable: true,
        value: true,
      });
      expect(isBrowserOffline()).toBe(false);

      Object.defineProperty(navigator, "onLine", {
        configurable: true,
        value: undefined,
      });
      expect(isBrowserOffline()).toBe(false);
    });

    it("treats missing navigator or throwing navigator.onLine getter as online", () => {
      vi.stubGlobal("navigator", undefined);
      expect(isBrowserOffline()).toBe(false);
      vi.unstubAllGlobals();

      Object.defineProperty(navigator, "onLine", {
        configurable: true,
        get: () => {
          throw new Error("Restricted navigator");
        },
      });
      expect(() => isBrowserOffline()).not.toThrow();
      expect(isBrowserOffline()).toBe(false);
    });
  });

  describe("sendTelemetryPayload", () => {
    it("returns false early when offline without invoking sendBeacon or fetch", () => {
      Object.defineProperty(navigator, "onLine", {
        configurable: true,
        value: false,
      });
      const beaconSpy = vi.fn(() => true);
      const fetchSpy = vi.fn();
      Object.defineProperty(navigator, "sendBeacon", {
        configurable: true,
        value: beaconSpy,
      });
      globalThis.fetch = fetchSpy as unknown as typeof fetch;

      expect(sendTelemetryPayload("/api/telemetry", { v: 1 })).toBe(false);
      expect(beaconSpy).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("returns false without throwing for unserializable or circular payloads", () => {
      const beaconSpy = vi.fn(() => true);
      const fetchSpy = vi.fn();
      Object.defineProperty(navigator, "sendBeacon", {
        configurable: true,
        value: beaconSpy,
      });
      globalThis.fetch = fetchSpy as unknown as typeof fetch;

      const circular: Record<string, unknown> = {};
      circular["self"] = circular;

      expect(sendTelemetryPayload("/api/telemetry", circular)).toBe(false);
      expect(sendTelemetryPayload("/api/telemetry", undefined)).toBe(false);
      expect(beaconSpy).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("delivers JSON Blob via navigator.sendBeacon and returns true on success", async () => {
      const beaconSpy = vi.fn(() => true);
      const fetchSpy = vi.fn();
      Object.defineProperty(navigator, "sendBeacon", {
        configurable: true,
        value: beaconSpy,
      });
      globalThis.fetch = fetchSpy as unknown as typeof fetch;

      const payload = { v: 1, ok: true, count: 3 };
      const result = sendTelemetryPayload("/api/telemetry", payload);

      expect(result).toBe(true);
      expect(beaconSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).not.toHaveBeenCalled();

      const [endpoint, blob] = beaconSpy.mock.calls[0] as unknown as [string, Blob];
      expect(endpoint).toBe("/api/telemetry");
      expect(blob).toBeInstanceOf(Blob);
      expect(blob.type).toBe("application/json");
      expect(JSON.parse(await readBeaconBlob(blob))).toEqual(payload);
    });

    it("falls back to keepalive fetch when navigator.sendBeacon returns false", () => {
      const beaconSpy = vi.fn(() => false);
      const fetchSpy = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
      Object.defineProperty(navigator, "sendBeacon", {
        configurable: true,
        value: beaconSpy,
      });
      globalThis.fetch = fetchSpy as unknown as typeof fetch;

      const payload = { v: 1, fallback: "beacon-false" };
      const result = sendTelemetryPayload("/api/rum", payload);

      expect(result).toBe(true);
      expect(beaconSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledWith("/api/rum", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        keepalive: true,
        credentials: "omit",
      });
    });

    it("falls back to keepalive fetch when navigator.sendBeacon throws", () => {
      const beaconSpy = vi.fn(() => {
        throw new Error("sendBeacon blocked");
      });
      const fetchSpy = vi.fn(() => Promise.resolve(new Response(null, { status: 202 })));
      Object.defineProperty(navigator, "sendBeacon", {
        configurable: true,
        value: beaconSpy,
      });
      globalThis.fetch = fetchSpy as unknown as typeof fetch;

      const payload = { v: 1, fallback: "beacon-throw" };
      const result = sendTelemetryPayload("/api/rum", payload);

      expect(result).toBe(true);
      expect(beaconSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it("suppresses async fetch rejections and still returns true", async () => {
      Object.defineProperty(navigator, "sendBeacon", {
        configurable: true,
        value: undefined,
      });
      const fetchSpy = vi.fn(() => Promise.reject(new Error("Network offline")));
      globalThis.fetch = fetchSpy as unknown as typeof fetch;

      expect(sendTelemetryPayload("/api/telemetry", { v: 1 })).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      await Promise.resolve();
    });

    it("returns false without throwing when fetch throws synchronously", () => {
      Object.defineProperty(navigator, "sendBeacon", {
        configurable: true,
        value: undefined,
      });
      globalThis.fetch = (() => {
        throw new Error("fetch unavailable");
      }) as unknown as typeof fetch;

      expect(() => sendTelemetryPayload("/api/telemetry", { v: 1 })).not.toThrow();
      expect(sendTelemetryPayload("/api/telemetry", { v: 1 })).toBe(false);
    });

    it("returns false when both sendBeacon and fetch are unavailable", () => {
      Object.defineProperty(navigator, "sendBeacon", {
        configurable: true,
        value: undefined,
      });
      vi.stubGlobal("fetch", undefined);

      expect(sendTelemetryPayload("/api/telemetry", { v: 1 })).toBe(false);
    });
  });
});
