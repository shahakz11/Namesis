export const RESERVED_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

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

export interface SlidingWindowRateLimiterOptions {
  readonly windowMs: number;
  readonly maxRequests: number;
  readonly maxBuckets: number;
}

export type RateLimitCheckResult =
  { readonly allowed: true } | { readonly allowed: false; readonly retryAfterSeconds: number };

export interface SlidingWindowRateLimiter {
  check(clientIp: string, now: number): RateLimitCheckResult;
  reset(): void;
}

const RATE_LIMIT_SWEEP_MIN_INTERVAL_MS = 1_000;

export function createSlidingWindowRateLimiter(
  options: SlidingWindowRateLimiterOptions,
): SlidingWindowRateLimiter {
  const { windowMs, maxRequests, maxBuckets } = options;
  const evictBatchSize = Math.max(1, Math.floor(maxBuckets * 0.1));
  const ipRateBuckets = new Map<string, number[]>();
  let lastSweepAt = -Infinity;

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
      }
    }
    ipRateBuckets.set(clientIp, recent);
    return { allowed: true };
  }

  function reset(): void {
    ipRateBuckets.clear();
    lastSweepAt = -Infinity;
  }

  return { check, reset };
}

export type ReadJsonBodyErrorCode =
  "INVALID_BODY" | "EMPTY_BODY" | "PAYLOAD_TOO_LARGE" | "INVALID_JSON";

export type ReadJsonBodyResult =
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
