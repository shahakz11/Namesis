/**
 * Deferred modal launchers and active modal lifecycle state for the Namesis shell.
 *
 * Loads `src/ui/modals.ts` lazily via `modalsLoader` with generation guards to
 * prevent stale async opens after navigation, teardown, or newer modal triggers.
 */

import type { SoundController } from "@/audio";
import { CANONICAL_ORIGIN } from "@/config/site";
import { getDailyDateKey, isValidDailyDateKey } from "@/engine/dailyDate";
import { t, tLocale } from "@/i18n";
import {
  getDailyResultForDate,
  getEffectiveDailyStreak,
  loadDailyChallengeState,
  loadPlayerProfile,
} from "@/network/storage";
import {
  buildDailyChallengeUrl,
  type DailyChallengeDeepLink,
  sanitizeBaseUrl,
} from "@/network/url";
import { DEFAULT_COUNTRY_CODE, type GameCountry, type PlayerAvatar, type UiLocale } from "@/types";
import { isIosInstallMode } from "../deferredPwaInstall";
import type { ModalHandle } from "../exitConfirmDialog";
import { runDeferredModule } from "../lazyLoader";
import { modalsLoader } from "../loaders/componentLoaders";
import type { PwaInstallController } from "../pwaInstall";
import type { ShortcutsContext } from "./headerBar";

interface OpenDeferredModalOptions {
  guard?: () => boolean;
  open: (mod: typeof import("../modals")) => ModalHandle | null;
  reopenForLocale?: () => void;
  getErrorMessage: () => string;
}

interface ModalLaunchersDeps {
  modalRoot: HTMLElement;
  sound: SoundController;
  pwaInstall: PwaInstallController;
  publicBaseUrl: string;
  isDisposed: () => boolean;
  showToast: (message: string) => void;
  syncToastBottomOffset: (mountedInModal: boolean) => void;
  getActiveUiLocale: () => UiLocale;
  getActiveCountry: () => GameCountry;
  getPreferredNickname: () => string;
  setPreferredAvatar: (avatar: PlayerAvatar) => void;
  syncHomeScreenIfMounted: () => void;
  startDailyChallengeSession: (country: GameCountry, targetDateKey?: string) => void;
  getShortcutsContext: () => ShortcutsContext;
  isFullscreenSupported: () => boolean;
  isSingleKeyShortcutsEnabled: () => boolean;
  setSingleKeyShortcutsEnabled: (enabled: boolean) => void;
  syncHostShortcutsButton: () => void;
}

interface ModalLaunchersController {
  openDeferredModal: (modalOptions: OpenDeferredModalOptions) => void;
  getActiveModal: () => ModalHandle | null;
  setActiveModal: (modal: ModalHandle | null, reopenForLocale?: (() => void) | null) => void;
  closeActiveModal: () => void;
  clearActiveModalState: () => void;
  bumpModalGeneration: () => void;
  isShortcutsModalOpen: () => boolean;
  closeShortcutsModalIfOpen: () => void;
  closeIosInstallGuideIfOpen: () => void;
  reopenActiveModalForLocaleIfNeeded: () => boolean;
  openHowToPlayModalForCurrentContext: () => void;
  openShortcutsModalForCurrentContext: () => void;
  toggleShortcutsModal: () => void;
  handleInstallAction: () => void;
  openTodayDailySummaryModal: (
    country?: GameCountry,
    dateKeyOrOptions?: string | { dateKey?: string; challenger?: DailyChallengeDeepLink | null },
  ) => void;
  openStatsBackupModal: (options?: { returnToDailyHubCountry?: GameCountry }) => void;
  openDailyHubModalForCountry: (country?: GameCountry, initialTab?: "stats" | "archive") => void;
  dispose: () => void;
}

