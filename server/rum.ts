import {
  MAX_RUM_TS_MS,
  type RumBatchPayloadBase,
  type RumConnectionType,
  type RumCountryCode,
  type RumDeviceClass,
  type RumEventPayload,
  type RumNavigationType,
  type RumScreenPhase,
  type RumTransportMode,
  type RumTransportRole,
  type RumTransportRttMetric,
  type RumVitalName,
  type RumVitalRating,
  SAFE_CHUNK_NAME_REGEX,
  SAFE_SESSION_ID_REGEX,
  VALID_CONNECTION_TYPES,
  VALID_DEVICE_CLASSES,
  VALID_NAVIGATION_TYPES,
  VALID_SCREEN_PHASES,
  VALID_TRANSPORT_MODES,
  VALID_TRANSPORT_ROLES,
  VALID_TRANSPORT_RTT_METRICS,
  VALID_VITAL_NAMES,
  VALID_VITAL_RATINGS,
} from "../shared/rum.js";
import { SAFE_RELEASE_REGEX } from "../shared/telemetry.js";
import {
  createSlidingWindowRateLimiter,
  hasOnlyAllowedKeys,
  isPlainObject,
  RESERVED_KEYS,
  runJsonIngestPipeline,
} from "./ingestHelpers.js";
import { type CloudLogSeverity, createStructuredLogger, mapLogLevelToSeverity } from "./logger.js";
import { mapResponseLogLevel, type RelayLogLevel } from "./relayLogger.js";

export const MAX_RUM_BODY_BYTES = 16 * 1024; // 16 KiB
export const MAX_RUM_EVENTS_PER_BATCH = 50;
export const RUM_RATE_LIMIT_WINDOW_MS = 60_000; // 1 minute
export const RUM_RATE_LIMIT_MAX_REQUESTS = 30;
const MAX_RUM_RATE_LIMIT_BUCKETS = 2_000;

export type {
  RumBatchPayloadBase as ValidatedRumPayload,
  RumConnectionType,
  RumDeviceClass,
  RumEventPayload as ValidatedRumEvent,
  RumNavigationType,
  RumScreenPhase,
  RumTransportMode,
  RumTransportRole,
  RumTransportRttMetric,
  RumVitalName,
  RumVitalRating,
};

type ValidatedRumEvent = RumEventPayload;
type ValidatedRumPayload = RumBatchPayloadBase<ValidatedRumEvent>;

export interface RumRequestContext {
  readonly ip?: string;
  readonly requestId?: string;
  readonly now?: () => number;
  readonly trustedProxyHops?: number;
}

export interface RumIngestLogRecord {
  readonly timestamp: string;
  readonly level: Exclude<RelayLogLevel, "silent">;
  readonly severity: CloudLogSeverity;
  readonly message: string;
  readonly event: "rum.ingest";
  readonly requestId: string;
  readonly status: number;
  readonly ok: boolean;
  readonly errorCode: string | null;
  readonly ipHash: string | null;
  readonly sessionId: string | null;
  readonly release: string | null;
  readonly deviceClass: RumDeviceClass | null;
  readonly connectionType: RumConnectionType | null;
  readonly acceptedCount: number;
}

interface RumEventLogRecordBase {
  readonly timestamp: string;
  readonly level: Exclude<RelayLogLevel, "silent">;
  readonly severity: CloudLogSeverity;
  readonly message: string;
  readonly event: "rum.event";
  readonly requestId: string;
  readonly ipHash: string | null;
  readonly sessionId: string;
  readonly release: string | null;
  readonly deviceClass: RumDeviceClass;
  readonly connectionType: RumConnectionType;
  readonly phase: RumScreenPhase;
  readonly ts?: number;
}

export type RumEventLogRecord =
  | (RumEventLogRecordBase & {
      readonly kind: "vital";
      readonly name: RumVitalName;
      readonly value: number;
      readonly rating: RumVitalRating;
      readonly delta?: number;
      readonly navigationType?: RumNavigationType;
    })
  | (RumEventLogRecordBase & {
      readonly kind: "chunk";
      readonly chunk: string;
      readonly durationMs: number;
      readonly outcome: "ok" | "error";
    })
  | (RumEventLogRecordBase & {
      readonly kind: "shard";
      readonly country: RumCountryCode;
      readonly durationMs: number;
      readonly outcome: "ok" | "http_error" | "network_error";
      readonly httpStatus?: number;
    })
  | (RumEventLogRecordBase & {
      readonly kind: "transport_rtt";
      readonly role: RumTransportRole;
      readonly mode: RumTransportMode;
      readonly metric: RumTransportRttMetric;
      readonly count: number;
      readonly minMs: number;
      readonly maxMs: number;
      readonly avgMs: number;
      readonly p95Ms: number;
    });

