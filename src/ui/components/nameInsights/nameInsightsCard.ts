/**
 * Generalized CBS Name Insights Spotlight Card (`#winner-insights-card` / `#podium-insights-card`).
 *
 * Stateful async controller and candidate switcher for displaying official CBS / SSA
 * demographic & historical popularity insights on Results and Podium screens.
 */

import { ChartColumn, Trophy } from "lucide";
import { getCountryDescriptor } from "@/data/countryRegistry";
import { getLocale, getLocaleDir, t } from "@/i18n";
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/diagnostics";
import type { CountryCode } from "@/types";
import { DEFAULT_COUNTRY_CODE } from "@/types";
import { formatNameInsightsTrivia } from "@/ui/share/shareSummary";
import { loadNameInsights, type NameInsights } from "../../../data/nameInsights";
import { announceAssertive, announcePolite } from "../../announcer";
import { applyCountryNameAttributes, isolateCountryNameText } from "../../bidi";
import { isBrowserOffline } from "../../connectivity";
import { appendChildren, type DomChild, decorativeSeparator, el, icon } from "../../dom";
import { createShareActionRow, type ShareActionRowHandle } from "../../shareIntents";
import {
  buildInsightsEmptyState,
  buildInsightsErrorState,
  buildNameInsightsBody,
  buildSkeletonOutlines,
} from "./insightsBody";

export { buildNameInsightsBody } from "./insightsBody";

export interface NameInsightCandidate {
  name: string;
  playerNames: readonly string[];
  /** Optional prefix rendered before the isolated `<bdi>` candidate name (e.g. winner medal or "You • "). */
  chipPrefix?: DomChild | readonly DomChild[];
  /** Optional chip label override (plain text or structured DOM children). Defaults to `name`. */
  chipLabel?: DomChild | readonly DomChild[];
  /** True for Rank 1 round winners (uses winner heading + trophy icon). */
  isWinner?: boolean;
  /** Optional subtitle detail appended after "נתוני הלמ״ס הרשמיים" (e.g. "הוגש ע״י שחק (את/ה)"). */
  subtitleDetail?: DomChild | readonly DomChild[];
}

interface NameInsightsCardOptions {
  candidates: readonly NameInsightCandidate[];
  country?: CountryCode;
  loader?: (rawName: string) => Promise<NameInsights | null>;
  /** Card element id (defaults to "winner-insights-card"). */
  id?: string;
  /** Initial candidate name to select (defaults to the first candidate). */
  initialSelectedName?: string;
  /** Accessible label for the switcher pill group. */
  switcherAriaLabel?: string;
  /** Fired whenever the active candidate changes via chip click or `selectName()`. */
  onSelectName?: (name: string, candidate: NameInsightCandidate) => void;
  /** Optional offline detector override (defaults to `isBrowserOffline`). */
  isOffline?: () => boolean;
  /** Keep the empty-state card visible when a single candidate has no dataset match (defaults to `false`). */
  showEmptyStateForSingleCandidate?: boolean;
  /** Opt-in inline trivia share footer (defaults to `false` to preserve Daily Challenge spoiler safety). */
  allowShare?: boolean;
  /** Base URL used to build clean country/locale share links. */
  shareUrl?: string;
  /** Optional toast/status notification callback for clipboard feedback. */
  onNotify?: (message: string) => void;
  /** Optional interaction hook fired when a share button is activated (e.g. pause Results auto-advance). */
  onShareAction?: () => void;
}

export interface NameInsightsCardHandle {
  element: HTMLElement;
  /** Programmatically selects a candidate by name and loads its insights. */
  selectName: (name: string) => boolean;
  /** Returns the currently selected candidate name, or `null` if none exist. */
  getSelectedName: () => string | null;
  dispose: () => void;
}

function renderCandidateHeading(
  headingEl: HTMLElement,
  candidate: NameInsightCandidate | undefined,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  displayName?: string,
): void {
  if (!candidate) {
    headingEl.replaceChildren(t("iH0"));
    return;
  }
  const name = displayName || candidate.name;
  const prefix = candidate.isWinner ? t("iH1") : t("iH0");
  headingEl.replaceChildren(`${prefix}: `, isolateCountryNameText(name, country));
}

function renderCandidateSubtitle(
  subtitleEl: HTMLElement,
  candidate: NameInsightCandidate | undefined,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): void {
  const sourceLabel = t(getCountryDescriptor(country).insights.sourceNameKey);
  if (candidate?.subtitleDetail) {
    const detailChildren = Array.isArray(candidate.subtitleDetail)
      ? candidate.subtitleDetail
      : [candidate.subtitleDetail];
    subtitleEl.replaceChildren();
    appendChildren(subtitleEl, [sourceLabel, " ", decorativeSeparator(""), " ", ...detailChildren]);
    return;
  }
  subtitleEl.replaceChildren(sourceLabel);
}

