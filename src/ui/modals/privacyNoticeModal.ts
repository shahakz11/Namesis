/**
 * Bilingual (Hebrew RTL & English LTR) Privacy & Data Notice modal.
 *
 * Loaded lazily via `privacyNoticeModalLoader` with `DEFERRED_I18N` so neither
 * the modal UI nor the notice copy inflates the initial entry bundle.
 */

import { ChevronDown, ExternalLink, ShieldCheck } from "lucide";
import { getLocale, t } from "@/i18n";
import {
  loadTelemetryOptOutPreference,
  saveTelemetryOptOutPreference,
} from "@/network/storage/preferences";
import { clearTelemetryBuffers, isBrowserPrivacySignalEnabled } from "@/telemetry/privacy";
import { isolateLtrTokens } from "../bidi";
import { el, icon } from "../dom";
import type { ModalHandle } from "../exitConfirmDialog";
import { createAccessibleDialog } from "./dialog";
import { createLocalDataErasureSection } from "./localDataErasureControl";
import { createModalRoundTimerSubbar, type ModalRoundTimerSource } from "./roundTimerSubbar";

interface PrivacyNoticeModalOptions {
  roundTimer?: ModalRoundTimerSource;
  onOpenBackup?: () => void;
  onReload?: () => void;
  onClose?: () => void;
}

/**
 * Opens the accessible Privacy & Data Notice dialog using `createAccessibleDialog`.
 */
