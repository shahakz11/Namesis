import { RESERVED_KEYS } from "../shared/rum.js";
import { type ClientIpContext, type ExtractClientIpOptions, extractClientIp } from "./clientIp.js";
import type { BaseStructuredLogRecord, StructuredLogger } from "./logger.js";
import { hashRelayIdentifier, logRelayDiagnostic, resolveRequestId } from "./relayLogger.js";

export { RESERVED_KEYS };

export function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === "object" && !Array.isArray(raw);
}

export function hasOnlyAllowedKeys(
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

export function buildIngestHeaders(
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

export function isContentLengthExceeding(req: Request, maxBytes: number): boolean {
  const contentLengthHeader = req.headers.get("content-length");
  if (contentLengthHeader === null) {
    return false;
  }
  const declaredBytes = Number(contentLengthHeader);
  return Number.isFinite(declaredBytes) && declaredBytes > maxBytes;
}

interface SlidingWindowRateLimiterOptions {
  readonly windowMs: number;
  readonly maxRequests: number;
  readonly maxBuckets: number;
  readonly subsystem?: string;
  readonly evictionWarnCooldownMs?: number;
}

type RateLimitCheckResult =
  { readonly allowed: true } | { readonly allowed: false; readonly retryAfterSeconds: number };

interface SlidingWindowRateLimiter {
  check(clientIp: string, now: number): RateLimitCheckResult;
  getEvictionCount(): number;
  reset(): void;
}

const RATE_LIMIT_SWEEP_MIN_INTERVAL_MS = 1_000;
export const INGEST_RATE_LIMIT_EVICT_WARN_COOLDOWN_MS = 60_000;

export function createSlidingWindowRateLimiter(
  options: SlidingWindowRateLimiterOptions,
): SlidingWindowRateLimiter {
  const { windowMs, maxRequests, maxBuckets } = options;
  const subsystem = options.subsystem ?? "ingest_rate_limit";
  const evictionWarnCooldownMs = Math.max(
    0,
    options.evictionWarnCooldownMs ?? INGEST_RATE_LIMIT_EVICT_WARN_COOLDOWN_MS,
  );
  const evictBatchSize = Math.max(1, Math.floor(maxBuckets * 0.1));
  const ipRateBuckets = new Map<string, number[]>();
  let lastSweepAt = -Infinity;
  let evictionCount = 0;
  let lastEvictionWarnAt = -Infinity;

  function check(clientIp: string, now: number): RateLimitCheckResult {
    const cutoff = now - windowMs;
    const existing = ipRateBuckets.get(clientIp);
    const recent = existing ? existing.filter((ts) => ts > cutoff) : [];

    if (recent.length >= maxRequests) {
      ipRateBuckets.set(clientIp, recent);
      const oldest = recent[0] ?? now;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      return { allowed: false, retryAfterSeconds };
    }

    recent.push(now);
    if (!ipRateBuckets.has(clientIp) && ipRateBuckets.size >= maxBuckets) {
      if (now < lastSweepAt || now - lastSweepAt >= RATE_LIMIT_SWEEP_MIN_INTERVAL_MS) {
        lastSweepAt = now;
        for (const [key, timestamps] of ipRateBuckets) {
          const lastTs = timestamps[timestamps.length - 1];
          if (lastTs === undefined || lastTs <= cutoff) {
            ipRateBuckets.delete(key);
          }
        }
      }
      if (ipRateBuckets.size >= maxBuckets) {
        const evictCount = Math.max(evictBatchSize, ipRateBuckets.size - maxBuckets + 1);
        let evicted = 0;
        for (const oldestKey of ipRateBuckets.keys()) {
          ipRateBuckets.delete(oldestKey);
          evicted += 1;
          if (evicted >= evictCount) {
            break;
          }
        }
        if (evicted > 0) {
          evictionCount += evicted;
          if (now < lastEvictionWarnAt || now - lastEvictionWarnAt >= evictionWarnCooldownMs) {
            lastEvictionWarnAt = now;
            logRelayDiagnostic(
              "server.ingest.rate_limit_eviction",
              "Evicted oldest ingest rate-limit buckets at capacity",
              {
                level: "warn",
                subsystem,
                evictedCount: evicted,
                totalCount: evictionCount,
                limit: maxBuckets,
              },
            );
          }
        }
      }
    }
    ipRateBuckets.set(clientIp, recent);
    return { allowed: true };
  }

  function getEvictionCount(): number {
    return evictionCount;
  }

  function reset(): void {
    ipRateBuckets.clear();
    lastSweepAt = -Infinity;
    evictionCount = 0;
    lastEvictionWarnAt = -Infinity;
  }

  return { check, getEvictionCount, reset };
}

type ReadJsonBodyErrorCode = "INVALID_BODY" | "EMPTY_BODY" | "PAYLOAD_TOO_LARGE" | "INVALID_JSON";

type ReadJsonBodyResult =
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly status: 400 | 413; readonly error: ReadJsonBodyErrorCode };

export async function readAndParseJsonBody(
  req: Request,
  maxBytes: number,
): Promise<ReadJsonBodyResult> {
  let rawBytes: Uint8Array;
  try {
    rawBytes = new Uint8Array(await req.arrayBuffer());
  } catch {
    // benign-catch: invalid request body is returned as INVALID_BODY (400)
    return { ok: false, status: 400, error: "INVALID_BODY" };
  }

  if (rawBytes.byteLength === 0) {
    return { ok: false, status: 400, error: "EMPTY_BODY" };
  }

  if (rawBytes.byteLength > maxBytes) {
    return { ok: false, status: 413, error: "PAYLOAD_TOO_LARGE" };
  }

  try {
    const rawText = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
    return { ok: true, data: JSON.parse(rawText) };
  } catch {
    // benign-catch: malformed UTF-8 or JSON body is returned as INVALID_JSON (400)
    return { ok: false, status: 400, error: "INVALID_JSON" };
  }
}

interface IngestRequestContext extends ClientIpContext {
  readonly requestId?: string;
  readonly now?: () => number;
}

type IngestValidationResult<TPayload> =
  | { readonly ok: true; readonly payload: TPayload }
  | { readonly ok: false; readonly error: string };

interface IngestSuccessResponse {
  readonly status: number;
  readonly body?: Record<string, unknown>;
  readonly extraHeaders?: Record<string, string>;
}

interface IngestLogContext<TPayload> {
  readonly timestamp: string;
  readonly now: number;
  readonly requestId: string;
  readonly ipHash: string | null;
  readonly status: number;
  readonly ok: boolean;
  readonly errorCode: string | null;
  readonly payload?: TPayload;
}

interface JsonIngestPipelineOptions<TPayload, TLogRecord extends BaseStructuredLogRecord> {
  readonly maxBodyBytes: number;
  readonly rateLimiter: SlidingWindowRateLimiter;
  readonly logger: StructuredLogger<TLogRecord>;
  readonly extractClientIpOptions?: ExtractClientIpOptions;
  readonly isAcceptableContentType?: (contentType: string | null) => boolean;
  readonly validatePayload: (raw: unknown) => IngestValidationResult<TPayload>;
  readonly buildSuccessResponse: (payload: TPayload) => IngestSuccessResponse;
  readonly buildLogRecord: (logContext: IngestLogContext<TPayload>) => TLogRecord;
  readonly buildExtraLogRecords?: (logContext: IngestLogContext<TPayload>) => readonly TLogRecord[];
}

function hasPrivacyOptOutHeader(req: Request): boolean {
  if (req.headers.get("dnt")?.trim() === "1") {
    return true;
  }
  return req.headers.get("sec-gpc")?.trim() === "1";
}

export async function runJsonIngestPipeline<TPayload, TLogRecord extends BaseStructuredLogRecord>(
  req: Request,
  context: IngestRequestContext | undefined,
  options: JsonIngestPipelineOptions<TPayload, TLogRecord>,
): Promise<Response> {
  const requestId = resolveRequestId(context?.requestId, req.headers.get("x-request-id"));

  // Honor Do Not Track (DNT: 1) and Global Privacy Control (Sec-GPC: 1)
  // before IP extraction, IP hashing, rate-limit mutation, body parsing, or logging.
  if (hasPrivacyOptOutHeader(req)) {
    return new Response(null, {
      status: 204,
      headers: buildIngestHeaders(requestId, false),
    });
  }

  const now = context?.now ? context.now() : Date.now();
  const clientIp = extractClientIp(req, context, options.extractClientIpOptions);
  const ipHash = clientIp !== "unknown" ? hashRelayIdentifier("ip", clientIp) : null;

  const logAndRespond = (params: {
    status: number;
    body?: Record<string, unknown>;
    errorCode?: string | null;
    payload?: TPayload;
    extraHeaders?: Record<string, string>;
  }): Response => {
    const logContext: IngestLogContext<TPayload> = {
      timestamp: new Date(now).toISOString(),
      now,
      requestId,
      ipHash,
      status: params.status,
      ok: params.status >= 200 && params.status < 300,
      errorCode: params.errorCode ?? null,
      payload: params.payload,
    };
    options.logger.emit(options.buildLogRecord(logContext));
    if (options.buildExtraLogRecords) {
      for (const extraRecord of options.buildExtraLogRecords(logContext)) {
        options.logger.emit(extraRecord);
      }
    }

    if (params.status === 204) {
      return new Response(null, {
        status: 204,
        headers: buildIngestHeaders(requestId, false, params.extraHeaders),
      });
    }

    return new Response(JSON.stringify(params.body ?? { ok: false }), {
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

  if (
    options.isAcceptableContentType &&
    !options.isAcceptableContentType(req.headers.get("content-type"))
  ) {
    return logAndRespond({
      status: 400,
      body: { ok: false, error: "UNSUPPORTED_CONTENT_TYPE" },
      errorCode: "UNSUPPORTED_CONTENT_TYPE",
    });
  }

  if (isContentLengthExceeding(req, options.maxBodyBytes)) {
    return logAndRespond({
      status: 413,
      body: { ok: false, error: "PAYLOAD_TOO_LARGE" },
      errorCode: "PAYLOAD_TOO_LARGE",
    });
  }

  const rateCheck = options.rateLimiter.check(clientIp, now);
  if (!rateCheck.allowed) {
    return logAndRespond({
      status: 429,
      body: { ok: false, error: "RATE_LIMITED" },
      errorCode: "RATE_LIMITED",
      extraHeaders: { "Retry-After": String(rateCheck.retryAfterSeconds) },
    });
  }

  const bodyResult = await readAndParseJsonBody(req, options.maxBodyBytes);
  if (!bodyResult.ok) {
    return logAndRespond({
      status: bodyResult.status,
      body: { ok: false, error: bodyResult.error },
      errorCode: bodyResult.error,
    });
  }

  const validated = options.validatePayload(bodyResult.data);
  if (!validated.ok) {
    return logAndRespond({
      status: 400,
      body: { ok: false, error: validated.error },
      errorCode: validated.error,
    });
  }

  const success = options.buildSuccessResponse(validated.payload);
  return logAndRespond({
    status: success.status,
    body: success.body,
    payload: validated.payload,
    extraHeaders: success.extraHeaders,
  });
}
