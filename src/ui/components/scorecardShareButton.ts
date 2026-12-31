/**
 * Frosted amber-to-violet gradient-bordered "Share Scorecard Image" button
 * with a miniature visual preview badge and built-in double-click guard.
 */

import { ImagePlus } from "lucide";
import { t } from "@/i18n";
import { el, icon, isElementFocusable, setDisabledPreservingFocus } from "../dom";

export interface ScorecardShareButtonOptions {
  readonly id: string;
  readonly label: string;
  readonly variant?: "podium" | "daily";
  readonly compact?: boolean;
  readonly onClick: () => Promise<void>;
}

function buildMiniPreviewBadge(variant: "podium" | "daily"): HTMLElement {
  if (variant === "daily") {
    return el(
      "span",
      {
        className:
          "inline-flex items-center gap-[3px] px-2 py-1.5 rounded-lg bg-slate-800/90 border border-white/15 shrink-0",
        attrs: { "aria-hidden": "true" },
      },
      el("span", { className: "w-2 h-2 rounded-[2px] bg-violet-400" }),
      el("span", { className: "w-2 h-2 rounded-[2px] bg-amber-400" }),
      el("span", { className: "w-2 h-2 rounded-[2px] bg-emerald-400" }),
      el("span", { className: "w-2 h-2 rounded-[2px] bg-sky-400" }),
      el("span", { className: "w-2 h-2 rounded-[2px] bg-violet-400" }),
    );
  }

  return el(
    "span",
    {
      className:
        "inline-flex items-end gap-[2.5px] px-2 py-1 rounded-lg bg-slate-800/90 border border-white/15 shrink-0",
      attrs: { "aria-hidden": "true" },
    },
    el("span", { className: "w-1.5 h-2 bg-slate-400/80 rounded-t-sm" }),
    el("span", { className: "w-1.5 h-3 bg-amber-400 rounded-t-sm" }),
    el("span", { className: "w-1.5 h-1.5 bg-slate-400/80 rounded-t-sm" }),
  );
}

export interface ScorecardShareButtonHandle {
  readonly wrapper: HTMLElement;
  readonly button: HTMLButtonElement;
}

export function createScorecardShareButton(
  options: ScorecardShareButtonOptions,
): ScorecardShareButtonHandle {
  const { id, label, variant = "podium", compact = false, onClick } = options;
  const labelSpan = el("span", { text: label });
  let isGenerating = false;

  const button = el(
    "button",
    {
      id,
      className: [
        "w-full",
        compact ? "min-h-[48px] text-sm sm:text-base" : "min-h-[52px] text-base",
        "bg-slate-900/90 hover:bg-slate-800/90 active:scale-[0.98] disabled:opacity-70 disabled:cursor-wait",
        "transition-all duration-150 rounded-[14.5px] px-4 sm:px-5 py-2.5",
        "flex items-center justify-between gap-3 text-white font-black",
      ].join(" "),
      attrs: { type: "button" },
      on: {
        click: () => {
          if (isGenerating) return;
          isGenerating = true;
          const fallbackCandidates: Array<HTMLElement | null | undefined> = [];
          const siblingScope = wrapper.parentElement;
          if (siblingScope) {
            const candidates = siblingScope.querySelectorAll<HTMLElement>(
              'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
            );
            for (const candidate of candidates) {
              if (candidate !== button && !wrapper.contains(candidate)) {
                fallbackCandidates.push(candidate);
              }
            }
          }
          if (typeof document !== "undefined") {
            fallbackCandidates.push(document.getElementById("main-content"));
          }
          fallbackCandidates.push(wrapper);

          const movedTo = setDisabledPreservingFocus(button, true, ...fallbackCandidates);
          button.setAttribute("aria-busy", "true");
          labelSpan.textContent = t("podium.generatingImage");
          void (async () => {
            try {
              await onClick();
            } finally {
              isGenerating = false;
              button.disabled = false;
              button.removeAttribute("aria-busy");
              labelSpan.textContent = label;
              if (
                movedTo &&
                typeof document !== "undefined" &&
                document.activeElement === movedTo &&
                isElementFocusable(button)
              ) {
                button.focus();
              }
            }
          })();
        },
      },
    },
    el(
      "span",
      { className: "inline-flex items-center gap-2.5 min-w-0" },
      icon(ImagePlus, "w-5 h-5 text-amber-300 shrink-0"),
      labelSpan,
    ),
    buildMiniPreviewBadge(variant),
  );

  const wrapper = el(
    "div",
    {
      className:
        "w-full p-[1.5px] rounded-2xl bg-gradient-to-r from-amber-400 via-pink-400 to-violet-500 shadow-lg shadow-violet-500/15 focus:outline-none",
      attrs: { tabindex: "-1" },
    },
    button,
  );

  return { wrapper, button };
}
