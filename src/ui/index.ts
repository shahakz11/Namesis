/**
 * UI & Presentation module barrel exports.
 */

export { type DocumentTitleOptions, formatDocumentTitle, mountNamesisApp } from "./app";
export {
  createDailyRarityGrid,
  type DailyRarityGridOptions,
  type DailyRarityGridTag,
} from "./components/dailyRarityGrid";
export {
  createHostStatusBanner,
  type HostBannerAlertStatus,
  type HostStatusBannerCallbacks,
  type HostStatusBannerView,
  isHostBannerAlertStatus,
} from "./components/hostStatusBanner";
export {
  buildNameInsightsBody,
  createNameInsightsCard,
  type NameInsightCandidate,
  type NameInsightsCardHandle,
  type NameInsightsCardOptions,
} from "./components/nameInsightsCard";
export {
  createRadioPillGroup,
  type RadioPillGroupOptions,
  type RadioPillGroupView,
  type RadioPillOption,
} from "./components/radioPillGroup";
export {
  focusFirstAvailable,
  isFocusWithin,
  type ListFocusRestoreOptions,
  mutateContainerPreservingFocus,
  replaceChildrenPreservingFocus,
  setFieldError,
  transferFocusIfContained,
} from "./dom";
export {
  createHostReconnectingOverlay,
  type HostReconnectOverlayHandle,
  type HostReconnectOverlayOptions,
  type HostReconnectOverlayState,
  openExitConfirmModal,
  openHowToPlayModal,
  openRoomInviteModal,
} from "./modals";
export { createCountdownScreen } from "./screens/countdown";
export { createHomeScreen, type HomeJoinErrorField } from "./screens/home";
export { createInputScreen } from "./screens/input";
export { createLobbyScreen } from "./screens/lobby";
export { createPodiumScreen } from "./screens/podium";
export { createResultsScreen } from "./screens/results";
