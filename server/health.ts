import {
  type ActiveLogLevel,
  type CloudLogSeverity,
  createStructuredLogger,
  type LogLevel,
  mapLogLevelToSeverity,
} from "./logger.js";
import { resolveRequestId } from "./relayLogger.js";
import {
  checkRoomStoreHealthMetadata,
  getRelayOperationalCounters,
  getRoomStoreHealthMetadata,
  type RelayOperationalCounters,
  type RoomStoreHealthMetadata,
} from "./room.js";
import { getRumRateLimitEvictionCount } from "./rum.js";
import { getTelemetryRateLimitEvictionCount } from "./telemetry.js";

interface HealthRuntimeMetadata {
  engine: "node";
  platform: "cloud-run";
}

interface ProcessMemoryDiagnostics {
  rssBytes: number;
  heapUsedBytes: number;
  heapTotalBytes: number;
  externalBytes: number;
}

export interface HealthResponseBody {
  ok: boolean;
  status: "ok" | "degraded";
  service: "namesis";
  timestamp: string;
  uptimeSeconds: number;
  runtime: HealthRuntimeMetadata;
  store: RoomStoreHealthMetadata;
}

export interface ReadyResponseBody extends HealthResponseBody {
  memory: ProcessMemoryDiagnostics;
}

interface HealthOperationalCounters extends RelayOperationalCounters {
  readonly rumRateLimitEvictions: number;
  readonly telemetryRateLimitEvictions: number;
}

interface HealthHandlerOptions {
  now?: () => number;
  uptimeSeconds?: () => number;
  getStoreMetadata?: () => RoomStoreHealthMetadata;
  getOperationalCounters?: () => HealthOperationalCounters;
  getMemoryUsage?: () => NodeJS.MemoryUsage;
  isDraining?: () => boolean;
  isIndexHtmlReadable?: () => boolean;
  requestId?: string;
}

interface AsyncHealthHandlerOptions extends Omit<HealthHandlerOptions, "getStoreMetadata"> {
  getStoreMetadata?: () => RoomStoreHealthMetadata | Promise<RoomStoreHealthMetadata>;
}

export interface HealthLogRecord {
  readonly timestamp: string;
  readonly level: ActiveLogLevel;
  readonly severity: CloudLogSeverity;
  readonly message: string;
  readonly event: "health.check" | "ready.check";
  readonly requestId: string;
  readonly method: string;
  readonly status: number;
  readonly ok: boolean;
  readonly errorCode: string | null;
  readonly storeType?: RoomStoreHealthMetadata["type"];
  readonly storeReady?: boolean;
  readonly activeRooms?: number;
  readonly maxRooms?: number;
  readonly utilizationPercent?: number;
  readonly counters?: HealthOperationalCounters;
  readonly rssBytes?: number;
  readonly heapUsedBytes?: number;
  readonly draining?: boolean;
  readonly indexHtmlReadable?: boolean;
}

type HealthLogSink = (line: string, record: HealthLogRecord) => void;

const healthLogger = createStructuredLogger<HealthLogRecord>([
  "HEALTH_LOG_LEVEL",
  "RELAY_LOG_LEVEL",
]);

function buildHealthHeaders(
  requestId: string,
  extraHeaders?: Record<string, string>,
): Record<string, string> {
  return {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Request-Id": requestId,
    ...extraHeaders,
  };
}

function readProcessMemoryDiagnostics(
  getMemoryUsage?: () => NodeJS.MemoryUsage,
): ProcessMemoryDiagnostics {
  const usage = getMemoryUsage ? getMemoryUsage() : process.memoryUsage();
  const toSafeBytes = (value: number): number =>
    Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  return {
    rssBytes: toSafeBytes(usage.rss),
    heapUsedBytes: toSafeBytes(usage.heapUsed),
    heapTotalBytes: toSafeBytes(usage.heapTotal),
    externalBytes: toSafeBytes(usage.external),
  };
}

function resolveUptimeSeconds(options?: HealthHandlerOptions): number {
  const rawUptime = options?.uptimeSeconds ? options.uptimeSeconds() : process.uptime();
  return Number.isFinite(rawUptime) ? Math.max(0, Math.floor(rawUptime)) : 0;
}

function readOperationalCounters(options?: HealthHandlerOptions): HealthOperationalCounters {
  if (options?.getOperationalCounters) {
    return options.getOperationalCounters();
  }
  return {
    ...getRelayOperationalCounters(),
    rumRateLimitEvictions: getRumRateLimitEvictionCount(),
    telemetryRateLimitEvictions: getTelemetryRateLimitEvictionCount(),
  };
}

function emitMethodNotAllowed(
  event: HealthLogRecord["event"],
  method: string,
  requestId: string,
  timestamp: string,
): Response {
  const level: ActiveLogLevel = "warn";
  healthLogger.emit({
    timestamp,
    level,
    severity: mapLogLevelToSeverity(level),
    message: `${event} ${method} 405 METHOD_NOT_ALLOWED`,
    event,
    requestId,
    method,
    status: 405,
    ok: false,
    errorCode: "METHOD_NOT_ALLOWED",
  });
  return new Response(JSON.stringify({ ok: false, error: "METHOD_NOT_ALLOWED" }), {
    status: 405,
    headers: buildHealthHeaders(requestId, { Allow: "GET, HEAD" }),
  });
}

