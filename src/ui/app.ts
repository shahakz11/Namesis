/**
 * Thin Home, Persistent Chrome, and Navigation Shell for Namesis.
 *
 * Orchestrates:
 * - Cohesive shell sub-modules under `src/ui/shell/` (header bar, audio popover,
 *   lazy sound, toast controller, deferred modal launchers, idle prefetch, URL/title sync)
 * - Synchronous Home screen rendering and URL deep-link detection
 * - Lazy on-demand loading of `src/ui/sessionController.ts` for all in-room Solo, Daily, and Party sessions
 */

import { getCountryBootMeta } from "@/data/countryBootMeta";
import { NAMES_DB_COUNT } from "@/data/namesMeta";
import { getDailyDateKey, getDailyPuzzleNumber } from "@/engine/dailyDate";
import { applyDocumentLocale, getLocale, subscribeLocale, t } from "@/i18n";
import type { RulePresetDeepLink } from "@/network/rulePresets";
import {
  clearDailyCheckpoint,
  clearSoloCheckpoint,
  loadDailyCheckpoint,
  loadSoloCheckpoint,
} from "@/network/storage/checkpoints";
import { getBrowserStorage } from "@/network/storage/core";
import {
  getDailyResultForDate,
  getEffectiveDailyStreak,
  loadDailyChallengeState,
} from "@/network/storage/dailyHistory";
import { loadHostSettings, saveHostSettings } from "@/network/storage/hostSettings";
import {
  hasPriorGameplayHistory,
  hasSeenHowToPlay,
  loadHideRoomCodePreference,
  loadHomeCountry,
  saveHomeCountry,
} from "@/network/storage/preferences";
import { loadPlayerProfile, savePlayerAvatar, savePlayerProfile } from "@/network/storage/profile";
import {
  clearHostSession,
  clearPlayerSession,
  loadHostSession,
  loadPlayerSession,
} from "@/network/storage/sessions";
import { loadSoloCareerStats } from "@/network/storage/soloStats";
import { detectSafeBaseUrl, extractLaunchModeFromUrl } from "@/network/url";
import { classifyErrorKind, reportDiagnostic, setRumScreenPhase } from "@/telemetry/bootBridge";
import {
  type DailyChallengeDeepLink,
  DEFAULT_COUNTRY_CODE,
  DEFAULT_PLAYER_AVATAR,
  GAME_COUNTRIES,
  type GameCountry,
  isValidAvatarColor,
  isValidAvatarEmoji,
  isValidReconnectToken,
  type PlayerAvatar,
  resolveGameCountry,
  type SoloChallengeDeepLink,
  sanitizeRoomCode,
  type UiLocale,
} from "@/types";
import { announcePolite, mountAnnouncerScope } from "./announcer";
import { createConnectivityController } from "./connectivity";
import { createDeferredPwaInstallController } from "./deferredPwaInstall";
import { createDeferredSwUpdateCoordinator } from "./deferredSwUpdate";
import { el } from "./dom";
import { runDeferredModule } from "./lazyLoader";
import { dailyChallengeBannerLoader, importedPresetBannerLoader } from "./loaders/componentLoaders";
import {
  botsLoader,
  constraintsLoader,
  dailyEngineLoader,
  databaseLoader,
  matchRecorderLoader,
  roomEngineLoader,
  scoringLoader,
} from "./loaders/engineLoaders";
import {
  clientTransportLoader,
  countdownScreenLoader,
  hostTransportBridgeLoader,
  hostTransportLoader,
  inputScreenLoader,
  lobbyScreenLoader,
  peerJsLoader,
} from "./loaders/entryScreenLoaders";
import { sessionControllerLoader } from "./loaders/sessionLoaders";
import type { PwaInstallController } from "./pwaInstall";
import { createHomeScreen, type HomeScreenView } from "./screens/home";
import type { AppShellContext, HomeErrorDescriptor, SessionController } from "./sessionController";
import type { HomeJoinErrorField } from "./sessionTypes";
import { createAudioPopover } from "./shell/audioPopover";
import { createDeferredIdlePrefetchController } from "./shell/deferredIdlePrefetch";
import { createDeferredModalLaunchers } from "./shell/deferredModalLaunchers";
import { createHeaderBar } from "./shell/headerBar";
import { createLazySoundController } from "./shell/lazySoundController";
import type { OfflinePackReadinessByCountry } from "./shell/offlinePack";
import { isSaveDataEnabled } from "./shell/saveData";
import {
  createToastController,
  type ToastController,
  type ToastOptions,
} from "./shell/toastController";
import {
  syncDocumentTitle as applyDocumentTitle,
  clearUrlDailyParams,
  clearUrlModeParam,
  clearUrlPresetParams,
  clearUrlSoloChallengeParams,
  formatDocumentTitle,
  parseInitialUrlDeepLinks,
  SEAT_CLAIM_TIMEOUT_MS,
  updateUrlCountryParam,
  updateUrlRoomParam,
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

  // Home & Shell State
  let selectedHomeCountry: GameCountry = DEFAULT_COUNTRY_CODE;
  let isLocaleRerender = false;
  const publicBaseUrl = detectSafeBaseUrl() ?? "";
  let isJoining = false;
  let homeError: HomeErrorDescriptor | null = null;
  let homeErrorField: HomeJoinErrorField = null;
  let homeCanSpectate = false;
  let homeSpectatorCount = 0;

  // Deep-link & saved session hints (?room= > ?daily= > ?preset= > ?solo= > ?mode=)
  const rawInitialSearch = window.location.search;
  const {
    urlRoomCode,
    initialDailyChallenge,
    rejectedInitialDailyDateStatus,
    hasPresetQuery,
    hasSoloQuery,
    urlLaunchMode: parsedLaunchMode,
    urlCountry,
  } = parseInitialUrlDeepLinks(rawInitialSearch);
  let pendingDailyChallenge: DailyChallengeDeepLink | null = initialDailyChallenge;
  const cachedSoloBannerMod = hasSoloQuery ? dailyChallengeBannerLoader.get() : null;
  let pendingSoloChallenge: SoloChallengeDeepLink | null =
    cachedSoloBannerMod?.extractSoloChallengeFromUrl(rawInitialSearch) ?? null;
  const cachedPresetBannerMod = hasPresetQuery ? importedPresetBannerLoader.get() : null;
  let pendingRulePreset: RulePresetDeepLink | null = cachedPresetBannerMod
    ? cachedPresetBannerMod.extractRulePresetFromUrl(rawInitialSearch)
    : null;
  const invalidPresetQuerySync = Boolean(
    hasPresetQuery && cachedPresetBannerMod && !pendingRulePreset,
  );
  let pendingRulePresetSaved = false;
  const urlLaunchMode =
    parsedLaunchMode ??
    (urlRoomCode || pendingDailyChallenge || pendingRulePreset
      ? null
      : extractLaunchModeFromUrl(rawInitialSearch));
  const savedHomeCountry = loadHomeCountry() ?? loadHostSettings()?.country ?? null;
  if (pendingDailyChallenge) {
    selectedHomeCountry = pendingDailyChallenge.country;
  } else if (pendingRulePreset) {
    selectedHomeCountry = pendingRulePreset.country;
    clearUrlPresetParams();
  } else if (pendingSoloChallenge) {
    selectedHomeCountry = pendingSoloChallenge.country;
  } else {
    selectedHomeCountry = urlCountry ?? savedHomeCountry ?? DEFAULT_COUNTRY_CODE;
  }
  const hadPriorGameplayHistoryOnMount = hasPriorGameplayHistory();
  const savedSession = loadPlayerSession();
  const savedProfile = loadPlayerProfile();
  let preferredAvatar: PlayerAvatar = savedProfile.avatar
    ? { ...savedProfile.avatar }
    : savedSession &&
        isValidAvatarEmoji(savedSession.avatarEmoji) &&
        isValidAvatarColor(savedSession.avatarColor)
      ? { emoji: savedSession.avatarEmoji, color: savedSession.avatarColor }
      : { ...DEFAULT_PLAYER_AVATAR };
  let preferredNickname = savedProfile.nickname ?? "";
  let initialRoomCode =
    urlRoomCode || (savedSession ? sanitizeRoomCode(savedSession.roomCode) : "");
  let isDeepLinked = Boolean(urlRoomCode);

  let mountedHomeView: HomeScreenView | null = null;
  let sessionController: SessionController | null = null;
  let sessionControllerLoadGeneration = 0;
  let disposed = false;

  // Persistent DOM Shell
  const auroraLayer = el("div", {
    className: "namesis-aurora",
    attrs: { "aria-hidden": "true", "data-aurora-paused": "false" },
  });

  const modalRoot = el("div", { id: "modal-root" });

  const SW_UPDATE_TOAST_TAG = "sw-update";
  let lastUpdateToastApplying: boolean | null = null;
  const toastController = createToastController(root, modalRoot, {
    onIdle: (closedTag) => {
      if (
        closedTag !== SW_UPDATE_TOAST_TAG &&
        !toastController.getActiveTag()?.startsWith("kick-unblock:")
      ) {
        syncUpdateToastVisibility();
      }
    },
  });
  const toastRegion = toastController.element;
  const showToast = toastController.showToast;
  const syncToastBottomOffset = toastController.syncBottomOffset;
  const connectivity = createConnectivityController();
  const ownsPwaInstall = !options.pwaInstall;
  let deferredPwaInstall: ReturnType<typeof createDeferredPwaInstallController> | null = null;
  let pwaInstall: PwaInstallController;
  if (options.pwaInstall) {
    pwaInstall = options.pwaInstall;
  } else {
    deferredPwaInstall = createDeferredPwaInstallController();
    pwaInstall = deferredPwaInstall;
  }
  const ownsSwUpdate = !options.swUpdate;
  let deferredSwUpdate: ReturnType<typeof createDeferredSwUpdateCoordinator> | null = null;
  let swUpdate: SwUpdateCoordinator;
  if (options.swUpdate) {
    swUpdate = options.swUpdate;
  } else {
    deferredSwUpdate = createDeferredSwUpdateCoordinator({ reload: reloadPage });
    swUpdate = deferredSwUpdate;
  }

  const syncUpdateToastVisibility = (forceRefreshCopy = false): void => {
    if (disposed) return;
    const state = swUpdate.getState();
    if (state.shouldShowPrompt) {
      if (
        forceRefreshCopy ||
        toastController.getActiveTag() !== SW_UPDATE_TOAST_TAG ||
        lastUpdateToastApplying !== state.applyingUpdate
      ) {
        lastUpdateToastApplying = state.applyingUpdate;
        showToast(t("pwa.updateAvailableToast"), {
          action: {
            label: state.applyingUpdate ? t("pwa.updateApplyingAction") : t("pwa.updateAction"),
            ...(state.applyingUpdate ? {} : { ariaLabel: t("pwa.updateActionAria") }),
            disabled: state.applyingUpdate,
            onClick: () => {
              swUpdate.applyUpdate();
            },
          },
          durationMs: 0,
          persistAcrossNav: true,
          tone: "update",
          tag: SW_UPDATE_TOAST_TAG,
          dismissAriaLabel: t("pwa.updateDismissAria"),
          onDismiss: () => {
            swUpdate.dismissPrompt();
          },
        });
      } else {
        syncToastBottomOffset(Boolean(modalLaunchers.getActiveModal()));
      }
      return;
    }
    lastUpdateToastApplying = null;
    toastController.dismissToastByTag(SW_UPDATE_TOAST_TAG);
  };

  let offlinePackReadiness: OfflinePackReadinessByCountry = Object.fromEntries(
    GAME_COUNTRIES.map((code) => [code, false]),
  ) as OfflinePackReadinessByCountry;
  let offlinePackReadinessSeq = 0;

  const setOfflinePackReadiness = (readiness: OfflinePackReadinessByCountry): void => {
    if (disposed) return;
    offlinePackReadiness = readiness;
    mountedHomeView?.setOfflinePackReadiness(readiness);
    modalLaunchers.syncOfflineStatus({ offline: connectivity.isOffline(), readiness });
    sessionController?.setOfflinePackReadiness(readiness);
  };

  const refreshOfflinePackReadiness = (): void => {
    const seq = ++offlinePackReadinessSeq;
    void import("./shell/offlinePack")
      .then(({ checkOfflinePackReadinessByCountry }) => checkOfflinePackReadinessByCountry())
      .then((readiness) => {
        if (disposed || seq !== offlinePackReadinessSeq) return;
        setOfflinePackReadiness(readiness);
      })
      .catch(() => {
        // benign-catch: preserve current readiness state if CacheStorage check fails
      });
  };

  const idlePrefetch = createDeferredIdlePrefetchController({
    isDisposed: () => disposed,
    getSelectedHomeCountry: () => selectedHomeCountry,
    isOnline: () => connectivity.isOnline(),
    onOfflinePackReady: refreshOfflinePackReadiness,
    onCountryDatasetReady: refreshOfflinePackReadiness,
  });

  const audioPopover = createAudioPopover({ sound, showToast, isDisposed: () => disposed });

  const screenMount = el("main", {
    id: "main-content",
    className: "relative z-10 flex-1 flex flex-col safe-area-bottom",
    attrs: { tabindex: "-1" },
  });

  const focusMountedScreen = (shouldFocus: boolean): void => {
    const heading = screenMount.querySelector<HTMLElement>("h1");
    if (heading) {
      heading.tabIndex = -1;
      if (shouldFocus) {
        heading.focus({ preventScroll: true });
      }
      return;
    }
    if (shouldFocus) {
      screenMount.focus({ preventScroll: true });
    }
  };

  const resolveHomeErrorMessage = (error: HomeErrorDescriptor | null = homeError): string => {
    if (!error) return "";
    if (error.kind === "i18n") {
      return t(error.key);
    }
    return sessionController?.resolveHomeErrorMessage(error) ?? "";
  };

  const headerBar = createHeaderBar({
    root,
    modalRoot,
    screenMount,
    audioAnchor: audioPopover.element,
    sound,
    isOffline: () => connectivity.isOffline(),
    isDisposed: () => disposed,
    showToast,
    isInRoom: () => sessionController?.isInRoom() ?? false,
    getRoomSnapshot: () => sessionController?.getRoomSnapshot(),
    syncRoomHeaderChrome: () => {
      if (sessionController) {
        sessionController.syncRoomHeaderChrome();
      } else {
        headerBar.syncHeaderStatusStrip();
      }
    },
    hasActiveModal: () => Boolean(modalLaunchers.getActiveModal()),
    hasReconnectOverlay: () => Boolean(sessionController?.hasReconnectOverlay()),
    hasPendingDailyChallenge: () => Boolean(pendingDailyChallenge),
    isAudioPopoverOpen: audioPopover.isOpen,
    closeAudioPopover: audioPopover.close,
    toggleAudioMuted: audioPopover.toggleMuted,
    isShortcutsModalOpen: () => modalLaunchers.isShortcutsModalOpen(),
    closeShortcutsModalIfOpen: () => modalLaunchers.closeShortcutsModalIfOpen(),
    openShortcutsModal: () => modalLaunchers.openShortcutsModalForCurrentContext(),
    focusMountedScreen,
    onExitClick: () => {
      sessionControllerLoadGeneration += 1;
      if (sessionController) {
        sessionController.requestRoomExit();
      } else if (isJoining) {
        isJoining = false;
        mountedHomeView?.updateJoinStatus(false, resolveHomeErrorMessage(), homeErrorField, {
          canSpectate: homeCanSpectate,
          spectatorCount: homeSpectatorCount,
        });
      }
    },
    onInviteClick: () => sessionController?.openInviteModalForCurrentRoom(),
    onBlockedPlayersClick: () => sessionController?.openBlockedPlayersModalForCurrentRoom(),
    onToggleRoomLock: () => sessionController?.toggleRoomLock(),
    onExploreNamesClick: () =>
      modalLaunchers.openNameExplorerModal({ country: selectedHomeCountry }),
    onHelpClick: () => modalLaunchers.openHowToPlayModalForCurrentContext(),
    onToggleShortcutsModal: () => modalLaunchers.toggleShortcutsModal(),
    onUnhandledKeyDown: (ev, target, isEditableTarget) =>
      sessionController?.handleGlobalKeyDown(ev, target, isEditableTarget),
  });

  const modalLaunchers = createDeferredModalLaunchers({
    modalRoot,
    sound,
    pwaInstall,
    publicBaseUrl,
    isDisposed: () => disposed,
    showToast,
    syncToastBottomOffset,
    getActiveUiLocale,
    getActiveCountry: () => sessionController?.getRoomSnapshot().country ?? selectedHomeCountry,
    getPreferredNickname: () => preferredNickname,
    setPreferredAvatar: (avatar) => {
      preferredAvatar = avatar;
    },
    syncHomeScreenIfMounted: () => {
      if (mountedHomeView) {
        syncHomeScreenView();
      }
    },
    isOnHomeScreen: () => Boolean(mountedHomeView) && !(sessionController?.isInRoom() ?? false),
    startDailyChallengeSession: (country, targetDateKey) =>
      startDailyChallengeSession(country, targetDateKey),
    getShortcutsContext: headerBar.getShortcutsContext,
    isFullscreenSupported: headerBar.isFullscreenSupported,
    isSingleKeyShortcutsEnabled: headerBar.isSingleKeyShortcutsEnabled,
    setSingleKeyShortcutsEnabled: headerBar.setSingleKeyShortcutsEnabled,
    syncHostShortcutsButton: headerBar.syncHostShortcutsButton,
    getActiveRoundTimerState: () => sessionController?.getActiveRoundTimerState() ?? null,
    isOffline: () => connectivity.isOffline(),
    getOfflinePackReadiness: () => offlinePackReadiness,
    onCountryDatasetLoaded: refreshOfflinePackReadiness,
    pauseSoloRoundForModal: () => sessionController?.pauseSoloRoundForModal() ?? false,
    resumeSoloRoundFromModal: () => sessionController?.resumeSoloRoundFromModal() ?? false,
  });

  root.append(
    auroraLayer,
    headerBar.skipLink,
    headerBar.topNav,
    screenMount,
    toastRegion,
    modalRoot,
  );
  const unmountRootAnnouncer = mountAnnouncerScope(root, "root");

  const syncDocumentTitle = (): void => {
    const inRoom = sessionController?.isInRoom() ?? false;
    const snap = sessionController?.getRoomSnapshot();
    applyDocumentTitle({
      screen: inRoom ? "room" : "home",
      phase: inRoom ? (snap?.phase ?? null) : null,
      round: inRoom ? (snap?.round ?? 0) : 0,
      roundsCount: inRoom ? (snap?.roundsCount ?? 0) : 0,
      isSoloSession: Boolean(snap?.isSoloSession),
    });
  };

  const onVisibilityChange = (): void => {
    if (disposed || document.visibilityState !== "visible") return;
    lazySound.handleVisibilityVisible();
    swUpdate.checkForUpdate();
  };
  document.addEventListener("visibilitychange", onVisibilityChange);

  const onBeforeUnload = (ev: BeforeUnloadEvent): void => sessionController?.handleBeforeUnload(ev);
  const onPageHide = (): void => sessionController?.handlePageHide();
  const onPopState = (): void => sessionController?.handlePopState();
  window.addEventListener("beforeunload", onBeforeUnload);
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("popstate", onPopState);

  const resetWindowScroll = (): void => {
    if (typeof window === "undefined" || typeof window.scrollTo !== "function") return;
    try {
      window.scrollTo(0, 0);
    } catch {
      // benign-catch: ignore in non-scrolling environments (e.g. jsdom)
    }
  };

  const unmountHomeView = (): void => {
    if (!mountedHomeView) return;
    mountedHomeView.dispose?.();
    mountedHomeView = null;
    toastController.handleScreenUnmount();
  };

  const rerenderHomeIfNotInRoom = (): void => {
    if (!(sessionController?.isInRoom() ?? false)) {
      unmountHomeView();
      syncHomeScreenView();
    }
  };

  const clearPendingSoloChallenge = (): void => {
    pendingSoloChallenge = null;
    clearUrlSoloChallengeParams();
  };

  const shellContext: AppShellContext = {
    root,
    auroraLayer,
    screenMount,
    toastRegion,
    modalRoot,
    headerRoomPill: headerBar.headerRoomPill,
    headerRoomCodeLabel: headerBar.headerRoomCodeLabel,
    headerLockBtn: headerBar.headerLockBtn,
    headerSpectatorPill: headerBar.headerSpectatorPill,
    headerSpectatorCountLabel: headerBar.headerSpectatorCountLabel,
    headerBlockedPlayersBtn: headerBar.headerBlockedPlayersBtn,
    headerBlockedPlayersLabel: headerBar.headerBlockedPlayersLabel,
    hostShortcutsBtn: headerBar.hostShortcutsBtn,
    toastController,
    connectivity,
    sound,
    pwaInstall,
    swUpdate,
    reloadPage,
    publicBaseUrl,
    isDisposed: () => disposed,
    getActiveUiLocale,
    getOfflinePackReadiness: () => offlinePackReadiness,
    isFullscreenSupported: headerBar.isFullscreenSupported,
    isSingleKeyShortcutsEnabled: headerBar.isSingleKeyShortcutsEnabled,
    syncShortcutsChrome: headerBar.syncHostShortcutsButton,
    getSelectedHomeCountry: () => selectedHomeCountry,
    setSelectedHomeCountry: (country) => {
      selectedHomeCountry = country;
    },
    getPreferredAvatar: () => preferredAvatar,
    setPreferredAvatar: (avatar) => {
      preferredAvatar = avatar;
    },
    getPreferredNickname: () => preferredNickname,
    setPreferredNickname: (nickname) => {
      preferredNickname = nickname;
    },
    clearPendingDailyChallenge: () => {
      pendingDailyChallenge = null;
    },
    clearPendingSoloChallenge,
    getPendingRulePreset: () => pendingRulePreset,
    clearPendingRulePreset: () => {
      pendingRulePreset = null;
      pendingRulePresetSaved = false;
      clearUrlPresetParams();
    },
    prefetchDeferredEnglishIfNeeded: idlePrefetch.prefetchDeferredEnglishIfNeeded,
    updateUrlCountryParam,
    closeActiveModal: modalLaunchers.closeActiveModal,
    clearDeepLinkState: () => {
      isDeepLinked = false;
      initialRoomCode = "";
    },
    clearHomeDeepLink: (clearOpts) => mountedHomeView?.clearDeepLink(clearOpts),
    clearHomeResumeSession: () => mountedHomeView?.clearResumeSession(),
    setHomeOffline: (offline) => mountedHomeView?.setOffline(offline),
    getIsJoining: () => isJoining,
    getHomeError: () => homeError,
    setHomeJoinState: (next) => {
      if (next.isJoining !== undefined) isJoining = next.isJoining;
      if (next.error !== undefined) homeError = next.error;
      if (next.errorField !== undefined) homeErrorField = next.errorField;
      if (next.canSpectate !== undefined) homeCanSpectate = next.canSpectate;
      if (next.spectatorCount !== undefined) homeSpectatorCount = next.spectatorCount;
    },
    updateHomeJoinStatus: (joining, errorMessage, errorField, opts) =>
      mountedHomeView?.updateJoinStatus(joining, errorMessage, errorField, opts),
    isLocaleRerender: () => isLocaleRerender,
    hasMountedHomeView: () => mountedHomeView !== null,
    unmountHomeView,
    showHomeScreen: () => syncHomeScreenView(),
    focusMountedScreen,
    resetWindowScroll,
    syncHeaderChrome: headerBar.syncHeaderChrome,
    syncHeaderStatusStrip: headerBar.syncHeaderStatusStrip,
    syncDocumentTitle,
    syncUpdateToastVisibility,
    openDeferredModal: modalLaunchers.openDeferredModal,
    getActiveModal: modalLaunchers.getActiveModal,
    setActiveModal: modalLaunchers.setActiveModal,
    clearActiveModalState: modalLaunchers.clearActiveModalState,
    bumpModalGeneration: modalLaunchers.bumpModalGeneration,
    openTodayDailySummaryModal: modalLaunchers.openTodayDailySummaryModal,
    openDailyHubModalForCountry: modalLaunchers.openDailyHubModalForCountry,
    openStatsBackupModal: modalLaunchers.openStatsBackupModal,
    handleInstallAction: modalLaunchers.handleInstallAction,
    updateUrlRoomParam,
    clearUrlDailyParams,
  };

  const prefetchAll = (...loaders: readonly { prefetch: () => void }[]): void => {
    for (const loader of loaders) loader.prefetch();
  };

  const prefetchNamesDb = (country: GameCountry): void => {
    const db = databaseLoader.get();
    if (db?.getLoadedNameDatabase(country)) return;
    void (
      db
        ? db.loadNameDatabaseForCountry(country)
        : databaseLoader.load().then((m) => m.loadNameDatabaseForCountry(country))
    ).catch(() => {
      // benign-catch: best-effort country names database prefetch; session creation surfaces load errors
    });
  };

  const prefetchHostBase = (
    country: GameCountry,
    ...extra: readonly { prefetch: () => void }[]
  ): void => {
    prefetchAll(
      roomEngineLoader,
      constraintsLoader,
      botsLoader,
      scoringLoader,
      matchRecorderLoader,
      ...extra,
    );
    prefetchNamesDb(country);
  };

  const prefetchSoloChunks = (country: GameCountry): void =>
    prefetchHostBase(country, dailyEngineLoader, lobbyScreenLoader);

  const prefetchDailyChunks = (country: GameCountry): void =>
    prefetchHostBase(country, dailyEngineLoader, countdownScreenLoader, inputScreenLoader);

  const prefetchHostPartyChunks = (country: GameCountry): void =>
    prefetchHostBase(
      country,
      lobbyScreenLoader,
      hostTransportLoader,
      hostTransportBridgeLoader,
      peerJsLoader,
    );

  const prefetchJoinPartyChunks = (): void =>
    prefetchAll(
      clientTransportLoader,
      hostTransportBridgeLoader,
      lobbyScreenLoader,
      roomEngineLoader,
      peerJsLoader,
    );

  const withSessionController = (
    action: (ctrl: SessionController) => void,
    loadOptions?: { isJoiningAction?: boolean; prefetch?: () => void },
  ): void => {
    if (disposed) return;
    if (sessionController) {
      action(sessionController);
      return;
    }
    const gen = ++sessionControllerLoadGeneration;
    const isColdAsyncLoad = sessionControllerLoader.get() === null;
    if (loadOptions?.isJoiningAction && isColdAsyncLoad && !connectivity.isOffline()) {
      isJoining = true;
      homeError = null;
      homeErrorField = null;
      homeCanSpectate = false;
      homeSpectatorCount = 0;
      mountedHomeView?.updateJoinStatus(true, "", null, {
        canSpectate: false,
        spectatorCount: 0,
      });
    }
    if (isColdAsyncLoad) {
      loadOptions?.prefetch?.();
    }
    runDeferredModule(
      sessionControllerLoader,
      (mod) => {
        if (disposed || gen !== sessionControllerLoadGeneration) {
          return;
        }
        if (!sessionController) {
          sessionController = mod.createSessionController(shellContext);
        }
        action(sessionController);
      },
      (err) => {
        if (disposed || gen !== sessionControllerLoadGeneration) {
          return;
        }
        if (loadOptions?.isJoiningAction) {
          isJoining = false;
          homeError = { kind: "i18n", key: "app.screenLoadErr" };
          homeErrorField = "form";
          mountedHomeView?.updateJoinStatus(false, t("app.screenLoadErr"), "form", {
            canSpectate: false,
            spectatorCount: 0,
          });
        }
        reportDiagnostic("ui.session_controller_load", err, {
          failureStage: "chunk_load",
          errorKind: classifyErrorKind(err),
        });
        const errMsg = t("app.screenLoadErr");
        showToast(errMsg);
        announcePolite(errMsg);
      },
    );
  };

  const startDailyChallengeSession = (
    country: GameCountry = DEFAULT_COUNTRY_CODE,
    targetDateKey?: string,
  ): void => {
    withSessionController((ctrl) => ctrl.startDailyChallengeSession(country, targetDateKey), {
      prefetch: () => prefetchDailyChunks(country),
    });
  };

  const syncHomeScreenView = (): void => {
    auroraLayer.dataset.auroraPaused = "false";
    headerBar.syncHeaderChrome();
    syncDocumentTitle();
    setRumScreenPhase("home", null);
    swUpdate.setScreenPhase("home", null);

    if (mountedHomeView) {
      mountedHomeView.setOffline(connectivity.isOffline());
      mountedHomeView.setOfflinePackReadiness(offlinePackReadiness);
      mountedHomeView.updateJoinStatus(isJoining, resolveHomeErrorMessage(), homeErrorField, {
        canSpectate: homeCanSpectate,
        spectatorCount: homeSpectatorCount,
      });
      return;
    }

    const hadMountedView = screenMount.childElementCount > 0;
    const activeSavedHostSession = !isDeepLinked ? loadHostSession() : null;
    const resumeHostSessionInfo = activeSavedHostSession
      ? {
          roomCode: sanitizeRoomCode(activeSavedHostSession.roomCode),
          phase: activeSavedHostSession.room.phase,
          round: activeSavedHostSession.room.round,
          roundsCount: activeSavedHostSession.room.settings.roundsCount,
          playerCount: Object.keys(activeSavedHostSession.room.players).length,
        }
      : null;
    const activeSavedSession = loadPlayerSession();
    const resumeSession =
      !isDeepLinked &&
      activeSavedSession &&
      (!activeSavedHostSession ||
        sanitizeRoomCode(activeSavedSession.roomCode) !==
          sanitizeRoomCode(activeSavedHostSession.roomCode))
        ? {
            roomCode: sanitizeRoomCode(activeSavedSession.roomCode),
            nickname: activeSavedSession.nickname,
          }
        : null;
    const todayDateKey = getDailyDateKey(undefined, selectedHomeCountry);
    const dailyStorage = loadDailyChallengeState(undefined, selectedHomeCountry);
    const todayDailyResult = getDailyResultForDate(dailyStorage, todayDateKey);
    const activeDailyCheckpoint = !isDeepLinked ? loadDailyCheckpoint(selectedHomeCountry) : null;
    const activeDailyBase = activeDailyCheckpoint?.dailyChallenge
      ? {
          round: Math.max(1, activeDailyCheckpoint.room.round),
          roundsCount: activeDailyCheckpoint.room.settings.roundsCount,
          score:
            activeDailyCheckpoint.room.players[activeDailyCheckpoint.localPlayerId]?.score ?? 0,
          completedOutcomes: activeDailyCheckpoint.completedRoundOutcomes,
          roundRemainingMs: activeDailyCheckpoint.roundRemainingMs,
          phase: activeDailyCheckpoint.room.phase,
        }
      : null;
    const isTodayDailyCheckpoint = activeDailyCheckpoint?.dailyChallenge?.dateKey === todayDateKey;
    const todayDailyInProgress =
      !todayDailyResult && isTodayDailyCheckpoint ? activeDailyBase : null;
    const archiveDailyInProgress =
      activeDailyBase && activeDailyCheckpoint?.dailyChallenge && !isTodayDailyCheckpoint
        ? {
            ...activeDailyBase,
            dateKey: activeDailyCheckpoint.dailyChallenge.dateKey,
            puzzleNumber: activeDailyCheckpoint.dailyChallenge.puzzleNumber,
          }
        : null;
    const homeDailyState = {
      dateKey: todayDateKey,
      puzzleNumber: getDailyPuzzleNumber(todayDateKey),
      currentStreak: getEffectiveDailyStreak(dailyStorage, todayDateKey),
      bestStreak: dailyStorage.bestStreak,
      todayResult: todayDailyResult,
      inProgress: todayDailyInProgress,
      archiveInProgress: archiveDailyInProgress,
      country: selectedHomeCountry,
    };
    const activeSoloCheckpoint = !isDeepLinked ? loadSoloCheckpoint(selectedHomeCountry) : null;
    const soloCheckpointInfo = activeSoloCheckpoint
      ? {
          country: activeSoloCheckpoint.country,
          phase: activeSoloCheckpoint.room.phase,
          round: Math.max(1, activeSoloCheckpoint.room.round),
          roundsCount: activeSoloCheckpoint.room.settings.roundsCount,
          score: activeSoloCheckpoint.room.players[activeSoloCheckpoint.localPlayerId]?.score ?? 0,
          roundRemainingMs: activeSoloCheckpoint.roundRemainingMs,
        }
      : null;
    const activePendingDailyChallenge =
      !isDeepLinked &&
      pendingDailyChallenge &&
      pendingDailyChallenge.country === selectedHomeCountry
        ? pendingDailyChallenge
        : null;
    const pendingDailyChallengeCompleted = activePendingDailyChallenge
      ? Boolean(getDailyResultForDate(dailyStorage, activePendingDailyChallenge.dateKey))
      : false;
    const activePendingSoloChallenge =
      !isDeepLinked && pendingSoloChallenge?.country === selectedHomeCountry
        ? pendingSoloChallenge
        : null;
    const latestProfile = loadPlayerProfile();
    const homeView = createHomeScreen(
      {
        initialRoomCode:
          initialRoomCode ||
          (activeSavedSession ? sanitizeRoomCode(activeSavedSession.roomCode) : ""),
        initialNickname:
          activeSavedSession?.nickname || preferredNickname || latestProfile.nickname || "",
        initialAvatar: preferredAvatar,
        isDeepLinked,
        hideRoomCode: loadHideRoomCodePreference(),
        isJoining,
        errorMessage: resolveHomeErrorMessage(),
        errorField: homeErrorField,
        canSpectate: homeCanSpectate,
        spectatorCount: homeSpectatorCount,
        resumeSession,
        resumeHostSession: resumeHostSessionInfo,
        soloCheckpoint: soloCheckpointInfo,
        soloCareerStats: loadSoloCareerStats(selectedHomeCountry),
        dailyChallenge: homeDailyState,
        pendingDailyChallenge: activePendingDailyChallenge,
        pendingDailyChallengeCompleted,
        pendingSoloChallenge: activePendingSoloChallenge,
        pendingRulePreset: !isDeepLinked ? pendingRulePreset : null,
        pendingRulePresetSaved,
        dbCount: sessionController?.getDefaultDbCount() ?? NAMES_DB_COUNT,
        selectedCountry: selectedHomeCountry,
        isOffline: connectivity.isOffline(),
        offlinePackReady: offlinePackReadiness[selectedHomeCountry],
        offlinePackReadiness,
        installMode: pwaInstall.getState().canInstallOnHome ? pwaInstall.getState().mode : "none",
      },
      {
        onSoloQuickPlay: (nickname) =>
          withSessionController(
            (ctrl) => ctrl.createHostSession({ soloMode: true, initialNickname: nickname }),
            { prefetch: () => prefetchSoloChunks(selectedHomeCountry) },
          ),
        onResumeSoloCheckpoint: () => {
          const latestSoloCheckpoint = loadSoloCheckpoint(selectedHomeCountry);
          if (latestSoloCheckpoint) {
            withSessionController((ctrl) => ctrl.resumeSoloDailyCheckpoint(latestSoloCheckpoint), {
              prefetch: () => prefetchSoloChunks(resolveGameCountry(latestSoloCheckpoint.country)),
            });
          } else {
            rerenderHomeIfNotInRoom();
          }
        },
        onDiscardSoloCheckpoint: () => {
          clearSoloCheckpoint(selectedHomeCountry);
          rerenderHomeIfNotInRoom();
        },
        onStartDailyChallenge: () => startDailyChallengeSession(selectedHomeCountry),
        onResumeDailyChallenge: () => startDailyChallengeSession(selectedHomeCountry),
        onResumeArchiveDailyChallenge: (dateKey) =>
          startDailyChallengeSession(selectedHomeCountry, dateKey),
        onDiscardDailyCheckpoint: () => {
          clearDailyCheckpoint(selectedHomeCountry);
          rerenderHomeIfNotInRoom();
        },
        onAcceptDailyChallenge: (challenge) =>
          withSessionController((ctrl) => ctrl.acceptDailyChallenge(challenge), {
            prefetch: () => prefetchDailyChunks(challenge.country),
          }),
        onDismissDailyChallenge: () => {
          pendingDailyChallenge = null;
          clearUrlDailyParams();
          rerenderHomeIfNotInRoom();
        },
        onAcceptSoloChallenge: (challenge) =>
          withSessionController((ctrl) => ctrl.acceptSoloChallenge(challenge), {
            prefetch: () => prefetchDailyChunks(challenge.country),
          }),
        onDismissSoloChallenge: () => {
          clearPendingSoloChallenge();
          rerenderHomeIfNotInRoom();
        },
        onHostImportedPreset: (preset) => {
          selectedHomeCountry = preset.country;
          withSessionController(
            (ctrl) => ctrl.createHostSession({ soloMode: false, initialCustomPreset: preset }),
            { prefetch: () => prefetchHostPartyChunks(preset.country) },
          );
        },
        onImportedPresetSaveResult: (saved, toastMessage) => {
          if (saved) {
            pendingRulePresetSaved = true;
            clearUrlPresetParams();
          }
          if (toastMessage) showToast(toastMessage);
        },
        onDismissImportedPreset: () => {
          shellContext.clearPendingRulePreset();
          rerenderHomeIfNotInRoom();
        },
        onViewDailySummary: () => modalLaunchers.openTodayDailySummaryModal(selectedHomeCountry),
        onOpenDailyHub: () => modalLaunchers.openDailyHubModalForCountry(selectedHomeCountry),
        onDailyRollover: rerenderHomeIfNotInRoom,
        onCreateHostRoom: () =>
          withSessionController((ctrl) => ctrl.createHostSession({ soloMode: false }), {
            prefetch: () => prefetchHostPartyChunks(selectedHomeCountry),
          }),
        onCountryChange: (country) => {
          const nextCountry = resolveGameCountry(country);
          if (nextCountry === selectedHomeCountry) return;
          selectedHomeCountry = nextCountry;
          saveHomeCountry(nextCountry);
          saveHostSettings({ country: nextCountry });
          updateUrlCountryParam(nextCountry);
          syncCountryPrefetch(nextCountry);
          if (!(sessionController?.isInRoom() ?? false)) {
            unmountHomeView();
            syncHomeScreenView();
            root
              .querySelector<HTMLButtonElement>(
                `#btn-home-country-trigger, #btn-home-country-${selectedHomeCountry}`,
              )
              ?.focus();
          }
        },
        onJoinRoom: (code, nick, avatar, joinOpts) =>
          withSessionController(
            (ctrl) =>
              ctrl.joinExistingRoom(code, nick, avatar, { asSpectator: joinOpts?.asSpectator }),
            { isJoiningAction: true, prefetch: prefetchJoinPartyChunks },
          ),
        onNicknameChange: (nickname) => {
          const trimmed = nickname.trim().slice(0, 18);
          if (!trimmed) return;
          preferredNickname = trimmed;
          savePlayerProfile({ nickname: trimmed });
        },
        onAvatarChange: (avatar) => {
          preferredAvatar = { ...avatar };
          savePlayerAvatar(preferredAvatar);
        },
        onNotify: showToast,
        onClearDeepLink: () => {
          isDeepLinked = false;
          initialRoomCode = "";
          updateUrlRoomParam(null);
        },
        onResumeSession: (code, nick) =>
          withSessionController((ctrl) => ctrl.joinExistingRoom(code, nick), {
            isJoiningAction: true,
            prefetch: prefetchJoinPartyChunks,
          }),
        onDismissResumeSession: () => {
          clearPlayerSession();
          initialRoomCode = "";
        },
        onResumeHostSession: () => {
          const latestHostSession = loadHostSession();
          if (latestHostSession) {
            withSessionController((ctrl) => ctrl.resumeHostSession(latestHostSession), {
              prefetch: () =>
                prefetchHostPartyChunks(
                  resolveGameCountry(latestHostSession.room.settings.country),
                ),
            });
          } else {
            syncHomeScreenView();
          }
        },
        onDismissResumeHostSession: () => {
          if (sessionController) {
            sessionController.clearHostSessionAndCancel();
          } else {
            clearHostSession();
          }
        },
        onExploreNames: () =>
          modalLaunchers.openNameExplorerModal({ country: selectedHomeCountry }),
        onInstallClick: modalLaunchers.handleInstallAction,
        onOpenPrivacyNotice: modalLaunchers.openPrivacyNoticeModal,
      },
    );
    screenMount.replaceChildren(homeView.element);
    mountedHomeView = homeView;
    resetWindowScroll();
    focusMountedScreen(hadMountedView);
    homeView.focusPrimaryInput();
    syncUpdateToastVisibility();
  };

  // Apply active locale metadata at mount and subscribe to live switches
  applyDocumentLocale(getLocale());
  const unsubscribeLocale = subscribeLocale(() => {
    if (disposed) return;
    idlePrefetch.scheduleDeferredEnglishIdlePrefetch();
    idlePrefetch.scheduleOfflinePackIdleWarm();
    refreshOfflinePackReadiness();
    const switcherHadFocus = document.activeElement === headerBar.langSwitcherBtn;
    const readDraft = (selector: string): string =>
      root.querySelector<HTMLInputElement>(selector)?.value ?? "";
    const restoreDraft = (selector: string, value: string): void => {
      const input = root.querySelector<HTMLInputElement>(selector);
      if (input && input.value !== value) {
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
    };
    const runLocaleRerender = (fn: () => void): void => {
      isLocaleRerender = true;
      try {
        fn();
      } finally {
        isLocaleRerender = false;
      }
    };

    const inRoom = sessionController?.isInRoom() ?? false;
    const draftRoom = readDraft("#inp-room");
    const draftNick = readDraft("#inp-nick");
    const hadVisibleHomeError =
      !inRoom && Boolean(root.querySelector("#home-error-banner:not([hidden])"));

    toastRegion.setAttribute("aria-label", t("nav.toastsAria"));
    headerBar.applyLocaleChange();
    audioPopover.sync();

    if (sessionController) {
      sessionController.handleLocaleChange({ readDraft, restoreDraft, runLocaleRerender });
    }
    if (!inRoom) {
      if (sessionController?.hasRecoveryView()) {
        headerBar.syncHeaderChrome();
        syncDocumentTitle();
      } else {
        unmountHomeView();
        runLocaleRerender(() => {
          syncHomeScreenView();
        });
      }
    }

    if (draftRoom) restoreDraft("#inp-room", draftRoom);
    if (draftNick) restoreDraft("#inp-nick", draftNick);
    if (!inRoom && hadVisibleHomeError && homeError) {
      mountedHomeView?.updateJoinStatus(isJoining, resolveHomeErrorMessage(), homeErrorField, {
        canSpectate: homeCanSpectate,
        spectatorCount: homeSpectatorCount,
      });
    }

    const reopenedModal = modalLaunchers.reopenActiveModalForLocaleIfNeeded();

    if (toastController.getActiveTag() === SW_UPDATE_TOAST_TAG) {
      syncUpdateToastVisibility(true);
    }

    if (switcherHadFocus && !reopenedModal) {
      headerBar.langSwitcherBtn.focus({ preventScroll: true });
    }
  });

  const unsubscribeSwUpdate = swUpdate.subscribe(() => {
    if (disposed) return;
    syncUpdateToastVisibility();
  });

  const syncCountryPrefetch = (country: GameCountry): void => {
    if (getCountryBootMeta(country).prefetch) {
      idlePrefetch.scheduleCountryDatasetIdlePrefetch(country);
    } else {
      idlePrefetch.cancelCountryDatasetIdlePrefetch();
    }
    idlePrefetch.scheduleOfflinePackIdleWarm();
    refreshOfflinePackReadiness();
  };

  // Initial mount
  syncHomeScreenView();
  syncUpdateToastVisibility();
  void deferredPwaInstall?.hydrate();
  void deferredSwUpdate?.hydrate();
  idlePrefetch.scheduleDeferredEnglishIdlePrefetch();
  syncCountryPrefetch(selectedHomeCountry);
  idlePrefetch.scheduleAudioIdlePrefetch();
  if (isDeepLinked && !disposed && connectivity.isOnline() && !isSaveDataEnabled()) {
    prefetchAll(
      sessionControllerLoader,
      clientTransportLoader,
      hostTransportBridgeLoader,
      peerJsLoader,
    );
  }

  // Lazily parse ?preset= deep links in production so preset storage & bitmask logic stay out of the initial entry bundle
  if (invalidPresetQuerySync) {
    clearUrlPresetParams();
    showToast(t("app.presetInvalidLink"));
  } else if (hasPresetQuery && !cachedPresetBannerMod) {
    void importedPresetBannerLoader
      .load()
      .then((presetBannerMod) => {
        if (disposed || isInRoom()) return;
        const parsedPreset = presetBannerMod.extractRulePresetFromUrl(rawInitialSearch);
        if (!parsedPreset) {
          clearUrlPresetParams();
          showToast(t("app.presetInvalidLink"));
          return;
        }
        pendingRulePreset = parsedPreset;
        selectedHomeCountry = parsedPreset.country;
        syncCountryPrefetch(selectedHomeCountry);
        clearUrlPresetParams();
        rerenderHomeIfNotInRoom();
      })
      .catch((err) => {
        reportDiagnostic("ui.preset_import", err, {
          failureStage: "chunk_load",
          errorKind: classifyErrorKind(err),
        });
        if (!disposed && !isInRoom()) {
          showToast(t("app.presetLoadErr"));
        }
      });
  }

  // If opened via an out-of-range ?daily= deep link, clear URL params and inform the player on Home
  if (rejectedInitialDailyDateStatus) {
    clearUrlDailyParams();
    showToast(
      t(
        rejectedInitialDailyDateStatus === "future"
          ? "app.dailyDateFuture"
          : "app.dailyDatePreLaunch",
      ),
    );
  } else if (hasSoloQuery) {
    const applySolo = (parsed: SoloChallengeDeepLink | null): void => {
      if (!parsed) {
        clearPendingSoloChallenge();
        showToast(t("soloBanner.invalidLink"));
        return;
      }
      pendingSoloChallenge = parsed;
      selectedHomeCountry = parsed.country;
      syncCountryPrefetch(parsed.country);
      rerenderHomeIfNotInRoom();
    };
    if (cachedSoloBannerMod) {
      if (!pendingSoloChallenge) applySolo(null);
    } else {
      void dailyChallengeBannerLoader
        .load()
        .then((mod) => {
          if (!disposed && !isInRoom()) {
            applySolo(mod.extractSoloChallengeFromUrl(rawInitialSearch));
          }
        })
        .catch(() => {
          // benign-catch: non-critical solo challenge banner chunk failure
        });
    }
  }

  // If opened via a ?daily= deep link that the player already completed, open the comparison modal directly
  if (!urlRoomCode && pendingDailyChallenge) {
    const existingDailyStorage = loadDailyChallengeState(undefined, pendingDailyChallenge.country);
    if (getDailyResultForDate(existingDailyStorage, pendingDailyChallenge.dateKey)) {
      modalLaunchers.openTodayDailySummaryModal(pendingDailyChallenge.country, {
        dateKey: pendingDailyChallenge.dateKey,
        challenger: pendingDailyChallenge,
      });
    }
  } else if (!urlRoomCode && urlLaunchMode) {
    clearUrlModeParam();
    if (urlLaunchMode === "daily") {
      startDailyChallengeSession(selectedHomeCountry);
    } else {
      withSessionController((ctrl) => ctrl.createHostSession({ soloMode: true }), {
        prefetch: () => prefetchSoloChunks(selectedHomeCountry),
      });
    }
  }

  // Auto-open How to Play once for brand-new visitors landing directly on Home
  const initialSearchParams = new URLSearchParams(rawInitialSearch);
  const arrivedViaDeepLink =
    Boolean(urlRoomCode) ||
    Boolean(pendingDailyChallenge) ||
    Boolean(rejectedInitialDailyDateStatus) ||
    hasPresetQuery ||
    Boolean(pendingRulePreset) ||
    Boolean(urlLaunchMode) ||
    initialSearchParams.has("room") ||
    initialSearchParams.has("daily") ||
    initialSearchParams.has("preset") ||
    initialSearchParams.has("solo") ||
    initialSearchParams.has("mode");

  const isInRoom = (): boolean => sessionController?.isInRoom() ?? false;

  if (
    mountedHomeView &&
    !isInRoom() &&
    !modalLaunchers.getActiveModal() &&
    !arrivedViaDeepLink &&
    getBrowserStorage("localStorage") !== null &&
    !hasSeenHowToPlay() &&
    !(hadPriorGameplayHistoryOnMount || hasPriorGameplayHistory())
  ) {
    modalLaunchers.openHowToPlayModalForCurrentContext({ automatic: true });
  }

  // React to browser online/offline transitions without remounting `#screen-mount`
  const unsubscribeConnectivity = connectivity.subscribe((online) => {
    if (disposed) return;
    headerBar.syncOfflineIndicator();
    announcePolite(t(online ? "onA" : "offA"));
    mountedHomeView?.setOffline(!online);
    modalLaunchers.syncOfflineStatus({ offline: !online, readiness: offlinePackReadiness });
    if (online && homeError?.kind === "i18n" && homeError.key === "offJ") {
      homeError = null;
      homeErrorField = null;
      mountedHomeView?.updateJoinStatus(isJoining, "", null);
    }
    sessionController?.handleConnectivityChange(online);
    if (online) {
      if ("hydrate" in swUpdate && typeof swUpdate.hydrate === "function") {
        void (swUpdate.hydrate as () => Promise<void>)();
      }
      if ("hydrate" in pwaInstall && typeof pwaInstall.hydrate === "function") {
        void (pwaInstall.hydrate as () => Promise<void>)();
      }
      swUpdate.checkForUpdate();
      idlePrefetch.scheduleAudioIdlePrefetch();
      idlePrefetch.scheduleOfflinePackIdleWarm();
      if (
        !(sessionController?.isInRoom() ?? false) &&
        getCountryBootMeta(selectedHomeCountry).prefetch
      ) {
        idlePrefetch.scheduleCountryDatasetIdlePrefetch();
      }
    } else {
      idlePrefetch.cancelCountryDatasetIdlePrefetch();
      idlePrefetch.cancelAudioIdlePrefetch();
      idlePrefetch.cancelOfflinePackIdleWarm();
      refreshOfflinePackReadiness();
    }
  });

  // React to PWA installability / standalone / appinstalled transitions in-place
  const unsubscribePwaInstall = pwaInstall.subscribe((installState) => {
    if (disposed) return;
    mountedHomeView?.setInstallMode(installState.canInstallOnHome ? installState.mode : "none");
    sessionController?.handlePwaInstallChange(installState);
    if (installState.isInstalled) {
      modalLaunchers.closeIosInstallGuideIfOpen();
    }
  });

  const unsubscribePwaInstalled = pwaInstall.onInstalled(() => {
    if (disposed) return;
    const msg = t("pwa.installedToast");
    showToast(msg);
    announcePolite(msg);
  });

  // Auto-rejoin seamlessly when URL ?room=CODE matches a confirmed saved player session
  if (
    savedSession &&
    isValidReconnectToken(savedSession.reconnectToken) &&
    urlRoomCode &&
    sanitizeRoomCode(savedSession.roomCode) === urlRoomCode
  ) {
    withSessionController(
      (ctrl) =>
        ctrl.joinExistingRoom(savedSession.roomCode, savedSession.nickname, undefined, {
          asSpectator: savedSession.role === "spectator",
        }),
      { isJoiningAction: true, prefetch: prefetchJoinPartyChunks },
    );
  }

  const hasActiveUnpersistedSession = (): boolean =>
    !disposed && (sessionController?.hasActiveUnpersistedSession() ?? false);

  const hasActiveRoomSession = (): boolean =>
    !disposed && (sessionController?.hasActiveRoomSession() ?? false);

  const notifyOfflinePreloadError = (): void => {
    if (disposed) return;
    showToast(t("pwa.offlineChunkErr"));
  };

  const dispose = (): void => {
    disposed = true;
    sessionControllerLoadGeneration += 1;
    idlePrefetch.dispose();
    unsubscribeLocale();
    unsubscribeSwUpdate();
    unsubscribeConnectivity();
    unsubscribePwaInstall();
    unsubscribePwaInstalled();
    connectivity.dispose();
    if (ownsPwaInstall) {
      pwaInstall.dispose();
    }
    if (ownsSwUpdate) {
      swUpdate.dispose();
    }
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("beforeunload", onBeforeUnload);
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener("popstate", onPopState);
    headerBar.dispose();
    audioPopover.dispose();
    modalLaunchers.dispose();
    toastController.dispose();
    unmountHomeView();
    sessionController?.dispose();
    sessionController = null;
    unmountRootAnnouncer();
    lazySound.dispose();
    root.replaceChildren();
  };

  return Object.assign(dispose, {
    hasActiveUnpersistedSession,
    hasActiveRoomSession,
    notifyOfflinePreloadError,
  });
}
