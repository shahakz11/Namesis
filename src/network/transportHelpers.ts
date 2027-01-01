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
  type DataConnectionLike,
  DEFAULT_RELAY_HIDDEN_POLL_INTERVAL_MS,
  DEFAULT_RELAY_POLL_INTERVAL_MS,
  DEFAULT_RELAY_STREAM_HEARTBEAT_POLL_INTERVAL_MS,
  type FetchLike,
  type IceCandidateProtocolValue,
  type IceCandidateTypeValue,
  type IceConnectionStateValue,
  type IceGatheringStateValue,
  type IceStateSnapshot,
  type PeerConnectionLike,
  type PeerConnectionStateValue,
  type PeerFactory,
  RELAY_API_ENDPOINT,
  RELAY_STREAM_API_ENDPOINT,
  type SignalingStateValue,
  sanitizeRelayRequestId,
  type TransportDiagnosticEvent,
  type TransportDiagnosticSink,
  type TransportMode,
  type TransportRole,
} from "./protocol";

const DEFAULT_DIAGNOSTIC_BUFFER_SIZE = 100;

const SAFE_DIAGNOSTIC_CODE_RE = /^[A-Za-z0-9_-]{1,48}$/;

const VALID_ICE_CONNECTION_STATES: ReadonlySet<string> = new Set<IceConnectionStateValue>([
  "new",
  "checking",
  "connected",
  "completed",
  "failed",
  "disconnected",
  "closed",
]);

const VALID_ICE_GATHERING_STATES: ReadonlySet<string> = new Set<IceGatheringStateValue>([
  "new",
  "gathering",
  "complete",
]);

const VALID_PEER_CONNECTION_STATES: ReadonlySet<string> = new Set<PeerConnectionStateValue>([
  "new",
  "connecting",
  "connected",
  "disconnected",
  "failed",
  "closed",
]);

const VALID_SIGNALING_STATES: ReadonlySet<string> = new Set<SignalingStateValue>([
  "stable",
  "have-local-offer",
  "have-remote-offer",
  "have-local-pranswer",
  "have-remote-pranswer",
  "closed",
]);

const VALID_ICE_CANDIDATE_TYPES: ReadonlySet<string> = new Set<IceCandidateTypeValue>([
  "host",
  "srflx",
  "prflx",
  "relay",
]);

const VALID_ICE_CANDIDATE_PROTOCOLS: ReadonlySet<string> = new Set<IceCandidateProtocolValue>([
  "udp",
  "tcp",
]);

function normalizeEnumValue<T extends string>(
  raw: unknown,
  allowed: ReadonlySet<string>,
): T | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase();
  return allowed.has(normalized) ? (normalized as T) : undefined;
}

export function sanitizeIceCandidateType(raw: unknown): IceCandidateTypeValue | undefined {
  return normalizeEnumValue<IceCandidateTypeValue>(raw, VALID_ICE_CANDIDATE_TYPES);
}

export function sanitizeIceCandidateProtocol(raw: unknown): IceCandidateProtocolValue | undefined {
  return normalizeEnumValue<IceCandidateProtocolValue>(raw, VALID_ICE_CANDIDATE_PROTOCOLS);
}

export function sanitizeIceStateSnapshot(
  raw: Partial<Record<keyof IceStateSnapshot, unknown>> | null | undefined,
): IceStateSnapshot {
  if (!raw || typeof raw !== "object") {
    return {};
  }
  const iceConnectionState = normalizeEnumValue<IceConnectionStateValue>(
    raw.iceConnectionState,
    VALID_ICE_CONNECTION_STATES,
  );
  const iceGatheringState = normalizeEnumValue<IceGatheringStateValue>(
    raw.iceGatheringState,
    VALID_ICE_GATHERING_STATES,
  );
  const connectionState = normalizeEnumValue<PeerConnectionStateValue>(
    raw.connectionState,
    VALID_PEER_CONNECTION_STATES,
  );
  const signalingState = normalizeEnumValue<SignalingStateValue>(
    raw.signalingState,
    VALID_SIGNALING_STATES,
  );
  return {
    ...(iceConnectionState ? { iceConnectionState } : {}),
    ...(iceGatheringState ? { iceGatheringState } : {}),
    ...(connectionState ? { connectionState } : {}),
    ...(signalingState ? { signalingState } : {}),
  };
}

