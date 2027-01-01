/**
 * Home screen Solo Quick Play & Create Party Room card, including the lazy
 * solo career stats strip and solo checkpoint resume strip.
 */

import { Bot, Clock, Crown, RotateCcw, WifiOff } from "lucide";
import {
  getLocale,
  isDeferredEnglishCatalogLoaded,
  isDeferredHebrewCatalogLoaded,
  t,
} from "@/i18n";
import type { SoloCareerStats } from "@/network/storage";
import type { GameCountry } from "@/types";
import {
  decorativeSeparator,
  el,
  formatNumber,
  icon,
  setDisabledPreservingFocus,
  transferFocusIfContained,
} from "../../dom";
import { soloCareerStripLoader } from "../../loaders/componentLoaders";
import type { OfflinePackReadinessByCountry } from "../../shell/offlinePack";

export interface HomeSoloCheckpointInfo {
  round: number;
  roundsCount: number;
  score: number;
  roundRemainingMs: number;
}

interface HomeStartCardOptions {
  activeCountry: GameCountry;
  deepLinked: boolean;
  initialOfflinePackReady?: boolean;
  initialOfflinePackReadiness?: OfflinePackReadinessByCountry;
  soloCareerStats?: SoloCareerStats | null;
  soloCheckpoint?: HomeSoloCheckpointInfo | null;
  getTrimmedNickname: () => string;
  getFocusFallbacks: () => ReadonlyArray<HTMLElement | null>;
  onSoloQuickPlay: (nickname?: string) => void;
  onCreateHostRoom: () => void;
  onSwitchCountry?: (country: GameCountry) => void;
  onResumeSoloCheckpoint?: () => void;
  onDiscardSoloCheckpoint?: () => void;
}

interface HomeStartCardView {
  element: HTMLElement;
  soloBtn: HTMLButtonElement;
  createHostBtn: HTMLButtonElement;
  setOffline: (offline: boolean) => void;
  setOfflinePackReady: (ready: boolean) => void;
  setOfflinePackReadiness: (readiness: OfflinePackReadinessByCountry) => void;
  setActiveCountry: (country: GameCountry) => void;
}

