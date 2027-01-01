/**
 * Compact empty-state card rendered inside Name Explorer when a non-empty
 * search query yields zero matching names.
 */

import { Search, Sparkles } from "lucide";
import { t } from "@/i18n";
import { buttonLabelWithSrContext, el, icon } from "../dom";

interface NameExplorerEmptyStateOptions {
  surpriseDisabled: boolean;
  onClear: () => void;
  onSurprise: () => void;
}

export function createNameExplorerEmptyStateCard(
  options: NameExplorerEmptyStateOptions,
): HTMLElement {
  const clearBtn = el("button", {
    id: "btn-name-explorer-empty-clear",
    className:
      "min-h-[44px] px-4 py-2 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/70 text-amber-200 text-sm font-semibold inline-flex items-center justify-center transition",
    text: t("modals.explorer.clearSearchBtn"),
    attrs: {
      type: "button",
    },
    on: {
      click: options.onClear,
    },
  });

  const surpriseBtn = el(
    "button",
    {
      id: "btn-name-explorer-empty-surprise",
      className:
        "min-h-[44px] px-4 py-2 rounded-xl bg-slate-800/85 hover:bg-slate-800 border border-slate-600/70 text-slate-100 text-sm font-semibold inline-flex items-center justify-center gap-2 transition disabled:opacity-50 disabled:cursor-not-allowed",
      attrs: {
        type: "button",
        disabled: options.surpriseDisabled,
      },
      on: {
        click: options.onSurprise,
      },
    },
    icon(Sparkles, "w-4 h-4 text-amber-300 shrink-0"),
    buttonLabelWithSrContext(
      t("modals.explorer.surpriseBtn"),
      t("modals.explorer.surpriseSrSuffix"),
    ),
  );

  return el(
    "section",
    {
      id: "name-explorer-empty-state",
      className:
        "w-full rounded-2xl bg-slate-900/75 border border-slate-700/60 px-6 py-7 text-center flex flex-col items-center",
    },
    el(
      "div",
      {
        className:
          "w-12 h-12 rounded-2xl bg-slate-800/80 border border-slate-700/60 flex items-center justify-center text-slate-300 mb-3.5",
        attrs: { "aria-hidden": "true" },
      },
      icon(Search, "w-5 h-5"),
    ),
    el("p", {
      id: "name-explorer-no-matches",
      className: "text-sm sm:text-base font-bold text-white mb-1.5",
      text: t("modals.explorer.noMatches"),
    }),
    el("p", {
      className: "text-xs sm:text-sm text-slate-300 max-w-md mb-5 leading-relaxed",
      text: t("modals.explorer.noMatchesHint"),
    }),
    el(
      "div",
      { className: "flex flex-wrap items-center justify-center gap-3" },
      clearBtn,
      surpriseBtn,
    ),
  );
}
