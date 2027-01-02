/**
 * Wire protocol constants, PeerJS structural adapters, and BroadcastChannel envelope helpers.
 */

import { classifyErrorKind } from "@/telemetry/diagnostics";
import type { ClientToHostMessage, HostToClientMessage } from "@/types";
import { isSafeIdentifier } from "@/types";
import { isValidRoomCode, sanitizeRoomCode } from "@/typesValidators";
import { isValidClientMessage, isValidHostMessage } from "@/typesWire";
import { SAFE_REQUEST_ID_REGEX } from "../../shared/telemetry.js";

export {
  CUSTOM_RULE_PRESETS_STORAGE_KEY,
  DAILY_CHALLENGE_STORAGE_KEY,
  getCustomRulePresetsStorageKey,
  getDailyChallengeStorageKey,
  getSoloCareerStatsStorageKey,
  HOME_COUNTRY_STORAGE_KEY,
  HOST_SESSION_STORAGE_KEY,
  HOST_SETTINGS_STORAGE_KEY,
  INVALID_REJOIN_REASON,
  PLAYER_AVATAR_STORAGE_KEY,
  PLAYER_PROFILE_STORAGE_KEY,
  PLAYER_SESSION_STORAGE_KEY,
  PWA_INSTALL_DISMISS_COOLDOWN_MS,
  PWA_INSTALL_DISMISSED_AT_STORAGE_KEY,
  SOLO_CAREER_STATS_STORAGE_KEY,
  SOLO_NICKNAME_STORAGE_KEY,
  UI_LANG_STORAGE_KEY,
} from "./storageKeys";

const PEER_ID_PREFIX = "namesis-";
export const BROADCAST_CHANNEL_NAME = "namesis_channel_v2";
export const RELAY_API_ENDPOINT = "/api/room";
export const RELAY_STREAM_API_ENDPOINT = "/api/room/stream";
export const DEFAULT_RELAY_POLL_INTERVAL_MS = 750;
export const DEFAULT_RELAY_STREAM_HEARTBEAT_POLL_INTERVAL_MS = 10_000;
export const DEFAULT_RELAY_STREAM_INACTIVITY_TIMEOUT_MS = 45_000;
export const DEFAULT_RELAY_LOBBY_POLL_INTERVAL_MS = 500;
export const DEFAULT_RELAY_LOBBY_GRACE_MS = 120_000;
export const DEFAULT_RELAY_HANDSHAKE_POLL_INTERVAL_MS = 200;
export const DEFAULT_RELAY_HANDSHAKE_FAST_WINDOW_MS = 3_000;
export const DEFAULT_RELAY_IDLE_POLL_INTERVAL_MS = 3000;
export const DEFAULT_RELAY_HIDDEN_POLL_INTERVAL_MS = 4_000;
export const DEFAULT_RELAY_CLIENT_TIMEOUT_MS = 12_000;
export const DEFAULT_RELAY_LIVENESS_SWEEP_INTERVAL_MS = 2_000;
export const DEFAULT_RELAY_RECONNECTING_ERRORS = 2;
export const DEFAULT_RELAY_MAX_CONSECUTIVE_ERRORS = 5;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type TransportMode = "local" | "relay" | "peer";
export type TransportRole = "host" | "client";

interface TransportDiagnosticBase {
  readonly ts: number;
  readonly role: TransportRole;
  readonly mode: TransportMode;
  readonly hasRoomCode: boolean;
  readonly roomIdHash?: string;
}

export type TransportFallbackReason =
  | "relay_network_error"
  | "relay_http_error"
  | "relay_non_json"
  | "relay_invalid_response"
  | "relay_unavailable";

export type TransportOfflineReason =
  | "connection_lost"
  | "room_closed"
  | "connect_timeout"
  | "kicked"
  | "relay_open_failed"
  | "relay_poll_failed"
  | "relay_room_not_found"
  | "peer_disconnected"
  | "peer_closed"
  | "peer_error"
  | "peer_init_failed"
  | "host_reconnect_exhausted"
  | "host_superseded"
  | "heartbeat_timeout";

type RelayActionKind =
  | "host_open"
  | "host_poll"
  | "host_send"
  | "host_broadcast"
  | "host_broadcast_reaction"
  | "host_transfer"
  | "host_leave"
  | "host_close"
  | "client_send"
  | "client_poll";

type HostFailoverAction =
  "host_transfer" | "host_leave" | "host_promotion" | "host_migrating" | "host_migration_resolved";