export function createHomeStartCard(options: HomeStartCardOptions): HomeStartCardView {
  const soloBtn = el(
    "button",
    {
      id: "btn-solo-quick-play",
      className:
        "w-full min-h-[56px] rounded-2xl btn-primary-glow text-white font-black text-base sm:text-lg px-5 inline-flex items-center justify-center gap-2.5",
      attrs: { type: "button" },
      on: {
        click: () => {
          const trimmedNick = options.getTrimmedNickname();
          options.onSoloQuickPlay(trimmedNick || undefined);
        },
      },
    },
    icon(Bot, "w-5 h-5"),
    el("span", { text: t("home.soloQuickPlayBtn") }),
  );

  const createHostBtn = el(
    "button",
    {
      id: "btn-create-room",
      className:
        "w-full min-h-[52px] rounded-2xl bg-slate-800/85 hover:bg-slate-700/85 disabled:opacity-45 disabled:cursor-not-allowed border border-slate-600/70 text-white font-bold text-base px-5 inline-flex items-center justify-center gap-2.5 transition",
      attrs: { type: "button" },
      on: { click: () => options.onCreateHostRoom() },
    },
    icon(Crown, "w-5 h-5 text-amber-300"),
    el("span", { text: t("home.createRoomBtn") }),
  );

  let activeCountry: GameCountry = options.activeCountry;
  let readinessByCountry: OfflinePackReadinessByCountry = options.initialOfflinePackReadiness
    ? { ...options.initialOfflinePackReadiness }
    : {
        IL: activeCountry === "IL" && Boolean(options.initialOfflinePackReady),
        US: activeCountry === "US" && Boolean(options.initialOfflinePackReady),
      };

  const partyOfflineNoticeText = el("span");

  const switchToIlBtn = el(
    "button",
    {
      id: "btn-home-offline-switch-il",
      className:
        "self-start min-h-[44px] px-3.5 py-2 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-black text-xs sm:text-sm inline-flex items-center justify-center gap-1.5 shadow transition",
      attrs: { type: "button", hidden: true },
      on: {
        click: () => {
          transferFocusIfContained(switchToIlBtn, ...options.getFocusFallbacks());
          options.onSwitchCountry?.("IL");
        },
      },
    },
    el("span", { text: t("offPSwitchIl") }),
  );

  const partyOfflineNotice = el(
    "div",
    {
      id: "home-party-offline-notice",
      className:
        "rounded-2xl border border-amber-400/40 bg-amber-500/12 px-3.5 py-2.5 text-xs sm:text-sm font-semibold text-amber-200 flex items-start gap-2 leading-relaxed",
      attrs: { hidden: true },
      dataset: {
        homeOfflineNotice: "party",
        offlinePackReady: String(readinessByCountry[activeCountry]),
      },
    },
    icon(WifiOff, "w-4 h-4 text-amber-300 shrink-0 mt-0.5"),
    el(
      "div",
      { className: "flex flex-col gap-2 min-w-0 flex-1" },
      partyOfflineNoticeText,
      switchToIlBtn,
    ),
  );

  const syncOfflineNotice = (): void => {
    const activeReady = readinessByCountry[activeCountry];
    const canRecoverWithIl = activeCountry === "US" && !activeReady && readinessByCountry.IL;
    partyOfflineNotice.dataset.offlinePackReady = String(activeReady);
    partyOfflineNoticeText.textContent = activeReady
      ? t("offP")
      : canRecoverWithIl
        ? t("offPUsInc")
        : t("offPInc");
    if (!canRecoverWithIl && !switchToIlBtn.hidden) {
      transferFocusIfContained(switchToIlBtn, ...options.getFocusFallbacks());
    }
    switchToIlBtn.hidden = !canRecoverWithIl;
  };
  syncOfflineNotice();

  let soloStatsStrip: HTMLElement | null = null;
  if (options.soloCareerStats && options.soloCareerStats.gamesPlayed >= 1) {
    const careerStats = options.soloCareerStats;
    const stripOpts = { id: "home-solo-stats-strip", country: options.activeCountry };
    const cachedStripMod = soloCareerStripLoader.get();
    const needsDeferredCatalog =
      (getLocale() === "he" && !isDeferredHebrewCatalogLoaded()) ||
      (getLocale() === "en" && !isDeferredEnglishCatalogLoaded());
    if (cachedStripMod && !needsDeferredCatalog) {
      soloStatsStrip = cachedStripMod.createSoloCareerStrip(careerStats, stripOpts);
    } else {
      const stripPlaceholder = el("div", {
        id: "home-solo-stats-strip-slot",
        attrs: { hidden: true },
      });
      soloStatsStrip = stripPlaceholder;
      void soloCareerStripLoader
        .load()
        .then((mod) => {
          if (!stripPlaceholder.isConnected) return;
          stripPlaceholder.replaceWith(mod.createSoloCareerStrip(careerStats, stripOpts));
        })
        .catch(() => {
          // benign-catch: non-critical career strip chunk; ignore transient load failures
        });
    }
  }

  const soloCheckpointInfo = !options.deepLinked ? (options.soloCheckpoint ?? null) : null;
  const soloResumeStrip = soloCheckpointInfo
    ? el(
        "div",
        {
          id: "home-solo-resume-strip",
          className:
            "rounded-2xl bg-slate-950/55 border border-fuchsia-400/35 px-3.5 py-3 flex flex-col gap-2.5",
        },
        el(
          "div",
          { className: "flex flex-wrap items-center justify-between gap-2" },
          el(
            "div",
            { className: "flex items-center gap-2 min-w-0" },
            el("span", {
              className: "text-xs font-extrabold text-fuchsia-200",
              text: t("home.soloResumeHeading"),
            }),
            el("span", {
              id: "home-solo-resume-round",
              className:
                "inline-flex items-center px-2 py-0.5 rounded-full bg-fuchsia-500/15 border border-fuchsia-400/35 text-fuchsia-200 text-[11px] font-bold tabular-nums shrink-0",
              text: t("home.dailyRoundBadge", {
                round: soloCheckpointInfo.round,
                total: soloCheckpointInfo.roundsCount,
              }),
            }),
          ),
          el(
            "div",
            { className: "flex items-center gap-1.5 text-xs shrink-0" },
            el("span", {
              id: "home-solo-resume-score",
              className: "font-black text-amber-300 tabular-nums",
              text: t("count.points", { score: formatNumber(soloCheckpointInfo.score) }),
            }),
            decorativeSeparator(""),
            el(
              "span",
              {
                className: "inline-flex items-center gap-1 text-[11px] font-medium text-slate-300",
              },
              icon(Clock, "w-3 h-3 text-slate-400 shrink-0"),
              el("span", { text: t("home.dailyTimerPaused") }),
            ),
          ),
        ),
        el(
          "div",
          { className: "flex items-center gap-2" },
          el(
            "button",
            {
              id: "btn-resume-solo",
              className:
                "flex-1 min-h-[44px] rounded-xl bg-emerald-400 hover:bg-emerald-300 text-slate-950 font-black text-xs sm:text-sm px-3.5 inline-flex items-center justify-center gap-1.5 transition",
              attrs: { type: "button" },
              on: {
                click: () => {
                  options.onResumeSoloCheckpoint?.();
                },
              },
            },
            icon(RotateCcw, "w-4 h-4 shrink-0"),
            el("span", { text: t("home.soloResumeBtn") }),
          ),
          el(
            "button",
            {
              id: "btn-discard-solo-checkpoint",
              className:
                "min-h-[44px] px-3.5 rounded-xl bg-slate-900/80 hover:bg-slate-800 border border-white/15 text-slate-200 hover:text-white text-xs font-bold inline-flex items-center justify-center transition",
              attrs: {
                type: "button",
                "aria-label": t("home.soloDiscardAria"),
              },
              on: {
                click: () => {
                  transferFocusIfContained(soloResumeStrip, ...options.getFocusFallbacks());
                  options.onDiscardSoloCheckpoint?.();
                },
              },
            },
            el("span", { text: t("home.soloDiscardBtn") }),
          ),
        ),
      )
    : null;

  const element = el(
    "section",
    {
      className: "glass-card-highlight rounded-3xl p-5 sm:p-6 flex flex-col gap-4",
    },
    el(
      "div",
      { className: "space-y-3" },
      el(
        "div",
        { className: "space-y-1 text-start" },
        el("h2", {
          className: "text-lg sm:text-xl font-black text-white",
          text: t("home.quickPlayHeading"),
        }),
        el("p", {
          className: "text-sm text-slate-300",
          text: t("home.quickPlayDesc"),
        }),
      ),
      soloStatsStrip,
      soloResumeStrip,
    ),
    el("div", { className: "flex flex-col gap-3.5" }, soloBtn, createHostBtn, partyOfflineNotice),
  );

  return {
    element,
    soloBtn,
    createHostBtn,
    setOffline: (offline: boolean) => {
      setDisabledPreservingFocus(createHostBtn, offline, ...options.getFocusFallbacks());
      if (offline) {
        createHostBtn.setAttribute("aria-disabled", "true");
      } else {
        createHostBtn.removeAttribute("aria-disabled");
      }
      if (!offline && !partyOfflineNotice.hidden) {
        transferFocusIfContained(partyOfflineNotice, ...options.getFocusFallbacks());
      }
      partyOfflineNotice.hidden = !offline;
    },
    setOfflinePackReady: (ready: boolean) => {
      readinessByCountry = { ...readinessByCountry, [activeCountry]: ready };
      syncOfflineNotice();
    },
    setOfflinePackReadiness: (readiness: OfflinePackReadinessByCountry) => {
      readinessByCountry = { ...readiness };
      syncOfflineNotice();
    },
    setActiveCountry: (country: GameCountry) => {
      activeCountry = country;
      syncOfflineNotice();
    },
  };
}
