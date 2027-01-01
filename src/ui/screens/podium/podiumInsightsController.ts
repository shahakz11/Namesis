/**
 * Podium screen lazy NameInsightsCard controller: concurrent shard preloading,
 * skeleton loading state, offline-aware retry card, online auto-retry listener,
 * and inspect button state synchronization.
 */

import { ChartColumn, RotateCcw, TriangleAlert, WifiOff } from "lucide";
import type { getCountryMeta } from "@/data/countryMeta";
import { getCountryDescriptor } from "@/data/countryRegistry";
import { getLocale, getLocaleDir, t } from "@/i18n";
import { DEFAULT_COUNTRY_CODE, type GameCountry, type RoomState } from "@/types";
import { announceAssertive, announcePolite } from "../../announcer";
import type {
  NameInsightCandidate,
  NameInsightsCardHandle,
} from "../../components/nameInsights/nameInsightsCard";
import { isBrowserOffline } from "../../connectivity";
import {
  type DomChild,
  decorativeIcon,
  decorativeSeparator,
  el,
  focusFirstAvailable,
  icon,
  isFocusWithin,
  isReducedMotion,
  transferFocusIfContained,
} from "../../dom";
import { nameInsightsCardLoader } from "../../loaders/componentLoaders";
import { nameInsightsDataLoader } from "../../loaders/engineLoaders";

interface PodiumInsightsControllerOptions {
  room: RoomState;
  country: GameCountry;
  countryMeta: ReturnType<typeof getCountryMeta>;
  showDuplicateTelepathy: boolean;
  allowShare?: boolean;
  shareUrl?: string;
  onNotify?: (message: string) => void;
}

export interface PodiumInsightsController {
  slot: HTMLElement;
  rarestName: string;
  mostCommonName: string;
  buildInspectButton: (name: string, kind: "rarest" | "most_common") => HTMLButtonElement;
  syncInspectButtons: () => void;
  dispose: () => void;
}

function renderInlineBullets(text: string): DomChild[] {
  const parts = text.split(" • ");
  if (parts.length <= 1) return [text];
  const children: DomChild[] = [];
  parts.forEach((part, idx) => {
    if (idx > 0) {
      children.push(" ", decorativeSeparator(""), " ");
    }
    children.push(part);
  });
  return children;
}

