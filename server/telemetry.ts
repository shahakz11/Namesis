import {
  ALLOWED_DIAGNOSTIC_METADATA_KEY_SET,
  ALLOWED_DIAGNOSTIC_METADATA_KEYS,
  MAX_TELEMETRY_MESSAGE_LENGTH,
  MAX_TELEMETRY_METADATA_VALUE_LENGTH,
  MAX_TELEMETRY_NAME_LENGTH,
  MAX_TELEMETRY_STACK_LENGTH,
  SAFE_RELEASE_REGEX,
  SAFE_REQUEST_ID_REGEX,
  SAFE_ROOM_ID_HASH_REGEX,
  SAFE_SCOPE_REGEX,
  SAFE_SESSION_ID_REGEX,
  scrubTelemetryPath,
  scrubTelemetryString,
  type TelemetryAppPhase,
  type TelemetryDiagnosticLevel,
  type TelemetryDiagnosticMetadata,
  type TelemetryDiagnosticMetadataKey,
  type TelemetryDiagnosticMetadataValue,
  type TelemetryErrorKind,
  VALID_TELEMETRY_APP_PHASES,
  VALID_TELEMETRY_DIAGNOSTIC_LEVELS,
  VALID_TELEMETRY_ERROR_KINDS,
  type ValidatedTelemetryPayload,
} from "../shared/telemetry.js";
import {
  createSlidingWindowRateLimiter,
  hasOnlyAllowedKeys,
  isPlainObject,
  RESERVED_KEYS,
  runJsonIngestPipeline,
} from "./ingestHelpers.js";
import { type CloudLogSeverity, createStructuredLogger, mapLogLevelToSeverity } from "./logger.js";
import { mapResponseLogLevel, type RelayLogLevel } from "./relayLogger.js";

export const MAX_TELEMETRY_BODY_BYTES = 16 * 1024; // 16 KiB
export const TELEMETRY_RATE_LIMIT_WINDOW_MS = 60_000; // 1 minute
export const TELEMETRY_RATE_LIMIT_MAX_REQUESTS = 30;
const MAX_TELEMETRY_RATE_LIMIT_BUCKETS = 2_000;

export {
  ALLOWED_DIAGNOSTIC_METADATA_KEYS,
  scrubTelemetryString,
  type TelemetryAppPhase,
  type TelemetryDiagnosticLevel,
  type TelemetryDiagnosticMetadata,
  type TelemetryDiagnosticMetadataKey,
  type TelemetryDiagnosticMetadataValue,
  type TelemetryErrorKind,
  type ValidatedTelemetryPayload,
};

export interface TelemetryRequestContext {
  readonly ip?: string;
  readonly requestId?: string;
  readonly now?: () => number;
}

export interface TelemetryLogRecord {
  readonly timestamp: string;
  readonly level: Exclude<RelayLogLevel, "silent">;
  readonly severity: CloudLogSeverity;
  readonly event: "telemetry.error";
  readonly requestId: string;
  readonly sessionId?: string;
  readonly status: number;
  readonly ok: boolean;
  readonly errorCode: string | null;
  readonly ipHash: string | null;
  readonly kind: TelemetryErrorKind | null;
  readonly name: string | null;
  readonly message: string;
  readonly stack?: string;
  readonly phase: TelemetryAppPhase | null;
  readonly release: string | null;
  readonly path?: string;
  readonly ts?: number;
  readonly scope?: string;
  readonly diagnosticLevel?: TelemetryDiagnosticLevel;
  readonly metadata?: TelemetryDiagnosticMetadata;
}

export type TelemetryLogSink = (line: string, record: TelemetryLogRecord) => void;

const ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "v",
  "kind",
  "sessionId",
  "name",
  "message",
  "stack",
  "phase",
  "release",
  "path",
  "ts",
  "scope",
  "level",
  "metadata",
]);

const MAX_TS_MS = 86_400_000 * 7;

const telemetryRateLimiter = createSlidingWindowRateLimiter({
  windowMs: TELEMETRY_RATE_LIMIT_WINDOW_MS,
  maxRequests: TELEMETRY_RATE_LIMIT_MAX_REQUESTS,
  maxBuckets: MAX_TELEMETRY_RATE_LIMIT_BUCKETS,
  subsystem: "telemetry_rate_limit",
});
const telemetryLogger = createStructuredLogger<TelemetryLogRecord>([
  "TELEMETRY_LOG_LEVEL",
  "RELAY_LOG_LEVEL",
]);

export function scrubTelemetryPathServer(rawPath: string): string {
  return scrubTelemetryPath(rawPath);
}

