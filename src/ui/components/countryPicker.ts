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
  type CountryPickerView,
  createInlineCountryPicker,
  createInlineSvgIcon,
  HOME_COMPACT_TRIGGER_CLASS,
  type InlineCountryPickerOptions,
} from "./countryPickerInline";
import {
  buildCountrySearchTerms,
  matchesCountrySearchTerms,
  normalizeCountrySearchText,
} from "./countryPickerSearch";

export type { CountryPickerOption };

interface CountryPickerOptions<TCode extends string = GameCountry>
  extends InlineCountryPickerOptions<TCode> {
  forceCompact?: boolean;
  enableSearch?: boolean;
  isOffline?: boolean;
  offlineReadiness?: Readonly<Partial<Record<TCode, boolean>>>;
}

const BTN_ROW_BASE =
  "min-h-[44px] w-full px-3.5 transition flex items-center justify-between gap-2";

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
    const noop = (): void => {};
    const retFalse = (): boolean => false;
    return {
      ...createInlineCountryPicker(options),
      isCompact: retFalse,
      isOpen: retFalse,
      open: noop,
      close: noop,
      setOfflineStatus: noop,
      dispose: noop,
    };
  }

  // Compact mode (>= 3 countries or forceCompact): trigger + accessible desktop popover / mobile bottom sheet
  let openState = false;
  let disposed = false;
  let offlineMode = Boolean(options.isOffline);
  let readinessMap: Readonly<Partial<Record<TCode, boolean>>> | undefined =
    options.offlineReadiness;
  const showSearch = enableSearch ?? countries.length > 6;

  let typeaheadBuffer = "";
  let typeaheadTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTypeahead = (): void => {
    typeaheadBuffer = "";
    clearTimeout(typeaheadTimer ?? undefined);
    typeaheadTimer = null;
  };

  const listboxId = `${id}-listbox`;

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
      className:
        variant === "home"
          ? HOME_COMPACT_TRIGGER_CLASS
          : `${BTN_ROW_BASE} border hover:border-amber-400/50 text-white font-bold ${
              variant === "lobby-solo"
                ? "rounded-2xl bg-slate-950/75 hover:bg-slate-900 border-white/15 text-xs sm:text-sm"
                : "rounded-xl bg-slate-900/80 hover:bg-slate-800 border-slate-700/80 text-sm"
            }`,
      attrs: {
        type: "button",
        "aria-haspopup": "listbox",
        "aria-expanded": "false",
        "aria-controls": listboxId,
      },
      dataset: { countryPickerTrigger: "true" },
      on: {
        click: () => toggleOpen(),
        keydown: (ev: KeyboardEvent) => {
          const k = ev.key;
          if (k === "ArrowDown" || k === "ArrowUp") {
            ev.preventDefault();
            open(k === "ArrowDown" ? undefined : getVisibleEntries().length - 1);
          } else if (k === "Enter" || k === " ") {
            ev.preventDefault();
            toggleOpen();
          } else if (k === "Escape" && openState) {
            ev.preventDefault();
            ev.stopPropagation();
            closeWithFocus();
          }
        },
      },
    },
    triggerLabelSlot,
    triggerChevron,
  );

  interface OptionEntry {
    readonly opt: CountryPickerOption<TCode>;
    readonly btn: HTMLButtonElement;
    readonly check: SVGElement;
    readonly badge: HTMLSpanElement;
    readonly search: readonly string[];
  }

  const optionEntries: OptionEntry[] = countries.map((opt) => {
    const badge = el("span");
    const check = createInlineSvgIcon("M20 6 9 17l-5-5", "");
    const btn = el(
      "button",
      {
        id: `${buttonIdPrefix}-${opt.code}`,
        attrs: { type: "button", role: "option" },
        dataset: {
          [datasetAttr]: opt.code,
          countryPickerOption: opt.code,
        },
        on: { click: () => selectOptionAndClose(opt.code) },
      },
      el(
        "span",
        { className: "inline-flex items-center gap-2 min-w-0 truncate" },
        renderCountryLabel(opt),
      ),
      el("span", { className: "inline-flex items-center gap-1.5 shrink-0" }, badge, check),
    );
    return { opt, btn, check, badge, search: buildCountrySearchTerms(opt) };
  });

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
    ...optionEntries.map((e) => e.btn),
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

  const getVisibleEntries = (): OptionEntry[] => optionEntries.filter((e) => !e.btn.hidden);

  const syncScrollCue = (): void => {
    scrollCue.hidden = listbox.scrollHeight - listbox.clientHeight - listbox.scrollTop <= 2;
  };

  const setTabTarget = (target: HTMLButtonElement | null): void => {
    for (const { btn } of optionEntries) btn.tabIndex = btn === target ? 0 : -1;
  };

  const applySearchFilter = (rawQuery: string): void => {
    for (const entry of optionEntries) {
      entry.btn.hidden = !matchesCountrySearchTerms(entry.search, rawQuery);
    }
    const visible = getVisibleEntries();
    const hasVisible = visible.length > 0;
    emptyState.hidden = hasVisible;
    listbox.hidden = !hasVisible;
    setTabTarget((visible.find((e) => e.opt.code === activeCode) ?? visible[0])?.btn ?? null);
    syncScrollCue();
  };

  let searchInput: HTMLInputElement | null = null;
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
      on: { input: () => applySearchFilter(searchInput?.value ?? "") },
    });
  }

  listbox.addEventListener("scroll", syncScrollCue, { passive: true });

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
        id: `${id}-popup-title`,
        className: "text-sm font-black text-white",
        text: ariaLabel,
      }),
      el(
        "button",
        {
          className:
            "min-h-[44px] min-w-[44px] -me-2 rounded-xl hover:bg-slate-800/90 text-slate-300 hover:text-white inline-flex items-center justify-center transition",
          attrs: {
            type: "button",
            "aria-label": t("country.closePickerAria"),
          },
          dataset: { countryPickerClose: "true" },
          on: { click: () => closeWithFocus() },
        },
        icon(X, "w-4 h-4"),
      ),
    ),
  );

  const backdrop = el("div", {
    className: "namesis-country-picker-backdrop sm:hidden",
    attrs: { hidden: true, "aria-hidden": "true" },
    dataset: { countryPickerBackdrop: "true" },
    on: { click: () => closeWithFocus() },
  });

  const popup = el(
    "div",
    {
      id: `${id}-popup`,
      className: "namesis-country-picker-popup",
      attrs: { hidden: true },
      dataset: { countryPickerPopup: "true" },
      on: {
        keydown: (ev: KeyboardEvent) => {
          if (!openState) return;
          const k = ev.key;
          if (k === "Escape") {
            ev.preventDefault();
            ev.stopPropagation();
            closeWithFocus();
            return;
          }

          const activeEl = globalThis.document?.activeElement ?? null;
          const isSearchFocused = Boolean(searchInput && activeEl === searchInput);
          const visible = getVisibleEntries();

          if (k === "Tab") {
            if (isMobileSheetMode()) {
              trapFocusOnTab(ev, popup);
            } else if (isSearchFocused && !ev.shiftKey && visible.length > 0) {
              ev.preventDefault();
              focusVisibleOptionAt(0);
            } else {
              closeWithFocus();
            }
            return;
          }

          const currentIdx = isSearchFocused ? -1 : visible.findIndex((e) => e.btn === activeEl);
          const navIdx =
            k === "ArrowDown"
              ? currentIdx + 1
              : k === "ArrowUp"
                ? currentIdx >= 0
                  ? currentIdx - 1
                  : visible.length - 1
                : !isSearchFocused && k === "Home"
                  ? 0
                  : !isSearchFocused && k === "End"
                    ? visible.length - 1
                    : -1;
          if (navIdx >= 0) {
            if (visible.length > 0 || !isSearchFocused) {
              ev.preventDefault();
              focusVisibleOptionAt(navIdx);
            }
          } else if (k === "Enter" || (!isSearchFocused && k === " ")) {
            const entry = visible[isSearchFocused ? 0 : currentIdx];
            if (entry) {
              ev.preventDefault();
              selectOptionAndClose(entry.opt.code);
            }
          } else if (
            !isSearchFocused &&
            k.length === 1 &&
            k.trim() &&
            !ev.ctrlKey &&
            !ev.metaKey &&
            !ev.altKey &&
            handleTypeaheadKey(k, currentIdx)
          ) {
            ev.preventDefault();
          }
        },
      },
    },
    sheetHeader,
    searchInput
      ? el(
          "div",
          { className: "p-2 sm:p-1.5 border-b border-slate-700/60" },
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
        )
      : null,
    listboxFrame,
  );

  const wrapper = el(
    "div",
    {
      id,
      className: variant === "home" ? "relative inline-block max-w-full" : "relative w-full",
      dataset: { countryPickerMode: "compact" },
      on: {
        focusout: (ev: FocusEvent) => {
          if (openState && !disposed && !isMobileSheetMode()) {
            dismissIfOutside(ev.relatedTarget as Node | null);
          }
        },
      },
    },
    triggerBtn,
    backdrop,
    popup,
  );

  const syncOfflineBadgesUi = (): void => {
    const states = optionEntries.map(({ opt }) => readinessMap?.[opt.code] ?? opt.offlineReady);
    const hasTrue = states.includes(true);
    const hasFalse = states.includes(false);
    const showBadges = offlineMode ? hasTrue || hasFalse : hasTrue && hasFalse;
    optionEntries.forEach(({ opt, badge }, idx) => {
      const ready = states[idx];
      const visible = showBadges && ready !== undefined;
      badge.hidden = !visible;
      badge.dataset.countryOfflineBadge = !visible ? "none" : ready ? "ready" : "needs-internet";
      if (!visible) {
        badge.replaceChildren();
      } else {
        badge.className = `inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] leading-tight whitespace-nowrap shrink-0 border ${
          opt.code === activeCode
            ? "font-bold bg-slate-950/15 text-slate-950 border-slate-950/25"
            : ready
              ? "font-bold bg-emerald-500/15 text-emerald-200 border-emerald-400/35"
              : "font-semibold bg-slate-800/85 text-slate-300 border-slate-600/60"
        }`;
        badge.replaceChildren(
          ...(ready ? [] : [icon(WifiOff, "w-3 h-3 shrink-0")]),
          el("span", { text: t(ready ? "country.offlineReady" : "country.needsInternet") }),
        );
      }
    });
  };

  const syncSelectionUi = (): void => {
    const activeOpt = countries.find((opt) => opt.code === activeCode) ?? countries[0];
    if (activeOpt) {
      triggerLabelSlot.replaceChildren(renderCountryLabel(activeOpt));
      triggerBtn.dataset[datasetAttr] = activeOpt.code;
      triggerBtn.setAttribute("aria-label", `${ariaLabel}: ${activeOpt.shortLabel}`);
    }
    for (const { opt, btn, check } of optionEntries) {
      const selected = opt.code === activeCode;
      btn.className = `${BTN_ROW_BASE} rounded-xl text-sm text-start ${
        selected
          ? "bg-amber-400 text-slate-950 font-black shadow-sm"
          : "text-slate-100 hover:bg-white/10 focus-visible:bg-white/10 font-bold"
      }`;
      btn.setAttribute("aria-selected", String(selected));
      btn.tabIndex = selected ? 0 : -1;
      check.setAttribute("class", `w-4 h-4 shrink-0 ${selected ? "text-slate-950" : "opacity-0"}`);
    }
    syncOfflineBadgesUi();
  };
  syncSelectionUi();

  const isMobileSheetMode = (): boolean =>
    (globalThis.window?.innerWidth ?? 640) < 640 &&
    globalThis.window?.getComputedStyle?.(sheetHeader).display !== "none";

  const focusVisibleOptionAt = (index: number): void => {
    const visible = getVisibleEntries();
    const len = visible.length;
    const target = len ? visible[((index % len) + len) % len]?.btn : undefined;
    if (!target) return;
    setTabTarget(target);
    target.focus({ preventScroll: true });
    target.scrollIntoView?.({ block: "nearest" });
  };

  const handleTypeaheadKey = (key: string, currentVisibleIdx: number): boolean => {
    const visible = getVisibleEntries();
    const len = visible.length;
    const char = normalizeCountrySearchText(key);
    if (!len || !char) return false;
    const repeated = typeaheadBuffer === char && currentVisibleIdx >= 0;
    const nextBuffer = repeated ? char : typeaheadBuffer + char;
    clearTypeahead();
    typeaheadBuffer = nextBuffer;
    typeaheadTimer = setTimeout(clearTypeahead, 650);

    const nextIdx = (currentVisibleIdx + 1) % len;
    const matchAt = (query: string, offset: number): number => {
      for (let step = 0; step < len; step += 1) {
        const idx = (offset + step) % len;
        const entry = visible[idx];
        if (entry && matchesCountrySearchTerms(entry.search, query, true)) return idx;
      }
      return -1;
    };

    let matchedIdx = matchAt(nextBuffer, repeated ? nextIdx : 0);
    if (matchedIdx === -1 && nextBuffer.length > 1) {
      typeaheadBuffer = char;
      matchedIdx = matchAt(char, nextIdx);
    }
    if (matchedIdx >= 0) {
      focusVisibleOptionAt(matchedIdx);
      return true;
    }
    return false;
  };

  const dismissIfOutside = (node: Node | null): void => {
    if (node && !wrapper.contains(node)) close();
  };

  const handleDocumentPointerDown = (ev: Event): void => {
    if (openState && !disposed) dismissIfOutside(ev.target as Node | null);
  };

  const handleWindowResize = (): void => {
    if (!openState || disposed) return;
    const setShift = (px: number): void =>
      popup.style.setProperty("--country-picker-shift-x", `${px}px`);
    setShift(0);
    const vw = globalThis.window?.innerWidth ?? 0;
    if (vw >= 640) {
      const rect = popup.getBoundingClientRect();
      if (rect.width > 0) {
        let shiftX = Math.min(0, Math.round(vw - 8 - rect.right));
        if (rect.left + shiftX < 8) shiftX += Math.round(8 - rect.left - shiftX);
        if (shiftX) setShift(shiftX);
      }
    }
    syncScrollCue();
  };

  const setGlobalListeners = (attach: boolean): void => {
    const method = attach ? "addEventListener" : "removeEventListener";
    globalThis.document?.[method]("pointerdown", handleDocumentPointerDown);
    globalThis.window?.[method]("resize", handleWindowResize);
  };

  const setPopupOpenVisuals = (nextOpen: boolean): void => {
    backdrop.hidden = !nextOpen;
    popup.hidden = !nextOpen;
    triggerBtn.setAttribute("aria-expanded", String(nextOpen));
    triggerChevron.classList.toggle("rotate-180", nextOpen);
    setGlobalListeners(nextOpen);
  };

  const open = (focusIndex?: number): void => {
    if (disposed) return;
    if (!openState) {
      openState = true;
      setPopupOpenVisuals(true);
      handleWindowResize();
      globalThis.requestAnimationFrame?.(handleWindowResize);
    }
    focusVisibleOptionAt(
      focusIndex ??
        Math.max(
          getVisibleEntries().findIndex((e) => e.opt.code === activeCode),
          0,
        ),
    );
  };

  const close = (opts: { restoreFocus?: boolean } = {}): void => {
    if (!openState) return;
    openState = false;
    clearTypeahead();
    if (searchInput?.value) {
      searchInput.value = "";
      applySearchFilter("");
    }
    if (opts.restoreFocus && !disposed) triggerBtn.focus({ preventScroll: true });
    setPopupOpenVisuals(false);
  };

  const closeWithFocus = (): void => close({ restoreFocus: true });
  const toggleOpen = (): void => (openState ? closeWithFocus() : open());

  const selectOptionAndClose = (code: TCode): void => {
    const changed = activeCode !== code;
    if (changed) {
      activeCode = code;
      syncSelectionUi();
    }
    closeWithFocus();
    if (changed) onChange(code);
  };

  return {
    element: wrapper,
    setSelected: (code: TCode) => {
      activeCode = code;
      syncSelectionUi();
    },
    setOfflineStatus: (status: CountryPickerOfflineStatus<TCode>) => {
      if (status.offline !== undefined) offlineMode = status.offline;
      if (status.readiness !== undefined) readinessMap = status.readiness;
      syncOfflineBadgesUi();
    },
    isCompact: () => true,
    isOpen: () => openState,
    open: () => open(),
    close,
    getFocusTarget: () => triggerBtn,
    dispose: () => {
      disposed = true;
      openState = false;
      clearTypeahead();
      setGlobalListeners(false);
    },
  };
}
