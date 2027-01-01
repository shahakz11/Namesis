/**
 * Canonical allowlist of structured diagnostic metadata keys shared between
 * deferred browser diagnostics (`src/telemetry/diagnostics.ts`) and server
 * telemetry ingestion (`server/telemetry.ts`).
 *
 * Kept in its own leaf module so initial boot telemetry (`bootBridge.ts`)
 * does not pull diagnostic metadata allowlists into the initial JS bundle.
 *
 * Runtime-neutral ES2022 only: no DOM globals, no Node built-ins.
 */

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
  "roomIdHash",
  "requestId",
  "iceConnectionState",
  "iceGatheringState",
  "connectionState",
  "signalingState",
  "localCandidateType",
  "remoteCandidateType",
  "candidateProtocol",
] as const;

export type TelemetryDiagnosticMetadataKey = (typeof ALLOWED_DIAGNOSTIC_METADATA_KEYS)[number];
export type TelemetryDiagnosticMetadataValue = string | number | boolean;
export type TelemetryDiagnosticMetadata = Readonly<
  Partial<Record<TelemetryDiagnosticMetadataKey, TelemetryDiagnosticMetadataValue>>
>;

export const ALLOWED_DIAGNOSTIC_METADATA_KEY_SET: ReadonlySet<string> = /*#__PURE__*/ new Set(
  ALLOWED_DIAGNOSTIC_METADATA_KEYS,
);
