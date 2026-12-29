/**
 * Canonical production origin configuration shared across runtime share fallbacks
 * and the Vite HTML build transform.
 *
 * Configured via `VITE_CANONICAL_ORIGIN` (defaults to `https://namesis.netlify.app`).
 */

export const DEFAULT_CANONICAL_ORIGIN = "https://namesis.netlify.app";

/**
 * Validates and normalizes an `http` or `https` origin with no non-root path,
 * query string, hash fragment, credentials, or trailing slash.
 * Returns `null` when the input is empty, malformed, or violates any constraint.
 */
export function normalizeCanonicalOrigin(raw?: string | null): string | null {
  if (typeof raw !== "string") {
    return null;
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  // Reject explicit query or hash delimiters even when empty (e.g. `https://namesis.app?` or `#`).
  if (trimmed.includes("?") || trimmed.includes("#")) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    // benign-catch: invalid URL string returns null
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }

  if (parsed.username !== "" || parsed.password !== "") {
    return null;
  }

  // Only allow bare origins (or a single trailing slash that URL normalizes to "/").
  if (parsed.pathname !== "/") {
    return null;
  }

  if (parsed.search !== "" || parsed.hash !== "") {
    return null;
  }

  return parsed.origin;
}

/**
 * Resolves a configured canonical origin, falling back to `DEFAULT_CANONICAL_ORIGIN`
 * when unset or invalid.
 */
export function resolveCanonicalOrigin(raw?: string | null): string {
  return normalizeCanonicalOrigin(raw) ?? DEFAULT_CANONICAL_ORIGIN;
}

const rawEnvOrigin =
  typeof import.meta !== "undefined" && import.meta.env
    ? import.meta.env.VITE_CANONICAL_ORIGIN
    : undefined;

export const CANONICAL_ORIGIN: string = resolveCanonicalOrigin(rawEnvOrigin);
