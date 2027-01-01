/**
 * Bridges WebRTC and relay transport diagnostic events (`onDiagnostic`) into:
 * 1. `reportDiagnostic` for high-signal failure and fallback events with strict
 *    allowlisted metadata and burst throttling/deduplication.
 * 2. RUM telemetry (`recordTransportRtt`) for bounded, aggregated RTT summaries
 *    (`heartbeat_rtt` and `relay_rtt`).
 *
 * Guardrails:
 * - Strictly privacy-safe: never emits raw room codes, player nicknames, or tokens.
 * - Strictly non-throwing: never throws or blocks transport state transitions.
 * - Zero initial bundle overhead: imported only by deferred transport modules.
 */

import type {
  TransportDiagnosticEvent,
  TransportDiagnosticSink,
  TransportMode,
  TransportRole,
} from "@/network/protocol";
import {
  sanitizeIceCandidateProtocol,
  sanitizeIceCandidateType,
  sanitizeIceStateSnapshot,
} from "@/network/transportHelpers";
import { type DiagnosticContext, reportDiagnostic } from "@/telemetry/diagnostics";
import { flushRumQueue, type RumTransportRttSummary, recordTransportRtt } from "@/telemetry/rum";
import { MAX_RUM_DURATION_MS, type RumTransportRttMetric } from "../../shared/rum.js";
import { SAFE_REQUEST_ID_REGEX, SAFE_ROOM_ID_HASH_REGEX } from "../../shared/telemetry.js";

const DEFAULT_TRANSPORT_DIAGNOSTIC_THROTTLE_MS = 10_000;
const DEFAULT_TRANSPORT_RTT_WINDOW_SIZE = 20;

const MAX_THROTTLE_ENTRIES = 64;

interface TransportDiagnosticBridgeOptions {
  readonly role?: TransportRole;
  readonly throttleWindowMs?: number;
  readonly rttWindowSize?: number;
  readonly attachLifecycleListeners?: boolean;
  readonly now?: () => number;
  readonly report?: typeof reportDiagnostic;
  readonly recordRtt?: (summary: RumTransportRttSummary) => void;
  readonly flushRum?: () => void;
}

interface TransportDiagnosticBridge {
  readonly onDiagnostic: TransportDiagnosticSink;
  flush(): void;
  dispose(): void;
}

interface RttBucket {
  readonly role: TransportRole;
  readonly mode: TransportMode;
  readonly metric: RumTransportRttMetric;
  samples: number[];
}

function classifyRelayRttMetric(
  event: Extract<TransportDiagnosticEvent, { kind: "relay_rtt" }>,
): RumTransportRttMetric {
  if (!event.ok) {
    return "relay_error";
  }
  if (event.action === "client_poll" || event.action === "host_poll") {
    return "relay_poll";
  }
  return "relay_write";
}

function roundMs(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(value * 100) / 100;
}

function sanitizeHttpStatus(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return undefined;
  }
  return value === 0 || (value >= 100 && value <= 599) ? value : undefined;
}

function sanitizeRttMs(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return roundMs(Math.min(value, MAX_RUM_DURATION_MS));
}

function sanitizeAttempt(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return undefined;
  }
  return value;
}

function sanitizeRoomIdHash(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return SAFE_ROOM_ID_HASH_REGEX.test(trimmed) ? trimmed : undefined;
}

function sanitizeRequestId(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return SAFE_REQUEST_ID_REGEX.test(trimmed) ? trimmed : undefined;
}

function summarizeRttBucket(bucket: RttBucket): RumTransportRttSummary | null {
  const count = bucket.samples.length;
  if (count === 0) return null;

  const sorted = [...bucket.samples].sort((a, b) => a - b);
  let sum = 0;
  for (const sample of sorted) {
    sum += sample;
  }
  const minMs = roundMs(sorted[0] ?? 0);
  const maxMs = roundMs(sorted[count - 1] ?? minMs);
  const avgMs = roundMs(sum / count);
  const p95Index = Math.min(count - 1, Math.max(0, Math.ceil(count * 0.95) - 1));
  const p95Ms = roundMs(sorted[p95Index] ?? maxMs);

  return {
    role: bucket.role,
    mode: bucket.mode,
    metric: bucket.metric,
    count,
    minMs,
    maxMs,
    avgMs,
    p95Ms,
  };
}

interface MappedDiagnostic {
  readonly scope: string;
  readonly error: { readonly name: string; readonly message: string };
  readonly context: DiagnosticContext;
  readonly burstKey: string;
}

