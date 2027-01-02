/**
 * Standalone lazy-loaded Name Explorer modal.
 *
 * Provides instant prefix and normalized search over the Israeli CBS and US SSA
 * `NameDatabase` datasets, a country toggle, a "Surprise me" random discovery
 * trigger, up to 8 clickable autocomplete suggestions with population counts,
 * and an embedded `createNameInsightsCard` with trivia sharing enabled.
 */

import { getCountryDescriptor } from "@/data/countryRegistry";
import type { NameInsights } from "@/data/nameInsights";
import {
  getLoadedNameDatabase,
  loadNameDatabaseForCountry,
  type NameDatabase,
} from "@/engine/database";
import { getLocale, t } from "@/i18n";
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/diagnostics";
import {
  DEFAULT_COUNTRY_CODE,
  GAME_COUNTRIES,
  type GameCountry,
  resolveGameCountry,
} from "@/types";
import { announcePolite } from "../announcer";
import { syncCountryInputAttributes } from "../bidi";
import { createCountryPicker } from "../components/countryPicker";
import {
  buildComparisonChipBar,
  createNameComparisonCard,
  MAX_COMPARISON_NAMES,
  type NameComparisonCardHandle,
} from "../components/nameInsights/comparisonCard";
import {
  createNameInsightsCard,
  type NameInsightsCardHandle,
} from "../components/nameInsights/nameInsightsCard";
import { el, setDisabledPreservingFocus, transferFocusIfContained } from "../dom";
import { replaceChildrenPreservingFocus } from "../domFocus";
import type { ModalHandle } from "../exitConfirmDialog";
import type { OfflinePackReadinessByCountry } from "../shell/offlinePack";
import { createAccessibleDialog } from "./dialog";
import { createNameExplorerEmptyStateCard } from "./nameExplorerEmptyState";
import {
  getTopSuggestionsForDatabase,
  MAX_NAME_EXPLORER_SUGGESTIONS,
  type NameExplorerSuggestion,
  scheduleNameExplorerIndexWarmup,
  searchNameDatabaseSuggestions,
} from "./nameExplorerSearch";
import {
  buildDatasetErrorBanner,
  buildDatasetLoadingBanner,
  buildNameExplorerChrome,
  buildNameExplorerSearchBar,
  buildSuggestionPills,
  createInitialOfflineReadiness,
  dedupeComparisonNames,
  getCountryShortLabel,
  getSearchPlaceholder,
  pickRandomExplorerName,
  resolveCarriedQueryOnCountrySwitch,
  resolveComparedNamesInDatabase,
  resolveInitialComparedNames,
  restoreCompareRemoveFocus,
} from "./nameExplorerStatus";

export { searchNameDatabaseSuggestions };

const ZERO_MATCH_ANNOUNCE_DEBOUNCE_MS = 300;

interface NameExplorerModalOptions {
  country?: GameCountry;
  initialName?: string;
  comparedNames?: readonly string[];
  shareUrl?: string;
  isOffline?: boolean;
  offlinePackReadiness?: OfflinePackReadinessByCountry;
  onDatasetLoaded?: (country: GameCountry) => void;
  onNotify?: (message: string) => void;
  onStateChange?: (state: {
    country: GameCountry;
    selectedName: string | null;
    comparedNames: string[];
  }) => void;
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
  let comparedNames: string[] = resolveInitialComparedNames(
    options.comparedNames,
    options.initialName,
    MAX_COMPARISON_NAMES,
  );
  let selectedName: string | null = comparedNames[0] ?? null;
  let isAddingComparison = false;
  let isDefaultSelection = selectedName === null;
  let isOffline = Boolean(options.isOffline);
  let offlineReadiness: OfflinePackReadinessByCountry = createInitialOfflineReadiness(
    options.offlinePackReadiness,
  );
  let isDatasetErrorVisible = false;
  let loadGeneration = 0;
  let disposed = false;
  let programmaticClose = false;
  let activeInsightsCard: NameInsightsCardHandle | null = null;
  let activeComparisonCard: NameComparisonCardHandle | null = null;
  let hasAnnouncedZeroMatches = false;
  let zeroMatchAnnounceTimer: ReturnType<typeof setTimeout> | null = null;
  let cancelIndexWarmup: (() => void) | null = null;

