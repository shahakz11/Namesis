/**
 * Zero-dependency first-party client error telemetry reporter.
 *
 * Guardrails:
 * - Never adds third-party runtime dependencies.
 * - Scrubs URL query strings (`?room=...`), hash fragments, player nicknames,
 *   `hostToken`, `clientToken`, `reconnectToken`, and `relayHostToken` values
 *   before transmission.
 * - Uses `navigator.sendBeacon` with `fetch(..., { keepalive: true })` fallback.
 * - Deduplicates identical errors and enforces a per-session event cap.
 * - Never throws, blocks rendering, or delays recovery UI.
 */

import { getRumScreenPhase, type RumScreenPhase } from "@/telemetry/rum";

export type TelemetryErrorKind =
  "error" | "unhandledrejection" | "preload_error" | "mount_error" | "boot_timeout";

export type TelemetryAppPhase = "boot" | RumScreenPhase | "unknown";

export interface ClientErrorTelemetryPayload {
  readonly v: 1;
  readonly kind: TelemetryErrorKind;
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
  readonly phase: TelemetryAppPhase;
  readonly release: string;
  readonly path?: string;
  readonly ts?: number;
}

export interface ReportClientErrorInput {
  readonly kind: TelemetryErrorKind;
  readonly error?: unknown;
  readonly message?: string;
  readonly filename?: string;
  readonly phase?: TelemetryAppPhase;
  readonly release?: string;
  readonly endpoint?: string;
  readonly extraSensitiveValues?: readonly string[];
}

export const TELEMETRY_ENDPOINT = "/api/telemetry";
export const MAX_TELEMETRY_EVENTS_PER_SESSION = 15;

const MAX_NAME_LENGTH = 120;
const MAX_MESSAGE_LENGTH = 1000;
const MAX_STACK_LENGTH = 4000;
const MAX_PATH_LENGTH = 200;
const SAFE_RELEASE_REGEX = /^[A-Za-z0-9._-]{1,64}$/;

const STORAGE_KEYS_TO_SCRUB = {
  playerProfile: "namesis_player_profile_v1",
  soloNickname: "namesis_solo_nickname_v1",
  playerSession: "namesis_player_session_v1",
  hostSession: "namesis_host_session_v1",
} as const;

const REDACTED = "[redacted]";

const URL_QUERY_OR_HASH_REGEX = /(https?:\/\/[^\s"'`<>?#]+)(?:\?[^\s"'`<>#]*)?(?:#[^\s"'`<>]*)?/gi;
const RELATIVE_ROOM_QUERY_REGEX =
  /([?&](?:room|roomCode|token|hostToken|clientToken|reconnectToken)=)[^\s&#"'`<>]*/gi;
const STANDALONE_QUERY_REGEX = /(\/[A-Za-z0-9._~/-]*)\?[^\s"'`<>#]+(?:#[^\s"'`<>]*)?/g;
const JSON_SECRET_FIELD_REGEX =
  /("(?:hostToken|clientToken|reconnectToken|relayHostToken|nickname|hostNickname|assignedNickname|playerName|roomCode)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi;
const KV_SECRET_FIELD_REGEX =
  /\b(hostToken|clientToken|reconnectToken|relayHostToken|nickname|hostNickname|assignedNickname|playerName|roomCode)\s*([=:])\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;&)\]}>"']+)/gi;
const JSON_RECONNECT_TOKENS_MAP_REGEX = /("playerReconnectTokens"\s*:\s*)\{[^}]*\}/gi;

const sentFingerprints = new Set<string>();
let sessionEventCount = 0;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function addSensitiveValue(target: Set<string>, raw: unknown): void {
  if (typeof raw !== "string") return;
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    target.add(trimmed);
  }
}

function readStorageSafely(
  storageKind: "localStorage" | "sessionStorage",
  key: string,
): string | null {
  try {
    if (typeof window === "undefined") return null;
    const storage = window[storageKind];
    if (!storage) return null;
    return storage.getItem(key);
  } catch {
    // benign-catch: storage unavailable in restricted/private browsing
    return null;
  }
}

