import {
  buildIngestHeaders,
  createSlidingWindowRateLimiter,
  hasOnlyAllowedKeys,
  isContentLengthExceeding,
  isPlainObject,
  normalizeClientIp,
  RESERVED_KEYS,
  readAndParseJsonBody,
} from "./ingestHelpers.js";
import { createStructuredLogger } from "./logger.js";
import {
  hashRelayIdentifier,
  mapResponseLogLevel,
  type RelayLogLevel,
  resolveRequestId,
} from "./relayLogger.js";

export const MAX_RUM_BODY_BYTES = 16 * 1024; // 16 KiB
export const MAX_RUM_EVENTS_PER_BATCH = 50;
export const RUM_RATE_LIMIT_WINDOW_MS = 60_000; // 1 minute
export const RUM_RATE_LIMIT_MAX_REQUESTS = 30;
const MAX_RUM_RATE_LIMIT_BUCKETS = 2_000;

export type RumScreenPhase =
  | "home"
  | "room:lobby"
  | "room:countdown"
  | "room:input"
  | "room:finalizing"
  | "room:results"
  | "room:podium";

export type RumDeviceClass = "mobile" | "tablet" | "desktop";
export type RumConnectionType = "slow-2g" | "2g" | "3g" | "4g" | "unknown";
export type RumVitalName = "LCP" | "INP" | "CLS" | "FCP" | "TTFB";
export type RumVitalRating = "good" | "needs-improvement" | "poor";
export type RumNavigationType =
  "navigate" | "reload" | "back-forward" | "back-forward-cache" | "prerender" | "restore";

export interface ValidatedRumVitalEvent {
  readonly kind: "vital";
  readonly name: RumVitalName;
  readonly value: number;
  readonly rating: RumVitalRating;
  readonly delta?: number;
  readonly navigationType?: RumNavigationType;
  readonly phase: RumScreenPhase;
  readonly ts?: number;
}

export interface ValidatedRumChunkEvent {
  readonly kind: "chunk";
  readonly chunk: string;
  readonly durationMs: number;
  readonly outcome: "ok" | "error";
  readonly phase: RumScreenPhase;
  readonly ts?: number;
}

export interface ValidatedRumShardEvent {
  readonly kind: "shard";
  readonly country: "IL" | "US";
  readonly durationMs: number;
  readonly outcome: "ok" | "http_error" | "network_error";
  readonly httpStatus?: number;
  readonly phase: RumScreenPhase;
  readonly ts?: number;
}

export type ValidatedRumEvent =
  ValidatedRumVitalEvent | ValidatedRumChunkEvent | ValidatedRumShardEvent;

export interface ValidatedRumPayload {
  readonly v: 1;
  readonly sessionId: string;
  readonly deviceClass: RumDeviceClass;
  readonly connectionType: RumConnectionType;
  readonly events: readonly ValidatedRumEvent[];
}

export interface RumRequestContext {
  readonly ip?: string;
  readonly requestId?: string;
  readonly now?: () => number;
  readonly trustedProxyHops?: number;
}

export interface RumIngestLogRecord {
  readonly timestamp: string;
  readonly level: Exclude<RelayLogLevel, "silent">;
  readonly event: "rum.ingest";
  readonly requestId: string;
  readonly status: number;
  readonly ok: boolean;
  readonly errorCode: string | null;
  readonly ipHash: string | null;
  readonly sessionId: string | null;
  readonly deviceClass: RumDeviceClass | null;
  readonly connectionType: RumConnectionType | null;
  readonly acceptedCount: number;
  readonly events?: readonly ValidatedRumEvent[];
}

export type RumLogSink = (line: string, record: RumIngestLogRecord) => void;

const ALLOWED_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  "v",
  "sessionId",
  "deviceClass",
  "connectionType",
  "events",
]);

const ALLOWED_VITAL_KEYS: ReadonlySet<string> = new Set([
  "kind",
  "name",
  "value",
  "rating",
  "delta",
  "navigationType",
  "phase",
  "ts",
]);

const ALLOWED_CHUNK_KEYS: ReadonlySet<string> = new Set([
  "kind",
  "chunk",
  "durationMs",
  "outcome",
  "phase",
  "ts",
]);

const ALLOWED_SHARD_KEYS: ReadonlySet<string> = new Set([
  "kind",
  "country",
  "durationMs",
  "outcome",
  "httpStatus",
  "phase",
  "ts",
]);

const VALID_SCREEN_PHASES: ReadonlySet<string> = new Set<RumScreenPhase>([
  "home",
  "room:lobby",
  "room:countdown",
  "room:input",
  "room:finalizing",
  "room:results",
  "room:podium",
]);

