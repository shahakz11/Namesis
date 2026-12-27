/**
 * Single lazy-loaded bundle re-exporting all five post-home game screens.
 *
 * Loaded once when entering or joining a room so all phase transitions across
 * `lobby`, `countdown`, `input`, `results`, and `podium` stay synchronous.
 */

import { createCountdownScreen } from "./countdown";
import { createInputScreen } from "./input";
import { createLobbyScreen } from "./lobby";
import { createPodiumScreen } from "./podium";
import { createResultsScreen } from "./results";
import { registerLoadedRoomScreens } from "./roomScreensLoader";

export {
  createCountdownScreen,
  createInputScreen,
  createLobbyScreen,
  createPodiumScreen,
  createResultsScreen,
};

registerLoadedRoomScreens({
  createCountdownScreen,
  createInputScreen,
  createLobbyScreen,
  createPodiumScreen,
  createResultsScreen,
});
