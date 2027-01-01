import {
  type ActiveLogLevel,
  type CloudLogSeverity,
  createStructuredLogger,
  type LogLevel,
} from "./logger.js";
import { sanitizeErrorMessage } from "./relayLogger.js";

interface ServerRequestLogRecord {
  readonly timestamp: string;
  readonly level: ActiveLogLevel;
  readonly severity: CloudLogSeverity;
  readonly message: string;
  readonly event: "server.request" | "server.error";
  readonly requestId: string;
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly ok: boolean;
  readonly errorCode: string | null;
  readonly errorName?: string;
  readonly errorMessage?: string;
}

interface ServerLifecycleLogRecord {
  readonly timestamp: string;
  readonly level: ActiveLogLevel;
  readonly severity: CloudLogSeverity;
  readonly message: string;
  readonly event:
    | "server.startup"
    | "server.shutdown"
    | "server.error"
    | "server.uncaught_exception"
    | "server.unhandled_rejection";
  readonly ok: boolean;
  readonly host?: string;
  readonly port?: number;
  readonly signal?: string;
  readonly reason?: string;
  readonly draining?: boolean;
  readonly exitCode?: number;
  readonly timedOut?: boolean;
  readonly closedStreams?: number;
  readonly errorName?: string;
  readonly errorMessage?: string;
}

interface ServerStreamLogRecord {
  readonly timestamp: string;
  readonly level: ActiveLogLevel;
  readonly severity: CloudLogSeverity;
  readonly message: string;
  readonly event: "server.sse";
  readonly requestId: string;
  readonly method: string;
  readonly path: string;
  readonly action: "open" | "close" | "shutdown_close" | "error";
  readonly ok: boolean;
  readonly activeStreams: number;
  readonly ipHash: string;
  readonly durationMs?: number;
  readonly reason?: string;
  readonly errorName?: string;
  readonly errorMessage?: string;
}

export type ServerLogRecord =
  ServerRequestLogRecord | ServerLifecycleLogRecord | ServerStreamLogRecord;

type ServerLogSink = (line: string, record: ServerLogRecord) => void;

export const serverLogger = createStructuredLogger<ServerLogRecord>([
  "SERVER_LOG_LEVEL",
  "RELAY_LOG_LEVEL",
]);

export function setServerLogSinkForTests(sink: ServerLogSink | null): void {
  serverLogger.setSinkForTests(sink);
}

export function setServerLogLevelForTests(level: LogLevel | null): void {
  serverLogger.setLevelForTests(level);
}

export function extractIncomingRequestId(header: string | string[] | undefined): string | null {
  if (typeof header === "string") return header;
  if (Array.isArray(header) && typeof header[0] === "string") return header[0];
  return null;
}

export function sanitizeLoggedPath(rawPath: string | undefined): string {
  const withoutHash = (rawPath ?? "/").split("#")[0] ?? "/";
  const withoutQuery = withoutHash.split("?")[0] ?? "/";
  const cleaned = sanitizeErrorMessage(withoutQuery).errorMessage;
  return cleaned.length > 0 ? cleaned : "/";
}