const VALID_DEVICE_CLASSES: ReadonlySet<string> = new Set<RumDeviceClass>([
  "mobile",
  "tablet",
  "desktop",
]);

const VALID_CONNECTION_TYPES: ReadonlySet<string> = new Set<RumConnectionType>([
  "slow-2g",
  "2g",
  "3g",
  "4g",
  "unknown",
]);

const VALID_VITAL_NAMES: ReadonlySet<string> = new Set<RumVitalName>([
  "LCP",
  "INP",
  "CLS",
  "FCP",
  "TTFB",
]);

const VALID_VITAL_RATINGS: ReadonlySet<string> = new Set<RumVitalRating>([
  "good",
  "needs-improvement",
  "poor",
]);

const VALID_NAVIGATION_TYPES: ReadonlySet<string> = new Set<RumNavigationType>([
  "navigate",
  "reload",
  "back-forward",
  "back-forward-cache",
  "prerender",
  "restore",
]);

const SAFE_SESSION_ID_REGEX = /^[A-Za-z0-9_-]{8,64}$/;
const SAFE_CHUNK_NAME_REGEX = /^[A-Za-z0-9_-]{1,48}$/;
const MAX_DURATION_MS = 300_000;
const MAX_VITAL_MS = 600_000;
const MAX_CLS_VALUE = 100;
const MAX_TS_MS = 86_400_000; // 24 hours relative page session time

const rumRateLimiter = createSlidingWindowRateLimiter({
  windowMs: RUM_RATE_LIMIT_WINDOW_MS,
  maxRequests: RUM_RATE_LIMIT_MAX_REQUESTS,
  maxBuckets: MAX_RUM_RATE_LIMIT_BUCKETS,
});
const rumLogger = createStructuredLogger<RumIngestLogRecord>(["RUM_LOG_LEVEL", "RELAY_LOG_LEVEL"]);

function parseTrustedProxyHops(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return null;
  return parsed;
}

function resolveTrustedProxyHops(context?: RumRequestContext): number {
  if (
    typeof context?.trustedProxyHops === "number" &&
    Number.isSafeInteger(context.trustedProxyHops) &&
    context.trustedProxyHops >= 0
  ) {
    return context.trustedProxyHops;
  }
  const envHops = parseTrustedProxyHops(process.env["TRUSTED_PROXY_HOPS"]);
  if (envHops !== null) {
    return envHops;
  }
  const kService = process.env["K_SERVICE"]?.trim();
  return kService ? 1 : 0;
}

function extractClientIp(req: Request, context?: RumRequestContext): string {
  const fromContext = normalizeClientIp(context?.ip);
  const trustedProxyHops = resolveTrustedProxyHops(context);
  if (trustedProxyHops > 0) {
    const forwarded = req.headers.get("x-forwarded-for");
    if (forwarded) {
      const entries = forwarded
        .split(",")
        .map((segment) => normalizeClientIp(segment))
        .filter((entry): entry is string => entry !== null);
      const targetIndex = entries.length - trustedProxyHops;
      if (targetIndex >= 0) {
        const fromForwarded = entries[targetIndex];
        if (fromForwarded) {
          return fromForwarded;
        }
      }
    }
  }
  if (fromContext) {
    return fromContext;
  }
  return "unknown";
}

function validateOptionalTs(raw: unknown): { ok: true; value?: number } | { ok: false } {
  if (raw === undefined) return { ok: true };
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > MAX_TS_MS) {
    return { ok: false };
  }
  return { ok: true, value: Math.round(raw) };
}