type TransportErrorStage =
  | "broadcast_send"
  | "broadcast_probe"
  | "peer_send"
  | "peer_connect"
  | "peer_init"
  | "peer_signaling_reconnect";

export type IceConnectionStateValue =
  "new" | "checking" | "connected" | "completed" | "failed" | "disconnected" | "closed";

export type IceGatheringStateValue = "new" | "gathering" | "complete";

export type PeerConnectionStateValue =
  "new" | "connecting" | "connected" | "disconnected" | "failed" | "closed";

export type SignalingStateValue =
  | "stable"
  | "have-local-offer"
  | "have-remote-offer"
  | "have-local-pranswer"
  | "have-remote-pranswer"
  | "closed";

export type IceCandidateTypeValue = "host" | "srflx" | "prflx" | "relay";
export type IceCandidateProtocolValue = "udp" | "tcp";

export interface IceStateSnapshot {
  readonly iceConnectionState?: IceConnectionStateValue;
  readonly iceGatheringState?: IceGatheringStateValue;
  readonly connectionState?: PeerConnectionStateValue;
  readonly signalingState?: SignalingStateValue;
}

export interface HostPromotionPayload {
  readonly hostToken: string;
  readonly hostEpoch: number;
  readonly promotedPlayerId: string;
  readonly baseRoom: {
    readonly room: Record<string, unknown>;
    readonly serverNow: number;
  };
  readonly playerSubmissions: Record<string, unknown>;
  readonly senderToPlayer: Record<string, string>;
  readonly demotedPlayerId?: string;
  readonly demotedReconnectToken?: string;
}

export type HostTransferResult =
  | {
      readonly ok: true;
      readonly demotedPlayerId?: string;
      readonly demotedReconnectToken?: string;
    }
  | { readonly ok: false };

export type TransportDiagnosticEvent =
  | (TransportDiagnosticBase & {
      readonly kind: "fallback_to_peer";
      readonly reason: TransportFallbackReason;
      readonly httpStatus?: number;
      readonly rttMs?: number;
      readonly requestId?: string;
    })
  | (TransportDiagnosticBase & {
      readonly kind: "relay_open_failed";
      readonly httpStatus?: number;
      readonly errorCode?: string;
      readonly rttMs?: number;
      readonly requestId?: string;
      readonly terminalStatus?: "offline" | "error";
    })
  | (TransportDiagnosticBase & {
      readonly kind: "relay_poll_failed";
      readonly httpStatus?: number;
      readonly errorCode?: string;
      readonly rttMs?: number;
      readonly requestId?: string;
      readonly consecutiveErrors: number;
      readonly terminalStatus?: "offline" | "error";
    })
  | (TransportDiagnosticBase & {
      readonly kind: "relay_write_failed";
      readonly action: RelayActionKind;
      readonly httpStatus?: number;
      readonly errorCode?: string;
      readonly rttMs?: number;
      readonly requestId?: string;
    })
  | (TransportDiagnosticBase & {
      readonly kind: "host_failover";
      readonly action: HostFailoverAction;
      readonly ok: boolean;
      readonly reason?: string;
      readonly httpStatus?: number;
      readonly errorCode?: string;
      readonly rttMs?: number;
      readonly requestId?: string;
    })
  | (TransportDiagnosticBase &
      IceStateSnapshot & {
        readonly kind: "peer_error";
        readonly source: "peer" | "connection";
        readonly peerErrorType: string;
        readonly reconnectCount?: number;
        readonly terminal?: boolean;
      })
  | (TransportDiagnosticBase & {
      readonly kind: "join_rejected";
      readonly errorCode?: string;
      readonly reason?: string;
    })
  | (TransportDiagnosticBase & {
      readonly kind: "peer_unavailable_retry";
      readonly attempt: number;
      readonly maxAttempts: number;
      readonly delayMs: number;
      readonly peerErrorType: string;
    })
  | (TransportDiagnosticBase & {
      readonly kind: "room_rotation";
      readonly reason: "unavailable-id" | "relay_conflict";
      readonly attempt: number;
      readonly maxAttempts: number;
      readonly httpStatus?: number;
      readonly rttMs?: number;
    })
  | (TransportDiagnosticBase &
      IceStateSnapshot & {
        readonly kind: "connect_timeout";
        readonly timeoutMs: number;
        readonly reconnectCount: number;
      })
  | (TransportDiagnosticBase & {
      readonly kind: "reconnect_attempt";
      readonly attempt: number;
      readonly maxAttempts: number;
      readonly delayMs: number;
      readonly manual?: boolean;
    })
  | (TransportDiagnosticBase &
      IceStateSnapshot & {
        readonly kind: "offline";
        readonly reason: TransportOfflineReason;
        readonly reconnectCount?: number;
        readonly peerErrorType?: string;
        readonly httpStatus?: number;
        readonly errorCode?: string;
        readonly rttMs?: number;
        readonly requestId?: string;
      })
  | (TransportDiagnosticBase &
      IceStateSnapshot & {
        readonly kind: "signaling_disconnected";
        readonly peerDestroyed?: boolean;
        readonly dataChannelOpen?: boolean;
        readonly relayActive?: boolean;
        readonly reconnectCount?: number;
      })
  | (TransportDiagnosticBase &
      IceStateSnapshot & {
        readonly kind: "ice_candidate_pair";
        readonly localCandidateType?: IceCandidateTypeValue;
        readonly remoteCandidateType?: IceCandidateTypeValue;
        readonly candidateProtocol?: IceCandidateProtocolValue;
      })
  | (TransportDiagnosticBase & {
      readonly kind: "transport_error";
      readonly failureStage: TransportErrorStage;
      readonly errorKind: string;
      readonly level?: "debug" | "warn" | "error";
    })
  | (TransportDiagnosticBase & {
      readonly kind: "heartbeat_rtt";
      readonly rttMs: number;
    })
  | (TransportDiagnosticBase & {
      readonly kind: "relay_rtt";
      readonly action: RelayActionKind;
      readonly rttMs: number;
      readonly ok: boolean;
      readonly httpStatus?: number;
    });