export function collectKnownSensitiveStrings(extraSensitiveValues?: readonly string[]): string[] {
  const values = new Set<string>();

  if (extraSensitiveValues) {
    for (const item of extraSensitiveValues) {
      addSensitiveValue(values, item);
    }
  }

  addSensitiveValue(values, readStorageSafely("localStorage", STORAGE_KEYS_TO_SCRUB.soloNickname));

  const profileRaw = readStorageSafely("localStorage", STORAGE_KEYS_TO_SCRUB.playerProfile);
  if (profileRaw) {
    try {
      const parsed = JSON.parse(profileRaw) as Record<string, unknown>;
      addSensitiveValue(values, parsed?.["nickname"]);
    } catch {
      // benign-catch: ignore corrupted storage entries while collecting secrets
    }
  }

  for (const kind of ["localStorage", "sessionStorage"] as const) {
    const playerRaw = readStorageSafely(kind, STORAGE_KEYS_TO_SCRUB.playerSession);
    if (playerRaw) {
      try {
        const parsed = JSON.parse(playerRaw) as Record<string, unknown>;
        addSensitiveValue(values, parsed?.["nickname"]);
        addSensitiveValue(values, parsed?.["reconnectToken"]);
        addSensitiveValue(values, parsed?.["roomCode"]);
      } catch {
        // benign-catch: ignore corrupted storage entries while collecting secrets
      }
    }
  }

  const hostRaw = readStorageSafely("localStorage", STORAGE_KEYS_TO_SCRUB.hostSession);
  if (hostRaw) {
    try {
      const parsed = JSON.parse(hostRaw) as Record<string, unknown>;
      addSensitiveValue(values, parsed?.["hostNickname"]);
      addSensitiveValue(values, parsed?.["relayHostToken"]);
      addSensitiveValue(values, parsed?.["roomCode"]);
      const tokenMap = parsed?.["playerReconnectTokens"];
      if (tokenMap && typeof tokenMap === "object" && !Array.isArray(tokenMap)) {
        for (const token of Object.values(tokenMap as Record<string, unknown>)) {
          addSensitiveValue(values, token);
        }
      }
    } catch {
      // benign-catch: ignore corrupted storage entries while collecting secrets
    }
  }

  // Replace longer values first so substrings don't leave partial fragments behind.
  return Array.from(values).sort((a, b) => b.length - a.length);
}

export function scrubTelemetryPath(rawPath?: string | null): string {
  const source =
    typeof rawPath === "string"
      ? rawPath
      : typeof window !== "undefined" && window.location
        ? window.location.pathname
        : "/";
  const withoutHash = source.split("#")[0] ?? "/";
  const withoutQuery = withoutHash.split("?")[0] ?? "/";
  const cleaned = withoutQuery
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip non-printable control characters
    .replace(/[\x00-\x1f\x7f]/g, "")
    .trim();
  if (!cleaned) return "/";
  return cleaned.slice(0, MAX_PATH_LENGTH);
}

export function scrubTelemetryText(
  raw: string,
  maxLength: number,
  options?: { readonly preserveNewlines?: boolean; readonly sensitiveValues?: readonly string[] },
): string {
  let text = raw;

  // Strip query strings and hash fragments from full URLs
  text = text.replace(URL_QUERY_OR_HASH_REGEX, "$1");
  // Strip sensitive query params if they appear without full origin
  text = text.replace(RELATIVE_ROOM_QUERY_REGEX, `$1${REDACTED}`);
  // Strip query strings and fragments from relative paths (e.g. /?room=ABCDE#join)
  text = text.replace(STANDALONE_QUERY_REGEX, "$1");
  // Redact JSON reconnect token maps
  text = text.replace(JSON_RECONNECT_TOKENS_MAP_REGEX, `$1"${REDACTED}"`);
  // Redact JSON-encoded secret/PII fields
  text = text.replace(JSON_SECRET_FIELD_REGEX, `$1"${REDACTED}"`);
  // Redact key=value / key: value secret/PII fields
  text = text.replace(KV_SECRET_FIELD_REGEX, `$1$2${REDACTED}`);

  // Redact any known local sensitive values (nicknames, tokens, room codes)
  const sensitiveValues = options?.sensitiveValues ?? [];
  for (const secret of sensitiveValues) {
    if (secret.length < 2) continue;
    text = text.replace(new RegExp(escapeRegex(secret), "gi"), REDACTED);
  }

  // Strip control characters
  if (options?.preserveNewlines) {
    text = text
      .replace(/\r\n?/g, "\n")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: strip non-printable control characters except newline
      .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "");
  } else {
    text = text
      .replace(/[\r\n\t]+/g, " ")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: strip non-printable control characters
      .replace(/[\x00-\x1f\x7f]/g, "");
  }

  const trimmed = text.trim();
  if (trimmed.length <= maxLength) {
    return trimmed;
  }
  return `${trimmed.slice(0, Math.max(0, maxLength - 3))}...`;
}

export function resolveReleaseSha(override?: string): string {
  const candidate =
    override ??
    (typeof __NAMESIS_RELEASE__ === "string" ? __NAMESIS_RELEASE__ : undefined) ??
    "dev";
  const trimmed = candidate.trim();
  if (SAFE_RELEASE_REGEX.test(trimmed)) {
    return trimmed;
  }
  return "dev";
}

