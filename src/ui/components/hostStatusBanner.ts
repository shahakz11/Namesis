/**
 * Persistent Host Connection Status Banner.
 *
 * Rendered directly below `topNav` in the app shell whenever a live multiplayer host
 * enters `reconnecting`, `offline`, or `error` across any room phase (`lobby`, `countdown`,
 * `input`, `results`, `podium`). Patches strictly in-place so active inputs (`#inp-guess`)
 * are never unmounted or blurred.
 */

import { RefreshCw, Wifi, WifiOff } from "lucide";
import type { PeerStatus } from "@/types";
import { el, icon } from "../dom";

export type HostBannerAlertStatus = "reconnecting" | "offline" | "error";

export interface HostStatusBannerCallbacks {
  onReconnect: () => void;
}

export interface HostStatusBannerView {
  element: HTMLElement;
  update: (status: HostBannerAlertStatus | null) => void;
}

export function isHostBannerAlertStatus(status: PeerStatus): status is HostBannerAlertStatus {
  return status === "reconnecting" || status === "offline" || status === "error";
}

export function createHostStatusBanner(callbacks: HostStatusBannerCallbacks): HostStatusBannerView {
  let currentStatus: HostBannerAlertStatus | null = null;

  const iconWrap = el("div", {
    className:
      "shrink-0 w-10 h-10 rounded-xl bg-rose-500/20 border border-rose-400/30 flex items-center justify-center text-rose-400",
  });

  const titleEl = el("h2", {
    id: "host-disconnect-banner-title",
    className: "text-sm sm:text-base font-bold text-rose-100 leading-tight",
  });

  const subtitleEl = el("p", {
    id: "host-disconnect-banner-subtitle",
    className: "text-xs sm:text-sm text-rose-200/80 mt-0.5",
  });

  const retryBtn = el("button", {
    id: "btn-host-banner-reconnect",
    attrs: { type: "button" },
    on: {
      click: () => {
        if (currentStatus === "reconnecting") return;
        callbacks.onReconnect();
      },
    },
  });

  const bannerSection = el(
    "section",
    {
      id: "host-disconnect-banner",
      attrs: {
        role: "status",
        "aria-live": "polite",
        "aria-atomic": "true",
      },
    },
    el(
      "div",
      { className: "flex items-center gap-3" },
      iconWrap,
      el("div", { className: "flex flex-col" }, titleEl, subtitleEl),
    ),
    retryBtn,
  );

  const wrapper = el(
    "div",
    {
      id: "host-status-banner-wrap",
      className: "relative z-20 w-full max-w-[660px] mx-auto px-4 pt-2",
      attrs: { hidden: true },
    },
    bannerSection,
  );

  const update = (status: HostBannerAlertStatus | null): void => {
    if (status === currentStatus) return;
    currentStatus = status;

    if (!status) {
      wrapper.hidden = true;
      delete bannerSection.dataset["peerStatus"];
      return;
    }

    wrapper.hidden = false;
    bannerSection.dataset["peerStatus"] = status;

    if (status === "reconnecting") {
      bannerSection.className =
        "w-full rounded-2xl bg-amber-950/65 backdrop-blur-md border border-amber-500/50 shadow-[0_0_24px_rgba(245,158,11,0.18)] px-4 py-3.5 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3";
      iconWrap.className =
        "shrink-0 w-10 h-10 rounded-xl bg-amber-500/20 border border-amber-400/30 flex items-center justify-center text-amber-300";
      iconWrap.replaceChildren(icon(Wifi, "w-5 h-5"));
      titleEl.className = "text-sm sm:text-base font-bold text-amber-100 leading-tight";
      titleEl.textContent = "מנסה להתחבר מחדש לחדר...";
      subtitleEl.className = "text-xs sm:text-sm text-amber-200/80 mt-0.5";
      subtitleEl.textContent = "שומרים על החדר, הניקוד והשעון בזמן חידוש החיבור";

      retryBtn.disabled = true;
      retryBtn.setAttribute("aria-busy", "true");
      retryBtn.className =
        "shrink-0 self-end sm:self-center min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-full bg-amber-500/25 border border-amber-400/40 text-amber-100 text-sm font-bold opacity-80 cursor-not-allowed transition-colors";
      retryBtn.replaceChildren(
        icon(RefreshCw, "w-4 h-4 shrink-0 animate-spin"),
        el("span", { text: "מתחבר מחדש..." }),
      );
      return;
    }

    // `offline` or `error`
    bannerSection.className =
      "w-full rounded-2xl bg-rose-950/65 backdrop-blur-md border border-rose-500/50 shadow-[0_0_24px_rgba(244,63,94,0.22)] px-4 py-3.5 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3";
    iconWrap.className =
      "shrink-0 w-10 h-10 rounded-xl bg-rose-500/20 border border-rose-400/30 flex items-center justify-center text-rose-400";
    iconWrap.replaceChildren(icon(WifiOff, "w-5 h-5"));
    titleEl.className = "text-sm sm:text-base font-bold text-rose-100 leading-tight";
    titleEl.textContent = status === "error" ? "שגיאה בחיבור לחדר" : "החיבור לרשת נותק";
    subtitleEl.className = "text-xs sm:text-sm text-rose-200/80 mt-0.5";
    subtitleEl.textContent = "שחקנים בטלפונים לא יכולים לשלוח תשובות עד שהחיבור יחזור";

    retryBtn.disabled = false;
    retryBtn.removeAttribute("aria-busy");
    retryBtn.className =
      "shrink-0 self-end sm:self-center min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-full bg-rose-500 hover:bg-rose-600 active:bg-rose-700 text-white text-sm font-bold shadow-md shadow-rose-950/50 transition-colors";
    retryBtn.replaceChildren(
      icon(RefreshCw, "w-4 h-4 shrink-0"),
      el("span", { text: "התחבר מחדש" }),
    );
  };

  return {
    element: wrapper,
    update,
  };
}
