/**
 * Home screen Solo Quick Play & Create Party Room card, including the lazy
 * solo career stats strip and solo checkpoint resume strip.
 */

import { Bot, Crown, WifiOff } from "lucide";
import { getCountryBootMeta } from "@/data/countryBootMeta";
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
        "w-full min-h-[52px] rounded-2xl btn-primary-glow text-white font-black text-base sm:text-lg px-5 inline-flex items-center justify-center gap-2.5",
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
        "w-full min-h-[48px] rounded-2xl bg-slate-800/85 hover:bg-slate-700/85 disabled:opacity-45 disabled:cursor-not-allowed border border-slate-600/70 text-white font-bold text-base px-5 inline-flex items-center justify-center gap-2.5 transition",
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
  let fallbackCountry: GameCountry | null = null;

  const switchCountryBtn = el("button", {
    id: "btn-home-offline-switch-country",
    className:
      "self-start min-h-[44px] px-3.5 py-2 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-black text-xs sm:text-sm inline-flex items-center justify-center gap-1.5 shadow transition",
    attrs: { type: "button", hidden: true },
    on: {
      click: () => {
        if (!fallbackCountry) return;
        const target = fallbackCountry;
        transferFocusIfContained(switchCountryBtn, ...options.getFocusFallbacks());
        options.onSwitchCountry?.(target);
      },
    },
  });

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
      switchCountryBtn,
    ),
  );

  const syncOfflineNotice = (): void => {
    const activeReady = readinessByCountry[activeCountry];
    fallbackCountry = activeReady
      ? null
      : activeCountry !== DEFAULT_COUNTRY_CODE && readinessByCountry[DEFAULT_COUNTRY_CODE]
        ? DEFAULT_COUNTRY_CODE
        : (GAME_COUNTRIES.find((c) => c !== activeCountry && readinessByCountry[c]) ?? null);
    partyOfflineNotice.dataset.offlinePackReady = String(activeReady);
    if (fallbackCountry) {
      const locale = getLocale();
      const label = (c: GameCountry): string => getCountryBootMeta(c).bootCopy[locale].short;
      const fallback = label(fallbackCountry);
      partyOfflineNoticeText.textContent = t("offPC", { country: label(activeCountry), fallback });
      switchCountryBtn.textContent = t("offPS", { fallback });
      switchCountryBtn.dataset.fallbackCountry = fallbackCountry;
    } else {
      partyOfflineNoticeText.textContent = t(activeReady ? "offP" : "offPInc");
      delete switchCountryBtn.dataset.fallbackCountry;
      if (!switchCountryBtn.hidden) {
        transferFocusIfContained(switchCountryBtn, ...options.getFocusFallbacks());
      }
    }
    switchCountryBtn.hidden = !fallbackCountry;
  };
  syncOfflineNotice();

  const mountLazyStrip = <TMod>(
    loader: { get: () => TMod | null; load: () => Promise<TMod> },
    slotId: string,
    render: (mod: TMod) => HTMLElement,
  ): HTMLElement => {
    const cached = loader.get();
    const needsDeferred =
      getLocale() === "he" ? !isDeferredHebrewCatalogLoaded() : !isDeferredEnglishCatalogLoaded();
    if (cached && !needsDeferred) return render(cached);
    const slot = el("div", { id: slotId, attrs: { hidden: true } });
    void loader
      .load()
      .then((mod) => {
        if (slot.isConnected) slot.replaceWith(render(mod));
      })
      .catch(() => {
        // benign-catch: non-critical Home strip chunk; ignore transient load failures
      });
    return slot;
  };

  const careerStats = options.soloCareerStats;
  const soloStatsStrip =
    careerStats && careerStats.gamesPlayed >= 1
      ? mountLazyStrip(soloCareerStripLoader, "home-solo-stats-strip-slot", (mod) =>
          mod.createSoloCareerStrip(careerStats, {
            id: "home-solo-stats-strip",
            country: options.activeCountry,
          }),
        )
      : null;

  const soloCheckpointInfo = !options.deepLinked ? (options.soloCheckpoint ?? null) : null;
  const soloResumeStrip = soloCheckpointInfo
    ? mountLazyStrip(dailyArchiveResumeStripLoader, "home-solo-resume-strip-slot", (mod) =>
        mod.createSoloResumeStrip({
          soloCheckpointInfo,
          getFocusFallbacks: options.getFocusFallbacks,
          onResume: options.onResumeSoloCheckpoint,
          onDiscard: options.onDiscardSoloCheckpoint,
        }),
      )
    : null;

  const element = el(
    "section",
    {
      className: "glass-card-highlight rounded-3xl p-4 sm:p-5 flex flex-col gap-3.5",
    },
    el(
      "div",
      { className: "space-y-2.5" },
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
    el(
      "div",
      { className: "flex flex-col gap-2.5 mt-auto" },
      soloBtn,
      createHostBtn,
      partyOfflineNotice,
    ),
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