function mapFailureEventToDiagnostic(event: TransportDiagnosticEvent): MappedDiagnostic | null {
  const scope = `network.transport.${event.role}`;
  const roomIdHash = sanitizeRoomIdHash(event.roomIdHash);
  const requestId = "requestId" in event ? sanitizeRequestId(event.requestId) : undefined;
  const correlationMeta = {
    ...(roomIdHash ? { roomIdHash } : {}),
    ...(requestId ? { requestId } : {}),
  };

  switch (event.kind) {
    case "fallback_to_peer": {
      const httpStatus = sanitizeHttpStatus(event.httpStatus);
      const rttMs = sanitizeRttMs(event.rttMs);
      return {
        scope,
        error: {
          name: "TransportFallback",
          message: `Transport fallback to peer (${event.reason})`,
        },
        context: {
          level: "warn",
          failureStage: "fallback_to_peer",
          transportMode: event.mode,
          reason: event.reason,
          ...(httpStatus !== undefined ? { httpStatus } : {}),
          ...(rttMs !== undefined ? { rttMs } : {}),
          ...correlationMeta,
          recoverable: true,
        },
        burstKey: `${event.role}|${event.mode}|fallback_to_peer|${event.reason}|${httpStatus ?? ""}|${roomIdHash ?? ""}`,
      };
    }

    case "relay_open_failed": {
      const isTerminal = event.terminalStatus === "offline" || event.terminalStatus === "error";
      const reason = event.terminalStatus ?? "relay_open_failed";
      const httpStatus = sanitizeHttpStatus(event.httpStatus);
      const rttMs = sanitizeRttMs(event.rttMs);
      const errorCode = event.errorCode;
      return {
        scope,
        error: {
          name: "RelayOpenFailed",
          message: errorCode ? `Relay open failed (${errorCode})` : "Relay open failed",
        },
        context: {
          level: isTerminal ? "error" : "warn",
          failureStage: "relay_open_failed",
          transportMode: event.mode,
          reason,
          ...(httpStatus !== undefined ? { httpStatus } : {}),
          ...(errorCode ? { errorCode } : {}),
          ...(rttMs !== undefined ? { rttMs } : {}),
          ...correlationMeta,
          recoverable: !isTerminal,
        },
        burstKey: `${event.role}|${event.mode}|relay_open_failed|${reason}|${errorCode ?? ""}|${httpStatus ?? ""}|${roomIdHash ?? ""}`,
      };
    }

    case "relay_poll_failed": {
      const isTerminal = event.terminalStatus === "offline" || event.terminalStatus === "error";
      const reason = event.terminalStatus ?? "relay_poll_failed";
      const httpStatus = sanitizeHttpStatus(event.httpStatus);
      const rttMs = sanitizeRttMs(event.rttMs);
      const attempt = sanitizeAttempt(event.consecutiveErrors);
      const errorCode = event.errorCode;
      return {
        scope,
        error: {
          name: "RelayPollFailed",
          message: errorCode ? `Relay poll failed (${errorCode})` : "Relay poll failed",
        },
        context: {
          level: isTerminal ? "error" : "warn",
          failureStage: "relay_poll_failed",
          transportMode: event.mode,
          reason,
          ...(httpStatus !== undefined ? { httpStatus } : {}),
          ...(errorCode ? { errorCode } : {}),
          ...(rttMs !== undefined ? { rttMs } : {}),
          ...(attempt !== undefined ? { attempt } : {}),
          ...correlationMeta,
          recoverable: !isTerminal,
        },
        burstKey: `${event.role}|${event.mode}|relay_poll_failed|${reason}|${errorCode ?? ""}|${httpStatus ?? ""}|${roomIdHash ?? ""}`,
      };
    }

    case "relay_write_failed": {
      const httpStatus = sanitizeHttpStatus(event.httpStatus);
      const rttMs = sanitizeRttMs(event.rttMs);
      const errorCode = event.errorCode;
      return {
        scope,
        error: {
          name: "RelayWriteFailed",
          message: errorCode
            ? `Relay write failed (${event.action}: ${errorCode})`
            : `Relay write failed (${event.action})`,
        },
        context: {
          level: "warn",
          failureStage: "relay_write_failed",
          transportMode: event.mode,
          action: event.action,
          ...(httpStatus !== undefined ? { httpStatus } : {}),
          ...(errorCode ? { errorCode } : {}),
          ...(rttMs !== undefined ? { rttMs } : {}),
          ...correlationMeta,
          recoverable: true,
        },
        burstKey: `${event.role}|${event.mode}|relay_write_failed|${event.action}|${errorCode ?? ""}|${httpStatus ?? ""}|${roomIdHash ?? ""}`,
      };
    }

    case "host_failover": {
      const httpStatus = sanitizeHttpStatus(event.httpStatus);
      const rttMs = sanitizeRttMs(event.rttMs);
      const errorCode = event.errorCode;
      return {
        scope,
        error: {
          name: "HostFailover",
          message: event.ok
            ? `Host failover (${event.action})`
            : errorCode
              ? `Host failover failed (${event.action}: ${errorCode})`
              : `Host failover failed (${event.action})`,
        },
        context: {
          level: event.ok ? "warn" : "error",
          failureStage: "host_failover",
          transportMode: event.mode,
          action: event.action,
          ...(event.reason ? { reason: event.reason } : {}),
          ...(httpStatus !== undefined ? { httpStatus } : {}),
          ...(errorCode ? { errorCode } : {}),
          ...(rttMs !== undefined ? { rttMs } : {}),
          ...correlationMeta,
          recoverable: event.ok,
        },
        burstKey: `${event.role}|${event.mode}|host_failover|${event.action}|${event.ok ? "ok" : "err"}|${errorCode ?? ""}|${httpStatus ?? ""}|${roomIdHash ?? ""}`,
      };
    }

    case "peer_error": {
      const isTerminal = event.terminal === true;
      const attempt = sanitizeAttempt(event.reconnectCount);
      const iceMeta = sanitizeIceStateSnapshot(event);
      return {
        scope,
        error: {
          name: "PeerTransportError",
          message: `Peer ${event.source} error (${event.peerErrorType})`,
        },
        context: {
          level: isTerminal ? "error" : "warn",
          failureStage: "peer_error",
          transportMode: event.mode,
          reason: event.peerErrorType,
          errorCode: event.peerErrorType,
          source: event.source,
          ...(attempt !== undefined ? { attempt } : {}),
          ...iceMeta,
          ...correlationMeta,
          recoverable: !isTerminal,
        },
        burstKey: `${event.role}|${event.mode}|peer_error|${event.source}|${event.peerErrorType}|${isTerminal ? "terminal" : "warn"}|${roomIdHash ?? ""}`,
      };
    }

    case "join_rejected": {
      const errorCode = event.errorCode;
      const reason = event.reason ?? errorCode ?? "join_rejected";
      return {
        scope,
        error: {
          name: "JoinRejected",
          message: errorCode ? `Room join rejected (${errorCode})` : "Room join rejected",
        },
        context: {
          level: "error",
          failureStage: "join_rejected",
          transportMode: event.mode,
          reason,
          ...(errorCode ? { errorCode } : {}),
          ...correlationMeta,
          recoverable: false,
        },
        burstKey: `${event.role}|${event.mode}|join_rejected|${errorCode ?? reason}|${roomIdHash ?? ""}`,
      };
    }

    case "peer_unavailable_retry": {
      const attempt = sanitizeAttempt(event.attempt);
      return {
        scope,
        error: {
          name: "PeerUnavailableRetry",
          message: `Peer unavailable retry (${event.peerErrorType})`,
        },
        context: {
          level: "warn",
          failureStage: "peer_unavailable_retry",
          transportMode: event.mode,
          reason: event.peerErrorType,
          errorCode: event.peerErrorType,
          ...(attempt !== undefined ? { attempt } : {}),
          ...correlationMeta,
          recoverable: true,
        },
        burstKey: `${event.role}|${event.mode}|peer_unavailable_retry|${event.peerErrorType}|${roomIdHash ?? ""}`,
      };
    }

    case "connect_timeout": {
      const attempt = sanitizeAttempt(event.reconnectCount);
      const iceMeta = sanitizeIceStateSnapshot(event);
      return {
        scope,
        error: {
          name: "TransportConnectTimeout",
          message: "Transport connection timed out",
        },
        context: {
          level: "error",
          failureStage: "connect_timeout",
          transportMode: event.mode,
          reason: "connect_timeout",
          ...(attempt !== undefined ? { attempt } : {}),
          ...iceMeta,
          ...correlationMeta,
          recoverable: true,
        },
        burstKey: `${event.role}|${event.mode}|connect_timeout|${roomIdHash ?? ""}`,
      };
    }

    case "offline": {
      const httpStatus = sanitizeHttpStatus(event.httpStatus);
      const rttMs = sanitizeRttMs(event.rttMs);
      const attempt = sanitizeAttempt(event.reconnectCount);
      const errorCode = event.errorCode ?? event.peerErrorType;
      const iceMeta = sanitizeIceStateSnapshot(event);
      return {
        scope,
        error: {
          name: "TransportOffline",
          message: `Transport offline (${event.reason})`,
        },
        context: {
          level: "error",
          failureStage: "offline",
          transportMode: event.mode,
          reason: event.reason,
          ...(httpStatus !== undefined ? { httpStatus } : {}),
          ...(errorCode ? { errorCode } : {}),
          ...(rttMs !== undefined ? { rttMs } : {}),
          ...(attempt !== undefined ? { attempt } : {}),
          ...iceMeta,
          ...correlationMeta,
          recoverable: false,
        },
        burstKey: `${event.role}|${event.mode}|offline|${event.reason}|${errorCode ?? ""}|${httpStatus ?? ""}|${roomIdHash ?? ""}`,
      };
    }

    case "signaling_disconnected": {
      const attempt = sanitizeAttempt(event.reconnectCount);
      const iceMeta = sanitizeIceStateSnapshot(event);
      const reason = event.peerDestroyed
        ? "peer_destroyed"
        : event.dataChannelOpen
          ? "data_channel_open"
          : event.relayActive
            ? "relay_active"
            : "signaling_disconnected";
      const recoverable =
        !event.peerDestroyed || event.dataChannelOpen === true || event.relayActive === true;
      return {
        scope,
        error: {
          name: "SignalingDisconnected",
          message: `Peer signaling disconnected (${reason})`,
        },
        context: {
          level: "warn",
          failureStage: "signaling_disconnected",
          transportMode: event.mode,
          reason,
          source: "peer",
          ...(attempt !== undefined ? { attempt } : {}),
          ...iceMeta,
          ...correlationMeta,
          recoverable,
        },
        burstKey: `${event.role}|${event.mode}|signaling_disconnected|${reason}|${roomIdHash ?? ""}`,
      };
    }

    case "ice_candidate_pair": {
      const localCandidateType = sanitizeIceCandidateType(event.localCandidateType);
      const remoteCandidateType = sanitizeIceCandidateType(event.remoteCandidateType);
      const candidateProtocol = sanitizeIceCandidateProtocol(event.candidateProtocol);
      const iceMeta = sanitizeIceStateSnapshot(event);
      return {
        scope,
        error: {
          name: "IceCandidatePair",
          message: `ICE candidate pair selected (${localCandidateType ?? "unknown"}/${remoteCandidateType ?? "unknown"}/${candidateProtocol ?? "unknown"})`,
        },
        context: {
          level: "warn",
          failureStage: "ice_candidate_pair",
          transportMode: event.mode,
          source: "connection",
          ...(localCandidateType ? { localCandidateType } : {}),
          ...(remoteCandidateType ? { remoteCandidateType } : {}),
          ...(candidateProtocol ? { candidateProtocol } : {}),
          ...iceMeta,
          ...correlationMeta,
          recoverable: true,
        },
        burstKey: `${event.role}|${event.mode}|ice_candidate_pair|${localCandidateType ?? ""}|${remoteCandidateType ?? ""}|${candidateProtocol ?? ""}|${roomIdHash ?? ""}`,
      };
    }

    case "transport_error": {
      const level = event.level ?? "warn";
      const errorKind = event.errorKind || "unknown";
      return {
        scope,
        error: {
          name: "TransportError",
          message: `Transport error (${event.failureStage}: ${errorKind})`,
        },
        context: {
          level,
          failureStage: event.failureStage,
          transportMode: event.mode,
          errorKind,
          ...correlationMeta,
          recoverable: level !== "error",
        },
        burstKey: `${event.role}|${event.mode}|transport_error|${event.failureStage}|${errorKind}|${roomIdHash ?? ""}`,
      };
    }

    default:
      return null;
  }
}