export function validateTelemetryPayload(
  raw: unknown,
): { ok: true; payload: ValidatedTelemetryPayload } | { ok: false; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "INVALID_PAYLOAD" };
  }
  const keyCheck = hasOnlyAllowedKeys(raw, ALLOWED_KEYS);
  if (!keyCheck.ok) {
    return { ok: false, error: "UNKNOWN_FIELD" };
  }
  if (raw["v"] !== 1) {
    return { ok: false, error: "UNSUPPORTED_VERSION" };
  }
  const kind = raw["kind"];
  if (typeof kind !== "string" || !VALID_TELEMETRY_ERROR_KINDS.has(kind)) {
    return { ok: false, error: "INVALID_KIND" };
  }
  const rawSessionId = raw["sessionId"];
  let sessionId: string | undefined;
  if (rawSessionId !== undefined) {
    if (
      typeof rawSessionId !== "string" ||
      !SAFE_SESSION_ID_REGEX.test(rawSessionId) ||
      RESERVED_KEYS.has(rawSessionId)
    ) {
      return { ok: false, error: "INVALID_SESSION_ID" };
    }
    sessionId = rawSessionId;
  }
  const rawName = raw["name"];
  if (typeof rawName !== "string" || rawName.trim().length === 0) {
    return { ok: false, error: "INVALID_NAME" };
  }
  const rawMessage = raw["message"];
  if (typeof rawMessage !== "string" || rawMessage.trim().length === 0) {
    return { ok: false, error: "INVALID_MESSAGE" };
  }
  const rawStack = raw["stack"];
  if (rawStack !== undefined && typeof rawStack !== "string") {
    return { ok: false, error: "INVALID_STACK" };
  }
  const phase = raw["phase"];
  if (typeof phase !== "string" || !VALID_TELEMETRY_APP_PHASES.has(phase)) {
    return { ok: false, error: "INVALID_PHASE" };
  }
  const release = raw["release"];
  if (
    typeof release !== "string" ||
    !SAFE_RELEASE_REGEX.test(release.trim()) ||
    RESERVED_KEYS.has(release.trim())
  ) {
    return { ok: false, error: "INVALID_RELEASE" };
  }
  const rawPath = raw["path"];
  if (rawPath !== undefined && typeof rawPath !== "string") {
    return { ok: false, error: "INVALID_PATH" };
  }
  const rawTs = raw["ts"];
  if (
    rawTs !== undefined &&
    (typeof rawTs !== "number" || !Number.isFinite(rawTs) || rawTs < 0 || rawTs > MAX_TS_MS)
  ) {
    return { ok: false, error: "INVALID_TIMESTAMP" };
  }

  const rawScope = raw["scope"];
  let scope: string | undefined;
  if (rawScope !== undefined) {
    if (
      typeof rawScope !== "string" ||
      !SAFE_SCOPE_REGEX.test(rawScope) ||
      RESERVED_KEYS.has(rawScope)
    ) {
      return { ok: false, error: "INVALID_SCOPE" };
    }
    scope = rawScope;
  }

  const rawLevel = raw["level"];
  let level: TelemetryDiagnosticLevel | undefined;
  if (rawLevel !== undefined) {
    if (typeof rawLevel !== "string" || !VALID_TELEMETRY_DIAGNOSTIC_LEVELS.has(rawLevel)) {
      return { ok: false, error: "INVALID_LEVEL" };
    }
    level = rawLevel as TelemetryDiagnosticLevel;
  }

  const rawMetadata = raw["metadata"];
  let metadata: TelemetryDiagnosticMetadata | undefined;
  if (rawMetadata !== undefined) {
    if (!isPlainObject(rawMetadata)) {
      return { ok: false, error: "INVALID_METADATA" };
    }
    const metaKeyCheck = hasOnlyAllowedKeys(rawMetadata, ALLOWED_DIAGNOSTIC_METADATA_KEY_SET);
    if (!metaKeyCheck.ok) {
      return { ok: false, error: "INVALID_METADATA_KEY" };
    }
    const sanitizedMetadata: Partial<
      Record<TelemetryDiagnosticMetadataKey, TelemetryDiagnosticMetadataValue>
    > = {};
    for (const key of Object.keys(rawMetadata)) {
      const typedKey = key as TelemetryDiagnosticMetadataKey;
      const val = rawMetadata[key];
      if (typedKey === "requestId") {
        if (typeof val !== "string" || !SAFE_REQUEST_ID_REGEX.test(val) || RESERVED_KEYS.has(val)) {
          return { ok: false, error: "INVALID_METADATA_VALUE" };
        }
        sanitizedMetadata[typedKey] = val;
        continue;
      }
      if (typedKey === "roomIdHash") {
        if (typeof val !== "string" || !SAFE_ROOM_ID_HASH_REGEX.test(val)) {
          return { ok: false, error: "INVALID_METADATA_VALUE" };
        }
        sanitizedMetadata[typedKey] = val;
        continue;
      }
      if (typeof val === "boolean") {
        sanitizedMetadata[typedKey] = val;
      } else if (typeof val === "number") {
        if (!Number.isFinite(val)) {
          return { ok: false, error: "INVALID_METADATA_VALUE" };
        }
        sanitizedMetadata[typedKey] = val;
      } else if (typeof val === "string") {
        const scrubbed = scrubTelemetryString(val, MAX_TELEMETRY_METADATA_VALUE_LENGTH, false);
        if (scrubbed.length > 0) {
          sanitizedMetadata[typedKey] = scrubbed;
        }
      } else {
        return { ok: false, error: "INVALID_METADATA_VALUE" };
      }
    }
    if (Object.keys(sanitizedMetadata).length > 0) {
      metadata = sanitizedMetadata;
    }
  }

  const name = scrubTelemetryString(rawName, MAX_TELEMETRY_NAME_LENGTH, false);
  const message = scrubTelemetryString(rawMessage, MAX_TELEMETRY_MESSAGE_LENGTH, false);
  if (!name || !message) {
    return { ok: false, error: "INVALID_MESSAGE" };
  }

  const stack =
    typeof rawStack === "string" && rawStack.trim().length > 0
      ? scrubTelemetryString(rawStack, MAX_TELEMETRY_STACK_LENGTH, true)
      : undefined;

  const path = typeof rawPath === "string" ? scrubTelemetryPathServer(rawPath) : undefined;

  return {
    ok: true,
    payload: {
      v: 1,
      kind: kind as TelemetryErrorKind,
      ...(sessionId !== undefined ? { sessionId } : {}),
      name,
      message,
      ...(stack ? { stack } : {}),
      phase: phase as TelemetryAppPhase,
      release: release.trim(),
      ...(path ? { path } : {}),
      ...(rawTs !== undefined ? { ts: Math.round(rawTs) } : {}),
      ...(scope !== undefined ? { scope } : {}),
      ...(level !== undefined ? { level } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
    },
  };
}

