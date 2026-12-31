import { AsyncLocalStorage } from "node:async_hooks";
import crypto, { randomBytes, randomUUID } from "node:crypto";
import {
  JSON_SECRET_FIELD_REGEX,
  KV_SECRET_FIELD_REGEX,
  REDACTED,
  URL_QUERY_OR_HASH_REGEX,
} from "../shared/telemetry.js";
import {
  type ActiveLogLevel,
  type CloudLogSeverity,
  createStructuredLogger,
  type LogLevel,
  mapLogLevelToSeverity,
} from "./logger.js";

export type RelayLogLevel = LogLevel;

export type RelayStoreMode = "memory" | "redis" | "firestore" | "test_override";

export type RelayHandoffOutcome = "handoff" | "closed";

interface RelayRequestLogRecord {
  timestamp: string;
  level: Exclude<RelayLogLevel, "silent">;
  severity: CloudLogSeverity;
  message: string;
  event: "relay.request";
  requestId: string;
  action: string | null;
  status: number;
  ok: boolean;
  errorCode: string | null;
  durationMs: number;
  casRetries: number;
  storeMode: RelayStoreMode;
  roomHash: string | null;
  ipHash: string | null;
  hostEpoch?: number;
  handoffOutcome?: RelayHandoffOutcome;
}

const ALLOWED_SERVER_DIAGNOSTIC_KEYS = [
  "failureStage",
  "country",
  "httpStatus",
  "transportMode",
  "errorKind",
  "errorCode",
  "action",
  "reason",
  "source",
  "roomHash",
  "hostEpoch",
  "casRetries",
  "subsystem",
  "droppedCount",
  "evictedCount",
  "totalCount",
  "limit",
] as const;

type ServerDiagnosticMetadataKey = (typeof ALLOWED_SERVER_DIAGNOSTIC_KEYS)[number];
type ServerDiagnosticMetadataValue = string | number | boolean;
type ServerDiagnosticMetadata = Partial<
  Record<ServerDiagnosticMetadataKey, ServerDiagnosticMetadataValue>
>;

interface RelayDiagnosticContext
  extends Partial<
    Record<ServerDiagnosticMetadataKey, ServerDiagnosticMetadataValue | null | undefined>
  > {
  level?: Exclude<RelayLogLevel, "silent">;
}

interface RelayDiagnosticLogRecord {
  timestamp: string;
  level: Exclude<RelayLogLevel, "silent">;
  severity: CloudLogSeverity;
  message: string;
  event: "relay.diagnostic";
  requestId: string | null;
  scope: string;
  errorName: string;
  errorMessage: string;
  metadata: ServerDiagnosticMetadata;
}

export type RelayLogRecord = RelayRequestLogRecord | RelayDiagnosticLogRecord;

type RelayLogSink = (line: string, record: RelayLogRecord) => void;

export interface ActiveRelayRequestContext {
  requestId: string;
  casRetries: number;
  storeMode: RelayStoreMode;
  errorCode: string | null;
}

