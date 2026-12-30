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

export const SCREEN_RECOVERY_TITLE = t("recovery.title");
export const SCREEN_RECOVERY_DESCRIPTION = t("recovery.desc");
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

  const retryBaseOptions = {
    id: "btn-screen-recovery-retry",
    variant: "primary" as const,
    shape: "pill" as const,
    size: "md" as const,
    iconNode: RefreshCw,
    iconClassName: "w-5 h-5 shrink-0",
    className: "w-full min-h-[48px] text-base",
  };

  const homeBaseOptions = {
    id: "btn-screen-recovery-home",
    variant: "neutral" as const,
    shape: "pill" as const,
    size: "md" as const,
    className: "w-full",
  };

  const reloadBaseOptions = {
    id: "btn-screen-recovery-reload",
    variant: "neutral" as const,
    shape: "pill" as const,
    size: "md" as const,
    className: "w-full",
  };

  const retryBtn = createRecoveryActionButton({
    ...retryBaseOptions,
    label: t("recovery.retryBtn"),
    onClick: () => {
      options.onRetry();
    },
  });

  const homeBtn = createRecoveryActionButton({
    ...homeBaseOptions,
    label: t("recovery.homeBtn"),
    onClick: () => {
      options.onReturnHome();
    },
  });

  const reloadBtn = createRecoveryActionButton({
    ...reloadBaseOptions,
    label: t("recovery.reloadBtn"),
    onClick: () => {
      options.onReloadPage();
    },
  });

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
    id: "screen-load-recovery-heading",
    className: "text-2xl sm:text-3xl font-bold text-white mb-3",
    text: t("recovery.title"),
  });

  const description = el("p", {
    className: "text-slate-300/90 text-base leading-relaxed mb-8 max-w-sm",
    text: t("recovery.desc"),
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
  banner.element.setAttribute("aria-labelledby", "screen-load-recovery-heading");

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
      ...retryBaseOptions,
      label: isBusy ? t("recovery.loadingBtn") : t("recovery.retryBtn"),
      iconClassName: isBusy ? "w-5 h-5 shrink-0 animate-spin" : "w-5 h-5 shrink-0",
      disabled: isBusy,
      busy: isBusy,
    });
  };

  const syncLocale = (): void => {
    heading.textContent = t("recovery.title");
    description.textContent = t("recovery.desc");
    syncRetryButton();
    updateRecoveryActionButton(homeBtn, {
      ...homeBaseOptions,
      label: t("recovery.homeBtn"),
    });
    updateRecoveryActionButton(reloadBtn, {
      ...reloadBaseOptions,
      label: t("recovery.reloadBtn"),
    });
  };

  const setBusy = (busy: boolean): void => {
    isBusy = busy;
    syncRetryButton();
  };

  const unsubscribeLocale = subscribeLocale(syncLocale);

  return {
    element: wrapper,
    retryBtn,
    homeBtn,
    reloadBtn,
    setBusy,
    announceError: () => {
      banner.announce(`${t("recovery.title")}. ${t("recovery.desc")}`, "assertive");
    },
    resetAnnouncement: () => {
      banner.resetAnnouncement();
    },
    dispose: () => {
      unsubscribeLocale();
    },
  };
}
