/**
 * Shared accessible country picker component for Home, Lobby, and Name Explorer.
 *
 * - When `countries.length <= 2` (unless `forceCompact` is true), renders direct
 *   inline toggle buttons (`role="group"`, `aria-pressed`) preserving existing DOM IDs
 *   and automated test hooks.
 * - When `countries.length >= 3` (or `forceCompact` is true), renders a single compact
 *   trigger button (`min-h-[44px]`, `aria-haspopup="listbox"`, `aria-expanded`) that
 *   opens a viewport-safe popover on desktop and a bottom sheet on narrow mobile screens,
 *   with adaptive search filtering, printable-character keyboard typeahead, bottom
 *   scroll-overflow cue, live offline status badges, click-outside dismissal, and focus restoration.
 */

import { Search, WifiOff, X } from "lucide";
import { t } from "@/i18n";
import type { GameCountry } from "@/types";
import { el, icon, renderCountryLabel } from "../dom";
import { trapFocusOnTab } from "../focusTrap";
import {
  type CountryPickerOfflineStatus,
  type CountryPickerOption,
  type CountryPickerVariant,
  type CountryPickerView,
  createInlineCountryPicker,
  createInlineSvgIcon,
  HOME_COMPACT_TRIGGER_CLASS,
  type InlineCountryPickerOptions,
} from "./countryPickerInline";

export type { CountryPickerOption };

const ADAPTIVE_SEARCH_THRESHOLD = 6;
const TYPEAHEAD_RESET_MS = 650;

interface CountryPickerOptions<TCode extends string = GameCountry>
  extends InlineCountryPickerOptions<TCode> {
  forceCompact?: boolean;
  enableSearch?: boolean;
  isOffline?: boolean;
  offlineReadiness?: Readonly<Partial<Record<TCode, boolean>>>;
}

function getTriggerClass(variant: CountryPickerVariant): string {
  if (variant === "home") {
    return HOME_COMPACT_TRIGGER_CLASS;
  }
  if (variant === "lobby-solo") {
    return "min-h-[44px] w-full px-3.5 rounded-2xl bg-slate-950/75 hover:bg-slate-900 border border-white/15 hover:border-amber-400/50 text-white font-bold text-xs sm:text-sm transition flex items-center justify-between gap-2";
  }
  return "min-h-[44px] w-full px-3.5 rounded-xl bg-slate-900/80 hover:bg-slate-800 border border-slate-700/80 hover:border-amber-400/50 text-white font-bold text-sm transition flex items-center justify-between gap-2";
}

function getOptionClass(selected: boolean): string {
  return selected
    ? "min-h-[44px] w-full px-3.5 rounded-xl bg-amber-400 text-slate-950 font-black text-sm shadow-sm transition flex items-center justify-between gap-2 text-start"
    : "min-h-[44px] w-full px-3.5 rounded-xl text-slate-100 hover:bg-white/10 focus-visible:bg-white/10 font-bold text-sm transition flex items-center justify-between gap-2 text-start";
}

function getOfflineBadgeClass(selected: boolean, ready: boolean): string {
  const base =
    "inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] leading-tight whitespace-nowrap shrink-0 border";
  return selected
    ? `${base} font-bold bg-slate-950/15 text-slate-950 border-slate-950/25`
    : ready
      ? `${base} font-bold bg-emerald-500/15 text-emerald-200 border-emerald-400/35`
      : `${base} font-semibold bg-slate-800/85 text-slate-300 border-slate-600/60`;
}

