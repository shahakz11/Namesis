/**
 * Safe URL, invite-link, and localhost-warning helpers for QR & room sharing.
 *
 * Fixes Audit #6 P0-1 (`?room=` sanitization) and P1-14 (`#hash` before `?room=`,
 * `javascript:` URL blocking, and localhost LAN warning detection).
 */

import { isValidRoomCode, sanitizeRoomCode } from "@/types";

const LOCALHOST_HOSTNAMES = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"]);

/**
 * Validates and normalizes an http(s) base URL, stripping `#hash` fragments and `?query` params.
 * Returns `null` for non-http(s) protocols (e.g. `javascript:`, `file:`, `data:`) or malformed URLs.
 */
export function sanitizeBaseUrl(rawUrl: string): string | null {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }

  parsed.search = "";
  parsed.hash = "";

  // Preserve origin + normalized pathname without redundant trailing slash (except root)
  const cleanPath = parsed.pathname.replace(/\/+$/, "") || "/";
  return `${parsed.origin}${cleanPath}`;
}

/**
 * Detects a safe http(s) base URL from the current browser location (or an explicit location-like object).
 * Returns `null` when running from `file://`, `about:blank`, or non-browser environments.
 */
export function detectSafeBaseUrl(
  loc?: Pick<Location, "href"> | null,
): string | null {
  try {
    const target =
      loc ?? (typeof window !== "undefined" && window.location ? window.location : null);
    if (!target || typeof target.href !== "string") {
      return null;
    }
    return sanitizeBaseUrl(target.href);
  } catch {
    return null;
  }
}

/**
 * Returns `true` when the URL is empty, malformed, non-http(s), or points to a loopback /
 * local-only host (`localhost`, `127.0.0.1`, `0.0.0.0`, `::1`, `[::1]`, `*.localhost`, `*.local`)
 * so the Lobby UI can warn the host that phones on other networks cannot scan that QR link.
 */
export function isLocalhostUrl(rawUrl: string): boolean {
  const sanitized = sanitizeBaseUrl(rawUrl);
  if (!sanitized) return true;

  try {
    const { hostname } = new URL(sanitized);
    const lower = hostname.toLowerCase();
    if (LOCALHOST_HOSTNAMES.has(lower)) return true;
    if (lower.endsWith(".localhost") || lower.endsWith(".local")) return true;
    return false;
  } catch {
    return true;
  }
}

/**
 * Builds a clean, XSS-safe invite URL (`https://example.com/?room=ABCDE` or
 * `https://example.com/path?room=ABCDE`) with `#hash` stripped.
 * Returns `null` if either `baseUrl` or `roomCode` is invalid.
 */
export function buildInviteUrl(baseUrl: string, roomCode: string): string | null {
  const cleanBase = sanitizeBaseUrl(baseUrl);
  const cleanCode = sanitizeRoomCode(roomCode);
  if (!cleanBase || !isValidRoomCode(cleanCode)) {
    return null;
  }
  return `${cleanBase}?room=${encodeURIComponent(cleanCode)}`;
}

/**
 * Safely extracts and validates a `?room=` code from a full URL or query string.
 * Enforces strict raw alphanumeric validation (`/^[A-Za-z0-9]{4,6}$/`) so malformed
 * or XSS payloads return `null` instead of producing synthetic room codes.
 */
export function extractRoomCodeFromUrl(urlOrSearch: string): string | null {
  const input = String(urlOrSearch || "").trim();
  if (!input) return null;

  let rawRoom: string | null = null;
  try {
    if (input.startsWith("?")) {
      const hashIdx = input.indexOf("#");
      const cleanSearch = hashIdx >= 0 ? input.slice(0, hashIdx) : input;
      rawRoom = new URLSearchParams(cleanSearch).get("room");
    } else if (/^https?:\/\//i.test(input)) {
      rawRoom = new URL(input).searchParams.get("room");
    } else {
      const qIdx = input.indexOf("?");
      const searchPart = qIdx >= 0 ? input.slice(qIdx) : input;
      const hashIdx = searchPart.indexOf("#");
      const cleanSearch = hashIdx >= 0 ? searchPart.slice(0, hashIdx) : searchPart;
      rawRoom = new URLSearchParams(cleanSearch).get("room");
    }
  } catch {
    return null;
  }

  const trimmedRoom = (rawRoom ?? "").trim();
  if (!/^[A-Za-z0-9]{4,6}$/.test(trimmedRoom)) {
    return null;
  }
  const clean = sanitizeRoomCode(trimmedRoom);
  return isValidRoomCode(clean) ? clean : null;
}