export type RumLogRecord = RumIngestLogRecord | RumEventLogRecord;

export type RumLogSink = (line: string, record: RumLogRecord) => void;

const ALLOWED_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  "v",
  "sessionId",
  "release",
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

const ALLOWED_TRANSPORT_RTT_KEYS: ReadonlySet<string> = new Set([
  "kind",
  "role",
  "mode",
  "metric",
  "count",
  "minMs",
  "maxMs",
  "avgMs",
  "p95Ms",
  "phase",
  "ts",
]);

const MAX_TRANSPORT_RTT_COUNT = 10_000;

const MAX_DURATION_MS = 300_000;
const MAX_VITAL_MS = 600_000;
const MAX_CLS_VALUE = 100;
const MAX_TS_MS = MAX_RUM_TS_MS;

const rumRateLimiter = createSlidingWindowRateLimiter({
  windowMs: RUM_RATE_LIMIT_WINDOW_MS,
  maxRequests: RUM_RATE_LIMIT_MAX_REQUESTS,
  maxBuckets: MAX_RUM_RATE_LIMIT_BUCKETS,
  subsystem: "rum_rate_limit",
});
const rumLogger = createStructuredLogger<RumLogRecord>(["RUM_LOG_LEVEL", "RELAY_LOG_LEVEL"]);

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

