/**
 * Deferred modal launchers and active modal lifecycle state for the Namesis shell.
 *
 * Loads each modal domain lazily via its dedicated per-modal loader with
 * generation guards to prevent stale async opens after navigation, teardown,
 * or newer modal triggers.
 */

import type { SoundController } from "@/audio";
import { CANONICAL_ORIGIN } from "@/config/site";
import { getDailyDateKey, isValidDailyDateKey } from "@/engine/dailyDate";
import { t, tLocale } from "@/i18n";
import {
  getDailyResultForDate,
  getEffectiveDailyStreak,
  loadDailyChallengeState,
} from "@/network/storage/dailyHistory";
import { markHowToPlaySeen } from "@/network/storage/preferences";
import { loadPlayerProfile } from "@/network/storage/profile";
import { buildDailyChallengeUrl, sanitizeBaseUrl } from "@/network/url";
import type { DailyChallengeDeepLink } from "@/types";
import { DEFAULT_COUNTRY_CODE, type GameCountry, type PlayerAvatar, type UiLocale } from "@/types";
import { isIosInstallMode } from "../deferredPwaInstall";
import type { ModalHandle } from "../exitConfirmDialog";
import { type LazyModuleLoader, runDeferredModule } from "../lazyLoader";
import {
  dailyHubModalLoader,
  dailySummaryModalLoader,
  hostShortcutsModalLoader,
  howToPlayModalLoader,
  iosInstallGuideModalLoader,
  nameExplorerModalLoader,
  statsBackupModalLoader,
} from "../loaders/componentLoaders";
import type { ModalRoundTimerSource } from "../modals/roundTimerSubbar";
import type { PwaInstallController } from "../pwaInstall";
import type { ActiveRoundTimerState } from "../sessionTypes";
import type { ShortcutsContext } from "./headerBar";

interface OpenDeferredModalOptions<T> {
  loader: LazyModuleLoader<T>;
  guard?: () => boolean;
  open: (mod: T) => ModalHandle | null;
  reopenForLocale?: () => void;
  preserveSoloPauseOnReplace?: boolean;
  getErrorMessage: () => string;
  suppressErrorToast?: boolean;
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
  isOnHomeScreen?: () => boolean;
  startDailyChallengeSession: (country: GameCountry, targetDateKey?: string) => void;
  getShortcutsContext: () => ShortcutsContext;
  isFullscreenSupported: () => boolean;
  isSingleKeyShortcutsEnabled: () => boolean;
  setSingleKeyShortcutsEnabled: (enabled: boolean) => void;
  syncHostShortcutsButton: () => void;
  getActiveRoundTimerState?: () => ActiveRoundTimerState | null;
  pauseSoloRoundForModal?: () => boolean;
  resumeSoloRoundFromModal?: () => boolean;
}

interface OpenNameExplorerModalOptions {
  country?: GameCountry;
  initialName?: string;
  returnToDailySummary?: {
    country: GameCountry;
    dateKey: string;
    challenger: DailyChallengeDeepLink | null;
    focusReviewRound: number;
  };
}

