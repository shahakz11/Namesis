/**
 * Lightweight lazy loader & in-memory cache for the post-home room screens bundle
 * (`lobby`, `countdown`, `input`, `results`, `podium`).
 *
 * Keeps all five post-home screens out of the initial Home entry chunk while
 * ensuring every in-game phase transition remains synchronous once loaded.
 */

import type { createCountdownScreen } from "./countdown";
import type { createInputScreen } from "./input";
import type { createLobbyScreen } from "./lobby";
import type { createPodiumScreen } from "./podium";
import type { createResultsScreen } from "./results";

export interface RoomScreensModule {
  createLobbyScreen: typeof createLobbyScreen;
  createCountdownScreen: typeof createCountdownScreen;
  createInputScreen: typeof createInputScreen;
  createResultsScreen: typeof createResultsScreen;
  createPodiumScreen: typeof createPodiumScreen;
}

const defaultImportRoomScreens = (): Promise<RoomScreensModule> => import("./roomScreens");

let importRoomScreensImpl: () => Promise<RoomScreensModule> = defaultImportRoomScreens;
let cachedRoomScreens: RoomScreensModule | null = null;
let pendingRoomScreens: Promise<RoomScreensModule> | null = null;

/**
 * Registers an already-loaded room screens module (used by `roomScreens.ts` and test setup).
 */
export function registerLoadedRoomScreens(mod: RoomScreensModule): void {
  cachedRoomScreens = mod;
}

/**
 * Returns the cached room screens module synchronously if already loaded, or `null`.
 */
export function getLoadedRoomScreens(): RoomScreensModule | null {
  return cachedRoomScreens;
}

/**
 * Dynamically loads the single room-screens chunk once and caches it for the session.
 * Resets the in-flight promise on transient failure so subsequent retries can succeed.
 */
export function loadRoomScreens(): Promise<RoomScreensModule> {
  if (cachedRoomScreens) {
    return Promise.resolve(cachedRoomScreens);
  }
  if (!pendingRoomScreens) {
    pendingRoomScreens = importRoomScreensImpl()
      .then((mod) => {
        cachedRoomScreens = mod;
        return mod;
      })
      .catch((err) => {
        pendingRoomScreens = null;
        throw err;
      });
  }
  return pendingRoomScreens;
}

/**
 * Test-only hook to reset cached state or override the dynamic importer.
 */
export function resetRoomScreensLoaderForTest(
  customImporter?: () => Promise<RoomScreensModule>,
): void {
  cachedRoomScreens = null;
  pendingRoomScreens = null;
  importRoomScreensImpl = customImporter ?? defaultImportRoomScreens;
}