function validateOptionalTs(raw: unknown): { ok: true; value?: number } | { ok: false } {
  if (raw === undefined) return { ok: true };
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    return { ok: false };
  }
  return { ok: true, value: Math.min(Math.round(raw), MAX_TS_MS) };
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

  if (kind === "transport_rtt") {
    const keyCheck = hasOnlyAllowedKeys(raw, ALLOWED_TRANSPORT_RTT_KEYS);
    if (!keyCheck.ok) {
      return { ok: false, error: "UNKNOWN_FIELD" };
    }
    const role = raw["role"];
    const mode = raw["mode"];
    const metric = raw["metric"];
    const count = raw["count"];
    const minMs = raw["minMs"];
    const maxMs = raw["maxMs"];
    const avgMs = raw["avgMs"];
    const p95Ms = raw["p95Ms"];
    if (typeof role !== "string" || !VALID_TRANSPORT_ROLES.has(role)) {
      return { ok: false, error: "INVALID_TRANSPORT_ROLE" };
    }
    if (typeof mode !== "string" || !VALID_TRANSPORT_MODES.has(mode)) {
      return { ok: false, error: "INVALID_TRANSPORT_MODE" };
    }
    if (typeof metric !== "string" || !VALID_TRANSPORT_RTT_METRICS.has(metric)) {
      return { ok: false, error: "INVALID_TRANSPORT_METRIC" };
    }
    if (
      typeof count !== "number" ||
      !Number.isInteger(count) ||
      count < 1 ||
      count > MAX_TRANSPORT_RTT_COUNT
    ) {
      return { ok: false, error: "INVALID_COUNT" };
    }
    const isValidRtt = (value: unknown): value is number =>
      typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_DURATION_MS;
    if (
      !isValidRtt(minMs) ||
      !isValidRtt(maxMs) ||
      !isValidRtt(avgMs) ||
      !isValidRtt(p95Ms) ||
      maxMs < minMs
    ) {
      return { ok: false, error: "INVALID_DURATION" };
    }
    return {
      ok: true,
      event: {
        kind: "transport_rtt",
        role: role as RumTransportRole,
        mode: mode as RumTransportMode,
        metric: metric as RumTransportRttMetric,
        count,
        minMs,
        maxMs,
        avgMs,
        p95Ms,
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
  const rawRelease = raw["release"];
  let release: string | undefined;
  if (rawRelease !== undefined) {
    if (typeof rawRelease !== "string") {
      return { ok: false, error: "INVALID_RELEASE" };
    }
    const trimmedRelease = rawRelease.trim();
    if (!SAFE_RELEASE_REGEX.test(trimmedRelease) || RESERVED_KEYS.has(trimmedRelease)) {
      return { ok: false, error: "INVALID_RELEASE" };
    }
    release = trimmedRelease;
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
      ...(release !== undefined ? { release } : {}),
      deviceClass: deviceClass as RumDeviceClass,
      connectionType: connectionType as RumConnectionType,
      events,
    },
  };
}

function buildEventLogMessage(ev: ValidatedRumEvent): string {
  switch (ev.kind) {
    case "vital":
      return `rum.event vital ${ev.name}=${ev.value}`;
    case "chunk":
      return `rum.event chunk ${ev.chunk} ${ev.outcome} ${ev.durationMs}ms`;
    case "shard":
      return `rum.event shard ${ev.country} ${ev.outcome} ${ev.durationMs}ms`;
    case "transport_rtt":
      return `rum.event transport_rtt ${ev.mode}/${ev.metric} avg=${ev.avgMs}ms p95=${ev.p95Ms}ms`;
  }
}

function buildEventLogRecords(params: {
  timestamp: string;
  level: Exclude<RelayLogLevel, "silent">;
  severity: CloudLogSeverity;
  requestId: string;
  ipHash: string | null;
  payload: ValidatedRumPayload;
}): RumEventLogRecord[] {
  const { timestamp, level, severity, requestId, ipHash, payload } = params;
  const release = payload.release ?? null;
  return payload.events.map((ev): RumEventLogRecord => {
    const base: RumEventLogRecordBase = {
      timestamp,
      level,
      severity,
      message: buildEventLogMessage(ev),
      event: "rum.event",
      requestId,
      ipHash,
      sessionId: payload.sessionId,
      release,
      deviceClass: payload.deviceClass,
      connectionType: payload.connectionType,
      phase: ev.phase,
      ...(ev.ts !== undefined ? { ts: ev.ts } : {}),
    };
    if (ev.kind === "vital") {
      return {
        ...base,
        kind: "vital",
        name: ev.name,
        value: ev.value,
        rating: ev.rating,
        ...(ev.delta !== undefined ? { delta: ev.delta } : {}),
        ...(ev.navigationType !== undefined ? { navigationType: ev.navigationType } : {}),
      };
    }
    if (ev.kind === "chunk") {
      return {
        ...base,
        kind: "chunk",
        chunk: ev.chunk,
        durationMs: ev.durationMs,
        outcome: ev.outcome,
      };
    }
    if (ev.kind === "shard") {
      return {
        ...base,
        kind: "shard",
        country: ev.country,
        durationMs: ev.durationMs,
        outcome: ev.outcome,
        ...(ev.httpStatus !== undefined ? { httpStatus: ev.httpStatus } : {}),
      };
    }
    return {
      ...base,
      kind: "transport_rtt",
      role: ev.role,
      mode: ev.mode,
      metric: ev.metric,
      count: ev.count,
      minMs: ev.minMs,
      maxMs: ev.maxMs,
      avgMs: ev.avgMs,
      p95Ms: ev.p95Ms,
    };
  });
}

export default async function handleRumRequest(
  req: Request,
  context?: RumRequestContext,
): Promise<Response> {
  return runJsonIngestPipeline<ValidatedRumPayload, RumLogRecord>(req, context, {
    maxBodyBytes: MAX_RUM_BODY_BYTES,
    rateLimiter: rumRateLimiter,
    logger: rumLogger,
    extractClientIpOptions: {
      trustedProxyHops: resolveTrustedProxyHops(context),
    },
    validatePayload: validateRumPayload,
    buildSuccessResponse: (payload) => ({
      status: 202,
      body: { ok: true, accepted: payload.events.length },
    }),
    buildLogRecord: ({ timestamp, requestId, ipHash, status, ok, errorCode, payload }) => {
      const level = mapResponseLogLevel(status);
      const acceptedCount = payload?.events.length ?? 0;
      const message = payload
        ? `rum.ingest ${status} accepted=${acceptedCount}`
        : `rum.ingest ${status}${errorCode ? ` ${errorCode}` : ""}`;
      return {
        timestamp,
        level,
        severity: mapLogLevelToSeverity(level),
        message,
        event: "rum.ingest",
        requestId,
        status,
        ok,
        errorCode,
        ipHash,
        sessionId: payload?.sessionId ?? null,
        release: payload?.release ?? null,
        deviceClass: payload?.deviceClass ?? null,
        connectionType: payload?.connectionType ?? null,
        acceptedCount,
      };
    },
    buildExtraLogRecords: ({ timestamp, requestId, ipHash, status, payload }) => {
      if (!payload) return [];
      const level = mapResponseLogLevel(status);
      return buildEventLogRecords({
        timestamp,
        level,
        severity: mapLogLevelToSeverity(level),
        requestId,
        ipHash,
        payload,
      });
    },
  });
}

export function getRumRateLimitEvictionCount(): number {
  return rumRateLimiter.getEvictionCount();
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
