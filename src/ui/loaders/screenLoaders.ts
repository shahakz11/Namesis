/**
 * Tier 3 lazy loaders for in-room screens and host/client network transports.
 */

import { createLazyModuleLoader, DEFERRED_I18N, type LazyModuleLoader } from "../lazyLoader";

type LobbyScreenModule = typeof import("../screens/lobby");
type CountdownScreenModule = typeof import("../screens/countdown");
type InputScreenModule = typeof import("../screens/input");
type ResultsScreenModule = typeof import("../screens/results");
type PodiumScreenModule = typeof import("../screens/podium");
type HostTransportBridgeModule = typeof import("../hostTransportBridge");
type HostTransportModule = typeof import("@/network/hostTransport");
type ClientTransportModule = typeof import("@/network/clientTransport");

export const lobbyScreenLoader: LazyModuleLoader<LobbyScreenModule> =
  createLazyModuleLoader<LobbyScreenModule>(
    "lobby",
    () => import("../screens/lobby"),
    DEFERRED_I18N,
  );

export const countdownScreenLoader: LazyModuleLoader<CountdownScreenModule> =
  createLazyModuleLoader<CountdownScreenModule>(
    "countdown",
    () => import("../screens/countdown"),
    DEFERRED_I18N,
  );

export const inputScreenLoader: LazyModuleLoader<InputScreenModule> =
  createLazyModuleLoader<InputScreenModule>(
    "input",
    () => import("../screens/input"),
    DEFERRED_I18N,
  );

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

export const hostTransportBridgeLoader: LazyModuleLoader<HostTransportBridgeModule> =
  createLazyModuleLoader<HostTransportBridgeModule>(
    "hostTransportBridge",
    () => import("../hostTransportBridge"),
  );

export const hostTransportLoader: LazyModuleLoader<HostTransportModule> =
  createLazyModuleLoader<HostTransportModule>(
    "hostTransport",
    () => import("@/network/hostTransport"),
    DEFERRED_I18N,
  );

export const clientTransportLoader: LazyModuleLoader<ClientTransportModule> =
  createLazyModuleLoader<ClientTransportModule>(
    "clientTransport",
    () => import("@/network/clientTransport"),
    DEFERRED_I18N,
  );
