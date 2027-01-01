/**
 * Home Screen (`screen === "home"`).
 *
 * Thin coordinator composing sub-modules under `./home/`:
 * - `joinCard.ts`: join-by-code form, nickname/avatar controls, deep-link recovery & error patching
 * - `startCard.ts`: Solo Quick Play, Create Host Room, solo career strip & solo checkpoint strip
 * - `dailyCard.ts`: Daily Challenge card, pending deep-link challenge banner & rollover timer
 * - `resumeBanners.ts`: saved host/player session resume banners & imported rule-preset banner
 */

import { Download, Search, Sparkles } from "lucide";
import { getCountryBootMeta } from "@/data/countryBootMeta";
import { NAMES_DB_COUNT } from "@/data/namesMeta";
import { t } from "@/i18n";
import type { RulePresetDeepLink } from "@/network/rulePresets";
import type { SoloCareerStats } from "@/network/storage";
import type { DailyChallengeDeepLink, SoloChallengeDeepLink } from "@/network/url";
import {
  DEFAULT_COUNTRY_CODE,
  GAME_COUNTRIES,
  type GameCountry,
  type PlayerAvatar,
  resolveGameCountry,
} from "@/types";
import { announcePolite } from "../announcer";
import { isIosInstallMode } from "../deferredPwaInstall";
import { el, formatNumber, icon, renderCountryLabel, transferFocusIfContained } from "../dom";
import { dailyChallengeBannerLoader } from "../loaders/componentLoaders";
import type { PwaInstallMode } from "../pwaInstall";
import type { HomeJoinErrorField } from "../sessionTypes";
import type { OfflinePackReadinessByCountry } from "../shell/offlinePack";
import { createHomeDailyCard, type HomeDailyChallengeState } from "./home/dailyCard";
import {
  createHomeJoinCard,
  type HomeJoinOptions,
  type HomeJoinStatusOptions,
} from "./home/joinCard";
import {
  createHomeResumeBanners,
  type ResumeHostSessionInfo,
  type ResumeSessionInfo,
} from "./home/resumeBanners";
import { createHomeStartCard, type HomeSoloCheckpointInfo } from "./home/startCard";

interface HomeScreenCallbacks {
  onSoloQuickPlay: (nickname?: string) => void;
  onResumeSoloCheckpoint?: () => void;
  onDiscardSoloCheckpoint?: () => void;
  onStartDailyChallenge?: () => void;
  onResumeDailyChallenge?: () => void;
  onResumeArchiveDailyChallenge?: (dateKey: string) => void;
  onDiscardDailyCheckpoint?: () => void;
  onAcceptDailyChallenge?: (challenge: DailyChallengeDeepLink) => void;
  onDismissDailyChallenge?: () => void;
  onAcceptSoloChallenge?: (challenge: SoloChallengeDeepLink) => void;
  onDismissSoloChallenge?: () => void;
  onHostImportedPreset?: (preset: RulePresetDeepLink) => void;
  onImportedPresetSaveResult?: (saved: boolean, toastMessage: string | null) => void;
  onDismissImportedPreset?: () => void;
  onViewDailySummary?: () => void;
  onOpenDailyHub?: () => void;
  onDailyRollover?: () => void;
  onCreateHostRoom: () => void;
  onCountryChange?: (country: GameCountry) => void;
  onJoinRoom: (
    roomCode: string,
    nickname: string,
    avatar?: PlayerAvatar,
    options?: HomeJoinOptions,
  ) => void;
  onNicknameChange?: (nickname: string) => void;
  onAvatarChange?: (avatar: PlayerAvatar) => void;
  onNotify?: (message: string) => void;
  onClearDeepLink: () => void;
  onResumeSession?: (roomCode: string, nickname: string) => void;
  onDismissResumeSession?: () => void;
  onResumeHostSession?: () => void;
  onDismissResumeHostSession?: () => void;
  onExploreNames?: () => void;
  onInstallClick?: () => void;
}

