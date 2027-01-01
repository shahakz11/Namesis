/**
 * Tier 3 lazy loaders for entry screens and host/client network transports
 * prefetched from Home and `?room=` deep-link mounts.
 */

import { createLazyModuleLoader, DEFERRED_I18N, type LazyModuleLoader } from "../lazyLoader";

type LobbyScreenModule = typeof import("../screens/lobby");
type CountdownScreenModule = typeof import("../screens/countdown");
type InputScreenModule = typeof import("../screens/input");
type HostTransportBridgeModule = typeof import("../hostTransportBridge");
type HostTransportModule = typeof import("@/network/hostTransport");
type ClientTransportModule = typeof import("@/network/clientTransport");
type PeerJsModule = typeof import("peerjs");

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

export const peerJsLoader: LazyModuleLoader<PeerJsModule> = createLazyModuleLoader<PeerJsModule>(
  "peerjs",
  () => import("peerjs"),
);
