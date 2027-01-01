/**
 * Shared accessible, bilingual two-step Local Data Erasure UI section.
 *
 * Mounted inside both the Backup & Transfer modal and the Privacy & Data modal
 * so players can safely wipe local `namesis_*` storage (and optionally offline
 * caches) with explicit two-step confirmation, optional preference preservation,
 * and a shortcut to export a backup first.
 */

import { Download, Trash2, TriangleAlert } from "lucide";
import { t } from "@/i18n";
import {
  type EraseLocalDataResult,
  eraseAllLocalData,
  PREFERENCE_PRESERVE_KEYS,
} from "@/network/localDataErasure";
import { clearTelemetryBuffers } from "@/telemetry/privacy";
import { announcePolite } from "../announcer";
import { el, icon, setDisabledPreservingFocus, transferFocusIfContained } from "../dom";
import { clearShadowGuess } from "../shadowGuessStore";

interface LocalDataErasureSectionOptions {
  /** Unique ID prefix to avoid duplicate element IDs across modals (e.g. `"backup"` or `"privacy"`). */
  idPrefix: string;
  /** Optional shortcut invoked when the player chooses "Export Backup First". */
  onExportBackup?: () => void;
  /** Optional callback invoked right after erasure completes (before reload). */
  onErased?: (result: EraseLocalDataResult) => void;
  /** Optional custom reload callback (primarily for unit tests). */
  onReload?: () => void;
}

interface LocalDataErasureSectionHandle {
  element: HTMLElement;
  reset: () => void;
}

