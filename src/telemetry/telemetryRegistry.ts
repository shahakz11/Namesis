/**
 * Leaf telemetry bridge registry, shared diagnostic/error types, error classifier,
 * and inline fallback fingerprint tracking.
 *
 * Keeps `src/telemetry/bootBridge.ts`, `src/telemetry/diagnostics.ts`, and
 * `src/telemetry/errorReporter.ts` strictly acyclic while preserving
 * module-load self-registration in any import order.
 */

import type {
  TelemetryAppPhase,
  TelemetryClientErrorKind,
  TelemetryDiagnosticLevel,
  TelemetryDiagnosticMetadata,
  TelemetryDiagnosticMetadataKey,
  TelemetryDiagnosticMetadataValue,
} from "../../shared/telemetry.js";

export type DiagnosticLevel = TelemetryDiagnosticLevel | "debug";

export interface DiagnosticContext
  extends Partial<
    Record<TelemetryDiagnosticMetadataKey, TelemetryDiagnosticMetadataValue | null | undefined>
  > {
  readonly level?: DiagnosticLevel;
  readonly extraSensitiveValues?: readonly string[];
}

export interface DiagnosticRecord {
  readonly timestamp: string;
  readonly scope: string;
  readonly level: DiagnosticLevel;
  readonly errorName: string;
  readonly message: string;
  readonly metadata: TelemetryDiagnosticMetadata;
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

interface DiagnosticsBridgeHandlers {
  readonly reportDiagnostic: (
    scope: string,
    err: unknown,
    context?: DiagnosticContext,
  ) => DiagnosticRecord | null;
  readonly initDiagnosticTelemetry: (options?: DiagnosticTelemetryOptions) => () => void;
}

export type ErrorReporterBridgeHandler = (input: ReportClientErrorInput) => boolean;

const fallbackSentFingerprints = new Set<string>();
const diagnosticsAttachListeners = new Set<(handlers: DiagnosticsBridgeHandlers) => void>();
const errorReporterAttachListeners = new Set<(handler: ErrorReporterBridgeHandler) => void>();

let diagnosticsHandlers: DiagnosticsBridgeHandlers | null = null;
let errorReporterHandler: ErrorReporterBridgeHandler | null = null;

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
    const isErr = err instanceof Error;
    const isObj = Boolean(err) && typeof err === "object";
    const lowerName = (
      isErr ? err.name : isObj ? safeReadStringProp(err as Record<string, unknown>, "name") : ""
    ).toLowerCase();
    const lowerMessage = (
      isErr
        ? err.message
        : typeof err === "string"
          ? err
          : isObj
            ? safeReadStringProp(err as Record<string, unknown>, "message")
            : ""
    ).toLowerCase();

    if (lowerName === "aborterror" || lowerMessage.includes("abort")) return "abort";
    if (lowerName === "timeouterror" || lowerMessage.includes("timeout")) return "timeout";
    if (lowerName === "quotaexceedederror" || lowerMessage.includes("quota")) return "quota";
    if (lowerName === "securityerror") return "security";
    if (lowerName === "syntaxerror") return "syntax";
    if (
      /network|failed to fetch|offline|econnrefused|enotfound/.test(lowerMessage) ||
      (lowerName === "typeerror" && /fetch|load failed/.test(lowerMessage))
    ) {
      return "network";
    }
    return lowerName === "typeerror" ? "type" : "unknown";
  } catch {
    // benign-catch: error classification must never throw
    return "unknown";
  }
}

export function hasSentInlineClientErrorFingerprint(fingerprint: string): boolean {
  return fallbackSentFingerprints.has(fingerprint);
}

export function markInlineClientErrorFingerprintSent(fingerprint: string): void {
  fallbackSentFingerprints.add(fingerprint);
}

export function clearInlineClientErrorFingerprints(): void {
  fallbackSentFingerprints.clear();
}

export function getDiagnosticsHandlers(): DiagnosticsBridgeHandlers | null {
  return diagnosticsHandlers;
}

export function getErrorReporterHandler(): ErrorReporterBridgeHandler | null {
  return errorReporterHandler;
}

export function onDiagnosticsModuleAttached(
  listener: (handlers: DiagnosticsBridgeHandlers) => void,
): void {
  diagnosticsAttachListeners.add(listener);
}

export function onErrorReporterModuleAttached(
  listener: (handler: ErrorReporterBridgeHandler) => void,
): void {
  errorReporterAttachListeners.add(listener);
}

export function attachDiagnosticsModule(handlers: DiagnosticsBridgeHandlers): void {
  diagnosticsHandlers = handlers;
  for (const listener of Array.from(diagnosticsAttachListeners)) {
    try {
      listener(handlers);
    } catch {
      // benign-catch: diagnostics attach listener must never throw
    }
  }
}

export function attachErrorReporterModule(handler: ErrorReporterBridgeHandler): void {
  errorReporterHandler = handler;
  for (const listener of Array.from(errorReporterAttachListeners)) {
    try {
      listener(handler);
    } catch {
      // benign-catch: error reporter attach listener must never throw
    }
  }
}

export function resetTelemetryRegistryHandlers(): void {
  diagnosticsHandlers = null;
  errorReporterHandler = null;
}
