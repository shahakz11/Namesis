/**
 * Canonical, zero-dependency telemetry schemas, diagnostic metadata allowlists,
 * and PII/secret scrubbing utilities shared between browser error/diagnostic
 * reporting (`src/telemetry/`) and server ingestion/logging (`server/`).
 *
 * Runtime-neutral ES2022 only: no DOM globals, no Node built-ins.
 */

import { type RumScreenPhase, SAFE_SESSION_ID_REGEX } from "./rum.js";

export { SAFE_SESSION_ID_REGEX };

export type TelemetryClientErrorKind =
  "error" | "unhandledrejection" | "preload_error" | "mount_error" | "boot_timeout";

export type TelemetryErrorKind = TelemetryClientErrorKind | "diagnostic";

export type TelemetryDiagnosticLevel = "error" | "warn";

export const ALLOWED_DIAGNOSTIC_METADATA_KEYS = [
  "failureStage",
  "country",
  "httpStatus",
  "transportMode",
  "errorKind",
  "errorCode",
  "rttMs",
  "attempt",
  "phase",
  "storageKind",
  "action",
  "reason",
  "source",
  "component",
  "recoverable",
  "roomIdHash",
  "requestId",
  "iceConnectionState",
  "iceGatheringState",
  "connectionState",
  "signalingState",
  "localCandidateType",
  "remoteCandidateType",
  "candidateProtocol",
] as const;

export type TelemetryDiagnosticMetadataKey = (typeof ALLOWED_DIAGNOSTIC_METADATA_KEYS)[number];
export type TelemetryDiagnosticMetadataValue = string | number | boolean;
export type TelemetryDiagnosticMetadata = Readonly<
  Partial<Record<TelemetryDiagnosticMetadataKey, TelemetryDiagnosticMetadataValue>>
>;

export type TelemetryAppPhase = "boot" | RumScreenPhase | "unknown";

export interface TelemetryPayloadBase<TKind extends TelemetryErrorKind = TelemetryErrorKind> {
  readonly v: 1;
  readonly kind: TKind;
  readonly sessionId?: string;
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
  readonly phase: TelemetryAppPhase;
  readonly release: string;
  readonly path?: string;
  readonly ts?: number;
}

export interface ValidatedTelemetryPayload extends TelemetryPayloadBase<TelemetryErrorKind> {
  readonly scope?: string;
  readonly level?: TelemetryDiagnosticLevel;
  readonly metadata?: TelemetryDiagnosticMetadata;
}

export const VALID_TELEMETRY_ERROR_KINDS: ReadonlySet<string> = new Set<TelemetryErrorKind>([
  "error",
  "unhandledrejection",
  "preload_error",
  "mount_error",
  "boot_timeout",
  "diagnostic",
]);

export const VALID_TELEMETRY_DIAGNOSTIC_LEVELS: ReadonlySet<string> =
  new Set<TelemetryDiagnosticLevel>(["error", "warn"]);

export const ALLOWED_DIAGNOSTIC_METADATA_KEY_SET: ReadonlySet<string> = new Set(
  ALLOWED_DIAGNOSTIC_METADATA_KEYS,
);

export const VALID_TELEMETRY_APP_PHASES: ReadonlySet<string> = new Set<TelemetryAppPhase>([
  "boot",
  "home",
  "room:lobby",
  "room:countdown",
  "room:input",
  "room:finalizing",
  "room:results",
  "room:podium",
  "unknown",
]);

export const SAFE_RELEASE_REGEX = /^[A-Za-z0-9._-]{1,64}$/;
export const SAFE_SCOPE_REGEX = /^[A-Za-z0-9._:-]{1,80}$/;
export const SAFE_REQUEST_ID_REGEX = /^[A-Za-z0-9._-]{1,120}$/;
export const SAFE_ROOM_ID_HASH_REGEX = /^r_[0-9a-f]{16}$/;

