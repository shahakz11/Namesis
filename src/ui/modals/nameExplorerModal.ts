/**
 * Standalone lazy-loaded Name Explorer modal.
 *
 * Provides instant prefix and normalized search over the Israeli CBS and US SSA
 * `NameDatabase` datasets, a country toggle, a "Surprise me" random discovery
 * trigger, up to 8 clickable autocomplete suggestions with population counts,
 * and an embedded `createNameInsightsCard` with trivia sharing enabled.
 */

import { RotateCcw, Search, Sparkles } from "lucide";
import { getCountryDescriptor } from "@/data/countryRegistry";
import type { NameInsights } from "@/data/nameInsights";
import {
  getLoadedNameDatabase,
  loadNameDatabaseForCountry,
  type NameDatabase,
} from "@/engine/database";
import { foldLatinForMatching, getCountryNormalizer, unifyFinalLetters } from "@/engine/normalize";
import { getLocale, t } from "@/i18n";
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/diagnostics";
import {
  DEFAULT_COUNTRY_CODE,
  GAME_COUNTRIES,
  type GameCountry,
  resolveGameCountry,
} from "@/types";
import { announcePolite } from "../announcer";
import { isolateCountryNameText, syncCountryInputAttributes } from "../bidi";
import { createCountryPicker } from "../components/countryPicker";
import {
  createNameInsightsCard,
  type NameInsightsCardHandle,
} from "../components/nameInsights/nameInsightsCard";
import {
  buttonLabelWithSrContext,
  decorativeSeparator,
  el,
  formatNumber,
  icon,
  replaceChildrenPreservingFocus,
  setDisabledPreservingFocus,
  transferFocusIfContained,
} from "../dom";
import type { ModalHandle } from "../exitConfirmDialog";
import type { OfflinePackReadinessByCountry } from "../shell/offlinePack";
import { createAccessibleDialog } from "./dialog";

const MAX_NAME_EXPLORER_SUGGESTIONS = 8;
const ZERO_MATCH_ANNOUNCE_DEBOUNCE_MS = 300;

interface NameExplorerSuggestion {
  readonly name: string;
  readonly count: number;
}

interface NameExplorerModalOptions {
  country?: GameCountry;
  initialName?: string;
  shareUrl?: string;
  isOffline?: boolean;
  offlinePackReadiness?: OfflinePackReadinessByCountry;
  onDatasetLoaded?: (country: GameCountry) => void;
  onNotify?: (message: string) => void;
  onStateChange?: (state: { country: GameCountry; selectedName: string | null }) => void;
  onClose?: (info: { programmatic: boolean }) => void;
  /** Optional DB loader override for tests. */
  loadDatabase?: (country: GameCountry) => Promise<NameDatabase>;
  /** Optional insights loader override for tests. */
  insightsLoader?: (rawName: string, country: GameCountry) => Promise<NameInsights | null>;
  /** Optional PRNG override for deterministic "Surprise me" tests. */
  random?: () => number;
}

export interface NameExplorerModalHandle extends ModalHandle {
  setOfflineStatus: (status: {
    offline?: boolean;
    readiness?: OfflinePackReadinessByCountry;
  }) => void;
}

const featuredSuggestionsCache = new WeakMap<NameDatabase, readonly NameExplorerSuggestion[]>();
const foldedPrefixKeysCache = new WeakMap<NameDatabase, readonly string[]>();

function foldPrefixKey(input: string): string {
  return foldLatinForMatching(input).replace(/[\s-]+/g, " ");
}

function getFoldedPrefixKeys(db: NameDatabase, keys: readonly string[]): readonly string[] {
  const cached = foldedPrefixKeysCache.get(db);
  if (cached && cached.length === keys.length) {
    return cached;
  }
  const folded = keys.map((key) => foldPrefixKey(key));
  foldedPrefixKeysCache.set(db, folded);
  return folded;
}