export function openPrivacyNoticeModal(
  container: HTMLElement,
  options?: PrivacyNoticeModalOptions,
): ModalHandle {
  const intro = el("p", {
    id: "modal-privacy-notice-desc",
    className: "text-sm text-slate-200 leading-relaxed mb-3",
    text: t("modals.privacy.intro"),
  });

  const browserSignalActive = isBrowserPrivacySignalEnabled();
  let telemetryEnabled = !browserSignalActive && !loadTelemetryOptOutPreference();

  const switchLabelId = "privacy-telemetry-toggle-label";
  const switchDescId = "privacy-telemetry-toggle-desc";

  const getTelemetryDesc = (): string => {
    if (browserSignalActive) {
      return t("modals.privacy.telemetryBrowserSignalDesc");
    }
    return t(
      telemetryEnabled
        ? "modals.privacy.telemetryToggleDescOn"
        : "modals.privacy.telemetryToggleDescOff",
    );
  };

  const getBadgeClass = (): string =>
    browserSignalActive
      ? "inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold bg-slate-900/75 border border-amber-400/50 text-amber-200"
      : telemetryEnabled
        ? "inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-400/20 border border-slate-700/70 text-emerald-300"
        : "inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold bg-slate-800 border border-slate-600 text-slate-200";

  const statusBadge = el("span", {
    id: "privacy-telemetry-status-badge",
    className: getBadgeClass(),
    text: browserSignalActive
      ? t("modals.privacy.telemetryBrowserSignalBadge")
      : t(
          telemetryEnabled
            ? "modals.privacy.telemetryStatusOn"
            : "modals.privacy.telemetryStatusOff",
        ),
    dataset: {
      telemetryStatus: browserSignalActive ? "browser-signal" : telemetryEnabled ? "on" : "off",
    },
  });

  const switchDescEl = el("p", {
    id: switchDescId,
    className: "text-xs sm:text-sm text-slate-300 leading-relaxed mt-1",
    text: getTelemetryDesc(),
  });

  const switchThumb = el("span", {
    className: `inline-block w-5 h-5 rounded-full bg-white shadow transition-transform duration-200 ${telemetryEnabled ? "rtl:-translate-x-5 ltr:translate-x-5" : "translate-x-0"}`,
    attrs: { "aria-hidden": "true" },
  });

  const switchTrack = el(
    "span",
    {
      className:
        "namesis-switch-track w-11 h-6 rounded-full inline-flex items-center justify-start transition-colors shrink-0",
      attrs: { "aria-hidden": "true" },
      dataset: { switchTrack: "true", checked: String(telemetryEnabled) },
    },
    switchThumb,
  );

  const switchBtn = el(
    "button",
    {
      id: "btn-toggle-telemetry",
      className: `min-h-[44px] min-w-[44px] -me-1 px-1 inline-flex items-center justify-center rounded-xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-300 shrink-0 ${browserSignalActive ? "opacity-60 cursor-not-allowed" : "cursor-pointer"}`,
      attrs: {
        type: "button",
        role: "switch",
        "aria-checked": String(telemetryEnabled),
        "aria-labelledby": switchLabelId,
        "aria-describedby": switchDescId,
        ...(browserSignalActive ? { "aria-disabled": "true", disabled: true } : {}),
      },
    },
    switchTrack,
  );

  const syncToggleUi = (): void => {
    switchBtn.setAttribute("aria-checked", String(telemetryEnabled));
    switchTrack.dataset.checked = String(telemetryEnabled);
    switchThumb.className = `inline-block w-5 h-5 rounded-full bg-white shadow transition-transform duration-200 ${telemetryEnabled ? "rtl:-translate-x-5 ltr:translate-x-5" : "translate-x-0"}`;
    switchDescEl.textContent = getTelemetryDesc();
    statusBadge.textContent = browserSignalActive
      ? t("modals.privacy.telemetryBrowserSignalBadge")
      : t(
          telemetryEnabled
            ? "modals.privacy.telemetryStatusOn"
            : "modals.privacy.telemetryStatusOff",
        );
    statusBadge.className = getBadgeClass();
    statusBadge.dataset.telemetryStatus = browserSignalActive
      ? "browser-signal"
      : telemetryEnabled
        ? "on"
        : "off";
  };

  switchBtn.addEventListener("click", () => {
    if (browserSignalActive) {
      return;
    }
    telemetryEnabled = !telemetryEnabled;
    saveTelemetryOptOutPreference(!telemetryEnabled);
    if (!telemetryEnabled) {
      clearTelemetryBuffers();
    }
    syncToggleUi();
  });

  const telemetryControlCard = el(
    "section",
    {
      id: "privacy-telemetry-control",
      className: `rounded-2xl px-3.5 py-3 mb-3 flex items-start justify-between gap-3 bg-slate-900/80 border ${
        browserSignalActive ? "border-amber-400/50" : "border-indigo-400/25"
      }`,
      dataset: {
        browserPrivacySignal: String(browserSignalActive),
      },
    },
    el(
      "div",
      { className: "min-w-0 flex-1" },
      el(
        "div",
        { className: "flex flex-wrap items-center gap-2" },
        el("h3", {
          id: switchLabelId,
          className: "font-bold text-white text-sm sm:text-base",
          text: t("modals.privacy.telemetryToggleLabel"),
        }),
        statusBadge,
      ),
      switchDescEl,
    ),
    switchBtn,
  );

  const sections: ReadonlyArray<{ title: string; body: string }> = [
    {
      title: t("modals.privacy.storageTitle"),
      body: t("modals.privacy.storageBody"),
    },
    {
      title: t("modals.privacy.backupTitle"),
      body: t("modals.privacy.backupBody"),
    },
    {
      title: t("modals.privacy.multiplayerTitle"),
      body: t("modals.privacy.multiplayerBody"),
    },
    {
      title: t("modals.privacy.fontsTitle"),
      body: t("modals.privacy.fontsBody"),
    },
  ];

  const sectionList = el(
    "div",
    { className: "grid grid-cols-1 sm:grid-cols-2 gap-2.5" },
    ...sections.map((section) =>
      el(
        "section",
        {
          className:
            "rounded-2xl bg-slate-900/60 border border-slate-700/50 px-3.5 py-2.5 space-y-1",
        },
        el("h3", {
          className: "font-bold text-white text-sm",
          text: section.title,
        }),
        el("p", {
          className: "text-xs text-slate-300 leading-relaxed",
          text: section.body,
        }),
      ),
    ),
  );

  const erasureSection = createLocalDataErasureSection({
    idPrefix: "privacy",
    onExportBackup: options?.onOpenBackup,
    onReload: options?.onReload,
  });
  erasureSection.element.classList.add("mt-2.5");

  const techDetailItems: readonly string[] = [
    t("modals.privacy.techDetailsStorage"),
    t("modals.privacy.techDetailsBackup"),
    t("modals.privacy.techDetailsMultiplayer"),
    t("modals.privacy.techDetailsDiagnostics"),
  ];

  const techDetails = el(
    "details",
    {
      id: "privacy-tech-details",
      className: "group mt-2.5 rounded-xl bg-slate-900/55 border border-slate-700/60",
    },
    el(
      "summary",
      {
        id: "privacy-tech-details-summary",
        className:
          "list-none [&::-webkit-details-marker]:hidden min-h-[44px] px-3.5 py-2 flex items-center justify-between gap-2 cursor-pointer select-none text-xs font-semibold text-slate-200 hover:text-white rounded-xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-300",
      },
      el("span", { text: t("modals.privacy.techDetailsTitle") }),
      icon(
        ChevronDown,
        "w-4 h-4 text-slate-300 shrink-0 transition-transform duration-200 group-open:rotate-180",
      ),
    ),
    el(
      "ul",
      {
        id: "privacy-tech-details-content",
        className:
          "px-3.5 pb-3 pt-2 space-y-1.5 text-xs text-slate-300 leading-relaxed border-t border-slate-700/50 list-disc ps-7",
      },
      ...techDetailItems.map((item) => el("li", {}, ...isolateLtrTokens(item))),
    ),
  );

  const standaloneHref = getLocale() === "en" ? "/privacy#en" : "/privacy";

  const standaloneLink = el(
    "a",
    {
      id: "link-privacy-standalone",
      className:
        "mt-2 min-h-[44px] min-w-[44px] w-full rounded-xl text-slate-300 hover:text-white hover:bg-white/[0.04] text-xs font-semibold px-3 py-2 inline-flex items-center justify-center gap-1.5 transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-300",
      attrs: {
        href: standaloneHref,
        target: "_blank",
        rel: "noopener noreferrer",
      },
    },
    el("span", { text: t("modals.privacy.standaloneLink") }),
    icon(ExternalLink, "w-3.5 h-3.5 shrink-0"),
  );

  const body = el(
    "div",
    {},
    intro,
    telemetryControlCard,
    sectionList,
    erasureSection.element,
    techDetails,
    standaloneLink,
  );

  let handle!: ModalHandle;
  const closeBtn = el("button", {
    id: "btn-privacy-notice-close",
    className:
      "w-full min-h-[48px] rounded-2xl btn-primary-glow text-white font-bold text-base px-5",
    text: t("modals.privacy.closeBtn"),
    attrs: { type: "button" },
    on: { click: () => handle.close() },
  });

  const timerSubbar = createModalRoundTimerSubbar(options?.roundTimer);

  handle = createAccessibleDialog(container, {
    id: "modal-privacy-notice",
    titleId: "modal-privacy-notice-title",
    titleText: t("modals.privacy.title"),
    titleIcon: el(
      "span",
      {
        className:
          "w-9 h-9 rounded-xl bg-emerald-400/20 text-emerald-300 flex items-center justify-center shrink-0",
      },
      icon(ShieldCheck, "w-5 h-5"),
    ),
    descriptionId: "modal-privacy-notice-desc",
    headerSubbar: timerSubbar?.element,
    body,
    footer: closeBtn,
    closeLabel: t("modals.privacy.closeAria"),
    maxWidthClass: "max-w-xl",
    onClose: () => {
      timerSubbar?.dispose();
      options?.onClose?.();
    },
  });

  timerSubbar?.announceAutoPauseIfNeeded();

  return handle;
}
