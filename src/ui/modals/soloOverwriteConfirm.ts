/**
 * Accessible confirmation dialog shown when accepting a Solo Challenge link
 * while a different Solo match checkpoint is paused in progress.
 */

import { Play, RotateCcw, TriangleAlert } from "lucide";
import { t } from "@/i18n";
import { el, formatNumber, icon } from "../dom";
import type { ModalHandle } from "../exitConfirmDialog";
import { createAccessibleDialog } from "./dialog";

interface SoloOverwriteConfirmOptions {
  savedRound: number;
  savedRoundsCount: number;
  savedScore: number;
  targetSeed: string;
  onResumeSaved: () => void;
  onConfirmReplace: () => void;
  onCancel?: () => void;
}

export function openSoloOverwriteConfirmModal(
  container: HTMLElement,
  options: SoloOverwriteConfirmOptions,
): ModalHandle {
  let resolved = false;
  let handle!: ModalHandle;

  const body = el(
    "p",
    {
      id: "modal-solo-overwrite-desc",
      className: "text-slate-200 text-sm sm:text-base leading-relaxed text-start",
    },
    t("modals.solo.overwriteDescPrefix", {
      round: String(options.savedRound),
      total: String(options.savedRoundsCount),
      score: formatNumber(options.savedScore),
    }),
    el("bdi", {
      className: "font-mono text-amber-200 font-bold",
      attrs: { dir: "ltr" },
      text: `#${options.targetSeed}`,
    }),
    t("modals.solo.overwriteDescSuffix"),
  );

  const resumeSavedBtn = el(
    "button",
    {
      id: "btn-solo-overwrite-resume",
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
    el("span", { text: t("modals.solo.overwriteResumeBtn") }),
  );

  const replaceBtn = el(
    "button",
    {
      id: "btn-solo-overwrite-replace",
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
    el("span", { text: t("modals.solo.overwriteReplaceBtn") }),
  );

  const cancelBtn = el("button", {
    id: "btn-solo-overwrite-cancel",
    className:
      "flex-1 min-h-[44px] rounded-2xl bg-slate-800 hover:bg-slate-700 border border-slate-600/70 text-slate-100 font-bold text-sm px-4 transition",
    text: t("modals.solo.overwriteCancelBtn"),
    attrs: { type: "button" },
    on: {
      click: () => {
        handle.close();
      },
    },
  });

  handle = createAccessibleDialog(container, {
    id: "modal-solo-overwrite-confirm",
    role: "alertdialog",
    titleId: "modal-solo-overwrite-title",
    titleText: t("modals.solo.overwriteTitle"),
    titleIcon: el(
      "span",
      {
        className:
          "w-9 h-9 rounded-xl bg-amber-500/20 border border-amber-400/35 text-amber-300 flex items-center justify-center shrink-0",
      },
      icon(TriangleAlert, "w-5 h-5"),
    ),
    descriptionId: "modal-solo-overwrite-desc",
    body,
    footer: el(
      "div",
      { className: "flex flex-col gap-2.5" },
      resumeSavedBtn,
      el("div", { className: "flex flex-col sm:flex-row gap-2" }, replaceBtn, cancelBtn),
    ),
    closeLabel: t("modals.solo.overwriteCloseAria"),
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
