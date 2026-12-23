/**
 * Networking & Multiplayer Sync module contract (Wave 2 `network` implementation target).
 *
 * Covers:
 * - Host-authoritative PeerJS transport with `unavailable-id` retry & bound `conn -> playerId` map
 * - Client PeerJS transport with automatic backoff reconnection & host-disconnect signaling
 * - Same-browser multi-tab BroadcastChannel + TTL-cleaned localStorage fallback
 * - Session persistence in `sessionStorage` so mobile refreshes rejoin seamlessly
 */

import type {
  HostToClientMessage,
  PeerStatus,
  RoomState,
  SanitizedRoomState,
} from "@/types";

export const NETWORK_MODULE_READY = true;

export type RoomSanitizer = (
  room: RoomState,
  peerPlayerId: string | null,
) => SanitizedRoomState;

export interface JoinDecision {
  accepted: boolean;
  assignedNickname?: string;
  reason?: string;
  room?: SanitizedRoomState;
}

export interface HostTransportCallbacks {
  onPeerStatusChange: (status: PeerStatus, roomCode: string) => void;
  onClientJoin: (playerId: string, nickname: string, isRejoin: boolean) => JoinDecision;
  onClientSubmit: (playerId: string, round: number, guess: string) => void;
  onClientLeave: (playerId: string) => void;
  onPeerDisconnected: (playerId: string) => void;
  onRoomCodeChanged?: (newCode: string) => void;
}

export interface HostTransport {
  readonly status: PeerStatus;
  readonly roomCode: string;
  start(initialCode: string): void;
  broadcast(room: RoomState, sanitize: RoomSanitizer): void;
  kickPeer(playerId: string, reason?: string): void;
  dispose(): void;
}

export interface ClientTransportCallbacks {
  onStatusChange: (status: PeerStatus) => void;
  onRoomSync: (room: SanitizedRoomState, serverNow: number) => void;
  onJoinAck: (msg: Extract<HostToClientMessage, { type: "JOIN_ACK" }>) => void;
  onKicked: (reason?: string) => void;
  onError: (code: string, message: string) => void;
  onHostDisconnected: () => void;
}

export interface ClientTransport {
  readonly status: PeerStatus;
  readonly isLocalTab: boolean;
  connect(roomCode: string, playerId: string, nickname: string, isRejoin?: boolean): void;
  submitGuess(round: number, guess: string): boolean;
  leave(): void;
  dispose(): void;
}

export interface SavedPlayerSession {
  playerId: string;
  roomCode: string;
  nickname: string;
  savedAt: number;
}

export function savePlayerSession(_session: SavedPlayerSession): void {
  // Implemented in Wave 2
}

export function loadPlayerSession(): SavedPlayerSession | null {
  return null;
}

export function clearPlayerSession(): void {
  // Implemented in Wave 2
}

export function cleanupStaleLocalRooms(_maxAgeMs = 6 * 60 * 60 * 1000): void {
  // Implemented in Wave 2
}

export function createHostTransport(callbacks: HostTransportCallbacks): HostTransport {
  let currentStatus: PeerStatus = "idle";
  let currentCode = "";
  return {
    get status() {
      return currentStatus;
    },
    get roomCode() {
      return currentCode;
    },
    start(initialCode: string) {
      currentCode = initialCode;
      currentStatus = "offline";
      callbacks.onPeerStatusChange(currentStatus, currentCode);
    },
    broadcast() {
      // Implemented in Wave 2
    },
    kickPeer() {
      // Implemented in Wave 2
    },
    dispose() {
      currentStatus = "idle";
    },
  };
}

export function createClientTransport(callbacks: ClientTransportCallbacks): ClientTransport {
  let currentStatus: PeerStatus = "idle";
  return {
    get status() {
      return currentStatus;
    },
    get isLocalTab() {
      return false;
    },
    connect() {
      currentStatus = "offline";
      callbacks.onStatusChange(currentStatus);
    },
    submitGuess() {
      return false;
    },
    leave() {
      currentStatus = "idle";
    },
    dispose() {
      currentStatus = "idle";
    },
  };
}
