/**
 * Thin Home, Persistent Chrome, and Navigation Shell for Namesis.
 *
 * Orchestrates:
 * - Cohesive shell sub-modules under `src/ui/shell/` (header bar, audio popover,
 *   lazy sound, toast controller, deferred modal launchers, idle prefetch, URL/title sync,
 *   deep-link launcher, home view coordinator, locale rerender coordinator, session bridge)
 * - Synchronous Home screen rendering and URL deep-link detection
 * - Lazy on-demand loading of `src/ui/sessionController.ts` for all in-room Solo, Daily, and Party sessions
 */

import { getCountryBootMeta } from "@/data/countryBootMeta";
import { getLocale, t } from "@/i18n";
import { loadPlayerProfile } from "@/network/storage/profile";
import { loadPlayerSession } from "@/network/storage/sessions";
import { detectSafeBaseUrl } from "@/network/url";
import {
  DEFAULT_PLAYER_AVATAR,
  GAME_COUNTRIES,
  type GameCountry,
  isValidAvatarColor,
  isValidAvatarEmoji,
  type PlayerAvatar,
  type UiLocale,
} from "@/types";
import { sanitizeRoomCode } from "@/typesValidators";
import { announcePolite, mountAnnouncerScope } from "./announcer";
import { createConnectivityController } from "./connectivity";
import { createDeferredPwaInstallController } from "./deferredPwaInstall";
import { createDeferredSwUpdateCoordinator } from "./deferredSwUpdate";
import { el } from "./dom";
import { sessionControllerLoader } from "./loaders/sessionLoaders";
import type { PwaInstallController } from "./pwaInstall";
import type { HomeErrorDescriptor } from "./sessionController";
import type { HomeJoinErrorField } from "./sessionTypes";
import { createAudioPopover } from "./shell/audioPopover";
import { createDeepLinkLauncher } from "./shell/deepLinkLauncher";
import { createDeferredIdlePrefetchController } from "./shell/deferredIdlePrefetch";
import { createDeferredModalLaunchers } from "./shell/deferredModalLaunchers";
import { createHeaderBar } from "./shell/headerBar";
import { createHomeViewCoordinator } from "./shell/homeViewCoordinator";
import { createLazySoundController } from "./shell/lazySoundController";
import { createLocaleRerenderCoordinator } from "./shell/localeRerenderCoordinator";
import type { OfflinePackReadinessByCountry } from "./shell/offlinePack";
import { createSessionBridge } from "./shell/sessionBridgeFactory";
import {
  createToastController,
  type ToastController,
  type ToastOptions,
} from "./shell/toastController";
import {
  syncDocumentTitle as applyDocumentTitle,
  formatDocumentTitle,
  SEAT_CLAIM_TIMEOUT_MS,
} from "./shell/urlAndTitle";
import type { SwUpdateCoordinator } from "./swUpdate";

export {
  createToastController,
  formatDocumentTitle,
  SEAT_CLAIM_TIMEOUT_MS,
  type ToastController,
  type ToastOptions,
};

interface MountNamesisAppOptions {
  locale?: UiLocale;
  reloadPage?: () => void;
  pwaInstall?: PwaInstallController;
  swUpdate?: SwUpdateCoordinator;
}

type NamesisAppHandle = (() => void) & {
  hasActiveUnpersistedSession: () => boolean;
  hasActiveRoomSession: () => boolean;
  notifyOfflinePreloadError: () => void;
};