export function mapTelemetryCrashLogLevel(
  kind: TelemetryErrorKind,
  diagnosticLevel?: TelemetryDiagnosticLevel,
): "warn" | "error" {
  if (kind === "diagnostic") {
    return diagnosticLevel === "error" ? "error" : "warn";
  }
  if (
    kind === "mount_error" ||
    kind === "boot_timeout" ||
    kind === "error" ||
    kind === "unhandledrejection" ||
    kind === "preload_error"
  ) {
    return "error";
  }
  return "warn";
}

function isAcceptableContentType(contentType: string | null): boolean {
  if (!contentType) {
    return true;
  }
  const mediaType = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  return mediaType === "application/json" || mediaType === "text/plain" || mediaType === "";
}

export default async function handleTelemetryRequest(
  req: Request,
  context?: TelemetryRequestContext,
): Promise<Response> {
  return runJsonIngestPipeline<ValidatedTelemetryPayload, TelemetryLogRecord>(req, context, {
    maxBodyBytes: MAX_TELEMETRY_BODY_BYTES,
    rateLimiter: telemetryRateLimiter,
    logger: telemetryLogger,
    isAcceptableContentType,
    validatePayload: validateTelemetryPayload,
    buildSuccessResponse: () => ({ status: 204 }),
    buildLogRecord: ({ timestamp, requestId, ipHash, status, ok, errorCode, payload }) => {
      const level =
        status === 204 && payload
          ? mapTelemetryCrashLogLevel(payload.kind, payload.level)
          : mapResponseLogLevel(status);
      const message =
        payload?.message ?? `telemetry.error ${status}${errorCode ? ` ${errorCode}` : ""}`;
      return {
        timestamp,
        level,
        severity: mapLogLevelToSeverity(level),
        event: "telemetry.error",
        requestId,
        ...(payload?.sessionId !== undefined ? { sessionId: payload.sessionId } : {}),
        status,
        ok,
        errorCode,
        ipHash,
        kind: payload?.kind ?? null,
        name: payload?.name ?? null,
        message,
        ...(payload?.stack ? { stack: payload.stack } : {}),
        phase: payload?.phase ?? null,
        release: payload?.release ?? null,
        ...(payload?.path ? { path: payload.path } : {}),
        ...(payload?.ts !== undefined ? { ts: payload.ts } : {}),
        ...(payload?.scope !== undefined ? { scope: payload.scope } : {}),
        ...(payload?.level !== undefined ? { diagnosticLevel: payload.level } : {}),
        ...(payload?.metadata !== undefined ? { metadata: payload.metadata } : {}),
      };
    },
  });
}

export function getTelemetryRateLimitEvictionCount(): number {
  return telemetryRateLimiter.getEvictionCount();
}

export function resetTelemetryRateLimitForTests(): void {
  telemetryRateLimiter.reset();
}

export function setTelemetryLogSinkForTests(sink: TelemetryLogSink | null): void {
  telemetryLogger.setSinkForTests(sink);
}

export function setTelemetryLogLevelForTests(level: RelayLogLevel | null): void {
  telemetryLogger.setLevelForTests(level);
}
