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

import {
  collectKnownSensitiveStrings,
  resolveReleaseSha,
  scrubTelemetryPath,
  scrubTelemetryText,
  sendTelemetryPayload,
  TELEMETRY_ENDPOINT,
  type TelemetryAppPhase,
} from "@/telemetry/errorReporter";
import { getRumScreenPhase } from "@/telemetry/rum";

export type DiagnosticLevel = "error" | "warn" | "debug";
export type DiagnosticTelemetryLevel = "error" | "warn";

export const MAX_DIAGNOSTIC_TELEMETRY_EVENTS_PER_SESSION = 10;
export const DEFAULT_DIAGNOSTIC_WARN_SAMPLE_RATE = 0.25;
export const DEFAULT_DIAGNOSTIC_ERROR_SAMPLE_RATE = 1;

export const ALLOWED_DIAGNOSTIC_METADATA_KEYS = [
  "failureStage",
  "country",
  "httpStatus",
  "transportMode",
  "errorKind",
  "errorCode",
  "rttMs",
  "attempt",
  "phase",
  "storageKind",
  "action",
  "reason",
  "source",
  "component",
  "recoverable",
] as const;

export type DiagnosticMetadataKey = (typeof ALLOWED_DIAGNOSTIC_METADATA_KEYS)[number];
export type DiagnosticMetadataValue = string | number | boolean;
export type DiagnosticMetadata = Readonly<
  Partial<Record<DiagnosticMetadataKey, DiagnosticMetadataValue>>
>;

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

export type DiagnosticSink = (record: DiagnosticRecord) => void;

export interface DiagnosticTelemetryPayload {
  readonly v: 1;
  readonly kind: "diagnostic";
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
  readonly warnSampleRate?: number | string | null;
  readonly errorSampleRate?: number | string | null;
  readonly maxEvents?: number;
  readonly allowInTest?: boolean;
  readonly rng?: () => number;
}

const VALID_APP_PHASES: ReadonlySet<string> = new Set<TelemetryAppPhase>([
  "boot",
  "home",
  "room:lobby",
  "room:countdown",
  "room:input",
  "room:finalizing",
  "room:results",
  "room:podium",
  "unknown",
]);

const ALLOWED_METADATA_KEY_SET: ReadonlySet<string> = new Set(ALLOWED_DIAGNOSTIC_METADATA_KEYS);
const MAX_SCOPE_LENGTH = 80;
const MAX_ERROR_NAME_LENGTH = 120;
const MAX_MESSAGE_LENGTH = 300;
const MAX_METADATA_VALUE_LENGTH = 120;
const SAFE_SCOPE_REGEX = /^[A-Za-z0-9._:-]+$/;

const registeredSinks = new Set<DiagnosticSink>();

function safeReadStringProp(obj: Record<string, unknown>, key: string): string {
  try {
    const val = obj[key];
    return typeof val === "string" ? val : "";
  } catch {
    // benign-catch: defensive property access on hostile or exotic thrown objects
    return "";
  }
}

export function classifyErrorKind(err: unknown): string {
  try {
    const name =
      err instanceof Error
        ? err.name
        : err && typeof err === "object"
          ? safeReadStringProp(err as Record<string, unknown>, "name")
          : "";
    const message =
      err instanceof Error
        ? err.message
        : typeof err === "string"
          ? err
          : err && typeof err === "object"
            ? safeReadStringProp(err as Record<string, unknown>, "message")
            : "";

    const lowerName = name.toLowerCase();
    const lowerMessage = message.toLowerCase();

    if (lowerName === "aborterror" || lowerMessage.includes("abort")) {
      return "abort";
    }
    if (lowerName === "timeouterror" || lowerMessage.includes("timeout")) {
      return "timeout";
    }
    if (lowerName === "quotaexceedederror" || lowerMessage.includes("quota")) {
      return "quota";
    }
    if (lowerName === "securityerror") {
      return "security";
    }
    if (lowerName === "syntaxerror") {
      return "syntax";
    }
    if (
      lowerName === "typeerror" &&
      (lowerMessage.includes("fetch") ||
        lowerMessage.includes("network") ||
        lowerMessage.includes("offline") ||
        lowerMessage.includes("load failed"))
    ) {
      return "network";
    }
    if (
      lowerMessage.includes("network") ||
      lowerMessage.includes("failed to fetch") ||
      lowerMessage.includes("offline") ||
      lowerMessage.includes("econnrefused") ||
      lowerMessage.includes("enotfound")
    ) {
      return "network";
    }
    if (lowerName === "typeerror") {
      return "type";
    }
    return "unknown";
  } catch {
    // benign-catch: error classification must never throw
    return "unknown";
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
    scrubTelemetryText(rawName || "Error", MAX_ERROR_NAME_LENGTH, {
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
    if (!ALLOWED_METADATA_KEY_SET.has(key)) {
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
      const scrubbed = scrubTelemetryText(rawValue, MAX_METADATA_VALUE_LENGTH, {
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
  };
}

/**
 * Clears all registered diagnostic sinks (primarily for hermetic unit tests).
 */
export function __resetDiagnosticsForTests(): void {
  registeredSinks.clear();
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

function nowRelativeMs(): number {
  try {
    if (typeof performance !== "undefined" && typeof performance.now === "function") {
      return Math.max(0, Math.round(performance.now()));
    }
  } catch {
    // benign-catch: ignore restricted performance environments
  }
  return 0;
}

function resolveDiagnosticPhase(metadata: DiagnosticMetadata): TelemetryAppPhase {
  const metaPhase = metadata.phase;
  if (typeof metaPhase === "string" && VALID_APP_PHASES.has(metaPhase)) {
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

  const sentFingerprints = new Set<string>();
  let sessionEventCount = 0;

  return (record: DiagnosticRecord): void => {
    try {
      if (record.level !== "error" && record.level !== "warn") {
        return;
      }
      if (record.level === "warn" && !warnSampledIn) {
        return;
      }
      if (record.level === "error" && !errorSampledIn) {
        return;
      }
      if (sessionEventCount >= maxEvents) {
        return;
      }

      const phase = resolveDiagnosticPhase(record.metadata);
      const fingerprint = `${record.scope}|${record.level}|${record.errorName}|${record.message}|${phase}`;
      if (sentFingerprints.has(fingerprint)) {
        return;
      }

      sentFingerprints.add(fingerprint);
      sessionEventCount += 1;

      const hasMetadata = Object.keys(record.metadata).length > 0;
      const payload: DiagnosticTelemetryPayload = {
        v: 1,
        kind: "diagnostic",
        scope: record.scope,
        level: record.level,
        name: record.errorName,
        message: record.message,
        phase,
        release: resolveReleaseSha(options.release),
        path: scrubTelemetryPath(),
        ts: nowRelativeMs(),
        ...(hasMetadata ? { metadata: record.metadata } : {}),
      };

      sendTelemetryPayload(endpoint, payload);
    } catch {
      // benign-catch: diagnostic telemetry sink must never throw or disrupt callers
    }
  };
}

/**
 * Registers the production diagnostic telemetry sink and returns an unregister cleanup.
 * Skips automatic registration during Vitest runs unless `allowInTest` is true.
 */
export function initDiagnosticTelemetry(options: DiagnosticTelemetryOptions = {}): () => void {
  if (!options.allowInTest && isVitestRuntime()) {
    return () => {};
  }
  const sink = createDiagnosticTelemetrySink(options);
  return registerDiagnosticSink(sink);
}