export function hasIceStateSnapshot(snapshot: IceStateSnapshot): boolean {
  return (
    snapshot.iceConnectionState !== undefined ||
    snapshot.iceGatheringState !== undefined ||
    snapshot.connectionState !== undefined ||
    snapshot.signalingState !== undefined
  );
}

function getPeerConnection(conn: DataConnectionLike | null | undefined): PeerConnectionLike | null {
  if (!conn) return null;
  try {
    const pc = conn.peerConnection;
    return pc && typeof pc === "object" ? pc : null;
  } catch {
    // benign-catch: defensive access for exotic or closed DataConnection wrappers
    return null;
  }
}

function safeReadPeerConnectionField(
  pc: PeerConnectionLike,
  field: keyof IceStateSnapshot,
): unknown {
  try {
    return pc[field];
  } catch {
    // benign-catch: defensive property read for browsers or mocks missing RTCPeerConnection getters
    return undefined;
  }
}

export function readPeerConnectionIceSnapshot(
  conn: DataConnectionLike | null | undefined,
): IceStateSnapshot {
  const pc = getPeerConnection(conn);
  if (!pc) {
    return {};
  }
  return sanitizeIceStateSnapshot({
    iceConnectionState: safeReadPeerConnectionField(pc, "iceConnectionState"),
    iceGatheringState: safeReadPeerConnectionField(pc, "iceGatheringState"),
    connectionState: safeReadPeerConnectionField(pc, "connectionState"),
    signalingState: safeReadPeerConnectionField(pc, "signalingState"),
  });
}

export function hasPeerConnectionGetStats(conn: DataConnectionLike | null | undefined): boolean {
  const pc = getPeerConnection(conn);
  if (!pc) return false;
  try {
    return typeof pc.getStats === "function";
  } catch {
    // benign-catch: defensive check for hostile or closed peerConnection wrappers
    return false;
  }
}

interface IceCandidatePairSummary {
  readonly localCandidateType?: IceCandidateTypeValue;
  readonly remoteCandidateType?: IceCandidateTypeValue;
  readonly candidateProtocol?: IceCandidateProtocolValue;
}

function collectStatsEntries(report: unknown): Record<string, unknown>[] {
  if (!report || typeof report !== "object") {
    return [];
  }
  const entries: Record<string, unknown>[] = [];
  const pushEntry = (val: unknown): void => {
    if (val && typeof val === "object" && !Array.isArray(val)) {
      entries.push(val as Record<string, unknown>);
    }
  };
  try {
    if (typeof (report as { forEach?: unknown }).forEach === "function") {
      (report as { forEach: (cb: (val: unknown) => void) => void }).forEach((val) => {
        pushEntry(val);
      });
      return entries;
    }
    if (Symbol.iterator in (report as object)) {
      for (const item of report as Iterable<unknown>) {
        if (Array.isArray(item) && item.length >= 2) {
          pushEntry(item[1]);
        } else {
          pushEntry(item);
        }
      }
      return entries;
    }
  } catch {
    // benign-catch: non-standard RTCStatsReport iterator should fail silently
    return [];
  }
  return entries;
}

