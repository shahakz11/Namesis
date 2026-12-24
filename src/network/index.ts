/**
 * Networking & Multiplayer Sync module (Wave 2 implementation).
 *
 * Preserves EVERY locked export and signature from the v1.0 contract while exposing
 * additional safe URL, storage, and transport option helpers.
 */

export const NETWORK_MODULE_READY = true;

export {
  BROADCAST_CHANNEL_NAME,
  DEFAULT_LOCAL_ROOM_TTL_MS,
  DEFAULT_RELAY_POLL_INTERVAL_MS,
  DEFAULT_SESSION_TTL_MS,
  HOST_SESSION_STORAGE_KEY,
  LOCAL_ROOM_STORAGE_PREFIX,
  PEER_ID_PREFIX,
  PLAYER_SESSION_STORAGE_KEY,
  RELAY_API_ENDPOINT,
  peerIdForRoom,
  type BroadcastChannelFactory,
  type BroadcastChannelLike,
  type BroadcastChannelMessageEventLike,
  type DataConnectionLike,
  type FetchLike,
  type PeerErrorLike,
  type PeerFactory,
  type PeerLike,
} from "./protocol";

export {
  cleanupStaleLocalRooms,
  clearHostSession,
  clearPlayerSession,
  loadHostSession,
  loadLocalRoomSnapshot,
  loadPlayerSession,
  localRoomStorageKey,
  removeLocalRoomSnapshot,
  saveHostSession,
  saveLocalRoomSnapshot,
  savePlayerSession,
  type SavedHostSession,
  type SavedPlayerSession,
} from "./storage";

export {
  buildInviteUrl,
  detectSafeBaseUrl,
  extractRoomCodeFromUrl,
  isLocalhostUrl,
  sanitizeBaseUrl,
} from "./url";

export {
  createHostTransport,
  type HostTransport,
  type HostTransportCallbacks,
  type HostTransportOptions,
  type JoinDecision,
  type RoomSanitizer,
} from "./hostTransport";

export {
  createClientTransport,
  type ClientTransport,
  type ClientTransportCallbacks,
  type ClientTransportOptions,
} from "./clientTransport";
