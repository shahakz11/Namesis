/**
 * In-room overlays: host status banner, reaction bursts overlay, and client reconnect overlay.
 */

import { t } from "@/i18n";
import type { ClientReconnectState } from "@/network/clientTransport";
import {
  getFallbackAvatar,
  getOwnRecordValue,
  isValidAvatarColor,
  isValidAvatarEmoji,
  isValidReactionEmoji,
  type PeerStatus,
  type ReactionBurst,
  type ReactionEmoji,
} from "@/types";
import type { HostBannerAlertStatus, HostStatusBannerView } from "../components/hostStatusBanner";
import type { ReactionOverlayHandle } from "../components/reactions";
import { runDeferredModule } from "../lazyLoader";
import {
  hostStatusBannerLoader,
  reactionsLoader,
  roomModalsLoader,
} from "../loaders/componentLoaders";
import type { HostReconnectOverlayHandle, HostReconnectOverlayState } from "../modals/roomModals";
import {
  getDefaultHostNickname,
  hostPlayerIdFor,
  isReactionPhase,
  type SessionDomRefs,
  type SessionProfileBridge,
  type SessionServices,
  type SessionState,
} from "./types";

const LOCAL_HOST_REACTION_MIN_INTERVAL_MS = 700;
const LOCAL_HOST_REACTION_WINDOW_MS = 10_000;
const LOCAL_HOST_REACTION_MAX_PER_WINDOW = 6;

interface RoomOverlaysDeps {
  state: Pick<
    SessionState,
    | "screen"
    | "room"
    | "role"
    | "isSoloSession"
    | "peerStatus"
    | "hostDisconnected"
    | "hostHadConnectionDrop"
    | "hostTransport"
    | "clientTransport"
    | "localPlayerId"
    | "hostNickname"
  >;
  dom: Pick<SessionDomRefs, "root" | "screenMount" | "toastRegion" | "modalRoot">;
  services: Pick<SessionServices, "connectivity" | "sound" | "toastController" | "isDisposed">;
  profile: Pick<SessionProfileBridge, "getPreferredAvatar">;
  leaveToHome: () => void;
}

