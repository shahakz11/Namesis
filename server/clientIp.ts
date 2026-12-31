import type { IncomingHttpHeaders } from "node:http";
import { isIP } from "node:net";

/**
 * Default number of trusted reverse-proxy hops in front of the Node server.
 * Google Cloud Run / Google Front End appends the verified client IP as the
 * right-most entry in X-Forwarded-For (1 trusted hop).
 */
export const DEFAULT_TRUSTED_PROXY_HOPS = 1;

export interface ClientIpContext {
  readonly ip?: string;
}

export interface ExtractClientIpOptions {
  readonly trustedProxyHops?: number;
}

const NON_NEGATIVE_INT_REGEX = /^\d+$/;
const IPV4_WITH_PORT_REGEX = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/;
const BRACKETED_IPV6_REGEX = /^\[([^\]]+)\](?::(\d{1,5}))?$/;

export function getTrustedProxyHops(raw = process.env["TRUSTED_PROXY_HOPS"]): number {
  if (typeof raw !== "string") {
    return DEFAULT_TRUSTED_PROXY_HOPS;
  }
  const trimmed = raw.trim();
  if (!trimmed || !NON_NEGATIVE_INT_REGEX.test(trimmed)) {
    return DEFAULT_TRUSTED_PROXY_HOPS;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return DEFAULT_TRUSTED_PROXY_HOPS;
  }
  return parsed;
}

function stripZoneId(candidate: string): string {
  const pctIndex = candidate.indexOf("%");
  if (pctIndex <= 0 || !candidate.includes(":")) {
    return candidate;
  }
  return candidate.slice(0, pctIndex);
}

/**
 * Validates and canonicalizes an IPv4 or IPv6 address (including IPv4-mapped
 * IPv6 addresses such as `::ffff:127.0.0.1`). Returns `null` for invalid input.
 */
export function normalizeClientIp(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 128) return null;

  let candidate = trimmed;

  const bracketedMatch = BRACKETED_IPV6_REGEX.exec(candidate);
  if (bracketedMatch) {
    const inner = bracketedMatch[1];
    if (!inner) return null;
    candidate = inner;
  } else {
    const ipv4PortMatch = IPV4_WITH_PORT_REGEX.exec(candidate);
    if (ipv4PortMatch?.[1]) {
      candidate = ipv4PortMatch[1];
    }
  }

  candidate = stripZoneId(candidate);

  const ipVersion = isIP(candidate);
  if (ipVersion === 0) {
    return null;
  }

  if (ipVersion === 6 && candidate.startsWith("::ffff:")) {
    const mappedV4 = candidate.slice(7);
    if (isIP(mappedV4) === 4) {
      return mappedV4;
    }
  }

  return candidate;
}

function extractClientIpFromForwardedHeader(
  forwarded: string | null | undefined,
  context?: ClientIpContext,
  options?: ExtractClientIpOptions,
): string {
  const hops =
    options?.trustedProxyHops !== undefined &&
    Number.isInteger(options.trustedProxyHops) &&
    options.trustedProxyHops >= 0
      ? options.trustedProxyHops
      : getTrustedProxyHops();

  if (hops > 0 && forwarded) {
    const parts = forwarded
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (parts.length > 0) {
      const targetIndex = Math.max(0, parts.length - hops);
      const fromForwarded = normalizeClientIp(parts[targetIndex]);
      if (fromForwarded) {
        return fromForwarded;
      }
    }
  }

  const fromContext = normalizeClientIp(context?.ip);
  if (fromContext) {
    return fromContext;
  }

  return "unknown";
}

function readForwardedForFromIncomingHeaders(headers: IncomingHttpHeaders): string | null {
  const raw = headers["x-forwarded-for"];
  if (typeof raw === "string") {
    return raw;
  }
  if (Array.isArray(raw)) {
    return raw.join(", ");
  }
  return null;
}

function isWebRequest(source: Request | IncomingHttpHeaders): source is Request {
  return (
    typeof source === "object" &&
    source !== null &&
    "headers" in source &&
    typeof (source as { headers?: { get?: unknown } }).headers?.get === "function"
  );
}

/**
 * Extracts the trusted client IP directly from Node `IncomingHttpHeaders`
 * without constructing a Web `Headers` instance.
 */
export function extractClientIpFromHeaders(
  headers: IncomingHttpHeaders,
  context?: ClientIpContext,
  options?: ExtractClientIpOptions,
): string {
  return extractClientIpFromForwardedHeader(
    readForwardedForFromIncomingHeaders(headers),
    context,
    options,
  );
}

/**
 * Extracts the trusted client IP for rate limiting and hashed logging.
 *
 * When `trustedProxyHops > 0` (default: 1 for Google Cloud Run / GFE), selects
 * the entry `trustedProxyHops` positions from the right of `X-Forwarded-For` so
 * client-supplied left-most entries cannot spoof the bucket. Falls back to
 * `context?.ip` (e.g. `req.socket.remoteAddress`) when `X-Forwarded-For` is
 * absent or invalid at the trusted hop position, and finally to `"unknown"`.
 */
export function extractClientIp(
  req: Request,
  context?: ClientIpContext,
  options?: ExtractClientIpOptions,
): string;
export function extractClientIp(
  headers: IncomingHttpHeaders,
  context?: ClientIpContext,
  options?: ExtractClientIpOptions,
): string;
export function extractClientIp(
  source: Request | IncomingHttpHeaders,
  context?: ClientIpContext,
  options?: ExtractClientIpOptions,
): string {
  const forwarded = isWebRequest(source)
    ? source.headers.get("x-forwarded-for")
    : readForwardedForFromIncomingHeaders(source);
  return extractClientIpFromForwardedHeader(forwarded, context, options);
}
