/**
 * Public barrel for accessible modals and overlays.
 *
 * Keeps `modalsLoader` chunk boundaries and existing consumer/test imports
 * unchanged while each modal domain lives in its own module under `src/ui/modals/`.
 */

export { openExitConfirmModal } from "./exitConfirmDialog";
export {
  DAILY_RARITY_ROWS,
  openDailyHubModal,
  resetArchiveDateFormatterCacheForTests,
} from "./modals/dailyHubModal";
export { type DailyHubTab, openDailySummaryModal } from "./modals/dailySummaryModal";
export { openHostShortcutsModal } from "./modals/hostShortcutsModal";
export { openHowToPlayModal } from "./modals/howToPlayModal";
export { openIosInstallGuideModal } from "./modals/iosInstallGuideModal";
export {
  type BlockedPlayersModalHandle,
  createHostReconnectingOverlay,
  type HostReconnectOverlayHandle,
  type HostReconnectOverlayState,
  openBlockedPlayersModal,
  openRoomInviteModal,
  type RoomInviteModalHandle,
} from "./modals/roomModals";
export { openStatsBackupModal } from "./modals/statsBackupModal";
