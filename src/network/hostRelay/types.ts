import type { ClientToHostMessage, PeerStatus, RoomState, SanitizedRoomState } from "@/types";
import {
  DEFAULT_HOST_RECONNECT_BASE_DELAY_MS,
  DEFAULT_RELAY_CLIENT_TIMEOUT_MS,
  DEFAULT_RELAY_IDLE_POLL_INTERVAL_MS,
  DEFAULT_RELAY_LIVENESS_SWEEP_INTERVAL_MS,
  DEFAULT_RELAY_LOBBY_GRACE_MS,
  DEFAULT_RELAY_LOBBY_POLL_INTERVAL_MS,
  DEFAULT_RELAY_MAX_CONSECUTIVE_ERRORS,
  DEFAULT_RELAY_RECONNECTING_ERRORS,
  type FetchLike,
  MAX_HOST_RECONNECT_ATTEMPTS,
} from "../protocol";
import type { TransportDiagnosticPayload } from "../transportHelpers";

export type RoomSanitizer = (room: RoomState, peerPlayerId: string | null) => SanitizedRoomState;

export type RelayInboxMessage = {
  id?: string;
  seq: number;
  senderId: string;
  payload: unknown;
};

export type RelayErrorMeta = {
  httpStatus?: number;
  errorCode?: string;
  rttMs?: number;
  requestId?: string;
};

export type RelayHttpMeta = {
  httpStatus?: number;
  rttMs?: number;
  requestId?: string;
};

export interface HostRelayChannelOptions {
  eagerPeerFallback?: boolean;
  relayIdlePollIntervalMs?: number;
  relayLobbyPollIntervalMs?: number;
  relayLobbyGraceMs?: number;
  relayClientTimeoutMs?: number;
  relayLivenessSweepIntervalMs?: number;
  relayReconnectingErrors?: number;
  relayMaxConsecutiveErrors?: number;
  relayMaxConcurrentSends?: number;
  maxRelayRehydrateAttempts?: number;
  relayRehydrateBaseDelayMs?: number;
}

export interface HostRelayChannelDeps extends HostRelayChannelOptions {
  relayFetch: FetchLike | null;
  relayEndpoint: string;
  relayStreamEndpoint: string;
  relayPollIntervalMs: number;
  hasExplicitRelayPollInterval?: boolean;
  relayStreamHeartbeatPollIntervalMs: number;
  relayHiddenPollIntervalMs: number;
  maxHostReconnectAttempts?: number;
  hostReconnectBaseDelayMs?: number;
  isDisposed: () => boolean;
  getRoomCode: () => string;
  getStatus: () => PeerStatus;
  setStatus: (next: PeerStatus) => void;
  isPeerReady: () => boolean;
  hasActivePeer: () => boolean;
  getLatestRoom: () => RoomState | null;
  getLatestSanitizer: () => RoomSanitizer | null;
  setIsResumeMode: (value: boolean) => void;
  onRelayActivated: () => void;
  onFallbackToPeer: (reportFailure: boolean) => void;
  onFlushBroadcast: (room: RoomState, sanitize: RoomSanitizer) => void;
  tryRotateRoomCode: (meta: { httpStatus?: number; rttMs?: number }) => boolean;
  onTerminalRelayConflict: () => void;
  onRelayConflictRotated: () => void;
  onBatchStart?: () => void;
  onBatchEnd?: () => void;
  onClientMessage: (msg: ClientToHostMessage, senderId: string) => void;
  onPeerDisconnected: (playerId: string) => void;
  onHostSuperseded?: (hostEpoch?: number) => void;
  emitDiagnostic: (payload: TransportDiagnosticPayload) => void;
}

export interface HostRelayConfig {
  eagerPeerFallback: boolean;
  relayIdlePollIntervalMs: number;
  relayLobbyPollIntervalMs: number;
  relayLobbyGraceMs: number;
  relayClientTimeoutMs: number;
  relayLivenessSweepIntervalMs: number;
  relayReconnectingErrors: number;
  relayMaxConsecutiveErrors: number;
  relayMaxConcurrentSends: number;
  maxRelayRehydrateAttempts: number;
  relayRehydrateBaseDelayMs: number;
}

