/**
 * Reusable accessible room screen recovery card shown when a lazy room chunk
 * (`lobby`, `countdown`, `input`, `results`, or `podium`) fails to load.
 *
 * Built on `createRecoveryBanner` and `createRecoveryActionButton` so all
 * controls enforce 44px+ touch targets, WCAG 2.2 AA contrast, and announcer-
 * routed status updates without attaching `role="alert"` / `aria-live` to
 * containers wrapping interactive buttons.
 */

import { RefreshCw, TriangleAlert } from "lucide";
import { subscribeLocale, t } from "@/i18n";
import { el, icon } from "../dom";
import {
  createRecoveryActionButton,
  createRecoveryBanner,
  updateRecoveryActionButton,
} from "./recoveryBanner";

const TITLE_KEY = "recovery.title";
const DESC_KEY = "recovery.desc";
const HEADING_ID = "screen-load-recovery-heading";

export const SCREEN_RECOVERY_TITLE = t(TITLE_KEY);
export const SCREEN_RECOVERY_DESCRIPTION = t(DESC_KEY);
export const SCREEN_RECOVERY_ANNOUNCEMENT = `${SCREEN_RECOVERY_TITLE}. ${SCREEN_RECOVERY_DESCRIPTION}`;

export interface ScreenRecoveryCardOptions {
  onRetry: () => void;
  onReturnHome: () => void;
  onReloadPage: () => void;
}

export interface ScreenRecoveryCardView {
  element: HTMLElement;
  retryBtn: HTMLButtonElement;
  homeBtn: HTMLButtonElement;
  reloadBtn: HTMLButtonElement;
  setBusy: (busy: boolean) => void;
  announceError: () => void;
  resetAnnouncement: () => void;
  dispose: () => void;
}

export function createScreenRecoveryCard(
  options: ScreenRecoveryCardOptions,
): ScreenRecoveryCardView {
  let isBusy = false;

  const retryBtn = createRecoveryActionButton({
    id: "btn-screen-recovery-retry",
    variant: "primary",
    label: "",
    onClick: () => options.onRetry(),
  });

  const createSecondaryBtn = (id: string, onClick: () => void) =>
    createRecoveryActionButton({
      id,
      label: "",
      variant: "neutral",
      className: "w-full",
      onClick: () => onClick(),
    });

  const homeBtn = createSecondaryBtn("btn-screen-recovery-home", options.onReturnHome);
  const reloadBtn = createSecondaryBtn("btn-screen-recovery-reload", options.onReloadPage);

  const iconWrap = el(
    "div",
    {
      className:
        "w-16 h-16 rounded-full bg-amber-500/15 border border-amber-400/30 flex items-center justify-center mb-6",
      attrs: { "aria-hidden": "true" },
    },
    icon(TriangleAlert, "w-8 h-8 text-amber-400"),
  );

  const heading = el("h1", {
    id: HEADING_ID,
    className: "text-2xl sm:text-3xl font-bold text-white mb-3",
  });

  const description = el("p", {
    className: "text-slate-300/90 text-base leading-relaxed mb-8 max-w-sm",
  });

  const actions = el(
    "div",
    { className: "w-full flex flex-col gap-3" },
    retryBtn,
    el("div", { className: "grid grid-cols-2 gap-3 w-full" }, homeBtn, reloadBtn),
  );

  const banner = createRecoveryBanner({
    id: "screen-load-recovery",
    tag: "section",
    hidden: false,
    politeness: "assertive",
    className:
      "glass-card w-full max-w-md rounded-3xl p-7 sm:p-9 text-center flex flex-col items-center",
    children: [iconWrap, heading, description, actions],
  });
  banner.element.setAttribute("aria-labelledby", HEADING_ID);

  const wrapper = el(
    "div",
    {
      id: "screen-load-recovery-container",
      className: "w-full flex-1 flex items-center justify-center px-4 py-12 sm:py-20",
    },
    banner.element,
  );

  const syncRetryButton = (): void => {
    updateRecoveryActionButton(retryBtn, {
      variant: "primary",
      iconNode: RefreshCw,
      iconClassName: `w-5 h-5 shrink-0${isBusy ? " animate-spin" : ""}`,
      className: "w-full min-h-[48px] text-base",
      label: t(isBusy ? "recovery.loadingBtn" : "recovery.retryBtn"),
      disabled: isBusy,
      busy: isBusy,
    });
  };

  const syncLocale = (): void => {
    heading.textContent = t(TITLE_KEY);
    description.textContent = t(DESC_KEY);
    syncRetryButton();
    if (homeBtn.firstElementChild) {
      homeBtn.firstElementChild.textContent = t("recovery.homeBtn");
    }
    if (reloadBtn.firstElementChild) {
      reloadBtn.firstElementChild.textContent = t("recovery.reloadBtn");
    }
  };

  syncLocale();
  const unsubscribeLocale = subscribeLocale(syncLocale);

  return {
    element: wrapper,
    retryBtn,
    homeBtn,
    reloadBtn,
    setBusy: (busy: boolean) => {
      isBusy = busy;
      syncRetryButton();
    },
    announceError: () => {
      banner.announce(`${t(TITLE_KEY)}. ${t(DESC_KEY)}`, "assertive");
    },
    resetAnnouncement: banner.resetAnnouncement,
    dispose: unsubscribeLocale,
  };
}