export const MAX_TELEMETRY_NAME_LENGTH = 120;
export const MAX_TELEMETRY_MESSAGE_LENGTH = 1000;
export const MAX_TELEMETRY_STACK_LENGTH = 4000;
export const MAX_TELEMETRY_PATH_LENGTH = 200;
export const MAX_TELEMETRY_METADATA_VALUE_LENGTH = 120;
export const MAX_TELEMETRY_TS_MS = 86_400_000 * 7; // 7 days relative page session time

export const REDACTED = "[redacted]";

export const URL_QUERY_OR_HASH_REGEX =
  /(https?:\/\/[^\s"'`<>?#]+)(?:\?[^\s"'`<>#]*)?(?:#[^\s"'`<>]*)?/gi;
export const RELATIVE_SENSITIVE_QUERY_REGEX =
  /([?&](?:room|roomCode|token|hostToken|clientToken|reconnectToken)=)[^\s&#"'`<>]*/gi;
export const STANDALONE_QUERY_REGEX = /(\/[A-Za-z0-9._~/-]*)\?[^\s"'`<>#]+(?:#[^\s"'`<>]*)?/g;
export const JSON_RECONNECT_TOKENS_MAP_REGEX = /("playerReconnectTokens"\s*:\s*)\{[^}]*\}/gi;
export const JSON_SECRET_FIELD_REGEX =
  /("(?:hostToken|clientToken|reconnectToken|relayHostToken|nickname|hostNickname|assignedNickname|playerName|roomCode)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi;
export const KV_SECRET_FIELD_REGEX =
  /\b(hostToken|clientToken|reconnectToken|relayHostToken|nickname|hostNickname|assignedNickname|playerName|roomCode)\s*([=:])\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;&)\]}>"']+)/gi;

export interface ScrubTelemetryStringOptions {
  readonly preserveNewlines?: boolean;
  readonly sensitiveValues?: readonly string[];
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function scrubTelemetryString(
  raw: string,
  maxLength: number,
  options?: boolean | ScrubTelemetryStringOptions,
): string {
  const preserveNewlines =
    typeof options === "boolean" ? options : (options?.preserveNewlines ?? false);
  const sensitiveValues =
    typeof options === "object" && options !== null ? (options.sensitiveValues ?? []) : [];

  let text = raw;
  // Strip query strings and hash fragments from full URLs
  text = text.replace(URL_QUERY_OR_HASH_REGEX, "$1");
  // Strip sensitive query params if they appear without full origin
  text = text.replace(RELATIVE_SENSITIVE_QUERY_REGEX, `$1${REDACTED}`);
  // Strip query strings and fragments from relative paths (e.g. /?room=ABCDE#join)
  text = text.replace(STANDALONE_QUERY_REGEX, "$1");
  // Redact JSON reconnect token maps
  text = text.replace(JSON_RECONNECT_TOKENS_MAP_REGEX, `$1"${REDACTED}"`);
  // Redact JSON-encoded secret/PII fields
  text = text.replace(JSON_SECRET_FIELD_REGEX, `$1"${REDACTED}"`);
  // Redact key=value / key: value secret/PII fields
  text = text.replace(KV_SECRET_FIELD_REGEX, `$1$2${REDACTED}`);

  // Redact any caller-supplied local sensitive values (nicknames, tokens, room codes)
  for (const secret of sensitiveValues) {
    if (secret.length < 2) continue;
    text = text.replace(
      new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegex(secret)}(?![\\p{L}\\p{N}_])`, "giu"),
      REDACTED,
    );
  }

  // Strip control characters
  if (preserveNewlines) {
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

export function scrubTelemetryPath(
  rawPath: string,
  maxLength: number = MAX_TELEMETRY_PATH_LENGTH,
): string {
  const withoutHash = rawPath.split("#")[0] ?? "/";
  const withoutQuery = withoutHash.split("?")[0] ?? "/";
  const cleaned = withoutQuery
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip non-printable control characters
    .replace(/[\x00-\x1f\x7f]/g, "")
    .trim();
  if (!cleaned) return "/";
  return cleaned.slice(0, maxLength);
}
