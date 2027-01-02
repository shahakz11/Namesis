/**
 * Home Screen (`screen === "home"`).
 *
 * Thin coordinator composing sub-modules under `./home/`:
 * - `joinCard.ts`: join-by-code form, nickname/avatar controls, deep-link recovery & error patching
 * - `startCard.ts`: Solo Quick Play, Create Host Room, solo career strip & solo checkpoint strip
 * - `dailyCard.ts`: Daily Challenge card, pending deep-link challenge banner & rollover timer
 * - `resumeBanners.ts`: saved host/player session resume banners & imported rule-preset banner
 */

import { Download, Sparkles } from "lucide";
import { getCountryBootMeta } from "@/data/countryBootMeta";
import { NAMES_DB_COUNT } from "@/data/namesMeta";
import { getLocale, t } from "@/i18n";
import type { RulePresetDeepLink } from "@/network/rulePresets";
import type { SoloCareerStats } from "@/network/storage/soloStats";
import type { DailyChallengeDeepLink, SoloChallengeDeepLink } from "@/types";
import {
  DEFAULT_COUNTRY_CODE,
  GAME_COUNTRIES,
  type GameCountry,
  type PlayerAvatar,
  resolveGameCountry,
} from "@/types";
import { announcePolite } from "../announcer";
import {
  createCompactCountryPickerShell,
  createInlineCountryPicker,
  type InlineCountryPickerView,
} from "../components/countryPickerInline";
import { isIosInstallMode } from "../deferredPwaInstall";
import { el, formatNumber, icon, transferFocusIfContained } from "../dom";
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
import type { HomeRarityStripView } from "./home/rarityStrip";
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
  onInstallClick?: () => void;
  onOpenPrivacyNotice?: () => void;
  onDismissRarityStrip?: () => void;
  onOpenHowToPlay?: () => void;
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
  showRarityStrip?: boolean;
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

const HOME_PILL_BTN_CLASS = "glass-pill home-pill-btn";

