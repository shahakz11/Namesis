/**
 * Accessible radio pill group built on native `<fieldset>`, `<legend>`,
 * `<label>`, and `<input type="radio">` semantics (WCAG 2.2 SC 1.3.1 & 4.1.2).
 */

import type { IconNode } from "lucide";
import { el, icon } from "../dom";

interface RadioPillOption<T extends string | number> {
  value: T;
  label: string;
  iconNode?: IconNode;
}

interface RadioPillGroupOptions<T extends string | number> {
  legend: string;
  name: string;
  options: readonly RadioPillOption<T>[];
  value: T;
  compact?: boolean;
  columns?: 2 | 3 | 4;
  onChange: (value: T) => void;
}

export interface RadioPillGroupView<T extends string | number> {
  element: HTMLFieldSetElement;
  setValue: (value: T) => void;
  inputs: ReadonlyMap<T, HTMLInputElement>;
}

const COMPACT_GRID_CLASSES: Record<2 | 3 | 4, string> = {
  2: "grid grid-cols-2 gap-1 bg-slate-950/75 p-1 rounded-2xl border border-white/10",
  3: "grid grid-cols-3 gap-1 bg-slate-950/75 p-1 rounded-2xl border border-white/10",
  4: "grid grid-cols-4 gap-1 bg-slate-950/75 p-1 rounded-2xl border border-white/10",
};
const DEFAULT_GRID_CLASSES: Record<2 | 3 | 4, string> = {
  2: "grid grid-cols-2 gap-2",
  3: "grid grid-cols-3 gap-2",
  4: "grid grid-cols-4 gap-2",
};

const COMPACT_PILL_CLASS =
  "flex items-center justify-center gap-1 text-center w-full min-h-[44px] px-1.5 sm:px-2 rounded-xl font-semibold text-xs sm:text-sm text-slate-300 hover:text-white hover:bg-white/5 peer-checked:font-bold peer-checked:bg-amber-400 peer-checked:text-slate-950 peer-checked:shadow-sm peer-checked:hover:bg-amber-400 peer-checked:hover:text-slate-950 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-amber-400 transition select-none";

const DEFAULT_PILL_CLASS =
  "flex items-center justify-center gap-1 text-center w-full min-h-[44px] px-2 sm:px-3 rounded-xl font-bold text-xs sm:text-sm bg-slate-900/75 hover:bg-slate-800 text-slate-200 border border-slate-700/80 peer-checked:bg-amber-400 peer-checked:text-slate-950 peer-checked:border-amber-300 peer-checked:shadow peer-checked:hover:bg-amber-400 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-amber-400 transition select-none";

/**
 * Renders a native `<fieldset>` + `<legend>` radio group styled as segmented pills
 * while preserving full keyboard (Tab + Arrow keys) and screen-reader semantics.
 */
export function createRadioPillGroup<T extends string | number>(
  options: RadioPillGroupOptions<T>,
): RadioPillGroupView<T> {
  const { legend, name, options: items, value, compact = false, columns = 3, onChange } = options;
  const inputs = new Map<T, HTMLInputElement>();
  const pillClass = compact ? COMPACT_PILL_CLASS : DEFAULT_PILL_CLASS;

  const grid = el("div", {
    className: compact ? COMPACT_GRID_CLASSES[columns] : DEFAULT_GRID_CLASSES[columns],
  });

  for (const item of items) {
    const isChecked = item.value === value;
    const input = el("input", {
      className: "sr-only peer",
      attrs: {
        type: "radio",
        name,
        value: String(item.value),
        checked: isChecked,
      },
      on: {
        change: () => {
          if (input.checked) {
            onChange(item.value);
          }
        },
      },
    });
    input.checked = isChecked;
    inputs.set(item.value, input);

    const pillLabel = el(
      "label",
      { className: "relative block cursor-pointer" },
      input,
      item.iconNode
        ? el(
            "span",
            { className: pillClass },
            icon(item.iconNode, "w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0"),
            el("span", { text: item.label }),
          )
        : el("span", { className: pillClass, text: item.label }),
    );
    grid.appendChild(pillLabel);
  }

  const fieldset = el(
    "fieldset",
    { className: "border-0 p-0 min-w-0" },
    el("legend", {
      className: "p-0 mb-1.5 text-xs font-bold text-slate-300",
      text: legend,
    }),
    grid,
  );

  const setValue = (nextValue: T): void => {
    for (const [optVal, input] of inputs) {
      const shouldBeChecked = optVal === nextValue;
      if (input.checked !== shouldBeChecked) {
        input.checked = shouldBeChecked;
      }
    }
  };

  return {
    element: fieldset,
    setValue,
    inputs,
  };
}
