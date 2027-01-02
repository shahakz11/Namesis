/**
 * Pure DOM builders for Name Explorer dataset loading/error banners and
 * autocomplete suggestion pills.
 */

import { RotateCcw, Search, Sparkles, X } from "lucide";
import { getCountryDescriptor } from "@/data/countryRegistry";
import type { NameDatabase } from "@/engine/database";
import { getLocale, t } from "@/i18n";
import { DEFAULT_COUNTRY_CODE, GAME_COUNTRIES, type GameCountry } from "@/types";
import { isolateCountryNameText } from "../bidi";
import { buttonLabelWithSrContext, decorativeSeparator, el, formatNumber, icon } from "../dom";
import type { OfflinePackReadinessByCountry } from "../shell/offlinePack";
import type { NameExplorerSuggestion } from "./nameExplorerSearch";

export function getCountryShortLabel(country: GameCountry): string {
  return getCountryDescriptor(country).ui.copy[getLocale()].short;
}

export function getSearchPlaceholder(country: GameCountry): string {
  return t(getCountryDescriptor(country).ui.explorerSearchPlaceholderKey);
}

export function buildNameExplorerSearchBar(options: {
  readonly initialValue: string;
  readonly placeholder: string;
  readonly onClear: () => void;
  readonly onSurprise: () => void;
}): {
  readonly searchRow: HTMLElement;
  readonly searchInputWrapper: HTMLElement;
  readonly searchInput: HTMLInputElement;
  readonly clearSearchBtn: HTMLButtonElement;
  readonly surpriseBtn: HTMLButtonElement;
} {
  const { initialValue, placeholder, onClear, onSurprise } = options;
  const searchInput = el("input", {
    id: "inp-name-explorer-search",
    className:
      "w-full min-h-[44px] ps-10 pe-12 py-2 rounded-xl bg-slate-950/85 border border-slate-700/80 text-slate-100 placeholder:text-slate-400 text-sm sm:text-base font-medium focus:outline-none focus:border-amber-400 focus:ring-1 focus:ring-amber-400 transition",
    attrs: {
      type: "text",
      inputmode: "search",
      enterkeyhint: "search",
      autocomplete: "off",
      autocapitalize: "off",
      spellcheck: "false",
      "aria-label": t("modals.explorer.searchLabel"),
      placeholder,
    },
  });
  if (initialValue) {
    searchInput.value = initialValue;
  }

  const clearSearchBtn = el(
    "button",
    {
      id: "btn-name-explorer-clear",
      className:
        "group absolute inset-y-0 end-1 my-auto min-h-[44px] min-w-[44px] rounded-lg inline-flex items-center justify-center text-slate-300 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 transition",
      attrs: {
        type: "button",
        "aria-label": t("modals.explorer.clearSearchAria"),
        hidden: searchInput.value.length === 0,
      },
      on: { click: onClear },
    },
    el(
      "span",
      {
        className:
          "w-6 h-6 rounded-full bg-slate-800/85 group-hover:bg-slate-700 flex items-center justify-center transition-colors",
        attrs: { "aria-hidden": "true" },
      },
      icon(X, "w-3.5 h-3.5"),
    ),
  );

  const surpriseBtn = el(
    "button",
    {
      id: "btn-name-explorer-surprise",
      className:
        "min-h-[44px] min-w-[44px] px-3.5 rounded-xl bg-slate-900/85 hover:bg-slate-800 border border-amber-400/35 hover:border-amber-400/60 text-slate-100 font-bold text-xs sm:text-sm inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 transition disabled:opacity-50 disabled:cursor-not-allowed",
      attrs: { type: "button" },
      on: { click: onSurprise },
    },
    icon(Sparkles, "w-4 h-4 text-amber-300 shrink-0"),
    buttonLabelWithSrContext(
      t("modals.explorer.surpriseBtn"),
      t("modals.explorer.surpriseSrSuffix"),
    ),
  );

  const searchInputWrapper = el(
    "div",
    { className: "relative flex-1 min-w-0" },
    el(
      "span",
      {
        className:
          "pointer-events-none absolute inset-y-0 start-3 flex items-center text-slate-400",
        attrs: { "aria-hidden": "true" },
      },
      icon(Search, "w-4 h-4"),
    ),
    searchInput,
    clearSearchBtn,
  );

  const searchRow = el(
    "div",
    { className: "flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5" },
    searchInputWrapper,
    surpriseBtn,
  );

  return { searchRow, searchInputWrapper, searchInput, clearSearchBtn, surpriseBtn };
}

export function buildDatasetLoadingBanner(): HTMLElement {
  return el(
    "div",
    {
      id: "name-explorer-loading",
      className:
        "rounded-2xl bg-slate-900/70 border border-slate-700/60 px-4 py-3 text-xs sm:text-sm font-medium text-slate-300",
      attrs: { role: "status", "aria-busy": "true" },
    },
    t("modals.explorer.loadingDataset"),
  );
}