export function createLocalDataErasureSection(
  options: LocalDataErasureSectionOptions,
): LocalDataErasureSectionHandle {
  const { idPrefix } = options;
  const headingId = `${idPrefix}-erase-heading`;
  const confirmHeadingId = `${idPrefix}-erase-confirm-heading`;
  const confirmWarningId = `${idPrefix}-erase-confirm-warning`;
  const preserveCheckboxId = `${idPrefix}-erase-preserve-prefs`;
  const clearCachesCheckboxId = `${idPrefix}-erase-clear-caches`;

  let isErasing = false;

  const triggerBtn = el(
    "button",
    {
      id: `btn-${idPrefix}-erase-trigger`,
      className:
        "w-full min-h-[44px] px-4 py-2.5 rounded-xl bg-rose-500/15 hover:bg-rose-500/20 active:scale-[0.99] border border-rose-400/40 text-rose-200 hover:text-white font-semibold text-xs sm:text-[13px] inline-flex items-center justify-center gap-2 transition",
      attrs: {
        type: "button",
        "aria-expanded": "false",
        "aria-controls": `${idPrefix}-erase-confirm-panel`,
      },
      dataset: { eraseTrigger: "true" },
    },
    icon(Trash2, "w-4 h-4 text-rose-300 shrink-0"),
    el("span", { text: t("modals.erase.triggerBtn") }),
  );

  const preserveCheckbox = el("input", {
    id: preserveCheckboxId,
    className:
      "w-4 h-4 rounded border-slate-500 bg-[#090B1A] text-amber-400 focus:ring-2 focus:ring-amber-400 shrink-0",
    attrs: { type: "checkbox" },
    dataset: { erasePreservePrefs: "true" },
  });

  const preserveRow = el(
    "label",
    {
      className:
        "min-h-[44px] px-3 py-2 rounded-xl bg-[#090B1A] border border-white/10 hover:border-white/20 flex items-center gap-2.5 cursor-pointer select-none transition-colors",
      attrs: { for: preserveCheckboxId },
    },
    preserveCheckbox,
    el("span", {
      className: "text-xs leading-snug text-slate-200",
      text: t("modals.erase.preservePrefsLabel"),
    }),
  );

  const clearCachesCheckbox = el("input", {
    id: clearCachesCheckboxId,
    className:
      "w-4 h-4 rounded border-slate-500 bg-[#090B1A] text-amber-400 focus:ring-2 focus:ring-amber-400 shrink-0",
    attrs: { type: "checkbox" },
    dataset: { eraseClearCaches: "true" },
  });

  const clearCachesRow = el(
    "label",
    {
      className:
        "min-h-[44px] px-3 py-2 rounded-xl bg-[#090B1A] border border-white/10 hover:border-white/20 flex items-center gap-2.5 cursor-pointer select-none transition-colors",
      attrs: { for: clearCachesCheckboxId },
    },
    clearCachesCheckbox,
    el("span", {
      className: "text-xs leading-snug text-slate-200",
      text: t("modals.erase.clearCachesLabel"),
    }),
  );

  const exportBackupBtn = options.onExportBackup
    ? el(
        "button",
        {
          id: `btn-${idPrefix}-erase-export-backup`,
          className:
            "w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] border border-white/15 text-amber-200 hover:text-amber-100 font-semibold text-xs inline-flex items-center justify-center gap-2 transition",
          attrs: { type: "button" },
          dataset: { eraseExportBackup: "true" },
          on: {
            click: () => {
              if (isErasing) return;
              options.onExportBackup?.();
            },
          },
        },
        icon(Download, "w-4 h-4 shrink-0"),
        el("span", { text: t("modals.erase.exportBackupBtn") }),
      )
    : null;

  const confirmBtnLabel = el("span", { text: t("modals.erase.confirmBtn") });
  const confirmBtn = el(
    "button",
    {
      id: `btn-${idPrefix}-erase-confirm`,
      className:
        "flex-1 min-h-[44px] px-4 py-2.5 rounded-xl bg-rose-600 hover:bg-rose-700 active:scale-[0.99] text-white font-bold text-xs sm:text-[13px] inline-flex items-center justify-center gap-1.5 transition shadow-sm disabled:opacity-60 disabled:cursor-not-allowed",
      attrs: {
        type: "button",
        "aria-describedby": confirmWarningId,
      },
      dataset: { eraseConfirm: "true" },
    },
    icon(Trash2, "w-4 h-4 shrink-0"),
    confirmBtnLabel,
  );

  const cancelBtn = el("button", {
    id: `btn-${idPrefix}-erase-cancel`,
    className:
      "min-h-[44px] px-4 py-2.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] border border-white/15 text-slate-200 font-semibold text-xs sm:text-[13px] transition disabled:opacity-60 disabled:cursor-not-allowed",
    attrs: { type: "button" },
    dataset: { eraseCancel: "true" },
    text: t("modals.erase.cancelBtn"),
  });

  const confirmPanel = el(
    "div",
    {
      id: `${idPrefix}-erase-confirm-panel`,
      className: "rounded-xl bg-rose-950/25 border border-rose-500/45 p-3.5 flex flex-col gap-3",
      attrs: {
        hidden: true,
        role: "region",
        tabindex: "-1",
        "aria-labelledby": confirmHeadingId,
      },
      dataset: { eraseConfirmPanel: "true" },
    },
    el(
      "div",
      { className: "flex items-start gap-2.5" },
      icon(TriangleAlert, "w-4 h-4 text-rose-300 shrink-0 mt-0.5"),
      el(
        "div",
        { className: "flex flex-col gap-1 min-w-0" },
        el("h4", {
          id: confirmHeadingId,
          className: "text-xs sm:text-sm font-bold text-rose-100",
          text: t("modals.erase.confirmHeading"),
        }),
        el("p", {
          id: confirmWarningId,
          className: "text-xs leading-relaxed text-rose-200",
          text: t("modals.erase.confirmWarning"),
        }),
      ),
    ),
    el("div", { className: "flex flex-col gap-2" }, preserveRow, clearCachesRow),
    ...(exportBackupBtn ? [exportBackupBtn] : []),
    el("div", { className: "flex items-center gap-2" }, cancelBtn, confirmBtn),
  );

  const hideConfirmation = (announceCancel = false): void => {
    if (confirmPanel.hidden) return;
    transferFocusIfContained(confirmPanel, triggerBtn);
    confirmPanel.hidden = true;
    triggerBtn.hidden = false;
    triggerBtn.setAttribute("aria-expanded", "false");
    if (announceCancel) {
      announcePolite(t("modals.erase.cancelledSr"));
    }
  };

  triggerBtn.addEventListener("click", () => {
    if (isErasing) return;
    triggerBtn.setAttribute("aria-expanded", "true");
    triggerBtn.hidden = true;
    confirmPanel.hidden = false;
    announcePolite(t("modals.erase.confirmOpenedSr"));
    cancelBtn.focus();
  });

  cancelBtn.addEventListener("click", () => {
    if (isErasing) return;
    hideConfirmation(true);
    triggerBtn.focus();
  });

  confirmBtn.addEventListener("click", async () => {
    if (isErasing) return;
    isErasing = true;
    setDisabledPreservingFocus(confirmBtn, true, confirmPanel);
    setDisabledPreservingFocus(cancelBtn, true, confirmPanel);
    setDisabledPreservingFocus(preserveCheckbox, true, confirmPanel);
    setDisabledPreservingFocus(clearCachesCheckbox, true, confirmPanel);
    setDisabledPreservingFocus(exportBackupBtn, true, confirmPanel);
    confirmBtnLabel.textContent = t("modals.erase.erasingBtn");

    const preserveKeys = preserveCheckbox.checked ? PREFERENCE_PRESERVE_KEYS : [];
    const clearCaches = clearCachesCheckbox.checked;

    const result = await eraseAllLocalData({
      preserveKeys,
      clearCaches,
      onResetInMemoryState: () => {
        clearShadowGuess();
        clearTelemetryBuffers();
      },
      reload: false,
    });

    announcePolite(t("modals.erase.completedSr"));
    options.onErased?.(result);

    try {
      if (options.onReload) {
        options.onReload();
      } else if (typeof window !== "undefined" && typeof window.location?.reload === "function") {
        window.location.reload();
      }
    } catch {
      // benign-catch: ignore reload errors in restricted or synthetic DOM environments
    }
  });

  const section = el(
    "section",
    {
      id: `${idPrefix}-erase-section`,
      className: "rounded-2xl bg-rose-950/25 border border-rose-500/30 p-4 flex flex-col gap-3",
      attrs: { "aria-labelledby": headingId },
      dataset: { purpose: "local-data-erasure" },
    },
    el(
      "div",
      { className: "flex flex-col gap-1" },
      el("h3", {
        id: headingId,
        className: "text-sm font-semibold text-rose-100 tracking-tight",
        text: t("modals.erase.heading"),
      }),
      el("p", {
        className: "text-xs leading-relaxed text-slate-300/90",
        text: t("modals.erase.desc"),
      }),
    ),
    triggerBtn,
    confirmPanel,
  );

  return {
    element: section,
    reset: () => {
      isErasing = false;
      preserveCheckbox.checked = false;
      clearCachesCheckbox.checked = false;
      hideConfirmation(false);
    },
  };
}
