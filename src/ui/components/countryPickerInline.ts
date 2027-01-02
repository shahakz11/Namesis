/**
 * Lightweight inline toggle renderer for `<= 2` countries, kept intentionally tiny
 * so the initial Home entry bundle stays below the 200 KB raw / 70 KB gzip budget.
 * Reused by `createCountryPicker` when `countries.length <= 2`.
 */

import type { GameCountry } from "@/types";
import { el, renderCountryLabel } from "../dom";

export interface CountryPickerOption<TCode extends string = GameCountry> {
  readonly code: TCode;
  readonly flag: string;
  readonly shortLabel: string;
  readonly offlineReady?: boolean;
  readonly searchTerms?: readonly string[];
}

export interface CountryPickerOfflineStatus<TCode extends string = GameCountry> {
  readonly offline?: boolean;
  readonly readiness?: Readonly<Partial<Record<TCode, boolean>>>;
}

export type CountryPickerVariant = "home" | "lobby" | "lobby-solo";

export interface InlineCountryPickerOptions<TCode extends string = GameCountry> {
  id: string;
  ariaLabel: string;
  countries: readonly CountryPickerOption<TCode>[];
  selected: TCode;
  variant: CountryPickerVariant;
  datasetAttr: "homeCountry" | "lobbyCountry" | "explorerCountry";
  buttonIdPrefix: string;
  onChange: (code: TCode) => void;
  containerClass?: string;
  getButtonClass?: (active: boolean) => string;
}

export interface InlineCountryPickerView<TCode extends string = GameCountry> {
  element: HTMLElement;
  setSelected: (code: TCode) => void;
  setOfflineStatus?: (status: CountryPickerOfflineStatus<TCode>) => void;
  getFocusTarget: () => HTMLButtonElement | null;
  isOpen?: () => boolean;
  dispose?: () => void;
}

export interface CountryPickerView<TCode extends string = GameCountry>
  extends InlineCountryPickerView<TCode> {
  isCompact: () => boolean;
  isOpen: () => boolean;
  open: () => void;
  close: (opts?: { restoreFocus?: boolean }) => void;
  setOfflineStatus: (status: CountryPickerOfflineStatus<TCode>) => void;
  dispose: () => void;
}

export const HOME_COMPACT_TRIGGER_CLASS =
  "min-h-[44px] max-w-full px-4 rounded-2xl bg-slate-950/80 hover:bg-slate-900 border border-amber-400/45 hover:border-amber-300/70 text-slate-100 font-bold text-sm shadow-inner transition inline-flex items-center justify-between gap-2.5";

const SVG_NS = "http://www.w3.org/2000/svg";

export function createInlineSvgIcon(pathD: string, className: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  for (const [k, v] of [
    ["viewBox", "0 0 24 24"],
    ["fill", "none"],
    ["stroke", "currentColor"],
    ["stroke-width", "2.25"],
    ["stroke-linecap", "round"],
    ["stroke-linejoin", "round"],
    ["aria-hidden", "true"],
    ["class", className],
  ] as const) {
    svg.setAttribute(k, v);
  }
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", pathD);
  svg.appendChild(path);
  return svg;
}

const HOME_INLINE_CONTAINER_CLASS =
  "inline-flex flex-wrap items-center justify-center gap-1 p-1 rounded-2xl bg-slate-950/75 border border-white/15 shadow-inner max-w-full";

const HOME_INLINE_BTN_BASE =
  "min-h-[44px] px-4 rounded-xl text-sm transition inline-flex items-center justify-center gap-1.5 ";

const getHomeInlineButtonClass = (active: boolean): string =>
  HOME_INLINE_BTN_BASE +
  (active
    ? "bg-amber-400 text-slate-950 font-black shadow"
    : "text-slate-200 hover:text-white hover:bg-white/5 font-bold");

