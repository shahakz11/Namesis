/**
 * Bilingual (Hebrew RTL & English LTR) Privacy & Data Notice modal.
 *
 * Loaded lazily via `privacyNoticeModalLoader` with `DEFERRED_I18N` so neither
 * the modal UI nor the notice copy inflates the initial entry bundle.
 */

import { ExternalLink, ShieldCheck } from "lucide";
import { t } from "@/i18n";
import { el, icon } from "../dom";
import type { ModalHandle } from "../exitConfirmDialog";
import { createAccessibleDialog } from "./dialog";
import { createModalRoundTimerSubbar, type ModalRoundTimerSource } from "./roundTimerSubbar";

interface PrivacyNoticeModalOptions {
  roundTimer?: ModalRoundTimerSource;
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
      title: t("modals.privacy.telemetryTitle"),
      body: t("modals.privacy.telemetryBody"),
    },
    {
      title: t("modals.privacy.fontsTitle"),
      body: t("modals.privacy.fontsBody"),
    },
    {
      title: t("modals.privacy.clearTitle"),
      body: t("modals.privacy.clearBody"),
    },
  ];

  const sectionList = el(
    "div",
    { className: "space-y-2.5" },
    ...sections.map((section) =>
      el(
        "section",
        {
          className: "rounded-2xl bg-slate-900/60 border border-slate-700/50 px-3.5 py-3 space-y-1",
        },
        el("h3", {
          className: "font-bold text-white text-sm sm:text-base",
          text: section.title,
        }),
        el("p", {
          className: "text-xs sm:text-sm text-slate-300 leading-relaxed",
          text: section.body,
        }),
      ),
    ),
  );

  const standaloneLink = el(
    "a",
    {
      id: "link-privacy-standalone",
      className:
        "mt-3 min-h-[44px] min-w-[44px] w-full rounded-2xl bg-slate-900/75 hover:bg-slate-800/90 border border-slate-700/70 hover:border-amber-400/50 text-amber-200 hover:text-amber-100 text-xs sm:text-sm font-semibold px-4 py-2.5 inline-flex items-center justify-center gap-2 transition",
      attrs: {
        href: "/privacy",
        target: "_blank",
        rel: "noopener noreferrer",
      },
    },
    el("span", { text: t("modals.privacy.standaloneLink") }),
    icon(ExternalLink, "w-4 h-4 shrink-0"),
  );

  const body = el("div", {}, intro, sectionList, standaloneLink);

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