export default function handleHealthRequest(
  req: Request,
  options?: HealthHandlerOptions,
): Response {
  const method = req.method.toUpperCase();
  const requestId = resolveRequestId(options?.requestId, req.headers.get("x-request-id"));
  const nowMs = options?.now ? options.now() : Date.now();
  const timestamp = new Date(nowMs).toISOString();

  if (method !== "GET" && method !== "HEAD") {
    return emitMethodNotAllowed("health.check", method, requestId, timestamp);
  }

  const uptimeSeconds = resolveUptimeSeconds(options);
  const store = options?.getStoreMetadata
    ? options.getStoreMetadata()
    : getRoomStoreHealthMetadata(nowMs);
  const counters = readOperationalCounters(options);
  const level: ActiveLogLevel = "info";

  healthLogger.emit({
    timestamp,
    level,
    severity: mapLogLevelToSeverity(level),
    message: `health.check ${method} 200 ok`,
    event: "health.check",
    requestId,
    method,
    status: 200,
    ok: true,
    errorCode: null,
    storeType: store.type,
    storeReady: store.ready,
    activeRooms: store.activeRooms,
    maxRooms: store.maxRooms,
    utilizationPercent: store.utilizationPercent,
    counters,
  });

  const body: HealthResponseBody = {
    ok: true,
    status: "ok",
    service: "namesis",
    timestamp,
    uptimeSeconds,
    runtime: {
      engine: "node",
      platform: "cloud-run",
    },
    store,
  };

  return new Response(method === "HEAD" ? null : JSON.stringify(body), {
    status: 200,
    headers: buildHealthHeaders(requestId),
  });
}

function buildReadyResponse(
  method: string,
  requestId: string,
  timestamp: string,
  store: RoomStoreHealthMetadata,
  options?: Omit<HealthHandlerOptions, "getStoreMetadata">,
): Response {
  const uptimeSeconds = resolveUptimeSeconds(options);
  const counters = readOperationalCounters(options);
  const memory = readProcessMemoryDiagnostics(options?.getMemoryUsage);
  const draining = options?.isDraining ? options.isDraining() : false;
  const indexHtmlReadable = options?.isIndexHtmlReadable ? options.isIndexHtmlReadable() : true;
  const ready = store.ready && !draining && indexHtmlReadable;
  const status = ready ? 200 : 503;
  const level: ActiveLogLevel = ready ? "info" : "error";
  const errorCode = ready ? null : "SERVICE_UNAVAILABLE";

  healthLogger.emit({
    timestamp,
    level,
    severity: mapLogLevelToSeverity(level),
    message: `ready.check ${method} ${status} ${ready ? "ok" : "degraded"}`,
    event: "ready.check",
    requestId,
    method,
    status,
    ok: ready,
    errorCode,
    storeType: store.type,
    storeReady: store.ready,
    activeRooms: store.activeRooms,
    maxRooms: store.maxRooms,
    utilizationPercent: store.utilizationPercent,
    counters,
    rssBytes: memory.rssBytes,
    heapUsedBytes: memory.heapUsedBytes,
    draining,
    indexHtmlReadable,
  });

  const body: ReadyResponseBody = {
    ok: ready,
    status: ready ? "ok" : "degraded",
    service: "namesis",
    timestamp,
    uptimeSeconds,
    runtime: {
      engine: "node",
      platform: "cloud-run",
    },
    store,
    memory,
  };

  return new Response(method === "HEAD" ? null : JSON.stringify(body), {
    status,
    headers: buildHealthHeaders(requestId),
  });
}

export function handleReadyRequest(req: Request, options?: HealthHandlerOptions): Response {
  const method = req.method.toUpperCase();
  const requestId = resolveRequestId(options?.requestId, req.headers.get("x-request-id"));
  const nowMs = options?.now ? options.now() : Date.now();
  const timestamp = new Date(nowMs).toISOString();

  if (method !== "GET" && method !== "HEAD") {
    return emitMethodNotAllowed("ready.check", method, requestId, timestamp);
  }

  const store = options?.getStoreMetadata
    ? options.getStoreMetadata()
    : getRoomStoreHealthMetadata(nowMs);
  return buildReadyResponse(method, requestId, timestamp, store, options);
}

export async function handleReadyRequestAsync(
  req: Request,
  options?: AsyncHealthHandlerOptions,
): Promise<Response> {
  const method = req.method.toUpperCase();
  const requestId = resolveRequestId(options?.requestId, req.headers.get("x-request-id"));
  const nowMs = options?.now ? options.now() : Date.now();
  const timestamp = new Date(nowMs).toISOString();

  if (method !== "GET" && method !== "HEAD") {
    return emitMethodNotAllowed("ready.check", method, requestId, timestamp);
  }

  const store = options?.getStoreMetadata
    ? await options.getStoreMetadata()
    : await checkRoomStoreHealthMetadata(nowMs);
  return buildReadyResponse(method, requestId, timestamp, store, options);
}

export function setHealthLogSinkForTests(sink: HealthLogSink | null): void {
  healthLogger.setSinkForTests(sink);
}

export function setHealthLogLevelForTests(level: LogLevel | null): void {
  healthLogger.setLevelForTests(level);
}
