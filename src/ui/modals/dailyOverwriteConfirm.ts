/**
 * Accessible confirmation dialog shown when starting a different Daily Challenge
 * date while another Daily checkpoint is paused in progress.
 */

import { Play, RotateCcw, TriangleAlert } from "lucide";
import { t } from "@/i18n";
import { el, icon } from "../dom";
import type { ModalHandle } from "../exitConfirmDialog";
import { createAccessibleDialog } from "./dialog";

interface DailyOverwriteConfirmOptions {
  savedPuzzleNumber: number;
  savedRound: number;
  savedRoundsCount: number;
  targetPuzzleNumber: number;
  onResumeSaved: () => void;
  onConfirmReplace: () => void;
  onCancel?: () => void;
}

export function openDailyOverwriteConfirmModal(
  container: HTMLElement,
  options: DailyOverwriteConfirmOptions,
): ModalHandle {
  let resolved = false;
  let handle!: ModalHandle;

  const savedNumber = String(options.savedPuzzleNumber);
  const targetNumber = String(options.targetPuzzleNumber);

  const body = el("p", {
    id: "modal-daily-overwrite-desc",
    className: "text-slate-200 text-sm sm:text-base leading-relaxed text-start",
    text: t("modals.daily.overwriteDesc", {
      savedNumber,
      round: String(options.savedRound),
      total: String(options.savedRoundsCount),
      targetNumber,
    }),
  });

  const resumeSavedBtn = el(
    "button",
    {
      id: "btn-daily-overwrite-resume",
      className:
        "w-full min-h-[48px] rounded-2xl bg-emerald-400 hover:bg-emerald-300 text-slate-950 font-black text-sm px-4 inline-flex items-center justify-center gap-2 shadow-[0_0_20px_rgba(52,211,153,0.25)] transition",
      attrs: { type: "button" },
      on: {
        click: () => {
          resolved = true;
          handle.close();
          options.onResumeSaved();
        },
      },
    },
    icon(RotateCcw, "w-4 h-4 shrink-0"),
    el("span", { text: t("modals.daily.overwriteResumeBtn", { savedNumber }) }),
  );

  const replaceBtn = el(
    "button",
    {
      id: "btn-daily-overwrite-replace",
      className:
        "flex-1 min-h-[44px] rounded-2xl bg-amber-400/15 hover:bg-amber-400/25 border border-amber-400/45 text-amber-200 font-bold text-sm px-4 inline-flex items-center justify-center gap-2 transition",
      attrs: { type: "button" },
      on: {
        click: () => {
          resolved = true;
          handle.close();
          options.onConfirmReplace();
        },
      },
    },
    icon(Play, "w-3.5 h-3.5 fill-current shrink-0"),
    el("span", { text: t("modals.daily.overwriteReplaceBtn", { targetNumber }) }),
  );

  const cancelBtn = el("button", {
    id: "btn-daily-overwrite-cancel",
    className:
      "flex-1 min-h-[44px] rounded-2xl bg-slate-800 hover:bg-slate-700 border border-slate-600/70 text-slate-100 font-bold text-sm px-4 transition",
    text: t("modals.daily.overwriteCancelBtn"),
    attrs: { type: "button" },
    on: {
      click: () => {
        handle.close();
      },
    },
  });

  handle = createAccessibleDialog(container, {
    id: "modal-daily-overwrite-confirm",
    role: "alertdialog",
    titleId: "modal-daily-overwrite-title",
    titleText: t("modals.daily.overwriteTitle"),
    titleIcon: el(
      "span",
      {
        className:
          "w-9 h-9 rounded-xl bg-amber-500/20 border border-amber-400/35 text-amber-300 flex items-center justify-center shrink-0",
      },
      icon(TriangleAlert, "w-5 h-5"),
    ),
    descriptionId: "modal-daily-overwrite-desc",
    body,
    footer: el(
      "div",
      { className: "flex flex-col gap-2.5" },
      resumeSavedBtn,
      el("div", { className: "flex flex-col sm:flex-row gap-2" }, replaceBtn, cancelBtn),
    ),
    closeLabel: t("modals.daily.overwriteCloseAria"),
    maxWidthClass: "max-w-md",
    initialFocus: resumeSavedBtn,
    onClose: () => {
      if (!resolved) {
        options.onCancel?.();
      }
    },
  });

  return handle;
}
