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

export type TelemetryErrorKind =
  "error" | "unhandledrejection" | "preload_error" | "mount_error" | "boot_timeout" | "diagnostic";

export type TelemetryDiagnosticLevel = "error" | "warn";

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

export type TelemetryDiagnosticMetadataKey = (typeof ALLOWED_DIAGNOSTIC_METADATA_KEYS)[number];
export type TelemetryDiagnosticMetadataValue = string | number | boolean;
export type TelemetryDiagnosticMetadata = Readonly<
  Partial<Record<TelemetryDiagnosticMetadataKey, TelemetryDiagnosticMetadataValue>>
>;

export type TelemetryAppPhase =
  | "boot"
  | "home"
  | "room:lobby"
  | "room:countdown"
  | "room:input"
  | "room:finalizing"
  | "room:results"
  | "room:podium"
  | "unknown";

export interface ValidatedTelemetryPayload {
  readonly v: 1;
  readonly kind: TelemetryErrorKind;
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
  readonly phase: TelemetryAppPhase;
  readonly release: string;
  readonly path?: string;
  readonly ts?: number;
  readonly scope?: string;
  readonly level?: TelemetryDiagnosticLevel;
  readonly metadata?: TelemetryDiagnosticMetadata;
}

export interface TelemetryRequestContext {
  readonly ip?: string;
  readonly requestId?: string;
  readonly now?: () => number;
}

export interface TelemetryLogRecord {
  readonly timestamp: string;
  readonly level: Exclude<RelayLogLevel, "silent">;
  readonly event: "telemetry.error";
  readonly requestId: string;
  readonly status: number;
  readonly ok: boolean;
  readonly errorCode: string | null;
  readonly ipHash: string | null;
  readonly kind: TelemetryErrorKind | null;
  readonly name: string | null;
  readonly message: string | null;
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

const VALID_KINDS: ReadonlySet<string> = new Set<TelemetryErrorKind>([
  "error",
  "unhandledrejection",
  "preload_error",
  "mount_error",
  "boot_timeout",
  "diagnostic",
]);

const VALID_DIAGNOSTIC_LEVELS: ReadonlySet<string> = new Set<TelemetryDiagnosticLevel>([
  "error",
  "warn",
]);

const ALLOWED_DIAGNOSTIC_METADATA_KEY_SET: ReadonlySet<string> = new Set(
  ALLOWED_DIAGNOSTIC_METADATA_KEYS,
);

const VALID_PHASES: ReadonlySet<string> = new Set<TelemetryAppPhase>([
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

const RESERVED_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_RELEASE_REGEX = /^[A-Za-z0-9._-]{1,64}$/;
const SAFE_SCOPE_REGEX = /^[A-Za-z0-9._:-]{1,80}$/;
const MAX_NAME_LENGTH = 120;
const MAX_MESSAGE_LENGTH = 1000;
const MAX_STACK_LENGTH = 4000;
const MAX_PATH_LENGTH = 200;
const MAX_METADATA_VALUE_LENGTH = 120;
const MAX_TS_MS = 86_400_000 * 7;

const REDACTED = "[redacted]";
const URL_QUERY_OR_HASH_REGEX = /(https?:\/\/[^\s"'`<>?#]+)(?:\?[^\s"'`<>#]*)?(?:#[^\s"'`<>]*)?/gi;
const RELATIVE_SENSITIVE_QUERY_REGEX =
  /([?&](?:room|roomCode|token|hostToken|clientToken|reconnectToken)=)[^\s&#"'`<>]*/gi;
const STANDALONE_QUERY_REGEX = /(\/[A-Za-z0-9._~/-]*)\?[^\s"'`<>#]+(?:#[^\s"'`<>]*)?/g;
const JSON_RECONNECT_TOKENS_MAP_REGEX = /("playerReconnectTokens"\s*:\s*)\{[^}]*\}/gi;
const JSON_SECRET_FIELD_REGEX =
  /("(?:hostToken|clientToken|reconnectToken|relayHostToken|nickname|hostNickname|assignedNickname|playerName|roomCode)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi;
const KV_SECRET_FIELD_REGEX =
  /\b(hostToken|clientToken|reconnectToken|relayHostToken|nickname|hostNickname|assignedNickname|playerName|roomCode)\s*([=:])\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;&)\]}>"']+)/gi;

const LOG_LEVEL_WEIGHT: Record<RelayLogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

const ipRateBuckets = new Map<string, number[]>();
let telemetryLogSinkOverrideForTests: TelemetryLogSink | null = null;
let telemetryLogLevelOverrideForTests: RelayLogLevel | null = null;

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === "object" && !Array.isArray(raw);
}

function hasOnlyAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): { ok: true } | { ok: false; unknownKey: string } {
  for (const key of Object.keys(obj)) {
    if (RESERVED_KEYS.has(key) || !allowed.has(key)) {
      return { ok: false, unknownKey: key };
    }
  }
  return { ok: true };
}

