import {
  type ActiveLogLevel,
  type CloudLogSeverity,
  createStructuredLogger,
  type LogLevel,
  mapLogLevelToSeverity,
} from "./logger.js";
import { resolveRequestId } from "./relayLogger.js";
import { getRoomStoreHealthMetadata, type RoomStoreHealthMetadata } from "./room.js";

export interface HealthRuntimeMetadata {
  engine: "node";
  platform: "cloud-run";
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

export interface HealthHandlerOptions {
  now?: () => number;
  uptimeSeconds?: () => number;
  getStoreMetadata?: () => RoomStoreHealthMetadata;
  requestId?: string;
}

export interface HealthLogRecord {
  readonly timestamp: string;
  readonly level: ActiveLogLevel;
  readonly severity: CloudLogSeverity;
  readonly message: string;
  readonly event: "health.check";
  readonly requestId: string;
  readonly method: string;
  readonly status: number;
  readonly ok: boolean;
  readonly errorCode: string | null;
  readonly storeType?: RoomStoreHealthMetadata["type"];
  readonly storeReady?: boolean;
}

export type HealthLogSink = (line: string, record: HealthLogRecord) => void;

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

export default function handleHealthRequest(
  req: Request,
  options?: HealthHandlerOptions,
): Response {
  const method = req.method.toUpperCase();
  const requestId = resolveRequestId(options?.requestId, req.headers.get("x-request-id"));
  const nowMs = options?.now ? options.now() : Date.now();
  const timestamp = new Date(nowMs).toISOString();

  if (method !== "GET" && method !== "HEAD") {
    const level: ActiveLogLevel = "warn";
    healthLogger.emit({
      timestamp,
      level,
      severity: mapLogLevelToSeverity(level),
      message: `health.check ${method} 405 METHOD_NOT_ALLOWED`,
      event: "health.check",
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

  const rawUptime = options?.uptimeSeconds ? options.uptimeSeconds() : process.uptime();
  const uptimeSeconds = Number.isFinite(rawUptime) ? Math.max(0, Math.floor(rawUptime)) : 0;
  const store = options?.getStoreMetadata
    ? options.getStoreMetadata()
    : getRoomStoreHealthMetadata();
  const ready = store.ready;
  const status = ready ? 200 : 503;
  const level: ActiveLogLevel = ready ? "info" : "error";
  const errorCode = ready ? null : "SERVICE_UNAVAILABLE";

  healthLogger.emit({
    timestamp,
    level,
    severity: mapLogLevelToSeverity(level),
    message: `health.check ${method} ${status} ${ready ? "ok" : "degraded"}`,
    event: "health.check",
    requestId,
    method,
    status,
    ok: ready,
    errorCode,
    storeType: store.type,
    storeReady: store.ready,
  });

  const body: HealthResponseBody = {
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
  };

  return new Response(method === "HEAD" ? null : JSON.stringify(body), {
    status,
    headers: buildHealthHeaders(requestId),
  });
}

export function setHealthLogSinkForTests(sink: HealthLogSink | null): void {
  healthLogger.setSinkForTests(sink);
}

export function setHealthLogLevelForTests(level: LogLevel | null): void {
  healthLogger.setLevelForTests(level);
}
