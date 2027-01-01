/**
 * Shared accessible country picker component for Home and Lobby.
 *
 * - When `countries.length <= 2` (unless `forceCompact` is true), renders direct
 *   inline toggle buttons (`role="group"`, `aria-pressed`) preserving existing DOM IDs
 *   and automated test hooks.
 * - When `countries.length >= 3` (or `forceCompact` is true), renders a single compact
 *   trigger button (`min-h-[44px]`, `aria-haspopup="listbox"`, `aria-expanded`) that
 *   opens a viewport-safe popover on desktop and a bottom sheet on narrow mobile screens,
 *   with full keyboard navigation, click-outside dismissal, and focus restoration.
 */

import { X } from "lucide";
import { t } from "@/i18n";
import type { GameCountry } from "@/types";
import { el, icon, renderCountryLabel } from "../dom";
import { trapFocusOnTab } from "../focusTrap";
import {
  type CountryPickerOption,
  type CountryPickerVariant,
  type CountryPickerView,
  createInlineCountryPicker,
  type InlineCountryPickerOptions,
} from "./countryPickerInline";

export type { CountryPickerOption };

const SVG_NS = "http://www.w3.org/2000/svg";

function createInlineSvgIcon(pathD: string, className: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2.25");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", className);
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", pathD);
  svg.appendChild(path);
  return svg;
}

interface CountryPickerOptions<TCode extends string = GameCountry>
  extends InlineCountryPickerOptions<TCode> {
  forceCompact?: boolean;
}

function getTriggerClass(variant: CountryPickerVariant): string {
  if (variant === "home") {
    return "min-h-[44px] max-w-full px-4 rounded-2xl bg-slate-950/80 hover:bg-slate-900 border border-amber-400/45 hover:border-amber-300/70 text-slate-100 font-bold text-sm shadow-inner transition inline-flex items-center justify-between gap-2.5";
  }
  if (variant === "lobby-solo") {
    return "min-h-[44px] w-full px-3.5 rounded-2xl bg-slate-950/75 hover:bg-slate-900 border border-white/15 hover:border-amber-400/50 text-white font-bold text-xs sm:text-sm transition flex items-center justify-between gap-2";
  }
  return "min-h-[44px] w-full px-3.5 rounded-xl bg-slate-900/80 hover:bg-slate-800 border border-slate-700/80 hover:border-amber-400/50 text-white font-bold text-sm transition flex items-center justify-between gap-2";
}

function getOptionClass(selected: boolean): string {
  return selected
    ? "min-h-[44px] w-full px-3.5 rounded-xl bg-amber-400 text-slate-950 font-black text-sm shadow-sm transition flex items-center justify-between gap-3 text-start"
    : "min-h-[44px] w-full px-3.5 rounded-xl text-slate-100 hover:bg-white/10 focus-visible:bg-white/10 font-bold text-sm transition flex items-center justify-between gap-3 text-start";
}