  const stopIndexWarmup = (): void => {
    if (cancelIndexWarmup) {
      cancelIndexWarmup();
      cancelIndexWarmup = null;
    }
  };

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
    if (activeComparisonCard) {
      activeComparisonCard.dispose();
      activeComparisonCard = null;
    }
  };

  const notifyStateChange = (): void => {
    options.onStateChange?.({
      country: activeCountry,
      selectedName,
      comparedNames: [...comparedNames],
    });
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
    stopIndexWarmup();
    const carriedQuery = resolveCarriedQueryOnCountrySwitch({
      searchValue: searchInput.value,
      selectedName,
      isAddingComparison,
      isDefaultSelection,
    });
    activeCountry = code;
    isAddingComparison = false;
    comparedNames = carriedQuery ? [carriedQuery] : [];
    selectedName = carriedQuery;
    isDefaultSelection = carriedQuery === null;
    searchInput.value = carriedQuery ?? "";
    resetZeroMatchState();
    syncCountryUi();
    void loadActiveCountryDataset(carriedQuery);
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

  const { searchRow, searchInputWrapper, searchInput, clearSearchBtn, surpriseBtn } =
    buildNameExplorerSearchBar({
      initialValue: selectedName ?? "",
      placeholder: getSearchPlaceholder(activeCountry),
      onClear: () => clearSearchQuery(),
      onSurprise: () => handleSurpriseMe(),
    });

  const syncSearchInputUi = (): void => {
    syncCountryInputAttributes(searchInput, activeCountry, getLocale());
    const resolvedDir = searchInput.getAttribute("dir");
    if (resolvedDir && searchInputWrapper.getAttribute("dir") !== resolvedDir) {
      searchInputWrapper.setAttribute("dir", resolvedDir);
    }
    const isEmpty = searchInput.value.length === 0;
    clearSearchBtn.hidden = isEmpty;
    clearSearchBtn.classList.toggle("hidden", isEmpty);
  };

  const {
    suggestionsContainer,
    statusSlot,
    singleCompareBarSlot,
    insightsSlot,
    countryBar,
    body,
    titleIcon,
  } = buildNameExplorerChrome({
    countryPickerElement: countryPicker.element,
    searchRow,
  });

  const setInsightsVisible = (visible: boolean): void => {
    insightsSlot.hidden = !visible;
    insightsSlot.classList.toggle("hidden", !visible);
  };

  const syncSearchPlaceholder = (): void => {
    searchInput.setAttribute(
      "placeholder",
      isAddingComparison
        ? t("modals.explorer.compareSearchPlaceholder")
        : getSearchPlaceholder(activeCountry),
    );
  };

  const renderSingleCompareBar = (): void => {
    if (comparedNames.length !== 1) {
      singleCompareBarSlot.replaceChildren();
      return;
    }
    singleCompareBarSlot.replaceChildren(
      buildComparisonChipBar({
        names: comparedNames,
        country: activeCountry,
        isAdding: isAddingComparison,
        onToggleAdd: toggleCompareAddMode,
        onRemove: removeNameFromComparison,
      }),
    );
  };

  const setAddingComparison = (adding: boolean, announce = true): void => {
    if (adding && comparedNames.length >= MAX_COMPARISON_NAMES) {
      if (announce) announcePolite(t("modals.explorer.compareMaxReached"));
      return;
    }
    isAddingComparison = adding;
    syncSearchPlaceholder();
    if (activeComparisonCard) {
      activeComparisonCard.setAdding(adding);
    } else {
      renderSingleCompareBar();
    }
    if (adding) {
      searchInput.value = "";
      syncSearchInputUi();
      renderSuggestions("", { preserveInsights: true });
      searchInput.focus();
      if (announce) announcePolite(t("modals.explorer.compareModeAnnouncement"));
    } else {
      searchInput.value = !isDefaultSelection && selectedName ? selectedName : "";
      syncSearchInputUi();
      renderSuggestions(searchInput.value, { preserveInsights: true });
    }
  };

  const toggleCompareAddMode = (): void => {
    setAddingComparison(!isAddingComparison);
  };

  const clearSearchQuery = (): void => {
    isAddingComparison = false;
    syncSearchPlaceholder();
    searchInput.value = "";
    syncSearchInputUi();
    resetZeroMatchState();
    if (!activeInsightsCard && !activeComparisonCard && activeDb) {
      const featured = getTopSuggestionsForDatabase(activeDb, MAX_NAME_EXPLORER_SUGGESTIONS);
      const defaultName = featured[0]?.name ?? activeDb.getAllKeys()[0] ?? null;
      if (defaultName) {
        isDefaultSelection = true;
        mountInsightsForName(defaultName);
      }
    } else {
      if (activeComparisonCard) activeComparisonCard.setAdding(false);
      else renderSingleCompareBar();
      setInsightsVisible(true);
    }
    renderSuggestions("");
    searchInput.focus();
  };

  const mountComparisonOrSingle = (
    names: readonly string[],
    opts?: { announce?: string; restoreFocus?: "remove"; removedIndex?: number },
  ): void => {
    const deduped = dedupeComparisonNames(names, MAX_COMPARISON_NAMES);
    comparedNames = deduped;
    selectedName = deduped[0] ?? null;
    notifyStateChange();
    disposeInsightsCard();

    if (deduped.length === 0) {
      insightsSlot.replaceChildren();
      setInsightsVisible(true);
      return;
    }

    const customLoader = options.insightsLoader;
    const cardCountry = activeCountry;
    const cardLoader = customLoader
      ? (rawName: string) => customLoader(rawName, cardCountry)
      : undefined;

    const onlyName = deduped.length === 1 ? deduped[0] : undefined;
    if (onlyName) {
      activeInsightsCard = createNameInsightsCard({
        id: "name-explorer-insights-card",
        candidates: [{ name: onlyName, playerNames: [] }],
        country: cardCountry,
        loader: cardLoader,
        allowShare: true,
        shareUrl: options.shareUrl,
        onNotify: options.onNotify,
        showEmptyStateForSingleCandidate: true,
      });
      renderSingleCompareBar();
      setInsightsVisible(true);
      insightsSlot.replaceChildren(singleCompareBarSlot, activeInsightsCard.element);
    } else {
      activeComparisonCard = createNameComparisonCard({
        id: "name-explorer-insights-card",
        names: deduped,
        country: cardCountry,
        isAdding: isAddingComparison,
        onToggleAdd: toggleCompareAddMode,
        onRemove: removeNameFromComparison,
        loader: cardLoader,
      });
      setInsightsVisible(true);
      insightsSlot.replaceChildren(activeComparisonCard.element);
    }

    if (opts?.restoreFocus === "remove") {
      restoreCompareRemoveFocus(insightsSlot, opts.removedIndex ?? 0, searchInput);
    }
    if (opts?.announce) announcePolite(opts.announce);
  };

  const addNameToComparison = (name: string): void => {
    const trimmed = name.trim();
    if (!trimmed) return;
    if (comparedNames.includes(trimmed)) {
      setAddingComparison(false, false);
      announcePolite(t("modals.explorer.compareAlreadyAdded", { name: trimmed }));
      return;
    }
    if (comparedNames.length >= MAX_COMPARISON_NAMES) {
      setAddingComparison(false, false);
      announcePolite(t("modals.explorer.compareMaxReached"));
      return;
    }
    isDefaultSelection = false;
    isAddingComparison = false;
    syncSearchPlaceholder();
    const nextNames = [...comparedNames, trimmed];
    searchInput.value = nextNames[0] ?? "";
    syncSearchInputUi();
    mountComparisonOrSingle(nextNames, {
      announce: t("modals.explorer.compareAddedAnnouncement", {
        name: trimmed,
        count: nextNames.length,
      }),
    });
    renderSuggestions(searchInput.value, { preserveInsights: true });
  };

  const removeNameFromComparison = (name: string): void => {
    const removedIndex = comparedNames.indexOf(name);
    if (removedIndex < 0 || comparedNames.length <= 1) return;
    const nextNames = comparedNames.filter((n) => n !== name);
    isAddingComparison = false;
    syncSearchPlaceholder();
    searchInput.value = nextNames[0] ?? "";
    syncSearchInputUi();
    mountComparisonOrSingle(nextNames, {
      announce: t("modals.explorer.compareRemovedAnnouncement", { name }),
      restoreFocus: "remove",
      removedIndex,
    });
    renderSuggestions(searchInput.value, { preserveInsights: true });
  };

  const mountInsightsForName = (name: string, announce = false): void => {
    const trimmed = name.trim();
    mountComparisonOrSingle(trimmed ? [trimmed] : [], {
      announce:
        announce && trimmed
          ? t("modals.explorer.selectedAnnouncement", { name: trimmed })
          : undefined,
    });
  };

  const renderSuggestions = (
    query: string,
    opts?: {
      preserveInsights?: boolean;
      precomputedSuggestions?: readonly NameExplorerSuggestion[];
    },
  ): void => {
    const suggestionFocusOptions = {
      itemSelector: "[data-explorer-suggestion]",
      fallbacks: [searchInput],
    };

    if (!activeDb) {
      resetZeroMatchState();
      replaceChildrenPreservingFocus(suggestionsContainer, [], suggestionFocusOptions);
      return;
    }

    const suggestions =
      opts?.precomputedSuggestions ??
      searchNameDatabaseSuggestions(activeDb, query, MAX_NAME_EXPLORER_SUGGESTIONS);

    if (suggestions.length === 0) {
      const hasQuery = query.trim().length > 0;
      if (hasQuery && !opts?.preserveInsights) {
        setInsightsVisible(false);
      }
      const emptyNode = hasQuery
        ? createNameExplorerEmptyStateCard({
            surpriseDisabled: activeDb.getAllKeys().length === 0,
            onClear: clearSearchQuery,
            onSurprise: handleSurpriseMe,
          })
        : el("p", {
            id: "name-explorer-no-matches",
            className: "text-xs font-medium text-slate-300 py-1",
            text: t("modals.explorer.noMatches"),
          });
      replaceChildrenPreservingFocus(suggestionsContainer, [emptyNode], suggestionFocusOptions);
      if (!hasQuery) {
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

    setInsightsVisible(true);
    resetZeroMatchState();

    const pills = buildSuggestionPills({
      suggestions,
      activeCountry,
      comparedNames,
      onSelect: (pickedName) => {
        if (isAddingComparison) {
          addNameToComparison(pickedName);
          return;
        }
        isDefaultSelection = false;
        searchInput.value = pickedName;
        syncSearchInputUi();
        mountInsightsForName(pickedName, true);
        renderSuggestions(searchInput.value);
      },
    });

    replaceChildrenPreservingFocus(suggestionsContainer, pills, suggestionFocusOptions);
  };

  const handleSurpriseMe = (): void => {
    if (!activeDb) return;
    const picked = pickRandomExplorerName(activeDb.getAllKeys(), selectedName, randomFn);
    if (!picked) return;
    isDefaultSelection = false;
    isAddingComparison = false;
    syncSearchPlaceholder();
    searchInput.value = picked;
    syncSearchInputUi();
    mountInsightsForName(picked, true);
    renderSuggestions(searchInput.value);
  };

  const syncCountryUi = (): void => {
    countryPicker.setSelected(activeCountry);
    syncSearchPlaceholder();
    syncSearchInputUi();
  };

  const renderDatasetLoading = (): void => {
    isDatasetErrorVisible = false;
    setDisabledPreservingFocus(surpriseBtn, true, searchInput);
    transferFocusIfContained(statusSlot, searchInput);
    statusSlot.replaceChildren(buildDatasetLoadingBanner());
  };

  const renderDatasetError = (): void => {
    isDatasetErrorVisible = true;
    setDisabledPreservingFocus(surpriseBtn, true, searchInput);
    transferFocusIfContained(statusSlot, searchInput);
    statusSlot.replaceChildren(
      buildDatasetErrorBanner({
        activeCountry,
        readiness: getEffectiveReadiness(),
        onSwitchFallback: switchToCountry,
        onRetry: () =>
          void loadActiveCountryDataset(searchInput.value.trim() || null, comparedNames),
      }),
    );
  };

  const applyLoadedDatabase = (
    db: NameDatabase,
    initialQueryName: string | null,
    initialCompared: readonly string[] = [],
  ): void => {
    stopIndexWarmup();
    isDatasetErrorVisible = false;
    activeDb = db;
    setDisabledPreservingFocus(surpriseBtn, db.getAllKeys().length === 0, searchInput);
    transferFocusIfContained(statusSlot, searchInput);
    statusSlot.replaceChildren();

    const resolvedCompared =
      initialCompared.length > 1
        ? resolveComparedNamesInDatabase(db, initialCompared, MAX_COMPARISON_NAMES)
        : [];
    if (resolvedCompared.length >= 2) {
      isDefaultSelection = false;
      searchInput.value = resolvedCompared[0] ?? "";
      syncSearchInputUi();
      mountComparisonOrSingle(resolvedCompared);
      renderSuggestions(searchInput.value, { preserveInsights: true });
      if (!disposed) cancelIndexWarmup = scheduleNameExplorerIndexWarmup(db);
      return;
    }

    const effectiveQueryName = resolvedCompared[0] ?? initialQueryName;
    if (effectiveQueryName) {
      const lookupRes = db.lookup(effectiveQueryName);
      if (lookupRes.found && lookupRes.canonical) {
        isDefaultSelection = false;
        searchInput.value = lookupRes.canonical;
        syncSearchInputUi();
        mountInsightsForName(lookupRes.canonical);
        renderSuggestions(searchInput.value, { preserveInsights: true });
      } else {
        const suggestions = searchNameDatabaseSuggestions(
          db,
          effectiveQueryName,
          MAX_NAME_EXPLORER_SUGGESTIONS,
        );
        searchInput.value = effectiveQueryName;
        syncSearchInputUi();
        if (suggestions.length === 0) {
          disposeInsightsCard();
          insightsSlot.replaceChildren();
          setInsightsVisible(false);
          comparedNames = [];
          selectedName = null;
          isDefaultSelection = false;
          notifyStateChange();
          renderSuggestions(effectiveQueryName, { precomputedSuggestions: [] });
        } else if (suggestions[0]) {
          isDefaultSelection = false;
          mountInsightsForName(suggestions[0].name);
          renderSuggestions(effectiveQueryName, {
            preserveInsights: true,
            precomputedSuggestions: suggestions,
          });
        }
      }
      if (!disposed) cancelIndexWarmup = scheduleNameExplorerIndexWarmup(db);
      return;
    }

    const featured = getTopSuggestionsForDatabase(db, MAX_NAME_EXPLORER_SUGGESTIONS);
    const defaultName = featured[0]?.name ?? db.getAllKeys()[0] ?? null;
    if (defaultName) {
      isDefaultSelection = true;
      mountInsightsForName(defaultName);
    } else {
      disposeInsightsCard();
      insightsSlot.replaceChildren();
      comparedNames = [];
      selectedName = null;
      notifyStateChange();
    }
    renderSuggestions(searchInput.value);
    if (!disposed) {
      cancelIndexWarmup = scheduleNameExplorerIndexWarmup(db);
    }
  };

  const loadActiveCountryDataset = async (
    initialQueryName: string | null = null,
    initialCompared: readonly string[] = [],
  ): Promise<void> => {
    const targetCountry = activeCountry;
    const gen = ++loadGeneration;

    const syncDb = options.loadDatabase ? null : getLoadedNameDatabase(targetCountry);
    if (syncDb) {
      applyLoadedDatabase(syncDb, initialQueryName, initialCompared);
      return;
    }

    stopIndexWarmup();
    activeDb = null;
    resetZeroMatchState();
    replaceChildrenPreservingFocus(suggestionsContainer, [], {
      itemSelector: "[data-explorer-suggestion]",
      fallbacks: [searchInput],
    });
    disposeInsightsCard();
    insightsSlot.replaceChildren();
    renderDatasetLoading();

    try {
      const db = await loadDatabase(targetCountry);
      if (disposed || gen !== loadGeneration || targetCountry !== activeCountry) return;
      offlineReadiness = { ...offlineReadiness, [targetCountry]: true };
      countryPicker.setOfflineStatus({ offline: isOffline, readiness: getEffectiveReadiness() });
      options.onDatasetLoaded?.(targetCountry);
      applyLoadedDatabase(db, initialQueryName, initialCompared);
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
    syncSearchInputUi();
    renderSuggestions(searchInput.value, { preserveInsights: isAddingComparison });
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
      if (isAddingComparison) {
        if (topSuggestion) {
          addNameToComparison(topSuggestion.name);
        }
        return;
      }
      isDefaultSelection = false;
      searchInput.value = nextName;
      syncSearchInputUi();
      mountInsightsForName(nextName, true);
      renderSuggestions(searchInput.value, {
        preserveInsights: true,
        precomputedSuggestions: nextName === raw ? suggestions : undefined,
      });
    } else if (isAddingComparison) {
      addNameToComparison(raw);
    } else {
      isDefaultSelection = false;
      mountInsightsForName(raw, true);
    }
  });

  syncCountryUi();

  const onDialogCancelCapture = (ev: Event): void => {
    if (countryPicker.isOpen()) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      countryPicker.close({ restoreFocus: true });
      return;
    }
    if (isAddingComparison) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      setAddingComparison(false, false);
    }
  };

  let handle: ModalHandle | null = null;
  const cleanupExplorer = (): void => {
    disposed = true;
    loadGeneration += 1;
    stopIndexWarmup();
    clearZeroMatchAnnouncementTimer();
    handle?.element.removeEventListener("cancel", onDialogCancelCapture, true);
    countryPicker.dispose();
    disposeInsightsCard();
  };

  handle = createAccessibleDialog(container, {
    id: "name-explorer-modal",
    titleId: "name-explorer-modal-title",
    titleText: t("modals.explorer.title"),
    titleIcon,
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

  void loadActiveCountryDataset(selectedName, comparedNames);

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