export function buildDatasetErrorBanner(options: {
  readonly activeCountry: GameCountry;
  readonly readiness: OfflinePackReadinessByCountry;
  readonly onSwitchFallback: (country: GameCountry) => void;
  readonly onRetry: () => void;
}): HTMLElement {
  const { activeCountry, readiness, onSwitchFallback, onRetry } = options;
  const fallbackCountry: GameCountry | null = readiness[activeCountry]
    ? null
    : activeCountry !== DEFAULT_COUNTRY_CODE && readiness[DEFAULT_COUNTRY_CODE]
      ? DEFAULT_COUNTRY_CODE
      : (GAME_COUNTRIES.find((c) => c !== activeCountry && readiness[c]) ?? null);
  const fallbackLabel = fallbackCountry ? getCountryShortLabel(fallbackCountry) : null;
  const errorMessage =
    fallbackCountry && fallbackLabel
      ? t("modals.explorer.offlineDatasetError", {
          country: getCountryShortLabel(activeCountry),
          fallback: fallbackLabel,
        })
      : t("modals.explorer.datasetError");

  const switchFallbackBtn =
    fallbackCountry && fallbackLabel
      ? el("button", {
          id: "btn-name-explorer-offline-switch",
          className:
            "min-h-[44px] px-3.5 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 text-xs sm:text-sm font-black inline-flex items-center justify-center gap-1.5 shadow transition shrink-0",
          text: t("offPS", { fallback: fallbackLabel }),
          attrs: { type: "button" },
          dataset: { fallbackCountry },
          on: { click: () => onSwitchFallback(fallbackCountry) },
        })
      : null;

  const retryBtn = el(
    "button",
    {
      id: "btn-name-explorer-retry",
      className:
        "min-h-[44px] px-3.5 rounded-xl bg-slate-900/85 hover:bg-slate-800 border border-rose-300/40 text-slate-100 text-xs sm:text-sm font-bold inline-flex items-center gap-1.5 transition shrink-0",
      attrs: { type: "button" },
      on: { click: onRetry },
    },
    icon(RotateCcw, "w-4 h-4 shrink-0"),
    el("span", { text: t("modals.explorer.retryBtn") }),
  );

  return el(
    "div",
    {
      id: "name-explorer-error",
      className:
        "rounded-2xl bg-rose-500/10 border border-rose-400/35 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-start",
      attrs: { role: "alert" },
    },
    el("p", {
      className: "text-xs sm:text-sm font-medium text-rose-200 flex-1 min-w-[200px]",
      text: errorMessage,
    }),
    el(
      "div",
      { className: "flex flex-wrap items-center gap-2 shrink-0" },
      switchFallbackBtn,
      retryBtn,
    ),
  );
}

export function resolveCarriedQueryOnCountrySwitch(options: {
  readonly searchValue: string;
  readonly selectedName: string | null;
  readonly isAddingComparison: boolean;
  readonly isDefaultSelection: boolean;
}): string | null {
  const trimmedInput = options.searchValue.trim();
  if (options.isAddingComparison) {
    return options.selectedName ?? (trimmedInput || null);
  }
  if (trimmedInput.length > 0) return trimmedInput;
  if (!options.isDefaultSelection && options.selectedName) return options.selectedName;
  return null;
}

export function pickRandomExplorerName(
  keys: readonly string[],
  selectedName: string | null,
  randomFn: () => number,
): string | null {
  if (keys.length === 0) return null;
  const rawIndex = Math.floor(Math.max(0, Math.min(0.9999999, randomFn())) * keys.length);
  let picked = keys[rawIndex] ?? keys[0];
  if (picked === selectedName && keys.length > 1) {
    picked = keys[(rawIndex + 1) % keys.length] ?? picked;
  }
  return picked ?? null;
}

export function dedupeComparisonNames(names: readonly string[], maxCount: number): string[] {
  const deduped: string[] = [];
  for (const raw of names) {
    const trimmed = raw.trim();
    if (trimmed && !deduped.includes(trimmed) && deduped.length < maxCount) {
      deduped.push(trimmed);
    }
  }
  return deduped;
}

export function resolveInitialComparedNames(
  comparedNames: readonly string[] | undefined,
  initialName: string | undefined,
  maxCount: number,
): string[] {
  const fromCompared = comparedNames ? dedupeComparisonNames(comparedNames, maxCount) : [];
  if (fromCompared.length > 0) return fromCompared;
  const fallback = initialName?.trim();
  return fallback ? [fallback] : [];
}

