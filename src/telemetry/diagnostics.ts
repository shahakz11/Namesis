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

import { collectKnownSensitiveStrings, scrubTelemetryText } from "@/telemetry/errorReporter";

export type DiagnosticLevel = "error" | "warn" | "debug";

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
