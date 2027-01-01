/**
 * Centralized, zero-dependency, privacy-safe runtime diagnostic hook.
 *
 * Guardrails:
 * - Strictly privacy-safe: only allowlisted flat metadata keys are retained;
 *   raw nicknames, room codes, tokens, and message payloads are never attached
 *   and all strings are scrubbed via `scrubTelemetryText`.
 * - Strictly non-throwing: a diagnostic or sink failure never interrupts
 *   gameplay, UI rendering, or network recovery.
 * - Hermetic and quiet by default: emits only to registered sinks so unit
 *   tests remain quiet unless a sink is explicitly attached.
 */

import { attachDiagnosticsModule, classifyErrorKind } from "@/telemetry/bootBridge";
import {
  collectKnownSensitiveStrings,
  registerFatalErrorFlushHook,
  resolveReleaseSha,
  scrubTelemetryPath,
  scrubTelemetryText,
  TELEMETRY_ENDPOINT,
  type TelemetryAppPhase,
} from "@/telemetry/errorReporter";
import { getRumScreenPhase, getTelemetrySessionId } from "@/telemetry/rumState";
import { isBrowserOffline, nowRelativeMs, sendTelemetryPayload } from "@/telemetry/transport";
import {
  ALLOWED_DIAGNOSTIC_METADATA_KEY_SET,
  ALLOWED_DIAGNOSTIC_METADATA_KEYS,
  MAX_TELEMETRY_METADATA_VALUE_LENGTH,
  MAX_TELEMETRY_NAME_LENGTH,
  SAFE_SESSION_ID_REGEX,
  type TelemetryDiagnosticLevel,
  type TelemetryDiagnosticMetadata,
  type TelemetryDiagnosticMetadataKey,
  type TelemetryDiagnosticMetadataValue,
  VALID_TELEMETRY_APP_PHASES,
} from "../../shared/telemetry.js";
import { isTelemetryAllowed, registerTelemetryBufferClearHook } from "./privacy";

type DiagnosticLevel = TelemetryDiagnosticLevel | "debug";
type DiagnosticTelemetryLevel = TelemetryDiagnosticLevel;

export const MAX_DIAGNOSTIC_TELEMETRY_EVENTS_PER_SESSION = 10;
const DEFAULT_DIAGNOSTIC_WARN_SAMPLE_RATE = 0.25;
const DEFAULT_DIAGNOSTIC_ERROR_SAMPLE_RATE = 1;
const DEFAULT_DIAGNOSTIC_WARN_BREADCRUMB_BUFFER_SIZE = 5;

export { ALLOWED_DIAGNOSTIC_METADATA_KEYS, classifyErrorKind };

type DiagnosticMetadataKey = TelemetryDiagnosticMetadataKey;
type DiagnosticMetadataValue = TelemetryDiagnosticMetadataValue;
type DiagnosticMetadata = TelemetryDiagnosticMetadata;

export interface DiagnosticContext
  extends Partial<Record<DiagnosticMetadataKey, DiagnosticMetadataValue | null | undefined>> {
  readonly level?: DiagnosticLevel;
  readonly extraSensitiveValues?: readonly string[];
}

export interface DiagnosticRecord {
  readonly timestamp: string;
  readonly scope: string;
  readonly level: DiagnosticLevel;
  readonly errorName: string;
  readonly message: string;
  readonly metadata: DiagnosticMetadata;
}

type DiagnosticSink = (record: DiagnosticRecord) => void;

interface DiagnosticTelemetryPayload {
  readonly v: 1;
  readonly kind: "diagnostic";
  readonly sessionId?: string;
  readonly scope: string;
  readonly level: DiagnosticTelemetryLevel;
  readonly name: string;
  readonly message: string;
  readonly phase: TelemetryAppPhase;
  readonly release: string;
  readonly path?: string;
  readonly ts?: number;
  readonly metadata?: DiagnosticMetadata;
}