export function resolveComparedNamesInDatabase(
  db: NameDatabase,
  names: readonly string[],
  maxCount: number,
): string[] {
  const resolved: string[] = [];
  for (const candidate of dedupeComparisonNames(names, maxCount)) {
    const lookupRes = db.lookup(candidate);
    if (lookupRes.found && lookupRes.canonical && !resolved.includes(lookupRes.canonical)) {
      resolved.push(lookupRes.canonical);
    }
  }
  return resolved;
}

export function createInitialOfflineReadiness(
  initial?: OfflinePackReadinessByCountry,
): OfflinePackReadinessByCountry {
  return initial
    ? { ...initial }
    : (Object.fromEntries(
        GAME_COUNTRIES.map((code) => [code, false]),
      ) as OfflinePackReadinessByCountry);
}

export function buildNameExplorerChrome(options: {
  readonly countryPickerElement: HTMLElement;
  readonly searchRow: HTMLElement;
}): {
  readonly suggestionsContainer: HTMLElement;
  readonly statusSlot: HTMLElement;
  readonly singleCompareBarSlot: HTMLElement;
  readonly insightsSlot: HTMLElement;
  readonly countryBar: HTMLElement;
  readonly body: HTMLElement;
  readonly titleIcon: HTMLElement;
} {
  const suggestionsContainer = el("div", {
    id: "name-explorer-suggestions",
    className: "flex flex-wrap items-center gap-2",
    attrs: {
      role: "group",
      "aria-label": t("modals.explorer.suggestionsAria"),
    },
  });
  const statusSlot = el("div", { id: "name-explorer-status", className: "min-w-0" });
  const singleCompareBarSlot = el("div", { className: "min-w-0 mb-3" });
  const insightsSlot = el("div", { id: "name-explorer-insights-slot", className: "min-w-0" });
  const countryBar = el(
    "div",
    { className: "shrink-0 pt-3 pb-1 flex flex-wrap items-center gap-3 relative z-20" },
    options.countryPickerElement,
    el("p", {
      className: "text-xs text-slate-400/90 font-medium",
      text: t("modals.explorer.queryPersistHint"),
    }),
  );
  const body = el(
    "div",
    { className: "space-y-4 text-start" },
    options.searchRow,
    suggestionsContainer,
    statusSlot,
    insightsSlot,
  );
  const titleIcon = el(
    "span",
    {
      className:
        "w-9 h-9 rounded-xl bg-amber-500/15 border border-amber-400/40 text-amber-300 flex items-center justify-center shrink-0",
    },
    icon(Search, "w-5 h-5"),
  );
  return {
    suggestionsContainer,
    statusSlot,
    singleCompareBarSlot,
    insightsSlot,
    countryBar,
    body,
    titleIcon,
  };
}

export function restoreCompareRemoveFocus(
  insightsSlot: HTMLElement,
  removedIndex: number,
  fallback: HTMLElement,
): void {
  const removeButtons = Array.from(
    insightsSlot.querySelectorAll<HTMLButtonElement>("[data-compare-remove]"),
  );
  const nextTarget =
    removeButtons[Math.min(removedIndex, removeButtons.length - 1)] ??
    insightsSlot.querySelector<HTMLButtonElement>("#btn-name-explorer-compare-add") ??
    fallback;
  nextTarget.focus();
}

export function buildSuggestionPills(options: {
  readonly suggestions: readonly NameExplorerSuggestion[];
  readonly activeCountry: GameCountry;
  readonly comparedNames: readonly string[];
  readonly onSelect: (name: string) => void;
}): HTMLButtonElement[] {
  const { suggestions, activeCountry, comparedNames, onSelect } = options;
  return suggestions.map((item) => {
    const isActive = comparedNames.includes(item.name);
    return el(
      "button",
      {
        className: isActive
          ? "min-h-[44px] px-3.5 rounded-full bg-amber-400/20 border border-amber-400/60 text-amber-200 font-bold text-xs sm:text-sm inline-flex items-center gap-1.5 transition"
          : "min-h-[44px] px-3.5 rounded-full bg-slate-900/80 hover:bg-slate-800 border border-slate-700/80 text-slate-200 hover:text-white font-semibold text-xs sm:text-sm inline-flex items-center gap-1.5 transition",
        attrs: {
          type: "button",
          "aria-pressed": String(isActive),
        },
        dataset: {
          explorerSuggestion: item.name,
          explorerCount: String(item.count),
        },
        on: {
          click: () => onSelect(item.name),
        },
      },
      isolateCountryNameText(item.name, activeCountry),
      decorativeSeparator("·"),
      el("bdi", {
        className: "tabular-nums text-slate-300 font-medium",
        attrs: { dir: "ltr" },
        text: formatNumber(item.count),
      }),
    );
  });
}