export type TransportDiagnosticSink = (event: TransportDiagnosticEvent) => void;

interface RelayJsonResult {
  readonly response: Response | null;
  readonly rttMs: number;
  readonly httpStatus?: number;
  readonly requestId?: string;
  readonly errorCode?: string;
  readonly errorKind?: string;
}

const SAFE_RELAY_ERROR_CODE_RE = /^[A-Za-z0-9_-]{1,48}$/;

function sanitizeRelayErrorCode(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return SAFE_RELAY_ERROR_CODE_RE.test(trimmed) ? trimmed : undefined;
}

export function sanitizeRelayRequestId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 && SAFE_REQUEST_ID_REGEX.test(trimmed) ? trimmed : undefined;
}

function createRelayRequestId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `req_${crypto.randomUUID()}`;
    }
    if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
      const bytes = new Uint8Array(12);
      crypto.getRandomValues(bytes);
      return `req_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
    }
  } catch {
    // benign-catch: crypto unavailable in restricted environments; fall back to Math.random
  }
  return `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function createDefaultFetch(): FetchLike | null {
  // Keep unit tests hermetic unless relayFetch is explicitly injected
  if (typeof process !== "undefined" && process.env?.["VITEST"]) {
    return null;
  }
  if (typeof globalThis.fetch !== "function") {
    return null;
  }
  return (input: string, init?: RequestInit) => globalThis.fetch(input, init);
}