export interface DiagnosticTelemetryOptions {
  readonly endpoint?: string;
  readonly release?: string;
  readonly sessionId?: string;
  readonly warnSampleRate?: number | string | null;
  readonly errorSampleRate?: number | string | null;
  readonly warnBreadcrumbBufferSize?: number;
  readonly maxEvents?: number;
  readonly allowInTest?: boolean;
  readonly rng?: () => number;
}

const MAX_SCOPE_LENGTH = 80;
const MAX_MESSAGE_LENGTH = 300;
const SAFE_SCOPE_REGEX = /^[A-Za-z0-9._:-]+$/;

const registeredSinks = new Set<DiagnosticSink>();
const activeDiagnosticFlushers = new Set<() => void>();
const sinkFlusherMap = new WeakMap<DiagnosticSink, () => void>();
const activeDiagnosticBufferClearers = new Set<() => void>();
const sinkBufferClearerMap = new WeakMap<DiagnosticSink, () => void>();
let unregisterFatalFlushHook: (() => void) | null = null;
let unregisterBufferClearHook: (() => void) | null = null;

function safeReadStringProp(obj: Record<string, unknown>, key: string): string {
  try {
    const val = obj[key];
    return typeof val === "string" ? val : "";
  } catch {
    // benign-catch: defensive property access on hostile or exotic thrown objects
    return "";
  }
}

export function normalizeDiagnosticError(
  err: unknown,
  sensitiveValues?: readonly string[],
): { readonly errorName: string; readonly message: string } {
  let rawName = "";
  let rawMessage = "";

  try {
    if (err instanceof Error) {
      rawName = typeof err.name === "string" ? err.name : "Error";
      rawMessage = typeof err.message === "string" ? err.message : "";
    } else if (err && typeof err === "object") {
      const obj = err as Record<string, unknown>;
      rawName = safeReadStringProp(obj, "name");
      rawMessage = safeReadStringProp(obj, "message");
    } else if (typeof err === "string") {
      rawName = "Error";
      rawMessage = err;
    } else if (err !== null && err !== undefined) {
      rawName = typeof err;
      rawMessage = String(err);
    }
  } catch {
    // benign-catch: error normalization must never throw on exotic values
    rawName = "Error";
    rawMessage = "Unknown error";
  }

  const knownSecrets = sensitiveValues ?? collectKnownSensitiveStrings();
  const errorName =
    scrubTelemetryText(rawName || "Error", MAX_TELEMETRY_NAME_LENGTH, {
      sensitiveValues: knownSecrets,
    }) || "Error";
  const message =
    scrubTelemetryText(rawMessage || errorName, MAX_MESSAGE_LENGTH, {
      sensitiveValues: knownSecrets,
    }) || errorName;

  return { errorName, message };
}

function sanitizeScope(rawScope: string): string {
  const trimmed = typeof rawScope === "string" ? rawScope.trim() : "";
  if (!trimmed) return "unknown";
  const bounded = trimmed.slice(0, MAX_SCOPE_LENGTH);
  if (SAFE_SCOPE_REGEX.test(bounded)) {
    return bounded;
  }
  const cleaned = bounded.replace(/[^A-Za-z0-9._:-]/g, "_");
  return cleaned || "unknown";
}

function sanitizeMetadata(
  context: DiagnosticContext | undefined,
  sensitiveValues: readonly string[],
): DiagnosticMetadata {
  if (!context || typeof context !== "object") {
    return Object.freeze({});
  }

  const result: Partial<Record<DiagnosticMetadataKey, DiagnosticMetadataValue>> = {};
  for (const key of Object.keys(context)) {
    if (!ALLOWED_DIAGNOSTIC_METADATA_KEY_SET.has(key)) {
      continue;
    }
    const typedKey = key as DiagnosticMetadataKey;
    const rawValue = context[typedKey];
    if (rawValue === null || rawValue === undefined) {
      continue;
    }
    if (typeof rawValue === "boolean") {
      result[typedKey] = rawValue;
    } else if (typeof rawValue === "number") {
      if (Number.isFinite(rawValue)) {
        result[typedKey] = rawValue;
      }
    } else if (typeof rawValue === "string") {
      const scrubbed = scrubTelemetryText(rawValue, MAX_TELEMETRY_METADATA_VALUE_LENGTH, {
        sensitiveValues,
      });
      if (scrubbed.length > 0) {
        result[typedKey] = scrubbed;
      }
    }
  }
  return Object.freeze(result);
}

