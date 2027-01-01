/**
 * Tier 3 lazy loaders for in-room screens and host/client network transports.
 */

import { createLazyModuleLoader, DEFERRED_I18N, type LazyModuleLoader } from "../lazyLoader";

export {
  clientTransportLoader,
  countdownScreenLoader,
  hostTransportBridgeLoader,
  hostTransportLoader,
  inputScreenLoader,
  lobbyScreenLoader,
  peerJsLoader,
} from "./entryScreenLoaders";

type ResultsScreenModule = typeof import("../screens/results");
type PodiumScreenModule = typeof import("../screens/podium");

export const resultsScreenLoader: LazyModuleLoader<ResultsScreenModule> =
  createLazyModuleLoader<ResultsScreenModule>(
    "results",
    () => import("../screens/results"),
    DEFERRED_I18N,
  );

export const podiumScreenLoader: LazyModuleLoader<PodiumScreenModule> =
  createLazyModuleLoader<PodiumScreenModule>(
    "podium",
    () => import("../screens/podium"),
    DEFERRED_I18N,
  );