export function createCountryPicker<TCode extends string = GameCountry>(
  options: CountryPickerOptions<TCode>,
): CountryPickerView<TCode> {
  const { id, ariaLabel, countries, variant, datasetAttr, buttonIdPrefix, onChange, forceCompact } =
    options;

  let activeCode: TCode = options.selected;
  const compact = forceCompact ?? countries.length >= 3;

  // Inline mode (<= 2 countries): direct toggle buttons preserving existing IDs and test contracts
  if (!compact) {
    const inline =
      variant === "home"
        ? createInlineCountryPicker(options)
        : createInlineCountryPicker({
            ...options,
            containerClass:
              variant === "lobby-solo"
                ? "grid grid-cols-2 gap-1 bg-slate-950/75 p-1 rounded-2xl border border-white/10"
                : "grid grid-cols-2 gap-2",
            getButtonClass: (active: boolean): string =>
              variant === "lobby-solo"
                ? active
                  ? "min-h-[44px] px-2 rounded-xl font-bold text-xs sm:text-sm bg-amber-400 text-slate-950 shadow-sm transition inline-flex items-center justify-center gap-1.5"
                  : "min-h-[44px] px-2 rounded-xl font-semibold text-xs sm:text-sm text-slate-300 hover:text-white hover:bg-white/5 transition inline-flex items-center justify-center gap-1.5"
                : active
                  ? "min-h-[44px] px-2.5 rounded-xl font-bold text-sm bg-amber-400 text-slate-950 border border-amber-300 shadow transition inline-flex items-center justify-center gap-1.5"
                  : "min-h-[44px] px-2.5 rounded-xl font-bold text-sm bg-slate-900/75 hover:bg-slate-800 text-slate-200 border border-slate-700/80 transition inline-flex items-center justify-center gap-1.5",
          });
    return {
      ...inline,
      isCompact: () => false,
      isOpen: () => false,
      open: () => {},
      close: () => {},
      dispose: () => {},
    };
  }

  // Compact mode (>= 3 countries or forceCompact): trigger + accessible desktop popover / mobile bottom sheet
  let openState = false;
  let disposed = false;

  const findOption = (code: TCode): CountryPickerOption<TCode> | undefined =>
    countries.find((opt) => opt.code === code) ?? countries[0];

  const listboxId = `${id}-listbox`;
  const popupTitleId = `${id}-popup-title`;

  const triggerLabelSlot = el("span", {
    className: "inline-flex items-center gap-1.5 min-w-0 truncate",
  });
  const triggerChevron = createInlineSvgIcon(
    "m6 9 6 6 6-6",
    "w-4 h-4 text-amber-300 shrink-0 transition-transform duration-150",
  );

  const triggerBtn = el(
    "button",
    {
      id: `${buttonIdPrefix}-trigger`,
      className: getTriggerClass(variant),
      attrs: {
        type: "button",
        "aria-haspopup": "listbox",
        "aria-expanded": "false",
        "aria-controls": listboxId,
      },
      dataset: {
        [datasetAttr]: activeCode,
        countryPickerTrigger: "true",
      },
    },
    triggerLabelSlot,
    triggerChevron,
  );

  const optionButtons: HTMLButtonElement[] = [];
  const optionButtonsByCode = new Map<TCode, HTMLButtonElement>();
  const optionChecksByCode = new Map<TCode, SVGElement>();

  const listbox = el(
    "div",
    {
      id: listboxId,
      className:
        "space-y-1 max-h-[55dvh] sm:max-h-72 overflow-y-auto overscroll-contain p-2 sm:p-1.5",
      attrs: {
        role: "listbox",
        "aria-label": ariaLabel,
        tabindex: "-1",
      },
    },
    ...countries.map((opt) => {
      const selected = opt.code === activeCode;
      const checkIcon = createInlineSvgIcon(
        "M20 6 9 17l-5-5",
        selected ? "w-4 h-4 text-slate-950 shrink-0" : "w-4 h-4 opacity-0 shrink-0",
      );
      const optionBtn = el(
        "button",
        {
          id: `${buttonIdPrefix}-${opt.code}`,
          className: getOptionClass(selected),
          attrs: {
            type: "button",
            role: "option",
            "aria-selected": String(selected),
            tabindex: selected ? "0" : "-1",
          },
          dataset: {
            [datasetAttr]: opt.code,
            countryPickerOption: opt.code,
          },
          on: {
            click: () => {
              selectOptionAndClose(opt.code);
            },
          },
        },
        el(
          "span",
          { className: "inline-flex items-center gap-2 min-w-0 truncate" },
          renderCountryLabel({ flag: opt.flag, shortLabel: opt.shortLabel }),
        ),
        checkIcon,
      );
      optionButtons.push(optionBtn);
      optionButtonsByCode.set(opt.code, optionBtn);
      optionChecksByCode.set(opt.code, checkIcon);
      return optionBtn;
    }),
  );

  const sheetCloseBtn = el(
    "button",
    {
      className:
        "min-h-[44px] min-w-[44px] -me-2 rounded-xl hover:bg-slate-800/90 text-slate-300 hover:text-white inline-flex items-center justify-center transition",
      attrs: {
        type: "button",
        "aria-label": t("country.closePickerAria"),
      },
      dataset: { countryPickerClose: "true" },
      on: {
        click: () => {
          close({ restoreFocus: true });
        },
      },
    },
    icon(X, "w-4 h-4"),
  );

  const sheetHeader = el(
    "div",
    {
      className: "sm:hidden px-4 pt-2.5 pb-1.5 border-b border-slate-700/60 space-y-2",
    },
    el("div", {
      className: "w-10 h-1 rounded-full bg-slate-600/80 mx-auto",
      attrs: { "aria-hidden": "true" },
    }),
    el(
      "div",
      { className: "flex items-center justify-between gap-2" },
      el("span", {
        id: popupTitleId,
        className: "text-sm font-black text-white",
        text: ariaLabel,
      }),
      sheetCloseBtn,
    ),
  );

  const backdrop = el("div", {
    className: "namesis-country-picker-backdrop sm:hidden",
    attrs: { hidden: true, "aria-hidden": "true" },
    dataset: { countryPickerBackdrop: "true" },
    on: {
      click: () => {
        close({ restoreFocus: true });
      },
    },
  });

  const popup = el(
    "div",
    {
      id: `${id}-popup`,
      className: "namesis-country-picker-popup",
      attrs: { hidden: true },
      dataset: { countryPickerPopup: "true" },
    },
    sheetHeader,
    listbox,
  );

  const wrapper = el(
    "div",
    {
      id,
      className: variant === "home" ? "relative inline-block max-w-full" : "relative w-full",
      dataset: { countryPickerMode: "compact" },
    },
    triggerBtn,
    backdrop,
    popup,
  );

  const syncSelectionUi = (): void => {
    const activeOpt = findOption(activeCode);
    if (activeOpt) {
      triggerLabelSlot.replaceChildren(
        renderCountryLabel({ flag: activeOpt.flag, shortLabel: activeOpt.shortLabel }),
      );
      triggerBtn.dataset[datasetAttr] = activeOpt.code;
      triggerBtn.setAttribute("aria-label", `${ariaLabel}: ${activeOpt.shortLabel}`);
    }
    for (const [optCode, btn] of optionButtonsByCode) {
      const selected = optCode === activeCode;
      btn.className = getOptionClass(selected);
      btn.setAttribute("aria-selected", String(selected));
      btn.setAttribute("tabindex", selected ? "0" : "-1");
      const checkIcon = optionChecksByCode.get(optCode);
      if (checkIcon) {
        checkIcon.setAttribute(
          "class",
          selected ? "w-4 h-4 text-slate-950 shrink-0" : "w-4 h-4 opacity-0 shrink-0",
        );
      }
    }
  };
  syncSelectionUi();

  const syncPopupPosition = (): void => {
    popup.style.setProperty("--country-picker-shift-x", "0px");
    if (typeof window === "undefined" || window.innerWidth < 640) {
      return;
    }
    const viewportWidth = window.innerWidth;
    if (viewportWidth <= 0) return;
    const rect = popup.getBoundingClientRect();
    if (rect.width <= 0) return;
    const margin = 8;
    let shiftX = 0;
    if (rect.right > viewportWidth - margin) {
      shiftX = Math.round(viewportWidth - margin - rect.right);
    }
    if (rect.left + shiftX < margin) {
      shiftX += Math.round(margin - (rect.left + shiftX));
    }
    if (shiftX !== 0) {
      popup.style.setProperty("--country-picker-shift-x", `${shiftX}px`);
    }
  };

  const isMobileSheetMode = (): boolean =>
    typeof window !== "undefined" &&
    window.innerWidth < 640 &&
    !sheetHeader.hidden &&
    !sheetCloseBtn.hidden &&
    window.getComputedStyle?.(sheetHeader).display !== "none";

  const focusOptionAt = (index: number): void => {
    if (optionButtons.length === 0) return;
    const normalized =
      ((index % optionButtons.length) + optionButtons.length) % optionButtons.length;
    optionButtons.forEach((btn, i) => {
      btn.setAttribute("tabindex", i === normalized ? "0" : "-1");
    });
    optionButtons[normalized]?.focus({ preventScroll: true });
  };

  const getActiveOptionIndex = (): number => {
    const idx = countries.findIndex((opt) => opt.code === activeCode);
    return Math.max(idx, 0);
  };

  const handleDocumentPointerDown = (ev: PointerEvent): void => {
    if (!openState || disposed) return;
    const target = ev.target as Node | null;
    if (target && !wrapper.contains(target)) {
      close({ restoreFocus: false });
    }
  };

  const handleWindowResize = (): void => {
    if (!openState || disposed) return;
    syncPopupPosition();
  };

  const attachGlobalListeners = (): void => {
    if (typeof document !== "undefined") {
      document.addEventListener("pointerdown", handleDocumentPointerDown);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("resize", handleWindowResize);
    }
  };

  const detachGlobalListeners = (): void => {
    if (typeof document !== "undefined") {
      document.removeEventListener("pointerdown", handleDocumentPointerDown);
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("resize", handleWindowResize);
    }
  };

  const open = (focusIndex?: number): void => {
    if (disposed) return;
    if (!openState) {
      openState = true;
      backdrop.hidden = false;
      popup.hidden = false;
      triggerBtn.setAttribute("aria-expanded", "true");
      triggerChevron.classList.add("rotate-180");
      syncPopupPosition();
      attachGlobalListeners();
    }
    focusOptionAt(focusIndex ?? getActiveOptionIndex());
  };

  const close = (opts: { restoreFocus?: boolean } = {}): void => {
    if (!openState) return;
    openState = false;
    if (opts.restoreFocus && !disposed) {
      triggerBtn.focus({ preventScroll: true });
    }
    backdrop.hidden = true;
    popup.hidden = true;
    triggerBtn.setAttribute("aria-expanded", "false");
    triggerChevron.classList.remove("rotate-180");
    detachGlobalListeners();
  };

  const selectOptionAndClose = (code: TCode): void => {
    const changed = activeCode !== code;
    if (changed) {
      activeCode = code;
      syncSelectionUi();
    }
    close({ restoreFocus: true });
    if (changed) {
      onChange(code);
    }
  };

  triggerBtn.addEventListener("click", () => {
    if (openState) {
      close({ restoreFocus: true });
    } else {
      open();
    }
  });

  triggerBtn.addEventListener("keydown", (ev: KeyboardEvent) => {
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      open(getActiveOptionIndex());
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      open(optionButtons.length - 1);
    } else if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      if (openState) {
        close({ restoreFocus: true });
      } else {
        open();
      }
    } else if (ev.key === "Escape" && openState) {
      ev.preventDefault();
      ev.stopPropagation();
      close({ restoreFocus: true });
    }
  });

  popup.addEventListener("keydown", (ev: KeyboardEvent) => {
    if (!openState) return;
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      close({ restoreFocus: true });
      return;
    }
    if (ev.key === "Tab") {
      if (isMobileSheetMode()) {
        trapFocusOnTab(ev, popup);
        return;
      }
      close({ restoreFocus: true });
      return;
    }
    const activeEl = typeof document !== "undefined" ? document.activeElement : null;
    const currentIdx = optionButtons.indexOf(activeEl as HTMLButtonElement);
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      focusOptionAt(currentIdx >= 0 ? currentIdx + 1 : 0);
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      focusOptionAt(currentIdx >= 0 ? currentIdx - 1 : optionButtons.length - 1);
    } else if (ev.key === "Home") {
      ev.preventDefault();
      focusOptionAt(0);
    } else if (ev.key === "End") {
      ev.preventDefault();
      focusOptionAt(optionButtons.length - 1);
    } else if ((ev.key === "Enter" || ev.key === " ") && currentIdx >= 0) {
      ev.preventDefault();
      const targetOpt = countries[currentIdx];
      if (targetOpt) {
        selectOptionAndClose(targetOpt.code);
      }
    }
  });

  wrapper.addEventListener("focusout", (ev: FocusEvent) => {
    if (!openState || disposed || isMobileSheetMode()) return;
    const nextTarget = ev.relatedTarget as Node | null;
    if (nextTarget && !wrapper.contains(nextTarget)) {
      close({ restoreFocus: false });
    }
  });

  const setSelected = (code: TCode): void => {
    activeCode = code;
    syncSelectionUi();
  };

  return {
    element: wrapper,
    setSelected,
    isCompact: () => true,
    isOpen: () => openState,
    open: () => open(),
    close,
    getFocusTarget: () => triggerBtn,
    dispose: () => {
      disposed = true;
      openState = false;
      detachGlobalListeners();
    },
  };
}
