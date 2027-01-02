import type { IncomingHttpHeaders } from "node:http";
import { extractClientIp, extractClientIpFromHeaders } from "./clientIp.js";
import {
  type ActiveRelayRequestContext,
  logRelayDiagnostic,
  logRelayRequest,
  type RelayHandoffOutcome,
  resolveRequestId,
  runWithRelayRequestContext,
} from "./relayLogger.js";
import { handleClientPoll } from "./room/clientPoll.js";
import { handleClientSend } from "./room/clientSend.js";
import {
  handleHostLeaveOrClose,
  handleHostOpen,
  handleHostTransfer,
} from "./room/hostLifecycleActions.js";
import {
  handleHostBroadcast,
  handleHostBroadcastReaction,
  handleHostPoll,
  handleHostSend,
} from "./room/hostMessagingActions.js";
import { getActiveStoreModeForContext, resolveStore } from "./room/memoryStore.js";
import { authenticateRoomStreamBody, type RoomStreamAuthResult } from "./room/streamActions.js";
import {
  jsonResponse,
  KNOWN_RELAY_ACTIONS,
  MAX_BROADCAST_REQUEST_BYTES,
  MAX_STANDARD_REQUEST_BYTES,
  normalizeCode,
  type RoomActionContext,
  type RoomApiResult,
  type RoomRequestContext,
  serializedByteLength,
} from "./room/types.js";

export {
  checkRoomStoreHealthMetadata,
  closeRelayStore,
  getMemoryStoreSetCountForTests,
  getRelayOperationalCounters,
  getRoomStoreHealthMetadata,
  listMemoryStoreKeysForTests,
  resetMemoryStoreForTests,
  setMaxMemoryRoomsForTests,
  setStoreForTests,
} from "./room/memoryStore.js";
export { clearPresenceCacheForTests } from "./room/runtimeState.js";
export {
  type AuthenticatedClientStreamSession,
  type AuthenticatedHostStreamSession,
  type BroadcastProjectionTarget,
  buildBroadcastRoomSyncSnapshot,
  claimHostPromotionForStream,
  consumeRoomStreamOpenRateLimit,
  loadClientStreamCatchUp,
  loadHostStreamCatchUp,
  projectBroadcastEventForClient,
  resolveBroadcastProjectionTarget,
} from "./room/streamActions.js";
export {
  MAX_STREAM_OPEN_PER_IP,
  MAX_STREAM_OPEN_PER_SESSION,
  STREAM_OPEN_RATE_WINDOW_MS,
} from "./room/streamRateLimit.js";
export {
  type BlobGetWithMetadataResult,
  type BlobListResult,
  type BlobSetOptions,
  type BlobStoreLike,
  type BlobWriteResult,
  CLIENT_POLL_RATE_WINDOW_MS,
  CLIENT_REGISTER_RATE_WINDOW_MS,
  CLIENT_SEND_RATE_WINDOW_MS,
  CLOSED_ROOM_TOMBSTONE_TTL_MS,
  DEFAULT_MAX_MEMORY_ROOMS,
  DIAGNOSTIC_WARN_COOLDOWN_MS,
  HOST_FAILOVER_GRACE_MS,
  HOST_OPEN_RATE_LIMIT_MAX,
  HOST_SEND_RATE_WINDOW_MS,
  IP_LOOKUP_FAILURE_RATE_WINDOW_MS,
  MAX_CLIENT_POLL_PER_WINDOW,
  MAX_CLIENT_REGISTER_PER_IP,
  MAX_CLIENT_REGISTER_PER_ROOM_IP,
  MAX_CLIENT_SEND_PER_WINDOW,
  MAX_HOST_SEND_PER_WINDOW,
  MAX_INBOX_PER_SENDER,
  MAX_INBOX_SIZE,
  MAX_IP_LOOKUP_FAILURES_PER_WINDOW,
  MAX_OUTBOX_PER_ROOM,
  MAX_OUTBOX_PER_SENDER,
  MAX_REQUEST_BODY_BYTES,
  MAX_SENDERS_PER_ROOM,
  type RoomApiResult,
  type RoomRequestContext,
  STALE_SENDER_IDLE_TTL_MS,
  UNPOLLED_SENDER_GRACE_MS,
} from "./room/types.js";