function getTopSuggestionsForDatabase(
  db: NameDatabase,
  limit: number,
): readonly NameExplorerSuggestion[] {
  const cached = featuredSuggestionsCache.get(db);
  if (cached && cached.length >= limit) {
    return cached.slice(0, limit);
  }

  const keys = db.getAllKeys();
  const counts = db.getAllCounts?.();
  const top: NameExplorerSuggestion[] = [];

  for (let i = 0; i < keys.length; i += 1) {
    const name = keys[i];
    if (!name) continue;
    const count = counts ? (counts[i] ?? 0) : (db.getCountForKey(name) ?? 0);
    if (count <= 0) continue;

    if (top.length < limit) {
      top.push({ name, count });
      if (top.length === limit) {
        top.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
      }
      continue;
    }

    const last = top[top.length - 1];
    if (last && count > last.count) {
      top[top.length - 1] = { name, count };
      top.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    }
  }

  top.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  if (limit >= MAX_NAME_EXPLORER_SUGGESTIONS) {
    featuredSuggestionsCache.set(db, top);
  }
  return top;
}

/**
 * Searches a `NameDatabase` using exact/normalized lookup plus prefix matching,
 * returning up to `limit` suggestions ranked by exact match first and population
 * count descending.
 */
export function searchNameDatabaseSuggestions(
  db: NameDatabase,
  rawQuery: string,
  limit: number = MAX_NAME_EXPLORER_SUGGESTIONS,
): NameExplorerSuggestion[] {
  if (limit <= 0) return [];
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    return [...getTopSuggestionsForDatabase(db, limit)];
  }

  const results: NameExplorerSuggestion[] = [];
  const seen = new Set<string>();

  const exactLookup = db.lookup(trimmed);
  if (exactLookup.found && exactLookup.count > 0 && exactLookup.canonical) {
    results.push({ name: exactLookup.canonical, count: exactLookup.count });
    seen.add(exactLookup.canonical);
  }

  const normalizer = getCountryNormalizer(db.country);
  const normalized = normalizer.normalize(trimmed);
  const queryBase = normalized || trimmed;
  const fuzzyStrategy = getCountryDescriptor(db.country).database.fuzzyStrategy;
  const useHebrewFuzzy = fuzzyStrategy === "hebrew_final_letters";
  const useDedupeKeyFuzzy = fuzzyStrategy === "dedupe_key";
  const lowerPrefix = useHebrewFuzzy || useDedupeKeyFuzzy ? "" : queryBase.toLowerCase();
  const hebrewFuzzyPrefix = useHebrewFuzzy ? unifyFinalLetters(queryBase) : "";
  const dedupeFuzzyPrefix = useDedupeKeyFuzzy ? foldPrefixKey(queryBase) : "";

  const keys = db.getAllKeys();
  const counts = db.getAllCounts?.();
  const foldedKeys = useDedupeKeyFuzzy ? getFoldedPrefixKeys(db, keys) : null;
  const prefixMatches: NameExplorerSuggestion[] = [];

  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (!key || seen.has(key)) continue;

    let matches = false;
    if (useHebrewFuzzy) {
      matches =
        (queryBase.length > 0 && key.startsWith(queryBase)) ||
        (hebrewFuzzyPrefix.length > 0 && unifyFinalLetters(key).startsWith(hebrewFuzzyPrefix));
    } else if (useDedupeKeyFuzzy) {
      const foldedKey = foldedKeys?.[i] ?? "";
      matches = dedupeFuzzyPrefix.length > 0 && foldedKey.startsWith(dedupeFuzzyPrefix);
    } else {
      matches = lowerPrefix.length > 0 && key.toLowerCase().startsWith(lowerPrefix);
    }
    if (!matches) continue;

    const count = counts ? (counts[i] ?? 0) : (db.getCountForKey(key) ?? 0);
    if (count <= 0) continue;
    prefixMatches.push({ name: key, count });
  }

  prefixMatches.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  const remaining = Math.max(0, limit - results.length);
  for (let i = 0; i < Math.min(remaining, prefixMatches.length); i += 1) {
    const match = prefixMatches[i];
    if (match) {
      results.push(match);
    }
  }

  return results;
}

function getCountryShortLabel(country: GameCountry): string {
  return getCountryDescriptor(country).ui.copy[getLocale()].short;
}

function getSearchPlaceholder(country: GameCountry): string {
  return t(getCountryDescriptor(country).ui.explorerSearchPlaceholderKey);
}

/**
 * Opens the accessible Name Explorer modal with country switching, instant
 * autocomplete search, "Surprise me" random discovery, and an embedded
 * `createNameInsightsCard`.
 */