function normalizeClientIp(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return null;
  return trimmed;
}

function extractClientIp(req: Request, context?: TelemetryRequestContext): string {
  const fromContext = normalizeClientIp(context?.ip);
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = normalizeClientIp(forwarded.split(",")[0]);
    if (first) return first;
  }
  if (fromContext) {
    return fromContext;
  }
  return "unknown";
}

function checkRateLimit(
  clientIp: string,
  now: number,
): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
  const cutoff = now - TELEMETRY_RATE_LIMIT_WINDOW_MS;
  const existing = ipRateBuckets.get(clientIp);
  const recent = existing ? existing.filter((ts) => ts > cutoff) : [];

  if (recent.length >= TELEMETRY_RATE_LIMIT_MAX_REQUESTS) {
    ipRateBuckets.set(clientIp, recent);
    const oldest = recent[0] ?? now;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((oldest + TELEMETRY_RATE_LIMIT_WINDOW_MS - now) / 1000),
    );
    return { allowed: false, retryAfterSeconds };
  }

  recent.push(now);
  if (!ipRateBuckets.has(clientIp) && ipRateBuckets.size >= MAX_TELEMETRY_RATE_LIMIT_BUCKETS) {
    for (const [key, timestamps] of ipRateBuckets) {
      const active = timestamps.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        ipRateBuckets.delete(key);
      } else {
        ipRateBuckets.set(key, active);
      }
    }
    if (ipRateBuckets.size >= MAX_TELEMETRY_RATE_LIMIT_BUCKETS) {
      const oldestKey = ipRateBuckets.keys().next().value;
      if (oldestKey !== undefined) {
        ipRateBuckets.delete(oldestKey);
      }
    }
  }
  ipRateBuckets.set(clientIp, recent);
  return { allowed: true };
}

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

function getEffectiveTelemetryLogLevel(): RelayLogLevel {
  if (telemetryLogLevelOverrideForTests !== null) {
    return telemetryLogLevelOverrideForTests;
  }
  const envLevel =
    parseLogLevel(process.env["TELEMETRY_LOG_LEVEL"]) ??
    parseLogLevel(process.env["RELAY_LOG_LEVEL"]);
  if (envLevel !== null) {
    return envLevel;
  }
  if (telemetryLogSinkOverrideForTests !== null) {
    return "info";
  }
  if (process.env["VITEST"] === "true" || process.env["NODE_ENV"] === "test") {
    return "silent";
  }
  return "info";
}

function emitTelemetryLog(record: TelemetryLogRecord): void {
  try {
    const threshold = getEffectiveTelemetryLogLevel();
    if (threshold === "silent" || LOG_LEVEL_WEIGHT[record.level] < LOG_LEVEL_WEIGHT[threshold]) {
      return;
    }
    const line = JSON.stringify(record);
    if (telemetryLogSinkOverrideForTests !== null) {
      telemetryLogSinkOverrideForTests(line, record);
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
    // benign-catch: logging must never fail a telemetry response
  }
}

export function scrubTelemetryString(
  raw: string,
  maxLength: number,
  preserveNewlines = false,
): string {
  let text = raw;
  text = text.replace(URL_QUERY_OR_HASH_REGEX, "$1");
  text = text.replace(RELATIVE_SENSITIVE_QUERY_REGEX, `$1${REDACTED}`);
  text = text.replace(STANDALONE_QUERY_REGEX, "$1");
  text = text.replace(JSON_RECONNECT_TOKENS_MAP_REGEX, `$1"${REDACTED}"`);
  text = text.replace(JSON_SECRET_FIELD_REGEX, `$1"${REDACTED}"`);
  text = text.replace(KV_SECRET_FIELD_REGEX, `$1$2${REDACTED}`);

  if (preserveNewlines) {
    text = text
      .replace(/\r\n?/g, "\n")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: strip non-printable control characters except newline
      .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "");
  } else {
    text = text
      .replace(/[\r\n\t]+/g, " ")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: strip non-printable control characters
      .replace(/[\x00-\x1f\x7f]/g, "");
  }

  const trimmed = text.trim();
  if (trimmed.length <= maxLength) {
    return trimmed;
  }
  return `${trimmed.slice(0, Math.max(0, maxLength - 3))}...`;
}