export async function postRelayJsonWithTiming(
  relayFetch: FetchLike | null,
  endpoint: string,
  payload: Record<string, unknown>,
): Promise<RelayJsonResult> {
  const startedAt = Date.now();
  if (!relayFetch) {
    return { response: null, rttMs: 0 };
  }
  const clientRequestId = createRelayRequestId();
  try {
    const response = await relayFetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Request-Id": clientRequestId,
      },
      body: JSON.stringify(payload),
    });
    const rttMs = Math.max(0, Date.now() - startedAt);
    const responseRequestId =
      typeof response.headers?.get === "function"
        ? sanitizeRelayRequestId(response.headers.get("x-request-id"))
        : undefined;
    let errorCode: string | undefined;
    if (!response.ok) {
      try {
        if (typeof response.text === "function") {
          const rawText = await response.text();
          let parsedJson: unknown;
          let jsonParseError: unknown = null;
          let hasParsedJson = false;
          try {
            parsedJson = JSON.parse(rawText);
            hasParsedJson = true;
            if (parsedJson && typeof parsedJson === "object" && !Array.isArray(parsedJson)) {
              errorCode = sanitizeRelayErrorCode((parsedJson as { error?: unknown }).error);
            }
          } catch (parseErr) {
            jsonParseError = parseErr;
          }
          Object.defineProperty(response, "json", {
            configurable: true,
            value: () =>
              hasParsedJson ? Promise.resolve(parsedJson) : Promise.reject(jsonParseError),
          });
          Object.defineProperty(response, "text", {
            configurable: true,
            value: () => Promise.resolve(rawText),
          });
        } else if (typeof response.clone === "function") {
          const cloned = response.clone();
          if (typeof cloned.json === "function") {
            const errBody = (await cloned.json()) as { error?: unknown } | null;
            if (errBody && typeof errBody === "object" && !Array.isArray(errBody)) {
              errorCode = sanitizeRelayErrorCode(errBody.error);
            }
          }
        }
      } catch {
        // benign-catch: non-JSON or unreadable error response body leaves errorCode undefined
      }
    }
    return {
      response,
      rttMs,
      httpStatus: typeof response.status === "number" ? response.status : undefined,
      requestId: responseRequestId ?? clientRequestId,
      ...(errorCode ? { errorCode } : {}),
    };
  } catch (err) {
    const rttMs = Math.max(0, Date.now() - startedAt);
    return {
      response: null,
      rttMs,
      requestId: clientRequestId,
      errorKind: classifyErrorKind(err),
    };
  }
}

export async function postRelayJson(
  relayFetch: FetchLike | null,
  endpoint: string,
  payload: Record<string, unknown>,
): Promise<Response | null> {
  const { response } = await postRelayJsonWithTiming(relayFetch, endpoint, payload);
  return response;
}

export const MAX_UNAVAILABLE_ID_RETRIES = 3;
export const MAX_HOST_RECONNECT_ATTEMPTS = 5;
export const DEFAULT_HOST_RECONNECT_BASE_DELAY_MS = 1000;
export const MAX_CLIENT_RECONNECT_ATTEMPTS = 3;
export const MAX_PEER_UNAVAILABLE_RETRIES = 2;
export const DEFAULT_PEER_UNAVAILABLE_RETRY_DELAY_MS = 1200;
export const DEFAULT_RECONNECT_BASE_DELAY_MS = 1000;
export const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
export const DEFAULT_LOCAL_PROBE_TIMEOUT_MS = 30;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 5000;
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 12_000;
export const DEFAULT_KICK_CLOSE_DELAY_MS = 60;
const DEFAULT_PEER_PING_INTERVAL_MS = 5000;

/**
 * Reliable multi-provider STUN servers.
 * Overrides PeerJS 1.5's default iceServers which include dead NXDOMAIN
 * `eu-0.turn.peerjs.com` / `us-0.turn.peerjs.com` entries that stall ICE gathering.
 */
const DEFAULT_ICE_SERVERS: ReadonlyArray<{ urls: string | string[] }> = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
  { urls: "stun:stun2.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
];

export interface PeerErrorLike {
  type?: string;
  message?: string;
}

export interface PeerConnectionLike {
  readonly iceConnectionState?: string;
  readonly iceGatheringState?: string;
  readonly connectionState?: string;
  readonly signalingState?: string;
  addEventListener?(type: string, listener: () => void): void;
  removeEventListener?(type: string, listener: () => void): void;
  getStats?(): Promise<unknown>;
}

export interface DataConnectionLike {
  readonly peer?: string;
  readonly open: boolean;
  readonly peerConnection?: PeerConnectionLike | null;
  send(data: unknown): void;
  close(): void;
  on(event: "open", cb: () => void): unknown;
  on(event: "data", cb: (data: unknown) => void): unknown;
  on(event: "close", cb: () => void): unknown;
  on(event: "error", cb: (err: PeerErrorLike) => void): unknown;
}

export interface PeerLike {
  readonly id?: string;
  readonly destroyed?: boolean;
  readonly disconnected?: boolean;
  connect(
    peerId: string,
    options?: { reliable?: boolean; serialization?: string },
  ): DataConnectionLike;
  reconnect?: () => void;
  destroy(): void;
  on(event: "open", cb: (id: string) => void): unknown;
  on(event: "connection", cb: (conn: DataConnectionLike) => void): unknown;
  on(event: "disconnected", cb: (id?: string) => void): unknown;
  on(event: "close", cb: () => void): unknown;
  on(event: "error", cb: (err: PeerErrorLike) => void): unknown;
}

export type PeerFactory = (id?: string) => PeerLike | Promise<PeerLike>;