interface ModalLaunchersController {
  openDeferredModal: <T>(modalOptions: OpenDeferredModalOptions<T>) => void;
  getActiveModal: () => ModalHandle | null;
  setActiveModal: (modal: ModalHandle | null, reopenForLocale?: (() => void) | null) => void;
  closeActiveModal: () => void;
  clearActiveModalState: () => void;
  bumpModalGeneration: () => void;
  isShortcutsModalOpen: () => boolean;
  closeShortcutsModalIfOpen: () => void;
  closeIosInstallGuideIfOpen: () => void;
  reopenActiveModalForLocaleIfNeeded: () => boolean;
  openHowToPlayModalForCurrentContext: (options?: { automatic?: boolean }) => void;
  openNameExplorerModal: (options?: OpenNameExplorerModalOptions) => void;
  openShortcutsModalForCurrentContext: () => void;
  toggleShortcutsModal: () => void;
  handleInstallAction: () => void;
  openTodayDailySummaryModal: (
    country?: GameCountry,
    dateKeyOrOptions?:
      | string
      | {
          dateKey?: string;
          challenger?: DailyChallengeDeepLink | null;
          expandReview?: boolean;
          focusReviewRound?: number;
        },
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
  let modalOwnedSoloPause = false;
  let preservingSoloPauseForReopen = false;

  const isClosedOut = (): boolean => localDisposed || deps.isDisposed();

  const releaseModalOwnedSoloPauseIfNeeded = (): void => {
    if (preservingSoloPauseForReopen) return;
    if (modalOwnedSoloPause) {
      modalOwnedSoloPause = false;
      if (!isClosedOut()) {
        deps.resumeSoloRoundFromModal?.();
      }
    }
  };

  const prepareRoundTimerForInGameModal = (): ModalRoundTimerSource | undefined => {
    let didAutoPause = false;
    if (!modalOwnedSoloPause && deps.pauseSoloRoundForModal?.()) {
      modalOwnedSoloPause = true;
      didAutoPause = true;
    }
    const timerState = deps.getActiveRoundTimerState?.() ?? null;
    if (timerState?.phase !== "input" || timerState.isFinalizing) {
      return undefined;
    }
    return {
      getState: () => deps.getActiveRoundTimerState?.() ?? null,
      announceAutoPause: didAutoPause,
    };
  };

  const openDeferredModal = <T>(modalOptions: OpenDeferredModalOptions<T>): void => {
    const gen = ++modalGeneration;
    runDeferredModule(
      modalOptions.loader,
      (mod) => {
        if (
          isClosedOut() ||
          gen !== modalGeneration ||
          (modalOptions.guard && !modalOptions.guard())
        ) {
          if (!isClosedOut() && activeModal === null) {
            releaseModalOwnedSoloPauseIfNeeded();
          }
          return;
        }
        if (activeModal) {
          const prevPreserving = preservingSoloPauseForReopen;
          if (modalOptions.preserveSoloPauseOnReplace && modalOwnedSoloPause) {
            preservingSoloPauseForReopen = true;
          }
          try {
            activeModal.close();
          } finally {
            preservingSoloPauseForReopen = prevPreserving;
          }
          activeModal = null;
        }
        const modal = modalOptions.open(mod);
        if (!modal) {
          if (activeModal === null) {
            releaseModalOwnedSoloPauseIfNeeded();
          }
          return;
        }
        activeModal = modal;
        if (modalOptions.reopenForLocale) {
          reopenActiveModalForLocale = modalOptions.reopenForLocale;
        }
      },
      () => {
        if (!isClosedOut() && gen === modalGeneration) {
          if (activeModal === null) {
            releaseModalOwnedSoloPauseIfNeeded();
          }
          if (!modalOptions.suppressErrorToast) {
            showToast(modalOptions.getErrorMessage());
          }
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
    modalOwnedSoloPause = false;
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
    const prevPreserving = preservingSoloPauseForReopen;
    preservingSoloPauseForReopen = modalOwnedSoloPause;
    try {
      activeModal.close();
    } finally {
      preservingSoloPauseForReopen = prevPreserving;
    }
    activeModal = null;
    reopen();
    return true;
  };

  const openHowToPlayModalForCurrentContext = (options?: { automatic?: boolean }): void => {
    const isAutomatic = Boolean(options?.automatic);
    openDeferredModal({
      loader: howToPlayModalLoader,
      guard: isAutomatic
        ? () => (deps.isOnHomeScreen?.() ?? true) && activeModal === null
        : undefined,
      preserveSoloPauseOnReplace: true,
      suppressErrorToast: isAutomatic,
      open: (mod) => {
        markHowToPlaySeen();
        const roundTimer = prepareRoundTimerForInGameModal();
        return mod.openHowToPlayModal(
          modalRoot,
          () => {
            markHowToPlaySeen();
            clearActiveModalState();
            releaseModalOwnedSoloPauseIfNeeded();
          },
          deps.getActiveCountry(),
          roundTimer ? { roundTimer } : undefined,
        );
      },
      reopenForLocale: () => openHowToPlayModalForCurrentContext(),
      getErrorMessage: () => t("nav.helpErr"),
    });
  };

  const openIosInstallGuideModalForCurrentContext = (): void => {
    openDeferredModal({
      loader: iosInstallGuideModalLoader,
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
      loader: hostShortcutsModalLoader,
      preserveSoloPauseOnReplace: true,
      guard: () => deps.getShortcutsContext().showShortcutsBtn,
      open: (mod) => {
        const currentCtx = deps.getShortcutsContext();
        const roundTimer = prepareRoundTimerForInGameModal();
        const shortcutsModal = mod.openHostShortcutsModal(modalRoot, {
          showFullscreenShortcut: deps.isFullscreenSupported(),
          isHost: currentCtx.isHostInRoom,
          isSoloSession: currentCtx.isSoloSession,
          isDailyChallenge: currentCtx.isDailyChallenge,
          singleKeyShortcutsEnabled: deps.isSingleKeyShortcutsEnabled(),
          onToggleSingleKeyShortcuts: (nextEnabled) => {
            deps.setSingleKeyShortcutsEnabled(nextEnabled);
          },
          roundTimer,
          onClose: () => {
            if (activeHostShortcutsModal === shortcutsModal) {
              activeHostShortcutsModal = null;
            }
            clearActiveModalState();
            deps.syncHostShortcutsButton();
            releaseModalOwnedSoloPauseIfNeeded();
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

  const openNameExplorerModal = (options?: OpenNameExplorerModalOptions): void => {
    if (!(deps.isOnHomeScreen?.() ?? true)) return;
    let currentCountry: GameCountry = options?.country ?? deps.getActiveCountry();
    let currentName: string | null = options?.initialName?.trim() || null;
    const returnToDailySummary = options?.returnToDailySummary;
    const baseShareUrl = sanitizeBaseUrl(publicBaseUrl) || CANONICAL_ORIGIN;

    openDeferredModal({
      loader: nameExplorerModalLoader,
      guard: () => deps.isOnHomeScreen?.() ?? true,
      open: (mod) =>
        mod.openNameExplorerModal(modalRoot, {
          country: currentCountry,
          initialName: currentName ?? undefined,
          shareUrl: baseShareUrl,
          onNotify: showToast,
          onStateChange: (state) => {
            currentCountry = state.country;
            currentName = state.selectedName;
          },
          onClose: ({ programmatic }) => {
            clearActiveModalState();
            if (
              !programmatic &&
              returnToDailySummary &&
              !isClosedOut() &&
              (deps.isOnHomeScreen?.() ?? true)
            ) {
              openTodayDailySummaryModal(returnToDailySummary.country, {
                dateKey: returnToDailySummary.dateKey,
                challenger: returnToDailySummary.challenger,
                expandReview: true,
                focusReviewRound: returnToDailySummary.focusReviewRound,
              });
            }
          },
        }),
      reopenForLocale: () =>
        openNameExplorerModal({
          country: currentCountry,
          initialName: currentName ?? undefined,
          returnToDailySummary,
        }),
      getErrorMessage: () => t("nav.exploreNamesErr"),
    });
  };

  const openTodayDailySummaryModal = (
    country: GameCountry = DEFAULT_COUNTRY_CODE,
    dateKeyOrOptions?:
      | string
      | {
          dateKey?: string;
          challenger?: DailyChallengeDeepLink | null;
          expandReview?: boolean;
          focusReviewRound?: number;
        },
  ): void => {
    const todayDateKey = getDailyDateKey(undefined, country);
    const requestedDateKey =
      typeof dateKeyOrOptions === "string" ? dateKeyOrOptions : dateKeyOrOptions?.dateKey;
    const challenger =
      typeof dateKeyOrOptions === "string" ? null : (dateKeyOrOptions?.challenger ?? null);
    const expandReview =
      typeof dateKeyOrOptions === "string" ? false : Boolean(dateKeyOrOptions?.expandReview);
    const focusReviewRound =
      typeof dateKeyOrOptions === "string" ? undefined : dateKeyOrOptions?.focusReviewRound;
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
      loader: dailySummaryModalLoader,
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
          expandReview,
          focusReviewRound,
          onNotify: showToast,
          onInspectName: (name, inspectCountry, roundNum) => {
            openNameExplorerModal({
              country: inspectCountry,
              initialName: name,
              returnToDailySummary: {
                country,
                dateKey,
                challenger,
                focusReviewRound: roundNum,
              },
            });
          },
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
      loader: statsBackupModalLoader,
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
      loader: dailyHubModalLoader,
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
    modalOwnedSoloPause = false;
    preservingSoloPauseForReopen = false;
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
    openNameExplorerModal,
    openShortcutsModalForCurrentContext,
    toggleShortcutsModal,
    handleInstallAction,
    openTodayDailySummaryModal,
    openStatsBackupModal,
    openDailyHubModalForCountry,
    dispose,
  };
}
