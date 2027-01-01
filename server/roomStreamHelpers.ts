import type { ServerResponse } from "node:http";
import type { RoomApiResult } from "./room.js";

export function formatSseFrame(eventName: string, payload: unknown): string {
  return `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
}

export function openSseResponse(
  res: ServerResponse,
  requestId: string,
  applySecurityHeaders: (res: ServerResponse) => void,
): void {
  applySecurityHeaders(res);
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.setHeader("X-Request-Id", requestId);
  res.flushHeaders?.();
}

export function sendJsonError(
  res: ServerResponse,
  requestId: string,
  result: RoomApiResult,
  applySecurityHeaders: (res: ServerResponse) => void,
): void {
  if (res.headersSent || res.writableEnded) return;
  applySecurityHeaders(res);
  res.statusCode = result.status;
  for (const [key, value] of Object.entries(result.headers)) {
    res.setHeader(key, value);
  }
  if (!res.hasHeader("Content-Type")) {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
  }
  if (!res.hasHeader("Cache-Control")) {
    res.setHeader("Cache-Control", "no-store");
  }
  if (!res.hasHeader("X-Request-Id")) {
    res.setHeader("X-Request-Id", requestId);
  }
  const serialized = result.body === null ? "" : JSON.stringify(result.body);
  res.setHeader("Content-Length", String(Buffer.byteLength(serialized, "utf8")));
  res.end(serialized);
}