export interface HostRelayState {
  relayActive: boolean;
  relaySessionId: number;
  relayOpening: boolean;
  relayHostToken: string;
  relayLastInboxSeq: number;
  relayConsecutiveErrors: number;
  relayRehydrateAttempts: number;
  readonly relaySenderToPlayer: Map<string, string>;
  readonly relayPlayerToSender: Map<string, string>;
  readonly pendingResumeRelaySenders: Map<string, string>;
}

export function normalizeHostRelayConfig(deps: HostRelayChannelDeps): HostRelayConfig {
  const eagerPeerFallback = deps.eagerPeerFallback ?? false;
  const relayIdlePollIntervalMs =
    deps.relayIdlePollIntervalMs ??
    (deps.hasExplicitRelayPollInterval
      ? deps.relayPollIntervalMs
      : DEFAULT_RELAY_IDLE_POLL_INTERVAL_MS);
  const relayLobbyPollIntervalMs =
    deps.relayLobbyPollIntervalMs ??
    Math.min(
      DEFAULT_RELAY_LOBBY_POLL_INTERVAL_MS,
      deps.relayPollIntervalMs,
      relayIdlePollIntervalMs,
    );
  const relayLobbyGraceMs = deps.relayLobbyGraceMs ?? DEFAULT_RELAY_LOBBY_GRACE_MS;
  const relayClientTimeoutMs = deps.relayClientTimeoutMs ?? DEFAULT_RELAY_CLIENT_TIMEOUT_MS;
  const relayLivenessSweepIntervalMs =
    deps.relayLivenessSweepIntervalMs ??
    Math.min(
      DEFAULT_RELAY_LIVENESS_SWEEP_INTERVAL_MS,
      Math.max(100, Math.floor(relayClientTimeoutMs / 4)),
    );
  const relayReconnectingErrors = deps.relayReconnectingErrors ?? DEFAULT_RELAY_RECONNECTING_ERRORS;
  const relayMaxConsecutiveErrors =
    deps.relayMaxConsecutiveErrors ?? DEFAULT_RELAY_MAX_CONSECUTIVE_ERRORS;
  const relayMaxConcurrentSends =
    typeof deps.relayMaxConcurrentSends === "number" &&
    Number.isFinite(deps.relayMaxConcurrentSends)
      ? Math.max(1, Math.floor(deps.relayMaxConcurrentSends))
      : 6;
  const maxRelayRehydrateAttempts =
    deps.maxRelayRehydrateAttempts ?? deps.maxHostReconnectAttempts ?? MAX_HOST_RECONNECT_ATTEMPTS;
  const relayRehydrateBaseDelayMs =
    deps.relayRehydrateBaseDelayMs ??
    deps.hostReconnectBaseDelayMs ??
    DEFAULT_HOST_RECONNECT_BASE_DELAY_MS;

  return {
    eagerPeerFallback,
    relayIdlePollIntervalMs,
    relayLobbyPollIntervalMs,
    relayLobbyGraceMs,
    relayClientTimeoutMs,
    relayLivenessSweepIntervalMs,
    relayReconnectingErrors,
    relayMaxConsecutiveErrors,
    relayMaxConcurrentSends,
    maxRelayRehydrateAttempts,
    relayRehydrateBaseDelayMs,
  };
}

export function createHostRelayState(): HostRelayState {
  return {
    relayActive: false,
    relaySessionId: 0,
    relayOpening: false,
    relayHostToken: "",
    relayLastInboxSeq: 0,
    relayConsecutiveErrors: 0,
    relayRehydrateAttempts: 0,
    relaySenderToPlayer: new Map<string, string>(),
    relayPlayerToSender: new Map<string, string>(),
    pendingResumeRelaySenders: new Map<string, string>(),
  };
}
