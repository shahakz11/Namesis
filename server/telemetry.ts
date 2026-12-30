import {
  ALLOWED_DIAGNOSTIC_METADATA_KEY_SET,
  ALLOWED_DIAGNOSTIC_METADATA_KEYS,
  MAX_TELEMETRY_MESSAGE_LENGTH,
  MAX_TELEMETRY_METADATA_VALUE_LENGTH,
  MAX_TELEMETRY_NAME_LENGTH,
  MAX_TELEMETRY_STACK_LENGTH,
  SAFE_RELEASE_REGEX,
  SAFE_SCOPE_REGEX,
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
import { extractClientIp } from "./clientIp.js";
import {
  buildIngestHeaders,
  createSlidingWindowRateLimiter,
  hasOnlyAllowedKeys,
  isContentLengthExceeding,
  isPlainObject,
  RESERVED_KEYS,
  readAndParseJsonBody,
} from "./ingestHelpers.js";
import { type CloudLogSeverity, createStructuredLogger, mapLogLevelToSeverity } from "./logger.js";
import {
  hashRelayIdentifier,
  mapResponseLogLevel,
  type RelayLogLevel,
  resolveRequestId,
} from "./relayLogger.js";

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

export function mapTelemetryCrashLogLevel(kind: TelemetryErrorKind): "warn" | "error" {
  if (kind === "mount_error" || kind === "boot_timeout") {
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
  const requestId = resolveRequestId(context?.requestId, req.headers.get("x-request-id"));
  const now = context?.now ? context.now() : Date.now();
  const clientIp = extractClientIp(req, context);
  const ipHash = clientIp !== "unknown" ? hashRelayIdentifier("ip", clientIp) : null;

  const logAndRespond = (params: {
    status: number;
    body?: Record<string, unknown>;
    errorCode?: string | null;
    payload?: ValidatedTelemetryPayload;
    extraHeaders?: Record<string, string>;
  }): Response => {
    const level =
      params.status === 204 && params.payload
        ? mapTelemetryCrashLogLevel(params.payload.kind)
        : mapResponseLogLevel(params.status);
    const message =
      params.payload?.message ??
      `telemetry.error ${params.status}${params.errorCode ? ` ${params.errorCode}` : ""}`;
    telemetryLogger.emit({
      timestamp: new Date(now).toISOString(),
      level,
      severity: mapLogLevelToSeverity(level),
      event: "telemetry.error",
      requestId,
      status: params.status,
      ok: params.status >= 200 && params.status < 300,
      errorCode: params.errorCode ?? null,
      ipHash,
      kind: params.payload?.kind ?? null,
      name: params.payload?.name ?? null,
      message,
      ...(params.payload?.stack ? { stack: params.payload.stack } : {}),
      phase: params.payload?.phase ?? null,
      release: params.payload?.release ?? null,
      ...(params.payload?.path ? { path: params.payload.path } : {}),
      ...(params.payload?.ts !== undefined ? { ts: params.payload.ts } : {}),
      ...(params.payload?.scope !== undefined ? { scope: params.payload.scope } : {}),
      ...(params.payload?.level !== undefined ? { diagnosticLevel: params.payload.level } : {}),
      ...(params.payload?.metadata !== undefined ? { metadata: params.payload.metadata } : {}),
    });

    if (params.status === 204) {
      return new Response(null, {
        status: 204,
        headers: buildIngestHeaders(requestId, false, params.extraHeaders),
      });
    }

    return new Response(JSON.stringify(params.body ?? { ok: false }), {
      status: params.status,
      headers: buildIngestHeaders(requestId, true, params.extraHeaders),
    });
  };

  if (req.method.toUpperCase() !== "POST") {
    return logAndRespond({
      status: 405,
      body: { ok: false, error: "METHOD_NOT_ALLOWED" },
      errorCode: "METHOD_NOT_ALLOWED",
      extraHeaders: { Allow: "POST" },
    });
  }

  if (!isAcceptableContentType(req.headers.get("content-type"))) {
    return logAndRespond({
      status: 400,
      body: { ok: false, error: "UNSUPPORTED_CONTENT_TYPE" },
      errorCode: "UNSUPPORTED_CONTENT_TYPE",
    });
  }

  if (isContentLengthExceeding(req, MAX_TELEMETRY_BODY_BYTES)) {
    return logAndRespond({
      status: 413,
      body: { ok: false, error: "PAYLOAD_TOO_LARGE" },
      errorCode: "PAYLOAD_TOO_LARGE",
    });
  }

  const rateCheck = telemetryRateLimiter.check(clientIp, now);
  if (!rateCheck.allowed) {
    return logAndRespond({
      status: 429,
      body: { ok: false, error: "RATE_LIMITED" },
      errorCode: "RATE_LIMITED",
      extraHeaders: { "Retry-After": String(rateCheck.retryAfterSeconds) },
    });
  }

  const bodyResult = await readAndParseJsonBody(req, MAX_TELEMETRY_BODY_BYTES);
  if (!bodyResult.ok) {
    return logAndRespond({
      status: bodyResult.status,
      body: { ok: false, error: bodyResult.error },
      errorCode: bodyResult.error,
    });
  }

  const validated = validateTelemetryPayload(bodyResult.data);
  if (!validated.ok) {
    return logAndRespond({
      status: 400,
      body: { ok: false, error: validated.error },
      errorCode: validated.error,
    });
  }

  return logAndRespond({
    status: 204,
    payload: validated.payload,
  });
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