/**
 * Registers a sink to receive structured, privacy-safe diagnostic records.
 * Returns an unsubscribe function.
 */
export function registerDiagnosticSink(sink: DiagnosticSink): () => void {
  registeredSinks.add(sink);
  return () => {
    registeredSinks.delete(sink);
    const flusher = sinkFlusherMap.get(sink);
    if (flusher) {
      activeDiagnosticFlushers.delete(flusher);
    }
    const bufferClearer = sinkBufferClearerMap.get(sink);
    if (bufferClearer) {
      activeDiagnosticBufferClearers.delete(bufferClearer);
    }
  };
}

function clearBufferedDiagnosticWarnings(): void {
  for (const clear of Array.from(activeDiagnosticBufferClearers)) {
    try {
      clear();
    } catch {
      // benign-catch: clearing buffered diagnostic warnings must never throw
    }
  }
}

/**
 * Drains buffered unsampled warning breadcrumbs from all active production diagnostic sinks.
 * Enforces per-session caps, deduplicates via `sentFingerprints`, and never throws.
 */
export function flushBufferedDiagnosticWarnings(): void {
  for (const flush of Array.from(activeDiagnosticFlushers)) {
    try {
      flush();
    } catch {
      // benign-catch: flushing buffered diagnostic warnings must never throw
    }
  }
}

/**
 * Clears all registered diagnostic sinks and flush hooks (primarily for hermetic unit tests).
 */
export function __resetDiagnosticsForTests(): void {
  registeredSinks.clear();
  activeDiagnosticFlushers.clear();
  activeDiagnosticBufferClearers.clear();
  if (unregisterFatalFlushHook) {
    unregisterFatalFlushHook();
    unregisterFatalFlushHook = null;
  }
  if (unregisterBufferClearHook) {
    unregisterBufferClearHook();
    unregisterBufferClearHook = null;
  }
}

/**
 * Normalizes and emits a privacy-safe diagnostic record to all registered sinks.
 * Never throws.
 */
export function reportDiagnostic(
  scope: string,
  err: unknown,
  context?: DiagnosticContext,
): DiagnosticRecord | null {
  try {
    const sensitiveValues = collectKnownSensitiveStrings(context?.extraSensitiveValues);
    const { errorName, message } = normalizeDiagnosticError(err, sensitiveValues);
    const level: DiagnosticLevel =
      context?.level === "error" || context?.level === "warn" || context?.level === "debug"
        ? context.level
        : "warn";
    const metadata = sanitizeMetadata(context, sensitiveValues);

    const record: DiagnosticRecord = Object.freeze({
      timestamp: new Date().toISOString(),
      scope: sanitizeScope(scope),
      level,
      errorName,
      message,
      metadata,
    });

    for (const sink of registeredSinks) {
      try {
        sink(record);
      } catch {
        // benign-catch: a failing diagnostic sink must never disrupt callers
      }
    }

    return record;
  } catch {
    // benign-catch: diagnostics must never throw or interrupt gameplay
    return null;
  }
}

function isVitestRuntime(): boolean {
  return typeof globalThis === "object" && "__vitest_worker__" in globalThis;
}

function resolveDiagnosticPhase(metadata: DiagnosticMetadata): TelemetryAppPhase {
  const metaPhase = metadata.phase;
  if (typeof metaPhase === "string" && VALID_TELEMETRY_APP_PHASES.has(metaPhase)) {
    return metaPhase as TelemetryAppPhase;
  }
  try {
    return getRumScreenPhase();
  } catch {
    // benign-catch: fallback to unknown phase if RUM state access fails
    return "unknown";
  }
}

export function parseDiagnosticSampleRate(
  raw: number | string | null | undefined,
  fallback: number,
): number {
  if (raw === null || raw === undefined || raw === "") {
    return fallback;
  }
  const parsed = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  if (parsed <= 0) return 0;
  if (parsed >= 1) return 1;
  return parsed;
}