export function createHomeScreen(
  initial: HomeScreenState,
  callbacks: HomeScreenCallbacks,
): HomeScreenView {
  const initialDeepLinked = initial.isDeepLinked && Boolean(initial.initialRoomCode);
  let activeCountry: GameCountry = resolveGameCountry(initial.selectedCountry);
  let isOffline = Boolean(initial.isOffline);
  let offlinePackReadiness: OfflinePackReadinessByCountry | undefined = initial.offlinePackReadiness
    ? { ...initial.offlinePackReadiness }
    : undefined;

  let soloBtnRef: HTMLButtonElement | null = null;
  let createHostBtnRef: HTMLButtonElement | null = null;
  let resumeBannersRef: ReturnType<typeof createHomeResumeBanners> | null = null;
  let rarityStripView: HomeRarityStripView | null = null;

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
    onSwitchCountry: (code) => selectCountry(code),
    onResumeSoloCheckpoint: callbacks.onResumeSoloCheckpoint,
    onDiscardSoloCheckpoint: callbacks.onDiscardSoloCheckpoint,
  });
  soloBtnRef = startCardView.soloBtn;
  createHostBtnRef = startCardView.createHostBtn;

  // Hero Header & Country Selector
  const defaultDbCount = initial.dbCount ?? NAMES_DB_COUNT;

  const heroBadgeText = el("span", { id: "home-dataset-badge-text" });
  const heroTagline = el("p", {
    id: "home-tagline",
    className: "home-tagline",
  });

  const syncHomeCountryUi = (): void => {
    const desc = getCountryBootMeta(activeCountry);
    const bootTokens = desc.bootCopy[getLocale()];
    heroBadgeText.textContent = t("country.homeBadge", {
      datasetName: bootTokens.badgeDatasetName,
      count: formatNumber(activeCountry === DEFAULT_COUNTRY_CODE ? defaultDbCount : desc.nameCount),
      badgeQualifier: bootTokens.badgeQualifier,
    });
    heroTagline.textContent = t("country.homeTagline", {
      taglineAdjective: bootTokens.taglineAdjective,
      taglineLocation: bootTokens.taglineLocation,
    });
    countryPicker.setSelected(activeCountry);
  };

  const selectCountry = (code: GameCountry): void => {
    if (activeCountry === code) return;
    activeCountry = code;
    syncHomeCountryUi();
    rarityStripView?.setCountry(code);
    startCardView.setActiveCountry(code);
    callbacks.onCountryChange?.(code);
    announcePolite(
      t("country.selectedAnnouncement", {
        country: getCountryBootMeta(code).bootCopy[getLocale()].short,
      }),
    );
  };

  let disposed = false;
  const activeLocale = getLocale();
  const countryPickerOptions = {
    id: "home-country-selector",
    ariaLabel: t("country.selectorAria"),
    countries: GAME_COUNTRIES.map((code) => {
      const m = getCountryBootMeta(code);
      return { code, flag: m.flag, shortLabel: m.bootCopy[activeLocale].short };
    }),
    selected: activeCountry,
    variant: "home" as const,
    datasetAttr: "homeCountry" as const,
    buttonIdPrefix: "btn-home-country",
    onChange: selectCountry,
  };
  let countryPicker: InlineCountryPickerView<GameCountry> =
    GAME_COUNTRIES.length >= 3
      ? createCompactCountryPickerShell(countryPickerOptions)
      : createInlineCountryPicker(countryPickerOptions);
  syncHomeCountryUi();
  const countrySelector = countryPicker.element;
  if (GAME_COUNTRIES.length >= 3) {
    void import("../components/countryPicker")
      .then(({ createCountryPicker }) => {
        if (disposed) return;
        const wasOpen = countryPicker.isOpen?.() ?? false;
        const hadFocus =
          typeof document !== "undefined" &&
          document.activeElement instanceof Node &&
          countryPicker.element.contains(document.activeElement);
        const next = createCountryPicker({
          ...countryPickerOptions,
          selected: activeCountry,
          enableSearch: true,
          isOffline,
          offlineReadiness: offlinePackReadiness,
        });
        countryPicker.element.replaceWith(next.element);
        countryPicker.dispose?.();
        countryPicker = next;
        if (wasOpen) {
          next.open();
        } else if (hadFocus) {
          next.getFocusTarget()?.focus({ preventScroll: true });
        }
      })
      .catch(() => {
        // benign-catch: keep interactive compact country picker shell when chunk load fails offline
      });
  }

  const hero = el(
    "header",
    { className: "home-hero" },
    el(
      "div",
      {
        id: "home-dataset-badge",
        className: "home-dataset-badge",
      },
      icon(Sparkles, "w-4 h-4 text-amber-300"),
      heroBadgeText,
    ),
    el("h1", {
      className: "brand-wordmark home-wordmark",
      text: "Namesis",
      attrs: { dir: "ltr" },
    }),
    heroTagline,
    el("div", { className: "home-hero-actions" }, countrySelector),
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
    { className: "grid grid-cols-1 md:grid-cols-2 gap-4 items-stretch" },
    initialDeepLinked ? joinCardView.element : startCardView.element,
    initialDeepLinked ? startCardView.element : joinCardView.element,
  );

  const initialInstallMode: PwaInstallMode = initial.installMode ?? "none";

  const homeInstallBtn = el(
    "button",
    {
      id: "btn-home-install",
      className: `${HOME_PILL_BTN_CLASS} home-pill-indigo`,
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

  const homeFooter = el(
    "footer",
    {
      id: "home-footer",
      className: "home-footer",
      attrs: { "aria-label": t("nav.privacy") },
    },
    el("button", {
      id: "btn-home-privacy",
      className: "home-privacy-btn min-h-[44px] min-w-[44px]",
      text: t("nav.privacy"),
      attrs: { type: "button" },
      on: { click: () => callbacks.onOpenPrivacyNotice?.() },
    }),
  );

  const rarityStripSlot = initial.showRarityStrip
    ? el("div", { className: "contents", attrs: { hidden: true } })
    : null;

  if (rarityStripSlot) {
    void import("./home/rarityStrip")
      .then(({ createHomeRarityStrip }) => {
        if (disposed || !rarityStripSlot.parentNode) return;
        rarityStripView = createHomeRarityStrip({
          country: activeCountry,
          getFocusFallbacks,
          onDismiss: () => {
            rarityStripView = null;
            callbacks.onDismissRarityStrip?.();
          },
          onOpenHowToPlay: () => {
            callbacks.onOpenHowToPlay?.();
          },
        });
        rarityStripSlot.replaceWith(rarityStripView.element);
      })
      .catch(() => {
        // benign-catch: keep Home interactive if onboarding strip chunk fails offline
      });
  }

  const main = el(
    "div",
    {
      className: "home-shell max-w-4xl safe-bottom-clearance",
    },
    hero,
    rarityStripSlot,
    resumeBannersView.importedPresetBanner,
    resumeBannersView.resumeHostBanner,
    resumeBannersView.resumeBanner,
    soloChallengeBannerEl,
    initialDeepLinked ? null : dailyCardView.element,
    cardsGrid,
    initialDeepLinked ? dailyCardView.element : null,
    homeInstallBar,
    homeFooter,
  );

  const syncOfflineState = (): void => {
    joinCardView.setOffline(isOffline);
    startCardView.setOffline(isOffline);
    countryPicker.setOfflineStatus?.({ offline: isOffline, readiness: offlinePackReadiness });
    resumeBannersView.setOnlineState(joinCardView.isJoining(), isOffline);
    main.dataset.offline = String(isOffline);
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
    setOffline: (offline: boolean): void => {
      isOffline = offline;
      syncOfflineState();
    },
    setOfflinePackReady: (ready: boolean): void => {
      offlinePackReadiness = {
        ...(offlinePackReadiness ??
          (Object.fromEntries(
            GAME_COUNTRIES.map((code) => [code, false]),
          ) as OfflinePackReadinessByCountry)),
        [activeCountry]: ready,
      };
      startCardView.setOfflinePackReady(ready);
      countryPicker.setOfflineStatus?.({ offline: isOffline, readiness: offlinePackReadiness });
    },
    setOfflinePackReadiness: (readiness: OfflinePackReadinessByCountry): void => {
      offlinePackReadiness = { ...readiness };
      startCardView.setOfflinePackReadiness(readiness);
      countryPicker.setOfflineStatus?.({ offline: isOffline, readiness: offlinePackReadiness });
    },
    setInstallMode,
    clearResumeSession: resumeBannersView.clearResumeSession,
    clearDeepLink: joinCardView.clearDeepLink,
    focusPrimaryInput: joinCardView.focusPrimaryInput,
    dispose: () => {
      disposed = true;
      countryPicker.dispose?.();
      joinCardView.dispose();
      dailyCardView.dispose();
    },
  };
}