export function createRoomOverlays(deps: RoomOverlaysDeps) {
  const { state, dom, services, profile, leaveToHome } = deps;
  const showToast = services.toastController.showToast;

  const getEffectiveRoomPeerStatus = (): PeerStatus =>
    !state.isSoloSession && services.connectivity.isOffline() ? "offline" : state.peerStatus;

  const handleHostReconnect = (): void => {
    if (
      services.isDisposed() ||
      !state.room ||
      state.role !== "host" ||
      state.isSoloSession ||
      !state.hostTransport
    ) {
      return;
    }
    services.sound.unlock();
    if (services.connectivity.isOffline()) {
      showToast(t("offP"));
      return;
    }
    state.hostHadConnectionDrop = true;
    state.hostTransport.reconnect();
  };

  const isHostAlertStatus = (status: PeerStatus): status is HostBannerAlertStatus =>
    status === "reconnecting" || status === "offline" || status === "error";

  const preloadedHostStatusBanner = hostStatusBannerLoader.get();
  let hostStatusBanner: HostStatusBannerView | null = preloadedHostStatusBanner
    ? preloadedHostStatusBanner.createHostStatusBanner({ onReconnect: handleHostReconnect })
    : null;
  if (hostStatusBanner && !services.isDisposed() && dom.screenMount.parentNode === dom.root) {
    dom.root.insertBefore(hostStatusBanner.element, dom.screenMount);
  }

  const ensureHostStatusBanner = (
    createBanner: typeof import("../components/hostStatusBanner").createHostStatusBanner,
  ): HostStatusBannerView => {
    if (!hostStatusBanner) {
      hostStatusBanner = createBanner({ onReconnect: handleHostReconnect });
      if (!services.isDisposed() && dom.screenMount.parentNode === dom.root) {
        dom.root.insertBefore(hostStatusBanner.element, dom.screenMount);
      }
    }
    return hostStatusBanner;
  };

  const syncHostStatusBanner = (): void => {
    const isLiveMultiplayerHost =
      state.screen === "room" &&
      state.room !== null &&
      state.role === "host" &&
      !state.isSoloSession;
    if (isLiveMultiplayerHost && !hostStatusBanner && !hostStatusBannerLoader.get()) {
      hostStatusBannerLoader.prefetch();
    }
    const effectivePeerStatus = getEffectiveRoomPeerStatus();
    const alertStatus =
      isLiveMultiplayerHost && isHostAlertStatus(effectivePeerStatus) ? effectivePeerStatus : null;
    if (hostStatusBanner) {
      hostStatusBanner.update(alertStatus);
      return;
    }
    if (!alertStatus) return;
    const loaded = hostStatusBannerLoader.get();
    if (loaded) {
      ensureHostStatusBanner(loaded.createHostStatusBanner).update(alertStatus);
      return;
    }
    void hostStatusBannerLoader
      .load()
      .then((mod) => {
        if (services.isDisposed()) return;
        const latestPeerStatus = getEffectiveRoomPeerStatus();
        const latestAlert =
          state.screen === "room" &&
          state.room !== null &&
          state.role === "host" &&
          !state.isSoloSession &&
          isHostAlertStatus(latestPeerStatus)
            ? latestPeerStatus
            : null;
        ensureHostStatusBanner(mod.createHostStatusBanner).update(latestAlert);
      })
      .catch(() => {
        // benign-catch: best-effort host status banner load
      });
  };

  let reactionOverlay: ReactionOverlayHandle | null = null;
  const localHostReactionTimestamps: number[] = [];

  const ensureReactionOverlay = (
    createOverlay: typeof import("../components/reactions").createReactionOverlay,
  ): ReactionOverlayHandle => {
    if (!reactionOverlay) {
      reactionOverlay = createOverlay();
      if (!services.isDisposed() && dom.toastRegion.parentNode === dom.root) {
        dom.root.insertBefore(reactionOverlay.element, dom.toastRegion);
      }
    }
    return reactionOverlay;
  };

  const pushReactionBurst = (burst: ReactionBurst): void => {
    if (services.isDisposed()) return;
    if (reactionOverlay) {
      reactionOverlay.pushBurst(burst);
      return;
    }
    const loaded = reactionsLoader.get();
    if (loaded) {
      ensureReactionOverlay(loaded.createReactionOverlay).pushBurst(burst);
      return;
    }
    void reactionsLoader
      .load()
      .then((mod) => {
        if (services.isDisposed() || !state.room || !isReactionPhase(state.room.phase)) return;
        ensureReactionOverlay(mod.createReactionOverlay).pushBurst(burst);
      })
      .catch(() => {
        // benign-catch: best-effort ephemeral reaction overlay load
      });
  };

  const dispatchHostReactionBurst = (senderId: string, emoji: ReactionEmoji): void => {
    if (!state.room || state.role !== "host" || state.isSoloSession) return;
    if (!isReactionPhase(state.room.phase) || !isValidReactionEmoji(emoji)) return;

    const player = getOwnRecordValue(state.room.players, senderId);
    const spectator = getOwnRecordValue(state.room.spectators, senderId);
    const preferredAvatar = profile.getPreferredAvatar();
    let senderNickname = "";
    let avatarEmoji = preferredAvatar.emoji;
    let avatarColor = preferredAvatar.color;

    if (player && !player.isBot) {
      senderNickname = player.nickname;
      const fallback = getFallbackAvatar(player.id);
      avatarEmoji = isValidAvatarEmoji(player.avatarEmoji) ? player.avatarEmoji : fallback.emoji;
      avatarColor = isValidAvatarColor(player.avatarColor) ? player.avatarColor : fallback.color;
    } else if (spectator) {
      senderNickname = spectator.nickname;
      const fallback = getFallbackAvatar(spectator.id);
      avatarEmoji = fallback.emoji;
      avatarColor = fallback.color;
    } else if (senderId === state.localPlayerId || senderId === hostPlayerIdFor(state.room.code)) {
      senderNickname = state.hostNickname.trim() || getDefaultHostNickname();
      const fallback = getFallbackAvatar(senderId);
      avatarEmoji = isValidAvatarEmoji(preferredAvatar.emoji)
        ? preferredAvatar.emoji
        : fallback.emoji;
      avatarColor = isValidAvatarColor(preferredAvatar.color)
        ? preferredAvatar.color
        : fallback.color;
    } else {
      return;
    }

    const burst: ReactionBurst = {
      playerId: senderId,
      nickname: senderNickname,
      avatarEmoji,
      avatarColor,
      emoji,
      sentAt: Date.now(),
    };
    pushReactionBurst(burst);
    state.hostTransport?.broadcastReaction?.(burst);
  };

  const sendLocalReaction = (emoji: ReactionEmoji): void => {
    if (!state.room || state.isSoloSession || !isReactionPhase(state.room.phase)) return;
    if (!isValidReactionEmoji(emoji)) return;

    if (state.role === "host") {
      const now = Date.now();
      const cutoff = now - LOCAL_HOST_REACTION_WINDOW_MS;
      while (
        localHostReactionTimestamps.length > 0 &&
        (localHostReactionTimestamps[0] ?? Number.POSITIVE_INFINITY) <= cutoff
      ) {
        localHostReactionTimestamps.shift();
      }
      const lastAt = localHostReactionTimestamps[localHostReactionTimestamps.length - 1];
      if (lastAt !== undefined && now - lastAt < LOCAL_HOST_REACTION_MIN_INTERVAL_MS) {
        return;
      }
      if (localHostReactionTimestamps.length >= LOCAL_HOST_REACTION_MAX_PER_WINDOW) {
        return;
      }
      localHostReactionTimestamps.push(now);
      const hostSenderId = state.localPlayerId ?? hostPlayerIdFor(state.room.code);
      dispatchHostReactionBurst(hostSenderId, emoji);
      return;
    }

    state.clientTransport?.sendReaction?.(emoji);
  };

  const clearReactionOverlay = (): void => {
    reactionOverlay?.clear();
  };

  let reconnectOverlay: HostReconnectOverlayHandle | null = null;
  let reconnectOverlayWanted = false;
  let latestReconnectOverlayState: HostReconnectOverlayState | null = null;

  const setReconnectOverlayVisible = (visible: boolean, nextState?: ClientReconnectState): void => {
    state.hostDisconnected = visible;
    if (visible) {
      const overlayState: HostReconnectOverlayState =
        nextState && nextState.state !== "idle"
          ? {
              status: nextState.state,
              attempt: nextState.attempt,
              maxAttempts: nextState.maxAttempts,
              reason: nextState.reason,
            }
          : {
              status: "offline" as const,
              reason: "connection_lost" as const,
            };

      reconnectOverlayWanted = true;
      latestReconnectOverlayState = overlayState;

      if (reconnectOverlay) {
        reconnectOverlay.update(overlayState);
        return;
      }

      runDeferredModule(
        roomModalsLoader,
        (mod) => {
          if (
            services.isDisposed() ||
            !reconnectOverlayWanted ||
            !latestReconnectOverlayState ||
            reconnectOverlay
          ) {
            return;
          }
          reconnectOverlay = mod.createHostReconnectingOverlay(dom.modalRoot, {
            onReturnHome: () => {
              leaveToHome();
            },
            onRetry: () => {
              state.clientTransport?.reconnect();
            },
            initialState: latestReconnectOverlayState,
          });
        },
        () => {
          if (!services.isDisposed() && reconnectOverlayWanted) {
            showToast(t("app.hostConnectionLost"));
          }
        },
      );
    } else {
      reconnectOverlayWanted = false;
      latestReconnectOverlayState = null;
      if (reconnectOverlay) {
        const handle = reconnectOverlay;
        reconnectOverlay = null;
        handle.close();
      }
    }
  };

  const syncReconnectOverlay = (nextState: ClientReconnectState): void => {
    if (state.screen !== "room" || (state.role !== "player" && state.role !== "spectator")) {
      if (nextState.state === "idle") {
        setReconnectOverlayVisible(false);
      }
      return;
    }
    if (nextState.state === "idle") {
      setReconnectOverlayVisible(false);
      return;
    }
    setReconnectOverlayVisible(true, nextState);
  };

  const hasReconnectOverlay = (): boolean => Boolean(reconnectOverlay);

  const rerenderReconnectOverlayForLocale = (): void => {
    if (reconnectOverlay && latestReconnectOverlayState) {
      const overlayState = latestReconnectOverlayState;
      reconnectOverlay.close();
      reconnectOverlay = null;
      setReconnectOverlayVisible(true, {
        state: overlayState.status === "offline" ? "offline" : overlayState.status,
        attempt: overlayState.attempt ?? 0,
        maxAttempts: overlayState.maxAttempts ?? 3,
        reason: overlayState.reason ?? null,
      });
    }
  };

  const dispose = (): void => {
    reconnectOverlayWanted = false;
    latestReconnectOverlayState = null;
    if (reconnectOverlay) {
      const handle = reconnectOverlay;
      reconnectOverlay = null;
      handle.close();
    }
    reactionOverlay?.dispose();
    reactionOverlay = null;
    hostStatusBanner?.element.remove();
    hostStatusBanner = null;
  };

  return {
    getEffectiveRoomPeerStatus,
    handleHostReconnect,
    isHostAlertStatus,
    syncHostStatusBanner,
    pushReactionBurst,
    dispatchHostReactionBurst,
    sendLocalReaction,
    clearReactionOverlay,
    setReconnectOverlayVisible,
    syncReconnectOverlay,
    hasReconnectOverlay,
    rerenderReconnectOverlayForLocale,
    dispose,
  };
}