interface HomeScreenState {
  initialRoomCode: string;
  initialNickname: string;
  initialAvatar?: PlayerAvatar;
  isDeepLinked: boolean;
  hideRoomCode?: boolean;
  isJoining: boolean;
  errorMessage: string;
  errorField?: HomeJoinErrorField;
  canSpectate?: boolean;
  spectatorCount?: number;
  resumeSession?: ResumeSessionInfo | null;
  resumeHostSession?: ResumeHostSessionInfo | null;
  soloCheckpoint?: HomeSoloCheckpointInfo | null;
  soloCareerStats?: SoloCareerStats | null;
  dailyChallenge?: HomeDailyChallengeState | null;
  pendingDailyChallenge?: DailyChallengeDeepLink | null;
  pendingDailyChallengeCompleted?: boolean;
  pendingSoloChallenge?: SoloChallengeDeepLink | null;
  pendingRulePreset?: RulePresetDeepLink | null;
  pendingRulePresetSaved?: boolean;
  dbCount?: number;
  selectedCountry?: GameCountry;
  isOffline?: boolean;
  offlinePackReady?: boolean;
  offlinePackReadiness?: OfflinePackReadinessByCountry;
  installMode?: PwaInstallMode;
}

export interface HomeScreenView {
  element: HTMLElement;
  updateJoinStatus: (
    isJoining: boolean,
    errorMessage: string,
    errorField?: HomeJoinErrorField,
    options?: HomeJoinStatusOptions,
  ) => void;
  setOffline: (offline: boolean) => void;
  setOfflinePackReady: (ready: boolean) => void;
  setOfflinePackReadiness: (readiness: OfflinePackReadinessByCountry) => void;
  setInstallMode: (mode: PwaInstallMode) => void;
  clearResumeSession: () => void;
  clearDeepLink: (options?: { preserveRoomCode?: boolean }) => void;
  focusPrimaryInput: () => void;
  dispose?: () => void;
}

