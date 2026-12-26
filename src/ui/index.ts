/**
 * UI & Presentation module barrel exports.
 */

export { mountNamesisApp } from "./app";
export {
  buildNameInsightsBody,
  createWinnerInsightsCard,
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
