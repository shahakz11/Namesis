/**
 * Home screen Solo Quick Play & Create Party Room card, including the lazy
 * solo career stats strip and solo checkpoint resume strip.
 */

import { Bot, Crown, WifiOff } from "lucide";
import {
  getLocale,
  isDeferredEnglishCatalogLoaded,
  isDeferredHebrewCatalogLoaded,
  t,
} from "@/i18n";
import type { SoloCareerStats } from "@/network/storage/soloStats";
import { DEFAULT_COUNTRY_CODE, GAME_COUNTRIES, type GameCountry } from "@/types";
import type { HomeSoloCheckpointInfo } from "../../components/dailyArchiveResumeStrip";
import { el, icon, setDisabledPreservingFocus, transferFocusIfContained } from "../../dom";
import {
  dailyArchiveResumeStripLoader,
  soloCareerStripLoader,
} from "../../loaders/componentLoaders";
import type { OfflinePackReadinessByCountry } from "../../shell/offlinePack";

export type { HomeSoloCheckpointInfo };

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
    : (Object.fromEntries(
        GAME_COUNTRIES.map((code) => [
          code,
          activeCountry === code && Boolean(options.initialOfflinePackReady),
        ]),
      ) as OfflinePackReadinessByCountry);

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
    const canRecoverWithIl =
      activeCountry !== DEFAULT_COUNTRY_CODE &&
      !activeReady &&
      readinessByCountry[DEFAULT_COUNTRY_CODE];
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
  let soloResumeStrip: HTMLElement | null = null;
  if (soloCheckpointInfo) {
    const soloResumeOpts = {
      soloCheckpointInfo,
      getFocusFallbacks: options.getFocusFallbacks,
      onResume: options.onResumeSoloCheckpoint,
      onDiscard: options.onDiscardSoloCheckpoint,
    };
    const cachedResumeMod = dailyArchiveResumeStripLoader.get();
    const needsDeferredCatalog =
      (getLocale() === "he" && !isDeferredHebrewCatalogLoaded()) ||
      (getLocale() === "en" && !isDeferredEnglishCatalogLoaded());
    if (cachedResumeMod && !needsDeferredCatalog) {
      soloResumeStrip = cachedResumeMod.createSoloResumeStrip(soloResumeOpts);
    } else {
      const resumePlaceholder = el("div", {
        id: "home-solo-resume-strip-slot",
        attrs: { hidden: true },
      });
      soloResumeStrip = resumePlaceholder;
      void dailyArchiveResumeStripLoader
        .load()
        .then((mod) => {
          if (!resumePlaceholder.isConnected) return;
          resumePlaceholder.replaceWith(mod.createSoloResumeStrip(soloResumeOpts));
        })
        .catch(() => {
          // benign-catch: non-critical solo resume strip chunk; keep Home interactive
        });
    }
  }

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