const SAFE_REQUEST_ID_REGEX = /^[A-Za-z0-9._-]{1,128}$/;
const SAFE_SCOPE_REGEX = /^[A-Za-z0-9._:-]+$/;
const URL_CREDENTIALS_REGEX = /([a-z][a-z0-9+.-]*:\/\/)([^@\s"'`<>]+@)/gi;
const REDIS_URL_QUERY_OR_HASH_REGEX =
  /(rediss?:\/\/[^\s"'`<>?#]+)(?:\?[^\s"'`<>#]*)?(?:#[^\s"'`<>]*)?/gi;
const ALLOWED_SERVER_DIAGNOSTIC_KEY_SET: ReadonlySet<string> = new Set(
  ALLOWED_SERVER_DIAGNOSTIC_KEYS,
);
const MAX_SAFE_ERROR_MESSAGE_LENGTH = 200;
const MAX_SAFE_METADATA_VALUE_LENGTH = 120;

const processHashSalt = randomBytes(32).toString("hex");
let warnedFallbackHashSalt = false;
const requestContextStorage = new AsyncLocalStorage<ActiveRelayRequestContext>();
const relayLogger = createStructuredLogger<RelayLogRecord>(["RELAY_LOG_LEVEL"]);

function isProductionRuntime(): boolean {
  return process.env["NODE_ENV"] === "production" || Boolean(process.env["K_SERVICE"]);
}

export function checkRelayHashSaltConfiguration(): boolean {
  const envSalt = process.env["RELAY_LOG_HASH_SALT"];
  if (typeof envSalt === "string" && envSalt.length > 0) {
    return true;
  }
  if (!warnedFallbackHashSalt && isProductionRuntime()) {
    warnedFallbackHashSalt = true;
    logRelayDiagnostic(
      "server.relay_logger.hash_salt",
      "RELAY_LOG_HASH_SALT is not configured; falling back to per-process random salt",
      {
        level: "warn",
        subsystem: "relay_logger",
        reason: "fallback_process_hash_salt",
      },
    );
  }
  return false;
}

export function resetFallbackHashSaltWarningForTests(): void {
  warnedFallbackHashSalt = false;
}

function sanitizeRequestId(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_REQUEST_ID_REGEX.test(trimmed)) return null;
  return trimmed;
}

export function resolveRequestId(
  contextRequestId?: string,
  headerRequestId?: string | null,
): string {
  return sanitizeRequestId(contextRequestId) ?? sanitizeRequestId(headerRequestId) ?? randomUUID();
}

export function runWithRelayRequestContext<T>(
  context: ActiveRelayRequestContext,
  fn: () => Promise<T>,
): Promise<T> {
  return requestContextStorage.run(context, fn);
}

export function getActiveRelayRequestContext(): ActiveRelayRequestContext | undefined {
  return requestContextStorage.getStore();
}

export function recordRelayCasRetry(): void {
  const ctx = requestContextStorage.getStore();
  if (ctx) {
    ctx.casRetries += 1;
  }
}

export function recordRelayErrorCode(errorCode: string | null): void {
  const ctx = requestContextStorage.getStore();
  if (ctx) {
    ctx.errorCode = errorCode;
  }
}

export function hashRelayIdentifier(namespace: "room" | "ip", value: string): string {
  const envSalt = process.env["RELAY_LOG_HASH_SALT"];
  const hasEnvSalt = typeof envSalt === "string" && envSalt.length > 0;
  if (!hasEnvSalt) {
    checkRelayHashSaltConfiguration();
  }
  const salt = hasEnvSalt ? envSalt : processHashSalt;
  return crypto
    .createHash("sha256")
    .update(`${salt}:${namespace}:${value}`)
    .digest("hex")
    .slice(0, 12);
}

export function mapResponseLogLevel(status: number): "info" | "warn" | "error" {
  if (status >= 500) {
    return "error";
  }
  if (status === 403 || status === 409 || status === 413 || status === 429) {
    return "warn";
  }
  return "info";
}

export function mapRelayRequestLogLevel(status: number, action: string | null): ActiveLogLevel {
  if (status >= 200 && status < 300 && (action === "client_poll" || action === "host_poll")) {
    return "debug";
  }
  return mapResponseLogLevel(status);
}

export function sanitizeErrorMessage(err: unknown): { errorName: string; errorMessage: string } {
  const errorName =
    err instanceof Error && typeof err.name === "string" && err.name.trim().length > 0
      ? err.name.trim().slice(0, 64)
      : "Error";
  const rawMessage =
    err instanceof Error && typeof err.message === "string"
      ? err.message
      : typeof err === "string"
        ? err
        : "Unknown error";
  const cleaned = rawMessage
    .replace(URL_CREDENTIALS_REGEX, `$1${REDACTED}@`)
    .replace(URL_QUERY_OR_HASH_REGEX, "$1")
    .replace(REDIS_URL_QUERY_OR_HASH_REGEX, "$1")
    .replace(JSON_SECRET_FIELD_REGEX, `$1"${REDACTED}"`)
    .replace(KV_SECRET_FIELD_REGEX, `$1$2${REDACTED}`)
    .replace(/[\r\n\t]+/g, " ")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip non-printable control bytes from log messages
    .replace(/[\x00-\x1f\x7f]/g, "")
    .trim();
  const errorMessage =
    cleaned.length > MAX_SAFE_ERROR_MESSAGE_LENGTH
      ? `${cleaned.slice(0, MAX_SAFE_ERROR_MESSAGE_LENGTH - 3)}...`
      : cleaned;
  return { errorName, errorMessage };
}

export function logRelayRequest(params: {
  requestId: string;
  action: string | null;
  status: number;
  errorCode: string | null;
  startMs: number;
  casRetries: number;
  storeMode: RelayStoreMode;
  roomCode: string | null;
  clientIp: string | null;
  hostEpoch?: number;
  handoffOutcome?: RelayHandoffOutcome;
  levelOverride?: Exclude<RelayLogLevel, "silent">;
}): void {
  const level = params.levelOverride ?? mapRelayRequestLogLevel(params.status, params.action);
  if (!relayLogger.shouldEmit(level)) {
    return;
  }
  const elapsed = Math.max(0, performance.now() - params.startMs);
  const durationMs = Math.round(elapsed * 100) / 100;
  const record: RelayRequestLogRecord = {
    timestamp: new Date().toISOString(),
    level,
    severity: mapLogLevelToSeverity(level),
    message: `relay.request ${params.action ?? "unknown"} ${params.status}${params.errorCode ? ` ${params.errorCode}` : ""}`,
    event: "relay.request",
    requestId: params.requestId,
    action: params.action,
    status: params.status,
    ok: params.status >= 200 && params.status < 300,
    errorCode: params.errorCode,
    durationMs,
    casRetries: params.casRetries,
    storeMode: params.storeMode,
    roomHash: params.roomCode ? hashRelayIdentifier("room", params.roomCode) : null,
    ipHash:
      params.clientIp && params.clientIp !== "unknown"
        ? hashRelayIdentifier("ip", params.clientIp)
        : null,
    ...(params.hostEpoch !== undefined ? { hostEpoch: params.hostEpoch } : {}),
    ...(params.handoffOutcome !== undefined ? { handoffOutcome: params.handoffOutcome } : {}),
  };
  relayLogger.emit(record);
}

export function logRelayDiagnostic(
  scope: string,
  err: unknown,
  context?: RelayDiagnosticContext,
): void {
  try {
    const { errorName, errorMessage } = sanitizeErrorMessage(err);
    const ctx = requestContextStorage.getStore();
    const trimmedScope = typeof scope === "string" ? scope.trim().slice(0, 80) : "";
    const safeScope =
      trimmedScope && SAFE_SCOPE_REGEX.test(trimmedScope)
        ? trimmedScope
        : trimmedScope.replace(/[^A-Za-z0-9._:-]/g, "_") || "unknown";

    const metadata: ServerDiagnosticMetadata = {};
    if (context && typeof context === "object") {
      for (const key of Object.keys(context)) {
        if (!ALLOWED_SERVER_DIAGNOSTIC_KEY_SET.has(key)) continue;
        const typedKey = key as ServerDiagnosticMetadataKey;
        const value = context[typedKey];
        if (value === null || value === undefined) continue;
        if (typeof value === "boolean") {
          metadata[typedKey] = value;
        } else if (typeof value === "number" && Number.isFinite(value)) {
          metadata[typedKey] = value;
        } else if (typeof value === "string") {
          const scrubbed = sanitizeErrorMessage(value).errorMessage.slice(
            0,
            MAX_SAFE_METADATA_VALUE_LENGTH,
          );
          if (scrubbed.length > 0) {
            metadata[typedKey] = scrubbed;
          }
        }
      }
    }

    const level: Exclude<RelayLogLevel, "silent"> =
      context?.level === "debug" ||
      context?.level === "info" ||
      context?.level === "warn" ||
      context?.level === "error"
        ? context.level
        : "warn";

    const record: RelayDiagnosticLogRecord = {
      timestamp: new Date().toISOString(),
      level,
      severity: mapLogLevelToSeverity(level),
      message: `relay.diagnostic ${safeScope} ${errorName}${errorMessage ? `: ${errorMessage}` : ""}`,
      event: "relay.diagnostic",
      requestId: ctx?.requestId ?? null,
      scope: safeScope,
      errorName,
      errorMessage,
      metadata,
    };
    relayLogger.emit(record);
  } catch {
    // benign-catch: server diagnostic logging must never throw
  }
}

export function setRelayLogSinkForTests(sink: RelayLogSink | null): void {
  relayLogger.setSinkForTests(sink);
}

export function setRelayLogLevelForTests(level: RelayLogLevel | null): void {
  relayLogger.setLevelForTests(level);
}
