/**
 * Persistent Host Connection Status Banner.
 *
 * Rendered directly below `topNav` in the app shell whenever a live multiplayer host
 * enters `reconnecting`, `offline`, or `error` across any room phase (`lobby`, `countdown`,
 * `input`, `results`, `podium`). Patches strictly in-place so active inputs (`#inp-guess`)
 * are never unmounted or blurred.
 */

import { RefreshCw, Wifi, WifiOff } from "lucide";
import { registerHeCatalog, subscribeLocale, t } from "@/i18n";
import { deferredHeCatalog } from "@/i18n/deferredHe";
import type { PeerStatus } from "@/types";
import { el, icon } from "../dom";
import {
  createRecoveryActionButton,
  createRecoveryBanner,
  updateRecoveryActionButton,
} from "./recoveryBanner";

registerHeCatalog(deferredHeCatalog);

export type HostBannerAlertStatus = "reconnecting" | "offline" | "error";

export interface HostStatusBannerCallbacks {
  onReconnect: () => void;
}

export interface HostStatusBannerView {
  element: HTMLElement;
  update: (status: HostBannerAlertStatus | null) => void;
  dispose?: () => void;
}

export function isHostBannerAlertStatus(status: PeerStatus): status is HostBannerAlertStatus {
  return status === "reconnecting" || status === "offline" || status === "error";
}

export function createHostStatusBanner(callbacks: HostStatusBannerCallbacks): HostStatusBannerView {
  let currentStatus: HostBannerAlertStatus | null = null;

  const iconWrap = el("div", {
    className:
      "shrink-0 w-10 h-10 rounded-xl bg-rose-500/20 border border-rose-400/30 flex items-center justify-center text-rose-300",
  });

  const titleEl = el("p", {
    id: "host-disconnect-banner-title",
    className: "text-sm sm:text-base font-bold text-rose-100 leading-tight",
  });

  const subtitleEl = el("p", {
    id: "host-disconnect-banner-subtitle",
    className: "text-xs sm:text-sm text-rose-200/80 mt-0.5",
  });

  const retryBtn = createRecoveryActionButton({
    id: "btn-host-banner-reconnect",
    label: t("hRb"),
    variant: "danger",
    shape: "pill",
    size: "md",
    iconNode: RefreshCw,
    className: "shrink-0 w-full sm:w-auto",
    onClick: () => {
      if (currentStatus === "reconnecting") return;
      callbacks.onReconnect();
    },
  });

  const banner = createRecoveryBanner({
    id: "host-disconnect-banner",
    tag: "div",
    hidden: false,
    politeness: "assertive",
    children: [
      el(
        "div",
        { className: "flex items-start sm:items-center gap-3 min-w-0" },
        iconWrap,
        el("div", { className: "flex flex-col min-w-0" }, titleEl, subtitleEl),
      ),
      retryBtn,
    ],
  });
  const bannerSection = banner.element;

  const wrapper = el(
    "div",
    {
      id: "host-status-banner-wrap",
      className: "relative z-20 w-full max-w-[660px] mx-auto px-4 pt-2",
      attrs: {
        role: "region",
        "aria-label": t("hA"),
        hidden: true,
      },
    },
    bannerSection,
  );

  const renderStatus = (status: HostBannerAlertStatus, shouldAnnounce: boolean): void => {
    wrapper.hidden = false;
    bannerSection.dataset["peerStatus"] = status;

    if (status === "reconnecting") {
      banner.setClassName(
        "w-full rounded-2xl bg-amber-950/65 backdrop-blur-md border border-amber-500/50 shadow-[0_0_24px_rgba(245,158,11,0.18)] px-4 py-3.5 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3",
      );
      iconWrap.className =
        "shrink-0 w-10 h-10 rounded-xl bg-amber-500/20 border border-amber-400/30 flex items-center justify-center text-amber-300";
      iconWrap.replaceChildren(icon(Wifi, "w-5 h-5"));
      titleEl.className = "text-sm sm:text-base font-bold text-amber-100 leading-tight";
      titleEl.textContent = t("hRt");
      subtitleEl.className = "text-xs sm:text-sm text-amber-200/80 mt-0.5";
      subtitleEl.textContent = t("hRs");

      updateRecoveryActionButton(retryBtn, {
        label: t("hRbg"),
        variant: "amber-busy",
        shape: "pill",
        size: "md",
        iconNode: RefreshCw,
        iconClassName: "w-4 h-4 shrink-0 animate-spin",
        className: "shrink-0 w-full sm:w-auto",
        disabled: true,
        busy: true,
      });

      if (shouldAnnounce) {
        banner.announce(`${titleEl.textContent} ${subtitleEl.textContent}`, "polite");
      }
      return;
    }

    // `offline` or `error`
    banner.setClassName(
      "w-full rounded-2xl bg-rose-950/65 backdrop-blur-md border border-rose-500/50 shadow-[0_0_24px_rgba(244,63,94,0.22)] px-4 py-3.5 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3",
    );
    iconWrap.className =
      "shrink-0 w-10 h-10 rounded-xl bg-rose-500/20 border border-rose-400/30 flex items-center justify-center text-rose-300";
    iconWrap.replaceChildren(icon(WifiOff, "w-5 h-5"));
    titleEl.className = "text-sm sm:text-base font-bold text-rose-100 leading-tight";
    titleEl.textContent = status === "error" ? t("hEt") : t("hOt");
    subtitleEl.className = "text-xs sm:text-sm text-rose-200/80 mt-0.5";
    subtitleEl.textContent = t("hDs");

    updateRecoveryActionButton(retryBtn, {
      label: t("hRb"),
      variant: "danger",
      shape: "pill",
      size: "md",
      iconNode: RefreshCw,
      iconClassName: "w-4 h-4 shrink-0",
      className: "shrink-0 w-full sm:w-auto",
      disabled: false,
      busy: false,
    });

    if (shouldAnnounce) {
      banner.announce(`${titleEl.textContent}. ${subtitleEl.textContent}`, "assertive");
    }
  };

  const update = (status: HostBannerAlertStatus | null): void => {
    if (status === currentStatus) return;
    currentStatus = status;

    if (!status) {
      wrapper.hidden = true;
      delete bannerSection.dataset["peerStatus"];
      banner.resetAnnouncement();
      return;
    }

    renderStatus(status, true);
  };

  const unsubscribeLocale = subscribeLocale(() => {
    wrapper.setAttribute("aria-label", t("hA"));
    if (currentStatus) {
      renderStatus(currentStatus, false);
    }
  });

  return {
    element: wrapper,
    update,
    dispose: () => {
      unsubscribeLocale();
    },
  };
}
