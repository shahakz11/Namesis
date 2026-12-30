/**
 * Lightweight, zero-dependency boot telemetry bridge for initial-graph modules.
 *
 * Keeps `src/telemetry/diagnostics.ts`, `src/telemetry/errorReporter.ts`, and
 * `src/telemetry/rum.ts` out of the initial `<script type="module">` and
 * `<link rel="modulepreload">` graph while preserving:
 * - Bounded in-memory buffering (max 20 entries) for early diagnostics, client
 *   errors, RUM screen-phase transitions, and chunk-load timings.
 * - Ordered replay into the full telemetry modules once hydrated after first paint.
 * - Immediate, non-blocking dynamic loading of `errorReporter.ts` whenever an
 *   unhandled boot/mount/runtime error occurs before idle hydration completes.
 */

import type {
  DiagnosticContext,
  DiagnosticRecord,
  DiagnosticTelemetryOptions,
} from "@/telemetry/diagnostics";
import type { ReportClientErrorInput } from "@/telemetry/errorReporter";
import type { AppScreen, RoundPhase } from "@/types";
import {
  getRumScreenPhase,
  type RumScreenPhase,
  recordChunkLoad as recordChunkLoadToState,
  setRumScreenPhase as setRumScreenPhaseState,
} from "./rumState";

export const MAX_BOOT_TELEMETRY_QUEUE_SIZE = 20;

export interface DiagnosticsBridgeHandlers {
  readonly reportDiagnostic: (
    scope: string,
    err: unknown,
    context?: DiagnosticContext,
  ) => DiagnosticRecord | null;
  readonly initDiagnosticTelemetry: (options?: DiagnosticTelemetryOptions) => () => void;
}

export type ErrorReporterBridgeHandler = (input: ReportClientErrorInput) => boolean;

type BootTelemetryQueueEntry =
  | {
      readonly kind: "diagnostic";
      readonly scope: string;
      readonly err: unknown;
      readonly context?: DiagnosticContext;
    }
  | {
      readonly kind: "error";
      readonly input: ReportClientErrorInput;
    }
  | {
      readonly kind: "rumPhase";
      readonly screen: AppScreen;
      readonly phase?: RoundPhase | null;
    }
  | {
      readonly kind: "chunkLoad";
      readonly chunk: string;
      readonly durationMs: number;
      readonly outcome: "ok" | "error";
    };

interface PendingDiagnosticTelemetryRegistration {
  readonly options?: DiagnosticTelemetryOptions;
  disposed: boolean;
  cleanup: (() => void) | null;
}

const bootQueue: BootTelemetryQueueEntry[] = [];
const pendingDiagnosticRegistrations = new Set<PendingDiagnosticTelemetryRegistration>();

let diagnosticsHandlers: DiagnosticsBridgeHandlers | null = null;
let errorReporterHandler: ErrorReporterBridgeHandler | null = null;
let rumHydrated = false;
let errorReporterLoadPromise: Promise<void> | null = null;
let diagnosticsLoadPromise: Promise<void> | null = null;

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

function enqueueBootTelemetry(entry: BootTelemetryQueueEntry): void {
  if (bootQueue.length >= MAX_BOOT_TELEMETRY_QUEUE_SIZE) {
    return;
  }
  bootQueue.push(entry);
}

function drainBootQueueByPredicate<T extends BootTelemetryQueueEntry>(
  predicate: (entry: BootTelemetryQueueEntry) => entry is T,
): T[] {
  const matched: T[] = [];
  let writeIdx = 0;
  for (let i = 0; i < bootQueue.length; i += 1) {
    const entry = bootQueue[i];
    if (!entry) continue;
    if (predicate(entry)) {
      matched.push(entry);
    } else {
      bootQueue[writeIdx] = entry;
      writeIdx += 1;
    }
  }
  bootQueue.length = writeIdx;
  return matched;
}

export function loadErrorReporterModule(): Promise<void> {
  if (errorReporterHandler) {
    return Promise.resolve();
  }
  if (!errorReporterLoadPromise) {
    errorReporterLoadPromise = import("@/telemetry/errorReporter")
      .then((mod) => {
        if (mod) {
          attachErrorReporterModule(mod.reportClientError);
        }
      })
      .catch(() => {
        // benign-catch: error telemetry chunk failure must never throw or block recovery UI
      })
      .finally(() => {
        errorReporterLoadPromise = null;
      });
  }
  return errorReporterLoadPromise;
}

export function loadDiagnosticsModule(): Promise<void> {
  if (diagnosticsHandlers) {
    return Promise.resolve();
  }
  if (!diagnosticsLoadPromise) {
    diagnosticsLoadPromise = import("@/telemetry/diagnostics")
      .then((mod) => {
        if (mod) {
          attachDiagnosticsModule({
            reportDiagnostic: mod.reportDiagnostic,
            initDiagnosticTelemetry: mod.initDiagnosticTelemetry,
          });
        }
      })
      .catch(() => {
        // benign-catch: diagnostic telemetry chunk failure must never disrupt callers
      })
      .finally(() => {
        diagnosticsLoadPromise = null;
      });
  }
  return diagnosticsLoadPromise;
}

