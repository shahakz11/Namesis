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
}

function buildHealthHeaders(extraHeaders?: Record<string, string>): Record<string, string> {
  return {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  };
}

export default function handleHealthRequest(
  req: Request,
  options?: HealthHandlerOptions,
): Response {
  const method = req.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return new Response(JSON.stringify({ ok: false, error: "METHOD_NOT_ALLOWED" }), {
      status: 405,
      headers: buildHealthHeaders({ Allow: "GET, HEAD" }),
    });
  }

  const nowMs = options?.now ? options.now() : Date.now();
  const rawUptime = options?.uptimeSeconds ? options.uptimeSeconds() : process.uptime();
  const uptimeSeconds = Number.isFinite(rawUptime) ? Math.max(0, Math.floor(rawUptime)) : 0;
  const store = options?.getStoreMetadata
    ? options.getStoreMetadata()
    : getRoomStoreHealthMetadata();
  const ready = store.ready;

  const body: HealthResponseBody = {
    ok: ready,
    status: ready ? "ok" : "degraded",
    service: "namesis",
    timestamp: new Date(nowMs).toISOString(),
    uptimeSeconds,
    runtime: {
      engine: "node",
      platform: "cloud-run",
    },
    store,
  };

  return new Response(method === "HEAD" ? null : JSON.stringify(body), {
    status: ready ? 200 : 503,
    headers: buildHealthHeaders(),
  });
}