function validateEvent(
  raw: unknown,
): { ok: true; event: ValidatedRumEvent } | { ok: false; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "INVALID_EVENT" };
  }
  const kind = raw["kind"];
  const phase = raw["phase"];
  if (typeof phase !== "string" || !VALID_SCREEN_PHASES.has(phase)) {
    return { ok: false, error: "INVALID_PHASE" };
  }
  const tsCheck = validateOptionalTs(raw["ts"]);
  if (!tsCheck.ok) {
    return { ok: false, error: "INVALID_TIMESTAMP" };
  }

  if (kind === "vital") {
    const keyCheck = hasOnlyAllowedKeys(raw, ALLOWED_VITAL_KEYS);
    if (!keyCheck.ok) {
      return { ok: false, error: "UNKNOWN_FIELD" };
    }
    const name = raw["name"];
    const value = raw["value"];
    const rating = raw["rating"];
    if (typeof name !== "string" || !VALID_VITAL_NAMES.has(name)) {
      return { ok: false, error: "INVALID_VITAL_NAME" };
    }
    const maxVal = name === "CLS" ? MAX_CLS_VALUE : MAX_VITAL_MS;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > maxVal) {
      return { ok: false, error: "INVALID_VITAL_VALUE" };
    }
    if (typeof rating !== "string" || !VALID_VITAL_RATINGS.has(rating)) {
      return { ok: false, error: "INVALID_VITAL_RATING" };
    }
    const delta = raw["delta"];
    if (
      delta !== undefined &&
      (typeof delta !== "number" || !Number.isFinite(delta) || delta < 0 || delta > maxVal)
    ) {
      return { ok: false, error: "INVALID_VITAL_DELTA" };
    }
    const navigationType = raw["navigationType"];
    if (
      navigationType !== undefined &&
      (typeof navigationType !== "string" || !VALID_NAVIGATION_TYPES.has(navigationType))
    ) {
      return { ok: false, error: "INVALID_NAVIGATION_TYPE" };
    }
    return {
      ok: true,
      event: {
        kind: "vital",
        name: name as RumVitalName,
        value,
        rating: rating as RumVitalRating,
        ...(delta !== undefined ? { delta } : {}),
        ...(navigationType !== undefined
          ? { navigationType: navigationType as RumNavigationType }
          : {}),
        phase: phase as RumScreenPhase,
        ...(tsCheck.value !== undefined ? { ts: tsCheck.value } : {}),
      },
    };
  }

  if (kind === "chunk") {
    const keyCheck = hasOnlyAllowedKeys(raw, ALLOWED_CHUNK_KEYS);
    if (!keyCheck.ok) {
      return { ok: false, error: "UNKNOWN_FIELD" };
    }
    const chunk = raw["chunk"];
    const durationMs = raw["durationMs"];
    const outcome = raw["outcome"];
    if (
      typeof chunk !== "string" ||
      !SAFE_CHUNK_NAME_REGEX.test(chunk) ||
      RESERVED_KEYS.has(chunk)
    ) {
      return { ok: false, error: "INVALID_CHUNK_NAME" };
    }
    if (
      typeof durationMs !== "number" ||
      !Number.isFinite(durationMs) ||
      durationMs < 0 ||
      durationMs > MAX_DURATION_MS
    ) {
      return { ok: false, error: "INVALID_DURATION" };
    }
    if (outcome !== "ok" && outcome !== "error") {
      return { ok: false, error: "INVALID_OUTCOME" };
    }
    return {
      ok: true,
      event: {
        kind: "chunk",
        chunk,
        durationMs,
        outcome,
        phase: phase as RumScreenPhase,
        ...(tsCheck.value !== undefined ? { ts: tsCheck.value } : {}),
      },
    };
  }

  if (kind === "shard") {
    const keyCheck = hasOnlyAllowedKeys(raw, ALLOWED_SHARD_KEYS);
    if (!keyCheck.ok) {
      return { ok: false, error: "UNKNOWN_FIELD" };
    }
    const country = raw["country"];
    const durationMs = raw["durationMs"];
    const outcome = raw["outcome"];
    const httpStatus = raw["httpStatus"];
    if (country !== "IL" && country !== "US") {
      return { ok: false, error: "INVALID_COUNTRY" };
    }
    if (
      typeof durationMs !== "number" ||
      !Number.isFinite(durationMs) ||
      durationMs < 0 ||
      durationMs > MAX_DURATION_MS
    ) {
      return { ok: false, error: "INVALID_DURATION" };
    }
    if (outcome !== "ok" && outcome !== "http_error" && outcome !== "network_error") {
      return { ok: false, error: "INVALID_OUTCOME" };
    }
    if (
      httpStatus !== undefined &&
      (typeof httpStatus !== "number" ||
        !Number.isInteger(httpStatus) ||
        (httpStatus !== 0 && (httpStatus < 100 || httpStatus > 599)))
    ) {
      return { ok: false, error: "INVALID_HTTP_STATUS" };
    }
    return {
      ok: true,
      event: {
        kind: "shard",
        country,
        durationMs,
        outcome,
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        phase: phase as RumScreenPhase,
        ...(tsCheck.value !== undefined ? { ts: tsCheck.value } : {}),
      },
    };
  }

  return { ok: false, error: "INVALID_EVENT_KIND" };
}

