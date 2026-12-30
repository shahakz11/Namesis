/**
 * Shared zero-dependency client telemetry timing and transport helpers.
 *
 * Guardrails:
 * - Uses `navigator.sendBeacon` with an `application/json` `Blob` and falls back
 *   to `fetch(..., { keepalive: true, credentials: "omit" })`.
 * - Suppresses all synchronous and asynchronous errors so telemetry never throws,
 *   blocks rendering, or interrupts gameplay.
 */

export function nowRelativeMs(): number {
  try {
    if (typeof performance !== "undefined" && typeof performance.now === "function") {
      return Math.max(0, Math.round(performance.now()));
    }
  } catch {
    // benign-catch: ignore restricted performance environments
  }
  return 0;
}

export function sendTelemetryPayload(endpoint: string, payload: unknown): boolean {
  let body: string | undefined;
  try {
    body = JSON.stringify(payload);
  } catch {
    // benign-catch: unserializable telemetry payload is dropped safely
    return false;
  }

  if (typeof body !== "string") {
    return false;
  }

  let sentViaBeacon = false;
  try {
    if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
      const blob = new Blob([body], { type: "application/json" });
      sentViaBeacon = navigator.sendBeacon(endpoint, blob);
    }
  } catch {
    // benign-catch: sendBeacon failure falls back to keepalive fetch
    sentViaBeacon = false;
  }

  if (sentViaBeacon) {
    return true;
  }

  try {
    if (typeof fetch === "function") {
      void fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body,
        keepalive: true,
        credentials: "omit",
      }).catch(() => {
        // benign-catch: silently ignore telemetry transport errors
      });
      return true;
    }
  } catch {
    // benign-catch: silently ignore telemetry transport errors
  }

  return false;
}
