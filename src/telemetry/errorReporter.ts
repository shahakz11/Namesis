/**
 * Zero-dependency first-party client error telemetry reporter.
 *
 * Guardrails:
 * - Never adds third-party runtime dependencies.
 * - Scrubs URL query strings (`?room=...`), hash fragments, player nicknames,
 *   `hostToken`, `clientToken`, `reconnectToken`, and `relayHostToken` values
 *   before transmission.
 * - Uses `navigator.sendBeacon` with `fetch(..., { keepalive: true })` fallback.
 * - Deduplicates identical errors and enforces a per-session event cap.
 * - Never throws, blocks rendering, or delays recovery UI.
 */

import {
  attachErrorReporterModule,
  hasSentInlineClientErrorFingerprint,
} from "@/telemetry/bootBridge";
import { isBrowserOffline, nowRelativeMs, sendTelemetryPayload } from "@/telemetry/transport";
import {
  MAX_TELEMETRY_MESSAGE_LENGTH,
  MAX_TELEMETRY_NAME_LENGTH,
  MAX_TELEMETRY_STACK_LENGTH,
  SAFE_RELEASE_REGEX,
  type ScrubTelemetryStringOptions,
  scrubTelemetryPath as scrubTelemetryPathShared,
  scrubTelemetryString,
  type TelemetryAppPhase,
  type TelemetryClientErrorKind,
  type TelemetryPayloadBase,
} from "../../shared/telemetry.js";
import { isTelemetryAllowed } from "./privacy";
import { getRumScreenPhase, getTelemetrySessionId } from "./rumState";
import { collectKnownSensitiveStrings } from "./sensitiveValues";

export type { TelemetryAppPhase, TelemetryClientErrorKind as TelemetryErrorKind };
export { collectKnownSensitiveStrings };

type ClientErrorTelemetryPayload = TelemetryPayloadBase<TelemetryClientErrorKind>;

export interface ReportClientErrorInput {
  readonly kind: TelemetryClientErrorKind;
  readonly error?: unknown;
  readonly message?: string;
  readonly filename?: string;
  readonly phase?: TelemetryAppPhase;
  readonly release?: string;
  readonly endpoint?: string;
  readonly extraSensitiveValues?: readonly string[];
}

export const TELEMETRY_ENDPOINT = "/api/telemetry";
export const MAX_TELEMETRY_EVENTS_PER_SESSION = 15;

type FatalErrorFlushHook = () => void;

const sentFingerprints = new Set<string>();
const fatalErrorFlushHooks = new Set<FatalErrorFlushHook>();
let sessionEventCount = 0;

/**
 * Registers a best-effort callback invoked before a fatal client error payload is sent.
 * Keeps `errorReporter.ts` decoupled from `diagnostics.ts` (one-way dependency graph).
 */
export function registerFatalErrorFlushHook(hook: FatalErrorFlushHook): () => void {
  fatalErrorFlushHooks.add(hook);
  return () => {
    fatalErrorFlushHooks.delete(hook);
  };
}

function runFatalErrorFlushHooks(): void {
  for (const hook of Array.from(fatalErrorFlushHooks)) {
    try {
      hook();
    } catch {
      // benign-catch: fatal flush hooks must never block client error reporting
    }
  }
}

export function scrubTelemetryPath(rawPath?: string | null): string {
  const source =
    typeof rawPath === "string"
      ? rawPath
      : typeof window !== "undefined" && window.location
        ? window.location.pathname
        : "/";
  return scrubTelemetryPathShared(source);
}

export function scrubTelemetryText(
  raw: string,
  maxLength: number,
  options?: ScrubTelemetryStringOptions,
): string {
  return scrubTelemetryString(raw, maxLength, options);
}

export function resolveReleaseSha(override?: string): string {
  const candidate =
    override ??
    (typeof __NAMESIS_RELEASE__ === "string" ? __NAMESIS_RELEASE__ : undefined) ??
    "dev";
  const trimmed = candidate.trim();
  if (SAFE_RELEASE_REGEX.test(trimmed)) {
    return trimmed;
  }
  return "dev";
}