export function createInlineCountryPicker<TCode extends string = GameCountry>(
  options: InlineCountryPickerOptions<TCode>,
): InlineCountryPickerView<TCode> {
  const {
    id,
    ariaLabel,
    countries,
    datasetAttr,
    buttonIdPrefix,
    onChange,
    containerClass = HOME_INLINE_CONTAINER_CLASS,
    getButtonClass = getHomeInlineButtonClass,
  } = options;
  let activeCode: TCode = options.selected;
  const buttons = countries.map((opt) => {
    const selected = opt.code === activeCode;
    return el(
      "button",
      {
        id: `${buttonIdPrefix}-${opt.code}`,
        className: getButtonClass(selected),
        attrs: { type: "button", "aria-pressed": String(selected) },
        dataset: { [datasetAttr]: opt.code },
        on: {
          click: () => {
            if (activeCode === opt.code) return;
            setSelected(opt.code);
            onChange(opt.code);
          },
        },
      },
      renderCountryLabel(opt),
    );
  });

  const setSelected = (code: TCode): void => {
    activeCode = code;
    countries.forEach((opt, i) => {
      const selected = opt.code === activeCode;
      const btn = buttons[i];
      if (!btn) return;
      btn.className = getButtonClass(selected);
      btn.setAttribute("aria-pressed", String(selected));
    });
  };

  const container = el(
    "div",
    {
      id,
      className: containerClass,
      attrs: { role: "group", "aria-label": ariaLabel },
      dataset: { countryPickerMode: "inline" },
    },
    ...buttons,
  );

  return {
    element: container,
    setSelected,
    getFocusTarget: () =>
      buttons[
        Math.max(
          0,
          countries.findIndex((o) => o.code === activeCode),
        )
      ] ?? null,
  };
}

export function createCompactCountryPickerShell<TCode extends string = GameCountry>(
  options: InlineCountryPickerOptions<TCode>,
): InlineCountryPickerView<TCode> {
  const { id, ariaLabel, countries, variant, datasetAttr, buttonIdPrefix, onChange } = options;
  let activeCode: TCode = options.selected;
  let openState = false;

  const fallbackId = `${id}-fallback`;
  const triggerLabelSlot = el("span", {
    className: "inline-flex items-center gap-1.5 min-w-0 truncate",
  });
  const triggerChevron = createInlineSvgIcon(
    "m6 9 6 6 6-6",
    "w-4 h-4 text-amber-300 shrink-0 transition-transform duration-150",
  );

  const setOpen = (nextOpen: boolean): void => {
    openState = nextOpen;
    fallback.element.hidden = !nextOpen;
    triggerBtn.setAttribute("aria-expanded", String(nextOpen));
    triggerChevron.classList.toggle("rotate-180", nextOpen);
  };

  const syncTrigger = (): void => {
    const activeOpt = countries.find((opt) => opt.code === activeCode) ?? countries[0];
    if (!activeOpt) return;
    triggerLabelSlot.replaceChildren(renderCountryLabel(activeOpt));
    triggerBtn.dataset[datasetAttr] = activeOpt.code;
    triggerBtn.setAttribute("aria-label", `${ariaLabel}: ${activeOpt.shortLabel}`);
  };

  const triggerBtn = el(
    "button",
    {
      id: `${buttonIdPrefix}-trigger`,
      className: HOME_COMPACT_TRIGGER_CLASS,
      attrs: {
        type: "button",
        "aria-haspopup": "listbox",
        "aria-expanded": "false",
        "aria-controls": fallbackId,
      },
      dataset: {
        [datasetAttr]: activeCode,
        countryPickerTrigger: "true",
      },
      on: {
        click: () => setOpen(!openState),
      },
    },
    triggerLabelSlot,
    triggerChevron,
  );

  const fallback = createInlineCountryPicker({
    ...options,
    id: fallbackId,
    containerClass: `${HOME_INLINE_CONTAINER_CLASS} absolute top-full start-0 z-50 mt-2`,
    onChange: (code) => {
      activeCode = code;
      syncTrigger();
      setOpen(false);
      onChange(code);
    },
  });
  fallback.element.hidden = true;
  syncTrigger();

  const wrapper = el(
    "div",
    {
      id,
      className: variant === "home" ? "relative inline-block max-w-full" : "relative w-full",
      dataset: { countryPickerMode: "compact", countryPickerShell: "true" },
    },
    triggerBtn,
    fallback.element,
  );

  return {
    element: wrapper,
    setSelected: (code: TCode) => {
      activeCode = code;
      fallback.setSelected(code);
      syncTrigger();
    },
    getFocusTarget: () => triggerBtn,
    isOpen: () => openState,
    dispose: () => {
      setOpen(false);
    },
  };
}