export function mountNamesisApp(
  root: HTMLElement,
  options: MountNamesisAppOptions = {},
): NamesisAppHandle {
  const reloadPage =
    options.reloadPage ??
    (() => {
      window.location.reload();
    });
  root.replaceChildren();
  const getActiveUiLocale = (): UiLocale => options.locale ?? getLocale();

  const lazySound = createLazySoundController();
  const { sound } = lazySound;
  const publicBaseUrl = detectSafeBaseUrl() ?? "";

  const links = createDeepLinkLauncher();
  const savedSession = loadPlayerSession();
  const savedProfile = loadPlayerProfile();

  const st = {
    cc: links.country,
    join: false,
    err: null as HomeErrorDescriptor | null,
    errF: null as HomeJoinErrorField,
    spec: false,
    specN: 0,
    av: (savedProfile.avatar
      ? { ...savedProfile.avatar }
      : savedSession &&
          isValidAvatarEmoji(savedSession.avatarEmoji) &&
          isValidAvatarColor(savedSession.avatarColor)
        ? { emoji: savedSession.avatarEmoji, color: savedSession.avatarColor }
        : { ...DEFAULT_PLAYER_AVATAR }) as PlayerAvatar,
    nick: savedProfile.nickname ?? "",
    code: links.roomCode || (savedSession ? sanitizeRoomCode(savedSession.roomCode) : ""),
    deep: links.isDeepLinked,
    dead: false,
    pack: Object.fromEntries(
      GAME_COUNTRIES.map((code) => [code, false]),
    ) as OfflinePackReadinessByCountry,
  };
  let swApplying: boolean | null = null;
  let offlineSeq = 0;

  // Persistent DOM Shell
  const auroraLayer = el("div", {
    className: "namesis-aurora",
    attrs: { "aria-hidden": "true", "data-aurora-paused": "false" },
  });
  const modalRoot = el("div", { id: "modal-root" });

  const SW_TAG = "sw-update";
  const toast = createToastController(root, modalRoot, {
    onIdle: (closedTag) => {
      if (closedTag !== SW_TAG && !toast.getActiveTag()?.startsWith("kick-unblock:")) {
        syncUpdateToastVisibility();
      }
    },
  });
  const { element: toastRegion, showToast, syncBottomOffset } = toast;
  const conn = createConnectivityController();

  const defPwa = options.pwaInstall ? null : createDeferredPwaInstallController();
  const pwaInstall: PwaInstallController = options.pwaInstall ?? (defPwa as PwaInstallController);

  const defSw = options.swUpdate ? null : createDeferredSwUpdateCoordinator({ reload: reloadPage });
  const swUpdate: SwUpdateCoordinator = options.swUpdate ?? (defSw as SwUpdateCoordinator);

  const syncUpdateToastVisibility = (forceCopy = false): void => {
    if (st.dead) return;
    const state = swUpdate.getState();
    if (state.shouldShowPrompt) {
      if (forceCopy || toast.getActiveTag() !== SW_TAG || swApplying !== state.applyingUpdate) {
        swApplying = state.applyingUpdate;
        showToast(t("pwa.updateAvailableToast"), {
          action: {
            label: state.applyingUpdate ? t("pwa.updateApplyingAction") : t("pwa.updateAction"),
            ...(state.applyingUpdate ? {} : { ariaLabel: t("pwa.updateActionAria") }),
            disabled: state.applyingUpdate,
            onClick: () => swUpdate.applyUpdate(),
          },
          durationMs: 0,
          persistAcrossNav: true,
          tone: "update",
          tag: SW_TAG,
          dismissAriaLabel: t("pwa.updateDismissAria"),
          onDismiss: () => swUpdate.dismissPrompt(),
        });
      } else {
        syncBottomOffset(Boolean(modals.getActiveModal()));
      }
      return;
    }
    swApplying = null;
    toast.dismissToastByTag(SW_TAG);
  };

  const refreshPack = (): void => {
    const seq = ++offlineSeq;
    void import("./shell/offlinePack")
      .then(({ checkOfflinePackReadinessByCountry }) => checkOfflinePackReadinessByCountry())
      .then((readiness) => {
        if (st.dead || seq !== offlineSeq) return;
        st.pack = readiness;
        home.view()?.setOfflinePackReadiness(readiness);
        modals.syncOfflineStatus({ offline: conn.isOffline(), readiness });
        getCtrl()?.setOfflinePackReadiness(readiness);
      })
      .catch(() => {
        // benign-catch: preserve current readiness state if CacheStorage check fails
      });
  };

  const isDisposed = (): boolean => st.dead;

  const idle = createDeferredIdlePrefetchController({
    isDisposed,
    getSelectedHomeCountry: () => st.cc,
    isOnline: conn.isOnline,
    onOfflinePackReady: refreshPack,
    onCountryDatasetReady: refreshPack,
  });

  const audio = createAudioPopover({
    sound,
    showToast,
    isDisposed,
  });

  const screenMount = el("main", {
    id: "main-content",
    className: "relative z-10 flex-1 flex flex-col safe-area-bottom",
    attrs: { tabindex: "-1" },
  });

  const focusMountedScreen = (shouldFocus: boolean): void => {
    const heading = screenMount.querySelector<HTMLElement>("h1");
    if (heading) {
      heading.tabIndex = -1;
      if (shouldFocus) heading.focus({ preventScroll: true });
      return;
    }
    if (shouldFocus) screenMount.focus({ preventScroll: true });
  };

  let bridge: ReturnType<typeof createSessionBridge> | null = null;
  const getCtrl = () => bridge?.get() ?? null;
  const inRoom = (): boolean => getCtrl()?.isInRoom() ?? false;

  const errMsg = (error: HomeErrorDescriptor | null = st.err): string => {
    if (!error) return "";
    return error.kind === "i18n" ? t(error.key) : (getCtrl()?.resolveHomeErrorMessage(error) ?? "");
  };

  const refreshJoin = (): void =>
    home.view()?.updateJoinStatus(st.join, errMsg(), st.errF, {
      canSpectate: st.spec,
      spectatorCount: st.specN,
    });

  const shared = {
    root,
    modalRoot,
    screenMount,
    sound,
    showToast,
    isDisposed,
    isOffline: conn.isOffline,
    focusMountedScreen,
    getOfflinePackReadiness: () => st.pack,
    getPreferredNickname: () => st.nick,
    setPreferredAvatar: (avatar: PlayerAvatar) => {
      st.av = avatar;
    },
  };

  const hdr = createHeaderBar({
    ...shared,
    audioAnchor: audio.element,
    isInRoom: inRoom,
    getRoomSnapshot: () => getCtrl()?.getRoomSnapshot(),
    syncRoomHeaderChrome: () => {
      const ctrl = getCtrl();
      if (ctrl) ctrl.syncRoomHeaderChrome();
      else hdr.syncHeaderStatusStrip();
    },
    hasActiveModal: () => Boolean(modals.getActiveModal()),
    hasReconnectOverlay: () => Boolean(getCtrl()?.hasReconnectOverlay()),
    hasPendingDailyChallenge: () => Boolean(links.daily),
    isAudioPopoverOpen: audio.isOpen,
    closeAudioPopover: audio.close,
    toggleAudioMuted: audio.toggleMuted,
    isShortcutsModalOpen: () => modals.isShortcutsModalOpen(),
    closeShortcutsModalIfOpen: () => modals.closeShortcutsModalIfOpen(),
    openShortcutsModal: () => modals.openShortcutsModalForCurrentContext(),
    onExitClick: () => {
      bridge?.bumpGen();
      const ctrl = getCtrl();
      if (ctrl) {
        ctrl.requestRoomExit();
      } else if (st.join) {
        st.join = false;
        refreshJoin();
      }
    },
    onInviteClick: () => getCtrl()?.openInviteModalForCurrentRoom(),
    onBlockedPlayersClick: () => getCtrl()?.openBlockedPlayersModalForCurrentRoom(),
    onToggleRoomLock: () => getCtrl()?.toggleRoomLock(),
    onExploreNamesClick: () => modals.openNameExplorerModal({ country: st.cc }),
    onHelpClick: () => modals.openHowToPlayModalForCurrentContext(),
    onToggleShortcutsModal: () => modals.toggleShortcutsModal(),
    onUnhandledKeyDown: (ev, target, isEditableTarget) =>
      getCtrl()?.handleGlobalKeyDown(ev, target, isEditableTarget),
  });

  const modals = createDeferredModalLaunchers({
    ...shared,
    ...hdr,
    pwaInstall,
    publicBaseUrl,
    syncToastBottomOffset: syncBottomOffset,
    getActiveUiLocale,
    getActiveCountry: () => getCtrl()?.getRoomSnapshot().country ?? st.cc,
    syncHomeScreenIfMounted: () => {
      if (home.view()) home.sync();
    },
    isOnHomeScreen: () => Boolean(home.view()) && !inRoom(),
    startDailyChallengeSession: (country, targetDateKey) =>
      bridge?.startDaily(country, targetDateKey),
    getActiveRoundTimerState: () => getCtrl()?.getActiveRoundTimerState() ?? null,
    onCountryDatasetLoaded: refreshPack,
    pauseSoloRoundForModal: () => getCtrl()?.pauseSoloRoundForModal() ?? false,
    resumeSoloRoundFromModal: () => getCtrl()?.resumeSoloRoundFromModal() ?? false,
  });

  root.append(auroraLayer, hdr.skipLink, hdr.topNav, screenMount, toastRegion, modalRoot);
  const unmountRootAnnouncer = mountAnnouncerScope(root, "root");

  const syncDocumentTitle = (): void => {
    const ctrl = getCtrl();
    const active = ctrl?.isInRoom() ?? false;
    const snap = ctrl?.getRoomSnapshot();
    applyDocumentTitle({
      screen: active ? "room" : "home",
      phase: active ? (snap?.phase ?? null) : null,
      round: active ? (snap?.round ?? 0) : 0,
      roundsCount: active ? (snap?.roundsCount ?? 0) : 0,
      isSoloSession: Boolean(snap?.isSoloSession),
    });
  };

  const listeners = new AbortController();
  const { signal } = listeners;
  document.addEventListener(
    "visibilitychange",
    () => {
      if (st.dead || document.visibilityState !== "visible") return;
      lazySound.handleVisibilityVisible();
      swUpdate.checkForUpdate();
    },
    { signal },
  );
  window.addEventListener("beforeunload", (ev) => getCtrl()?.handleBeforeUnload(ev), { signal });
  window.addEventListener("pagehide", () => getCtrl()?.handlePageHide(), { signal });
  window.addEventListener("popstate", () => getCtrl()?.handlePopState(), { signal });

  const resetWindowScroll = (): void => {
    if (typeof window === "undefined" || typeof window.scrollTo !== "function") return;
    try {
      window.scrollTo(0, 0);
    } catch {
      // benign-catch: ignore in non-scrolling environments (e.g. jsdom)
    }
  };

  const syncPrefetch = (country: GameCountry): void => {
    if (getCountryBootMeta(country).prefetch) {
      idle.scheduleCountryDatasetIdlePrefetch(country);
    } else {
      idle.cancelCountryDatasetIdlePrefetch();
    }
    idle.scheduleOfflinePackIdleWarm();
    refreshPack();
  };

  const shell = {
    ...shared,
    st,
    auroraLayer,
    toastRegion,
    hdr,
    audio,
    idle,
    toast,
    conn,
    pwaInstall,
    swUpdate,
    modals,
    links,
    reloadPage,
    publicBaseUrl,
    getActiveUiLocale,
    errMsg,
    resetWindowScroll,
    syncDocumentTitle,
    syncUpdateToastVisibility,
    syncPrefetch,
    refreshPack,
    refreshJoin,
    bridge: null as unknown as ReturnType<typeof createSessionBridge>,
    home: null as unknown as ReturnType<typeof createHomeViewCoordinator>,
    localeCoord: null as unknown as ReturnType<typeof createLocaleRerenderCoordinator>,
  };

  const sessionBridge = createSessionBridge(shell, sessionControllerLoader);
  bridge = sessionBridge;
  shell.bridge = sessionBridge;
  const home = createHomeViewCoordinator(shell);
  shell.home = home;
  const localeCoord = createLocaleRerenderCoordinator(shell, SW_TAG);
  shell.localeCoord = localeCoord;

  const unsubscribeSwUpdate = swUpdate.subscribe(() => {
    if (!st.dead) syncUpdateToastVisibility();
  });

  const hydrateIfDeferred = (target: object): void => {
    if ("hydrate" in target && typeof target.hydrate === "function") {
      void (target.hydrate as () => Promise<void>)();
    }
  };

  // Initial mount
  home.sync();
  syncUpdateToastVisibility();
  void defPwa?.hydrate();
  void defSw?.hydrate();
  idle.scheduleDeferredEnglishIdlePrefetch();
  syncPrefetch(st.cc);
  idle.scheduleAudioIdlePrefetch();

  links.hydrate(shell);

  // React to browser online/offline transitions without remounting `#screen-mount`
  const unsubscribeConnectivity = conn.subscribe((online) => {
    if (st.dead) return;
    hdr.syncOfflineIndicator();
    announcePolite(t(online ? "onA" : "offA"));
    home.view()?.setOffline(!online);
    modals.syncOfflineStatus({ offline: !online, readiness: st.pack });
    if (online && st.err?.kind === "i18n" && st.err.key === "offJ") {
      st.err = null;
      st.errF = null;
      home.view()?.updateJoinStatus(st.join, "", null);
    }
    getCtrl()?.handleConnectivityChange(online);
    if (online) {
      hydrateIfDeferred(swUpdate);
      hydrateIfDeferred(pwaInstall);
      swUpdate.checkForUpdate();
      idle.scheduleAudioIdlePrefetch();
      idle.scheduleOfflinePackIdleWarm();
      if (!inRoom() && getCountryBootMeta(st.cc).prefetch) {
        idle.scheduleCountryDatasetIdlePrefetch();
      }
    } else {
      idle.cancelCountryDatasetIdlePrefetch();
      idle.cancelAudioIdlePrefetch();
      idle.cancelOfflinePackIdleWarm();
      refreshPack();
    }
  });

  // React to PWA installability / standalone / appinstalled transitions in-place
  const unsubscribePwaInstall = pwaInstall.subscribe((installState) => {
    if (st.dead) return;
    home.view()?.setInstallMode(installState.canInstallOnHome ? installState.mode : "none");
    getCtrl()?.handlePwaInstallChange(installState);
    if (installState.isInstalled) modals.closeIosInstallGuideIfOpen();
  });

  const unsubscribePwaInstalled = pwaInstall.onInstalled(() => {
    if (st.dead) return;
    const msg = t("pwa.installedToast");
    showToast(msg);
    announcePolite(msg);
  });

  // Auto-rejoin seamlessly when URL ?room=CODE matches a confirmed saved player session
  links.tryAutoRejoin(savedSession, (session) => {
    sessionBridge.withSession(
      (ctrl) =>
        ctrl.joinExistingRoom(session.roomCode, session.nickname, undefined, {
          asSpectator: session.role === "spectator",
        }),
      { isJoiningAction: true, prefetch: () => sessionBridge.prefetch("join") },
    );
  });

  const dispose = (): void => {
    st.dead = true;
    sessionBridge.bumpGen();
    listeners.abort();
    unsubscribeSwUpdate();
    unsubscribeConnectivity();
    unsubscribePwaInstall();
    unsubscribePwaInstalled();
    home.unmount();
    for (const d of [
      idle,
      localeCoord,
      conn,
      defPwa,
      defSw,
      hdr,
      audio,
      modals,
      toast,
      sessionBridge,
      lazySound,
    ]) {
      d?.dispose();
    }
    unmountRootAnnouncer();
    root.replaceChildren();
  };

  return Object.assign(dispose, {
    hasActiveUnpersistedSession: (): boolean =>
      !st.dead && (getCtrl()?.hasActiveUnpersistedSession() ?? false),
    hasActiveRoomSession: (): boolean => !st.dead && (getCtrl()?.hasActiveRoomSession() ?? false),
    notifyOfflinePreloadError: (): void => {
      if (!st.dead) showToast(t("pwa.offlineChunkErr"));
    },
  });
}