export function openNameExplorerModal(
  container: HTMLElement,
  options: NameExplorerModalOptions = {},
): NameExplorerModalHandle {
  const loadDatabase = options.loadDatabase ?? loadNameDatabaseForCountry;
  const randomFn = options.random ?? Math.random;

  let activeCountry: GameCountry = resolveGameCountry(options.country ?? DEFAULT_COUNTRY_CODE);
  let activeDb: NameDatabase | null = options.loadDatabase
    ? null
    : getLoadedNameDatabase(activeCountry);
  let selectedName: string | null = options.initialName?.trim() || null;
  let isOffline = Boolean(options.isOffline);
  let offlineReadiness: OfflinePackReadinessByCountry = options.offlinePackReadiness
    ? { ...options.offlinePackReadiness }
    : (Object.fromEntries(
        GAME_COUNTRIES.map((code) => [code, false]),
      ) as OfflinePackReadinessByCountry);
  let isDatasetErrorVisible = false;
  let loadGeneration = 0;
  let disposed = false;
  let programmaticClose = false;
  let activeInsightsCard: NameInsightsCardHandle | null = null;
  let hasAnnouncedZeroMatches = false;
  let zeroMatchAnnounceTimer: ReturnType<typeof setTimeout> | null = null;

  const clearZeroMatchAnnouncementTimer = (): void => {
    if (zeroMatchAnnounceTimer !== null) {
      clearTimeout(zeroMatchAnnounceTimer);
      zeroMatchAnnounceTimer = null;
    }
  };

  const resetZeroMatchState = (): void => {
    clearZeroMatchAnnouncementTimer();
    hasAnnouncedZeroMatches = false;
  };

  const disposeInsightsCard = (): void => {
    if (activeInsightsCard) {
      activeInsightsCard.dispose();
      activeInsightsCard = null;
    }
  };

  const notifyStateChange = (): void => {
    options.onStateChange?.({ country: activeCountry, selectedName });
  };

  const getEffectiveReadiness = (): OfflinePackReadinessByCountry => {
    if (options.loadDatabase) return offlineReadiness;
    const merged = { ...offlineReadiness };
    for (const code of GAME_COUNTRIES) {
      if (!merged[code] && getLoadedNameDatabase(code)) {
        merged[code] = true;
      }
    }
    return merged;
  };

  const switchToCountry = (code: GameCountry): void => {
    if (activeCountry === code) return;
    activeCountry = code;
    selectedName = null;
    searchInput.value = "";
    resetZeroMatchState();
    syncCountryUi();
    void loadActiveCountryDataset();
  };

  const countryPicker = createCountryPicker({
    id: "name-explorer-country-toggle",
    ariaLabel: t("modals.explorer.countryGroupAria"),
    countries: GAME_COUNTRIES.map((code) => ({
      code,
      flag: getCountryDescriptor(code).ui.flag,
      shortLabel: getCountryShortLabel(code),
    })),
    selected: activeCountry,
    variant: "home",
    datasetAttr: "explorerCountry",
    buttonIdPrefix: "btn-name-explorer-country",
    enableSearch: true,
    isOffline,
    offlineReadiness: getEffectiveReadiness(),
    onChange: switchToCountry,
  });

  const searchInput = el("input", {
    id: "inp-name-explorer-search",
    className:
      "w-full min-h-[44px] ps-10 pe-3.5 py-2 rounded-xl bg-slate-950/85 border border-slate-700/80 text-slate-100 placeholder:text-slate-400 text-sm sm:text-base font-medium focus:outline-none focus:border-amber-400 focus:ring-1 focus:ring-amber-400 transition",
    attrs: {
      type: "search",
      autocomplete: "off",
      autocapitalize: "off",
      spellcheck: "false",
      "aria-label": t("modals.explorer.searchLabel"),
      placeholder: getSearchPlaceholder(activeCountry),
    },
  });
  if (selectedName) {
    searchInput.value = selectedName;
  }

  const surpriseBtn = el(
    "button",
    {
      id: "btn-name-explorer-surprise",
      className:
        "min-h-[44px] min-w-[44px] px-3.5 rounded-xl bg-slate-900/85 hover:bg-slate-800 border border-amber-400/35 hover:border-amber-400/60 text-slate-100 font-bold text-xs sm:text-sm inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 transition disabled:opacity-50 disabled:cursor-not-allowed",
      attrs: {
        type: "button",
      },
      on: {
        click: () => {
          handleSurpriseMe();
        },
      },
    },
    icon(Sparkles, "w-4 h-4 text-amber-300 shrink-0"),
    buttonLabelWithSrContext(
      t("modals.explorer.surpriseBtn"),
      t("modals.explorer.surpriseSrSuffix"),
    ),
  );

  const searchRow = el(
    "div",
    { className: "flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5" },
    el(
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
    ),
    surpriseBtn,
  );

  const suggestionsContainer = el("div", {
    id: "name-explorer-suggestions",
    className: "flex flex-wrap items-center gap-2",
    attrs: {
      role: "group",
      "aria-label": t("modals.explorer.suggestionsAria"),
    },
  });

  const statusSlot = el("div", {
    id: "name-explorer-status",
    className: "min-w-0",
  });

  const insightsSlot = el("div", {
    id: "name-explorer-insights-slot",
    className: "min-w-0",
  });

  const mountInsightsForName = (name: string, announce = false): void => {
    const trimmed = name.trim();
    if (!trimmed) {
      disposeInsightsCard();
      insightsSlot.replaceChildren();
      selectedName = null;
      notifyStateChange();
      return;
    }

    selectedName = trimmed;
    notifyStateChange();
    disposeInsightsCard();

    const customLoader = options.insightsLoader;
    const cardCountry = activeCountry;
    activeInsightsCard = createNameInsightsCard({
      id: "name-explorer-insights-card",
      candidates: [{ name: trimmed, playerNames: [] }],
      country: cardCountry,
      loader: customLoader ? (rawName) => customLoader(rawName, cardCountry) : undefined,
      allowShare: true,
      shareUrl: options.shareUrl,
      onNotify: options.onNotify,
      showEmptyStateForSingleCandidate: true,
    });
    insightsSlot.replaceChildren(activeInsightsCard.element);
    if (announce) {
      announcePolite(t("modals.explorer.selectedAnnouncement", { name: trimmed }));
    }
  };

  const renderSuggestions = (query: string): void => {
    const suggestionFocusOptions = {
      itemSelector: "[data-explorer-suggestion]",
      fallbacks: [searchInput],
    };

    if (!activeDb) {
      resetZeroMatchState();
      replaceChildrenPreservingFocus(suggestionsContainer, [], suggestionFocusOptions);
      return;
    }

    const suggestions = searchNameDatabaseSuggestions(
      activeDb,
      query,
      MAX_NAME_EXPLORER_SUGGESTIONS,
    );

    if (suggestions.length === 0) {
      replaceChildrenPreservingFocus(
        suggestionsContainer,
        [
          el("p", {
            id: "name-explorer-no-matches",
            className: "text-xs font-medium text-slate-300 py-1",
            text: t("modals.explorer.noMatches"),
          }),
        ],
        suggestionFocusOptions,
      );
      if (query.trim().length === 0) {
        resetZeroMatchState();
      } else if (!hasAnnouncedZeroMatches) {
        clearZeroMatchAnnouncementTimer();
        zeroMatchAnnounceTimer = setTimeout(() => {
          zeroMatchAnnounceTimer = null;
          if (disposed || !activeDb) return;
          hasAnnouncedZeroMatches = true;
          announcePolite(t("modals.explorer.noMatches"));
        }, ZERO_MATCH_ANNOUNCE_DEBOUNCE_MS);
      }
      return;
    }

    resetZeroMatchState();

    const pills = suggestions.map((item) => {
      const isActive = selectedName !== null && item.name === selectedName;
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
            click: () => {
              searchInput.value = item.name;
              syncCountryInputAttributes(searchInput, activeCountry, getLocale());
              mountInsightsForName(item.name, true);
              renderSuggestions(searchInput.value);
            },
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

    replaceChildrenPreservingFocus(suggestionsContainer, pills, suggestionFocusOptions);
  };

  const handleSurpriseMe = (): void => {
    if (!activeDb) return;
    const keys = activeDb.getAllKeys();
    if (keys.length === 0) return;

    const rawIndex = Math.floor(Math.max(0, Math.min(0.9999999, randomFn())) * keys.length);
    let picked = keys[rawIndex] ?? keys[0];
    if (picked === selectedName && keys.length > 1) {
      picked = keys[(rawIndex + 1) % keys.length] ?? picked;
    }
    if (!picked) return;

    searchInput.value = picked;
    syncCountryInputAttributes(searchInput, activeCountry, getLocale());
    mountInsightsForName(picked, true);
    renderSuggestions(searchInput.value);
  };

  const syncCountryUi = (): void => {
    countryPicker.setSelected(activeCountry);
    searchInput.setAttribute("placeholder", getSearchPlaceholder(activeCountry));
    syncCountryInputAttributes(searchInput, activeCountry, getLocale());
  };

  const renderDatasetLoading = (): void => {
    isDatasetErrorVisible = false;
    setDisabledPreservingFocus(surpriseBtn, true, searchInput);
    transferFocusIfContained(statusSlot, searchInput);
    statusSlot.replaceChildren(
      el(
        "div",
        {
          id: "name-explorer-loading",
          className:
            "rounded-2xl bg-slate-900/70 border border-slate-700/60 px-4 py-3 text-xs sm:text-sm font-medium text-slate-300",
          attrs: { role: "status", "aria-busy": "true" },
        },
        t("modals.explorer.loadingDataset"),
      ),
    );
  };

  const renderDatasetError = (): void => {
    isDatasetErrorVisible = true;
    setDisabledPreservingFocus(surpriseBtn, true, searchInput);
    transferFocusIfContained(statusSlot, searchInput);
    const readiness = getEffectiveReadiness();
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
            on: { click: () => switchToCountry(fallbackCountry) },
          })
        : null;
    const retryBtn = el(
      "button",
      {
        id: "btn-name-explorer-retry",
        className:
          "min-h-[44px] px-3.5 rounded-xl bg-slate-900/85 hover:bg-slate-800 border border-rose-300/40 text-slate-100 text-xs sm:text-sm font-bold inline-flex items-center gap-1.5 transition shrink-0",
        attrs: { type: "button" },
        on: { click: () => void loadActiveCountryDataset() },
      },
      icon(RotateCcw, "w-4 h-4 shrink-0"),
      el("span", { text: t("modals.explorer.retryBtn") }),
    );
    statusSlot.replaceChildren(
      el(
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
      ),
    );
  };

  const applyLoadedDatabase = (db: NameDatabase, initialQueryName: string | null): void => {
    isDatasetErrorVisible = false;
    activeDb = db;
    setDisabledPreservingFocus(surpriseBtn, db.getAllKeys().length === 0, searchInput);
    transferFocusIfContained(statusSlot, searchInput);
    statusSlot.replaceChildren();

    if (initialQueryName) {
      const lookupRes = db.lookup(initialQueryName);
      const resolvedName =
        lookupRes.found && lookupRes.canonical ? lookupRes.canonical : initialQueryName;
      searchInput.value = resolvedName;
      syncCountryInputAttributes(searchInput, activeCountry, getLocale());
      mountInsightsForName(resolvedName);
      renderSuggestions(searchInput.value);
      return;
    }

    const featured = getTopSuggestionsForDatabase(db, MAX_NAME_EXPLORER_SUGGESTIONS);
    const defaultName = featured[0]?.name ?? db.getAllKeys()[0] ?? null;
    if (defaultName) {
      mountInsightsForName(defaultName);
    } else {
      disposeInsightsCard();
      insightsSlot.replaceChildren();
      selectedName = null;
      notifyStateChange();
    }
    renderSuggestions(searchInput.value);
  };

  const loadActiveCountryDataset = async (
    initialQueryName: string | null = null,
  ): Promise<void> => {
    const targetCountry = activeCountry;
    const gen = ++loadGeneration;

    const syncDb = options.loadDatabase ? null : getLoadedNameDatabase(targetCountry);
    if (syncDb) {
      applyLoadedDatabase(syncDb, initialQueryName);
      return;
    }

    activeDb = null;
    resetZeroMatchState();
    replaceChildrenPreservingFocus(suggestionsContainer, [], {
      itemSelector: "[data-explorer-suggestion]",
      fallbacks: [searchInput],
    });
    if (!initialQueryName) {
      disposeInsightsCard();
      insightsSlot.replaceChildren();
    } else {
      mountInsightsForName(initialQueryName);
    }
    renderDatasetLoading();

    try {
      const db = await loadDatabase(targetCountry);
      if (disposed || gen !== loadGeneration || targetCountry !== activeCountry) return;
      offlineReadiness = { ...offlineReadiness, [targetCountry]: true };
      countryPicker.setOfflineStatus({ offline: isOffline, readiness: getEffectiveReadiness() });
      options.onDatasetLoaded?.(targetCountry);
      applyLoadedDatabase(db, initialQueryName);
    } catch (err) {
      reportDiagnostic("ui.name_explorer", err, {
        failureStage: "load_dataset",
        errorKind: classifyErrorKind(err),
      });
      if (disposed || gen !== loadGeneration || targetCountry !== activeCountry) return;
      renderDatasetError();
    }
  };

  searchInput.addEventListener("input", () => {
    syncCountryInputAttributes(searchInput, activeCountry, getLocale());
    renderSuggestions(searchInput.value);
  });

  searchInput.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter") return;
    ev.preventDefault();
    const raw = searchInput.value.trim();
    if (!raw) return;
    if (activeDb) {
      const suggestions = searchNameDatabaseSuggestions(
        activeDb,
        raw,
        MAX_NAME_EXPLORER_SUGGESTIONS,
      );
      const topSuggestion = suggestions[0];
      const nextName = topSuggestion ? topSuggestion.name : raw;
      searchInput.value = nextName;
      syncCountryInputAttributes(searchInput, activeCountry, getLocale());
      mountInsightsForName(nextName, true);
      renderSuggestions(searchInput.value);
    } else {
      mountInsightsForName(raw, true);
    }
  });

  syncCountryUi();

  const countryBar = el(
    "div",
    {
      className:
        "shrink-0 pt-3 pb-1 flex flex-wrap items-center justify-between gap-2 relative z-20",
    },
    countryPicker.element,
  );

  const body = el(
    "div",
    { className: "space-y-4 text-start" },
    searchRow,
    suggestionsContainer,
    statusSlot,
    insightsSlot,
  );

  const onDialogCancelCapture = (ev: Event): void => {
    if (!countryPicker.isOpen()) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    countryPicker.close({ restoreFocus: true });
  };

  let handle: ModalHandle | null = null;

  const cleanupExplorer = (): void => {
    disposed = true;
    loadGeneration += 1;
    clearZeroMatchAnnouncementTimer();
    handle?.element.removeEventListener("cancel", onDialogCancelCapture, true);
    countryPicker.dispose();
    disposeInsightsCard();
  };

  handle = createAccessibleDialog(container, {
    id: "name-explorer-modal",
    titleId: "name-explorer-modal-title",
    titleText: t("modals.explorer.title"),
    titleIcon: el(
      "span",
      {
        className:
          "w-9 h-9 rounded-xl bg-amber-500/15 border border-amber-400/40 text-amber-300 flex items-center justify-center shrink-0",
      },
      icon(Search, "w-5 h-5"),
    ),
    pinnedControls: [countryBar],
    body,
    closeLabel: t("modals.explorer.closeAria"),
    maxWidthClass: "max-w-[640px]",
    initialFocus: searchInput,
    onClose: () => {
      cleanupExplorer();
      options.onClose?.({ programmatic: programmaticClose });
    },
  });

  handle.element.addEventListener("cancel", onDialogCancelCapture, true);

  void loadActiveCountryDataset(selectedName);

  return {
    element: handle.element,
    setOfflineStatus: (status) => {
      if (disposed) return;
      if (status.offline !== undefined) isOffline = status.offline;
      if (status.readiness !== undefined) offlineReadiness = { ...status.readiness };
      countryPicker.setOfflineStatus({ offline: isOffline, readiness: getEffectiveReadiness() });
      if (isDatasetErrorVisible) renderDatasetError();
    },
    close: () => {
      programmaticClose = true;
      cleanupExplorer();
      handle?.close();
    },
  };
}