type BoundedBodyResult =
  | { ok: true; body: Record<string, unknown>; byteLength: number; declaredLength: number | null }
  | { ok: false; response: RoomApiResult };

function toWebResponse(result: RoomApiResult): Response {
  return new Response(result.body === null ? null : JSON.stringify(result.body), {
    status: result.status,
    headers: result.headers,
  });
}

function parseDeclaredContentLength(header: string | string[] | null | undefined): number | null {
  if (header === null || header === undefined) return null;
  const values = Array.isArray(header) ? header : [header];
  let maxDeclared: number | null = null;
  for (const raw of values) {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsedLength = Number(trimmed);
      if (Number.isFinite(parsedLength)) {
        maxDeclared = maxDeclared === null ? parsedLength : Math.max(maxDeclared, parsedLength);
      }
    }
  }
  return maxDeclared;
}

function getIncomingHeaderValue(headers: IncomingHttpHeaders, name: string): string | null {
  const raw = headers[name];
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    const first = raw.find((value) => typeof value === "string");
    return first ?? null;
  }
  return null;
}

function parseBoundedJsonText(
  rawText: string,
  byteLength: number,
  declaredLength: number | null,
): BoundedBodyResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    logRelayDiagnostic("server.room.parse_json", err, {
      level: "debug",
      failureStage: "parse_json",
      errorKind: "syntax",
      errorCode: "INVALID_JSON",
    });
    return {
      ok: false,
      response: jsonResponse({ ok: false, error: "INVALID_JSON" }, 400),
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      response: jsonResponse({ ok: false, error: "INVALID_JSON" }, 400),
    };
  }

  return {
    ok: true,
    body: parsed as Record<string, unknown>,
    byteLength,
    declaredLength,
  };
}

function readBoundedJsonBuffer(
  headers: IncomingHttpHeaders,
  bodyBuffer: Buffer | undefined,
  maxBytes: number,
): BoundedBodyResult {
  const declaredLength = parseDeclaredContentLength(headers["content-length"]);
  if (declaredLength !== null && declaredLength > maxBytes) {
    return {
      ok: false,
      response: jsonResponse({ ok: false, error: "PAYLOAD_TOO_LARGE" }, 413),
    };
  }

  const byteLength = bodyBuffer ? bodyBuffer.byteLength : 0;
  if (byteLength > maxBytes) {
    return {
      ok: false,
      response: jsonResponse({ ok: false, error: "PAYLOAD_TOO_LARGE" }, 413),
    };
  }

  const rawText = bodyBuffer && byteLength > 0 ? bodyBuffer.toString("utf8") : "";
  return parseBoundedJsonText(rawText, byteLength, declaredLength);
}

async function readBoundedJsonBody(req: Request, maxBytes: number): Promise<BoundedBodyResult> {
  const declaredLength = parseDeclaredContentLength(req.headers.get("content-length"));
  if (declaredLength !== null && declaredLength > maxBytes) {
    return {
      ok: false,
      response: jsonResponse({ ok: false, error: "PAYLOAD_TOO_LARGE" }, 413),
    };
  }

  let rawText: string;
  let byteLength: number;

  try {
    if (req.body && typeof req.body.getReader === "function") {
      const reader = req.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {
              // benign-catch: ignore stream cancel errors after rejecting oversized payload
            });
            return {
              ok: false,
              response: jsonResponse({ ok: false, error: "PAYLOAD_TOO_LARGE" }, 413),
            };
          }
          chunks.push(value);
        }
      }
      byteLength = total;
      rawText = Buffer.concat(chunks).toString("utf8");
    } else {
      rawText = await req.text();
      byteLength = serializedByteLength(rawText);
      if (byteLength > maxBytes) {
        return {
          ok: false,
          response: jsonResponse({ ok: false, error: "PAYLOAD_TOO_LARGE" }, 413),
        };
      }
    }
  } catch (err) {
    logRelayDiagnostic("server.room.read_body", err, {
      level: "debug",
      failureStage: "read_body",
      errorCode: "INVALID_JSON",
    });
    return {
      ok: false,
      response: jsonResponse({ ok: false, error: "INVALID_JSON" }, 400),
    };
  }

  return parseBoundedJsonText(rawText, byteLength, declaredLength);
}

