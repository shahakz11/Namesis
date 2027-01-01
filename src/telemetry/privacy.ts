/**
 * Zero-dependency client telemetry privacy guardrails.
 *
 * Enforces browser-level Do Not Track (DNT) and Global Privacy Control (GPC)
 * signals as well as the explicit `namesis_telemetry_opt_out_v1` localStorage
 * opt-out preference across all client telemetry emitters, and provides a
 * cycle-free hook registry to drop queued telemetry buffers immediately when
 * opted out at runtime.
 */

// Kept in sync with TELEMETRY_OPT_OUT_STORAGE_KEY in src/network/storageKeys.ts
const TELEMETRY_OPT_OUT_STORAGE_KEY = "namesis_telemetry_opt_out_v1";

const bufferClearHooks = new Set<() => void>();

export function isBrowserPrivacySignalEnabled(): boolean {
  try {
    const g = globalThis as {
      navigator?: Navigator & { msDoNotTrack?: unknown; globalPrivacyControl?: unknown };
      doNotTrack?: unknown;
    };
    const n = g.navigator;
    return (
      n?.doNotTrack === "1" ||
      n?.msDoNotTrack === "1" ||
      n?.globalPrivacyControl === true ||
      g.doNotTrack === "1"
    );
  } catch {
    // benign-catch: ignore restricted navigator/window property getters
    return false;
  }
}

export function isTelemetryOptedOut(): boolean {
  try {
    const raw = globalThis.localStorage?.getItem(TELEMETRY_OPT_OUT_STORAGE_KEY);
    return raw === "true" || raw === "1";
  } catch {
    // benign-catch: storage access may throw SecurityError in restricted/private browsing
    return false;
  }
}

export function isTelemetryAllowed(): boolean {
  return !isBrowserPrivacySignalEnabled() && !isTelemetryOptedOut();
}

export function registerTelemetryBufferClearHook(hook: () => void): () => void {
  bufferClearHooks.add(hook);
  return () => {
    bufferClearHooks.delete(hook);
  };
}

export function clearTelemetryBuffers(): void {
  for (const hook of bufferClearHooks) {
    try {
      hook();
    } catch {
      // benign-catch: buffer clearing must never throw or disrupt UI toggles
    }
  }
}