export function createCountryPicker<TCode extends string = GameCountry>(
  options: CountryPickerOptions<TCode>,
): CountryPickerView<TCode> {
  const {
    id,
    ariaLabel,
    countries,
    variant,
    datasetAttr,
    buttonIdPrefix,
    onChange,
    forceCompact,
    enableSearch,
  } = options;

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
      setOfflineStatus: () => {},
      dispose: () => {},
    };
  }

  // Compact mode (>= 3 countries or forceCompact): trigger + accessible desktop popover / mobile bottom sheet
  let openState = false;
  let disposed = false;
  let offlineMode = Boolean(options.isOffline);
  let readinessMap: Readonly<Partial<Record<TCode, boolean>>> | undefined =
    options.offlineReadiness;
  const showSearch = enableSearch ?? countries.length > ADAPTIVE_SEARCH_THRESHOLD;

  let typeaheadBuffer = "";
  let typeaheadTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTypeahead = (): void => {
    typeaheadBuffer = "";
    if (typeaheadTimer !== null) {
      clearTimeout(typeaheadTimer);
      typeaheadTimer = null;
    }
  };

  const findOption = (code: TCode): CountryPickerOption<TCode> | undefined =>
    countries.find((opt) => opt.code === code) ?? countries[0];

  const getOptionOfflineReady = (opt: CountryPickerOption<TCode>): boolean | undefined => {
    if (readinessMap && Object.hasOwn(readinessMap, opt.code)) {
      return readinessMap[opt.code];
    }
    return opt.offlineReady;
  };

  const shouldShowOfflineBadges = (): boolean => {
    let hasReady = false;
    let hasUncached = false;
    for (const opt of countries) {
      const ready = getOptionOfflineReady(opt);
      if (ready === true) hasReady = true;
      else if (ready === false) hasUncached = true;
    }
    return offlineMode ? hasReady || hasUncached : hasReady && hasUncached;
  };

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
  const optionBadgesByCode = new Map<TCode, HTMLSpanElement>();
  const optionByButton = new Map<HTMLButtonElement, CountryPickerOption<TCode>>();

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
      const badgeEl = el("span", {
        attrs: { hidden: true },
        dataset: { countryOfflineBadge: "none" },
      });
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
        el("span", { className: "inline-flex items-center gap-1.5 shrink-0" }, badgeEl, checkIcon),
      );
      optionButtons.push(optionBtn);
      optionButtonsByCode.set(opt.code, optionBtn);
      optionChecksByCode.set(opt.code, checkIcon);
      optionBadgesByCode.set(opt.code, badgeEl);
      optionByButton.set(optionBtn, opt);
      return optionBtn;
    }),
  );

  const emptyState = el("p", {
    id: `${id}-empty`,
    className: "px-3.5 py-4 text-center text-xs sm:text-sm font-medium text-slate-400",
    text: t("country.noMatches"),
    attrs: { hidden: true },
    dataset: { countryPickerEmpty: "true" },
  });

  const scrollCue = el("div", {
    className:
      "pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-slate-950/95 via-slate-950/60 to-transparent",
    attrs: { "aria-hidden": "true", hidden: true },
    dataset: { countryPickerScrollCue: "true" },
  });

  const listboxFrame = el("div", { className: "relative" }, listbox, emptyState, scrollCue);

  let searchInput: HTMLInputElement | null = null;
  let searchContainer: HTMLElement | null = null;

  const getVisibleOptionButtons = (): HTMLButtonElement[] =>
    optionButtons.filter((btn) => !btn.hidden);

  const syncScrollCue = (): void => {
    const hasOverflow = listbox.scrollHeight - listbox.clientHeight - listbox.scrollTop > 2;
    scrollCue.hidden = !hasOverflow;
  };

  const applySearchFilter = (rawQuery: string): void => {
    const query = rawQuery.trim().toLowerCase();
    let visibleCount = 0;
    for (const opt of countries) {
      const btn = optionButtonsByCode.get(opt.code);
      if (!btn) continue;
      const matches =
        query.length === 0 ||
        opt.shortLabel.toLowerCase().includes(query) ||
        opt.code.toLowerCase().includes(query);
      btn.hidden = !matches;
      if (matches) visibleCount += 1;
    }
    emptyState.hidden = visibleCount > 0;
    listbox.hidden = visibleCount === 0;
    const visible = getVisibleOptionButtons();
    const activeVisible = visible.find((btn) => optionByButton.get(btn)?.code === activeCode);
    const tabTarget = activeVisible ?? visible[0] ?? null;
    for (const btn of optionButtons) {
      btn.setAttribute("tabindex", btn === tabTarget ? "0" : "-1");
    }
    syncScrollCue();
  };

  if (showSearch) {
    searchInput = el("input", {
      id: `${id}-search`,
      className:
        "w-full min-h-[44px] ps-9 pe-3 py-1.5 rounded-xl bg-slate-950/85 border border-slate-700/80 text-slate-100 placeholder:text-slate-400 text-xs sm:text-sm font-medium focus:outline-none focus:border-amber-400 focus:ring-1 focus:ring-amber-400 transition",
      attrs: {
        type: "search",
        autocomplete: "off",
        autocapitalize: "off",
        spellcheck: "false",
        "aria-label": t("country.searchAria"),
        placeholder: t("country.searchPlaceholder"),
      },
      dataset: { countryPickerSearch: "true" },
      on: {
        input: () => {
          applySearchFilter(searchInput?.value ?? "");
        },
      },
    });

    searchContainer = el(
      "div",
      {
        className: "p-2 sm:p-1.5 border-b border-slate-700/60",
      },
      el(
        "div",
        { className: "relative" },
        el(
          "span",
          {
            className:
              "pointer-events-none absolute inset-y-0 start-3 flex items-center text-slate-400",
            attrs: { "aria-hidden": "true" },
          },
          icon(Search, "w-3.5 h-3.5"),
        ),
        searchInput,
      ),
    );
  }

  listbox.addEventListener("scroll", syncScrollCue, { passive: true });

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
    searchContainer,
    listboxFrame,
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

  const syncOfflineBadgesUi = (): void => {
    const showBadges = shouldShowOfflineBadges();
    for (const opt of countries) {
      const badgeEl = optionBadgesByCode.get(opt.code);
      if (!badgeEl) continue;
      const ready = getOptionOfflineReady(opt);
      if (!showBadges || ready === undefined) {
        badgeEl.hidden = true;
        badgeEl.dataset.countryOfflineBadge = "none";
        badgeEl.replaceChildren();
        continue;
      }
      const selected = opt.code === activeCode;
      badgeEl.hidden = false;
      badgeEl.className = getOfflineBadgeClass(selected, ready);
      badgeEl.dataset.countryOfflineBadge = ready ? "ready" : "needs-internet";
      if (ready) {
        badgeEl.replaceChildren(el("span", { text: t("country.offlineReady") }));
      } else {
        badgeEl.replaceChildren(
          icon(WifiOff, "w-3 h-3 shrink-0"),
          el("span", { text: t("country.needsInternet") }),
        );
      }
    }
  };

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
    syncOfflineBadgesUi();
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

  const focusVisibleOptionAt = (index: number): void => {
    const visible = getVisibleOptionButtons();
    if (visible.length === 0) return;
    const normalized = ((index % visible.length) + visible.length) % visible.length;
    const target = visible[normalized];
    for (const btn of optionButtons) {
      btn.setAttribute("tabindex", btn === target ? "0" : "-1");
    }
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: "nearest" });
  };

  const getActiveVisibleOptionIndex = (): number => {
    const visible = getVisibleOptionButtons();
    const idx = visible.findIndex((btn) => optionByButton.get(btn)?.code === activeCode);
    return Math.max(idx, 0);
  };

  const handleTypeaheadKey = (key: string, currentVisibleIdx: number): boolean => {
    const visible = getVisibleOptionButtons();
    if (visible.length === 0) return false;
    const char = key.toLowerCase();
    const isRepeatedSingleChar =
      typeaheadBuffer.length === 1 && typeaheadBuffer === char && currentVisibleIdx >= 0;
    const nextBuffer = isRepeatedSingleChar ? char : typeaheadBuffer + char;
    typeaheadBuffer = nextBuffer;
    if (typeaheadTimer !== null) {
      clearTimeout(typeaheadTimer);
    }
    typeaheadTimer = setTimeout(() => {
      typeaheadBuffer = "";
      typeaheadTimer = null;
    }, TYPEAHEAD_RESET_MS);

    const startOffset = isRepeatedSingleChar ? (currentVisibleIdx + 1) % visible.length : 0;
    const matchAt = (query: string, offset: number): number => {
      for (let step = 0; step < visible.length; step += 1) {
        const idx = (offset + step) % visible.length;
        const btn = visible[idx];
        const opt = btn ? optionByButton.get(btn) : undefined;
        if (!opt) continue;
        if (
          opt.shortLabel.toLowerCase().startsWith(query) ||
          opt.code.toLowerCase().startsWith(query)
        ) {
          return idx;
        }
      }
      return -1;
    };

    let matchedIdx = matchAt(nextBuffer, startOffset);
    if (matchedIdx === -1 && nextBuffer.length > 1) {
      typeaheadBuffer = char;
      matchedIdx = matchAt(char, (currentVisibleIdx + 1) % visible.length);
    }
    if (matchedIdx >= 0) {
      focusVisibleOptionAt(matchedIdx);
      return true;
    }
    return false;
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
    syncScrollCue();
  };

  const attachGlobalListeners = (): void => {
    if (typeof document !== "undefined")
      document.addEventListener("pointerdown", handleDocumentPointerDown);
    if (typeof window !== "undefined") window.addEventListener("resize", handleWindowResize);
  };

  const detachGlobalListeners = (): void => {
    if (typeof document !== "undefined")
      document.removeEventListener("pointerdown", handleDocumentPointerDown);
    if (typeof window !== "undefined") window.removeEventListener("resize", handleWindowResize);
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
      syncScrollCue();
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          if (openState && !disposed) {
            syncPopupPosition();
            syncScrollCue();
          }
        });
      }
      attachGlobalListeners();
    }
    focusVisibleOptionAt(focusIndex ?? getActiveVisibleOptionIndex());
  };

  const close = (opts: { restoreFocus?: boolean } = {}): void => {
    if (!openState) return;
    openState = false;
    clearTypeahead();
    if (searchInput && searchInput.value !== "") {
      searchInput.value = "";
      applySearchFilter("");
    }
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
      open(getActiveVisibleOptionIndex());
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      open(getVisibleOptionButtons().length - 1);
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

    const activeEl = typeof document !== "undefined" ? document.activeElement : null;
    const isSearchFocused = Boolean(searchInput && activeEl === searchInput);
    const visible = getVisibleOptionButtons();

    if (ev.key === "Tab") {
      if (isMobileSheetMode()) {
        trapFocusOnTab(ev, popup);
        return;
      }
      if (isSearchFocused && !ev.shiftKey && visible.length > 0) {
        ev.preventDefault();
        focusVisibleOptionAt(0);
        return;
      }
      close({ restoreFocus: true });
      return;
    }

    if (isSearchFocused) {
      if (ev.key === "ArrowDown" && visible.length > 0) {
        ev.preventDefault();
        focusVisibleOptionAt(0);
      } else if (ev.key === "ArrowUp" && visible.length > 0) {
        ev.preventDefault();
        focusVisibleOptionAt(visible.length - 1);
      } else if (ev.key === "Enter" && visible.length > 0) {
        ev.preventDefault();
        const firstOpt = visible[0] ? optionByButton.get(visible[0]) : undefined;
        if (firstOpt) {
          selectOptionAndClose(firstOpt.code);
        }
      }
      return;
    }

    const currentIdx = visible.indexOf(activeEl as HTMLButtonElement);
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      focusVisibleOptionAt(currentIdx >= 0 ? currentIdx + 1 : 0);
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      focusVisibleOptionAt(currentIdx >= 0 ? currentIdx - 1 : visible.length - 1);
    } else if (ev.key === "Home") {
      ev.preventDefault();
      focusVisibleOptionAt(0);
    } else if (ev.key === "End") {
      ev.preventDefault();
      focusVisibleOptionAt(visible.length - 1);
    } else if ((ev.key === "Enter" || ev.key === " ") && currentIdx >= 0) {
      ev.preventDefault();
      const targetBtn = visible[currentIdx];
      const targetOpt = targetBtn ? optionByButton.get(targetBtn) : undefined;
      if (targetOpt) {
        selectOptionAndClose(targetOpt.code);
      }
    } else if (
      ev.key.length === 1 &&
      ev.key.trim().length > 0 &&
      !ev.ctrlKey &&
      !ev.metaKey &&
      !ev.altKey
    ) {
      if (handleTypeaheadKey(ev.key, currentIdx)) {
        ev.preventDefault();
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

  const setOfflineStatus = (status: CountryPickerOfflineStatus<TCode>): void => {
    if (status.offline !== undefined) {
      offlineMode = status.offline;
    }
    if (status.readiness !== undefined) {
      readinessMap = status.readiness;
    }
    syncOfflineBadgesUi();
  };

  return {
    element: wrapper,
    setSelected,
    setOfflineStatus,
    isCompact: () => true,
    isOpen: () => openState,
    open: () => open(),
    close,
    getFocusTarget: () => triggerBtn,
    dispose: () => {
      disposed = true;
      openState = false;
      clearTypeahead();
      detachGlobalListeners();
    },
  };
}