/**
 * Creates a sampled, deduplicated, session-capped diagnostic sink that forwards
 * `"error"` and `"warn"` DiagnosticRecord events (dropping `"debug"`) to `/api/telemetry`.
 * Uses a dedicated per-session cap separate from fatal error reporting and never throws.
 */
export function createDiagnosticTelemetrySink(
  options: DiagnosticTelemetryOptions = {},
): DiagnosticSink {
  const endpoint = options.endpoint ?? TELEMETRY_ENDPOINT;
  const maxEvents =
    typeof options.maxEvents === "number" && Number.isFinite(options.maxEvents)
      ? Math.max(0, Math.floor(options.maxEvents))
      : MAX_DIAGNOSTIC_TELEMETRY_EVENTS_PER_SESSION;
  const rawWarnRate =
    options.warnSampleRate !== undefined
      ? options.warnSampleRate
      : import.meta.env?.VITE_DIAGNOSTIC_WARN_SAMPLE_RATE;
  const warnSampleRate = parseDiagnosticSampleRate(
    rawWarnRate,
    DEFAULT_DIAGNOSTIC_WARN_SAMPLE_RATE,
  );
  const errorSampleRate = parseDiagnosticSampleRate(
    options.errorSampleRate,
    DEFAULT_DIAGNOSTIC_ERROR_SAMPLE_RATE,
  );

  // Draw one deterministic roll per session so warn/error sampling is stable within a session.
  let sessionRoll = 1;
  try {
    const rng = options.rng ?? Math.random;
    const roll = rng();
    sessionRoll = typeof roll === "number" && Number.isFinite(roll) ? roll : 1;
  } catch {
    // benign-catch: fallback to dropping sampled events if rng throws
    sessionRoll = 1;
  }

  const warnSampledIn = warnSampleRate >= 1 || (warnSampleRate > 0 && sessionRoll < warnSampleRate);
  const errorSampledIn =
    errorSampleRate >= 1 || (errorSampleRate > 0 && sessionRoll < errorSampleRate);
  const rawBreadcrumbCapacity =
    typeof options.warnBreadcrumbBufferSize === "number" &&
    Number.isFinite(options.warnBreadcrumbBufferSize)
      ? Math.max(0, Math.floor(options.warnBreadcrumbBufferSize))
      : DEFAULT_DIAGNOSTIC_WARN_BREADCRUMB_BUFFER_SIZE;
  const maxBufferedWarnings = Math.min(rawBreadcrumbCapacity, Math.max(0, maxEvents - 1));

  const explicitSessionId =
    typeof options.sessionId === "string" && SAFE_SESSION_ID_REGEX.test(options.sessionId)
      ? options.sessionId
      : undefined;

  const sentFingerprints = new Set<string>();
  const bufferedWarnings: Array<{
    readonly fingerprint: string;
    readonly payload: DiagnosticTelemetryPayload;
  }> = [];
  let sessionEventCount = 0;

  const resolveSessionId = (): string => explicitSessionId ?? getTelemetrySessionId();

  const buildPayload = (
    record: DiagnosticRecord,
    level: DiagnosticTelemetryLevel,
    phase: TelemetryAppPhase,
  ): DiagnosticTelemetryPayload => {
    const hasMetadata = Object.keys(record.metadata).length > 0;
    return {
      v: 1,
      kind: "diagnostic",
      sessionId: resolveSessionId(),
      scope: record.scope,
      level,
      name: record.errorName,
      message: record.message,
      phase,
      release: resolveReleaseSha(options.release),
      path: scrubTelemetryPath(),
      ts: nowRelativeMs(),
      ...(hasMetadata ? { metadata: record.metadata } : {}),
    };
  };

  const flushBuffered = (reserveSlots = 0): void => {
    try {
      if (bufferedWarnings.length === 0) {
        return;
      }
      if (!isTelemetryAllowed()) {
        bufferedWarnings.length = 0;
        return;
      }
      if (isBrowserOffline()) {
        return;
      }
      const limit = Math.max(0, maxEvents - reserveSlots);
      const availableForWarnings = Math.max(0, limit - sessionEventCount);
      const toFlush = availableForWarnings > 0 ? bufferedWarnings.slice(-availableForWarnings) : [];
      const unsentWarnings: typeof bufferedWarnings = [];
      for (const entry of toFlush) {
        if (sessionEventCount >= limit) {
          break;
        }
        if (sentFingerprints.has(entry.fingerprint)) {
          continue;
        }
        if (sendTelemetryPayload(endpoint, entry.payload)) {
          sentFingerprints.add(entry.fingerprint);
          sessionEventCount += 1;
        } else {
          unsentWarnings.push(entry);
        }
      }
      bufferedWarnings.length = 0;
      if (unsentWarnings.length > 0) {
        bufferedWarnings.push(...unsentWarnings);
      }
    } catch {
      // benign-catch: flushing buffered warnings must never throw or disrupt callers
    }
  };

  const sink: DiagnosticSink = (record: DiagnosticRecord): void => {
    try {
      if (!isTelemetryAllowed()) {
        bufferedWarnings.length = 0;
        return;
      }
      if (record.level !== "error" && record.level !== "warn") {
        return;
      }
      if (sessionEventCount >= maxEvents) {
        return;
      }

      const phase = resolveDiagnosticPhase(record.metadata);
      const httpStatus = record.metadata.httpStatus ?? "";
      const errorCode = record.metadata.errorCode ?? "";
      const roomIdHash = record.metadata.roomIdHash ?? "";
      const fingerprint = `${record.scope}|${record.level}|${record.errorName}|${record.message}|${phase}|${httpStatus}|${errorCode}|${roomIdHash}`;

      if (sentFingerprints.has(fingerprint)) {
        return;
      }

      if (record.level === "warn" && !warnSampledIn) {
        if (!errorSampledIn || maxBufferedWarnings <= 0) {
          return;
        }
        if (bufferedWarnings.some((entry) => entry.fingerprint === fingerprint)) {
          return;
        }
        if (bufferedWarnings.length >= maxBufferedWarnings) {
          bufferedWarnings.shift();
        }
        bufferedWarnings.push({
          fingerprint,
          payload: buildPayload(record, "warn", phase),
        });
        return;
      }

      if (record.level === "error" && !errorSampledIn) {
        return;
      }

      if (isBrowserOffline()) {
        return;
      }

      if (record.level === "error" && bufferedWarnings.length > 0) {
        // Reserve at least 1 slot for the triggering terminal error event.
        flushBuffered(1);
      }

      const payload = buildPayload(record, record.level, phase);
      if (sendTelemetryPayload(endpoint, payload)) {
        sentFingerprints.add(fingerprint);
        sessionEventCount += 1;
      }
    } catch {
      // benign-catch: diagnostic telemetry sink must never throw or disrupt callers
    }
  };

  const fatalFlusher = (): void => {
    flushBuffered(0);
  };
  const bufferClearer = (): void => {
    bufferedWarnings.length = 0;
  };
  activeDiagnosticFlushers.add(fatalFlusher);
  sinkFlusherMap.set(sink, fatalFlusher);
  activeDiagnosticBufferClearers.add(bufferClearer);
  sinkBufferClearerMap.set(sink, bufferClearer);
  unregisterFatalFlushHook = registerFatalErrorFlushHook(flushBufferedDiagnosticWarnings);
  unregisterBufferClearHook = registerTelemetryBufferClearHook(clearBufferedDiagnosticWarnings);

  return sink;
}

/**
 * Registers the production diagnostic telemetry sink and returns an unregister cleanup.
 * Skips automatic registration during Vitest runs unless `allowInTest` is true.
 */
export function initDiagnosticTelemetry(options: DiagnosticTelemetryOptions = {}): () => void {
  if (!options.allowInTest && isVitestRuntime()) {
    return () => {};
  }
  if (!isTelemetryAllowed()) {
    return () => {};
  }
  const sink = createDiagnosticTelemetrySink(options);
  return registerDiagnosticSink(sink);
}

attachDiagnosticsModule({
  reportDiagnostic,
  initDiagnosticTelemetry,
});
