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
}

export type CountryPickerVariant = "home" | "lobby" | "lobby-solo";

export interface InlineCountryPickerOptions<TCode extends string = GameCountry> {
  id: string;
  ariaLabel: string;
  countries: readonly CountryPickerOption<TCode>[];
  selected: TCode;
  variant: CountryPickerVariant;
  datasetAttr: "homeCountry" | "lobbyCountry";
  buttonIdPrefix: string;
  onChange: (code: TCode) => void;
  containerClass?: string;
  getButtonClass?: (active: boolean) => string;
}

export interface InlineCountryPickerView<TCode extends string = GameCountry> {
  element: HTMLElement;
  setSelected: (code: TCode) => void;
  getFocusTarget: () => HTMLButtonElement | null;
  dispose?: () => void;
}

export interface CountryPickerView<TCode extends string = GameCountry>
  extends InlineCountryPickerView<TCode> {
  isCompact: () => boolean;
  isOpen: () => boolean;
  open: () => void;
  close: (opts?: { restoreFocus?: boolean }) => void;
  dispose: () => void;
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
  const inlineButtons = new Map<TCode, HTMLButtonElement>();

  const setSelected = (code: TCode): void => {
    activeCode = code;
    for (const [optCode, btn] of inlineButtons) {
      const selected = optCode === activeCode;
      btn.className = getButtonClass(selected);
      btn.setAttribute("aria-pressed", String(selected));
    }
  };

  const container = el(
    "div",
    {
      id,
      className: containerClass,
      attrs: { role: "group", "aria-label": ariaLabel },
      dataset: { countryPickerMode: "inline" },
    },
    ...countries.map((opt) => {
      const selected = opt.code === activeCode;
      const btn = el(
        "button",
        {
          id: `${buttonIdPrefix}-${opt.code}`,
          className: getButtonClass(selected),
          attrs: {
            type: "button",
            "aria-pressed": String(selected),
          },
          dataset: { [datasetAttr]: opt.code },
          on: {
            click: () => {
              if (activeCode === opt.code) return;
              setSelected(opt.code);
              onChange(opt.code);
            },
          },
        },
        renderCountryLabel({ flag: opt.flag, shortLabel: opt.shortLabel }),
      );
      inlineButtons.set(opt.code, btn);
      return btn;
    }),
  );

  return {
    element: container,
    setSelected,
    getFocusTarget: () =>
      inlineButtons.get(activeCode) ?? inlineButtons.values().next().value ?? null,
  };
}
