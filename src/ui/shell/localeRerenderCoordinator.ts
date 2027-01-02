/**
 * Live locale rerender coordinator for the Namesis shell.
 *
 * Owns:
 * - Initial `applyDocumentLocale(getLocale())` application
 * - `subscribeLocale` handler preserving `#inp-room` and `#inp-nick` drafts
 * - Scoped `isRerendering` flag
 * - Header, audio popover, session, Home, modal, and SW update toast locale sync
 * - Language switcher focus restoration when no modal reopened
 */

import { applyDocumentLocale, getLocale, subscribeLocale, t } from "@/i18n";
import type { HomeErrorDescriptor, SessionController } from "../sessionController";

interface LocaleRerenderDeps {
  root: HTMLElement;
  toastRegion: HTMLElement;
  st: {
    dead: boolean;
    err: HomeErrorDescriptor | null;
  };
  hdr: {
    langSwitcherBtn: HTMLButtonElement;
    applyLocaleChange: () => void;
    syncHeaderChrome: () => void;
  };
  audio: { sync: () => void };
  idle: {
    scheduleDeferredEnglishIdlePrefetch: () => void;
    scheduleOfflinePackIdleWarm: () => void;
  };
  modals: { reopenActiveModalForLocaleIfNeeded: () => boolean };
  toast: { getActiveTag: () => string | null };
  bridge: { get: () => SessionController | null };
  home: {
    unmount: () => void;
    sync: () => void;
  };
  refreshPack: () => void;
  syncDocumentTitle: () => void;
  refreshJoin: () => void;
  syncUpdateToastVisibility: (forceCopy?: boolean) => void;
}

interface LocaleRerenderCoordinator {
  isRerendering: () => boolean;
  dispose: () => void;
}

export function createLocaleRerenderCoordinator(
  d: LocaleRerenderDeps,
  swTag = "sw-update",
): LocaleRerenderCoordinator {
  const { root, st, hdr, home } = d;
  let rerendering = false;

  applyDocumentLocale(getLocale());
  const unsubscribe = subscribeLocale(() => {
    if (st.dead) return;
    d.idle.scheduleDeferredEnglishIdlePrefetch();
    d.idle.scheduleOfflinePackIdleWarm();
    d.refreshPack();

    const switcherHadFocus = document.activeElement === hdr.langSwitcherBtn;
    const readDraft = (sel: string): string =>
      root.querySelector<HTMLInputElement>(sel)?.value ?? "";
    const restoreDraft = (sel: string, val: string): void => {
      const input = root.querySelector<HTMLInputElement>(sel);
      if (input && input.value !== val) {
        input.value = val;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
    };
    const runLocaleRerender = (fn: () => void): void => {
      rerendering = true;
      try {
        fn();
      } finally {
        rerendering = false;
      }
    };

    const ctrl = d.bridge.get();
    const inRoom = ctrl?.isInRoom() ?? false;
    const draftRoom = readDraft("#inp-room");
    const draftNick = readDraft("#inp-nick");
    const hadVisibleErr =
      !inRoom && Boolean(root.querySelector("#home-error-banner:not([hidden])"));

    d.toastRegion.setAttribute("aria-label", t("nav.toastsAria"));
    hdr.applyLocaleChange();
    d.audio.sync();

    ctrl?.handleLocaleChange({ readDraft, restoreDraft, runLocaleRerender });
    if (!inRoom) {
      if (ctrl?.hasRecoveryView()) {
        hdr.syncHeaderChrome();
        d.syncDocumentTitle();
      } else {
        home.unmount();
        runLocaleRerender(() => {
          home.sync();
        });
      }
    }

    if (draftRoom) restoreDraft("#inp-room", draftRoom);
    if (draftNick) restoreDraft("#inp-nick", draftNick);
    if (!inRoom && hadVisibleErr && st.err) {
      d.refreshJoin();
    }

    const reopenedModal = d.modals.reopenActiveModalForLocaleIfNeeded();

    if (d.toast.getActiveTag() === swTag) {
      d.syncUpdateToastVisibility(true);
    }

    if (switcherHadFocus && !reopenedModal) {
      hdr.langSwitcherBtn.focus({ preventScroll: true });
    }
  });

  return {
    isRerendering: () => rerendering,
    dispose: () => {
      unsubscribe();
    },
  };
}