function extractErrorDetails(input: ReportClientErrorInput): {
  name: string;
  message: string;
  stack?: string;
} {
  const err = input.error;
  let name = "";
  let message = "";
  let stack: string | undefined;

  if (err instanceof Error) {
    name = err.name || "Error";
    message = err.message || "";
    stack = typeof err.stack === "string" ? err.stack : undefined;
  } else if (err && typeof err === "object") {
    const obj = err as Record<string, unknown>;
    if (typeof obj["name"] === "string") name = obj["name"];
    if (typeof obj["message"] === "string") message = obj["message"];
    if (typeof obj["stack"] === "string") stack = obj["stack"];
  } else if (typeof err === "string") {
    message = err;
  }

  if (!message && typeof input.message === "string") {
    message = input.message;
  }

  if (!name) {
    if (input.kind === "preload_error") {
      name = "PreloadError";
    } else if (input.kind === "boot_timeout") {
      name = "BootTimeoutError";
    } else if (input.kind === "unhandledrejection") {
      name = "UnhandledRejection";
    } else {
      name = "Error";
    }
  }

  if (!message) {
    if (input.kind === "preload_error") {
      message = "Vite chunk preload error";
    } else if (input.kind === "boot_timeout") {
      message = "Client failed to mount within 5000ms";
    } else {
      message = name;
    }
  }

  if (!stack && typeof input.filename === "string" && input.filename.trim().length > 0) {
    stack = `at ${input.filename.trim()}`;
  }

  return { name, message, ...(stack ? { stack } : {}) };
}

export function buildClientErrorPayload(
  input: ReportClientErrorInput,
): ClientErrorTelemetryPayload {
  const sensitiveValues = collectKnownSensitiveStrings(input.extraSensitiveValues);
  const extracted = extractErrorDetails(input);

  const name =
    scrubTelemetryText(extracted.name, MAX_TELEMETRY_NAME_LENGTH, { sensitiveValues }) || "Error";
  const message =
    scrubTelemetryText(extracted.message, MAX_TELEMETRY_MESSAGE_LENGTH, { sensitiveValues }) ||
    name;
  const stack = extracted.stack
    ? scrubTelemetryText(extracted.stack, MAX_TELEMETRY_STACK_LENGTH, {
        preserveNewlines: true,
        sensitiveValues,
      })
    : undefined;

  let phase: TelemetryAppPhase = input.phase ?? "unknown";
  if (!input.phase) {
    try {
      phase = getRumScreenPhase();
    } catch {
      // benign-catch: fallback to unknown phase if RUM state access fails
      phase = "unknown";
    }
  }

  return {
    v: 1,
    kind: input.kind,
    sessionId: getTelemetrySessionId(),
    name,
    message,
    ...(stack ? { stack } : {}),
    phase,
    release: resolveReleaseSha(input.release),
    path: scrubTelemetryPath(),
    ts: nowRelativeMs(),
  };
}

/**
 * Scrubs, deduplicates, rate-caps, and transmits a client error telemetry event.
 * Returns `true` if a delivery was attempted, or `false` if deduplicated, capped, or unavailable.
 * Never throws.
 */
export function reportClientError(input: ReportClientErrorInput): boolean {
  try {
    if (!isTelemetryAllowed()) {
      return false;
    }
    if (sessionEventCount >= MAX_TELEMETRY_EVENTS_PER_SESSION) {
      return false;
    }
    if (isBrowserOffline()) {
      return false;
    }

    const payload = buildClientErrorPayload(input);
    const fingerprint = `${payload.kind}|${payload.name}|${payload.message}|${payload.phase}`;
    if (sentFingerprints.has(fingerprint) || hasSentInlineClientErrorFingerprint(fingerprint)) {
      return false;
    }

    runFatalErrorFlushHooks();

    const endpoint = input.endpoint ?? TELEMETRY_ENDPOINT;
    if (!sendTelemetryPayload(endpoint, payload)) {
      return false;
    }

    sentFingerprints.add(fingerprint);
    sessionEventCount += 1;
    return true;
  } catch {
    // benign-catch: telemetry must never throw, block rendering, or delay recovery UI
    return false;
  }
}

export function __resetErrorReporterForTests(): void {
  sentFingerprints.clear();
  fatalErrorFlushHooks.clear();
  sessionEventCount = 0;
}

attachErrorReporterModule(reportClientError);