export function createModalLaunchers(deps: ModalLaunchersDeps): ModalLaunchersController {
  const { modalRoot, sound, pwaInstall, publicBaseUrl, showToast, syncToastBottomOffset } = deps;
  let localDisposed = false;
  let activeModal: ModalHandle | null = null;
  let activeHostShortcutsModal: ModalHandle | null = null;
  let reopenActiveModalForLocale: (() => void) | null = null;
  let modalGeneration = 0;

  const isClosedOut = (): boolean => localDisposed || deps.isDisposed();

  const openDeferredModal = (modalOptions: OpenDeferredModalOptions): void => {
    const gen = ++modalGeneration;
    runDeferredModule(
      modalsLoader,
      (mod) => {
        if (
          isClosedOut() ||
          gen !== modalGeneration ||
          (modalOptions.guard && !modalOptions.guard())
        ) {
          return;
        }
        if (activeModal) {
          activeModal.close();
          activeModal = null;
        }
        const modal = modalOptions.open(mod);
        if (!modal) {
          return;
        }
        activeModal = modal;
        if (modalOptions.reopenForLocale) {
          reopenActiveModalForLocale = modalOptions.reopenForLocale;
        }
      },
      () => {
        if (!isClosedOut() && gen === modalGeneration) {
          showToast(modalOptions.getErrorMessage());
        }
      },
    );
  };

  const clearActiveModalState = (): void => {
    activeModal = null;
    reopenActiveModalForLocale = null;
    syncToastBottomOffset(false);
  };

  const closeActiveModal = (): void => {
    if (activeModal) {
      activeModal.close();
      activeModal = null;
    }
    reopenActiveModalForLocale = null;
  };

  const isShortcutsModalOpen = (): boolean =>
    activeHostShortcutsModal !== null && activeModal === activeHostShortcutsModal;

  const closeShortcutsModalIfOpen = (): void => {
    if (!activeHostShortcutsModal) return;
    const shortcutsToClose = activeHostShortcutsModal;
    activeHostShortcutsModal = null;
    if (activeModal === shortcutsToClose) {
      activeModal = null;
      reopenActiveModalForLocale = null;
    }
    shortcutsToClose.close();
  };

  const closeIosInstallGuideIfOpen = (): void => {
    if (activeModal?.element.id === "ios-install-guide-dialog") {
      activeModal.close();
      activeModal = null;
      reopenActiveModalForLocale = null;
    }
  };

  const reopenActiveModalForLocaleIfNeeded = (): boolean => {
    if (!activeModal || !reopenActiveModalForLocale) {
      return false;
    }
    const reopen = reopenActiveModalForLocale;
    reopenActiveModalForLocale = null;
    activeModal.close();
    activeModal = null;
    reopen();
    return true;
  };

  const openHowToPlayModalForCurrentContext = (): void => {
    openDeferredModal({
      open: (mod) =>
        mod.openHowToPlayModal(modalRoot, clearActiveModalState, deps.getActiveCountry()),
      reopenForLocale: openHowToPlayModalForCurrentContext,
      getErrorMessage: () => t("nav.helpErr"),
    });
  };

  const openIosInstallGuideModalForCurrentContext = (): void => {
    openDeferredModal({
      guard: () => !pwaInstall.getState().isInstalled,
      open: (mod) =>
        mod.openIosInstallGuideModal(
          modalRoot,
          clearActiveModalState,
          pwaInstall.getState().iosBrowser ?? "safari",
        ),
      reopenForLocale: openIosInstallGuideModalForCurrentContext,
      getErrorMessage: () => t("pwa.guideLoadErr"),
    });
  };

  const handleInstallAction = (): void => {
    sound.unlock();
    const state = pwaInstall.getState();
    if (state.isInstalled) return;
    if (state.mode === "native") {
      void pwaInstall.triggerNativeInstall();
      return;
    }
    if (isIosInstallMode(state.mode)) {
      openIosInstallGuideModalForCurrentContext();
    }
  };

  const openShortcutsModalForCurrentContext = (): void => {
    if (!deps.getShortcutsContext().showShortcutsBtn) return;
    openDeferredModal({
      guard: () => deps.getShortcutsContext().showShortcutsBtn,
      open: (mod) => {
        const currentCtx = deps.getShortcutsContext();
        const shortcutsModal = mod.openHostShortcutsModal(modalRoot, {
          showFullscreenShortcut: deps.isFullscreenSupported(),
          isHost: currentCtx.isHostInRoom,
          isSoloSession: currentCtx.isSoloSession,
          isDailyChallenge: currentCtx.isDailyChallenge,
          singleKeyShortcutsEnabled: deps.isSingleKeyShortcutsEnabled(),
          onToggleSingleKeyShortcuts: (nextEnabled) => {
            deps.setSingleKeyShortcutsEnabled(nextEnabled);
          },
          onClose: () => {
            if (activeHostShortcutsModal === shortcutsModal) {
              activeHostShortcutsModal = null;
            }
            clearActiveModalState();
            deps.syncHostShortcutsButton();
          },
        });
        activeHostShortcutsModal = shortcutsModal;
        activeModal = shortcutsModal;
        deps.syncHostShortcutsButton();
        return shortcutsModal;
      },
      reopenForLocale: openShortcutsModalForCurrentContext,
      getErrorMessage: () => t("nav.hostShortcutsErr"),
    });
  };

  const toggleShortcutsModal = (): void => {
    if (!deps.getShortcutsContext().showShortcutsBtn) return;
    if (activeHostShortcutsModal && activeModal === activeHostShortcutsModal) {
      activeHostShortcutsModal.close();
      return;
    }
    openShortcutsModalForCurrentContext();
  };

  const openTodayDailySummaryModal = (
    country: GameCountry = DEFAULT_COUNTRY_CODE,
    dateKeyOrOptions?: string | { dateKey?: string; challenger?: DailyChallengeDeepLink | null },
  ): void => {
    const todayDateKey = getDailyDateKey(undefined, country);
    const requestedDateKey =
      typeof dateKeyOrOptions === "string" ? dateKeyOrOptions : dateKeyOrOptions?.dateKey;
    const challenger =
      typeof dateKeyOrOptions === "string" ? null : (dateKeyOrOptions?.challenger ?? null);
    const dateKey =
      requestedDateKey && isValidDailyDateKey(requestedDateKey) ? requestedDateKey : todayDateKey;
    const dailyStorage = loadDailyChallengeState(undefined, country);
    const targetResult = getDailyResultForDate(dailyStorage, dateKey);
    if (!targetResult) return;

    const baseShareUrl = sanitizeBaseUrl(publicBaseUrl) || CANONICAL_ORIGIN;
    const profileNick = (deps.getPreferredNickname() || loadPlayerProfile().nickname || "").trim();
    const defaultPlayerNick = t("app.defaultPlayerNick");
    const heDefaultPlayerNick = tLocale("he", "app.defaultPlayerNick");
    const challengerName =
      profileNick &&
      profileNick !== defaultPlayerNick &&
      profileNick !== heDefaultPlayerNick &&
      profileNick !== "Player"
        ? profileNick
        : undefined;
    const activeLocale = deps.getActiveUiLocale();
    const shareUrl =
      buildDailyChallengeUrl(baseShareUrl, {
        dateKey: targetResult.dateKey,
        country,
        targetScore: targetResult.score,
        challengerName,
        locale: activeLocale,
      }) ?? baseShareUrl;
    openDeferredModal({
      open: (mod) =>
        mod.openDailySummaryModal(modalRoot, {
          result: targetResult,
          currentStreak: getEffectiveDailyStreak(dailyStorage, todayDateKey),
          bestStreak: dailyStorage.bestStreak,
          shareUrl,
          country,
          challenger,
          locale: activeLocale,
          isArchive: dateKey !== todayDateKey,
          onNotify: showToast,
          onOpenDailyHub: (initialTab) => openDailyHubModalForCountry(country, initialTab),
          onPlayTodayDaily: () => deps.startDailyChallengeSession(country),
          onClose: () => {
            activeModal = null;
            reopenActiveModalForLocale = null;
          },
        }),
      reopenForLocale: () => openTodayDailySummaryModal(country, { dateKey, challenger }),
      getErrorMessage: () => t("app.dailySummaryLoadErr"),
    });
  };

  const openStatsBackupModal = (options?: { returnToDailyHubCountry?: GameCountry }): void => {
    const returnCountry = options?.returnToDailyHubCountry;
    openDeferredModal({
      open: (mod) =>
        mod.openStatsBackupModal(modalRoot, {
          onBack: returnCountry
            ? () => openDailyHubModalForCountry(returnCountry, "stats")
            : undefined,
          onRestored: (_summary, status) => {
            const restoredAvatar = loadPlayerProfile().avatar;
            if (restoredAvatar) {
              deps.setPreferredAvatar(restoredAvatar);
            }
            deps.syncHomeScreenIfMounted();
            if (returnCountry && status !== "partial") {
              openDailyHubModalForCountry(returnCountry, "stats");
            }
          },
          onNotify: showToast,
          onClose: () => {
            activeModal = null;
            reopenActiveModalForLocale = null;
          },
        }),
      reopenForLocale: () => openStatsBackupModal(options),
      getErrorMessage: () => t("modals.backup.loadErr"),
    });
  };

  const openDailyHubModalForCountry = (
    country: GameCountry = DEFAULT_COUNTRY_CODE,
    initialTab: "stats" | "archive" = "stats",
  ): void => {
    const todayDateKey = getDailyDateKey(undefined, country);
    const dailyStorage = loadDailyChallengeState(undefined, country);
    let activeTab: "stats" | "archive" = initialTab;
    openDeferredModal({
      open: (mod) =>
        mod.openDailyHubModal(modalRoot, {
          country,
          todayDateKey,
          storage: dailyStorage,
          initialTab: activeTab,
          onTabChange: (tab) => {
            activeTab = tab;
          },
          onPlayDate: (dateKey) => deps.startDailyChallengeSession(country, dateKey),
          onViewResult: (dateKey) => openTodayDailySummaryModal(country, dateKey),
          onOpenBackup: () => openStatsBackupModal({ returnToDailyHubCountry: country }),
          onNotify: showToast,
          onClose: () => {
            activeModal = null;
            reopenActiveModalForLocale = null;
          },
        }),
      reopenForLocale: () => openDailyHubModalForCountry(country, activeTab),
      getErrorMessage: () => t("app.dailyArchiveLoadErr"),
    });
  };

  const dispose = (): void => {
    if (localDisposed) return;
    localDisposed = true;
    modalGeneration += 1;
    activeModal?.close();
    activeModal = null;
    activeHostShortcutsModal = null;
    reopenActiveModalForLocale = null;
  };

  return {
    openDeferredModal,
    getActiveModal: () => activeModal,
    setActiveModal: (modal, reopenForLocale) => {
      activeModal = modal;
      if (reopenForLocale !== undefined) {
        reopenActiveModalForLocale = reopenForLocale;
      }
    },
    closeActiveModal,
    clearActiveModalState,
    bumpModalGeneration: () => {
      modalGeneration += 1;
    },
    isShortcutsModalOpen,
    closeShortcutsModalIfOpen,
    closeIosInstallGuideIfOpen,
    reopenActiveModalForLocaleIfNeeded,
    openHowToPlayModalForCurrentContext,
    openShortcutsModalForCurrentContext,
    toggleShortcutsModal,
    handleInstallAction,
    openTodayDailySummaryModal,
    openStatsBackupModal,
    openDailyHubModalForCountry,
    dispose,
  };
}