export function validateRumPayload(
  raw: unknown,
): { ok: true; payload: ValidatedRumPayload } | { ok: false; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "INVALID_PAYLOAD" };
  }
  const topKeyCheck = hasOnlyAllowedKeys(raw, ALLOWED_TOP_LEVEL_KEYS);
  if (!topKeyCheck.ok) {
    return { ok: false, error: "UNKNOWN_FIELD" };
  }
  if (raw["v"] !== 1) {
    return { ok: false, error: "UNSUPPORTED_VERSION" };
  }
  const sessionId = raw["sessionId"];
  if (
    typeof sessionId !== "string" ||
    !SAFE_SESSION_ID_REGEX.test(sessionId) ||
    RESERVED_KEYS.has(sessionId)
  ) {
    return { ok: false, error: "INVALID_SESSION_ID" };
  }
  const deviceClass = raw["deviceClass"];
  if (typeof deviceClass !== "string" || !VALID_DEVICE_CLASSES.has(deviceClass)) {
    return { ok: false, error: "INVALID_DEVICE_CLASS" };
  }
  const connectionType = raw["connectionType"];
  if (typeof connectionType !== "string" || !VALID_CONNECTION_TYPES.has(connectionType)) {
    return { ok: false, error: "INVALID_CONNECTION_TYPE" };
  }
  const rawEvents = raw["events"];
  if (!Array.isArray(rawEvents) || rawEvents.length === 0) {
    return { ok: false, error: "EMPTY_EVENTS" };
  }
  if (rawEvents.length > MAX_RUM_EVENTS_PER_BATCH) {
    return { ok: false, error: "TOO_MANY_EVENTS" };
  }

  const events: ValidatedRumEvent[] = [];
  for (const item of rawEvents) {
    const validated = validateEvent(item);
    if (!validated.ok) {
      return validated;
    }
    events.push(validated.event);
  }

  return {
    ok: true,
    payload: {
      v: 1,
      sessionId,
      deviceClass: deviceClass as RumDeviceClass,
      connectionType: connectionType as RumConnectionType,
      events,
    },
  };
}

export default async function handleRumRequest(
  req: Request,
  context?: RumRequestContext,
): Promise<Response> {
  const requestId = resolveRequestId(context?.requestId, req.headers.get("x-request-id"));
  const now = context?.now ? context.now() : Date.now();
  const clientIp = extractClientIp(req, context);
  const ipHash = clientIp !== "unknown" ? hashRelayIdentifier("ip", clientIp) : null;

  const logAndRespond = (params: {
    status: number;
    body: Record<string, unknown>;
    errorCode?: string | null;
    payload?: ValidatedRumPayload;
    extraHeaders?: Record<string, string>;
  }): Response => {
    rumLogger.emit({
      timestamp: new Date(now).toISOString(),
      level: mapResponseLogLevel(params.status),
      event: "rum.ingest",
      requestId,
      status: params.status,
      ok: params.status >= 200 && params.status < 300,
      errorCode: params.errorCode ?? null,
      ipHash,
      sessionId: params.payload?.sessionId ?? null,
      deviceClass: params.payload?.deviceClass ?? null,
      connectionType: params.payload?.connectionType ?? null,
      acceptedCount: params.payload?.events.length ?? 0,
      ...(params.payload ? { events: params.payload.events } : {}),
    });

    return new Response(JSON.stringify(params.body), {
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

  if (isContentLengthExceeding(req, MAX_RUM_BODY_BYTES)) {
    return logAndRespond({
      status: 413,
      body: { ok: false, error: "PAYLOAD_TOO_LARGE" },
      errorCode: "PAYLOAD_TOO_LARGE",
    });
  }

  const rateCheck = rumRateLimiter.check(clientIp, now);
  if (!rateCheck.allowed) {
    return logAndRespond({
      status: 429,
      body: { ok: false, error: "RATE_LIMITED" },
      errorCode: "RATE_LIMITED",
      extraHeaders: { "Retry-After": String(rateCheck.retryAfterSeconds) },
    });
  }

  const bodyResult = await readAndParseJsonBody(req, MAX_RUM_BODY_BYTES);
  if (!bodyResult.ok) {
    return logAndRespond({
      status: bodyResult.status,
      body: { ok: false, error: bodyResult.error },
      errorCode: bodyResult.error,
    });
  }

  const validated = validateRumPayload(bodyResult.data);
  if (!validated.ok) {
    return logAndRespond({
      status: 400,
      body: { ok: false, error: validated.error },
      errorCode: validated.error,
    });
  }

  return logAndRespond({
    status: 202,
    body: { ok: true, accepted: validated.payload.events.length },
    payload: validated.payload,
  });
}

export function resetRumRateLimitForTests(): void {
  rumRateLimiter.reset();
}

export function setRumLogSinkForTests(sink: RumLogSink | null): void {
  rumLogger.setSinkForTests(sink);
}

export function setRumLogLevelForTests(level: RelayLogLevel | null): void {
  rumLogger.setLevelForTests(level);
}
