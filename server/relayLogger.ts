import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, randomUUID } from "node:crypto";

export type RelayLogLevel = "debug" | "info" | "warn" | "error" | "silent";

export type RelayStoreMode = "blobs" | "memory" | "memory_fallback" | "test_override";

export interface RelayRequestLogRecord {
  timestamp: string;
  level: Exclude<RelayLogLevel, "silent">;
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
}

export interface RelayStoreFallbackLogRecord {
  timestamp: string;
  level: "warn";
  event: "relay.store_fallback";
  requestId: string | null;
  errorName: string;
  errorMessage: string;
}

export const ALLOWED_SERVER_DIAGNOSTIC_KEYS = [
  "failureStage",
  "country",
  "httpStatus",
  "transportMode",
  "errorKind",
  "errorCode",
  "action",
  "reason",
  "source",
] as const;

export type ServerDiagnosticMetadataKey = (typeof ALLOWED_SERVER_DIAGNOSTIC_KEYS)[number];
export type ServerDiagnosticMetadataValue = string | number | boolean;
export type ServerDiagnosticMetadata = Partial<
  Record<ServerDiagnosticMetadataKey, ServerDiagnosticMetadataValue>
>;

export interface RelayDiagnosticContext
  extends Partial<
    Record<ServerDiagnosticMetadataKey, ServerDiagnosticMetadataValue | null | undefined>
  > {
  level?: Exclude<RelayLogLevel, "silent">;
}

export interface RelayDiagnosticLogRecord {
  timestamp: string;
  level: Exclude<RelayLogLevel, "silent">;
  event: "relay.diagnostic";
  requestId: string | null;
  scope: string;
  errorName: string;
  errorMessage: string;
  metadata: ServerDiagnosticMetadata;
}

export type RelayLogRecord =
  RelayRequestLogRecord | RelayStoreFallbackLogRecord | RelayDiagnosticLogRecord;

export type RelayLogSink = (line: string, record: RelayLogRecord) => void;

export interface ActiveRelayRequestContext {
  requestId: string;
  casRetries: number;
  storeMode: RelayStoreMode;
  errorCode: string | null;
}

const LOG_LEVEL_WEIGHT: Record<RelayLogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

const SAFE_REQUEST_ID_REGEX = /^[A-Za-z0-9._-]{1,128}$/;
const SAFE_SCOPE_REGEX = /^[A-Za-z0-9._:-]+$/;
const ALLOWED_SERVER_DIAGNOSTIC_KEY_SET: ReadonlySet<string> = new Set(
  ALLOWED_SERVER_DIAGNOSTIC_KEYS,
);
const MAX_SAFE_ERROR_MESSAGE_LENGTH = 200;
const MAX_SAFE_METADATA_VALUE_LENGTH = 120;
const REDACTED = "[redacted]";
const URL_QUERY_OR_HASH_REGEX = /(https?:\/\/[^\s"'`<>?#]+)(?:\?[^\s"'`<>#]*)?(?:#[^\s"'`<>]*)?/gi;
const JSON_SECRET_FIELD_REGEX =
  /("(?:hostToken|clientToken|reconnectToken|relayHostToken|nickname|hostNickname|assignedNickname|playerName|roomCode)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi;
const KV_SECRET_FIELD_REGEX =
  /\b(hostToken|clientToken|reconnectToken|relayHostToken|nickname|hostNickname|assignedNickname|playerName|roomCode)\s*([=:])\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;&)\]}>"']+)/gi;

const processHashSalt = randomBytes(32).toString("hex");
const requestContextStorage = new AsyncLocalStorage<ActiveRelayRequestContext>();

let logSinkOverrideForTests: RelayLogSink | null = null;
let logLevelOverrideForTests: RelayLogLevel | null = null;

function parseLogLevel(raw: string | undefined): RelayLogLevel | null {
  if (!raw) return null;
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === "debug" ||
    normalized === "info" ||
    normalized === "warn" ||
    normalized === "error" ||
    normalized === "silent"
  ) {
    return normalized;
  }
  return null;
}

function getEffectiveLogLevel(): RelayLogLevel {
  if (logLevelOverrideForTests !== null) {
    return logLevelOverrideForTests;
  }
  const envLevel = parseLogLevel(process.env["RELAY_LOG_LEVEL"]);
  if (envLevel !== null) {
    return envLevel;
  }
  if (logSinkOverrideForTests !== null) {
    return "info";
  }
  if (process.env["VITEST"] === "true" || process.env["NODE_ENV"] === "test") {
    return "silent";
  }
  return "info";
}

function shouldEmit(level: Exclude<RelayLogLevel, "silent">): boolean {
  const threshold = getEffectiveLogLevel();
  if (threshold === "silent") return false;
  return LOG_LEVEL_WEIGHT[level] >= LOG_LEVEL_WEIGHT[threshold];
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
  const salt = typeof envSalt === "string" && envSalt.length > 0 ? envSalt : processHashSalt;
  return createHash("sha256").update(`${salt}:${namespace}:${value}`).digest("hex").slice(0, 12);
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
    .replace(URL_QUERY_OR_HASH_REGEX, "$1")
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

function emitRelayLog(record: RelayLogRecord): void {
  try {
    if (!shouldEmit(record.level)) {
      return;
    }
    const line = JSON.stringify(record);
    if (logSinkOverrideForTests !== null) {
      logSinkOverrideForTests(line, record);
      return;
    }
    if (record.level === "error") {
      console.error(line);
    } else if (record.level === "warn") {
      console.warn(line);
    } else {
      console.log(line);
    }
  } catch {
    // benign-catch: logging must never abort a relay response
  }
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
  levelOverride?: Exclude<RelayLogLevel, "silent">;
}): void {
  const elapsed = Math.max(0, performance.now() - params.startMs);
  const durationMs = Math.round(elapsed * 100) / 100;
  const level = params.levelOverride ?? mapResponseLogLevel(params.status);
  const record: RelayRequestLogRecord = {
    timestamp: new Date().toISOString(),
    level,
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
  };
  emitRelayLog(record);
}

export function logRelayStoreFallback(err: unknown): void {
  const { errorName, errorMessage } = sanitizeErrorMessage(err);
  const ctx = requestContextStorage.getStore();
  const record: RelayStoreFallbackLogRecord = {
    timestamp: new Date().toISOString(),
    level: "warn",
    event: "relay.store_fallback",
    requestId: ctx?.requestId ?? null,
    errorName,
    errorMessage,
  };
  emitRelayLog(record);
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
      event: "relay.diagnostic",
      requestId: ctx?.requestId ?? null,
      scope: safeScope,
      errorName,
      errorMessage,
      metadata,
    };
    emitRelayLog(record);
  } catch {
    // benign-catch: server diagnostic logging must never throw
  }
}

export function setRelayLogSinkForTests(sink: RelayLogSink | null): void {
  logSinkOverrideForTests = sink;
}

export function setRelayLogLevelForTests(level: RelayLogLevel | null): void {
  logLevelOverrideForTests = level;
}
