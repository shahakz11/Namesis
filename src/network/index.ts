/**
 * Networking & Multiplayer Sync module (Wave 2 implementation).
 *
 * Preserves EVERY locked export and signature from the v1.0 contract while exposing
 * additional safe URL, storage, and transport option helpers.
 */

export {
  type ClientReconnectState,
  type ClientTransport,
  type ClientTransportCallbacks,
  type ClientTransportOptions,
  createClientTransport,
  type ReconnectTerminalReason,
} from "./clientTransport";
export {
  createHostTransport,
  type HostTransport,
  type HostTransportCallbacks,
  type HostTransportOptions,
  type JoinDecision,
  type RoomSanitizer,
} from "./hostTransport";
export {
  BROADCAST_CHANNEL_NAME,
  type BroadcastChannelFactory,
  type BroadcastChannelLike,
  type BroadcastChannelMessageEventLike,
  type DataConnectionLike,
  DEFAULT_RELAY_POLL_INTERVAL_MS,
  DEFAULT_SESSION_TTL_MS,
  type FetchLike,
  HOST_SESSION_STORAGE_KEY,
  PEER_ID_PREFIX,
  type PeerErrorLike,
  type PeerFactory,
  type PeerLike,
  PLAYER_AVATAR_STORAGE_KEY,
  PLAYER_SESSION_STORAGE_KEY,
  peerIdForRoom,
  RELAY_API_ENDPOINT,
  SOLO_NICKNAME_STORAGE_KEY,
} from "./protocol";
export {
  clearHostSession,
  clearPlayerSession,
  loadHostSession,
  loadPlayerAvatar,
  loadPlayerSession,
  loadSoloNickname,
  type SavedHostSession,
  type SavedPlayerSession,
  saveHostSession,
  savePlayerAvatar,
  savePlayerSession,
  saveSoloNickname,
} from "./storage";
export {
  buildInviteUrl,
  detectSafeBaseUrl,
  extractRoomCodeFromUrl,
  isLocalhostUrl,
  sanitizeBaseUrl,
} from "./url";
