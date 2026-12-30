import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetErrorReporterForTests,
  buildClientErrorPayload,
  MAX_TELEMETRY_EVENTS_PER_SESSION,
  reportClientError,
  scrubTelemetryPath,
  scrubTelemetryText,
  TELEMETRY_ENDPOINT,
} from "./errorReporter";
import { __resetRumForTests } from "./rum";
import { setRumScreenPhase } from "./rumState";

async function readBeaconBlob(data: BodyInit | null | undefined): Promise<string> {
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

describe("src/telemetry/errorReporter", () => {
  const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    __resetErrorReporterForTests();
    __resetRumForTests();
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
  });

  afterEach(() => {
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
    globalThis.fetch = originalFetch;
  });

  it("scrubs query strings (?room=ABCDE), hash fragments, tokens, and player nicknames", () => {
    window.localStorage.setItem(
      "namesis_player_profile_v1",
      JSON.stringify({ version: 1, nickname: "דנה השחקנית", avatar: null }),
    );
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
    window.localStorage.setItem(
      "namesis_host_session_v1",
      JSON.stringify({
        roomCode: "ZXCVB",
        relayHostToken: "htok_super_secret_123456789",
        hostNickname: "HostYael",
        playerReconnectTokens: { p2: "rtok_other_player_555555" },
      }),
    );
    window.history.replaceState({}, "", "/play?room=ABCDE&hostToken=secret123#lobby-anchor");

    const err = new TypeError(
      'Failed at https://namesis.app/?room=ABCDE#frag with hostToken=htok_inline_111 clientToken="ctok_inline_222" reconnectToken=rtok_super_secret_987654321 for nickname=DanaSecret and דנה השחקנית (HostYael)',
    );
    err.stack = [
      "TypeError: Failed for DanaSecret",
      "    at join (https://namesis.app/assets/main.js?room=ABCDE&clientToken=ctok_stack_333#top:1:42)",
      '    at send ({"hostToken":"htok_json_444","clientToken":"ctok_json_555","reconnectToken":"rtok_json_666","nickname":"NoamPrivate"})',
    ].join("\n");

    setRumScreenPhase("room", "input");
    const payload = buildClientErrorPayload({
      kind: "error",
      error: err,
      release: "abc1234def",
    });

    expect(payload.v).toBe(1);
    expect(payload.kind).toBe("error");
    expect(payload.name).toBe("TypeError");
    expect(payload.phase).toBe("room:input");
    expect(payload.release).toBe("abc1234def");
    expect(payload.path).toBe("/play");

    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain("ABCDE");
    expect(serialized).not.toContain("?room=");
    expect(serialized).not.toContain("#frag");
    expect(serialized).not.toContain("#top");
    expect(serialized).not.toContain("#lobby-anchor");
    expect(serialized).not.toContain("htok_inline_111");
    expect(serialized).not.toContain("ctok_inline_222");
    expect(serialized).not.toContain("ctok_stack_333");
    expect(serialized).not.toContain("htok_json_444");
    expect(serialized).not.toContain("ctok_json_555");
    expect(serialized).not.toContain("rtok_json_666");
    expect(serialized).not.toContain("rtok_super_secret_987654321");
    expect(serialized).not.toContain("htok_super_secret_123456789");
    expect(serialized).not.toContain("DanaSecret");
    expect(serialized).not.toContain("דנה השחקנית");
    expect(serialized).not.toContain("HostYael");
    expect(serialized).not.toContain("NoamPrivate");
  });

  it("strips query strings and hashes in scrubTelemetryPath and scrubTelemetryText", () => {
    expect(scrubTelemetryPath("/join?room=ABCDE#invite")).toBe("/join");
    expect(scrubTelemetryText("GET /?room=ABCDE#hash failed", 200)).toBe("GET / failed");
  });

  it("delivers via navigator.sendBeacon when available", async () => {
    const beaconSpy = vi.fn(() => true);
    const fetchSpy = vi.fn();
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: beaconSpy,
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const sent = reportClientError({
      kind: "error",
      error: new Error("Beacon delivery test"),
      release: "sha1234567",
    });

    expect(sent).toBe(true);
    expect(beaconSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();

    const [url, blob] = beaconSpy.mock.calls[0] as unknown as [string, Blob];
    expect(url).toBe(TELEMETRY_ENDPOINT);
    const parsed = JSON.parse(await readBeaconBlob(blob)) as Record<string, unknown>;
    expect(parsed["kind"]).toBe("error");
    expect(parsed["message"]).toBe("Beacon delivery test");
    expect(parsed["release"]).toBe("sha1234567");
  });

  it("falls back to fetch(..., { keepalive: true }) when sendBeacon returns false or is unavailable", () => {
    const beaconSpy = vi.fn(() => false);
    const fetchSpy = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: beaconSpy,
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const sent = reportClientError({
      kind: "unhandledrejection",
      error: new RangeError("Fallback fetch test"),
      release: "sha7654321",
    });

    expect(sent).toBe(true);
    expect(beaconSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(TELEMETRY_ENDPOINT);
    expect(init.method).toBe("POST");
    expect(init.keepalive).toBe(true);
    expect(init.credentials).toBe("omit");
    const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(parsed["kind"]).toBe("unhandledrejection");
    expect(parsed["name"]).toBe("RangeError");
    expect(parsed["release"]).toBe("sha7654321");
  });

  it("deduplicates identical errors and enforces per-session event cap", () => {
    const beaconSpy = vi.fn(() => true);
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: beaconSpy,
    });

    // Duplicate error sent only once
    expect(reportClientError({ kind: "error", error: new Error("Repeated crash") })).toBe(true);
    expect(reportClientError({ kind: "error", error: new Error("Repeated crash") })).toBe(false);
    expect(beaconSpy).toHaveBeenCalledTimes(1);

    // Distinct errors up to MAX_TELEMETRY_EVENTS_PER_SESSION
    for (let i = 1; i < MAX_TELEMETRY_EVENTS_PER_SESSION; i += 1) {
      expect(reportClientError({ kind: "error", error: new Error(`Unique crash ${i}`) })).toBe(
        true,
      );
    }
    expect(beaconSpy).toHaveBeenCalledTimes(MAX_TELEMETRY_EVENTS_PER_SESSION);

    // Further distinct errors are capped
    expect(reportClientError({ kind: "error", error: new Error("Over cap crash") })).toBe(false);
    expect(beaconSpy).toHaveBeenCalledTimes(MAX_TELEMETRY_EVENTS_PER_SESSION);
  });

  it("never throws when sendBeacon, fetch, and localStorage all throw", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Blocked", "SecurityError");
    });
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: () => {
        throw new Error("sendBeacon failed");
      },
    });
    globalThis.fetch = (() => {
      throw new Error("fetch failed");
    }) as unknown as typeof fetch;

    expect(() =>
      reportClientError({
        kind: "mount_error",
        error: new Error("Startup crash"),
        phase: "boot",
      }),
    ).not.toThrow();
  });
});
