/**
 * UI & Presentation module barrel exports.
 */

export const UI_MODULE_READY = true;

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
export { escapeHtml, setFieldError } from "./dom";
export {
  createHostReconnectingOverlay,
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
