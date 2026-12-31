/**
 * Internal shared lifecycle helpers for client and host transports.
 *
 * Intentionally NOT re-exported from `src/network/index.ts`.
 */

import {
  type BroadcastChannelFactory,
  type BroadcastChannelLike,
  type BroadcastEnvelope,
  createDefaultBroadcastChannel,
  createDefaultFetch,
  DEFAULT_RELAY_HIDDEN_POLL_INTERVAL_MS,
  DEFAULT_RELAY_POLL_INTERVAL_MS,
  DEFAULT_RELAY_STREAM_HEARTBEAT_POLL_INTERVAL_MS,
  type FetchLike,
  type PeerFactory,
  RELAY_API_ENDPOINT,
  RELAY_STREAM_API_ENDPOINT,
  sanitizeRelayRequestId,
  type TransportDiagnosticEvent,
  type TransportDiagnosticSink,
  type TransportMode,
  type TransportRole,
} from "./protocol";

const DEFAULT_DIAGNOSTIC_BUFFER_SIZE = 100;

const SAFE_DIAGNOSTIC_CODE_RE = /^[A-Za-z0-9_-]{1,48}$/;

export function sanitizeDiagnosticCode(value: unknown, fallback = "unknown"): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  return SAFE_DIAGNOSTIC_CODE_RE.test(trimmed) ? trimmed : fallback;
}