function normalizeLoggedAction(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  return KNOWN_RELAY_ACTIONS.has(raw) ? raw : "unknown";
}

interface RoomRequestInput {
  readonly method: string;
  readonly clientIp: string;
  readonly readBody: (maxBytes: number) => BoundedBodyResult | Promise<BoundedBodyResult>;
}

function buildOptionsResult(requestId: string): RoomApiResult {
  return {
    status: 204,
    headers: {
      "Cache-Control": "no-store",
      "X-Request-Id": requestId,
    },
    body: null,
  };
}

export function handleRoomBufferRequest(
  method: string,
  headers: IncomingHttpHeaders,
  bodyBuffer?: Buffer,
  context?: RoomRequestContext,
): Promise<RoomApiResult> {
  const normalizedMethod = method.toUpperCase();
  const requestId = resolveRequestId(
    context?.requestId,
    getIncomingHeaderValue(headers, "x-request-id"),
  );
  const startMs = performance.now();

  if (normalizedMethod === "OPTIONS") {
    return Promise.resolve(buildOptionsResult(requestId));
  }

  const requestContext: ActiveRelayRequestContext = {
    requestId,
    casRetries: 0,
    storeMode: getActiveStoreModeForContext(),
    errorCode: null,
  };

  return runWithRelayRequestContext(requestContext, () =>
    executeRoomRequest(
      {
        method: normalizedMethod,
        clientIp: extractClientIpFromHeaders(headers, context),
        readBody: (maxBytes) => readBoundedJsonBuffer(headers, bodyBuffer, maxBytes),
      },
      requestContext,
      startMs,
      (result) => result,
    ),
  );
}

export default function handler(req: Request, context?: RoomRequestContext): Promise<Response> {
  const requestId = resolveRequestId(context?.requestId, req.headers.get("x-request-id"));
  const startMs = performance.now();

  if (req.method === "OPTIONS") {
    return Promise.resolve(toWebResponse(buildOptionsResult(requestId)));
  }

  const requestContext: ActiveRelayRequestContext = {
    requestId,
    casRetries: 0,
    storeMode: getActiveStoreModeForContext(),
    errorCode: null,
  };

  return runWithRelayRequestContext(requestContext, () =>
    executeRoomRequest(
      {
        method: req.method,
        clientIp: extractClientIp(req, context),
        readBody: (maxBytes) => readBoundedJsonBody(req, maxBytes),
      },
      requestContext,
      startMs,
      toWebResponse,
    ),
  );
}

