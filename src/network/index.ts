/**
 * Networking & Multiplayer Sync module (Wave 2 implementation).
 *
 * Preserves EVERY locked export and signature from the v1.0 contract while exposing
 * additional safe URL, storage, and transport option helpers.
 */

export const NETWORK_MODULE_READY = true;

export {
  BROADCAST_CHANNEL_NAME,
  DEFAULT_RELAY_POLL_INTERVAL_MS,
  DEFAULT_SESSION_TTL_MS,
  HOST_SESSION_STORAGE_KEY,
  PEER_ID_PREFIX,
  PLAYER_SESSION_STORAGE_KEY,
  RELAY_API_ENDPOINT,
  SOLO_NICKNAME_STORAGE_KEY,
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
  clearHostSession,
  clearPlayerSession,
  loadHostSession,
  loadPlayerSession,
  loadSoloNickname,
  saveHostSession,
  savePlayerSession,
  saveSoloNickname,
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
  type ClientReconnectState,
  type ClientTransport,
  type ClientTransportCallbacks,
  type ClientTransportOptions,
  type ReconnectTerminalReason,
} from "./clientTransport";