export function createHomeScreen(
  initial: HomeScreenState,
  callbacks: HomeScreenCallbacks,
): HomeScreenView {
  const initialDeepLinked = initial.isDeepLinked && Boolean(initial.initialRoomCode);
  let activeCountry: GameCountry = resolveGameCountry(initial.selectedCountry);
  let isOffline = Boolean(initial.isOffline);

  let soloBtnRef: HTMLButtonElement | null = null;
  let createHostBtnRef: HTMLButtonElement | null = null;
  let resumeBannersRef: ReturnType<typeof createHomeResumeBanners> | null = null;

  const getFocusFallbacks = (): ReadonlyArray<HTMLElement | null> => [
    soloBtnRef,
    joinCardView.roomInput,
    joinCardView.nickInput,
  ];

  const joinCardView = createHomeJoinCard({
    initialRoomCode: initial.initialRoomCode,
    initialNickname: initial.initialNickname,
    initialAvatar: initial.initialAvatar,
    initialDeepLinked,
    hideRoomCode: Boolean(initial.hideRoomCode),
    initialIsJoining: initial.isJoining,
    initialIsOffline: isOffline,
    getFocusFallbacks,
    onJoinRoom: callbacks.onJoinRoom,
    onCreateHostRoom: callbacks.onCreateHostRoom,
    onNicknameChange: callbacks.onNicknameChange,
    onAvatarChange: callbacks.onAvatarChange,
    onNotify: callbacks.onNotify,
    onClearDeepLink: callbacks.onClearDeepLink,
    onJoiningChange: (joining) => {
      resumeBannersRef?.setOnlineState(joining, isOffline);
    },
  });

  const startCardView = createHomeStartCard({
    activeCountry,
    deepLinked: initialDeepLinked,
    initialOfflinePackReady: initial.offlinePackReady,
    initialOfflinePackReadiness: initial.offlinePackReadiness,
    soloCareerStats: initial.soloCareerStats,
    soloCheckpoint: initial.soloCheckpoint,
    getTrimmedNickname: joinCardView.getTrimmedNickname,
    getFocusFallbacks,
    onSoloQuickPlay: callbacks.onSoloQuickPlay,
    onCreateHostRoom: callbacks.onCreateHostRoom,
    onSwitchCountry: (code) => {
      selectCountry(code);
    },
    onResumeSoloCheckpoint: callbacks.onResumeSoloCheckpoint,
    onDiscardSoloCheckpoint: callbacks.onDiscardSoloCheckpoint,
  });
  soloBtnRef = startCardView.soloBtn;
  createHostBtnRef = startCardView.createHostBtn;

  // Hero Header & Country Selector
  const defaultDbCount = initial.dbCount ?? NAMES_DB_COUNT;

  const getBadgeText = (country: GameCountry): string => {
    const desc = getCountryBootMeta(country);
    const count = formatNumber(country === DEFAULT_COUNTRY_CODE ? defaultDbCount : desc.nameCount);
    return t(desc.badgeKey, { count });
  };

  const getTaglineText = (country: GameCountry): string =>
    t(getCountryBootMeta(country).taglineKey);

  const getCountryShortText = (country: GameCountry): string =>
    t(getCountryBootMeta(country).shortKey);

  const heroBadgeText = el("span", {
    id: "home-dataset-badge-text",
    text: getBadgeText(activeCountry),
  });

  const heroTagline = el("p", {
    id: "home-tagline",
    className: "text-slate-200 text-base sm:text-lg max-w-md mx-auto leading-relaxed",
    text: getTaglineText(activeCountry),
  });

  const countryButtons = new Map<GameCountry, HTMLButtonElement>();
  const homeCountryPillClass = (selected: boolean): string =>
    selected
      ? "min-h-[44px] px-4 rounded-xl bg-amber-400 text-slate-950 font-black text-sm shadow transition inline-flex items-center justify-center gap-1.5"
      : "min-h-[44px] px-4 rounded-xl text-slate-200 hover:text-white hover:bg-white/5 font-bold text-sm transition inline-flex items-center justify-center gap-1.5";

  const syncHomeCountryUi = (): void => {
    heroBadgeText.textContent = getBadgeText(activeCountry);
    heroTagline.textContent = getTaglineText(activeCountry);
    for (const [code, btn] of countryButtons) {
      const selected = code === activeCountry;
      btn.className = homeCountryPillClass(selected);
      btn.setAttribute("aria-pressed", String(selected));
    }
  };

  const selectCountry = (code: GameCountry): void => {
    if (activeCountry === code) return;
    activeCountry = code;
    syncHomeCountryUi();
    startCardView.setActiveCountry(code);
    callbacks.onCountryChange?.(code);
    announcePolite(t("country.selectedAnnouncement", { country: getCountryShortText(code) }));
  };

  const countrySelector = el(
    "div",
    {
      id: "home-country-selector",
      className:
        "inline-flex items-center gap-1 p-1 rounded-2xl bg-slate-950/75 border border-white/15 shadow-inner",
      attrs: { role: "group", "aria-label": t("country.selectorAria") },
    },
    ...GAME_COUNTRIES.map((code) => {
      const selected = code === activeCountry;
      const flag = getCountryBootMeta(code).flag;
      const btn = el(
        "button",
        {
          id: `btn-home-country-${code}`,
          className: homeCountryPillClass(selected),
          attrs: {
            type: "button",
            "aria-pressed": String(selected),
          },
          dataset: { homeCountry: code },
          on: {
            click: () => {
              selectCountry(code);
            },
          },
        },
        renderCountryLabel({ flag, shortLabel: getCountryShortText(code) }),
      );
      countryButtons.set(code, btn);
      return btn;
    }),
  );

  const homeExploreNamesBtn = el(
    "button",
    {
      id: "btn-home-explore-names",
      className:
        "min-h-[44px] min-w-[44px] px-4 rounded-2xl glass-pill bg-slate-900/75 hover:bg-slate-800/90 border border-amber-400/35 hover:border-amber-300/60 text-slate-100 text-xs sm:text-sm font-bold inline-flex items-center justify-center gap-2 transition",
      attrs: {
        type: "button",
      },
      on: {
        click: () => {
          callbacks.onExploreNames?.();
        },
      },
    },
    icon(Search, "w-4 h-4 text-amber-300 shrink-0"),
    el("span", { text: t("nav.exploreNames") }),
  );

  const hero = el(
    "header",
    { className: "text-center space-y-3.5 pt-2 pb-1" },
    el(
      "div",
      {
        id: "home-dataset-badge",
        className:
          "inline-flex items-center gap-2 px-4 py-1.5 rounded-full bg-amber-400/15 border border-amber-400/35 text-amber-200 text-xs sm:text-sm font-bold",
      },
      icon(Sparkles, "w-4 h-4 text-amber-300"),
      heroBadgeText,
    ),
    el("h1", {
      className: "brand-wordmark text-5xl sm:text-6xl font-black tracking-tight leading-none",
      text: "Namesis",
      attrs: { dir: "ltr" },
    }),
    heroTagline,
    el(
      "div",
      { className: "flex flex-wrap items-center justify-center gap-2.5 pt-0.5" },
      countrySelector,
      homeExploreNamesBtn,
    ),
  );

  const resumeBannersView = createHomeResumeBanners({
    deepLinked: initialDeepLinked,
    hideRoomCode: Boolean(initial.hideRoomCode),
    resumeSession: initial.resumeSession,
    resumeHostSession: initial.resumeHostSession,
    pendingRulePreset: initial.pendingRulePreset,
    pendingRulePresetSaved: initial.pendingRulePresetSaved,
    getFocusFallbacks,
    getPresetFocusFallbacks: () => [
      createHostBtnRef,
      soloBtnRef,
      joinCardView.roomInput,
      joinCardView.nickInput,
    ],
    onJoinRoom: callbacks.onJoinRoom,
    onResumeSession: callbacks.onResumeSession,
    onDismissResumeSession: callbacks.onDismissResumeSession,
    onResumeHostSession: callbacks.onResumeHostSession,
    onDismissResumeHostSession: callbacks.onDismissResumeHostSession,
    onHostImportedPreset: callbacks.onHostImportedPreset,
    onImportedPresetSaveResult: callbacks.onImportedPresetSaveResult,
    onDismissImportedPreset: callbacks.onDismissImportedPreset,
  });
  resumeBannersRef = resumeBannersView;

  const soloChallengeBannerEl = initial.pendingSoloChallenge
    ? (dailyChallengeBannerLoader.get()?.createSoloChallengeBanner({
        challenge: initial.pendingSoloChallenge,
        onAccept: (c: SoloChallengeDeepLink) => callbacks.onAcceptSoloChallenge?.(c),
        onDismiss: (bannerEl: HTMLElement) => {
          transferFocusIfContained(bannerEl, ...getFocusFallbacks());
          callbacks.onDismissSoloChallenge?.();
        },
      }) ?? null)
    : null;

  const dailyCardView = createHomeDailyCard({
    deepLinked: initialDeepLinked,
    dailyChallenge: initial.dailyChallenge,
    pendingDailyChallenge: initial.pendingDailyChallenge,
    pendingDailyChallengeCompleted: initial.pendingDailyChallengeCompleted,
    getFocusFallbacks,
    onStartDailyChallenge: callbacks.onStartDailyChallenge,
    onResumeDailyChallenge: callbacks.onResumeDailyChallenge,
    onResumeArchiveDailyChallenge: callbacks.onResumeArchiveDailyChallenge,
    onDiscardDailyCheckpoint: callbacks.onDiscardDailyCheckpoint,
    onAcceptDailyChallenge: callbacks.onAcceptDailyChallenge,
    onDismissDailyChallenge: callbacks.onDismissDailyChallenge,
    onViewDailySummary: callbacks.onViewDailySummary,
    onOpenDailyHub: callbacks.onOpenDailyHub,
    onDailyRollover: callbacks.onDailyRollover,
  });

  const cardsGrid = el(
    "div",
    { className: "grid grid-cols-1 md:grid-cols-2 gap-5 items-start" },
    initialDeepLinked ? joinCardView.element : startCardView.element,
    initialDeepLinked ? startCardView.element : joinCardView.element,
  );

  const initialInstallMode: PwaInstallMode = initial.installMode ?? "none";

  const homeInstallBtn = el(
    "button",
    {
      id: "btn-home-install",
      className:
        "min-h-[44px] min-w-[44px] px-4 py-2 rounded-2xl glass-pill bg-slate-900/75 hover:bg-slate-800/90 border border-indigo-400/35 hover:border-indigo-300/60 text-slate-100 text-xs sm:text-sm font-bold inline-flex items-center justify-center gap-2 transition",
      attrs: {
        type: "button",
        "aria-label": isIosInstallMode(initialInstallMode)
          ? t("pwa.homeBtnIosAria")
          : t("pwa.homeBtnAria"),
      },
      dataset: { installMode: initialInstallMode },
      on: {
        click: () => {
          callbacks.onInstallClick?.();
        },
      },
    },
    icon(Download, "w-4 h-4 text-indigo-300 shrink-0"),
    el("span", {}, t("pwa.homeBtnPrefix"), el("bdi", { attrs: { dir: "ltr" }, text: "Namesis" })),
  );

  const homeInstallBar = el(
    "div",
    {
      id: "home-install-bar",
      className: "flex justify-center pt-1",
      attrs: { hidden: initialInstallMode === "none" },
    },
    homeInstallBtn,
  );

  const main = el(
    "div",
    {
      className:
        "relative z-10 flex-1 w-full max-w-4xl mx-auto px-4 pt-2 safe-bottom-clearance flex flex-col gap-4 sm:gap-5",
    },
    hero,
    resumeBannersView.importedPresetBanner,
    resumeBannersView.resumeHostBanner,
    resumeBannersView.resumeBanner,
    soloChallengeBannerEl,
    initialDeepLinked ? null : dailyCardView.element,
    cardsGrid,
    initialDeepLinked ? dailyCardView.element : null,
    homeInstallBar,
  );

  const syncOfflineState = (): void => {
    joinCardView.setOffline(isOffline);
    startCardView.setOffline(isOffline);
    resumeBannersView.setOnlineState(joinCardView.isJoining(), isOffline);
    main.dataset.offline = String(isOffline);
  };

  const setOffline = (offline: boolean): void => {
    isOffline = offline;
    syncOfflineState();
  };

  const setOfflinePackReady = (ready: boolean): void => {
    startCardView.setOfflinePackReady(ready);
  };

  const setOfflinePackReadiness = (readiness: OfflinePackReadinessByCountry): void => {
    startCardView.setOfflinePackReadiness(readiness);
  };

  const setInstallMode = (mode: PwaInstallMode): void => {
    const visible = mode !== "none";
    if (!visible) {
      transferFocusIfContained(homeInstallBar, ...getFocusFallbacks());
    }
    homeInstallBar.hidden = !visible;
    homeInstallBtn.dataset.installMode = mode;
    homeInstallBtn.setAttribute(
      "aria-label",
      isIosInstallMode(mode) ? t("pwa.homeBtnIosAria") : t("pwa.homeBtnAria"),
    );
  };

  joinCardView.updateJoinStatus(
    initial.isJoining,
    initial.errorMessage,
    initial.errorField ?? null,
    {
      canSpectate: initial.canSpectate,
      spectatorCount: initial.spectatorCount,
    },
  );
  syncOfflineState();

  return {
    element: main,
    updateJoinStatus: joinCardView.updateJoinStatus,
    setOffline,
    setOfflinePackReady,
    setOfflinePackReadiness,
    setInstallMode,
    clearResumeSession: resumeBannersView.clearResumeSession,
    clearDeepLink: joinCardView.clearDeepLink,
    focusPrimaryInput: joinCardView.focusPrimaryInput,
    dispose: () => {
      joinCardView.dispose();
      dailyCardView.dispose();
    },
  };
}