export async function readSelectedCandidatePairSummary(
  conn: DataConnectionLike | null | undefined,
): Promise<IceCandidatePairSummary | null> {
  const pc = getPeerConnection(conn);
  if (!pc) return null;

  let statsReport: unknown;
  try {
    if (typeof pc.getStats !== "function") {
      return null;
    }
    statsReport = await pc.getStats();
  } catch {
    // benign-catch: one-shot getStats() failure must never disrupt connection setup
    return null;
  }

  const entries = collectStatsEntries(statsReport);
  if (entries.length === 0) {
    return null;
  }

  const pairsById = new Map<string, Record<string, unknown>>();
  const localCandidatesById = new Map<string, Record<string, unknown>>();
  const remoteCandidatesById = new Map<string, Record<string, unknown>>();
  let transportSelectedPairId: string | undefined;
  let fallbackSelectedPair: Record<string, unknown> | undefined;
  let fallbackNominatedSucceededPair: Record<string, unknown> | undefined;
  let fallbackSucceededPair: Record<string, unknown> | undefined;

  for (const entry of entries) {
    const type = typeof entry["type"] === "string" ? entry["type"] : "";
    const id = typeof entry["id"] === "string" ? entry["id"] : "";
    if (type === "transport") {
      if (
        !transportSelectedPairId &&
        typeof entry["selectedCandidatePairId"] === "string" &&
        entry["selectedCandidatePairId"].length > 0
      ) {
        transportSelectedPairId = entry["selectedCandidatePairId"];
      }
    } else if (type === "candidate-pair") {
      if (id) {
        pairsById.set(id, entry);
      }
      if (entry["selected"] === true && !fallbackSelectedPair) {
        fallbackSelectedPair = entry;
      } else if (
        entry["state"] === "succeeded" &&
        entry["nominated"] === true &&
        !fallbackNominatedSucceededPair
      ) {
        fallbackNominatedSucceededPair = entry;
      } else if (entry["state"] === "succeeded" && !fallbackSucceededPair) {
        fallbackSucceededPair = entry;
      }
    } else if (type === "local-candidate" && id) {
      localCandidatesById.set(id, entry);
    } else if (type === "remote-candidate" && id) {
      remoteCandidatesById.set(id, entry);
    }
  }

  const selectedPair =
    (transportSelectedPairId ? pairsById.get(transportSelectedPairId) : undefined) ??
    fallbackSelectedPair ??
    fallbackNominatedSucceededPair ??
    fallbackSucceededPair;

  if (!selectedPair) {
    return null;
  }

  const localId =
    typeof selectedPair["localCandidateId"] === "string" ? selectedPair["localCandidateId"] : "";
  const remoteId =
    typeof selectedPair["remoteCandidateId"] === "string" ? selectedPair["remoteCandidateId"] : "";
  const localCandidate = localId ? localCandidatesById.get(localId) : undefined;
  const remoteCandidate = remoteId ? remoteCandidatesById.get(remoteId) : undefined;

  const localCandidateType = sanitizeIceCandidateType(localCandidate?.["candidateType"]);
  const remoteCandidateType = sanitizeIceCandidateType(remoteCandidate?.["candidateType"]);
  const candidateProtocol =
    sanitizeIceCandidateProtocol(localCandidate?.["protocol"]) ??
    sanitizeIceCandidateProtocol(remoteCandidate?.["protocol"]);

  if (!localCandidateType && !remoteCandidateType && !candidateProtocol) {
    return null;
  }

  return {
    ...(localCandidateType ? { localCandidateType } : {}),
    ...(remoteCandidateType ? { remoteCandidateType } : {}),
    ...(candidateProtocol ? { candidateProtocol } : {}),
  };
}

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

export type TransportDiagnosticPayload = TransportDiagnosticEvent extends infer E
  ? E extends TransportDiagnosticEvent
    ? Omit<E, "ts" | "role" | "hasRoomCode" | "roomIdHash">
    : never
  : never;

export type TransportDiagnosticPayloadWithOptionalMode = TransportDiagnosticEvent extends infer E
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

export function resolveBoundPlayerForSender(
  activeSenderToPlayer: ReadonlyMap<string, string>,
  pendingResumePlayerToSender: ReadonlyMap<string, string>,
  senderId: string,
): string | undefined {
  const activePlayerId = activeSenderToPlayer.get(senderId);
  if (activePlayerId !== undefined) {
    return activePlayerId;
  }
  for (const [playerId, pendingSenderId] of pendingResumePlayerToSender.entries()) {
    if (pendingSenderId === senderId) {
      return playerId;
    }
  }
  return undefined;
}

export function withOptionalAckIds<T extends Record<string, unknown>>(
  payload: T,
  pendingAckIds: readonly string[],
): T & { ackIds?: string[] } {
  return pendingAckIds.length > 0 ? { ...payload, ackIds: pendingAckIds.slice() } : payload;
}
