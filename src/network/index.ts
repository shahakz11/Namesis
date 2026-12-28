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
export { computeDailyCareerStats, type DailyCareerStats } from "./dailyStats";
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
  DAILY_CHALLENGE_STORAGE_KEY,
  type DataConnectionLike,
  DEFAULT_RELAY_POLL_INTERVAL_MS,
  DEFAULT_SESSION_TTL_MS,
  type FetchLike,
  getDailyChallengeStorageKey,
  getSoloCareerStatsStorageKey,
  HOST_SESSION_STORAGE_KEY,
  INVALID_REJOIN_REASON,
  PEER_ID_PREFIX,
  type PeerErrorLike,
  type PeerFactory,
  type PeerLike,
  PLAYER_AVATAR_STORAGE_KEY,
  PLAYER_PROFILE_STORAGE_KEY,
  PLAYER_SESSION_STORAGE_KEY,
  peerIdForRoom,
  RELAY_API_ENDPOINT,
  SOLO_CAREER_STATS_STORAGE_KEY,
  SOLO_NICKNAME_STORAGE_KEY,
} from "./protocol";
export {
  clearDailyChallengeState,
  clearHostSession,
  clearPlayerSession,
  clearSoloCareerStats,
  type DailyChallengeRecordInput,
  type DailyChallengeRecordOutput,
  type DailyChallengeResult,
  type DailyChallengeStorage,
  getDailyResultForDate,
  getEffectiveDailyStreak,
  loadDailyChallengeState,
  loadHostSession,
  loadPlayerAvatar,
  loadPlayerProfile,
  loadPlayerSession,
  loadSoloCareerStats,
  loadSoloNickname,
  type PlayerProfile,
  type PlayerProfilePatch,
  recordDailyChallengeResult,
  recordSoloGameResult,
  type SavedHostSession,
  type SavedPlayerSession,
  type SoloCareerStats,
  type SoloMatchRecordInput,
  type SoloMatchRecordResult,
  type SoloRarestNameRecord,
  saveDailyChallengeState,
  saveHostSession,
  savePlayerAvatar,
  savePlayerProfile,
  savePlayerSession,
  saveSoloCareerStats,
  saveSoloNickname,
} from "./storage";
export {
  buildInviteUrl,
  detectSafeBaseUrl,
  extractRoomCodeFromUrl,
  isLocalhostUrl,
  sanitizeBaseUrl,
} from "./url";
