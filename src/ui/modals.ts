/**
 * Test-only convenience barrel for accessible modals and overlays.
 *
 * Production code loads each modal domain independently via per-modal dynamic
 * loaders in `src/ui/loaders/componentLoaders.ts` so Rolldown emits separate
 * chunks per modal without bundling them together.
 */

export { openExitConfirmModal } from "./exitConfirmDialog";
export {
  DAILY_RARITY_ROWS,
  openDailyHubModal,
  resetArchiveDateFormatterCacheForTests,
} from "./modals/dailyHubModal";
export { openDailySummaryModal } from "./modals/dailySummaryModal";
export { openHostShortcutsModal } from "./modals/hostShortcutsModal";
export { openHowToPlayModal } from "./modals/howToPlayModal";
export { openIosInstallGuideModal } from "./modals/iosInstallGuideModal";
export { createHostReconnectingOverlay, openRoomInviteModal } from "./modals/roomModals";
export { openStatsBackupModal } from "./modals/statsBackupModal";