export function hashRoomCodeForDiagnostics(roomCode: string): string {
  const input = `namesis-room-v1:${roomCode.trim().toUpperCase()}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch ^ ((i + 1) & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const part1 = (h1 >>> 0).toString(16).padStart(8, "0");
  const part2 = (h2 >>> 0).toString(16).padStart(8, "0");
  return `r_${part1}${part2}`;
}

interface TransportDiagnosticBus {
  emit(event: TransportDiagnosticEvent): void;
  snapshot(): readonly TransportDiagnosticEvent[];
  clear(): void;
}

export function createTransportDiagnosticBus(
  onDiagnostic?: TransportDiagnosticSink,
  capacity = DEFAULT_DIAGNOSTIC_BUFFER_SIZE,
): TransportDiagnosticBus {
  const maxEntries = Number.isFinite(capacity)
    ? Math.max(0, Math.floor(capacity))
    : DEFAULT_DIAGNOSTIC_BUFFER_SIZE;
  const buffer: Array<TransportDiagnosticEvent | undefined> = [];
  let head = 0;
  let size = 0;

  return {
    emit(event: TransportDiagnosticEvent): void {
      const frozenEvent = Object.freeze({ ...event });
      if (maxEntries > 0) {
        if (size < maxEntries) {
          buffer[(head + size) % maxEntries] = frozenEvent;
          size += 1;
        } else {
          buffer[head] = frozenEvent;
          head = (head + 1) % maxEntries;
        }
      }
      if (onDiagnostic) {
        try {
          onDiagnostic(frozenEvent);
        } catch {
          // benign-catch: never allow a failing telemetry sink to disrupt transport lifecycles
        }
      }
    },

    snapshot(): readonly TransportDiagnosticEvent[] {
      const result: TransportDiagnosticEvent[] = [];
      for (let i = 0; i < size; i += 1) {
        const entry = buffer[(head + i) % maxEntries];
        if (entry !== undefined) {
          result.push(entry);
        }
      }
      return Object.freeze(result);
    },

    clear(): void {
      buffer.length = 0;
      head = 0;
      size = 0;
    },
  };
}

type TransportDiagnosticPayload = TransportDiagnosticEvent extends infer E
  ? E extends TransportDiagnosticEvent
    ? Omit<E, "ts" | "role" | "hasRoomCode" | "roomIdHash">
    : never
  : never;

type TransportDiagnosticPayloadWithOptionalMode = TransportDiagnosticEvent extends infer E
  ? E extends TransportDiagnosticEvent
    ? Omit<E, "ts" | "role" | "mode" | "hasRoomCode" | "roomIdHash"> & {
        readonly mode?: TransportMode;
      }
    : never
  : never;

interface TransportDiagnosticEmitter<TPayload> {
  emit(payload: TPayload): void;
  snapshot(): readonly TransportDiagnosticEvent[];
  clear(): void;
}

export function createTransportDiagnosticEmitter(config: {
  role: TransportRole;
  getRoomCode: () => string;
  isDisposed: () => boolean;
  getDefaultMode: () => TransportMode;
  onDiagnostic?: TransportDiagnosticSink;
  diagnosticBufferSize?: number;
}): TransportDiagnosticEmitter<TransportDiagnosticPayloadWithOptionalMode>;
export function createTransportDiagnosticEmitter(config: {
  role: TransportRole;
  getRoomCode: () => string;
  isDisposed: () => boolean;
  onDiagnostic?: TransportDiagnosticSink;
  diagnosticBufferSize?: number;
}): TransportDiagnosticEmitter<TransportDiagnosticPayload>;
export function createTransportDiagnosticEmitter(config: {
  role: TransportRole;
  getRoomCode: () => string;
  isDisposed: () => boolean;
  getDefaultMode?: () => TransportMode;
  onDiagnostic?: TransportDiagnosticSink;
  diagnosticBufferSize?: number;
}): TransportDiagnosticEmitter<TransportDiagnosticPayloadWithOptionalMode> {
  const bus = createTransportDiagnosticBus(config.onDiagnostic, config.diagnosticBufferSize);

  return {
    emit(payload: TransportDiagnosticPayloadWithOptionalMode): void {
      if (config.isDisposed()) return;
      const roomCode = config.getRoomCode();
      const hasRoomCode = roomCode.length > 0;
      const mode = payload.mode ?? config.getDefaultMode?.() ?? "peer";
      const sanitizedPayload = {
        ...payload,
        ...("errorCode" in payload
          ? {
              errorCode: payload.errorCode ? sanitizeDiagnosticCode(payload.errorCode) : undefined,
            }
          : {}),
        ...("requestId" in payload
          ? {
              requestId: sanitizeRelayRequestId(payload.requestId),
            }
          : {}),
      };
      const base = {
        ts: Date.now(),
        role: config.role,
        mode,
        hasRoomCode,
        ...(hasRoomCode ? { roomIdHash: hashRoomCodeForDiagnostics(roomCode) } : {}),
      };
      bus.emit({ ...base, ...sanitizedPayload, mode } as TransportDiagnosticEvent);
    },

    snapshot(): readonly TransportDiagnosticEvent[] {
      return bus.snapshot();
    },

    clear(): void {
      bus.clear();
    },
  };
}

interface RelayPollFailureMeta {
  httpStatus?: number;
  errorCode?: string;
  rttMs?: number;
  requestId?: string;
}

export function buildRelayPollFailedPayload(
  consecutiveErrors: number,
  meta?: RelayPollFailureMeta,
  fallbackHttpStatus?: number,
  terminalStatus?: "offline" | "error",
): Extract<TransportDiagnosticPayload, { kind: "relay_poll_failed" }> {
  const requestId = sanitizeRelayRequestId(meta?.requestId);
  return {
    kind: "relay_poll_failed",
    mode: "relay",
    httpStatus: meta?.httpStatus ?? fallbackHttpStatus,
    errorCode: meta?.errorCode ? sanitizeDiagnosticCode(meta.errorCode) : undefined,
    rttMs: meta?.rttMs,
    ...(requestId ? { requestId } : {}),
    consecutiveErrors,
    ...(terminalStatus ? { terminalStatus } : {}),
  };
}

export interface BaseTransportOptions {
  peerFactory?: PeerFactory;
  broadcastChannelFactory?: BroadcastChannelFactory;
  relayFetch?: FetchLike | null;
  relayEndpoint?: string;
  relayStreamEndpoint?: string;
  relayPollIntervalMs?: number;
  relayStreamHeartbeatPollIntervalMs?: number;
  relayHiddenPollIntervalMs?: number;
  onDiagnostic?: TransportDiagnosticSink;
  diagnosticBufferSize?: number;
}

interface ResolvedTransportOptions {
  peerFactory?: PeerFactory;
  broadcastChannelFactory: BroadcastChannelFactory;
  relayFetch: FetchLike | null;
  relayEndpoint: string;
  relayStreamEndpoint: string;
  relayPollIntervalMs: number;
  relayStreamHeartbeatPollIntervalMs: number;
  relayHiddenPollIntervalMs: number;
  onDiagnostic?: TransportDiagnosticSink;
  diagnosticBufferSize: number;
}

export function resolveTransportOptions(
  options: BaseTransportOptions = {},
): ResolvedTransportOptions {
  const relayEndpoint = options.relayEndpoint ?? RELAY_API_ENDPOINT;
  const relayStreamEndpoint =
    options.relayStreamEndpoint ??
    (relayEndpoint === RELAY_API_ENDPOINT
      ? RELAY_STREAM_API_ENDPOINT
      : `${relayEndpoint.replace(/\/+$/, "")}/stream`);
  return {
    peerFactory: options.peerFactory,
    broadcastChannelFactory: options.broadcastChannelFactory ?? createDefaultBroadcastChannel,
    relayFetch: options.relayFetch !== undefined ? options.relayFetch : createDefaultFetch(),
    relayEndpoint,
    relayStreamEndpoint,
    relayPollIntervalMs: options.relayPollIntervalMs ?? DEFAULT_RELAY_POLL_INTERVAL_MS,
    relayStreamHeartbeatPollIntervalMs:
      options.relayStreamHeartbeatPollIntervalMs ?? DEFAULT_RELAY_STREAM_HEARTBEAT_POLL_INTERVAL_MS,
    relayHiddenPollIntervalMs:
      options.relayHiddenPollIntervalMs ?? DEFAULT_RELAY_HIDDEN_POLL_INTERVAL_MS,
    onDiagnostic: options.onDiagnostic,
    diagnosticBufferSize: options.diagnosticBufferSize ?? DEFAULT_DIAGNOSTIC_BUFFER_SIZE,
  };
}

export function teardownBroadcastChannel(
  channel: BroadcastChannelLike | null,
  closeEnvelope?: BroadcastEnvelope,
): void {
  if (!channel) return;

  if (closeEnvelope) {
    try {
      channel.postMessage(closeEnvelope);
    } catch {
      // benign-catch: ignore postMessage error on closing BroadcastChannel
    }
  }

  channel.onmessage = null;
  try {
    channel.close();
  } catch {
    // benign-catch: ignore close error on already-closed BroadcastChannel
  }
}

export function rememberBoundedId(seenIds: Set<string>, id: string, maxEntries = 500): boolean {
  if (seenIds.has(id)) return false;
  seenIds.add(id);
  if (seenIds.size > maxEntries) {
    const oldest = seenIds.values().next().value;
    if (oldest !== undefined) {
      seenIds.delete(oldest);
    }
  }
  return true;
}

export function pruneAcknowledgedRelayIds(
  pendingAckIds: string[],
  ackBatch: readonly string[],
): string[] {
  if (ackBatch.length === 0) return pendingAckIds;
  const ackedSet = new Set(ackBatch);
  return pendingAckIds.filter((id) => !ackedSet.has(id));
}

export function trackRelayMessageId(
  id: unknown,
  pendingAckIds: string[],
  seenMessageIds: Set<string>,
  maxSeenEntries = 500,
): boolean {
  if (typeof id !== "string" || id.length === 0) {
    return true;
  }
  pendingAckIds.push(id);
  return rememberBoundedId(seenMessageIds, id, maxSeenEntries);
}

interface RelayPollController {
  readonly isInFlight: boolean;
  start(
    pollFn: () => Promise<void>,
    intervalMs: number,
    immediate?: boolean,
    hiddenIntervalMs?: number,
  ): void;
  stop(): void;
  run(task: () => Promise<void>): Promise<void>;
}

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

export function createRelayPollController(): RelayPollController {
  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight = false;
  let activePollFn: (() => Promise<void>) | null = null;
  let activeIntervalMs = 0;
  let activeHiddenIntervalMs = 0;
  let currentScheduledIntervalMs: number | null = null;
  let wasHidden = false;
  let visibilityListener: (() => void) | null = null;

  function clearPollTimer(): void {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    currentScheduledIntervalMs = null;
  }

  function detachVisibilityListener(): void {
    if (visibilityListener && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", visibilityListener);
    }
    visibilityListener = null;
  }

  function getEffectiveIntervalMs(): number {
    if (activeIntervalMs <= 0) return 0;
    if (isDocumentHidden() && activeHiddenIntervalMs > 0) {
      return Math.max(activeIntervalMs, activeHiddenIntervalMs);
    }
    return activeIntervalMs;
  }

  function schedulePollTimer(): void {
    const effectiveMs = getEffectiveIntervalMs();
    if (effectiveMs <= 0 || !activePollFn) {
      clearPollTimer();
      return;
    }
    if (timer !== null && currentScheduledIntervalMs === effectiveMs) {
      return;
    }
    clearPollTimer();
    const pollFn = activePollFn;
    currentScheduledIntervalMs = effectiveMs;
    timer = setInterval(() => {
      void pollFn();
    }, effectiveMs);
  }

  return {
    get isInFlight(): boolean {
      return inFlight;
    },

    start(
      pollFn: () => Promise<void>,
      intervalMs: number,
      immediate = true,
      hiddenIntervalMs?: number,
    ): void {
      clearPollTimer();
      detachVisibilityListener();

      activePollFn = pollFn;
      activeIntervalMs = intervalMs;
      activeHiddenIntervalMs = hiddenIntervalMs ?? 0;
      wasHidden = isDocumentHidden();

      if (intervalMs > 0) {
        schedulePollTimer();
        if (typeof document !== "undefined") {
          visibilityListener = () => {
            const hiddenNow = isDocumentHidden();
            schedulePollTimer();
            if (wasHidden && !hiddenNow && activePollFn) {
              void activePollFn();
            }
            wasHidden = hiddenNow;
          };
          document.addEventListener("visibilitychange", visibilityListener);
        }
      }

      if (immediate) {
        void pollFn();
      }
    },

    stop(): void {
      clearPollTimer();
      detachVisibilityListener();
      activePollFn = null;
      activeIntervalMs = 0;
      activeHiddenIntervalMs = 0;
      wasHidden = false;
      inFlight = false;
    },

    async run(task: () => Promise<void>): Promise<void> {
      if (inFlight) return;
      inFlight = true;
      try {
        await task();
      } finally {
        inFlight = false;
      }
    },
  };
}