export function createPodiumInsightsController(
  options: PodiumInsightsControllerOptions,
): PodiumInsightsController {
  const {
    room,
    country,
    countryMeta,
    showDuplicateTelepathy,
    allowShare = false,
    shareUrl,
    onNotify,
  } = options;

  // Build lazy podium highlight insight candidates (zero shard fetches until first click)
  const podiumInsightCandidates: NameInsightCandidate[] = [];
  const seenHighlightNames = new Set<string>();
  const rarestName =
    room.rarestOverall && room.rarestOverall.count > 0 ? room.rarestOverall.name.trim() : "";

  if (rarestName && room.rarestOverall) {
    seenHighlightNames.add(rarestName);
    podiumInsightCandidates.push({
      name: rarestName,
      playerNames: [room.rarestOverall.nickname],
      chipPrefix: [decorativeIcon("💎"), " "],
      subtitleDetail: renderInlineBullets(
        t("podium.rarestOverallDetail", { nickname: room.rarestOverall.nickname }),
      ),
    });
  }
  const mostCommonName =
    !showDuplicateTelepathy && room.mostCommonOverall && room.mostCommonOverall.count > 0
      ? room.mostCommonOverall.name.trim()
      : "";
  if (mostCommonName && room.mostCommonOverall && !seenHighlightNames.has(mostCommonName)) {
    seenHighlightNames.add(mostCommonName);
    podiumInsightCandidates.push({
      name: mostCommonName,
      playerNames: [room.mostCommonOverall.nickname],
      chipPrefix: [decorativeIcon("😅"), " "],
      subtitleDetail: renderInlineBullets(
        t("podium.mostCommonOverallDetail", {
          nickname: room.mostCommonOverall.nickname,
        }),
      ),
    });
  }

  let podiumDisposed = false;
  let podiumInsightsHandle: NameInsightsCardHandle | null = null;
  let activeHighlightName: string | null = null;
  let pendingHighlightName: string | null = null;
  let offlineFailedHighlightName: string | null = null;
  let insightsLoadToken = 0;
  const highlightInspectButtons: Array<{ name: string; button: HTMLButtonElement }> = [];
  const insightsDescriptor = getCountryDescriptor(country).insights;
  const getInsightsErrorSource = (): string => t(insightsDescriptor.shortNameKey);

  const podiumInsightsSlot = el("div", {
    id: "podium-insights-slot",
    className: "space-y-2",
    attrs: { hidden: true, tabindex: "-1" },
  });

  const getHighlightInspectButton = (name: string): HTMLButtonElement | null =>
    highlightInspectButtons.find((entry) => entry.name === name)?.button ?? null;

  const scrollPodiumInsightsIntoView = (): void => {
    if (typeof podiumInsightsSlot.scrollIntoView === "function") {
      podiumInsightsSlot.scrollIntoView({
        behavior: isReducedMotion() ? "auto" : "smooth",
        block: "nearest",
      });
    }
  };

  const renderPodiumInsightsLoading = (): void => {
    const switcherPlaceholder =
      podiumInsightCandidates.length > 1
        ? el(
            "div",
            {
              className:
                "flex flex-wrap items-center gap-2 animate-pulse motion-reduce:animate-none",
              attrs: { "aria-hidden": "true" },
              dataset: { podiumInsightsSkeletonSwitcher: "true" },
            },
            ...podiumInsightCandidates.map((_candidate, idx) =>
              el("div", {
                className:
                  idx === 0
                    ? "min-h-[44px] w-28 rounded-full bg-slate-700/60 border border-slate-600/40"
                    : "min-h-[44px] w-24 rounded-full bg-slate-800/75 border border-slate-700/50",
              }),
            ),
          )
        : null;

    const loadingCard = el(
      "section",
      {
        className:
          "glass-card-highlight rounded-3xl p-4 sm:p-5 space-y-4 overflow-hidden border border-indigo-400/25",
        attrs: {
          "aria-busy": "true",
          dir: getLocaleDir(),
          lang: getLocale(),
        },
        dataset: { podiumInsightsLoading: "true" },
      },
      el(
        "div",
        { className: "flex items-center gap-3" },
        el(
          "div",
          {
            className:
              "w-10 h-10 rounded-xl bg-indigo-500/15 border border-indigo-400/30 flex items-center justify-center shrink-0",
            attrs: { "aria-hidden": "true" },
          },
          icon(ChartColumn, "w-5 h-5 text-indigo-300"),
        ),
        el(
          "div",
          { className: "min-w-0 flex-1 space-y-1.5" },
          el("p", {
            className: "text-sm font-bold text-indigo-100 leading-snug",
            text: t("podium.insightsLoading"),
          }),
          el("div", {
            className:
              "h-2.5 w-36 rounded-full bg-slate-700/60 animate-pulse motion-reduce:animate-none",
            attrs: { "aria-hidden": "true" },
          }),
        ),
      ),
      switcherPlaceholder,
      el(
        "div",
        {
          className:
            "min-h-[420px] flex flex-col justify-between gap-4 animate-pulse motion-reduce:animate-none",
          attrs: { "aria-hidden": "true" },
          dataset: { podiumInsightsSkeletonBody: "true" },
        },
        el(
          "div",
          { className: "flex flex-wrap items-center gap-2" },
          el("div", {
            className: "h-7 w-36 rounded-full bg-slate-700/60 border border-slate-600/35",
          }),
          el("div", {
            className: "h-7 w-44 rounded-full bg-slate-700/50 border border-slate-600/35",
          }),
        ),
        el(
          "div",
          { className: "space-y-2" },
          el("div", { className: "h-3 w-28 rounded bg-slate-700/55" }),
          el("div", { className: "h-3 w-full rounded-full bg-slate-700/65" }),
          el(
            "div",
            { className: "flex items-center justify-between gap-2" },
            el("div", { className: "h-3 w-24 rounded bg-slate-700/45" }),
            el("div", { className: "h-3 w-24 rounded bg-slate-700/45" }),
          ),
        ),
        insightsDescriptor.hasSectors
          ? el(
              "div",
              {
                className: "space-y-2",
                dataset: { podiumInsightsSkeletonSector: "true" },
              },
              el("div", { className: "h-3 w-32 rounded bg-slate-700/55" }),
              el("div", { className: "h-3 w-full rounded-full bg-slate-700/65" }),
              el(
                "div",
                { className: "flex flex-wrap items-center gap-1.5" },
                el("div", { className: "h-6 w-28 rounded-full bg-slate-700/45" }),
                el("div", { className: "h-6 w-24 rounded-full bg-slate-700/40" }),
              ),
            )
          : null,
        el(
          "div",
          { className: "space-y-2" },
          el(
            "div",
            { className: "flex items-center justify-between gap-2" },
            el("div", { className: "h-3 w-44 rounded bg-slate-700/55" }),
            el("div", { className: "h-3 w-24 rounded bg-slate-700/40" }),
          ),
          el("div", {
            className: "h-[160px] w-full rounded-2xl bg-slate-800/60 border border-slate-700/50",
            dataset: { podiumInsightsSkeletonChart: "true" },
          }),
        ),
      ),
    );
    podiumInsightsSlot.replaceChildren(loadingCard);
    announcePolite(t("podium.insightsLoading"));
  };

  const renderPodiumInsightsError = (
    failedName: string,
    restoreFocusAnchor: HTMLElement | null = null,
    offline = false,
  ): void => {
    const shouldRestoreFocus = Boolean(
      restoreFocusAnchor &&
        typeof document !== "undefined" &&
        document.activeElement === restoreFocusAnchor,
    );
    const source = getInsightsErrorSource();
    const retryBtn = el(
      "button",
      {
        className:
          "min-h-[44px] px-6 rounded-full bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-sm shadow-[0_4px_16px_rgba(251,191,36,0.25)] inline-flex items-center justify-center gap-2 transition active:scale-[0.98]",
        attrs: { type: "button" },
        dataset: { podiumInsightsRetry: "true" },
        on: {
          click: () => {
            offlineFailedHighlightName = null;
            inspectHighlightName(failedName, { forceRetry: true });
          },
        },
      },
      icon(RotateCcw, "w-4 h-4 shrink-0"),
      el("span", { text: t("podium.insightsRetry") }),
    );

    const errorDataset: Record<string, string> = offline
      ? { podiumInsightsError: "true", podiumInsightsOfflineError: "true" }
      : { podiumInsightsError: "true" };

    const errorCard = el(
      "section",
      {
        className:
          "glass-card-highlight rounded-3xl p-4 sm:p-5 border border-amber-400/30 flex flex-col items-center text-center gap-3 overflow-hidden",
        attrs: {
          dir: getLocaleDir(),
          lang: getLocale(),
        },
        dataset: errorDataset,
      },
      el(
        "div",
        {
          className:
            "w-11 h-11 rounded-2xl bg-amber-500/15 border border-amber-400/25 flex items-center justify-center",
          attrs: { "aria-hidden": "true" },
        },
        icon(offline ? WifiOff : TriangleAlert, "w-5 h-5 text-amber-400"),
      ),
      el("p", {
        className: "text-sm font-bold text-white leading-snug max-w-sm",
        text: offline ? t("iOffErr", { source }) : t("podium.insightsLoadError"),
      }),
      offline
        ? el("p", {
            className: "text-xs text-slate-400 leading-relaxed max-w-xs",
            text: t("iOffErrS"),
          })
        : null,
      retryBtn,
    );
    podiumInsightsSlot.replaceChildren(errorCard);
    if (shouldRestoreFocus) {
      focusFirstAvailable(retryBtn, podiumInsightsSlot);
    }
    announceAssertive(
      offline ? t("iOffErrA", { source, name: failedName }) : t("podium.insightsLoadError"),
    );
  };

  const syncInspectButtons = (): void => {
    const isPanelOpen = !podiumInsightsSlot.hidden;
    for (const { name, button } of highlightInspectButtons) {
      const active = isPanelOpen && activeHighlightName === name;
      button.setAttribute("aria-expanded", String(active));
      button.className = active
        ? "mt-2 min-h-[44px] px-3 rounded-full bg-amber-400/20 border border-amber-400 text-amber-200 font-bold text-xs shadow-[0_0_12px_rgba(251,191,36,0.25)] inline-flex items-center gap-1.5 transition active:scale-[0.98]"
        : "mt-2 min-h-[44px] px-3 rounded-full bg-slate-800/80 hover:bg-slate-700/90 border border-slate-600/75 hover:border-amber-400/45 text-slate-200 hover:text-white font-bold text-xs inline-flex items-center gap-1.5 transition active:scale-[0.98]";
    }
  };

  const mountOrSelectPodiumInsights = (
    name: string,
    createCard: typeof import("../../components/nameInsights/nameInsightsCard").createNameInsightsCard,
    restoreFocusAnchor: HTMLElement | null = null,
  ): void => {
    const shouldRestoreFocus = Boolean(
      restoreFocusAnchor &&
        typeof document !== "undefined" &&
        document.activeElement === restoreFocusAnchor,
    );
    if (!podiumInsightsHandle) {
      podiumInsightsHandle = createCard({
        candidates: podiumInsightCandidates,
        country,
        id: "podium-insights-card",
        initialSelectedName: name,
        switcherAriaLabel: countryMeta.podiumInsightsSwitcherAriaLabel,
        showEmptyStateForSingleCandidate: true,
        allowShare,
        shareUrl,
        onNotify,
        onSelectName: (selectedName) => {
          activeHighlightName = selectedName;
          syncInspectButtons();
        },
      });
      podiumInsightsSlot.replaceChildren(podiumInsightsHandle.element);
    } else {
      podiumInsightsHandle.selectName(name);
    }

    activeHighlightName = podiumInsightsHandle.getSelectedName() ?? name;
    podiumInsightsSlot.hidden = false;
    syncInspectButtons();
    if (shouldRestoreFocus) {
      const activeSwitcherBtn = podiumInsightsHandle.element.querySelector<HTMLButtonElement>(
        '[data-winner-switch-index][aria-pressed="true"]',
      );
      const cardHeading = podiumInsightsHandle.element.querySelector<HTMLElement>("h2");
      focusFirstAvailable(activeSwitcherBtn, cardHeading, podiumInsightsSlot);
    }
    scrollPodiumInsightsIntoView();
  };

  const inspectHighlightName = (name: string, opts?: { forceRetry?: boolean }): void => {
    if (!opts?.forceRetry && !podiumInsightsSlot.hidden && activeHighlightName === name) {
      insightsLoadToken += 1;
      transferFocusIfContained(podiumInsightsSlot, getHighlightInspectButton(name));
      podiumInsightsSlot.hidden = true;
      activeHighlightName = null;
      pendingHighlightName = null;
      offlineFailedHighlightName = null;
      if (!podiumInsightsHandle) {
        podiumInsightsSlot.replaceChildren();
      }
      syncInspectButtons();
      return;
    }

    offlineFailedHighlightName = null;
    const focusStartedInSlot = isFocusWithin(podiumInsightsSlot);
    const temporaryFocusAnchor = focusStartedInSlot
      ? transferFocusIfContained(
          podiumInsightsSlot,
          getHighlightInspectButton(name),
          podiumInsightsSlot,
        )
      : null;

    const loadedCard = nameInsightsCardLoader.get();
    if (loadedCard) {
      insightsLoadToken += 1;
      pendingHighlightName = null;
      mountOrSelectPodiumInsights(name, loadedCard.createNameInsightsCard, temporaryFocusAnchor);
      return;
    }

    insightsLoadToken += 1;
    const requestToken = insightsLoadToken;
    pendingHighlightName = name;
    activeHighlightName = name;
    renderPodiumInsightsLoading();
    podiumInsightsSlot.hidden = false;
    syncInspectButtons();
    scrollPodiumInsightsIntoView();

    // Start shard preloading concurrently with the insights card chunk on uncached clicks
    const preloadTargetShard = (dataMod: typeof import("../../../data/nameInsights")): void => {
      if (country === DEFAULT_COUNTRY_CODE) {
        dataMod.preloadNameInsights(name);
      } else {
        dataMod.preloadNameInsights(name, country);
      }
    };
    const loadedInsightsData = nameInsightsDataLoader.get();
    if (loadedInsightsData) {
      preloadTargetShard(loadedInsightsData);
    } else {
      void nameInsightsDataLoader
        .load()
        .then((dataMod) => {
          if (podiumDisposed || requestToken !== insightsLoadToken) return;
          preloadTargetShard(dataMod);
        })
        .catch(() => {
          // benign-catch: best-effort shard preload; insights card handles explicit loadNameInsights errors
        });
    }

    void nameInsightsCardLoader
      .load()
      .then((mod) => {
        if (
          podiumDisposed ||
          requestToken !== insightsLoadToken ||
          podiumInsightsSlot.hidden ||
          !pendingHighlightName
        ) {
          return;
        }
        const targetName = pendingHighlightName;
        pendingHighlightName = null;
        offlineFailedHighlightName = null;
        mountOrSelectPodiumInsights(targetName, mod.createNameInsightsCard, temporaryFocusAnchor);
      })
      .catch(() => {
        // benign-catch: podium insights card load failure handled via inline error state
        if (
          podiumDisposed ||
          requestToken !== insightsLoadToken ||
          podiumInsightsSlot.hidden ||
          !pendingHighlightName
        ) {
          return;
        }
        const failedName = pendingHighlightName;
        pendingHighlightName = null;
        activeHighlightName = failedName;
        const offline = isBrowserOffline();
        offlineFailedHighlightName = offline ? failedName : null;
        renderPodiumInsightsError(failedName, temporaryFocusAnchor, offline);
        syncInspectButtons();
      });
  };

  const handleWindowOnline = (): void => {
    if (
      podiumDisposed ||
      podiumInsightsSlot.hidden ||
      !offlineFailedHighlightName ||
      offlineFailedHighlightName !== activeHighlightName
    ) {
      return;
    }
    const failedName = offlineFailedHighlightName;
    offlineFailedHighlightName = null;
    inspectHighlightName(failedName, { forceRetry: true });
  };

  if (typeof window !== "undefined") {
    window.addEventListener("online", handleWindowOnline);
  }

  const buildInspectButton = (name: string, kind: "rarest" | "most_common"): HTMLButtonElement => {
    const btn = el(
      "button",
      {
        className: "",
        attrs: {
          type: "button",
          "aria-expanded": "false",
          "aria-controls": "podium-insights-slot",
          "aria-label": countryMeta.formatInsightsButtonAriaLabel(name),
        },
        dataset: {
          podiumInspectName: name,
          podiumHighlightInspect: kind,
        },
        on: {
          click: () => {
            inspectHighlightName(name);
          },
        },
      },
      icon(ChartColumn, "w-3.5 h-3.5 shrink-0"),
      el("span", { text: countryMeta.insightsButtonLabel }),
    );
    highlightInspectButtons.push({ name, button: btn });
    return btn;
  };

  return {
    slot: podiumInsightsSlot,
    rarestName,
    mostCommonName,
    buildInspectButton,
    syncInspectButtons,
    dispose: () => {
      podiumDisposed = true;
      offlineFailedHighlightName = null;
      insightsLoadToken += 1;
      if (typeof window !== "undefined") {
        window.removeEventListener("online", handleWindowOnline);
      }
      podiumInsightsHandle?.dispose();
      podiumInsightsHandle = null;
    },
  };
}