export function createTransportDiagnosticBridge(
  options: TransportDiagnosticBridgeOptions = {},
): TransportDiagnosticBridge {
  const throttleWindowMs =
    typeof options.throttleWindowMs === "number" && Number.isFinite(options.throttleWindowMs)
      ? Math.max(0, options.throttleWindowMs)
      : DEFAULT_TRANSPORT_DIAGNOSTIC_THROTTLE_MS;
  const rttWindowSize =
    typeof options.rttWindowSize === "number" && Number.isFinite(options.rttWindowSize)
      ? Math.max(1, Math.floor(options.rttWindowSize))
      : DEFAULT_TRANSPORT_RTT_WINDOW_SIZE;
  const now = options.now ?? (() => Date.now());
  const report = options.report ?? reportDiagnostic;
  const recordRtt = options.recordRtt ?? recordTransportRtt;
  const flushRum = options.flushRum ?? flushRumQueue;
  const attachLifecycleListeners = options.attachLifecycleListeners ?? true;

  const lastEmittedAtByKey = new Map<string, number>();
  const rttBuckets = new Map<string, RttBucket>();
  let disposed = false;

  const shouldThrottle = (burstKey: string): boolean => {
    if (throttleWindowMs <= 0) {
      return false;
    }
    const currentNow = now();
    const prev = lastEmittedAtByKey.get(burstKey);
    if (prev !== undefined && currentNow - prev < throttleWindowMs) {
      return true;
    }
    if (lastEmittedAtByKey.size >= MAX_THROTTLE_ENTRIES) {
      const oldestKey = lastEmittedAtByKey.keys().next().value;
      if (oldestKey !== undefined) {
        lastEmittedAtByKey.delete(oldestKey);
      }
    }
    lastEmittedAtByKey.set(burstKey, currentNow);
    return false;
  };

  const flushBucket = (bucketKey: string, bucket: RttBucket): void => {
    const summary = summarizeRttBucket(bucket);
    bucket.samples = [];
    rttBuckets.delete(bucketKey);
    if (!summary) return;
    try {
      recordRtt(summary);
    } catch {
      // benign-catch: RUM recording must never throw or block transport transitions
    }
  };

  const flushAllRttBuckets = (): void => {
    for (const [bucketKey, bucket] of Array.from(rttBuckets.entries())) {
      flushBucket(bucketKey, bucket);
    }
  };

  const recordRttSample = (
    role: TransportRole,
    mode: TransportMode,
    metric: RumTransportRttMetric,
    rawRttMs: number,
  ): void => {
    const rttMs = sanitizeRttMs(rawRttMs);
    if (rttMs === undefined) return;

    const bucketKey = `${role}|${mode}|${metric}`;
    let bucket = rttBuckets.get(bucketKey);
    if (!bucket) {
      bucket = { role, mode, metric, samples: [] };
      rttBuckets.set(bucketKey, bucket);
    }
    bucket.samples.push(rttMs);
    if (bucket.samples.length >= rttWindowSize) {
      flushBucket(bucketKey, bucket);
    }
  };

  const onVisibilityChange = (): void => {
    try {
      if (disposed) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        flushAllRttBuckets();
        flushRum();
      }
    } catch {
      // benign-catch: lifecycle flush must never throw
    }
  };

  const onPageHide = (): void => {
    try {
      if (disposed) return;
      flushAllRttBuckets();
      flushRum();
    } catch {
      // benign-catch: lifecycle flush must never throw
    }
  };

  if (attachLifecycleListeners) {
    try {
      if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
        document.addEventListener("visibilitychange", onVisibilityChange);
      }
      if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        window.addEventListener("pagehide", onPageHide);
      }
    } catch {
      // benign-catch: ignore restricted DOM environments without event listeners
    }
  }

  const onDiagnostic: TransportDiagnosticSink = (event: TransportDiagnosticEvent): void => {
    try {
      if (disposed || !event || typeof event !== "object") {
        return;
      }

      if (event.kind === "heartbeat_rtt") {
        recordRttSample(event.role, event.mode, "heartbeat", event.rttMs);
        return;
      }

      if (event.kind === "relay_rtt") {
        recordRttSample(event.role, event.mode, classifyRelayRttMetric(event), event.rttMs);
        return;
      }

      if (event.kind === "offline") {
        flushAllRttBuckets();
      }

      const mapped = mapFailureEventToDiagnostic(event);
      if (!mapped) {
        return;
      }

      if (shouldThrottle(mapped.burstKey)) {
        return;
      }

      report(mapped.scope, mapped.error, mapped.context);
    } catch {
      // benign-catch: transport diagnostic bridge must never throw or block transport transitions
    }
  };

  return {
    onDiagnostic,

    flush(): void {
      try {
        flushAllRttBuckets();
      } catch {
        // benign-catch: diagnostic flush must never throw
      }
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      try {
        flushAllRttBuckets();
      } catch {
        // benign-catch: diagnostic flush on dispose must never throw
      }
      lastEmittedAtByKey.clear();
      if (attachLifecycleListeners) {
        try {
          if (
            typeof document !== "undefined" &&
            typeof document.removeEventListener === "function"
          ) {
            document.removeEventListener("visibilitychange", onVisibilityChange);
          }
          if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
            window.removeEventListener("pagehide", onPageHide);
          }
        } catch {
          // benign-catch: ignore cleanup errors in restricted DOM environments
        }
      }
    },
  };
}