async function executeRoomRequest<T>(
  input: RoomRequestInput,
  requestContext: ActiveRelayRequestContext,
  startMs: number,
  finalize: (result: RoomApiResult) => T,
): Promise<T> {
  const { method, clientIp } = input;
  let loggedAction: string | null = null;
  let loggedCode: string | null = null;
  let loggedHostEpoch: number | undefined;
  let loggedHandoffOutcome: RelayHandoffOutcome | undefined;

  const logOutcome = (status: number, errorCode: string | null, levelOverride?: "error"): void => {
    if (method === "POST") {
      logRelayRequest({
        requestId: requestContext.requestId,
        action: loggedAction,
        status,
        errorCode,
        startMs,
        casRetries: requestContext.casRetries,
        storeMode: requestContext.storeMode,
        roomCode: loggedCode,
        clientIp,
        ...(loggedHostEpoch !== undefined ? { hostEpoch: loggedHostEpoch } : {}),
        ...(loggedHandoffOutcome !== undefined ? { handoffOutcome: loggedHandoffOutcome } : {}),
        levelOverride,
      });
    }
  };

  try {
    let response: RoomApiResult;
    if (method !== "POST") {
      response = jsonResponse({ ok: false, error: "METHOD_NOT_ALLOWED" }, 405);
    } else {
      const bodyResult = await input.readBody(MAX_BROADCAST_REQUEST_BYTES);
      if (!bodyResult.ok) {
        response = bodyResult.response;
      } else {
        const { body, byteLength, declaredLength } = bodyResult;

        const action = body["action"];
        loggedAction = normalizeLoggedAction(action);
        const actionMaxBytes =
          action === "host_broadcast" ? MAX_BROADCAST_REQUEST_BYTES : MAX_STANDARD_REQUEST_BYTES;
        if (
          byteLength > actionMaxBytes ||
          (declaredLength !== null && declaredLength > actionMaxBytes)
        ) {
          response = jsonResponse({ ok: false, error: "PAYLOAD_TOO_LARGE" }, 413);
        } else {
          const code = normalizeCode(body["code"]);
          loggedCode = code;
          if (!code) {
            response = jsonResponse({ ok: false, error: "INVALID_ROOM_CODE" }, 400);
          } else {
            const { store, storeMode, isExternal } = resolveStore();
            requestContext.storeMode = storeMode;

            const actionContext: RoomActionContext = {
              store,
              isExternal,
              code,
              body,
              byteLength,
              clientIp,
              requestContext,
              setLoggedHostEpoch: (epoch) => {
                loggedHostEpoch = epoch;
              },
              setLoggedHandoffOutcome: (outcome) => {
                loggedHandoffOutcome = outcome;
              },
            };

            switch (action) {
              case "host_open":
                response = await handleHostOpen(actionContext);
                break;
              case "host_poll":
                response = await handleHostPoll(actionContext);
                break;
              case "host_send":
                response = await handleHostSend(actionContext);
                break;
              case "host_broadcast":
                response = await handleHostBroadcast(actionContext);
                break;
              case "host_broadcast_reaction":
                response = await handleHostBroadcastReaction(actionContext);
                break;
              case "host_transfer":
                response = await handleHostTransfer(actionContext);
                break;
              case "host_leave":
              case "host_close":
                response = await handleHostLeaveOrClose(actionContext, action);
                break;
              case "client_send":
                response = await handleClientSend(actionContext);
                break;
              case "client_poll":
                response = await handleClientPoll(actionContext);
                break;
              default:
                response = jsonResponse({ ok: false, error: "UNKNOWN_ACTION" }, 400);
                break;
            }
          }
        }
      }
    }
    logOutcome(response.status, requestContext.errorCode);
    return finalize(response);
  } catch (err) {
    logRelayDiagnostic("server.room.unhandled", err, {
      level: "error",
      action: loggedAction,
      errorCode: "INTERNAL_ERROR",
      httpStatus: 500,
    });
    logOutcome(500, "INTERNAL_ERROR", "error");
    throw err;
  }
}

export async function authenticateRoomStreamRequest(
  headers: IncomingHttpHeaders,
  bodyBuffer?: Buffer,
  context?: RoomRequestContext,
): Promise<RoomStreamAuthResult> {
  const requestId = resolveRequestId(
    context?.requestId,
    getIncomingHeaderValue(headers, "x-request-id"),
  );
  const clientIp = extractClientIpFromHeaders(headers, context);
  const requestContext: ActiveRelayRequestContext = {
    requestId,
    casRetries: 0,
    storeMode: getActiveStoreModeForContext(),
    errorCode: null,
  };

  return runWithRelayRequestContext(requestContext, async () => {
    const bodyResult = readBoundedJsonBuffer(headers, bodyBuffer, MAX_STANDARD_REQUEST_BYTES);
    if (!bodyResult.ok) {
      return { ok: false, response: bodyResult.response };
    }
    return authenticateRoomStreamBody(bodyResult.body, clientIp, requestContext);
  });
}