export interface BroadcastChannelMessageEventLike {
  data: unknown;
}

export interface BroadcastChannelLike {
  readonly name: string;
  onmessage: ((ev: BroadcastChannelMessageEventLike) => void) | null;
  postMessage(message: unknown): void;
  close(): void;
}

export type BroadcastChannelFactory = (name: string) => BroadcastChannelLike | null;

export type BroadcastEnvelope =
  | {
      channel: typeof BROADCAST_CHANNEL_NAME;
      roomCode: string;
      direction: "probe";
      senderId: string;
    }
  | {
      channel: typeof BROADCAST_CHANNEL_NAME;
      roomCode: string;
      direction: "probe_ack";
      targetId: string;
    }
  | {
      channel: typeof BROADCAST_CHANNEL_NAME;
      roomCode: string;
      direction: "c2h";
      senderId: string;
      payload: ClientToHostMessage;
    }
  | {
      channel: typeof BROADCAST_CHANNEL_NAME;
      roomCode: string;
      direction: "h2c";
      targetId: string;
      payload: HostToClientMessage;
    }
  | {
      channel: typeof BROADCAST_CHANNEL_NAME;
      roomCode: string;
      direction: "host_closed";
    }
  | {
      channel: typeof BROADCAST_CHANNEL_NAME;
      roomCode: string;
      direction: "tab_closed";
      senderId: string;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyId(value: unknown): value is string {
  return isSafeIdentifier(value, 2, 128);
}

export function isValidBroadcastEnvelope(value: unknown): value is BroadcastEnvelope {
  if (!isRecord(value)) return false;
  if (value["channel"] !== BROADCAST_CHANNEL_NAME) return false;
  if (typeof value["roomCode"] !== "string" || !isValidRoomCode(value["roomCode"])) return false;

  switch (value["direction"]) {
    case "probe":
    case "tab_closed":
      return isNonEmptyId(value["senderId"]);
    case "probe_ack":
      return isNonEmptyId(value["targetId"]);
    case "c2h":
      return isNonEmptyId(value["senderId"]) && isValidClientMessage(value["payload"]);
    case "h2c":
      return isNonEmptyId(value["targetId"]) && isValidHostMessage(value["payload"]);
    case "host_closed":
      return true;
    default:
      return false;
  }
}

export function peerIdForRoom(roomCode: string): string {
  return `${PEER_ID_PREFIX}${sanitizeRoomCode(roomCode)}`;
}

export function createUniqueSenderId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `tab_${crypto.randomUUID()}`;
  }
  return `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

type PeerConstructor = typeof import("peerjs").default;

let peerConstructorPromise: Promise<PeerConstructor> | null = null;

function loadPeerConstructor(): Promise<PeerConstructor> {
  if (!peerConstructorPromise) {
    peerConstructorPromise = import("peerjs")
      .then((mod) => mod.default)
      .catch((err) => {
        peerConstructorPromise = null;
        throw err;
      });
  }
  return peerConstructorPromise;
}

/**
 * Warms up the deferred `peerjs` chunk in parallel with host/party startup so
 * `createDefaultPeer` resolves without an extra serial network hop.
 */
export function prefetchPeerConstructor(): void {
  void loadPeerConstructor().catch(() => {
    // benign-catch: best-effort peerjs prefetch; createDefaultPeer surfaces real load errors
  });
}

export async function createDefaultPeer(id?: string): Promise<PeerLike> {
  const PeerCtor = await loadPeerConstructor();
  const isSecure =
    typeof window !== "undefined" && window.location ? window.location.protocol === "https:" : true;
  const peerOptions = {
    debug: 0,
    secure: isSecure,
    pingInterval: DEFAULT_PEER_PING_INTERVAL_MS,
    config: {
      iceServers: DEFAULT_ICE_SERVERS.map((entry) => ({ ...entry })),
    },
  };
  if (id) {
    return new PeerCtor(id, peerOptions) as unknown as PeerLike;
  }
  return new PeerCtor(peerOptions) as unknown as PeerLike;
}

export function createDefaultBroadcastChannel(name: string): BroadcastChannelLike | null {
  if (typeof BroadcastChannel === "undefined") {
    return null;
  }
  try {
    return new BroadcastChannel(name) as unknown as BroadcastChannelLike;
  } catch {
    // benign-catch: BroadcastChannel unavailable in restricted browser contexts
    return null;
  }
}
