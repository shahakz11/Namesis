import {
  consumeRateLimit,
  consumeSharedRateLimit,
  reserveRateLimitSlots,
} from "./runtimeRateLimits.js";
import {
  type BlobStoreLike,
  CLIENT_REGISTER_IP_RATE_LIMIT_KEY_PREFIX,
  CLIENT_REGISTER_RATE_WINDOW_MS,
  HOST_OPEN_RATE_LIMIT_WINDOW_MS,
  jsonResponse,
  RATE_LIMIT_GLOBAL_PREFIX,
  type RoomApiResult,
} from "./types.js";

export const STREAM_OPEN_RATE_WINDOW_MS = 10_000; // 10 seconds
export const MAX_STREAM_OPEN_PER_SESSION = 15;
export const MAX_STREAM_OPEN_PER_IP = 60;
const STREAM_OPEN_RATE_LIMIT_KEY_PREFIX = `${RATE_LIMIT_GLOBAL_PREFIX}stream_open:`;

const streamOpenSessionRateBuckets = new Map<string, number[]>();
const streamOpenIpRateBuckets = new Map<string, number[]>();

export function resetStreamOpenRateBuckets(): void {
  streamOpenSessionRateBuckets.clear();
  streamOpenIpRateBuckets.clear();
}

export function resolveRateLimitWindowMs(key: string): number {
  if (key.startsWith(CLIENT_REGISTER_IP_RATE_LIMIT_KEY_PREFIX)) {
    return CLIENT_REGISTER_RATE_WINDOW_MS;
  }
  if (key.startsWith(STREAM_OPEN_RATE_LIMIT_KEY_PREFIX)) {
    return STREAM_OPEN_RATE_WINDOW_MS;
  }
  return HOST_OPEN_RATE_LIMIT_WINDOW_MS;
}

export function hostStreamOpenRateLimitKey(code: string): string {
  return `${STREAM_OPEN_RATE_LIMIT_KEY_PREFIX}host:${code}`;
}

export function clientStreamOpenRateLimitKey(code: string, senderId: string): string {
  return `${STREAM_OPEN_RATE_LIMIT_KEY_PREFIX}client:${code}:${encodeURIComponent(senderId)}`;
}

function streamOpenIpRateLimitKey(clientIp: string): string {
  return `${STREAM_OPEN_RATE_LIMIT_KEY_PREFIX}ip:${clientIp}`;
}

function consumeLocalStreamOpenRateLimit(
  sessionKey: string,
  clientIp: string,
  now: number,
): RoomApiResult | null {
  const cutoff = now - STREAM_OPEN_RATE_WINDOW_MS;
  const existingSession = streamOpenSessionRateBuckets.get(sessionKey);
  const recentSession = existingSession ? existingSession.filter((ts) => ts > cutoff) : [];
  const existingIp = streamOpenIpRateBuckets.get(clientIp);
  const recentIp = existingIp ? existingIp.filter((ts) => ts > cutoff) : [];

  const sessionExceeded = recentSession.length >= MAX_STREAM_OPEN_PER_SESSION;
  const ipExceeded = recentIp.length >= MAX_STREAM_OPEN_PER_IP;

  if (sessionExceeded || ipExceeded) {
    if (recentSession.length > 0) {
      streamOpenSessionRateBuckets.set(sessionKey, recentSession);
    } else if (existingSession) {
      streamOpenSessionRateBuckets.delete(sessionKey);
    }
    if (recentIp.length > 0) {
      streamOpenIpRateBuckets.set(clientIp, recentIp);
    } else if (existingIp) {
      streamOpenIpRateBuckets.delete(clientIp);
    }
    let retryAfterSeconds = 1;
    if (sessionExceeded) {
      const oldestSession = recentSession[0] ?? now;
      retryAfterSeconds = Math.max(
        retryAfterSeconds,
        Math.ceil((oldestSession + STREAM_OPEN_RATE_WINDOW_MS - now) / 1000),
      );
    }
    if (ipExceeded) {
      const oldestIp = recentIp[0] ?? now;
      retryAfterSeconds = Math.max(
        retryAfterSeconds,
        Math.ceil((oldestIp + STREAM_OPEN_RATE_WINDOW_MS - now) / 1000),
      );
    }
    return jsonResponse({ ok: false, error: "RATE_LIMITED" }, 429, {
      "Retry-After": String(retryAfterSeconds),
    });
  }

  consumeRateLimit(
    streamOpenSessionRateBuckets,
    sessionKey,
    MAX_STREAM_OPEN_PER_SESSION,
    STREAM_OPEN_RATE_WINDOW_MS,
    now,
    "stream_open_session_rate_limit",
  );
  consumeRateLimit(
    streamOpenIpRateBuckets,
    clientIp,
    MAX_STREAM_OPEN_PER_IP,
    STREAM_OPEN_RATE_WINDOW_MS,
    now,
    "stream_open_ip_rate_limit",
  );
  return null;
}

export async function consumeStreamOpenRateLimit(
  store: BlobStoreLike,
  isMemory: boolean,
  sessionKey: string,
  clientIp: string,
  now: number,
): Promise<RoomApiResult | null> {
  if (isMemory) {
    return consumeLocalStreamOpenRateLimit(sessionKey, clientIp, now);
  }
  const ipKey = streamOpenIpRateLimitKey(clientIp);
  if (typeof store.incrBy === "function") {
    const [sessionResult, ipResult] = await Promise.all([
      consumeSharedRateLimit(
        store,
        sessionKey,
        MAX_STREAM_OPEN_PER_SESSION,
        STREAM_OPEN_RATE_WINDOW_MS,
        now,
      ),
      consumeSharedRateLimit(store, ipKey, MAX_STREAM_OPEN_PER_IP, STREAM_OPEN_RATE_WINDOW_MS, now),
    ]);
    if (sessionResult.status === "rate_limited" || ipResult.status === "rate_limited") {
      const retryAfterSeconds = Math.max(
        sessionResult.status === "rate_limited" ? sessionResult.retryAfterSeconds : 1,
        ipResult.status === "rate_limited" ? ipResult.retryAfterSeconds : 1,
      );
      return jsonResponse({ ok: false, error: "RATE_LIMITED" }, 429, {
        "Retry-After": String(retryAfterSeconds),
      });
    }
    if (sessionResult.status === "conflict" || ipResult.status === "conflict") {
      return jsonResponse({ ok: false, error: "WRITE_CONFLICT" }, 409);
    }
    return null;
  }
  const reservation = await reserveRateLimitSlots(
    store,
    [
      {
        key: sessionKey,
        maxRequests: MAX_STREAM_OPEN_PER_SESSION,
        windowMs: STREAM_OPEN_RATE_WINDOW_MS,
      },
      {
        key: ipKey,
        maxRequests: MAX_STREAM_OPEN_PER_IP,
        windowMs: STREAM_OPEN_RATE_WINDOW_MS,
      },
    ],
    now,
  );
  if (reservation.status === "rate_limited") {
    return jsonResponse({ ok: false, error: "RATE_LIMITED" }, 429, {
      "Retry-After": String(reservation.retryAfterSeconds),
    });
  }
  if (reservation.status === "conflict") {
    return jsonResponse({ ok: false, error: "WRITE_CONFLICT" }, 409);
  }
  return null;
}