export function scrubTelemetryPathServer(rawPath: string): string {
  const withoutHash = rawPath.split("#")[0] ?? "/";
  const withoutQuery = withoutHash.split("?")[0] ?? "/";
  const cleaned = withoutQuery
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip non-printable control characters
    .replace(/[\x00-\x1f\x7f]/g, "")
    .trim();
  if (!cleaned) return "/";
  return cleaned.slice(0, MAX_PATH_LENGTH);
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
  if (typeof kind !== "string" || !VALID_KINDS.has(kind)) {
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
  if (typeof phase !== "string" || !VALID_PHASES.has(phase)) {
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
    if (typeof rawLevel !== "string" || !VALID_DIAGNOSTIC_LEVELS.has(rawLevel)) {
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
        const scrubbed = scrubTelemetryString(val, MAX_METADATA_VALUE_LENGTH, false);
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

  const name = scrubTelemetryString(rawName, MAX_NAME_LENGTH, false);
  const message = scrubTelemetryString(rawMessage, MAX_MESSAGE_LENGTH, false);
  if (!name || !message) {
    return { ok: false, error: "INVALID_MESSAGE" };
  }

  const stack =
    typeof rawStack === "string" && rawStack.trim().length > 0
      ? scrubTelemetryString(rawStack, MAX_STACK_LENGTH, true)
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

function isAcceptableContentType(contentType: string | null): boolean {
  if (!contentType) {
    return true;
  }
  const mediaType = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  return mediaType === "application/json" || mediaType === "text/plain" || mediaType === "";
}

function buildHeaders(
  requestId: string,
  includeJsonContentType: boolean,
  extraHeaders?: Record<string, string>,
): Record<string, string> {
  return {
    ...(includeJsonContentType ? { "Content-Type": "application/json; charset=utf-8" } : {}),
    "Cache-Control": "no-store",
    "X-Request-Id": requestId,
    ...extraHeaders,
  };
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
    emitTelemetryLog({
      timestamp: new Date(now).toISOString(),
      level: params.status === 204 ? "info" : mapResponseLogLevel(params.status),
      event: "telemetry.error",
      requestId,
      status: params.status,
      ok: params.status >= 200 && params.status < 300,
      errorCode: params.errorCode ?? null,
      ipHash,
      kind: params.payload?.kind ?? null,
      name: params.payload?.name ?? null,
      message: params.payload?.message ?? null,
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
        headers: buildHeaders(requestId, false, params.extraHeaders),
      });
    }

    return new Response(JSON.stringify(params.body ?? { ok: false }), {
      status: params.status,
      headers: buildHeaders(requestId, true, params.extraHeaders),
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

  const contentLengthHeader = req.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_TELEMETRY_BODY_BYTES) {
      return logAndRespond({
        status: 413,
        body: { ok: false, error: "PAYLOAD_TOO_LARGE" },
        errorCode: "PAYLOAD_TOO_LARGE",
      });
    }
  }

  const rateCheck = checkRateLimit(clientIp, now);
  if (!rateCheck.allowed) {
    return logAndRespond({
      status: 429,
      body: { ok: false, error: "RATE_LIMITED" },
      errorCode: "RATE_LIMITED",
      extraHeaders: { "Retry-After": String(rateCheck.retryAfterSeconds) },
    });
  }

  let rawBytes: Uint8Array;
  try {
    rawBytes = new Uint8Array(await req.arrayBuffer());
  } catch {
    // benign-catch: invalid request body is recorded via logAndRespond(400)
    return logAndRespond({
      status: 400,
      body: { ok: false, error: "INVALID_BODY" },
      errorCode: "INVALID_BODY",
    });
  }

  if (rawBytes.byteLength === 0) {
    return logAndRespond({
      status: 400,
      body: { ok: false, error: "EMPTY_BODY" },
      errorCode: "EMPTY_BODY",
    });
  }

  if (rawBytes.byteLength > MAX_TELEMETRY_BODY_BYTES) {
    return logAndRespond({
      status: 413,
      body: { ok: false, error: "PAYLOAD_TOO_LARGE" },
      errorCode: "PAYLOAD_TOO_LARGE",
    });
  }

  let parsed: unknown;
  try {
    const rawText = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
    parsed = JSON.parse(rawText);
  } catch {
    // benign-catch: malformed JSON body is recorded via logAndRespond(400)
    return logAndRespond({
      status: 400,
      body: { ok: false, error: "INVALID_JSON" },
      errorCode: "INVALID_JSON",
    });
  }

  const validated = validateTelemetryPayload(parsed);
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
  ipRateBuckets.clear();
}

export function setTelemetryLogSinkForTests(sink: TelemetryLogSink | null): void {
  telemetryLogSinkOverrideForTests = sink;
}

export function setTelemetryLogLevelForTests(level: RelayLogLevel | null): void {
  telemetryLogLevelOverrideForTests = level;
}