export function reportDiagnostic(
  scope: string,
  err: unknown,
  context?: DiagnosticContext,
): DiagnosticRecord | null {
  if (diagnosticsHandlers) {
    return diagnosticsHandlers.reportDiagnostic(scope, err, context);
  }
  enqueueBootTelemetry({ kind: "diagnostic", scope, err, context });
  return null;
}

export function reportClientError(input: ReportClientErrorInput): boolean {
  if (errorReporterHandler) {
    return errorReporterHandler(input);
  }
  enqueueBootTelemetry({ kind: "error", input });
  void loadErrorReporterModule();
  return false;
}

export function setRumScreenPhase(screen: AppScreen, phase?: RoundPhase | null): void {
  setRumScreenPhaseState(screen, phase);
  if (!rumHydrated) {
    enqueueBootTelemetry({ kind: "rumPhase", screen, phase });
  }
}

export function recordChunkLoad(chunk: string, durationMs: number, outcome: "ok" | "error"): void {
  if (rumHydrated) {
    recordChunkLoadToState(chunk, durationMs, outcome);
    return;
  }
  enqueueBootTelemetry({ kind: "chunkLoad", chunk, durationMs, outcome });
}

export function initDiagnosticTelemetryDeferred(options?: DiagnosticTelemetryOptions): () => void {
  if (diagnosticsHandlers) {
    return diagnosticsHandlers.initDiagnosticTelemetry(options);
  }
  const entry: PendingDiagnosticTelemetryRegistration = {
    options,
    disposed: false,
    cleanup: null,
  };
  pendingDiagnosticRegistrations.add(entry);
  return () => {
    entry.disposed = true;
    pendingDiagnosticRegistrations.delete(entry);
    if (entry.cleanup) {
      const dispose = entry.cleanup;
      entry.cleanup = null;
      dispose();
    }
  };
}

export function attachDiagnosticsModule(handlers: DiagnosticsBridgeHandlers): void {
  diagnosticsHandlers = handlers;

  // Activate pending production diagnostic telemetry sinks BEFORE flushing
  // buffered boot diagnostics so early failures are delivered cleanly.
  for (const reg of Array.from(pendingDiagnosticRegistrations)) {
    pendingDiagnosticRegistrations.delete(reg);
    if (reg.disposed) continue;
    try {
      reg.cleanup = handlers.initDiagnosticTelemetry(reg.options);
    } catch {
      // benign-catch: diagnostic sink registration must never throw
    }
  }

  const queuedDiagnostics = drainBootQueueByPredicate(
    (entry): entry is Extract<BootTelemetryQueueEntry, { kind: "diagnostic" }> =>
      entry.kind === "diagnostic",
  );
  for (const item of queuedDiagnostics) {
    try {
      handlers.reportDiagnostic(item.scope, item.err, item.context);
    } catch {
      // benign-catch: flushing buffered diagnostics must never throw
    }
  }
}

export function attachErrorReporterModule(handler: ErrorReporterBridgeHandler): void {
  errorReporterHandler = handler;

  const queuedErrors = drainBootQueueByPredicate(
    (entry): entry is Extract<BootTelemetryQueueEntry, { kind: "error" }> => entry.kind === "error",
  );
  for (const item of queuedErrors) {
    try {
      handler(item.input);
    } catch {
      // benign-catch: flushing buffered client errors must never throw
    }
  }
}

function restoreRumScreenPhase(phase: RumScreenPhase): void {
  if (phase === "home") {
    setRumScreenPhaseState("home", null);
    return;
  }
  const roundPhase = phase.startsWith("room:") ? (phase.slice(5) as RoundPhase) : null;
  setRumScreenPhaseState("room", roundPhase);
}

export function flushRumBootQueue(): void {
  rumHydrated = true;
  const latestPhase = getRumScreenPhase();
  const queuedRumEntries = drainBootQueueByPredicate(
    (entry): entry is Extract<BootTelemetryQueueEntry, { kind: "rumPhase" | "chunkLoad" }> =>
      entry.kind === "rumPhase" || entry.kind === "chunkLoad",
  );
  if (queuedRumEntries.length === 0) {
    return;
  }

  setRumScreenPhaseState("home", null);
  for (const item of queuedRumEntries) {
    try {
      if (item.kind === "rumPhase") {
        setRumScreenPhaseState(item.screen, item.phase);
      } else {
        recordChunkLoadToState(item.chunk, item.durationMs, item.outcome);
      }
    } catch {
      // benign-catch: flushing buffered RUM events must never throw
    }
  }
  restoreRumScreenPhase(latestPhase);
}

export function __resetRumBootQueueForTests(): void {
  rumHydrated = false;
  drainBootQueueByPredicate(
    (entry): entry is Extract<BootTelemetryQueueEntry, { kind: "rumPhase" | "chunkLoad" }> =>
      entry.kind === "rumPhase" || entry.kind === "chunkLoad",
  );
}

export function __resetTelemetryBridgeForTests(options: { keepHandlers?: boolean } = {}): void {
  bootQueue.length = 0;
  pendingDiagnosticRegistrations.clear();
  rumHydrated = false;
  errorReporterLoadPromise = null;
  diagnosticsLoadPromise = null;
  if (!options.keepHandlers) {
    diagnosticsHandlers = null;
    errorReporterHandler = null;
  }
}

export function __getBootTelemetryQueueLengthForTests(): number {
  return bootQueue.length;
}