/**
 * Creates the async-loading CBS Name Insights card component for Results and Podium screens.
 * Supports multi-name switching with >=44px pill buttons, external selection synchronization
 * via `selectName()` / `onSelectName`, and guards against stale async responses via a
 * monotonic render token + `dispose()`.
 */
export function createNameInsightsCard(options: NameInsightsCardOptions): NameInsightsCardHandle {
  const {
    candidates,
    country = DEFAULT_COUNTRY_CODE,
    loader: customLoader,
    id = "winner-insights-card",
    initialSelectedName,
    switcherAriaLabel,
    onSelectName,
    showEmptyStateForSingleCandidate = false,
    allowShare = false,
    shareUrl,
    onNotify,
    onShareAction,
  } = options;
  const insightsDescriptor = getCountryDescriptor(country).insights;
  const hasSectors = insightsDescriptor.hasSectors;
  const loader =
    customLoader ??
    ((rawName: string) =>
      country === DEFAULT_COUNTRY_CODE
        ? loadNameInsights(rawName)
        : loadNameInsights(rawName, country));
  let disposed = false;
  let renderToken = 0;

  const initialIdx = initialSelectedName
    ? Math.max(
        0,
        candidates.findIndex((c) => c.name === initialSelectedName),
      )
    : 0;
  let selectedIndex = candidates.length > 0 ? initialIdx : -1;

  const allWinners = candidates.length > 0 && candidates.every((c) => Boolean(c.isWinner));
  const initialCandidate = selectedIndex >= 0 ? candidates[selectedIndex] : undefined;

  const headerIconBox = el(
    "span",
    {
      className:
        "w-9 h-9 rounded-xl bg-amber-400/20 border border-amber-400/40 text-amber-300 flex items-center justify-center shrink-0",
      attrs: { "aria-hidden": "true" },
    },
    icon(initialCandidate?.isWinner ? Trophy : ChartColumn, "w-4 h-4"),
  );

  const headingTitle = el("h2", {
    className: "text-base sm:text-lg font-black text-white break-words min-w-0",
    attrs: { tabindex: "-1" },
  });
  renderCandidateHeading(headingTitle, initialCandidate, country);

  const subtitleText = el("span");
  renderCandidateSubtitle(subtitleText, initialCandidate, country);

  const syncHeaderForCandidate = (
    candidate: NameInsightCandidate | undefined,
    displayName?: string,
  ): void => {
    renderCandidateHeading(headingTitle, candidate, country, displayName);
    renderCandidateSubtitle(subtitleText, candidate, country);
    headerIconBox.replaceChildren(icon(candidate?.isWinner ? Trophy : ChartColumn, "w-4 h-4"));
  };

  const headerRow = el(
    "div",
    { className: "flex items-center gap-2.5 min-w-0" },
    headerIconBox,
    el(
      "div",
      { className: "min-w-0 flex-1" },
      headingTitle,
      el(
        "div",
        {
          className: "inline-flex items-center gap-1 text-[11px] font-bold text-indigo-200/90",
        },
        icon(ChartColumn, "w-3 h-3 text-indigo-300 shrink-0"),
        subtitleText,
      ),
    ),
  );

  const getDatasetShortName = (): string => t(insightsDescriptor.shortNameKey);
  const getDatasetErrorSource = (): string =>
    insightsDescriptor.hebrewDefiniteArticlePrefix && getLocale() === "he"
      ? `ה${getDatasetShortName()}`
      : getDatasetShortName();

  const switcherButtons: HTMLButtonElement[] = [];
  const switcherRow =
    candidates.length > 1
      ? el(
          "div",
          {
            className: "flex flex-wrap items-center gap-2",
            attrs: {
              role: "group",
              "aria-label":
                switcherAriaLabel ??
                (allWinners
                  ? t("iSwW", { source: getDatasetShortName() })
                  : t("iSwN", { source: getDatasetShortName() })),
            },
          },
          ...candidates.map((candidate, idx) => {
            const chipChildren: readonly DomChild[] =
              candidate.chipLabel !== undefined
                ? Array.isArray(candidate.chipLabel)
                  ? candidate.chipLabel
                  : [candidate.chipLabel]
                : candidate.chipPrefix !== undefined
                  ? [
                      ...(Array.isArray(candidate.chipPrefix)
                        ? candidate.chipPrefix
                        : [candidate.chipPrefix]),
                      isolateCountryNameText(candidate.name, country),
                    ]
                  : [isolateCountryNameText(candidate.name, country)];
            const btn = el(
              "button",
              {
                className: "",
                attrs: {
                  type: "button",
                  "aria-pressed": String(idx === selectedIndex),
                },
                dataset: {
                  winnerSwitchIndex: String(idx),
                  insightSwitchName: candidate.name,
                },
                on: {
                  click: () => {
                    selectIndex(idx);
                  },
                },
              },
              ...chipChildren,
            );
            if (candidate.chipLabel === undefined && candidate.chipPrefix === undefined) {
              applyCountryNameAttributes(btn, country);
            }
            switcherButtons.push(btn);
            return btn;
          }),
        )
      : null;

  const syncSwitcherStyles = (): void => {
    switcherButtons.forEach((btn, idx) => {
      const active = idx === selectedIndex;
      btn.setAttribute("aria-pressed", String(active));
      btn.className = active
        ? "min-h-[44px] px-4 rounded-full bg-amber-400 text-slate-950 border border-amber-300 font-black text-sm shadow-[0_4px_16px_rgba(251,191,36,0.28)] transition active:scale-[0.98]"
        : "min-h-[44px] px-4 rounded-full bg-slate-900/75 hover:bg-slate-800 text-slate-200 border border-slate-700/80 font-bold text-sm transition active:scale-[0.98]";
    });
  };
  syncSwitcherStyles();

  const bodySlot = el("div", { className: "min-w-0" });

  let loadedInsights: NameInsights | null = null;
  let shareRow: ShareActionRowHandle | null = null;
  let shareFooter: HTMLElement | null = null;

  if (allowShare) {
    shareRow = createShareActionRow({
      compact: true,
      columns: "auto",
      ariaLabel: t("iShA"),
      ids: {
        container: `${id}-share-row`,
        whatsapp: `${id}-share-whatsapp`,
        telegram: `${id}-share-telegram`,
        x: `${id}-share-x`,
        primary: `${id}-share-primary`,
      },
      getPayload: () => {
        if (!loadedInsights || loadedInsights.total <= 0) {
          return null;
        }
        onShareAction?.();
        return formatNameInsightsTrivia(loadedInsights, {
          shareUrl,
          country,
          locale: getLocale(),
        });
      },
      onCopied: () => {
        onNotify?.(t("iShOk"));
      },
      onPopupBlockedCopied: (message) => {
        onNotify?.(message);
      },
      onFailed: () => {
        onNotify?.(t("iShErr"));
      },
    });

    shareFooter = el(
      "div",
      {
        className: "pt-3.5 border-t border-slate-700/50 space-y-2.5",
        attrs: { hidden: true },
        dataset: { insightsShareFooter: "true" },
      },
      el("p", {
        className: "text-xs font-bold text-slate-300",
        text: t("iShL"),
      }),
      shareRow.element,
    );
  }

  const syncShareFooter = (insights: NameInsights | null): void => {
    const valid = Boolean(allowShare && insights && insights.total > 0);
    loadedInsights = valid ? insights : null;
    if (shareFooter) {
      shareFooter.hidden = !valid;
    }
  };

  const card = el(
    "section",
    {
      id,
      className:
        "insights-card glass-card-highlight rounded-3xl p-4 sm:p-5 space-y-4 overflow-hidden",
    },
    headerRow,
    switcherRow,
    bodySlot,
    shareFooter,
  );

  const renderLoading = (candidate: NameInsightCandidate): HTMLElement => {
    const source = getDatasetShortName();
    const loadingLabel = candidate.isWinner
      ? t("iLdW", { source })
      : t("iLdN", { source, name: candidate.name });
    const loadingEl = el(
      "div",
      {
        className: "min-h-[420px]",
        attrs: {
          role: "status",
          "aria-busy": "true",
          tabindex: "-1",
          dir: getLocaleDir(),
          lang: getLocale(),
        },
        dataset: { insightsSkeleton: "true" },
      },
      el("span", {
        className: "sr-only",
        text: loadingLabel,
      }),
      buildSkeletonOutlines(hasSectors, true),
    );
    bodySlot.replaceChildren(loadingEl);
    return loadingEl;
  };

  const renderError = (idx: number, candidateName: string, offline: boolean): HTMLButtonElement => {
    const { container, retryBtn } = buildInsightsErrorState({
      hasSectors,
      source: getDatasetErrorSource(),
      candidateName,
      offline,
      onRetry: () => {
        void loadCandidate(idx);
      },
    });
    bodySlot.replaceChildren(container);
    return retryBtn;
  };

  const renderEmpty = (candidateName: string): void => {
    bodySlot.replaceChildren(
      buildInsightsEmptyState({
        hasSectors,
        source: getDatasetShortName(),
        candidateName,
        hasMultipleCandidates: candidates.length > 1,
      }),
    );
  };

  const checkOffline = options.isOffline ?? isBrowserOffline;
  let offlineFailedIndex: number | null = null;

  const loadCandidate = async (idx: number): Promise<void> => {
    const candidate = candidates[idx];
    if (!candidate) {
      syncShareFooter(null);
      card.hidden = true;
      return;
    }

    const source = getDatasetShortName();
    offlineFailedIndex = null;
    syncShareFooter(null);
    renderToken += 1;
    const myToken = renderToken;
    const shouldRestoreFocus =
      typeof document !== "undefined" &&
      document.activeElement !== null &&
      bodySlot.contains(document.activeElement);
    syncHeaderForCandidate(candidate);
    card.hidden = false;
    const loadingEl = renderLoading(candidate);
    if (shouldRestoreFocus) {
      loadingEl.focus({ preventScroll: true });
    }
    announcePolite(t("iLdN", { source, name: candidate.name }));

    let insights: NameInsights | null = null;
    let loadFailed = false;
    try {
      insights = await loader(candidate.name);
    } catch (err) {
      reportDiagnostic("ui.name_insights", err, {
        failureStage: "load_insights",
        errorKind: classifyErrorKind(err),
      });
      loadFailed = true;
    }

    if (disposed || myToken !== renderToken) return;

    const stillFocusedInBody =
      shouldRestoreFocus &&
      typeof document !== "undefined" &&
      document.activeElement !== null &&
      bodySlot.contains(document.activeElement);

    if (loadFailed) {
      syncShareFooter(null);
      const offline = checkOffline();
      offlineFailedIndex = offline ? idx : null;
      card.hidden = false;
      const retryBtn = renderError(idx, candidate.name, offline);
      if (stillFocusedInBody) {
        retryBtn.focus({ preventScroll: true });
      }
      announceAssertive(
        t(offline ? "iOffErrA" : "iErrA", {
          source: getDatasetErrorSource(),
          name: candidate.name,
        }),
      );
      return;
    }

    if (!insights || insights.total <= 0) {
      syncShareFooter(null);
      if (candidates.length <= 1 && !showEmptyStateForSingleCandidate) {
        card.hidden = true;
        bodySlot.replaceChildren();
      } else {
        renderEmpty(candidate.name);
        if (stillFocusedInBody) {
          headingTitle.focus({ preventScroll: true });
        }
        announcePolite(t("iEmp", { source, name: candidate.name }));
      }
      return;
    }

    const displayName = insights.name || candidate.name;
    syncHeaderForCandidate(candidate, displayName);
    bodySlot.replaceChildren(buildNameInsightsBody(insights));
    syncShareFooter(insights);
    if (stillFocusedInBody) {
      headingTitle.focus({ preventScroll: true });
    }
    announcePolite(t("iLdA", { source, name: displayName }));
  };

  const selectIndex = (idx: number): boolean => {
    const candidate = candidates[idx];
    if (!candidate) return false;
    if (idx === selectedIndex) {
      syncSwitcherStyles();
      return true;
    }
    selectedIndex = idx;
    syncSwitcherStyles();
    onSelectName?.(candidate.name, candidate);
    void loadCandidate(idx);
    return true;
  };

  const selectName = (name: string): boolean => {
    const trimmed = name.trim();
    if (!trimmed) return false;
    const idx = candidates.findIndex((c) => c.name === trimmed);
    if (idx < 0) return false;
    return selectIndex(idx);
  };

  const getSelectedName = (): string | null => {
    const candidate = selectedIndex >= 0 ? candidates[selectedIndex] : undefined;
    return candidate ? candidate.name : null;
  };

  const handleWindowOnline = (): void => {
    if (disposed || offlineFailedIndex === null || offlineFailedIndex !== selectedIndex) {
      return;
    }
    const idxToReload = offlineFailedIndex;
    offlineFailedIndex = null;
    void loadCandidate(idxToReload);
  };

  if (typeof window !== "undefined") {
    window.addEventListener("online", handleWindowOnline);
  }

  if (candidates.length === 0) {
    card.hidden = true;
  } else {
    void loadCandidate(selectedIndex);
  }

  return {
    element: card,
    selectName,
    getSelectedName,
    dispose: () => {
      disposed = true;
      offlineFailedIndex = null;
      loadedInsights = null;
      renderToken += 1;
      shareRow?.dispose();
      if (typeof window !== "undefined") {
        window.removeEventListener("online", handleWindowOnline);
      }
    },
  };
}
