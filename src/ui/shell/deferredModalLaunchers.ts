/**
 * Lightweight lazy proxy for `modalLaunchers.ts` so modal orchestration stays
 * out of the initial Home entry chunk while preserving synchronous behavior
 * for core bundled modals (e.g. exit confirm) and Vitest pre-registration.
 */

import type { ModalHandle } from "../exitConfirmDialog";
import { createLazyModuleLoader, type LazyModuleLoader } from "../lazyLoader";
import type { ModalLaunchersController, ModalLaunchersDeps } from "./modalLaunchers";

type ModalLaunchersModule = typeof import("./modalLaunchers");

export const modalLaunchersLoader: LazyModuleLoader<ModalLaunchersModule> =
  createLazyModuleLoader<ModalLaunchersModule>("modalLaunchers", () => import("./modalLaunchers"));

export function createDeferredModalLaunchers(deps: ModalLaunchersDeps): ModalLaunchersController {
  const cached = modalLaunchersLoader.get();
  if (cached) {
    return cached.createModalLaunchers(deps);
  }

  let real: ModalLaunchersController | null = null;
  let localActiveModal: ModalHandle | null = null;
  let localReopenForLocale: (() => void) | null = null;
  let disposed = false;

  const hydrateFrom = (mod: ModalLaunchersModule): ModalLaunchersController => {
    if (!real) {
      real = mod.createModalLaunchers(deps);
      if (localActiveModal) {
        real.setActiveModal(localActiveModal, localReopenForLocale);
        localActiveModal = null;
        localReopenForLocale = null;
      }
    }
    return real;
  };

  const ensure = (fn: (ctrl: ModalLaunchersController) => void): void => {
    if (disposed || deps.isDisposed()) return;
    if (real) {
      fn(real);
      return;
    }
    const syncMod = modalLaunchersLoader.get();
    if (syncMod) {
      fn(hydrateFrom(syncMod));
      return;
    }
    void modalLaunchersLoader
      .load()
      .then((mod) => {
        if (disposed || deps.isDisposed()) return;
        fn(hydrateFrom(mod));
      })
      .catch(() => {
        // benign-catch: modal launcher chunk load failure is handled gracefully offline
      });
  };

  const closeLocalModal = (): void => {
    const active = localActiveModal;
    localActiveModal = null;
    localReopenForLocale = null;
    active?.close();
    deps.syncToastBottomOffset(false);
  };

  return {
    openDeferredModal: (opts) => ensure((c) => c.openDeferredModal(opts)),
    getActiveModal: () => (real ? real.getActiveModal() : localActiveModal),
    setActiveModal: (modal, reopenForLocale = null) => {
      if (real) {
        real.setActiveModal(modal, reopenForLocale);
        return;
      }
      localActiveModal = modal;
      localReopenForLocale = modal ? reopenForLocale : null;
      deps.syncToastBottomOffset(Boolean(modal));
    },
    closeActiveModal: () => {
      if (real) {
        real.closeActiveModal();
        return;
      }
      closeLocalModal();
    },
    clearActiveModalState: () => {
      if (real) {
        real.clearActiveModalState();
        return;
      }
      localActiveModal = null;
      localReopenForLocale = null;
      deps.syncToastBottomOffset(false);
    },
    bumpModalGeneration: () => real?.bumpModalGeneration(),
    isShortcutsModalOpen: () => real?.isShortcutsModalOpen() ?? false,
    closeShortcutsModalIfOpen: () => real?.closeShortcutsModalIfOpen(),
    closeIosInstallGuideIfOpen: () => real?.closeIosInstallGuideIfOpen(),
    reopenActiveModalForLocaleIfNeeded: () => {
      if (real) return real.reopenActiveModalForLocaleIfNeeded();
      if (!localActiveModal || !localReopenForLocale) return false;
      const reopen = localReopenForLocale;
      closeLocalModal();
      reopen();
      return true;
    },
    openHowToPlayModalForCurrentContext: (opts) =>
      ensure((c) => c.openHowToPlayModalForCurrentContext(opts)),
    openPrivacyNoticeModal: () => ensure((c) => c.openPrivacyNoticeModal()),
    openNameExplorerModal: (opts) => ensure((c) => c.openNameExplorerModal(opts)),
    openShortcutsModalForCurrentContext: () =>
      ensure((c) => c.openShortcutsModalForCurrentContext()),
    toggleShortcutsModal: () => ensure((c) => c.toggleShortcutsModal()),
    handleInstallAction: () => ensure((c) => c.handleInstallAction()),
    openTodayDailySummaryModal: (country, opt) =>
      ensure((c) => c.openTodayDailySummaryModal(country, opt)),
    openStatsBackupModal: (opts) => ensure((c) => c.openStatsBackupModal(opts)),
    openDailyHubModalForCountry: (country, tab) =>
      ensure((c) => c.openDailyHubModalForCountry(country, tab)),
    syncOfflineStatus: (status) => real?.syncOfflineStatus(status),
    dispose: () => {
      disposed = true;
      if (real) {
        real.dispose();
      } else {
        closeLocalModal();
      }
    },
  };
}