function extractErrorDetails(input: ReportClientErrorInput): {
  name: string;
  message: string;
  stack?: string;
} {
  const err = input.error;
  let name = "";
  let message = "";
  let stack: string | undefined;

  if (err instanceof Error) {
    name = err.name || "Error";
    message = err.message || "";
    stack = typeof err.stack === "string" ? err.stack : undefined;
  } else if (err && typeof err === "object") {
    const obj = err as Record<string, unknown>;
    if (typeof obj["name"] === "string") name = obj["name"];
    if (typeof obj["message"] === "string") message = obj["message"];
    if (typeof obj["stack"] === "string") stack = obj["stack"];
  } else if (typeof err === "string") {
    message = err;
  }

  if (!message && typeof input.message === "string") {
    message = input.message;
  }

  if (!name) {
    if (input.kind === "preload_error") {
      name = "PreloadError";
    } else if (input.kind === "boot_timeout") {
      name = "BootTimeoutError";
    } else if (input.kind === "unhandledrejection") {
      name = "UnhandledRejection";
    } else {
      name = "Error";
    }
  }

  if (!message) {
    if (input.kind === "preload_error") {
      message = "Vite chunk preload error";
    } else if (input.kind === "boot_timeout") {
      message = "Client failed to mount within 5000ms";
    } else {
      message = name;
    }
  }

  if (!stack && typeof input.filename === "string" && input.filename.trim().length > 0) {
    stack = `at ${input.filename.trim()}`;
  }

  return { name, message, ...(stack ? { stack } : {}) };
}

function nowRelativeMs(): number {
  try {
    if (typeof performance !== "undefined" && typeof performance.now === "function") {
      return Math.max(0, Math.round(performance.now()));
    }
  } catch {
    // benign-catch: ignore restricted performance environments
  }
  return 0;
}

export function buildClientErrorPayload(
  input: ReportClientErrorInput,
): ClientErrorTelemetryPayload {
  const sensitiveValues = collectKnownSensitiveStrings(input.extraSensitiveValues);
  const extracted = extractErrorDetails(input);

  const name = scrubTelemetryText(extracted.name, MAX_NAME_LENGTH, { sensitiveValues }) || "Error";
  const message =
    scrubTelemetryText(extracted.message, MAX_MESSAGE_LENGTH, { sensitiveValues }) || name;
  const stack = extracted.stack
    ? scrubTelemetryText(extracted.stack, MAX_STACK_LENGTH, {
        preserveNewlines: true,
        sensitiveValues,
      })
    : undefined;

  let phase: TelemetryAppPhase = input.phase ?? "unknown";
  if (!input.phase) {
    try {
      phase = getRumScreenPhase();
    } catch {
      // benign-catch: fallback to unknown phase if RUM state access fails
      phase = "unknown";
    }
  }

  return {
    v: 1,
    kind: input.kind,
    name,
    message,
    ...(stack ? { stack } : {}),
    phase,
    release: resolveReleaseSha(input.release),
    path: scrubTelemetryPath(),
    ts: nowRelativeMs(),
  };
}

function sendTelemetryPayload(endpoint: string, payload: ClientErrorTelemetryPayload): boolean {
  let body: string;
  try {
    body = JSON.stringify(payload);
  } catch {
    // benign-catch: unserializable telemetry payload is dropped safely
    return false;
  }

  let sentViaBeacon = false;
  try {
    if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
      const blob = new Blob([body], { type: "application/json" });
      sentViaBeacon = navigator.sendBeacon(endpoint, blob);
    }
  } catch {
    // benign-catch: sendBeacon failure falls back to keepalive fetch
    sentViaBeacon = false;
  }

  if (sentViaBeacon) {
    return true;
  }

  try {
    if (typeof fetch === "function") {
      void fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body,
        keepalive: true,
        credentials: "omit",
      }).catch(() => {
        // benign-catch: silently ignore telemetry transport errors
      });
      return true;
    }
  } catch {
    // benign-catch: silently ignore telemetry transport errors
  }

  return false;
}

/**
 * Scrubs, deduplicates, rate-caps, and transmits a client error telemetry event.
 * Returns `true` if a delivery was attempted, or `false` if deduplicated, capped, or unavailable.
 * Never throws.
 */
export function reportClientError(input: ReportClientErrorInput): boolean {
  try {
    if (sessionEventCount >= MAX_TELEMETRY_EVENTS_PER_SESSION) {
      return false;
    }

    const payload = buildClientErrorPayload(input);
    const fingerprint = `${payload.kind}|${payload.name}|${payload.message}|${payload.phase}`;
    if (sentFingerprints.has(fingerprint)) {
      return false;
    }

    sentFingerprints.add(fingerprint);
    sessionEventCount += 1;

    const endpoint = input.endpoint ?? TELEMETRY_ENDPOINT;
    return sendTelemetryPayload(endpoint, payload);
  } catch {
    // benign-catch: telemetry must never throw, block rendering, or delay recovery UI
    return false;
  }
}

export function __resetErrorReporterForTests(): void {
  sentFingerprints.clear();
  sessionEventCount = 0;
}
